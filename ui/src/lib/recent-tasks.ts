import type { Issue, IssueStatus, IssueSummary } from "@paperclipai/shared";

export const RECENT_TASKS_UPDATED_EVENT = "paperclip:recent-tasks-updated";
const STORAGE_PREFIX = "paperclip.recentTasks.v3:";
const LEGACY_STORAGE_PREFIXES = ["paperclip.recentTasks.v2:", "paperclip.recentTasks:"];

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
  // Legacy entries have no version until a detail query refreshes them.
  snapshotUpdatedAt?: number;
  /**
   * A fresh visit whose read is not saved yet. The read state is what makes an
   * opened automatic task eligible, so the entry is kept (but not shown) until
   * the read finishes. Holds when the wait started, stored so every tab honors
   * it. A wait older than AWAITING_READ_TTL_MS is abandoned (e.g. the tab
   * closed before the read settled) and no longer protects the entry.
   */
  awaitingRead?: number;
}

/** Longest time a fresh visit may wait for its read before pruning can remove it. */
export const AWAITING_READ_TTL_MS = 2 * 60 * 1000;

function isAwaitingRead(entry: RecentTaskEntry, now: number) {
  return typeof entry.awaitingRead === "number"
    && Number.isFinite(entry.awaitingRead)
    && now - entry.awaitingRead < AWAITING_READ_TTL_MS;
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

export function getRecentTasksStorageKey(companyId: string, userId: string | null | undefined) {
  // Old tabs still promote machine activity. Keep their writes out of v3.
  return `${STORAGE_PREFIX}${companyId}:${userId ?? "__local_board__"}`;
}

function isRecentTaskEntry(value: unknown, companyId: string): value is RecentTaskEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<RecentTaskEntry>;
  return entry.companyId === companyId
    && typeof entry.id === "string"
    && entry.id.length > 0
    && typeof entry.title === "string"
    && (entry.identifier === null || typeof entry.identifier === "string")
    && typeof entry.status === "string"
    && typeof entry.recordedAt === "number"
    && Number.isFinite(entry.recordedAt)
    && (entry.snapshotUpdatedAt === undefined || (
      typeof entry.snapshotUpdatedAt === "number" && Number.isFinite(entry.snapshotUpdatedAt)
    ));
}

export function readRecentTasks(storageKey: string, companyId: string): RecentTaskEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const keys = storageKey.startsWith(STORAGE_PREFIX)
      ? [storageKey, ...LEGACY_STORAGE_PREFIXES.map(prefix => prefix + storageKey.slice(STORAGE_PREFIX.length))]
      : [storageKey];
    const raw = keys.map(key => window.localStorage.getItem(key)).find(value => value !== null);
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return normalizeRecentTasks(
      parsed.filter((entry): entry is RecentTaskEntry => isRecentTaskEntry(entry, companyId)),
    );
  } catch {
    return [];
  }
}

export function migrateRecentTasks(storageKey: string, companyId: string) {
  if (typeof window === "undefined") return;
  try {
    if (window.localStorage.getItem(storageKey) !== null) return;
  } catch {
    return;
  }
  // Persist even an empty list so an old tab cannot seed it again later.
  writeRecentTasks(storageKey, readRecentTasks(storageKey, companyId));
}

function normalizeRecentTasks(entries: RecentTaskEntry[]) {
  const seen = new Set<string>();
  return [...entries]
    .sort((left, right) => right.recordedAt - left.recordedAt)
    .filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
}

function publishRecentTasks(storageKey: string, entries: RecentTaskEntry[]) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<RecentTasksUpdatedDetail>(RECENT_TASKS_UPDATED_EVENT, {
    detail: { storageKey, entries },
  }));
}

export function writeRecentTasks(storageKey: string, entries: RecentTaskEntry[]) {
  if (typeof window === "undefined") return;
  const normalized = normalizeRecentTasks(entries);
  try {
    const serialized = JSON.stringify(normalized);
    if (window.localStorage.getItem(storageKey) === serialized) return;
    window.localStorage.setItem(storageKey, serialized);
  } catch {
    // The in-tab event still keeps mounted navigation current for this session.
  }
  publishRecentTasks(storageKey, normalized);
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

export function recordRecentTask(
  issue: RecentTaskSource,
  userId: string | null | undefined,
  recordedAt?: number,
  options?: { awaitingRead?: boolean },
) {
  if (!isEligibleRecentTask(issue)) return;
  const storageKey = getRecentTasksStorageKey(issue.companyId, userId);
  const current = readRecentTasks(storageKey, issue.companyId);
  const existing = current.find((candidate) => candidate.id === issue.id);
  const snapshotUpdatedAt = new Date(issue.updatedAt).getTime();
  // Passive opens never re-sort an existing entry. When seeding an unseen task
  // passively, place it chronologically by its latest activity timestamp (or
  // below existing history when no valid timestamp is available). Only explicit
  // local user actions advance recency via `recordedAt`.
  const activityAt = recordedAt !== undefined && Number.isFinite(recordedAt)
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
  const entry: RecentTaskEntry = {
    ...snapshot,
    // A comment can promote activity even when its task details are stale.
    recordedAt: Math.max(activityAt, snapshot.recordedAt),
    ...(options?.awaitingRead ? { awaitingRead: Date.now() } : {}),
  };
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
    && existing.awaitingRead === entry.awaitingRead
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
  const entry: RecentTaskEntry = existing
    ? { ...existing, recordedAt }
    : { id: issueId, companyId, title: "", identifier: null, status: "todo", recordedAt };
  writeRecentTasks(storageKey, [entry, ...current.filter((candidate) => candidate.id !== issueId)]);
}

export function pruneRecentTasks(
  storageKey: string,
  companyId: string,
  removeIds: ReadonlySet<string>,
) {
  if (removeIds.size === 0) return;
  const current = readRecentTasks(storageKey, companyId);
  // A visit waiting for its read cannot be judged yet; the read decides it.
  // An abandoned wait expires so a deleted or inaccessible task is not kept.
  const now = Date.now();
  const next = current.filter((entry) => isAwaitingRead(entry, now) || !removeIds.has(entry.id));
  if (next.length !== current.length) writeRecentTasks(storageKey, next);
}

/**
 * Ends the wait that a fresh visit started. Call it when the visit's read
 * settles; the next navigation summary then shows or prunes the entry.
 */
export function settleRecentTaskVisit(companyId: string, issueId: string, userId: string | null | undefined) {
  const storageKey = getRecentTasksStorageKey(companyId, userId);
  const current = readRecentTasks(storageKey, companyId);
  if (!current.some((entry) => entry.id === issueId && entry.awaitingRead !== undefined)) return;
  writeRecentTasks(storageKey, current.map((entry) => {
    if (entry.id !== issueId) return entry;
    const { awaitingRead: _awaitingRead, ...settled } = entry;
    return settled;
  }));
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
