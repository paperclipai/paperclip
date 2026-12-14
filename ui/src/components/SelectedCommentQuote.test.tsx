// @vitest-environment jsdom

import { act, useEffect, useMemo, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LinkNode } from "@lexical/link";
import { QuoteNode, registerRichText } from "@lexical/rich-text";
import { $createParagraphNode, $getRoot, createEditor, type LexicalEditor } from "lexical";
import type { IssueComment } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuoteQueue, plainQuote } from "../lib/editor-quote";
import type { MarkdownEditorRef } from "./MarkdownEditor";
import { SelectedCommentQuote, useQuoteComposer } from "./SelectedCommentQuote";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const queues: Array<ReturnType<typeof createQuoteQueue>> = [];

function comment(id: string, body: string, extra: Partial<IssueComment> = {}) {
  return { id, issueId: "issue-1", companyId: "company-1", body, deletedAt: null, ...extra } as IssueComment;
}

function TextareaComposer() {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const queue = useMemo(() => createQuoteQueue({ rich: () => null, textarea: () => textarea.current, ready: () => true }), []);
  useEffect(() => { queues.push(queue); }, [queue]);
  const editor = useRef<MarkdownEditorRef>({ focus() {}, insertMarkdown() {}, clear() {}, insertQuote: queue.request });
  useQuoteComposer(editor, true);
  return <textarea data-testid="draft" ref={textarea} />;
}

function RichComposer({ onEditor }: { onEditor: (editor: LexicalEditor) => void }) {
  const lexical = useRef<LexicalEditor | null>(null);
  const queue = useMemo(() => createQuoteQueue({ rich: () => lexical.current, textarea: () => null, ready: () => true }), []);
  const editor = useRef<MarkdownEditorRef>({ focus() {}, insertMarkdown() {}, clear() {}, insertQuote: queue.request });
  useQuoteComposer(editor, true);
  return (
    <div
      contentEditable
      suppressContentEditableWarning
      ref={(element) => {
        if (!element || lexical.current) return;
        const created = createEditor({ namespace: "quote-test", nodes: [QuoteNode, LinkNode], onError: (error) => { throw error; } });
        created.setRootElement(element);
        registerRichText(created);
        created.update(() => { $getRoot().clear().append($createParagraphNode()); }, { discrete: true });
        lexical.current = created;
        onEditor(created);
      }}
    />
  );
}

describe("SelectedCommentQuote", () => {
  let container: HTMLDivElement;
  let root: Root;
  const rangeRect = Range.prototype.getBoundingClientRect;
  const rangeRects = Range.prototype.getClientRects;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const rect = { x: 40, y: 200, left: 40, top: 200, right: 120, bottom: 220, width: 80, height: 20, toJSON: () => ({}) };
    Range.prototype.getBoundingClientRect = () => rect as DOMRect;
    Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.replaceChildren();
    document.getSelection()?.removeAllRanges();
    Range.prototype.getBoundingClientRect = rangeRect;
    Range.prototype.getClientRects = rangeRects;
    queues.length = 0;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function render(comments: IssueComment[], composer: ReactNode = <TextareaComposer />) {
    act(() => {
      root.render(
        <SelectedCommentQuote issueId="issue-1" companyId="company-1" userId="user-1" comments={comments} enabled>
          <div data-quote-comment="c1"><p>Hello quoted world</p></div>
          <div data-quote-comment="c2"><p>Another comment</p></div>
          {composer}
        </SelectedCommentQuote>,
      );
    });
  }

  function select(start: Node, startOffset: number, end: Node, endOffset: number) {
    act(() => {
      const range = document.createRange();
      range.setStart(start, startOffset);
      range.setEnd(end, endOffset);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
  }

  function text(id: string) {
    return container.querySelector(`[data-quote-comment="${id}"] p`)!.firstChild!;
  }

  function quoteButton() {
    return Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Quote");
  }

  const href = () => `${window.location.origin}${window.location.pathname}#comment-c1`;

  it("inserts the selected passage into a plain-text draft", () => {
    render([comment("c1", "Hello quoted world"), comment("c2", "Another comment")]);
    select(text("c1"), 6, text("c1"), 12);
    const button = quoteButton();
    expect(button).toBeDefined();
    act(() => button!.click());
    const draft = container.querySelector<HTMLTextAreaElement>("[data-testid=draft]")!;
    expect(draft.value).toBe(plainQuote({ text: "quoted", href: href() }));
  });

  it("inserts the selected passage into a rich draft", () => {
    let lexical: LexicalEditor | null = null;
    render([comment("c1", "Hello quoted world")], <RichComposer onEditor={(editor) => { lexical = editor; }} />);
    select(text("c1"), 6, text("c1"), 12);
    act(() => quoteButton()!.click());
    const content = lexical!.getEditorState().read(() => $getRoot().getChildren().map((node) => [node.getType(), node.getTextContent()]));
    expect(content).toEqual([["paragraph", ""], ["quote", "quoted Original comment"]]);
  });

  it("offers nothing for a selection that spans two comments", () => {
    render([comment("c1", "Hello quoted world"), comment("c2", "Another comment")]);
    select(text("c1"), 6, text("c2"), 7);
    expect(quoteButton()).toBeUndefined();
  });

  it("offers nothing for a deleted comment", () => {
    render([comment("c1", "Hello quoted world", { deletedAt: new Date() })]);
    select(text("c1"), 6, text("c1"), 12);
    expect(quoteButton()).toBeUndefined();
  });

  it("offers nothing while more than one draft could receive the quote", () => {
    render([comment("c1", "Hello quoted world")], <><TextareaComposer /><TextareaComposer /></>);
    select(text("c1"), 6, text("c1"), 12);
    expect(quoteButton()).toBeUndefined();
  });

  it("waits for an IME composition and drops the quote if the comment was edited meanwhile", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
    render([comment("c1", "Hello quoted world")]);
    select(text("c1"), 6, text("c1"), 12);
    queues[0].compositionStart();
    act(() => quoteButton()!.click());
    const draft = container.querySelector<HTMLTextAreaElement>("[data-testid=draft]")!;
    expect(draft.value).toBe("");
    render([comment("c1", "Hello edited world")]);
    queues[0].compositionEnd();
    vi.runAllTimers();
    expect(draft.value).toBe("");
  });

  it("inserts a quote deferred by an IME composition once it ends", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
    render([comment("c1", "Hello quoted world")]);
    select(text("c1"), 6, text("c1"), 12);
    queues[0].compositionStart();
    act(() => quoteButton()!.click());
    queues[0].compositionEnd();
    vi.runAllTimers();
    const draft = container.querySelector<HTMLTextAreaElement>("[data-testid=draft]")!;
    expect(draft.value).toBe(plainQuote({ text: "quoted", href: href() }));
  });
});
