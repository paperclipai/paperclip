export interface RecoverableRunRecord {
  id?: string;
  runId?: string;
  status: string;
  agentId?: string | null;
  issueId?: string | null;
  nativeIssueId?: string | null;
  retryOfRunId?: string | null;
  invocationSource?: string | null;
  triggerDetail?: string | null;
  scheduledRetryReason?: string | null;
  scheduledRetryAttempt?: number | null;
  createdAt?: string | Date | null;
  startedAt?: string | Date | null;
  resultJson?: Record<string, unknown> | null;
  contextSnapshot?: Record<string, unknown> | null;
}

export interface RecoveredRetryRunsIndex<T> {
  /** Maps an intermediate failed/interrupted/timed-out run ID to the eventual succeeded run ID that healed it. */
  recoveredByRunId: Map<string, string>;
  /** Maps a succeeded run ID to the ordered intermediate failed attempts it healed (oldest to newest). */
  healedAttemptsByWinnerId: Map<string, T[]>;
  /** Maps an intermediate failed/interrupted/timed-out run ID to an active automatic retry descendant ID. */
  activeRetryByRunId: Map<string, string>;
}

const FOLDABLE_FAILURE_STATUSES = new Set(["failed", "timed_out", "interrupted"]);
const ACTIVE_RETRY_STATUSES = new Set(["scheduled_retry", "queued", "running"]);

function readId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toTimestamp(value: string | Date | null | undefined): number {
  if (!value) return 0;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveScopeIssueId(run: RecoverableRunRecord): string | null {
  return (
    readId(run.nativeIssueId) ??
    readId(run.issueId) ??
    readId(run.contextSnapshot?.issueId)
  );
}

/**
 * Distinguishes system-scheduled automatic retries from manual person-initiated
 * retries so user intervention is never presented as automatic self-healing.
 */
export function isAutomaticRetryChild(run: RecoverableRunRecord): boolean {
  if (run.invocationSource === "on_demand" || run.triggerDetail === "manual") {
    return false;
  }
  const ctx = run.contextSnapshot;
  if (
    ctx &&
    (ctx.triggeredBy === "board" ||
      ctx.triggeredBy === "user" ||
      typeof ctx.taskRetryRequestId === "string")
  ) {
    return false;
  }
  if (readId(run.scheduledRetryReason)) return true;
  if (typeof run.scheduledRetryAttempt === "number" && run.scheduledRetryAttempt > 0) return true;
  if (run.invocationSource === "automation" || run.triggerDetail === "system") return true;
  return false;
}

/**
 * Indexes self-healed automatic retry chains and active automatic retries in O(N) time.
 * Normalizes keys once per item and retains every run in the caller's underlying collection
 * so full diagnostic history stays accessible behind disclosure or direct deep links.
 */
export function indexRecoveredRetryRuns<T extends RecoverableRunRecord>(
  runs: readonly T[],
  getRunId: (run: T) => string = (run) => readId(run.id) ?? readId(run.runId) ?? "",
  options?: { sameScope?: boolean; onVisit?: () => void },
): RecoveredRetryRunsIndex<T> {
  const recoveredByRunId = new Map<string, string>();
  const healedAttemptsByWinnerId = new Map<string, T[]>();
  const activeRetryByRunId = new Map<string, string>();
  const onVisit = options?.onVisit;

  if (runs.length <= 1) {
    return { recoveredByRunId, healedAttemptsByWinnerId, activeRetryByRunId };
  }

  const byId = new Map<string, T>();
  const orderTimeById = new Map<string, number>();
  const childrenByParentId = new Map<string, string[]>();
  let hasSupersededCandidate = false;

  for (const run of runs) {
    onVisit?.();
    const id = getRunId(run);
    if (!id) continue;
    byId.set(id, run);
    orderTimeById.set(id, toTimestamp(run.createdAt ?? run.startedAt));
    if (
      FOLDABLE_FAILURE_STATUSES.has(run.status) &&
      typeof run.resultJson?.freshContinuationSupersededAt === "string"
    ) {
      hasSupersededCandidate = true;
    }
  }

  const addChildEdge = (parentId: string, childId: string) => {
    if (!parentId || !childId || parentId === childId || !byId.has(parentId)) return;
    let list = childrenByParentId.get(parentId);
    if (!list) {
      list = [];
      childrenByParentId.set(parentId, list);
    }
    if (!list.includes(childId)) {
      list.push(childId);
    }
  };

  for (const [id, run] of byId) {
    onVisit?.();
    if (!isAutomaticRetryChild(run)) continue;
    const parentId = readId(run.retryOfRunId) ?? readId(run.contextSnapshot?.retryOfRunId);
    if (parentId) {
      addChildEdge(parentId, id);
    }
  }

  // Link fresh-continuation superseded attempts to their next chronological automatic same-agent run on the task.
  if (hasSupersededCandidate) {
    const groups = new Map<string, string[]>();
    for (const [id, run] of byId) {
      onVisit?.();
      const agentKey = readId(run.agentId) ?? "_";
      const issueKey = options?.sameScope ? "same" : resolveScopeIssueId(run);
      if (!issueKey) continue;
      const key = `${issueKey}::${agentKey}`;
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(id);
    }
    for (const ids of groups.values()) {
      if (ids.length < 2) continue;
      ids.sort((a, b) => (orderTimeById.get(a) ?? 0) - (orderTimeById.get(b) ?? 0));
      for (let i = 0; i < ids.length - 1; i++) {
        onVisit?.();
        const currentId = ids[i]!;
        const current = byId.get(currentId)!;
        const nextId = ids[i + 1]!;
        const next = byId.get(nextId)!;
        if (
          FOLDABLE_FAILURE_STATUSES.has(current.status) &&
          typeof current.resultJson?.freshContinuationSupersededAt === "string" &&
          !childrenByParentId.has(currentId) &&
          next.invocationSource !== "on_demand" &&
          next.triggerDetail !== "manual"
        ) {
          addChildEdge(currentId, nextId);
        }
      }
    }
  }

  type Resolution = { winnerId: string | null; activeRetryId: string | null };
  const memo = new Map<string, Resolution>();
  const visiting = new Set<string>();

  const resolve = (runId: string): Resolution => {
    const cached = memo.get(runId);
    if (cached) return cached;
    if (visiting.has(runId)) return { winnerId: null, activeRetryId: null };

    onVisit?.();
    const run = byId.get(runId);
    if (!run) return { winnerId: null, activeRetryId: null };

    if (run.status === "succeeded") {
      const res: Resolution = { winnerId: runId, activeRetryId: null };
      memo.set(runId, res);
      return res;
    }

    visiting.add(runId);
    const children = childrenByParentId.get(runId);
    let winnerId: string | null = null;
    let activeRetryId: string | null = null;

    if (children && children.length > 0) {
      const sortedChildren = [...children].sort(
        (a, b) => (orderTimeById.get(b) ?? 0) - (orderTimeById.get(a) ?? 0),
      );
      for (const childId of sortedChildren) {
        const child = byId.get(childId);
        const childRes = resolve(childId);
        if (childRes.winnerId) {
          winnerId = childRes.winnerId;
          break;
        }
        if (!activeRetryId) {
          if (child && ACTIVE_RETRY_STATUSES.has(child.status)) {
            activeRetryId = childId;
          } else if (childRes.activeRetryId) {
            activeRetryId = childRes.activeRetryId;
          }
        }
      }
    }

    visiting.delete(runId);
    const res: Resolution = { winnerId, activeRetryId };
    memo.set(runId, res);
    return res;
  };

  const healedIdsByWinnerId = new Map<string, string[]>();
  for (const [id, run] of byId) {
    onVisit?.();
    if (!FOLDABLE_FAILURE_STATUSES.has(run.status)) continue;
    const { winnerId, activeRetryId } = resolve(id);
    if (winnerId && winnerId !== id) {
      recoveredByRunId.set(id, winnerId);
      let list = healedIdsByWinnerId.get(winnerId);
      if (!list) {
        list = [];
        healedIdsByWinnerId.set(winnerId, list);
      }
      list.push(id);
    } else if (activeRetryId && activeRetryId !== id) {
      activeRetryByRunId.set(id, activeRetryId);
    }
  }

  for (const [winnerId, attemptIds] of healedIdsByWinnerId) {
    attemptIds.sort((a, b) => (orderTimeById.get(a) ?? 0) - (orderTimeById.get(b) ?? 0));
    healedAttemptsByWinnerId.set(
      winnerId,
      attemptIds.map((attemptId) => byId.get(attemptId)!),
    );
  }

  return { recoveredByRunId, healedAttemptsByWinnerId, activeRetryByRunId };
}
