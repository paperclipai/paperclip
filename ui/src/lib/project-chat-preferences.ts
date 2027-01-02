import type { Agent } from "@paperclipai/shared";

export interface ProjectChatPreference {
  agentId?: string | null;
  peopleOnly?: boolean;
  sidebarOpen?: boolean;
}

const STORAGE_KEY_PREFIX = "paperclip.projectChatPrefs";
const memoryFallback = new Map<string, ProjectChatPreference>();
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
    memoryFallback.delete(key);
    return {};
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

export function resolveProjectChatSidebarOpen(pref: ProjectChatPreference): boolean {
  return pref.sidebarOpen ?? true;
}
