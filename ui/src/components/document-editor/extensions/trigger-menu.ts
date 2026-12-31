import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";

export type TriggerCharacter = "/" | "@" | ":";

export interface TriggerMatch {
  character: TriggerCharacter;
  query: string;
  from: number;
  to: number;
}

export interface TriggerMenuHandlers {
  onKeyDown: (event: KeyboardEvent) => boolean;
}

const TRIGGERS: { character: TriggerCharacter; pattern: RegExp }[] = [
  { character: "/", pattern: /(?:^|\s)\/([\p{L}\p{N} ]{0,30})$/u },
  { character: "@", pattern: /(?:^|[\s(])@([^\s@][^@\n]{0,40}|)$/ },
  { character: ":", pattern: /(?:^|\s):([a-z0-9_+-]{1,30})$/i },
];

interface TriggerState {
  match: TriggerMatch | null;
  dismissedAt: number | null;
}

export const triggerMenuKey = new PluginKey<TriggerState>("documentTriggerMenu");

function findMatch(state: EditorState): TriggerMatch | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  if (state.storedMarks?.some((mark) => mark.type.name === "code") || $from.marks().some((mark) => mark.type.name === "code")) {
    return null;
  }
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
  for (const { character, pattern } of TRIGGERS) {
    const match = before.match(pattern);
    if (!match) continue;
    const query = match[1] ?? "";
    return { character, query, from: $from.pos - query.length - 1, to: $from.pos };
  }
  return null;
}

export const TriggerMenu = Extension.create<{ handlers: () => TriggerMenuHandlers }>({
  name: "documentTriggerMenu",
  priority: 1100,
  addOptions() {
    return { handlers: () => ({ onKeyDown: () => false }) };
  },
  addProseMirrorPlugins() {
    const { options } = this;
    return [
      new Plugin<TriggerState>({
        key: triggerMenuKey,
        state: {
          init: () => ({ match: null, dismissedAt: null }),
          apply(transaction, previous, _oldState, state) {
            const isDismissed = transaction.getMeta(triggerMenuKey) === "dismiss";
            const match = findMatch(state);
            if (!match) return previous.match || previous.dismissedAt !== null ? { match: null, dismissedAt: null } : previous;
            if (isDismissed) return { match: null, dismissedAt: match.from };
            if (previous.dismissedAt === match.from) return previous;
            const isTyping = transaction.docChanged || previous.match?.from === match.from;
            return { match: isTyping ? match : null, dismissedAt: null };
          },
        },
        props: {
          handleKeyDown(view, event) {
            if (!triggerMenuKey.getState(view.state)?.match) return false;
            if (event.key === "Escape") {
              view.dispatch(view.state.tr.setMeta(triggerMenuKey, "dismiss"));
              event.stopPropagation();
              return true;
            }
            return options.handlers().onKeyDown(event);
          },
        },
      }),
    ];
  },
});

export function dismissTriggerMenu(editor: Editor) {
  editor.view.dispatch(editor.state.tr.setMeta(triggerMenuKey, "dismiss"));
}
