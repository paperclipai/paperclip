import { Node, mergeAttributes } from "@tiptap/core";
import { CALLOUT_KINDS, isOneOf, type CalloutKind } from "./format-options";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    documentBlocks: {
      setCallout: (kind: CalloutKind | null) => ReturnType;
      insertToggle: () => ReturnType;
      insertFootnote: () => ReturnType;
    };
  }
}

export const DocumentBlockquote = Node.create({
  name: "blockquote",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes() {
    return {
      callout: {
        default: null,
        parseHTML: (element) =>
          isOneOf(CALLOUT_KINDS, element.dataset.callout) ? element.dataset.callout : null,
        renderHTML: ({ callout }) => (callout ? { "data-callout": callout } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "blockquote" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["blockquote", mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      setCallout:
        (callout) =>
        ({ commands, editor }) =>
          editor.isActive(this.name)
            ? commands.updateAttributes(this.name, { callout })
            : commands.wrapIn(this.name, { callout }),
    };
  },
  addKeyboardShortcuts() {
    return { "Mod-Shift-b": () => this.editor.commands.toggleWrap(this.name) };
  },
});

export const ToggleSummary = Node.create({
  name: "toggleSummary",
  content: "inline*",
  defining: true,
  selectable: false,
  parseHTML() {
    return [{ tag: "summary" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["summary", mergeAttributes(HTMLAttributes), 0];
  },
});

export const Toggle = Node.create({
  name: "toggle",
  group: "block",
  content: "toggleSummary block+",
  defining: true,
  parseHTML() {
    return [{ tag: "details" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["details", mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      insertToggle:
        () =>
        ({ state, tr, dispatch }) => {
          const { $from } = state.selection;
          if (!$from.parent.isTextblock || $from.parent.type.name === "toggleSummary") return false;
          const { toggle, toggleSummary, paragraph } = state.schema.nodes;
          const container = $from.node(-1);
          if (!container.canReplaceWith($from.index(-1), $from.indexAfter(-1), toggle!)) return false;
          if (dispatch) {
            const start = $from.before();
            tr.replaceWith(
              start,
              $from.after(),
              toggle!.create(null, [toggleSummary!.create(null, $from.parent.content), paragraph!.create()]),
            );
            tr.setMeta("openToggleAt", start);
          }
          return true;
        },
    };
  },
});

export const FootnoteDefinition = Node.create({
  name: "footnoteDefinition",
  group: "block",
  content: "block+",
  defining: true,
  isolating: true,
  addAttributes() {
    return {
      identifier: {
        default: "",
        parseHTML: (element) => element.dataset.footnoteDefinition ?? "",
        renderHTML: ({ identifier }) => ({ "data-footnote-definition": identifier }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-footnote-definition]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes), 0];
  },
  addCommands() {
    return {
      insertFootnote:
        () =>
        ({ state, tr, dispatch, chain }) => {
          const used = new Set<string>();
          state.doc.descendants((node) => {
            if (node.attrs.identifier) used.add(String(node.attrs.identifier));
          });
          let next = 1;
          while (used.has(String(next))) next += 1;
          const identifier = String(next);
          const { footnoteReference, footnoteDefinition, paragraph } = state.schema.nodes;
          const { $from } = state.selection;
          if (!$from.parent.inlineContent || !$from.parent.type.validContent) return false;
          if (!$from.parent.canReplaceWith($from.index(), $from.index(), footnoteReference!)) return false;
          if (dispatch) {
            tr.insert(state.selection.to, footnoteReference!.create({ identifier }));
            const end = tr.doc.content.size;
            tr.insert(end, footnoteDefinition!.create({ identifier }, paragraph!.create()));
            return chain().setTextSelection(end + 2).scrollIntoView().run();
          }
          return true;
        },
    };
  },
});

export const TableOfContents = Node.create({
  name: "tableOfContents",
  group: "block",
  atom: true,
  parseHTML() {
    return [{ tag: "nav[data-table-of-contents]" }];
  },
  renderHTML() {
    return ["nav", { "data-table-of-contents": "" }];
  },
});

export const RawBlock = Node.create({
  name: "rawBlock",
  group: "block",
  atom: true,
  addAttributes() {
    return {
      source: {
        default: "",
        parseHTML: (element) => element.textContent ?? "",
        renderHTML: () => ({}),
      },
      kind: {
        default: "html",
        parseHTML: (element) => element.dataset.rawBlock ?? "html",
        renderHTML: ({ kind }) => ({ "data-raw-block": kind }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "pre[data-raw-block]", priority: 100 }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["pre", mergeAttributes(HTMLAttributes), node.attrs.source];
  },
});

const mediaAttributes = {
  src: { default: "" },
  title: { default: null },
  width: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute("width"),
  },
  align: {
    default: null,
    parseHTML: (element: HTMLElement) => element.dataset.align ?? null,
    renderHTML: ({ align }: Record<string, unknown>) => (align ? { "data-align": align } : {}),
  },
};

export const DocumentImage = Node.create({
  name: "image",
  group: "inline",
  inline: true,
  atom: true,
  draggable: true,
  addAttributes() {
    return { ...mediaAttributes, alt: { default: "" } };
  },
  parseHTML() {
    return [{ tag: "img[src]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["img", mergeAttributes(HTMLAttributes)];
  },
});

export const DocumentVideo = Node.create({
  name: "video",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes() {
    return mediaAttributes;
  },
  parseHTML() {
    return [{ tag: "video[src]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["video", mergeAttributes({ controls: "", preload: "metadata" }, HTMLAttributes)];
  },
});
