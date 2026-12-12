import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { IssueComment } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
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
  const [composerCount, setComposerCount] = useState(0);
  const [register] = useState(() => (editor: RefObject<MarkdownEditorRef | null>) => {
    composers.current.set(editor, {});
    setComposerCount(composers.current.size);
    return () => {
      composers.current.delete(editor);
      setComposerCount(composers.current.size);
    };
  });
  const button = useRef<HTMLButtonElement>(null);
  const [place, setPlace] = useState<{ for: ReturnType<typeof readSelection>; below: boolean; x: number; y: number } | null>(null);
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
  const canQuote = enabled && issueId && companyId && userId && selection && comment && composerCount === 1;
  const placement = place && place.for === selection ? place : null;

  useLayoutEffect(() => {
    const element = button.current;
    if (!selection || !element || place?.for === selection) return;
    const box = element.getBoundingClientRect();
    const below = box.top < 0;
    const reach = selection.rect.top - box.top;
    const y = below ? Math.min(0, window.innerHeight - selection.rect.bottom - reach) : 0;
    const x = Math.max(-box.left, Math.min(0, window.innerWidth - box.right));
    setPlace({ for: selection, below, x, y });
  });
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
      quote: { text: captured.text, href: `${window.location.origin}${pathname}#comment-${comment.id}` },
    });
    setSelection(null);
  }

  return (
    <QuoteComposer.Provider value={register}>
      <div className="contents" ref={root}>{children}</div>
      {canQuote ? createPortal(
        <div
          className="pointer-events-none fixed z-50"
          style={{ left: selection.rect.left, top: selection.rect.top, width: selection.rect.width, height: selection.rect.height }}
        >
          <button
            ref={button}
            type="button"
            className={cn(
              "pointer-events-auto absolute left-0 whitespace-nowrap rounded-md border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md",
              placement?.below ? "top-full mt-1" : "bottom-full mb-1",
            )}
            style={placement && (placement.x || placement.y) ? { translate: `${placement.x}px ${placement.y}px` } : undefined}
            onPointerDown={event => event.preventDefault()}
            onClick={quote}
          >
            Quote
          </button>
        </div>,
        document.body,
      ) : null}
    </QuoteComposer.Provider>
  );
}
