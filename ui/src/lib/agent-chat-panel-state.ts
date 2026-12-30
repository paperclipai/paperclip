const STORAGE_VERSION = 1;
const MAX_CHAT_STATES = 100;
const LOCAL_BOARD_USER_SCOPE = "__local_board__";

interface StoredAgentChatPanelEntry {
  visible: boolean;
  updatedAt: number;
}

interface AgentChatPanelStore {
  version: number;
  chats: Record<string, StoredAgentChatPanelEntry>;
}

function normalizeUserScope(userId: string | null | undefined): string {
  const trimmed = typeof userId === "string" ? userId.trim() : "";
  return trimmed.length > 0 ? trimmed : LOCAL_BOARD_USER_SCOPE;
}

export function agentChatPanelStorageKey(companyId: string, userId: string | null | undefined): string {
  return `paperclip:agent-chat-panel-visible:v${STORAGE_VERSION}:${normalizeUserScope(userId)}:${companyId}`;
}

export function agentChatPanelScopeKey(
  companyId: string,
  userId: string | null | undefined,
  agentId: string,
): string {
  return `agent-chat:${companyId}:${normalizeUserScope(userId)}:${agentId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseEntry(value: unknown): StoredAgentChatPanelEntry | null {
  if (!isRecord(value) || typeof value.visible !== "boolean") return null;
  return {
    visible: value.visible,
    updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  };
}

function readStore(companyId: string, userId: string | null | undefined): AgentChatPanelStore {
  if (typeof window === "undefined") return { version: STORAGE_VERSION, chats: {} };
  try {
    const raw = window.localStorage.getItem(agentChatPanelStorageKey(companyId, userId));
    if (!raw) return { version: STORAGE_VERSION, chats: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== STORAGE_VERSION || !isRecord(parsed.chats)) {
      return { version: STORAGE_VERSION, chats: {} };
    }
    const chats: Record<string, StoredAgentChatPanelEntry> = {};
    for (const [agentId, entry] of Object.entries(parsed.chats)) {
      const parsedEntry = parseEntry(entry);
      if (parsedEntry) chats[agentId] = parsedEntry;
    }
    return { version: STORAGE_VERSION, chats };
  } catch {
    return { version: STORAGE_VERSION, chats: {} };
  }
}

export function readAgentChatPanelVisible(
  companyId: string,
  userId: string | null | undefined,
  agentId: string,
): boolean | null {
  if (!companyId || !agentId) return null;
  const entry = readStore(companyId, userId).chats[agentId];
  return entry ? entry.visible : null;
}

export function writeAgentChatPanelVisible(
  companyId: string,
  userId: string | null | undefined,
  agentId: string,
  visible: boolean,
  updatedAt = Date.now(),
): void {
  if (typeof window === "undefined" || !companyId || !agentId) return;
  try {
    const store = readStore(companyId, userId);
    const chats: Record<string, StoredAgentChatPanelEntry> = {
      ...store.chats,
      [agentId]: { visible, updatedAt },
    };
    const retained = Object.entries(chats)
      .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
      .slice(0, MAX_CHAT_STATES);
    window.localStorage.setItem(
      agentChatPanelStorageKey(companyId, userId),
      JSON.stringify({
        version: STORAGE_VERSION,
        chats: Object.fromEntries(retained),
      } satisfies AgentChatPanelStore),
    );
  } catch {
    // Storage is an enhancement; panel behavior stays usable when unavailable.
  }
}
