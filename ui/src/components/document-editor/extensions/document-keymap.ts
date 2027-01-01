import { Extension, type Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { redo } from "@tiptap/pm/history";

export interface DocumentKeymapHandlers {
  openLinkEditor: () => void;
  openComment: () => void;
  toggleComments: () => void;
  toggleMarginComments: () => void;
  openShortcuts: () => void;
  openToolbar: () => void;
  submit: () => boolean;
  openHref: (href: string) => void;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    documentKeymap: {
      moveBlock: (direction: 1 | -1) => ReturnType;
    };
  }
}

const REPEATABLE_TABLE_ACTIONS = ["addRowAfter", "addRowBefore", "addColumnAfter", "addColumnBefore", "deleteRow", "deleteColumn"] as const;
export type RepeatableTableAction = (typeof REPEATABLE_TABLE_ACTIONS)[number];

const lastTableAction = new WeakMap<Editor, RepeatableTableAction>();

export function runTableAction(editor: Editor, action: RepeatableTableAction): boolean {
  lastTableAction.set(editor, action);
  return editor.chain().focus()[action]().run();
}

function hrefAtSelection(editor: Editor): string | null {
  const { selection } = editor.state;
  if (selection instanceof NodeSelection && selection.node.attrs.href) return selection.node.attrs.href;
  return editor.getAttributes("link").href ?? null;
}

export const DocumentKeymap = Extension.create<{ handlers: () => DocumentKeymapHandlers }>({
  name: "documentKeymap",
  priority: 1000,

  addOptions() {
    return {
      handlers: () => ({
        openLinkEditor: () => undefined,
        openComment: () => undefined,
        toggleComments: () => undefined,
        toggleMarginComments: () => undefined,
        openShortcuts: () => undefined,
        openToolbar: () => undefined,
        submit: () => false,
        openHref: () => undefined,
      }),
    };
  },

  addCommands() {
    return {
      moveBlock:
        (direction) =>
        ({ state, tr, dispatch }) => {
          const { $from, $to } = state.selection;
          const start = $from.index(0);
          const end = $to.indexAfter(0) || $to.index(0) + 1;
          const { doc } = state;
          if (direction < 0 ? start === 0 : end >= doc.childCount) return false;
          if (!dispatch) return true;
          const children = Array.from({ length: doc.childCount }, (_, index) => doc.child(index));
          const offset = (index: number) => children.slice(0, index).reduce((size, node) => size + node.nodeSize, 0);
          const moved = children.slice(start, end);
          const neighbour = direction < 0 ? children[start - 1]! : children[end]!;
          const from = offset(direction < 0 ? start - 1 : start);
          const to = offset(direction < 0 ? end : end + 1);
          tr.replaceWith(from, to, direction < 0 ? [...moved, neighbour] : [neighbour, ...moved]);
          const shift = direction < 0 ? -neighbour.nodeSize : neighbour.nodeSize;
          const { selection } = state;
          if (selection instanceof NodeSelection) {
            tr.setSelection(NodeSelection.create(tr.doc, selection.from + shift));
          } else {
            tr.setSelection(TextSelection.create(tr.doc, selection.anchor + shift, selection.head + shift));
          }
          tr.scrollIntoView();
          return true;
        },
    };
  },

  addKeyboardShortcuts() {
    const run = (action: (handlers: DocumentKeymapHandlers) => void) => () => {
      action(this.options.handlers());
      return true;
    };
    const { editor } = this;
    const changeIndent = (delta: 1 | -1) => () => {
      if (editor.isActive("codeBlock")) return false;
      if (editor.isActive("table")) return false;
      editor.commands.changeIndent(delta);
      return true;
    };
    const headings = Object.fromEntries(
      [1, 2, 3, 4, 5, 6].map((level) => [
        `Mod-Alt-${level}`,
        () => editor.commands.toggleHeading({ level: level as 1 | 2 | 3 | 4 | 5 | 6 }),
      ]),
    );
    return {
      ...headings,
      "Mod-Alt-0": () => editor.commands.setParagraph(),
      "Mod-Shift-x": () => editor.commands.toggleStrike(),
      "Mod-Shift-s": () => editor.commands.toggleStrike(),
      "Mod-.": () => editor.commands.toggleSuperscript(),
      "Mod-,": () => editor.commands.toggleSubscript(),
      "Mod-Shift-b": () => editor.commands.toggleWrap("blockquote"),
      "Mod-Alt-c": () => editor.commands.toggleCodeBlock(),
      "Mod-k": run((handlers) => handlers.openLinkEditor()),
      "Mod-Alt-m": run((handlers) => handlers.openComment()),
      "Alt-c": run((handlers) => handlers.toggleComments()),
      "Alt-Shift-c": run((handlers) => handlers.toggleMarginComments()),
      "Mod-/": run((handlers) => handlers.openShortcuts()),
      F6: run((handlers) => handlers.openToolbar()),
      "Mod-F6": run((handlers) => handlers.openToolbar()),
      "Alt-F10": run((handlers) => handlers.openToolbar()),
      "Mod-]": () => {
        editor.commands.changeIndent(1);
        return true;
      },
      "Mod-[": () => {
        editor.commands.changeIndent(-1);
        return true;
      },
      Tab: changeIndent(1),
      "Shift-Tab": changeIndent(-1),
      "Alt-Shift-ArrowUp": () => editor.commands.moveBlock(-1),
      "Alt-Shift-ArrowDown": () => editor.commands.moveBlock(1),
      "Alt-Enter": () => {
        const href = hrefAtSelection(editor);
        if (!href) return false;
        this.options.handlers().openHref(href);
        return true;
      },
      "Mod-y": () => {
        const action = lastTableAction.get(editor);
        if (action && editor.isActive("table")) return runTableAction(editor, action);
        return redo(editor.state, editor.view.dispatch);
      },
      "Mod-Enter": () => {
        if (editor.isActive("taskItem")) {
          return editor.commands.updateAttributes("taskItem", {
            checked: !editor.getAttributes("taskItem").checked,
          });
        }
        return this.options.handlers().submit();
      },
      Escape: () => {
        editor.commands.blur();
        return false;
      },
    };
  },
});
