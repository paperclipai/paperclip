import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import type { PageSettings } from "./schema/format-options";

export function usePageSettings(editor: Editor | null): PageSettings | null {
  return useEditorState({
    editor,
    selector: ({ editor: current }) => (current?.state.doc.attrs.page as PageSettings | null | undefined) ?? null,
    equalityFn: (left, right) =>
      left === right
      || (left?.headingFont === right?.headingFont && left?.bodyFont === right?.bodyFont && left?.wide === right?.wide),
  });
}
