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
  $getRoot,
  $getSelection,
  $isParagraphNode,
  $isRangeSelection,
  type LexicalEditor,
} from "lexical";
import { listEditingPlugin, type ComposerSubmitKey } from "./list-editing";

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

describe("ordered list start preservation (real MDXEditor)", () => {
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
