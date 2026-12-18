import type { Issue, IssueStatus, IssueSummary, RecentTaskRecord } from "@paperclipai/shared";
import { RECENT_TASKS_MAX_ENTRIES } from "@paperclipai/shared";
import { recentTasksApi } from "@/api/recentTasks";

/**
 * Sidebar Recents. The server keeps each person's list per company, so every
 * browser and device shows the same tasks in the same order. This module holds
 * the client mirror: the last server list, optimistic local changes that are
 * still in flight, and display snapshots (title, status) that the navigation
 * summaries and cached task details supply.
 */
export const RECENT_TASKS_UPDATED_EVENT = "paperclip:recent-tasks-updated";
/** Asks mounted Recents to reload the server list after a change failed to save. */
export const RECENT_TASKS_RESYNC_EVENT = "paperclip:recent-tasks-resync";
/** One retry absorbs a brief network error before the client gives up. */
const SAVE_RETRY_DELAY_MS = 2_000;

interface RecentTasksResyncDetail {
  storageKey: string;
}

/**
 * A change that the server did not save must not look saved. The mirror goes
 * back to the server list, so this tab shows what every other client shows.
 */
function requestResync(storageKey: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<RecentTasksResyncDetail>(RECENT_TASKS_RESYNC_EVENT, { detail: { storageKey } }));
}

class SupersededChangeError extends Error {}

/**
 * Sends a change and retries it once. The retry only runs while the change is
 * still the latest one for its task: a newer visit or removal replaces it, and
 * an old write must never undo the newer one.
 */
async function withRetry<T>(request: () => Promise<T>, isCurrent: () => boolean): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!isCurrent()) throw error;
    await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_DELAY_MS));
    if (!isCurrent()) throw new SupersededChangeError();
    return request();
  }
}
/**
 * Browser storage that held Recents before the server kept them, newest version
 * first. Read once to import.
 */
const LEGACY_STORAGE_PREFIXES = ["paperclip.recentTasks.v3:", "paperclip.recentTasks.v2:", "paperclip.recentTasks:"];

export interface RecentTaskEntry {
  id: string;
  companyId: string;
  title: string;
  identifier: string | null;
  status: IssueStatus;
  displayStatus?: Issue["displayStatus"];
  externalConversationState?: Issue["externalConversationState"];
  /** Blocked tasks covered by active work render the "in queue" glyph everywhere. */
  blockerAttention?: Issue["blockerAttention"];
  isUnreadForMe?: boolean;
  recordedAt: number;
  // Server version of the title/status snapshot, independent of comment activity.
  // Entries from the server list have no version until a summary refreshes them.
  snapshotUpdatedAt?: number;
}

export type RecentTaskSource = Pick<
  Issue,
  | "id"
  | "companyId"
  | "title"
  | "identifier"
  | "status"
  | "displayStatus"
  | "externalConversationState"
  | "blockerAttention"
  | "updatedAt"
  | "conversationAgentId"
  | "archivedAt"
> & Partial<Pick<Issue, "lastActivityAt" | "hiddenAt">>;

interface RecentTasksUpdatedDetail {
  storageKey: string;
  entries: RecentTaskEntry[];
}

export function isEligibleRecentTask(
  issue: Pick<RecentTaskSource, "conversationAgentId" | "archivedAt" | "hiddenAt">,
): boolean {
  return !issue.conversationAgentId && !issue.archivedAt && !issue.hiddenAt;
}

export function parseRecentActivityTimestamp(
  value: Date | string | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;
  const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

interface PendingChange {
  /** Local time of the optimistic record; unused for removals. */
  recordedAt: number;
  /**
   * The last server list fetch started before the server acknowledged this
   * change, or null while it is in flight. A list from a fetch that started
   * later already includes the change, so the change stops overriding it.
   */
  acknowledgedAfterFetch: number | null;
}

interface RecentTasksScope {
  entries: RecentTaskEntry[];
  /** Optimistic records, by task ID. */
  pendingRecords: Map<string, PendingChange>;
  /** Optimistic removals, by task ID. */
  pendingRemovals: Map<string, PendingChange>;
  /** Counts server list fetches, so a list can be ordered against local changes. */
  fetchCount: number;
}

const scopes = new Map<string, RecentTasksScope>();
const importedScopes = new Set<string>();
const OWN_MUTATION_ECHO_TTL_MS = 10_000;
const ownMutationEchoes = new Map<string, number[]>();

type RecentTasksMutationAction =
  | "recent_tasks.recorded"
  | "recent_tasks.removed"
  | "recent_tasks.imported";

function ownMutationEchoKey(companyId: string, action: string) {
  return `${companyId}:${action}`;
}

function pruneExpiredEchoes(timestamps: number[], now: number): number[] {
  let firstValid = 0;
  while (firstValid < timestamps.length && timestamps[firstValid]! <= now) firstValid += 1;
  return firstValid === 0 ? timestamps : timestamps.slice(firstValid);
}

function registerOwnRecentTaskMutationEcho(
  companyId: string,
  action: RecentTasksMutationAction,
  now = Date.now(),
): () => void {
  const key = ownMutationEchoKey(companyId, action);
  const expiresAt = now + OWN_MUTATION_ECHO_TTL_MS;
  const active = pruneExpiredEchoes(ownMutationEchoes.get(key) ?? [], now);
  active.push(expiresAt);
  ownMutationEchoes.set(key, active);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = ownMutationEchoes.get(key);
    if (!current) return;
    const index = current.indexOf(expiresAt);
    if (index !== -1) current.splice(index, 1);
    if (current.length === 0) ownMutationEchoes.delete(key);
  };
}

export function consumeOwnRecentTaskMutationEcho(
  companyId: string,
  action: string,
  now = Date.now(),
): boolean {
  const key = ownMutationEchoKey(companyId, action);
  const active = pruneExpiredEchoes(ownMutationEchoes.get(key) ?? [], now);
  if (active.length === 0) {
    ownMutationEchoes.delete(key);
    return false;
  }
  active.shift();
  if (active.length === 0) ownMutationEchoes.delete(key);
  else ownMutationEchoes.set(key, active);
  return true;
}

function scopeFor(storageKey: string): RecentTasksScope {
  let scope = scopes.get(storageKey);
  if (!scope) {
    scope = { entries: [], pendingRecords: new Map(), pendingRemovals: new Map(), fetchCount: 0 };
    scopes.set(storageKey, scope);
  }
  return scope;
}

/** Test helper: forget every client mirror. */
export function resetRecentTasksForTests() {
  scopes.clear();
  importedScopes.clear();
  ownMutationEchoes.clear();
}

/** Identifies one person's Recents for one company in this client. */
export function getRecentTasksStorageKey(companyId: string, userId: string | null | undefined) {
  return `${companyId}:${userId ?? "__local_board__"}`;
}

export function readRecentTasks(storageKey: string, companyId: string): RecentTaskEntry[] {
  return (scopes.get(storageKey)?.entries ?? []).filter((entry) => entry.companyId === companyId);
}

function normalizeRecentTasks(entries: RecentTaskEntry[]) {
  const seen = new Set<string>();
  return [...entries]
    .sort((left, right) => right.recordedAt - left.recordedAt)
    .filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    })
    .slice(0, RECENT_TASKS_MAX_ENTRIES);
}

function sameEntries(left: RecentTaskEntry[], right: RecentTaskEntry[]) {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function writeRecentTasks(storageKey: string, entries: RecentTaskEntry[]) {
  const scope = scopeFor(storageKey);
  const normalized = normalizeRecentTasks(entries);
  if (sameEntries(scope.entries, normalized)) return;
  scope.entries = normalized;
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<RecentTasksUpdatedDetail>(RECENT_TASKS_UPDATED_EVENT, {
    detail: { storageKey, entries: normalized },
  }));
}

function placeholderEntry(companyId: string, issueId: string, recordedAt: number): RecentTaskEntry {
  // The navigation summary supplies title and status before the row is shown.
  return { id: issueId, companyId, title: "", identifier: null, status: "todo", recordedAt };
}

/** Call when a server list fetch starts; pass the result to applyServerRecentTasks. */
export function beginRecentTasksFetch(storageKey: string) {
  const scope = scopeFor(storageKey);
  scope.fetchCount += 1;
  return scope.fetchCount;
}

function settledBy(change: PendingChange, fetchToken: number) {
  return change.acknowledgedAfterFetch !== null && change.acknowledgedAfterFetch < fetchToken;
}

/**
 * Replaces the mirror with the server list. Snapshots already known for a task
 * are kept, and local changes that the list cannot include yet stay applied.
 * `fetchToken` comes from beginRecentTasksFetch when the list request started.
 */
export function applyServerRecentTasks(
  storageKey: string,
  companyId: string,
  records: ReadonlyArray<RecentTaskRecord>,
  fetchToken = Number.POSITIVE_INFINITY,
) {
  const scope = scopeFor(storageKey);
  for (const [issueId, change] of scope.pendingRecords) {
    if (settledBy(change, fetchToken)) scope.pendingRecords.delete(issueId);
  }
  for (const [issueId, change] of scope.pendingRemovals) {
    if (settledBy(change, fetchToken)) scope.pendingRemovals.delete(issueId);
  }
  const known = new Map(scope.entries.map((entry) => [entry.id, entry]));
  const next = new Map<string, RecentTaskEntry>();
  for (const record of records) {
    if (scope.pendingRemovals.has(record.issueId)) continue;
    const recordedAt = new Date(record.recordedAt).getTime();
    if (!Number.isFinite(recordedAt)) continue;
    const existing = known.get(record.issueId);
    const entry = existing
      ? (existing.recordedAt === recordedAt ? existing : { ...existing, recordedAt })
      : placeholderEntry(companyId, record.issueId, recordedAt);
    next.set(record.issueId, entry);
  }
  for (const [issueId, { recordedAt }] of scope.pendingRecords) {
    const existing = next.get(issueId) ?? known.get(issueId);
    const entry = existing ?? placeholderEntry(companyId, issueId, recordedAt);
    next.set(issueId, entry.recordedAt >= recordedAt ? entry : { ...entry, recordedAt });
  }
  writeRecentTasks(storageKey, [...next.values()]);
}

function trackRecord(storageKey: string, companyId: string, issueId: string, recordedAt: number, touch: boolean) {
  const scope = scopeFor(storageKey);
  const change: PendingChange = { recordedAt, acknowledgedAfterFetch: null };
  scope.pendingRecords.set(issueId, change);
  scope.pendingRemovals.delete(issueId);
  const settle = (record: RecentTaskRecord | null, failed: boolean) => {
    if (scope.pendingRecords.get(issueId) !== change) return;
    // The next list fetch decides a failed record.
    if (failed) {
      scope.pendingRecords.delete(issueId);
      requestResync(storageKey);
      return;
    }
    change.acknowledgedAfterFetch = scope.fetchCount;
    // Adopt server time so the order matches every other client.
    const serverAt = record ? new Date(record.recordedAt).getTime() : NaN;
    if (!Number.isFinite(serverAt)) return;
    change.recordedAt = serverAt;
    writeRecentTasks(storageKey, scope.entries.map((entry) =>
      entry.id === issueId && entry.recordedAt !== serverAt ? { ...entry, recordedAt: serverAt } : entry));
  };
  let releaseEcho: (() => void) | null = null;
  void withRetry(
    () => {
      releaseEcho?.();
      releaseEcho = registerOwnRecentTaskMutationEcho(companyId, "recent_tasks.recorded");
      return recentTasksApi.record(companyId, { issueId, touch });
    },
    () => scope.pendingRecords.get(issueId) === change,
  ).then(
    (response) => {
      if (!response?.entry) releaseEcho?.();
      settle(response?.entry ?? null, false);
    },
    () => {
      releaseEcho?.();
      settle(null, true);
    },
  );
}

type TaskSnapshot = Omit<IssueSummary, "externalConversationState"> & Pick<Issue, "externalConversationState">;

function sameBlockerAttention(a: RecentTaskEntry["blockerAttention"], b: RecentTaskEntry["blockerAttention"]) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function mergeRecentTaskSnapshot(entry: RecentTaskEntry, issue: TaskSnapshot): RecentTaskEntry {
  if (entry.id !== issue.id || entry.companyId !== issue.companyId) return entry;
  const snapshotUpdatedAt = new Date(issue.updatedAt).getTime();
  if (!Number.isFinite(snapshotUpdatedAt)) return entry;
  if (entry.snapshotUpdatedAt !== undefined && snapshotUpdatedAt < entry.snapshotUpdatedAt) return entry;
  // Conversation readiness also depends on deliveries and decisions, which
  // can change without changing the task's title/status version.
  if (snapshotUpdatedAt === entry.snapshotUpdatedAt) {
    return (issue.externalConversationState !== undefined
      && issue.externalConversationState !== entry.externalConversationState) || issue.displayStatus !== entry.displayStatus
      || !sameBlockerAttention(issue.blockerAttention, entry.blockerAttention)
      ? { ...entry, status: issue.status, displayStatus: issue.displayStatus, externalConversationState: issue.externalConversationState, blockerAttention: issue.blockerAttention }
      : entry;
  }
  return {
    ...entry,
    title: issue.title,
    identifier: issue.identifier,
    status: issue.status,
    displayStatus: issue.displayStatus,
    externalConversationState: issue.externalConversationState,
    blockerAttention: issue.blockerAttention,
    snapshotUpdatedAt,
  };
}

/**
 * Records a task in Recents. With `recordedAt` (an explicit visit or action)
 * the task moves to the top on every client. Without it, the task is only added
 * below existing history when it is not there yet, and its snapshot refreshes.
 */
export function recordRecentTask(
  issue: RecentTaskSource,
  userId: string | null | undefined,
  recordedAt?: number,
) {
  if (!isEligibleRecentTask(issue)) return;
  const storageKey = getRecentTasksStorageKey(issue.companyId, userId);
  const current = readRecentTasks(storageKey, issue.companyId);
  const existing = current.find((candidate) => candidate.id === issue.id);
  const snapshotUpdatedAt = new Date(issue.updatedAt).getTime();
  const touch = recordedAt !== undefined && Number.isFinite(recordedAt);
  // Passive opens never re-sort an existing entry. An unseen task seeded
  // passively goes where its latest activity puts it (or below existing
  // history when that is unknown); the server confirms the time it chose.
  // Only explicit user actions advance recency via `recordedAt`.
  const activityAt = touch
    ? recordedAt
    : existing?.recordedAt
      ?? parseRecentActivityTimestamp(issue.lastActivityAt)
      ?? parseRecentActivityTimestamp(issue.updatedAt)
      ?? Math.min(0, (current.at(-1)?.recordedAt ?? 1) - 1);
  const snapshot: RecentTaskEntry = existing ? mergeRecentTaskSnapshot(existing, issue) : {
    id: issue.id,
    companyId: issue.companyId,
    title: issue.title,
    identifier: issue.identifier,
    status: issue.status,
    displayStatus: issue.displayStatus,
    externalConversationState: issue.externalConversationState,
    blockerAttention: issue.blockerAttention,
    recordedAt: activityAt,
    ...(Number.isFinite(snapshotUpdatedAt) ? { snapshotUpdatedAt } : {}),
  };
  const entry: RecentTaskEntry = { ...snapshot, recordedAt: Math.max(activityAt, snapshot.recordedAt) };
  if (touch || !existing) trackRecord(storageKey, issue.companyId, issue.id, entry.recordedAt, touch);
  if (
    existing
    && existing.title === entry.title
    && existing.identifier === entry.identifier
    && existing.status === entry.status
    && existing.displayStatus === entry.displayStatus
    && existing.externalConversationState === entry.externalConversationState
    && sameBlockerAttention(existing.blockerAttention, entry.blockerAttention)
    && existing.recordedAt === entry.recordedAt
    && existing.snapshotUpdatedAt === entry.snapshotUpdatedAt
  ) return;

  writeRecentTasks(
    storageKey,
    existing
      ? current.map((candidate) => candidate.id === issue.id ? entry : candidate)
      : [entry, ...current],
  );
}

/**
 * Puts a task the viewer just started from a manual routine run at the top of
 * Recents before they open it. The run response has only the task ID, so the
 * entry has no snapshot; the navigation summary supplies title and status and
 * confirms that this viewer started the run before the row is shown.
 */
export function recordStartedRoutineRunTask(
  companyId: string,
  issueId: string,
  userId: string | null | undefined,
  recordedAt = Date.now(),
) {
  const storageKey = getRecentTasksStorageKey(companyId, userId);
  const current = readRecentTasks(storageKey, companyId);
  const existing = current.find((candidate) => candidate.id === issueId);
  if (existing && existing.recordedAt >= recordedAt) return;
  trackRecord(storageKey, companyId, issueId, recordedAt, true);
  const entry: RecentTaskEntry = existing
    ? { ...existing, recordedAt }
    : placeholderEntry(companyId, issueId, recordedAt);
  writeRecentTasks(storageKey, [entry, ...current.filter((candidate) => candidate.id !== issueId)]);
}

/** Removes a task from Recents on every client. */
export function removeRecentTask(companyId: string, issueId: string, userId: string | null | undefined) {
  const storageKey = getRecentTasksStorageKey(companyId, userId);
  const scope = scopeFor(storageKey);
  scope.pendingRecords.delete(issueId);
  const change: PendingChange = { recordedAt: 0, acknowledgedAfterFetch: null };
  scope.pendingRemovals.set(issueId, change);
  writeRecentTasks(storageKey, scope.entries.filter((entry) => entry.id !== issueId));
  let releaseEcho: (() => void) | null = null;
  void withRetry(
    () => {
      releaseEcho?.();
      releaseEcho = registerOwnRecentTaskMutationEcho(companyId, "recent_tasks.removed");
      return recentTasksApi.remove(companyId, issueId);
    },
    () => scope.pendingRemovals.get(issueId) === change,
  ).then(
    () => { if (scope.pendingRemovals.get(issueId) === change) change.acknowledgedAfterFetch = scope.fetchCount; },
    () => {
      releaseEcho?.();
      if (scope.pendingRemovals.get(issueId) !== change) return;
      scope.pendingRemovals.delete(issueId);
      requestResync(storageKey);
    },
  );
}

export function updateRecentTaskSnapshots(
  storageKey: string,
  companyId: string,
  issues: ReadonlyArray<TaskSnapshot>,
) {
  const issueById = new Map(issues.map((issue) => [issue.id, issue]));
  const current = readRecentTasks(storageKey, companyId);
  let changed = false;
  const next = current.map((entry) => {
    const issue = issueById.get(entry.id);
    if (!issue || issue.companyId !== companyId) return entry;
    const nextEntry = mergeRecentTaskSnapshot(entry, issue);
    if (nextEntry !== entry) changed = true;
    return nextEntry;
  });
  if (changed) writeRecentTasks(storageKey, next);
}

function legacyStorageKeys(companyId: string, userId: string | null | undefined) {
  const suffix = `${companyId}:${userId ?? "__local_board__"}`;
  return LEGACY_STORAGE_PREFIXES.map((prefix) => prefix + suffix);
}

function readLegacyRecords(companyId: string, keys: string[]) {
  const latest = new Map<string, number>();
  for (const key of keys) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const value of parsed) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Partial<RecentTaskEntry>;
      if (entry.companyId !== companyId || typeof entry.id !== "string" || !entry.id) continue;
      // Passive candidates were stored with times at or below zero.
      const recordedAt = typeof entry.recordedAt === "number" && Number.isFinite(entry.recordedAt) && entry.recordedAt > 0
        ? entry.recordedAt : 1;
      if ((latest.get(entry.id) ?? -Infinity) < recordedAt) latest.set(entry.id, recordedAt);
    }
  }
  return [...latest.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, RECENT_TASKS_MAX_ENTRIES)
    .map(([issueId, recordedAt]) => ({ issueId, recordedAt: new Date(recordedAt).toISOString() }));
}

/**
 * Imports the Recents that this browser kept before the server stored them,
 * then removes the browser copy. Returns the server list after the import, or
 * null when there was nothing to import.
 */
export async function importLegacyRecentTasks(companyId: string, userId: string | null | undefined) {
  const storageKey = getRecentTasksStorageKey(companyId, userId);
  if (typeof window === "undefined" || importedScopes.has(storageKey)) return null;
  importedScopes.add(storageKey);
  const keys = legacyStorageKeys(companyId, userId);
  let present: string[];
  try {
    present = keys.filter((key) => window.localStorage.getItem(key) !== null);
  } catch {
    return null;
  }
  if (present.length === 0) return null;
  // Only the newest version is the browser's history. Older keys may hold
  // writes from tabs of earlier releases that promoted machine activity.
  const entries = readLegacyRecords(companyId, present.slice(0, 1));
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const valid = entries.filter((entry) => UUID.test(entry.issueId));
  let releaseEcho: (() => void) | null = null;
  try {
    let result = null;
    if (valid.length) {
      releaseEcho = registerOwnRecentTaskMutationEcho(companyId, "recent_tasks.imported");
      result = await recentTasksApi.importEntries(companyId, { entries: valid });
      if (result.entries.length === 0) releaseEcho();
    }
    for (const key of present) window.localStorage.removeItem(key);
    return result;
  } catch {
    releaseEcho?.();
    importedScopes.delete(storageKey);
    return null;
  }
}
