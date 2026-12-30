import type { Agent, Issue, Project } from "@paperclipai/shared";
import { agentChatPinKey, projectPinKey, taskPinKey } from "./navigation-pin-keys";
import { parseRecentActivityTimestamp, type RecentTaskEntry } from "./recent-tasks";

export const COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX = "paperclip.coordinator.recentProjects.v1:";
export const COORDINATOR_PROJECT_VISITS_UPDATED_EVENT = "paperclip:coordinator-project-visits-updated";
export const MAX_COORDINATOR_PROJECT_VISITS = 50;

export interface CoordinatorProjectVisits {
  scope: string;
  entries: Record<string, number>;
}

export type CoordinatorRecentItem =
  | { kind: "task"; id: string; time: number; task: RecentTaskEntry }
  | { kind: "chat"; id: string; time: number; agent: Agent }
  | { kind: "project"; id: string; time: number; project: Project };

export function getCoordinatorProjectVisitsScope(
  companyId: string,
  userId: string | null | undefined,
): string {
  return `${companyId}:${userId ?? "__local_board__"}`;
}

function storageKeyForScope(scope: string): string {
  return `${COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX}${encodeURIComponent(scope)}`;
}

const snapshotCache = new Map<string, { raw: string | null; value: CoordinatorProjectVisits }>();
const memoryFallback = new Map<string, CoordinatorProjectVisits>();

function emptyVisits(scope: string): CoordinatorProjectVisits {
  return { scope, entries: {} };
}

function normalizeProjectVisitEntries(rawEntries: unknown): Record<string, number> {
  if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) return {};
  const valid: Array<[string, number]> = [];
  for (const [projectId, timestamp] of Object.entries(rawEntries as Record<string, unknown>)) {
    if (!projectId) continue;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) continue;
    valid.push([projectId, timestamp]);
  }
  if (valid.length > MAX_COORDINATOR_PROJECT_VISITS) {
    valid.sort((a, b) => b[1] - a[1]);
    valid.length = MAX_COORDINATOR_PROJECT_VISITS;
  }
  return Object.fromEntries(valid);
}

export function readCoordinatorProjectVisits(scope: string): CoordinatorProjectVisits {
  if (!scope) return emptyVisits("");
  const key = storageKeyForScope(scope);
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(key);
      const cached = snapshotCache.get(scope);
      if (cached && cached.raw === raw) return cached.value;
      const entries = raw ? normalizeProjectVisitEntries(JSON.parse(raw)) : {};
      const value: CoordinatorProjectVisits = { scope, entries };
      snapshotCache.set(scope, { raw, value });
      memoryFallback.set(scope, value);
      return value;
    } catch {
      // Fall through to in-memory fallback when browser storage is unavailable or corrupted.
    }
  }
  const existing = memoryFallback.get(scope);
  if (existing) return existing;
  const fallback = emptyVisits(scope);
  memoryFallback.set(scope, fallback);
  return fallback;
}

export function recordProjectRecentVisit(
  previous: CoordinatorProjectVisits,
  scope: string,
  project: Pick<Project, "id" | "updatedAt">,
  now = Date.now(),
): CoordinatorProjectVisits {
  const scopedEntries = previous.scope === scope ? previous.entries : {};
  if (previous.scope === scope && Object.prototype.hasOwnProperty.call(scopedEntries, project.id)) {
    return previous;
  }
  const updatedAt = parseRecentActivityTimestamp(project.updatedAt);
  const visitedAt = Number.isFinite(now) && now > 0 ? now : Date.now();
  const recordedAt = updatedAt !== null ? Math.max(visitedAt, updatedAt) : visitedAt;
  return {
    scope,
    entries: normalizeProjectVisitEntries({ ...scopedEntries, [project.id]: recordedAt }),
  };
}

export function persistCoordinatorProjectVisit(
  companyId: string,
  userId: string | null | undefined,
  project: Pick<Project, "id" | "updatedAt">,
  now = Date.now(),
): CoordinatorProjectVisits {
  const scope = getCoordinatorProjectVisitsScope(companyId, userId);
  const previous = readCoordinatorProjectVisits(scope);
  const next = recordProjectRecentVisit(previous, scope, project, now);
  if (next === previous) return previous;
  memoryFallback.set(scope, next);
  const raw = JSON.stringify(next.entries);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(storageKeyForScope(scope), raw);
      snapshotCache.set(scope, { raw, value: next });
    } catch {
      // In-memory fallback still keeps the visit visible for the current session.
      snapshotCache.delete(scope);
    }
    window.dispatchEvent(
      new CustomEvent<{ scope: string }>(COORDINATOR_PROJECT_VISITS_UPDATED_EVENT, {
        detail: { scope },
      }),
    );
  }
  return next;
}

export function subscribeCoordinatorProjectVisits(
  scope: string,
  listener: () => void,
): () => void {
  if (typeof window === "undefined" || !scope) return () => {};
  const key = storageKeyForScope(scope);
  const onLocalUpdate = (event: Event) => {
    const detail = (event as CustomEvent<{ scope?: string }>).detail;
    if (!detail?.scope || detail.scope === scope) listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) {
      snapshotCache.delete(scope);
      listener();
    }
  };
  window.addEventListener(COORDINATOR_PROJECT_VISITS_UPDATED_EVENT, onLocalUpdate);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(COORDINATOR_PROJECT_VISITS_UPDATED_EVENT, onLocalUpdate);
    window.removeEventListener("storage", onStorage);
  };
}

export function resetCoordinatorProjectVisitsForTests(): void {
  snapshotCache.clear();
  memoryFallback.clear();
}

export function buildCoordinatorRecents({
  agents,
  chats,
  recentTasks,
  projects,
  projectVisits,
  scope,
  pinnedKeys,
}: {
  agents: readonly Agent[];
  chats: readonly Pick<Issue, "id" | "conversationAgentId" | "updatedAt">[];
  recentTasks: readonly RecentTaskEntry[];
  projects: readonly Project[];
  projectVisits: CoordinatorProjectVisits;
  scope: string;
  pinnedKeys?: ReadonlySet<string>;
}): CoordinatorRecentItem[] {
  const roster = new Map(agents.map(agent => [agent.id, agent]));
  const taskRows: CoordinatorRecentItem[] = [];
  for (const task of recentTasks) {
    if (pinnedKeys?.has(taskPinKey(task.companyId, task.id))) continue;
    taskRows.push({
      kind: "task",
      id: task.id,
      time: task.recordedAt,
      task,
    });
  }
  const chatRows: CoordinatorRecentItem[] = [];
  for (const chat of chats) {
    const agent = chat.conversationAgentId ? roster.get(chat.conversationAgentId) : null;
    if (!agent) continue;
    if (pinnedKeys?.has(agentChatPinKey(agent.companyId, agent.id))) continue;
    chatRows.push({
      kind: "chat",
      id: chat.id,
      time: parseRecentActivityTimestamp(chat.updatedAt) ?? 0,
      agent,
    });
  }
  const projectRows: CoordinatorRecentItem[] = [];
  if (projectVisits.scope === scope) {
    for (const project of projects) {
      if (!Object.prototype.hasOwnProperty.call(projectVisits.entries, project.id)) continue;
      if (pinnedKeys?.has(projectPinKey(project))) continue;
      const recordedTime = projectVisits.entries[project.id]!;
      const updatedTime = parseRecentActivityTimestamp(project.updatedAt);
      projectRows.push({
        kind: "project",
        id: project.id,
        time: updatedTime !== null ? Math.max(recordedTime, updatedTime) : recordedTime,
        project,
      });
    }
  }
  return [...taskRows, ...chatRows, ...projectRows].sort((a, b) => b.time - a.time);
}
