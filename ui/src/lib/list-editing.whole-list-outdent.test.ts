// @vitest-environment jsdom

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
  $createRangeSelection,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  KEY_TAB_COMMAND,
  type LexicalEditor,
  type LexicalNode,
  type TextNode,
} from "lexical";
import { listEditingPlugin, type ComposerSubmitKey } from "./list-editing";

// Mounts the real MDXEditor. Its root Lexical editor rethrows update errors,
// so a failed update leaves the editor's pending state broken. Every later
// update then fails with "Point.getNode: node not found" (Lexical error #20).
async function mountMdxListEditor(initialMarkdown: string) {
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
        plugins: [listsPlugin(), listEditingPlugin({ submitKeyRef }), markdownShortcutPlugin()],
      }),
    );
    await Promise.resolve();
  });

  const editable = container.querySelector('[contenteditable="true"]') as
    | (HTMLElement & { __lexicalEditor?: LexicalEditor })
    | null;
  const lexicalEditor = editable?.__lexicalEditor;
  if (!lexicalEditor) throw new Error("MDXEditor did not mount a Lexical editor");

  const textNodes = () => {
    const nodes: TextNode[] = [];
    lexicalEditor.getEditorState().read(() => {
      const visit = (node: LexicalNode) => {
        if ($isTextNode(node)) nodes.push(node);
        else if ($isElementNode(node)) node.getChildren().forEach(visit);
      };
      $getRoot().getChildren().forEach(visit);
    });
    return nodes;
  };

  return {
    editorRef,
    lexicalEditor,
    selectText(anchorIndex: number, anchorOffset: number, focusIndex: number, focusOffset: number) {
      const nodes = textNodes();
      lexicalEditor.update(
        () => {
          const range = $createRangeSelection();
          range.anchor.set(nodes[anchorIndex]!.getKey(), anchorOffset, "text");
          range.focus.set(nodes[focusIndex]!.getKey(), focusOffset, "text");
          $setSelection(range);
        },
        { discrete: true },
      );
    },
    async pressShiftTab() {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true });
      await act(async () => {
        lexicalEditor.dispatchCommand(KEY_TAB_COMMAND, event);
        await Promise.resolve();
      });
      return event;
    },
    async typeText(text: string) {
      await act(async () => {
        for (const ch of text) {
          lexicalEditor.update(
            () => {
              const selection = $getSelection();
              if ($isRangeSelection(selection)) selection.insertText(ch);
            },
            { discrete: true },
          );
        }
        await Promise.resolve();
      });
    },
    markdown: () => editorRef.current?.getMarkdown().trim(),
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("Shift+Tab on a whole top-level list (real MDXEditor)", () => {
  it("lifts the only item into a paragraph and keeps the editor usable", async () => {
    const harness = await mountMdxListEditor("* only");
    try {
      harness.selectText(0, 2, 0, 2);

      const event = await harness.pressShiftTab();
      expect(event.defaultPrevented).toBe(true);
      expect(harness.markdown()).toBe("only");

      await harness.typeText("!");
      expect(harness.markdown()).toBe("on!ly");
    } finally {
      await harness.cleanup();
    }
  });

  it("lifts every item when the selection covers the whole list and keeps the editor usable", async () => {
    const harness = await mountMdxListEditor("1. one\n2. two\n3. three");
    try {
      harness.selectText(0, 0, 2, 5);

      await harness.pressShiftTab();
      expect(harness.markdown()).toBe("one\n\ntwo\n\nthree");

      // The selection still covers the lifted text, so typing replaces it.
      await harness.typeText("!");
      expect(harness.markdown()).toBe("!");
    } finally {
      await harness.cleanup();
    }
  });
});
