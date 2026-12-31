import { Mark, mergeAttributes } from "@tiptap/core";
import { HIGHLIGHT_COLORS, TEXT_COLORS, isOneOf } from "./format-options";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    documentColors: {
      setTextColor: (color: string | null) => ReturnType;
      setHighlight: (color: string | null) => ReturnType;
    };
  }
}

export const TextColorMark = Mark.create({
  name: "textColor",
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element) => element.dataset.color ?? null,
        renderHTML: ({ color }) => ({ "data-color": color }),
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: "span[data-color]",
        getAttrs: (element) => (isOneOf(TEXT_COLORS, element.dataset.color) ? null : false),
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      setTextColor:
        (color) =>
        ({ commands }) =>
          color ? commands.setMark(this.name, { color }) : commands.unsetMark(this.name),
    };
  },
});

export const HighlightMark = Mark.create({
  name: "highlight",
  addAttributes() {
    return {
      color: {
        default: "yellow",
        parseHTML: (element) =>
          isOneOf(HIGHLIGHT_COLORS, element.dataset.color) ? element.dataset.color : "yellow",
        renderHTML: ({ color }) => ({ "data-color": color }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "mark" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["mark", mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      setHighlight:
        (color) =>
        ({ commands }) =>
          color ? commands.setMark(this.name, { color }) : commands.unsetMark(this.name),
    };
  },
});
