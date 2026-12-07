import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { authApi } from "@/api/auth";
import { issuesApi } from "@/api/issues";
import type { IssueComment } from "@paperclipai/shared";
import type { MarkdownEditorRef } from "./MarkdownEditor";

const QuoteComposer = createContext<((editor: RefObject<MarkdownEditorRef | null>) => () => void) | null>(null);

export function useQuoteComposer(editor: RefObject<MarkdownEditorRef | null>, enabled: boolean) {
  const register = useContext(QuoteComposer);
  useEffect(() => enabled ? register?.(editor) : undefined, [editor, enabled, register]);
}

function isVisible(node: Element, root: Element) {
  for (let at: Element | null = node; at && root.contains(at); at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.visibility !== "visible" || style.display === "none" || style.opacity === "0"
      || at.getAttribute("aria-hidden") === "true") return false;
  }
  return true;
}

function readSelection(root: HTMLElement) {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const parent = (node: Node) => node instanceof Element ? node : node.parentElement;
  const start = parent(range.startContainer);
  const end = parent(range.endContainer);
  const body = start?.closest<HTMLElement>("[data-quote-comment]");
  if (!start || !body || !root.contains(body) || !end || end.closest("[data-quote-comment]") !== body
    || !isVisible(start, body) || !isVisible(end, body)) return null;
  const walker = root.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent && range.intersectsNode(node) && node.parentElement && !isVisible(node.parentElement, body)) return null;
  }
  // Preserve rendered line and paragraph boundaries from the browser. The
  // enclosing comment body, rather than the paragraph, is the selection scope.
  const text = selection.toString().replace(/\r\n?|[\u2028\u2029]/g, "\n").trim();
  if (!text) return null;
  const bounds = range.getBoundingClientRect();
  if (bounds.bottom <= 0 || bounds.top >= window.innerHeight) return null;
  const parts = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0);
  if (!parts.length) return null;
  return { body, text, startNode: range.startContainer, startOffset: range.startOffset,
    endNode: range.endContainer, endOffset: range.endOffset, rect: bounds, id: body.dataset.quoteComment };
}

function sameRange(a: ReturnType<typeof readSelection>, b: NonNullable<ReturnType<typeof readSelection>>) {
  return a?.body === b.body && a.id === b.id && a.text === b.text
    && a.startNode === b.startNode && a.startOffset === b.startOffset
    && a.endNode === b.endNode && a.endOffset === b.endOffset;
}

export function SelectedCommentQuote({
  issueId, companyId, userId, comments, enabled, children,
}: {
  issueId?: string | null;
  companyId?: string | null;
  userId?: string | null;
  comments: readonly IssueComment[];
  enabled: boolean;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const composers = useRef(new Map<RefObject<MarkdownEditorRef | null>, object>());
  const [register] = useState(() => (editor: RefObject<MarkdownEditorRef | null>) => {
    composers.current.set(editor, {});
    return () => { composers.current.delete(editor); };
  });
  const [selection, setSelection] = useState<ReturnType<typeof readSelection>>(null);
  const latest = useRef({ issueId, companyId, userId, enabled, comments });
  latest.current = { issueId, companyId, userId, enabled, comments };
  const requestVersion = useRef(0);
  const requestSelection = useRef<ReturnType<typeof readSelection>>(null);

  useEffect(() => {
    requestVersion.current++;
    setSelection(null);
    const update = () => {
      const next = enabled && root.current ? readSelection(root.current) : null;
      if (requestSelection.current && !sameRange(next, requestSelection.current)) {
        requestSelection.current = null;
        requestVersion.current++;
      }
      setSelection(next);
    };
    document.addEventListener("selectionchange", update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      requestVersion.current++;
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [companyId, enabled, issueId, userId]);

  const comment = comments.find(row => row.id === selection?.id && row.issueId === issueId
    && row.companyId === companyId && !row.deletedAt && !("clientStatus" in row && row.clientStatus));
  const canQuote = enabled && issueId && companyId && userId && selection && comment;
  function quote() {
    if (!canQuote || !root.current) return;
    const captured = readSelection(root.current);
    if (!captured || !sameRange(captured, selection)) return;
    const [[composer, registration] = []] = composers.current;
    const owner = composers.current.size === 1 ? composer?.current : null;
    if (!owner || !composer) return;
    requestSelection.current = captured;
    const revision = ++requestVersion.current;
    const pathname = window.location.pathname;
    const current = () => {
      const now = latest.current;
      const selected = root.current && readSelection(root.current);
      return revision === requestVersion.current && !!now.enabled && now.issueId === issueId
        && now.companyId === companyId && now.userId === userId && window.location.pathname === pathname
        && composers.current.size === 1 && composers.current.get(composer) === registration && composer.current !== null
        && sameRange(selected, captured)
        && now.comments.some(row => row.id === comment.id && !row.deletedAt && row.body === comment.body);
    };
    owner.insertQuote({
      current,
      atEnd: matchMedia("(pointer: coarse)").matches,
      async validate() {
        try {
          const before = await authApi.getSession();
          if ((before?.user?.id ?? before?.session?.userId) !== userId || !current()) return null;
          const record = await issuesApi.getComment(issueId, comment.id);
          if (record.id !== comment.id || record.issueId !== issueId || record.companyId !== companyId
            || record.deletedAt || record.body !== comment.body) return null;
          const session = await authApi.getSession();
          if ((session?.user?.id ?? session?.session?.userId) !== userId || !current()) return null;
          return { text: captured.text, href: `${window.location.origin}${pathname}#comment-${record.id}` };
        } catch {
          return null;
        }
      },
    });
    setSelection(null);
  }

  return (
    <QuoteComposer.Provider value={register}>
      <div className="contents" ref={root}>{children}</div>
      {canQuote ? createPortal(
        <button
          type="button"
          className="fixed z-50 rounded-md border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md"
          style={{ left: Math.min(selection.rect.left, Math.max(0, window.innerWidth - 84)),
            top: Math.max(0, Math.min(window.innerHeight - 40, selection.rect.top > 44 ? selection.rect.top - 38 : selection.rect.bottom + 4)) }}
          onPointerDown={event => event.preventDefault()}
          onClick={quote}
        >
          引用
        </button>,
        document.body,
      ) : null}
    </QuoteComposer.Provider>
  );
}
