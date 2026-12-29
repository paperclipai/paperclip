import type { Agent } from "@paperclipai/shared";

export interface ProjectChatPreference {
  agentId?: string | null;
  peopleOnly?: boolean;
  sidebarOpen?: boolean;
}

const STORAGE_KEY_PREFIX = "paperclip.projectChatPrefs";
const memoryFallback = new Map<string, ProjectChatPreference>();
/** Keys whose latest write failed to persist to browser storage; in-memory state takes precedence until a later write succeeds. */
const dirtyMemoryKeys = new Set<string>();

function storageKey(companyId: string, userId: string | null | undefined, projectId: string): string {
  return `${STORAGE_KEY_PREFIX}:${companyId}:${userId ?? "__local_board__"}:${projectId}`;
}

function parsePreference(raw: string | null): ProjectChatPreference {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const record = parsed as Record<string, unknown>;
    const pref: ProjectChatPreference = {};
    if (typeof record.agentId === "string" && record.agentId.length > 0) {
      pref.agentId = record.agentId;
    }
    if (record.peopleOnly === true) pref.peopleOnly = true;
    if (typeof record.sidebarOpen === "boolean") {
      pref.sidebarOpen = record.sidebarOpen;
    }
    return pref;
  } catch {
    return {};
  }
}

export function readProjectChatPreference(
  companyId: string,
  userId: string | null | undefined,
  projectId: string,
): ProjectChatPreference {
  const key = storageKey(companyId, userId, projectId);
  if (dirtyMemoryKeys.has(key)) {
    const pending = memoryFallback.get(key);
    if (pending) return { ...pending };
  }
  try {
    const raw = window.localStorage.getItem(key);
    if (raw !== null) return parsePreference(raw);
    const fallback = memoryFallback.get(key);
    return fallback ? { ...fallback } : {};
  } catch {
    const fallback = memoryFallback.get(key);
    return fallback ? { ...fallback } : {};
  }
}

export function saveProjectChatPreference(
  companyId: string,
  userId: string | null | undefined,
  projectId: string,
  patch: ProjectChatPreference,
): ProjectChatPreference {
  const key = storageKey(companyId, userId, projectId);
  const current = readProjectChatPreference(companyId, userId, projectId);
  const next: ProjectChatPreference = {
    ...current,
    ...patch,
  };
  if (next.agentId === null || next.agentId === "") {
    delete next.agentId;
  }
  memoryFallback.set(key, next);
  try {
    window.localStorage.setItem(key, JSON.stringify(next));
    dirtyMemoryKeys.delete(key);
  } catch {
    // Prefer the pending in-memory value on subsequent reads when storage writes fail.
    dirtyMemoryKeys.add(key);
  }
  return next;
}

export function clearProjectChatPreferenceMemory(): void {
  memoryFallback.clear();
  dirtyMemoryKeys.clear();
}

export function isSelectableChatAgent(agent: Agent): boolean {
  return agent.status !== "terminated" && agent.status !== "pending_approval";
}

/**
 * Resolve which agent should be active in a project chat:
 * 1. Saved per-project agent (if still available and not terminated)
 * 2. The current user's primary agent (if selectable)
 * 3. First selectable agent in the company roster
 */
export function resolveProjectChatAgentId({
  agents,
  primaryAgentId,
  savedAgentId,
}: {
  agents: readonly Agent[];
  primaryAgentId?: string | null;
  savedAgentId?: string | null;
}): string | null {
  if (savedAgentId) {
    const saved = agents.find((agent) => agent.id === savedAgentId && agent.status !== "terminated");
    if (saved) return saved.id;
  }
  if (primaryAgentId) {
    const primary = agents.find((agent) => agent.id === primaryAgentId && isSelectableChatAgent(agent));
    if (primary) return primary.id;
  }
  const fallback = agents.find(isSelectableChatAgent);
  return fallback?.id ?? null;
}

/** Right tasks sidebar defaults to open unless the user closed it for this project. */
export function resolveProjectChatSidebarOpen(pref: ProjectChatPreference): boolean {
  return pref.sidebarOpen ?? true;
}
