export interface RecoverableRunRecord {
  id?: string;
  runId?: string;
  status: string;
  agentId?: string | null;
  issueId?: string | null;
  nativeIssueId?: string | null;
  retryOfRunId?: string | null;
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
 * Indexes self-healed retry chains and active automatic retries in O(N) time.
 * Retains every run in the caller's underlying collection so full diagnostic
 * history stays accessible behind disclosure or direct deep links.
 */
export function indexRecoveredRetryRuns<T extends RecoverableRunRecord>(
  runs: readonly T[],
  getRunId: (run: T) => string = (run) => readId(run.id) ?? readId(run.runId) ?? "",
  options?: { sameScope?: boolean },
): RecoveredRetryRunsIndex<T> {
  const recoveredByRunId = new Map<string, string>();
  const healedAttemptsByWinnerId = new Map<string, T[]>();
  const activeRetryByRunId = new Map<string, string>();

  if (runs.length <= 1) {
    return { recoveredByRunId, healedAttemptsByWinnerId, activeRetryByRunId };
  }

  const byId = new Map<string, T>();
  const orderTimeById = new Map<string, number>();
  const childrenByParentId = new Map<string, string[]>();

  for (const run of runs) {
    const id = getRunId(run);
    if (!id) continue;
    byId.set(id, run);
    orderTimeById.set(id, toTimestamp(run.createdAt ?? run.startedAt));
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
    const parentId = readId(run.retryOfRunId) ?? readId(run.contextSnapshot?.retryOfRunId);
    if (parentId) {
      addChildEdge(parentId, id);
    }
  }

  // Link fresh-continuation superseded attempts to their next chronological same-agent run on the same task.
  const hasSupersededCandidate = runs.some(
    (run) =>
      FOLDABLE_FAILURE_STATUSES.has(run.status) &&
      typeof run.resultJson?.freshContinuationSupersededAt === "string",
  );
  if (hasSupersededCandidate) {
    const groups = new Map<string, string[]>();
    for (const [id, run] of byId) {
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
        const currentId = ids[i]!;
        const current = byId.get(currentId)!;
        if (
          FOLDABLE_FAILURE_STATUSES.has(current.status) &&
          typeof current.resultJson?.freshContinuationSupersededAt === "string" &&
          !childrenByParentId.has(currentId)
        ) {
          addChildEdge(currentId, ids[i + 1]!);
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

  for (const [id, run] of byId) {
    if (!FOLDABLE_FAILURE_STATUSES.has(run.status)) continue;
    const { winnerId, activeRetryId } = resolve(id);
    if (winnerId && winnerId !== id) {
      recoveredByRunId.set(id, winnerId);
      let list = healedAttemptsByWinnerId.get(winnerId);
      if (!list) {
        list = [];
        healedAttemptsByWinnerId.set(winnerId, list);
      }
      list.push(run);
    } else if (activeRetryId && activeRetryId !== id) {
      activeRetryByRunId.set(id, activeRetryId);
    }
  }

  for (const attempts of healedAttemptsByWinnerId.values()) {
    attempts.sort(
      (a, b) => (orderTimeById.get(getRunId(a)) ?? 0) - (orderTimeById.get(getRunId(b)) ?? 0),
    );
  }

  return { recoveredByRunId, healedAttemptsByWinnerId, activeRetryByRunId };
}
