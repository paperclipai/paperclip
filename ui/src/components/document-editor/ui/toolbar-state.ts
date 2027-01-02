import type { Editor } from "@tiptap/core";
import { CellSelection } from "@tiptap/pm/tables";
import { NodeSelection } from "@tiptap/pm/state";
import type { Alignment } from "../schema/format-options";

export interface ToolbarState {
  style: "Body" | "Mixed" | `Heading ${number}`;
  isBold: boolean;
  isItalic: boolean;
  isUnderline: boolean;
  isStrike: boolean;
  isSuperscript: boolean;
  isSubscript: boolean;
  isCode: boolean;
  isLink: boolean;
  textColor: string | null;
  highlight: string | null;
  list: "bulletList" | "orderedList" | "taskList" | null;
  align: Alignment;
  lineSpacing: string | null;
  spaceBefore: boolean;
  spaceAfter: boolean;
  isTable: boolean;
  isCallout: boolean;
}

function readStyle(editor: Editor): ToolbarState["style"] {
  const styles = new Set<ToolbarState["style"]>();
  const { from, to } = editor.state.selection;
  editor.state.doc.nodesBetween(from, to, (node) => {
    if (node.type.name === "heading") styles.add(`Heading ${node.attrs.level}`);
    else if (node.isTextblock) styles.add("Body");
    return !node.isTextblock;
  });
  return styles.size > 1 ? "Mixed" : [...styles][0] ?? "Body";
}

export function readToolbarState(editor: Editor): ToolbarState {
  const block = editor.isActive("heading") ? editor.getAttributes("heading") : editor.getAttributes("paragraph");
  return {
    style: readStyle(editor),
    isBold: editor.isActive("bold"),
    isItalic: editor.isActive("italic"),
    isUnderline: editor.isActive("underline"),
    isStrike: editor.isActive("strike"),
    isSuperscript: editor.isActive("superscript"),
    isSubscript: editor.isActive("subscript"),
    isCode: editor.isActive("code"),
    isLink: editor.isActive("link"),
    textColor: editor.getAttributes("textColor").color ?? null,
    highlight: editor.getAttributes("highlight").color ?? null,
    list: (["bulletList", "orderedList", "taskList"] as const).find((name) => editor.isActive(name)) ?? null,
    align: block.align ?? "left",
    lineSpacing: block.lineSpacing ?? null,
    spaceBefore: Boolean(block.spaceBefore),
    spaceAfter: Boolean(block.spaceAfter),
    isTable: editor.isActive("table"),
    isCallout: Boolean(editor.getAttributes("blockquote").callout),
  };
}

export function sameToolbarState(left: ToolbarState, right: ToolbarState | null): boolean {
  if (!right) return false;
  return (Object.keys(left) as (keyof ToolbarState)[]).every((key) => left[key] === right[key]);
}

export function hasFormattableSelection(editor: Editor): boolean {
  const { selection, doc } = editor.state;
  if (selection.empty || selection instanceof NodeSelection || selection instanceof CellSelection) return false;
  if (editor.isActive("codeBlock")) return false;
  return doc.textBetween(selection.from, selection.to, " ", "\ufffc").trim().length > 0;
}

export function selectionRect(editor: Editor): DOMRect | null {
  const { from, to } = editor.state.selection;
  if (editor.isDestroyed) return null;
  const start = editor.view.coordsAtPos(from);
  const end = editor.view.coordsAtPos(to, -1);
  const isSingleLine = Math.abs(start.top - end.top) < 4;
  const body = editor.view.dom.getBoundingClientRect();
  const left = isSingleLine ? Math.min(start.left, end.left) : body.left;
  const right = isSingleLine ? Math.max(start.right, end.right) : body.right;
  const top = Math.min(start.top, end.top);
  return new DOMRect(left, top, Math.max(1, right - left), Math.max(start.bottom, end.bottom) - top);
}
