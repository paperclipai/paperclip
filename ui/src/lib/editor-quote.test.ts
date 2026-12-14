// @vitest-environment jsdom

import { $isLinkNode, LinkNode } from "@lexical/link";
import { $isQuoteNode, QuoteNode, registerRichText } from "@lexical/rich-text";
import {
  $createParagraphNode, $createTextNode, $getRoot, createEditor, HISTORY_MERGE_TAG, HISTORY_PUSH_TAG,
  type LexicalEditor,
} from "lexical";
import { fromMarkdown } from "mdast-util-from-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQuoteQueue, insertPlainQuote, insertRichQuote, plainQuote, type DraftQuote } from "./editor-quote";

const quote: DraftQuote = { text: "first line\nsecond *line*", href: "https://example.test/issues/1#comment-c1" };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function richEditor(text = "") {
  const root = document.createElement("div");
  root.contentEditable = "true";
  document.body.appendChild(root);
  const editor = createEditor({ namespace: "quote-test", nodes: [QuoteNode, LinkNode], onError: (error) => { throw error; } });
  editor.setRootElement(root);
  cleanups.push(registerRichText(editor));
  editor.update(() => {
    const paragraph = $createParagraphNode();
    if (text) paragraph.append($createTextNode(text));
    $getRoot().clear().append(paragraph);
  }, { discrete: true });
  const updates: Array<{ tags: Set<string>; text: string }> = [];
  cleanups.push(editor.registerUpdateListener(({ tags, editorState }) => {
    updates.push({ tags, text: editorState.read(() => $getRoot().getTextContent()) });
  }));
  return { editor, root, updates };
}

function blocks(editor: LexicalEditor) {
  return editor.getEditorState().read(() => $getRoot().getChildren().map((node) => ({
    type: node.getType(),
    text: node.getTextContent(),
    link: $isQuoteNode(node) ? node.getChildren().filter($isLinkNode).map((link) => link.getURL()) : [],
  })));
}

function textarea(value: string) {
  const element = document.createElement("textarea");
  element.value = value;
  document.body.appendChild(element);
  return element;
}

describe("plainQuote", () => {
  it("escapes Markdown in every quoted line and links the source comment", () => {
    expect(plainQuote({ text: "a *b* [c](d)\n# e", href: "https://example.test/x#comment-1" }))
      .toBe("> a \\*b\\* \\[c\\]\\(d\\)\\\n> \\# e [Original comment](<https://example.test/x#comment-1>)");
  });

  it("keeps selected line breaks as hard breaks and blank lines as paragraph breaks", () => {
    const markdown = plainQuote({ text: "first\nsecond\n\nthird\nfourth", href: "https://example.test/x#comment-1" });
    const [block] = fromMarkdown(markdown).children;
    expect(block?.type).toBe("blockquote");
    const paragraphs = block?.type === "blockquote" ? block.children : [];
    expect(paragraphs.map((paragraph) => paragraph.type === "paragraph"
      ? paragraph.children.map((child) => child.type === "text" ? child.value : child.type)
      : [paragraph.type])).toEqual([
      ["first", "break", "second"],
      ["third", "break", "fourth ", "link"],
    ]);
  });
});

describe("insertRichQuote", () => {
  it("adds the quote to an empty draft as one undo step", () => {
    const { editor, updates } = richEditor();
    insertRichQuote(editor, quote, true);
    expect(blocks(editor)).toEqual([
      { type: "paragraph", text: "", link: [] },
      { type: "quote", text: "first line\nsecond *line* Original comment", link: [quote.href] },
    ]);
    expect(updates.map((update) => update.tags.has(HISTORY_PUSH_TAG))).toEqual([false, true]);
    expect(updates[0]).toMatchObject({ text: "" });
    expect(updates[0].tags.has(HISTORY_MERGE_TAG)).toBe(true);
  });

  it("adds the quote after an existing draft as one undo step", () => {
    const { editor, updates } = richEditor("draft");
    insertRichQuote(editor, quote, true);
    expect(blocks(editor).map((block) => block.type)).toEqual(["paragraph", "quote"]);
    expect(blocks(editor)[0].text).toBe("draft");
    expect(updates).toHaveLength(1);
    expect(updates[0].tags.has(HISTORY_PUSH_TAG)).toBe(true);
  });

  it("leaves a read-only editor unchanged", () => {
    const { editor, updates } = richEditor("draft");
    editor.setEditable(false);
    insertRichQuote(editor, quote, true);
    expect(blocks(editor).map((block) => block.type)).toEqual(["paragraph"]);
    expect(updates).toHaveLength(0);
  });
});

describe("insertPlainQuote", () => {
  it("fills an empty draft with the escaped quote and reports the change", () => {
    const element = textarea("");
    const input = vi.fn();
    element.addEventListener("input", input);
    insertPlainQuote(element, quote, false);
    expect(element.value).toBe(plainQuote(quote));
    expect(input).toHaveBeenCalledTimes(1);
  });

  it("separates the quote from text around the caret with blank lines", () => {
    const element = textarea("before\nafter");
    element.focus();
    element.setSelectionRange(7, 7);
    insertPlainQuote(element, quote, false);
    expect(element.value).toBe(`before\n\n${plainQuote(quote)}\n\nafter`);
  });

  it("appends at the end when asked to ignore the caret", () => {
    const element = textarea("before\nafter");
    element.focus();
    element.setSelectionRange(0, 0);
    insertPlainQuote(element, quote, true);
    expect(element.value).toBe(`before\nafter\n\n${plainQuote(quote)}`);
  });
});

describe("createQuoteQueue", () => {
  function queueFor(element: HTMLTextAreaElement | null, editor: LexicalEditor | null = null, ready = () => true) {
    return createQuoteQueue({ rich: () => editor, textarea: () => element, ready });
  }

  it("prefers a mounted rich editor over the textarea", () => {
    const { editor } = richEditor();
    const element = textarea("");
    queueFor(element, editor).request({ quote, current: () => true, atEnd: true });
    expect(blocks(editor).map((block) => block.type)).toEqual(["paragraph", "quote"]);
    expect(element.value).toBe("");
  });

  it("waits for an IME composition to finish before inserting", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
    const element = textarea("");
    const queue = queueFor(element);
    queue.compositionStart();
    queue.request({ quote, current: () => true, atEnd: true });
    expect(element.value).toBe("");
    queue.compositionEnd();
    expect(element.value).toBe("");
    vi.runAllTimers();
    expect(element.value).toBe(plainQuote(quote));
  });

  it("drops a deferred quote whose source changed during the composition", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
    const element = textarea("");
    const queue = queueFor(element);
    let current = true;
    queue.compositionStart();
    queue.request({ quote, current: () => current, atEnd: true });
    current = false;
    queue.compositionEnd();
    vi.runAllTimers();
    expect(element.value).toBe("");
  });

  it("refuses a stale request and an editor that is not ready", () => {
    const element = textarea("");
    queueFor(element).request({ quote, current: () => false, atEnd: true });
    queueFor(element, null, () => false).request({ quote, current: () => true, atEnd: true });
    element.readOnly = true;
    queueFor(element).request({ quote, current: () => true, atEnd: true });
    expect(element.value).toBe("");
  });
});
