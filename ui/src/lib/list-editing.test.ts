// @vitest-environment jsdom

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import {
  MDXEditor,
  listsPlugin,
  markdownShortcutPlugin,
  type MDXEditorMethods,
} from "@mdxeditor/editor";
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isParagraphNode,
  $isRangeSelection,
  $setSelection,
  createEditor,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_TAB_COMMAND,
  type ElementNode,
  type Klass,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import { registerRichText } from "@lexical/rich-text";
import {
  isSelectionInsideList,
  listEditingPlugin,
  registerListEditingCommands,
  type ComposerSubmitKey,
} from "./list-editing";

// Load the exact ESM @lexical/* packages resolved by @mdxeditor/editor so tests
// exercise the real runtime implementations with the same Lexical module instance.
const requireFromUi = createRequire(import.meta.url);
const requireFromMdxEditor = createRequire(requireFromUi.resolve("@mdxeditor/editor"));
function resolveMdxEsm(pkg: string): string {
  return pathToFileURL(requireFromMdxEditor.resolve(pkg).replace(/\.js$/, ".mjs")).href;
}

const lexicalList = (await import(/* @vite-ignore */ resolveMdxEsm("@lexical/list"))) as {
  ListNode: Klass<LexicalNode>;
  ListItemNode: Klass<LexicalNode>;
  $createListNode: (listType: "bullet" | "number" | "check") => ElementNode;
  $createListItemNode: (checked?: boolean) => ElementNode;
  registerList: (editor: LexicalEditor) => () => void;
};
const lexicalExtension = (await import(/* @vite-ignore */ resolveMdxEsm("@lexical/extension"))) as {
  registerTabIndentation: (editor: LexicalEditor) => () => void;
};
const lexicalMarkdown = (await import(/* @vite-ignore */ resolveMdxEsm("@lexical/markdown"))) as {
  ORDERED_LIST: unknown;
  UNORDERED_LIST: unknown;
  CHECK_LIST: unknown;
  registerMarkdownShortcuts: (editor: LexicalEditor, transformers: unknown[]) => () => void;
};

type SerializedNode =
  | { type: "paragraph"; text: string }
  | { type: "list"; listType: string; items: SerializedListItem[] };

type SerializedListItem =
  | { text: string; value: number; indent: number }
  | { nested: SerializedNode };

function serializeTree(editor: LexicalEditor): SerializedNode[] {
  let result: SerializedNode[] = [];
  editor.getEditorState().read(() => {
    const serializeList = (listNode: ElementNode): SerializedNode => {
      const items: SerializedListItem[] = [];
      for (const child of listNode.getChildren()) {
        if (!$isElementNode(child)) continue;
        const firstChild = child.getFirstChild();
        if (child.getChildrenSize() === 1 && firstChild && firstChild.getType() === "list" && $isElementNode(firstChild)) {
          items.push({ nested: serializeList(firstChild) });
        } else {
          items.push({
            text: child.getTextContent(),
            value: (child as unknown as { getValue: () => number }).getValue(),
            indent: child.getIndent(),
          });
        }
      }
      return {
        type: "list",
        listType: (listNode as unknown as { getListType: () => string }).getListType(),
        items,
      };
    };

    result = $getRoot()
      .getChildren()
      .map((child): SerializedNode => {
        if ($isParagraphNode(child)) {
          return { type: "paragraph", text: child.getTextContent() };
        }
        if ($isElementNode(child) && child.getType() === "list") {
          return serializeList(child);
        }
        throw new Error(`Unexpected top-level node type: ${child.getType()}`);
      });
  });
  return result;
}

function createRichListEditor(initialSubmitKey: ComposerSubmitKey = "enter") {
  let submitKey: ComposerSubmitKey = initialSubmitKey;
  const editor = createEditor({
    namespace: "list-editing-test",
    nodes: [lexicalList.ListNode, lexicalList.ListItemNode],
    onError(error: Error) {
      throw error;
    },
  });

  const unregister = [
    registerRichText(editor),
    lexicalList.registerList(editor),
    lexicalExtension.registerTabIndentation(editor),
    lexicalMarkdown.registerMarkdownShortcuts(editor, [
      lexicalMarkdown.ORDERED_LIST,
      lexicalMarkdown.UNORDERED_LIST,
      lexicalMarkdown.CHECK_LIST,
    ]),
    registerListEditingCommands(editor, { getSubmitKey: () => submitKey }),
  ];

  const typeText = (text: string) => {
    // MarkdownShortcutPlugin checks single-character typing steps (anchorOffset <= prev + 1),
    // so simulate live typing one character at a time.
    for (const ch of text) {
      editor.update(
        () => {
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertText(ch);
          }
        },
        { discrete: true },
      );
    }
  };

  const dispatchKey = (
    command:
      | typeof KEY_ENTER_COMMAND
      | typeof KEY_TAB_COMMAND
      | typeof KEY_BACKSPACE_COMMAND
      | typeof KEY_DELETE_COMMAND,
    init: KeyboardEventInit,
  ) => {
    const event = new KeyboardEvent("keydown", { cancelable: true, ...init });
    editor.update(
      () => {
        editor.dispatchCommand(command, event);
      },
      { discrete: true },
    );
    return event;
  };

  const cleanup = () => {
    for (const fn of unregister) fn();
  };

  return {
    editor,
    setSubmitKey: (next: ComposerSubmitKey) => {
      submitKey = next;
    },
    typeText,
    pressShiftEnter: () => dispatchKey(KEY_ENTER_COMMAND, { key: "Enter", shiftKey: true }),
    pressEnter: () => dispatchKey(KEY_ENTER_COMMAND, { key: "Enter" }),
    pressTab: () => dispatchKey(KEY_TAB_COMMAND, { key: "Tab" }),
    pressShiftTab: () => dispatchKey(KEY_TAB_COMMAND, { key: "Tab", shiftKey: true }),
    pressBackspace: () => dispatchKey(KEY_BACKSPACE_COMMAND, { key: "Backspace" }),
    pressDelete: () => dispatchKey(KEY_DELETE_COMMAND, { key: "Delete" }),
    cleanup,
  };
}

function seedList(
  editor: LexicalEditor,
  listType: "bullet" | "number",
  labels: string[],
  selectItemIndex = labels.length - 1,
  selectOffset?: number,
) {
  const itemKeys: string[] = [];
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const list = lexicalList.$createListNode(listType);
      for (const label of labels) {
        const item = lexicalList.$createListItemNode();
        if (label.length > 0) {
          item.append($createTextNode(label));
        }
        list.append(item);
        itemKeys.push(item.getKey());
      }
      root.append(list);

      const targetItem = list.getChildAtIndex(selectItemIndex) as ElementNode;
      const firstChild = targetItem.getFirstChild();
      if (firstChild && firstChild.getType() === "text") {
        const textNode = firstChild as ReturnType<typeof $createTextNode>;
        const offset = selectOffset ?? textNode.getTextContentSize();
        textNode.select(offset, offset);
      } else {
        targetItem.selectStart();
      }
    },
    { discrete: true },
  );
  return itemKeys;
}

describe("list editing plugin (real Lexical)", () => {
  it("creates rich bullet and numbered lists after Shift+Enter in enter-to-submit composers", () => {
    const harness = createRichListEditor("enter");
    try {
      harness.editor.update(
        () => {
          const root = $getRoot();
          root.clear();
          const p = $createParagraphNode();
          const text = $createTextNode("Agenda:");
          p.append(text);
          root.append(p);
          text.selectEnd();
        },
        { discrete: true },
      );

      const shiftEnter = harness.pressShiftEnter();
      expect(shiftEnter.defaultPrevented).toBe(true);

      // Type "- " on the new paragraph; MarkdownShortcutPlugin must promote it to a bullet list.
      harness.typeText("- first item");

      expect(serializeTree(harness.editor)).toEqual([
        { type: "paragraph", text: "Agenda:" },
        {
          type: "list",
          listType: "bullet",
          items: [{ text: "first item", value: 1, indent: 0 }],
        },
      ]);

      // Shift+Enter adds the second bullet item rather than inserting a <br>.
      harness.pressShiftEnter();
      harness.typeText("second item");

      expect(serializeTree(harness.editor)).toEqual([
        { type: "paragraph", text: "Agenda:" },
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "first item", value: 1, indent: 0 },
            { text: "second item", value: 2, indent: 0 },
          ],
        },
      ]);

      // Shift+Enter twice exits the list back to a paragraph.
      harness.pressShiftEnter();
      harness.pressShiftEnter();
      harness.typeText("1. numbered one");
      harness.pressShiftEnter();
      harness.typeText("numbered two");

      expect(serializeTree(harness.editor)).toEqual([
        { type: "paragraph", text: "Agenda:" },
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "first item", value: 1, indent: 0 },
            { text: "second item", value: 2, indent: 0 },
          ],
        },
        {
          type: "list",
          listType: "number",
          items: [
            { text: "numbered one", value: 1, indent: 0 },
            { text: "numbered two", value: 2, indent: 0 },
          ],
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("indents with Tab and dedents with Shift+Tab from anywhere inside a list item", () => {
    const harness = createRichListEditor("enter");
    try {
      // Caret at the END of "second" (not offset 0 — where Lexical's default TabIndentationPlugin inserts \t).
      seedList(harness.editor, "bullet", ["first", "second"], 1, 6);

      const tabEvent = harness.pressTab();
      expect(tabEvent.defaultPrevented).toBe(true);
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "first", value: 1, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "bullet",
                items: [{ text: "second", value: 1, indent: 1 }],
              },
            },
          ],
        },
      ]);

      // Shift+Tab from the middle of "second" dedents back to top level without inserting a tab.
      harness.editor.update(
        () => {
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.anchor.offset = 3;
            selection.focus.offset = 3;
          }
        },
        { discrete: true },
      );
      const shiftTab1 = harness.pressShiftTab();
      expect(shiftTab1.defaultPrevented).toBe(true);
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "first", value: 1, indent: 0 },
            { text: "second", value: 2, indent: 0 },
          ],
        },
      ]);

      // Another Shift+Tab on a top-level list item lifts it out into a paragraph and preserves caret offset.
      const shiftTab2 = harness.pressShiftTab();
      expect(shiftTab2.defaultPrevented).toBe(true);
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [{ text: "first", value: 1, indent: 0 }],
        },
        { type: "paragraph", text: "second" },
      ]);

      harness.editor.getEditorState().read(() => {
        const selection = $getSelection();
        expect($isRangeSelection(selection)).toBe(true);
        if ($isRangeSelection(selection)) {
          expect(selection.anchor.offset).toBe(3);
        }
      });
    } finally {
      harness.cleanup();
    }
  });

  it("prevents Tab from inserting a tab character or creating an orphan nested list on the first item", () => {
    const harness = createRichListEditor("enter");
    try {
      seedList(harness.editor, "number", ["only item"], 0, 9);

      const tabEvent = harness.pressTab();
      expect(tabEvent.defaultPrevented).toBe(true);
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "number",
          items: [{ text: "only item", value: 1, indent: 0 }],
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("indents and dedents multi-item list selections and updates ordered numbering", () => {
    const harness = createRichListEditor("enter");
    try {
      seedList(harness.editor, "number", ["one", "two", "three", "four"]);

      // Select across "two" and "three"
      harness.editor.update(
        () => {
          const list = $getRoot().getFirstChild() as ElementNode;
          const two = list.getChildAtIndex(1) as ElementNode;
          const three = list.getChildAtIndex(2) as ElementNode;
          const range = $createRangeSelection();
          range.anchor.set(two.getFirstChild()!.getKey(), 0, "text");
          range.focus.set(three.getFirstChild()!.getKey(), 5, "text");
          $setSelection(range);
        },
        { discrete: true },
      );

      harness.pressTab();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "number",
          items: [
            { text: "one", value: 1, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "number",
                items: [
                  { text: "two", value: 1, indent: 1 },
                  { text: "three", value: 2, indent: 1 },
                ],
              },
            },
            { text: "four", value: 2, indent: 0 },
          ],
        },
      ]);

      harness.pressShiftTab();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "number",
          items: [
            { text: "one", value: 1, indent: 0 },
            { text: "two", value: 2, indent: 0 },
            { text: "three", value: 3, indent: 0 },
            { text: "four", value: 4, indent: 0 },
          ],
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("dedents empty nested list items on Shift+Enter and Backspace, and promotes nested children when removing a parent item", () => {
    const harness = createRichListEditor("enter");
    try {
      seedList(harness.editor, "bullet", ["parent", "child"], 1, 5);
      harness.pressTab();

      // Add an empty nested bullet via Shift+Enter, then Shift+Enter again to dedent to top level.
      harness.pressShiftEnter();
      harness.pressShiftEnter();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "parent", value: 1, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "bullet",
                items: [{ text: "child", value: 1, indent: 1 }],
              },
            },
            { text: "", value: 2, indent: 0 },
          ],
        },
      ]);

      // Backspace on the empty top-level bullet converts it to a paragraph.
      harness.pressBackspace();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "parent", value: 1, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "bullet",
                items: [{ text: "child", value: 1, indent: 1 }],
              },
            },
          ],
        },
        { type: "paragraph", text: "" },
      ]);

      // Now place caret at offset 0 of "parent" and Backspace: "parent" lifts to a paragraph
      // and its nested "child" promotes cleanly to top-level instead of becoming an orphan nested list.
      harness.editor.update(
        () => {
          const list = $getRoot().getFirstChild() as ElementNode;
          const parentItem = list.getFirstChild() as ElementNode;
          const textNode = parentItem.getFirstChild() as ReturnType<typeof $createTextNode>;
          textNode.select(0, 0);
        },
        { discrete: true },
      );
      harness.pressBackspace();
      expect(serializeTree(harness.editor)).toEqual([
        { type: "paragraph", text: "parent" },
        {
          type: "list",
          listType: "bullet",
          items: [{ text: "child", value: 1, indent: 0 }],
        },
        { type: "paragraph", text: "" },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("keeps Shift+Enter as a soft line break when submitKey is mod-enter and reacts dynamically when submitKey switches", () => {
    const harness = createRichListEditor("mod-enter");
    try {
      seedList(harness.editor, "bullet", ["first"], 0, 5);

      // In mod-enter mode, Shift+Enter inserts a soft break inside the same list item.
      harness.pressShiftEnter();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [{ text: "first\n", value: 1, indent: 0 }],
        },
      ]);

      // Plain Enter in mod-enter mode creates a new list item.
      harness.pressEnter();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "first\n", value: 1, indent: 0 },
            { text: "", value: 2, indent: 0 },
          ],
        },
      ]);

      // Switching submitKey dynamically to "enter" makes Shift+Enter exit the empty list item.
      harness.setSubmitKey("enter");
      harness.pressShiftEnter();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [{ text: "first\n", value: 1, indent: 0 }],
        },
        { type: "paragraph", text: "" },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("dedents multi-level selections by exactly one level per Shift+Tab without double-dedenting descendants", () => {
    const harness = createRichListEditor("enter");
    try {
      seedList(harness.editor, "bullet", ["parent", "child", "grandchild"], 1, 5);
      harness.pressTab(); // child -> indent 1
      harness.editor.update(
        () => {
          const rootList = $getRoot().getFirstChild() as ElementNode;
          const grandchild = rootList.getLastChild() as ElementNode;
          grandchild.selectEnd();
        },
        { discrete: true },
      );
      harness.pressTab(); // grandchild -> indent 1
      harness.pressTab(); // grandchild -> indent 2

      // Select from "parent" through "grandchild".
      harness.editor.update(
        () => {
          const rootList = $getRoot().getFirstChild() as ElementNode;
          const parentItem = rootList.getFirstChild() as ElementNode;
          const nested1 = rootList.getChildAtIndex(1) as ElementNode;
          const list1 = nested1.getFirstChild() as ElementNode;
          const nested2 = list1.getChildAtIndex(1) as ElementNode;
          const list2 = nested2.getFirstChild() as ElementNode;
          const grandchild = list2.getFirstChild() as ElementNode;

          const range = $createRangeSelection();
          range.anchor.set(parentItem.getFirstChild()!.getKey(), 0, "text");
          range.focus.set(grandchild.getFirstChild()!.getKey(), 10, "text");
          $setSelection(range);
        },
        { discrete: true },
      );

      harness.pressShiftTab();
      expect(serializeTree(harness.editor)).toEqual([
        { type: "paragraph", text: "parent" },
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "child", value: 1, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "bullet",
                items: [{ text: "grandchild", value: 1, indent: 1 }],
              },
            },
          ],
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("promotes grandchildren when pressing Shift+Enter on an empty nested parent item", () => {
    const harness = createRichListEditor("enter");
    try {
      seedList(harness.editor, "bullet", ["root", "mid", "leaf"], 1, 3);
      harness.pressTab(); // mid -> indent 1
      harness.editor.update(
        () => {
          const rootList = $getRoot().getFirstChild() as ElementNode;
          const leaf = rootList.getLastChild() as ElementNode;
          leaf.selectEnd();
        },
        { discrete: true },
      );
      harness.pressTab(); // leaf -> indent 1
      harness.pressTab(); // leaf -> indent 2

      // Clear "mid" so it is an empty indent-1 item owning an indent-2 child, then press Shift+Enter.
      harness.editor.update(
        () => {
          const rootList = $getRoot().getFirstChild() as ElementNode;
          const nested1 = rootList.getChildAtIndex(1) as ElementNode;
          const list1 = nested1.getFirstChild() as ElementNode;
          const mid = list1.getFirstChild() as ElementNode;
          mid.clear();
          mid.selectStart();
        },
        { discrete: true },
      );
      harness.pressShiftEnter();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "root", value: 1, indent: 0 },
            { text: "", value: 2, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "bullet",
                items: [{ text: "leaf", value: 1, indent: 1 }],
              },
            },
          ],
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it("preserves mixed child list types when removing or outdenting a parent item", () => {
    const harness = createRichListEditor("enter");
    try {
      // Build:
      // - parent (bullet)
      //   1. step one (number)
      //   2. step two (number)
      // - trailing (bullet)
      harness.editor.update(
        () => {
          const root = $getRoot();
          root.clear();
          const outer = lexicalList.$createListNode("bullet");
          const parentItem = lexicalList.$createListItemNode();
          const parentText = $createTextNode("parent");
          parentItem.append(parentText);

          const nestedWrapper = lexicalList.$createListItemNode();
          const innerOrdered = lexicalList.$createListNode("number");
          const stepOne = lexicalList.$createListItemNode();
          stepOne.append($createTextNode("step one"));
          const stepTwo = lexicalList.$createListItemNode();
          stepTwo.append($createTextNode("step two"));
          innerOrdered.append(stepOne, stepTwo);
          nestedWrapper.append(innerOrdered);

          const trailing = lexicalList.$createListItemNode();
          trailing.append($createTextNode("trailing"));

          outer.append(parentItem, nestedWrapper, trailing);
          root.append(outer);
          parentText.select(0, 0);
        },
        { discrete: true },
      );

      // Backspace at start of "parent" lifts "parent" to a paragraph while keeping
      // the promoted child list numbered and the trailing sibling bulleted.
      harness.pressBackspace();
      expect(serializeTree(harness.editor)).toEqual([
        { type: "paragraph", text: "parent" },
        {
          type: "list",
          listType: "number",
          items: [
            { text: "step one", value: 1, indent: 0 },
            { text: "step two", value: 2, indent: 0 },
          ],
        },
        {
          type: "list",
          listType: "bullet",
          items: [{ text: "trailing", value: 1, indent: 0 }],
        },
      ]);

      // Also verify nested mixed-type promotion when outdenting a bullet child
      // that owns a numbered grandchild list:
      // - root (bullet, 0)
      //   - mid (bullet, 1)
      //     1. sub (number, 2)
      harness.editor.update(
        () => {
          const root = $getRoot();
          root.clear();
          const outer = lexicalList.$createListNode("bullet");
          const rootItem = lexicalList.$createListItemNode();
          rootItem.append($createTextNode("root"));

          const wrapper1 = lexicalList.$createListItemNode();
          const midList = lexicalList.$createListNode("bullet");
          const midItem = lexicalList.$createListItemNode();
          const midText = $createTextNode("mid");
          midItem.append(midText);

          const wrapper2 = lexicalList.$createListItemNode();
          const subOrdered = lexicalList.$createListNode("number");
          const subItem = lexicalList.$createListItemNode();
          subItem.append($createTextNode("sub"));
          subOrdered.append(subItem);
          wrapper2.append(subOrdered);

          midList.append(midItem, wrapper2);
          wrapper1.append(midList);
          outer.append(rootItem, wrapper1);
          root.append(outer);
          midText.select(0, 0);
        },
        { discrete: true },
      );

      harness.pressShiftTab();
      expect(serializeTree(harness.editor)).toEqual([
        {
          type: "list",
          listType: "bullet",
          items: [
            { text: "root", value: 1, indent: 0 },
            { text: "mid", value: 2, indent: 0 },
            {
              nested: {
                type: "list",
                listType: "number",
                items: [{ text: "sub", value: 1, indent: 1 }],
              },
            },
          ],
        },
      ]);
    } finally {
      harness.cleanup();
    }
  });
});

describe("isSelectionInsideList", () => {
  it("detects selections inside rich DOM list items and textarea markdown list lines", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<div contenteditable="true"><p>Plain text</p><ul><li>Bullet item</li></ul></div>';
    document.body.appendChild(container);
    try {
      const pText = container.querySelector("p")!.firstChild!;
      const liText = container.querySelector("li")!.firstChild!;
      const editable = container.querySelector('[contenteditable="true"]')!;
      const selection = window.getSelection()!;

      const pRange = document.createRange();
      pRange.setStart(pText, 2);
      pRange.collapse(true);
      selection.removeAllRanges();
      selection.addRange(pRange);
      expect(isSelectionInsideList(editable)).toBe(false);

      const liRange = document.createRange();
      liRange.setStart(liText, 3);
      liRange.collapse(true);
      selection.removeAllRanges();
      selection.addRange(liRange);
      expect(isSelectionInsideList(editable)).toBe(true);

      const textarea = document.createElement("textarea");
      textarea.value = "Intro\n- first\n  1. nested";
      textarea.setSelectionRange(2, 2);
      expect(isSelectionInsideList(textarea)).toBe(false);
      textarea.setSelectionRange(9, 9);
      expect(isSelectionInsideList(textarea)).toBe(true);
      textarea.setSelectionRange(18, 18);
      expect(isSelectionInsideList(textarea)).toBe(true);
    } finally {
      window.getSelection()?.removeAllRanges();
      container.remove();
    }
  });
});

describe("ordered list start preservation (real MDXEditor)", () => {
  async function mountMdxListEditor(initialMarkdown: string, onChange?: (value: string) => void) {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const editorRef = createRef<MDXEditorMethods>();
    const submitKeyRef = { current: "enter" as ComposerSubmitKey };

    await act(async () => {
      root.render(
        createElement(MDXEditor, {
          ref: editorRef,
          markdown: initialMarkdown,
          onChange,
          plugins: [
            listsPlugin(),
            listEditingPlugin({ submitKeyRef }),
            markdownShortcutPlugin(),
          ],
        }),
      );
      await Promise.resolve();
    });

    return {
      container,
      editorRef,
      async cleanup() {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      },
    };
  }

  it("preserves non-1 ordered list start on import and export (e.g. 3. option)", async () => {
    const harness = await mountMdxListEditor("3. option");
    try {
      const ol = harness.container.querySelector("ol");
      expect(ol?.getAttribute("start")).toBe("3");
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("3. option");

      await act(async () => {
        harness.editorRef.current?.setMarkdown("0. zero\n1. one");
        await Promise.resolve();
      });
      expect(harness.container.querySelector("ol")?.getAttribute("start")).toBe("0");
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("0. zero\n1. one");

      await act(async () => {
        harness.editorRef.current?.setMarkdown("3. third\n4. fourth");
        await Promise.resolve();
      });
      expect(harness.container.querySelector("ol")?.getAttribute("start")).toBe("3");
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("3. third\n4. fourth");
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves start when typing '3. option' via the live markdown shortcut", async () => {
    const emitted: string[] = [];
    const harness = await mountMdxListEditor("", (next) => emitted.push(next));
    try {
      const editable = harness.container.querySelector('[contenteditable="true"]') as
        | (HTMLElement & { __lexicalEditor?: LexicalEditor })
        | null;
      const lexicalEditor = editable?.__lexicalEditor;
      expect(lexicalEditor).toBeDefined();

      await act(async () => {
        lexicalEditor!.update(
          () => {
            const rootNode = $getRoot();
            const first = rootNode.getFirstChild();
            if ($isParagraphNode(first)) {
              first.select(0, 0);
            }
          },
          { discrete: true },
        );
        for (const ch of "3. option") {
          lexicalEditor!.update(
            () => {
              const selection = $getSelection();
              if ($isRangeSelection(selection)) {
                selection.insertText(ch);
              }
            },
            { discrete: true },
          );
        }
        await Promise.resolve();
      });

      expect(harness.container.querySelector("ol")?.getAttribute("start")).toBe("3");
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("3. option");
      expect(emitted.at(-1)?.trim()).toBe("3. option");
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves non-1 start on nested ordered lists without affecting bullet or check lists", async () => {
    const harness = await mountMdxListEditor("* parent\n\n  5. nested five\n  6. nested six");
    try {
      const nestedOl = harness.container.querySelector("ul ol");
      expect(nestedOl?.getAttribute("start")).toBe("5");
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe(
        "* parent\n  5. nested five\n  6. nested six",
      );

      await act(async () => {
        harness.editorRef.current?.setMarkdown("* one\n* two");
        await Promise.resolve();
      });
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("* one\n* two");

      await act(async () => {
        harness.editorRef.current?.setMarkdown("* [ ] todo");
        await Promise.resolve();
      });
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("* [ ] todo");
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves non-1 ordered list start when inserting markdown (e.g. plain-text paste)", async () => {
    const harness = await mountMdxListEditor("");
    try {
      const editable = harness.container.querySelector('[contenteditable="true"]') as
        | (HTMLElement & { __lexicalEditor?: LexicalEditor })
        | null;
      const lexicalEditor = editable?.__lexicalEditor;
      expect(lexicalEditor).toBeDefined();

      await act(async () => {
        lexicalEditor!.update(
          () => {
            const rootNode = $getRoot();
            const first = rootNode.getFirstChild();
            if ($isParagraphNode(first)) {
              first.select(0, 0);
            }
          },
          { discrete: true },
        );
        harness.editorRef.current?.insertMarkdown("3. option");
        await Promise.resolve();
      });

      expect(harness.container.querySelector("ol")?.getAttribute("start")).toBe("3");
      expect(harness.editorRef.current?.getMarkdown().trim()).toBe("3. option");
    } finally {
      await harness.cleanup();
    }
  });
});
