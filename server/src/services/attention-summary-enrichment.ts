import { and, eq, gte, inArray, isNotNull, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { decisionRetention, decisionTriage, type Db } from "@paperclipai/db";
import type { AttentionItem, AttentionSourceKind } from "@paperclipai/shared";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import { hasScheduledIssueMonitorPath } from "./recovery/issue-graph-liveness.js";

const DAY_MS = 86_400_000;
const SOURCE_PREDICATE_CHUNK_SIZE = 1_000;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/**
 * Safety lead time added to `Date.now()` when pre-checking whether an
 * `in_review` issue has a scheduled monitor path. If a monitor check is still
 * strictly due after this lead window, `listReviewAttention` milliseconds later
 * is guaranteed to observe the same scheduled monitor path.
 */
export const REVIEW_MONITOR_PREFILTER_MARGIN_MS = 60_000;

/**
 * Create a lightweight FIFO concurrency limiter so independent read lanes can
 * overlap without exceeding a bounded number of concurrent DB connections.
 * Callers must not invoke the returned limiter recursively from inside a task.
 */
export function createConcurrencyLimiter(concurrency: number) {
  const limit = Math.max(1, concurrency);
  let active = 0;
  const queue: Array<() => void> = [];

  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };

  return async function runLimited<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/**
 * Extract valid UUID source ids from a dismissal map for keys carrying a given
 * prefix (for example `"attention:approval:"`), ignoring malformed keys so a
 * non-UUID dismissal key can never trigger a Postgres cast error.
 */
export function extractDismissedUuidIds(
  dismissals: ReadonlyMap<string, unknown>,
  keyPrefix: string,
): string[] {
  const ids: string[] = [];
  for (const key of dismissals.keys()) {
    if (!key.startsWith(keyPrefix)) continue;
    const candidate = key.slice(keyPrefix.length);
    if (UUID_RE.test(candidate)) ids.push(candidate);
  }
  return ids;
}

/**
 * Group `(sourceKind, sourceId)` pairs into a composite-index-friendly
 * `(source_kind = k AND source_id IN (...))` OR predicate so queries on
 * `decision_retention`, `decision_triage`, and `decision_queue_items` can use
 * their `(company_id, source_kind, source_id)` indexes instead of Seq Scanning.
 */
export function groupedSourcePredicate(
  sourceKindColumn: AnyPgColumn,
  sourceIdColumn: AnyPgColumn,
  items: ReadonlyArray<Pick<AttentionItem, "sourceKind"> & { subject: Pick<AttentionItem["subject"], "id"> }>,
): SQL | undefined {
  const idsByKind = new Map<AttentionSourceKind, Set<string>>();
  for (const item of items) {
    let ids = idsByKind.get(item.sourceKind);
    if (!ids) {
      ids = new Set<string>();
      idsByKind.set(item.sourceKind, ids);
    }
    ids.add(item.subject.id);
  }

  const clauses: SQL[] = [];
  for (const [kind, idSet] of idsByKind) {
    const ids = [...idSet];
    for (let start = 0; start < ids.length; start += SOURCE_PREDICATE_CHUNK_SIZE) {
      const chunk = ids.slice(start, start + SOURCE_PREDICATE_CHUNK_SIZE);
      clauses.push(and(eq(sourceKindColumn, kind), inArray(sourceIdColumn, chunk))!);
    }
  }
  if (clauses.length === 0) return undefined;
  return clauses.length === 1 ? clauses[0]! : or(...clauses)!;
}

function sourceKey(sourceKind: string, sourceId: string) {
  return `${sourceKind}:${sourceId}`;
}

/**
 * Read-only enrichment for `summaryOnly` reads without a queue filter
 * (`GET /attention/summary` and `GET /attention/tasks`).
 *
 * Summary counts and task ids only depend on two persisted triage/retention
 * facts: whether an item is archived (`decision_retention.archived_at IS NOT NULL`)
 * and whether it is currently snoozed (`decision_triage.snoozed_until > now`).
 * `decisionRetentionService.syncItems` never sets `archived_at`, so reading
 * those two index-backed conditions directly produces identical counts while
 * performing zero write transactions, zero `FOR UPDATE` locks, and zero
 * `decision_queues` / `decision_retention` mutations.
 */
export async function enrichAttentionItemsForSummary(
  db: Db,
  companyId: string,
  items: AttentionItem[],
  now: number,
): Promise<AttentionItem[]> {
  if (items.length === 0) return items;

  const retentionPredicate = groupedSourcePredicate(
    decisionRetention.sourceKind,
    decisionRetention.sourceId,
    items,
  );
  const triagePredicate = groupedSourcePredicate(
    decisionTriage.sourceKind,
    decisionTriage.sourceId,
    items,
  );
  if (!retentionPredicate || !triagePredicate) return items;

  const [archivedRows, snoozedRows] = await Promise.all([
    db
      .select({
        sourceKind: decisionRetention.sourceKind,
        sourceId: decisionRetention.sourceId,
        archivedAt: decisionRetention.archivedAt,
      })
      .from(decisionRetention)
      .where(and(
        eq(decisionRetention.companyId, companyId),
        isNotNull(decisionRetention.archivedAt),
        retentionPredicate,
      )),
    db
      .select({
        sourceKind: decisionTriage.sourceKind,
        sourceId: decisionTriage.sourceId,
        snoozedUntil: decisionTriage.snoozedUntil,
      })
      .from(decisionTriage)
      .where(and(
        eq(decisionTriage.companyId, companyId),
        gte(decisionTriage.snoozedUntil, new Date(now)),
        triagePredicate,
      )),
  ]);

  if (archivedRows.length === 0 && snoozedRows.length === 0) return items;

  const archivedAtByKey = new Map<string, string>();
  for (const row of archivedRows) {
    if (row.archivedAt) {
      archivedAtByKey.set(sourceKey(row.sourceKind, row.sourceId), row.archivedAt.toISOString());
    }
  }
  const snoozedUntilByKey = new Map<string, string>();
  for (const row of snoozedRows) {
    if (row.snoozedUntil) {
      snoozedUntilByKey.set(sourceKey(row.sourceKind, row.sourceId), row.snoozedUntil.toISOString());
    }
  }

  return items.map((item) => {
    const key = sourceKey(item.sourceKind, item.subject.id);
    const archivedAt = archivedAtByKey.get(key) ?? null;
    const snoozedUntil = snoozedUntilByKey.get(key) ?? null;
    if (archivedAt === null && snoozedUntil === null) return item;
    return {
      ...item,
      archivedAt,
      snoozedUntil,
    };
  });
}

export type ReviewCoverageCandidate = {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  executionState: Record<string, unknown> | null;
  executionPolicy: Record<string, unknown> | null;
  monitorNextCheckAt: Date | null;
  monitorAttemptCount: number | null;
};

export type ReviewCoveragePrefilterContext = {
  pendingApprovalIssueIds: { has(id: string): boolean };
  pendingInteractionIssueIds: { has(id: string): boolean };
  activeRecoveryIssueIds: { has(id: string): boolean };
  isAgentInvokable: (agentId: string) => boolean;
  monitorSafetyNowMs: number;
};

/**
 * Sound subset check matching `reviewPaths` in `issue-graph-liveness.ts`:
 * returns `true` only when `issueService.listReviewAttention` is mathematically
 * guaranteed to classify the review as `state: "covered"` (`stalled === false`),
 * letting attention reads avoid passing already-covered reviews through the
 * full 20-query liveness + external-wait fanout.
 */
export function isReviewGuaranteedCovered(
  review: ReviewCoverageCandidate,
  context: ReviewCoveragePrefilterContext,
): boolean {
  if (review.assigneeUserId) return true;
  if (context.pendingApprovalIssueIds.has(review.id)) return true;
  if (context.pendingInteractionIssueIds.has(review.id)) return true;
  if (context.activeRecoveryIssueIds.has(review.id)) return true;

  const state = parseIssueExecutionState(review.executionState);
  const participant = state?.status === "pending" ? state.currentParticipant : null;
  if (participant?.type === "user" && typeof participant.userId === "string" && participant.userId.length > 0) {
    return true;
  }
  if (
    participant?.type === "agent"
    && typeof participant.agentId === "string"
    && participant.agentId.length > 0
    && context.isAgentInvokable(participant.agentId)
  ) {
    return true;
  }

  if (
    review.monitorNextCheckAt
    && hasScheduledIssueMonitorPath(
      {
        id: review.id,
        companyId: review.companyId,
        identifier: review.identifier,
        title: review.title,
        status: review.status,
        assigneeAgentId: review.assigneeAgentId,
        assigneeUserId: review.assigneeUserId,
        executionPolicy: review.executionPolicy,
        executionState: review.executionState,
        monitorNextCheckAt: review.monitorNextCheckAt,
        monitorAttemptCount: review.monitorAttemptCount,
      },
      context.monitorSafetyNowMs,
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Whether a `summaryOnly` read needs `IssueAudienceContext` for an item.
 * `item.stale` is unused in summary mode; `resolveAttentionAudience` and
 * `escalateStaleAudience` only consult `ctx` when an item is not
 * `companyScoped` and either lacks an explicit recipient/owner or is a
 * `required` card old enough to escalate past `staleAfterDays`.
 */
export function needsAudienceContextInSummary(
  input: {
    issueId: string | null;
    companyScoped?: boolean;
    addresseeUserId?: string | null;
    requestedByUserId?: string | null;
    ownerUserId?: string | null;
  },
  change: { since: Date | string; required?: boolean },
  now: number,
  staleAfterDays: number,
): boolean {
  if (!input.issueId) return false;
  if (input.companyScoped) return false;
  if (input.addresseeUserId || input.requestedByUserId || input.ownerUserId) {
    if (change.required !== true) return false;
    const sinceMs = new Date(change.since).getTime();
    const age = now - (Number.isFinite(sinceMs) ? sinceMs : 0);
    return age >= staleAfterDays * DAY_MS;
  }
  return true;
}
