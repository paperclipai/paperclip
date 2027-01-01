import { Extension } from "@tiptap/core";
import { ALIGNMENTS, LINE_SPACINGS, MAX_INDENT, isOneOf, readIndent, type Alignment } from "./format-options";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    blockFormat: {
      setAlignment: (align: Alignment) => ReturnType;
      setLineSpacing: (lineSpacing: string | null) => ReturnType;
      toggleParagraphSpace: (side: "spaceBefore" | "spaceAfter") => ReturnType;
      changeIndent: (delta: 1 | -1) => ReturnType;
    };
  }
}

const FORMATTED_TYPES = ["paragraph", "heading"];

export interface BlockFormatAttributes {
  align: Alignment | null;
  lineSpacing: string | null;
  spaceBefore: boolean;
  spaceAfter: boolean;
  indent: number;
}

export const BlockFormat = Extension.create({
  name: "blockFormat",

  addGlobalAttributes() {
    return [
      {
        types: FORMATTED_TYPES,
        attributes: {
          align: {
            default: null,
            parseHTML: (element) => {
              const value = element.dataset.align ?? element.style.textAlign;
              return isOneOf(ALIGNMENTS, value) && value !== "left" ? value : null;
            },
            renderHTML: ({ align }) => (align ? { "data-align": align } : {}),
          },
          lineSpacing: {
            default: null,
            parseHTML: (element) => {
              const value = element.dataset.lineSpacing;
              return LINE_SPACINGS.some((spacing) => spacing.value === value) ? value : null;
            },
            renderHTML: ({ lineSpacing }) => (lineSpacing ? { "data-line-spacing": lineSpacing } : {}),
          },
          spaceBefore: {
            default: false,
            parseHTML: (element) => element.hasAttribute("data-space-before"),
            renderHTML: ({ spaceBefore }) => (spaceBefore ? { "data-space-before": "" } : {}),
          },
          spaceAfter: {
            default: false,
            parseHTML: (element) => element.hasAttribute("data-space-after"),
            renderHTML: ({ spaceAfter }) => (spaceAfter ? { "data-space-after": "" } : {}),
          },
          indent: {
            default: 0,
            parseHTML: (element) => readIndent(element.dataset.indent),
            renderHTML: ({ indent }) => (indent ? { "data-indent": String(indent) } : {}),
          },
        },
      },
    ];
  },

  addCommands() {
    const update =
      (change: (attrs: Record<string, unknown>) => Record<string, unknown>) =>
      ({ tr, state, dispatch }: { tr: any; state: any; dispatch?: unknown }) => {
        const { from, to } = state.selection;
        let changed = false;
        state.doc.nodesBetween(from, to, (node: any, pos: number) => {
          if (!FORMATTED_TYPES.includes(node.type.name)) return;
          const next = { ...node.attrs, ...change(node.attrs) };
          if (Object.keys(next).every((key) => next[key] === node.attrs[key])) return;
          changed = true;
          if (dispatch) tr.setNodeMarkup(pos, undefined, next);
        });
        return changed;
      };
    return {
      setAlignment: (align) => update(() => ({ align: align === "left" ? null : align })),
      setLineSpacing: (lineSpacing) =>
        update((attrs) => ({ lineSpacing: attrs.lineSpacing === lineSpacing ? null : lineSpacing })),
      toggleParagraphSpace: (side) => update((attrs) => ({ [side]: !attrs[side] })),
      changeIndent: (delta) =>
        ({ editor, commands, ...props }) => {
          const list = ["taskItem", "listItem"].find((name) => editor.isActive(name));
          if (list) return delta > 0 ? commands.sinkListItem(list) : commands.liftListItem(list);
          return update((attrs) => ({
            indent: Math.max(0, Math.min(MAX_INDENT, Number(attrs.indent ?? 0) + delta)),
          }))(props);
        },
    };
  },
});
