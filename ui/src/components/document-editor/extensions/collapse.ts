import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

interface CollapseState {
  closedHeadings: number[];
  openToggles: number[];
  decorations: DecorationSet;
}

type CollapseUpdate = { heading?: number; toggle?: number; reveal?: number };

export const collapsePluginKey = new PluginKey<CollapseState>("documentCollapse");

function sectionEnd(doc: ProseMirrorNode, headingPosition: number): number {
  const heading = doc.nodeAt(headingPosition);
  let end = doc.content.size;
  let isPast = false;
  doc.forEach((node, position) => {
    if (isPast || position <= headingPosition || node.type.name !== "heading") return;
    if (node.attrs.level <= heading?.attrs.level) {
      end = position;
      isPast = true;
    }
  });
  return end;
}

function toggleButton(isOpen: boolean, getPosition: () => number | undefined, view: EditorView): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "document-toggle-button";
  button.contentEditable = "false";
  button.setAttribute("aria-expanded", String(isOpen));
  button.setAttribute("aria-label", isOpen ? "Collapse" : "Expand");
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    const position = getPosition();
    if (position === undefined) return;
    const toggle = view.state.doc.resolve(position).before(-1);
    view.dispatch(view.state.tr.setMeta(collapsePluginKey, { toggle }));
  });
  return button;
}

function buildDecorations(doc: ProseMirrorNode, closedHeadings: number[], openToggles: number[]): DecorationSet {
  const decorations: Decoration[] = [];
  let hiddenUntil = 0;
  doc.forEach((node, position) => {
    if (position < hiddenUntil) {
      decorations.push(Decoration.node(position, position + node.nodeSize, { class: "document-collapsed" }));
    } else if (node.type.name === "heading" && closedHeadings.includes(position)) {
      hiddenUntil = sectionEnd(doc, position);
      if (hiddenUntil > position + node.nodeSize) {
        decorations.push(Decoration.node(position, position + node.nodeSize, { "data-collapsed": "" }));
      }
    }
  });
  doc.descendants((node, position) => {
    if (node.type.name === "toggle") {
      const isOpen = openToggles.includes(position);
      decorations.push(
        Decoration.node(position, position + node.nodeSize, isOpen ? { "data-open": "" } : {}),
        Decoration.widget(position + 2, (view, getPosition) => toggleButton(isOpen, getPosition, view), {
          side: -1,
          ignoreSelection: true,
          stopEvent: () => true,
          key: `toggle-${isOpen}`,
        }),
      );
    }
    return node.isBlock && !node.isTextblock;
  });
  return DecorationSet.create(doc, decorations);
}

function flip(positions: number[], position: number | undefined): number[] {
  if (position === undefined) return positions;
  return positions.includes(position) ? positions.filter((entry) => entry !== position) : [...positions, position];
}

export function headingAtSelection(state: EditorState): number | null {
  let heading: number | null = null;
  const { from } = state.selection;
  state.doc.forEach((node, position) => {
    if (node.type.name === "heading" && position <= from) heading = position;
  });
  return heading;
}

export function toggleHeading(view: EditorView, heading: number) {
  view.dispatch(view.state.tr.setMeta(collapsePluginKey, { heading }));
}

export function revealPosition(view: EditorView, reveal: number) {
  view.dispatch(view.state.tr.setMeta(collapsePluginKey, { reveal }));
}

export const DocumentCollapse = Extension.create({
  name: "documentCollapse",
  addKeyboardShortcuts() {
    return {
      "Mod-Alt-Enter": () => {
        const { state, view } = this.editor;
        const { $from } = state.selection;
        for (let depth = $from.depth; depth > 0; depth -= 1) {
          if ($from.node(depth).type.name === "toggle") {
            view.dispatch(state.tr.setMeta(collapsePluginKey, { toggle: $from.before(depth) }));
            return true;
          }
        }
        const heading = headingAtSelection(state);
        if (heading === null) return false;
        toggleHeading(view, heading);
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin<CollapseState>({
        key: collapsePluginKey,
        state: {
          init: (_config, { doc }) => ({
            closedHeadings: [],
            openToggles: [],
            decorations: buildDecorations(doc, [], []),
          }),
          apply(transaction, previous) {
            const update = transaction.getMeta(collapsePluginKey) as CollapseUpdate | undefined;
            const opened = transaction.getMeta("openToggleAt") as number | undefined;
            if (!update && !transaction.docChanged) return previous;
            const keep = (type: string) => (position: number) => {
              const mapped = transaction.mapping.mapResult(position);
              return mapped.deleted || transaction.doc.nodeAt(mapped.pos)?.type.name !== type ? [] : [mapped.pos];
            };
            let closedHeadings = flip(previous.closedHeadings.flatMap(keep("heading")), update?.heading);
            let openToggles = flip(previous.openToggles.flatMap(keep("toggle")), update?.toggle);
            if (opened !== undefined && !openToggles.includes(opened)) openToggles = [...openToggles, opened];
            const { reveal } = update ?? {};
            if (reveal !== undefined) {
              closedHeadings = closedHeadings.filter(
                (heading) => reveal <= heading || reveal >= sectionEnd(transaction.doc, heading),
              );
              transaction.doc.nodesBetween(reveal, reveal, (node, position) => {
                if (node.type.name === "toggle" && !openToggles.includes(position)) openToggles = [...openToggles, position];
                return true;
              });
            }
            return {
              closedHeadings,
              openToggles,
              decorations: buildDecorations(transaction.doc, closedHeadings, openToggles),
            };
          },
        },
        props: {
          decorations: (state) => collapsePluginKey.getState(state)?.decorations,
        },
      }),
    ];
  },
});
