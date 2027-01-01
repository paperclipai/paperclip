// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispatchReview } from "./review/use-review-anchors";
import { DocumentSource } from "./markdown/document-source";
import { documentSchemaExtensions } from "./schema/document-schema";
import { hasMergedCells, tableAt } from "./ui/table-actions";

let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => container.remove());

function createEditor(markdown: string) {
  const editor = new Editor({ element: container, extensions: documentSchemaExtensions() });
  editor.commands.setContent(new DocumentSource(editor.schema, markdown).doc.toJSON());
  return editor;
}

describe("review updates", () => {
  it("keep a caret move that the editor has not read yet", () => {
    const editor = createEditor("We tell customers");
    editor.view.focus();
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    document.getSelection()!.collapse(editor.view.dom.querySelector("p")!.firstChild, 3);
    dispatchReview(editor, { focusedThreadId: null });
    expect(editor.state.selection.head).toBe(4);
    editor.destroy();
  });
});

describe("table moves", () => {
  it("are not offered for a table with merged cells", () => {
    const editor = createEditor("| a | b |\n| --- | --- |\n| c | d |");
    expect(hasMergedCells(tableAt(editor, 0)!)).toBe(false);
    const { tr } = editor.state;
    editor.view.dispatch(tr.setNodeAttribute(2, "rowspan", 2));
    expect(hasMergedCells(tableAt(editor, 0)!)).toBe(true);
    editor.destroy();
  });
});
