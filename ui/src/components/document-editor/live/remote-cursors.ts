import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { DocumentLivePeer, DocumentLiveSelection } from "@paperclipai/shared/document-live";

const LABEL_MS = 2_500;
export const LIVE_COLORS = 8;

export function peerLabel(peer: DocumentLivePeer, self: DocumentLivePeer | null): string {
  return peer.userId === self?.userId ? "You (other window)" : peer.name;
}

export interface RemoteCursor extends DocumentLiveSelection {
  peer: DocumentLivePeer;
  label: string;
  movedAt: number;
}

interface CursorState {
  cursors: ReadonlyMap<string, RemoteCursor>;
  decorations: DecorationSet;
}

const cursorsKey = new PluginKey<CursorState>("documentRemoteCursors");

function createCaret({ peer, label, movedAt }: RemoteCursor): HTMLElement {
  const caret = document.createElement("span");
  caret.className = "document-live-caret";
  caret.contentEditable = "false";
  caret.dataset.liveColor = String(peer.color % LIVE_COLORS);
  caret.dataset.testid = "document-live-caret";
  const name = document.createElement("span");
  name.className = "document-live-caret-label";
  name.textContent = label;
  caret.append(name);
  const remaining = movedAt + LABEL_MS - Date.now();
  if (remaining > 0) {
    caret.dataset.active = "";
    setTimeout(() => delete caret.dataset.active, remaining);
  }
  return caret;
}

function decorate(state: EditorState, cursors: ReadonlyMap<string, RemoteCursor>): DecorationSet {
  const { doc } = state;
  const clamp = (position: number) => Math.max(0, Math.min(position, doc.content.size));
  const decorations = [...cursors.values()].flatMap((cursor) => {
    const [anchor, head] = [clamp(cursor.anchor), clamp(cursor.head)];
    const caret = Decoration.widget(head, () => createCaret(cursor), {
      side: head < anchor ? -1 : 1,
      ignoreSelection: true,
      key: `live-${cursor.peer.id}-${cursor.peer.color}-${cursor.label}-${cursor.movedAt}`,
    });
    if (anchor === head) return [caret];
    const selection = Decoration.inline(Math.min(anchor, head), Math.max(anchor, head), {
      class: "document-live-selection",
      "data-live-color": String(cursor.peer.color % LIVE_COLORS),
    });
    return [selection, caret];
  });
  return DecorationSet.create(doc, decorations);
}

export const DocumentRemoteCursors = Extension.create({
  name: "documentRemoteCursors",
  addProseMirrorPlugins() {
    return [
      new Plugin<CursorState>({
        key: cursorsKey,
        state: {
          init: () => ({ cursors: new Map(), decorations: DecorationSet.empty }),
          apply(transaction, previous, _before, state) {
            const update = transaction.getMeta(cursorsKey) as ReadonlyMap<string, RemoteCursor> | undefined;
            const current = update ?? previous.cursors;
            if (current.size === 0) return update ? { cursors: current, decorations: DecorationSet.empty } : previous;
            if (!update && !transaction.docChanged) return previous;
            const cursors = update ?? new Map([...current].map(([id, cursor]) => [id, {
              ...cursor,
              anchor: transaction.mapping.map(cursor.anchor, -1),
              head: transaction.mapping.map(cursor.head, -1),
            }]));
            return { cursors, decorations: decorate(state, cursors) };
          },
        },
        props: { decorations: (state) => cursorsKey.getState(state)?.decorations },
      }),
    ];
  },
});

export function remoteCursors(state: EditorState): ReadonlyMap<string, RemoteCursor> {
  return cursorsKey.getState(state)?.cursors ?? new Map();
}

export function setRemoteCursors(editor: Editor, cursors: ReadonlyMap<string, RemoteCursor>) {
  if (editor.isDestroyed || (cursors.size === 0 && remoteCursors(editor.state).size === 0)) return;
  editor.view.dispatch(editor.state.tr.setMeta(cursorsKey, cursors).setMeta("addToHistory", false));
}
