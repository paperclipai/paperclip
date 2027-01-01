import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { groupImageResources } from "../task-chat/image-resources";
import { isShareable } from "./share-items";
import type { AvatarAgent } from "@/components/AgentAvatar";

export interface ChatShareDraftRecipient {
  kind: "user" | "agent";
  id: string;
  name: string;
  image: string | null;
  agent?: AvatarAgent;
}

/** What the share form holds. It lives with the selection so Back keeps it. */
export interface ChatShareDraft {
  recipients: readonly ChatShareDraftRecipient[];
  note: string;
}

const EMPTY_DRAFT: ChatShareDraft = { recipients: [], note: "" };

/**
 * What a send has already delivered, so a retry after a partial failure sends
 * only what is still owed. It lives with the selection so Back keeps it.
 * `recorded` holds everyone already named on a share record, people and agents.
 * Each agent keeps one request id, which the chat route uses to drop a repeat
 * of the same message. `messages` holds, for each recorded agent, the message
 * as it was when the record was saved: a retry sends that text, so the agent
 * reads the note the record shows, whatever the sender has typed since.
 * `shareRequest` is a save that has not been answered yet. A retry sends its
 * id again, so the server returns the share that save made, if it made one.
 * It keeps the excerpt of each attempt by the items that attempt asked for:
 * the share that comes back is of one of them, and an agent must be sent
 * that excerpt, whatever is selected now.
 */
export interface ChatShareDelivery {
  recorded: Set<string>;
  agents: Set<string>;
  requestIds: Map<string, string>;
  messages: Map<string, string>;
  shareRequest: { id: string; sent: boolean; excerpts: Map<string, string> } | null;
}

const newDelivery = (): ChatShareDelivery => ({
  recorded: new Set(),
  agents: new Set(),
  requestIds: new Map(),
  messages: new Map(),
  shareRequest: null,
});

export type ChatShareStage = "rest" | "selecting" | "share";

export interface ChatShareSelection {
  stage: ChatShareStage;
  /** Shareable thread rows, in thread order. */
  rows: readonly TaskChatItem[];
  picked: readonly TaskChatItem[];
  count: number;
  isSelected: (id: string) => boolean;
  /** Whether this thread row can be picked. A set lookup, so every row can ask on every render. */
  isShareable: (id: string) => boolean;
  /** Enters selection. With an id, that row starts as the only one picked. */
  begin: (id?: string) => void;
  toggle: (id: string, range?: boolean) => void;
  selectAll: () => void;
  clear: () => void;
  cancel: () => void;
  /**
   * Names the selection in progress. Cancel starts a new one, so work that
   * finishes later can tell whether the selection it began in is still open.
   */
  attempt: () => number;
  setStage: (stage: ChatShareStage) => void;
  /** Kept from the first Share until Cancel or a completed send. */
  draft: ChatShareDraft;
  setDraft: (update: (current: ChatShareDraft) => ChatShareDraft) => void;
  /**
   * The delivery record of the selection in progress. Cancel starts a new
   * one, so a send that began earlier keeps writing to its own.
   */
  delivery: () => ChatShareDelivery;
}

const ChatShareSelectionContext = createContext<ChatShareSelection | null>(null);

/** Null outside a provider and inside one that is off, which is how the thread renders with Chat sharing off. */
export function useChatShareSelection(): ChatShareSelection | null {
  return useContext(ChatShareSelectionContext);
}

const NO_ROWS: readonly TaskChatItem[] = [];

/**
 * `enabled` turns sharing off without taking the provider out of the tree.
 * The thread stays mounted when the setting arrives or goes away, so the
 * composer keeps a draft or an upload in progress. While off, readers get
 * null, the same as with no provider.
 */
export function ChatShareSelectionProvider({
  items,
  enabled = true,
  children,
}: {
  items: readonly TaskChatItem[];
  enabled?: boolean;
  children: ReactNode;
}) {
  const rows = useMemo(() => (enabled ? groupImageResources(items).filter(isShareable) : NO_ROWS), [enabled, items]);
  const ids = useMemo(() => rows.map((row) => row.id), [rows]);
  const idSet = useMemo(() => new Set(ids), [ids]);
  const [stage, setStage] = useState<ChatShareStage>("rest");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [draft, setDraft] = useState<ChatShareDraft>(EMPTY_DRAFT);
  const anchor = useRef<string | null>(null);
  const attemptRef = useRef(0);
  const attempt = useCallback(() => attemptRef.current, []);
  const deliveryRef = useRef<ChatShareDelivery | null>(null);
  const delivery = useCallback(() => (deliveryRef.current ??= newDelivery()), []);

  const toggle = useCallback(
    (id: string, range = false) => {
      const from = anchor.current ? ids.indexOf(anchor.current) : -1;
      const to = ids.indexOf(id);
      setSelected((current) => {
        const next = new Set(current);
        if (range && from >= 0 && to >= 0) {
          for (let index = Math.min(from, to); index <= Math.max(from, to); index += 1) next.add(ids[index]!);
        } else if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return next;
      });
      anchor.current = id;
    },
    [ids],
  );
  const begin = useCallback((id?: string) => {
    setStage("selecting");
    if (id) {
      setSelected(new Set([id]));
      anchor.current = id;
    }
  }, []);
  const cancel = useCallback(() => {
    setStage("rest");
    setSelected(new Set());
    setDraft(EMPTY_DRAFT);
    anchor.current = null;
    attemptRef.current += 1;
    deliveryRef.current = null;
  }, []);
  const selectAll = useCallback(() => setSelected(new Set(ids)), [ids]);
  const clear = useCallback(() => setSelected(new Set()), []);
  // A selection must not come back when sharing is turned on again.
  useEffect(() => {
    if (!enabled) cancel();
  }, [enabled, cancel]);

  const value = useMemo<ChatShareSelection>(() => {
    const picked = rows.filter((row) => selected.has(row.id));
    return {
      stage,
      rows,
      picked,
      count: picked.length,
      isSelected: (id) => selected.has(id),
      isShareable: (id) => idSet.has(id),
      begin,
      toggle,
      selectAll,
      clear,
      cancel,
      attempt,
      setStage,
      draft,
      setDraft,
      delivery,
    };
  }, [stage, rows, idSet, selected, draft, begin, toggle, selectAll, clear, cancel, attempt, delivery]);

  return <ChatShareSelectionContext.Provider value={enabled ? value : null}>{children}</ChatShareSelectionContext.Provider>;
}
