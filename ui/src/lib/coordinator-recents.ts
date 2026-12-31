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

const snapshotCache = new Map<string, { raw: string | null; sessionVersion: number; value: CoordinatorProjectVisits }>();
const sessionAdditions = new Map<string, Record<string, number>>();
const sessionVersions = new Map<string, number>();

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
    valid.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    valid.length = MAX_COORDINATOR_PROJECT_VISITS;
  }
  return Object.fromEntries(valid);
}

function mergeProjectVisitEntries(
  base: Record<string, number>,
  additions?: Record<string, number>,
): Record<string, number> {
  if (!additions) return normalizeProjectVisitEntries(base);
  const merged: Record<string, number> = { ...base };
  for (const [projectId, timestamp] of Object.entries(additions)) {
    const existing = merged[projectId];
    if (existing === undefined || timestamp > existing) {
      merged[projectId] = timestamp;
    }
  }
  return normalizeProjectVisitEntries(merged);
}

function sameEntries(a: Record<string, number>, b: Record<string, number>): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) => b[key] === a[key]);
}

function parseStoredEntries(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    return normalizeProjectVisitEntries(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function readCoordinatorProjectVisits(scope: string): CoordinatorProjectVisits {
  if (!scope) return emptyVisits("");
  const key = storageKeyForScope(scope);
  const version = sessionVersions.get(scope) ?? 0;
  const local = sessionAdditions.get(scope);
  let raw: string | null = null;
  if (typeof window !== "undefined") {
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      raw = null;
    }
  }
  const cached = snapshotCache.get(scope);
  if (cached && cached.raw === raw && cached.sessionVersion === version) {
    return cached.value;
  }
  const storedEntries = parseStoredEntries(raw);
  const entries = mergeProjectVisitEntries(storedEntries, local);
  const value: CoordinatorProjectVisits = { scope, entries };
  snapshotCache.set(scope, { raw, sessionVersion: version, value });
  return value;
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

let globalStorageListenerAttached = false;

function reconcileRemoteStorageWrite(scope: string, key: string, newValue: string | null): void {
  snapshotCache.delete(scope);
  const local = sessionAdditions.get(scope);
  if (newValue === null || !local || Object.keys(local).length === 0) return;
  const remoteEntries = parseStoredEntries(newValue);
  const reconciled = mergeProjectVisitEntries(remoteEntries, local);
  if (sameEntries(remoteEntries, reconciled)) return;
  const serialized = JSON.stringify(reconciled);
  try {
    window.localStorage.setItem(key, serialized);
    snapshotCache.set(scope, {
      raw: serialized,
      sessionVersion: sessionVersions.get(scope) ?? 0,
      value: { scope, entries: reconciled },
    });
  } catch {
    snapshotCache.set(scope, {
      raw: newValue,
      sessionVersion: sessionVersions.get(scope) ?? 0,
      value: { scope, entries: reconciled },
    });
  }
}

function handleGlobalStorageEvent(event: StorageEvent): void {
  if (event.key === null) {
    snapshotCache.clear();
    return;
  }
  if (!event.key.startsWith(COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX)) return;
  const encodedScope = event.key.slice(COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX.length);
  let scope: string;
  try {
    scope = decodeURIComponent(encodedScope);
  } catch {
    return;
  }
  reconcileRemoteStorageWrite(scope, event.key, event.newValue);
}

function ensureGlobalStorageReconciler(): void {
  if (typeof window === "undefined" || globalStorageListenerAttached) return;
  window.addEventListener("storage", handleGlobalStorageEvent);
  globalStorageListenerAttached = true;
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
  const recordedAt = next.entries[project.id];
  const nextLocal = recordedAt !== undefined
    ? mergeProjectVisitEntries(sessionAdditions.get(scope) ?? {}, { [project.id]: recordedAt })
    : (sessionAdditions.get(scope) ?? {});
  sessionAdditions.set(scope, nextLocal);
  const nextVersion = (sessionVersions.get(scope) ?? 0) + 1;
  sessionVersions.set(scope, nextVersion);

  const key = storageKeyForScope(scope);
  let persistedValue = next;
  if (typeof window !== "undefined") {
    ensureGlobalStorageReconciler();
    let latestRaw: string | null = null;
    try {
      latestRaw = window.localStorage.getItem(key);
    } catch {
      latestRaw = null;
    }
    const mergedEntries = mergeProjectVisitEntries(parseStoredEntries(latestRaw), nextLocal);
    persistedValue = { scope, entries: mergedEntries };
    const serialized = JSON.stringify(mergedEntries);
    try {
      window.localStorage.setItem(key, serialized);
      snapshotCache.set(scope, { raw: serialized, sessionVersion: nextVersion, value: persistedValue });
    } catch {
      snapshotCache.set(scope, { raw: latestRaw, sessionVersion: nextVersion, value: persistedValue });
    }
    window.dispatchEvent(
      new CustomEvent<{ scope: string }>(COORDINATOR_PROJECT_VISITS_UPDATED_EVENT, {
        detail: { scope },
      }),
    );
  } else {
    snapshotCache.set(scope, { raw: null, sessionVersion: nextVersion, value: persistedValue });
  }
  return persistedValue;
}

export function subscribeCoordinatorProjectVisits(
  scope: string,
  listener: () => void,
): () => void {
  if (typeof window === "undefined" || !scope) return () => {};
  ensureGlobalStorageReconciler();
  const key = storageKeyForScope(scope);
  const onLocalUpdate = (event: Event) => {
    const detail = (event as CustomEvent<{ scope?: string }>).detail;
    if (!detail?.scope || detail.scope === scope) listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== key) return;
    listener();
  };
  window.addEventListener(COORDINATOR_PROJECT_VISITS_UPDATED_EVENT, onLocalUpdate);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(COORDINATOR_PROJECT_VISITS_UPDATED_EVENT, onLocalUpdate);
    window.removeEventListener("storage", onStorage);
  };
}

export function resetCoordinatorProjectVisitsForTests(): void {
  if (typeof window !== "undefined" && globalStorageListenerAttached) {
    window.removeEventListener("storage", handleGlobalStorageEvent);
    globalStorageListenerAttached = false;
  }
  snapshotCache.clear();
  sessionAdditions.clear();
  sessionVersions.clear();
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
