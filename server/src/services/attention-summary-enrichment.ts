import { and, eq, gte, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { decisionRetention, decisionTriage, type Db } from "@paperclipai/db";
import type { AttentionItem, AttentionSourceKind } from "@paperclipai/shared";
import {
  createIssueReviewPathClassifier,
  type IssueLivenessAgentInput,
} from "./recovery/issue-graph-liveness.js";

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
 * Maximum concurrent database statements issued by a single attention read
 * across all overlapping lanes (including nested `listReviewAttention` and
 * `listBlockerAttention` fanouts).
 */
export const ATTENTION_READ_CONCURRENCY = 4;

/**
 * Create a lightweight FIFO concurrency limiter so independent read lanes can
 * overlap without exceeding a bounded number of concurrent DB connections.
 */
export function createConcurrencyLimiter(concurrency: number) {
  const limit = Math.max(1, concurrency);
  let active = 0;
  const queue: Array<() => void> = [];

  const release = () => {
    const next = queue.shift();
    if (next) {
      // Transfer the active slot directly to the queued waiter so no
      // concurrent continuation can slip in during the microtask hand-off.
      next();
    } else {
      active -= 1;
    }
  };

  return async function runLimited<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    } else {
      active += 1;
    }
    try {
      return await task();
    } finally {
      release();
    }
  };
}

type DrizzlePreparedQueryLike = {
  execute?: (...args: unknown[]) => Promise<unknown>;
  all?: (...args: unknown[]) => Promise<unknown>;
};

type DrizzleSessionLike = {
  prepareQuery: (...args: unknown[]) => DrizzlePreparedQueryLike;
  query?: (...args: unknown[]) => Promise<unknown>;
  queryObjects?: (...args: unknown[]) => Promise<unknown>;
  transaction?: (...args: unknown[]) => Promise<unknown>;
};

type DrizzleDbLike = Db & {
  session?: DrizzleSessionLike;
  _?: { session?: DrizzleSessionLike } & Record<string, unknown>;
};

let warnedMissingDrizzleSession = false;

/**
 * Wrap a Drizzle `Db` handle in a request-scoped read delegate whose individual
 * SQL statement executions (`prepareQuery().execute()`, `all()`, `query()`,
 * `queryObjects()`) share one concurrency cap.
 *
 * Passing this handle to both attention queries and nested read helpers
 * (`issueService(readDb).listReviewAttention`, `listBlockerAttention`, etc.)
 * enforces a true per-statement connection ceiling across every overlapping
 * lane without mutating the shared database handle. Transactions open on the
 * underlying `db` while occupying one limiter slot for their reserved
 * connection so nested child-session queries cannot deadlock.
 */
export function createStatementLimitedDb(db: Db, concurrency: number): Db {
  const drizzleDb = db as DrizzleDbLike;
  const baseSession = drizzleDb.session ?? drizzleDb._?.session;
  if (!baseSession || typeof baseSession.prepareQuery !== "function") {
    if (!warnedMissingDrizzleSession && typeof (drizzleDb as { select?: unknown }).select === "function") {
      warnedMissingDrizzleSession = true;
      process.emitWarning(
        "createStatementLimitedDb could not find Drizzle session.prepareQuery; attention reads will run without a per-statement concurrency cap.",
        { code: "PAPERCLIP_ATTENTION_STATEMENT_LIMITER_UNAVAILABLE" },
      );
    }
    return db;
  }

  const limit = createConcurrencyLimiter(concurrency);
  const limitedSession: DrizzleSessionLike = Object.create(baseSession);

  limitedSession.prepareQuery = function prepareLimitedQuery(...args: unknown[]) {
    const prepared = baseSession.prepareQuery.apply(baseSession, args);
    if (typeof prepared.execute === "function") {
      const originalExecute = prepared.execute;
      prepared.execute = function executeLimited(...execArgs: unknown[]) {
        return limit(() => originalExecute.apply(this, execArgs));
      };
    }
    if (typeof prepared.all === "function") {
      const originalAll = prepared.all;
      prepared.all = function allLimited(...allArgs: unknown[]) {
        return limit(() => originalAll.apply(this, allArgs));
      };
    }
    return prepared;
  };

  if (typeof baseSession.query === "function") {
    const originalQuery = baseSession.query;
    limitedSession.query = (...args: unknown[]) => limit(() => originalQuery.apply(baseSession, args));
  }
  if (typeof baseSession.queryObjects === "function") {
    const originalQueryObjects = baseSession.queryObjects;
    limitedSession.queryObjects = (...args: unknown[]) => limit(() => originalQueryObjects.apply(baseSession, args));
  }
  if (typeof baseSession.transaction === "function") {
    const originalTransaction = baseSession.transaction;
    limitedSession.transaction = (...args: unknown[]) => limit(() => originalTransaction.apply(baseSession, args));
  }

  const limitedDb = Object.create(drizzleDb) as DrizzleDbLike;
  limitedDb.session = limitedSession;
  if (drizzleDb._) {
    Object.defineProperty(limitedDb, "_", {
      value: { ...drizzleDb._, session: limitedSession },
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  limitedDb.transaction = ((callback, config) =>
    limit(() => db.transaction(callback, config))) as Db["transaction"];
  return limitedDb;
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
      clauses.push(and(eq(sourceKindColumn, kind), sql`${sourceIdColumn} = any(${sql.param(chunk)}::text[])`)!);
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
  agents: readonly IssueLivenessAgentInput[];
  pendingApprovalIssueIds: Iterable<string>;
  pendingInteractionIssueIds: Iterable<string>;
  activeRecoveryIssueIds: Iterable<string>;
  monitorSafetyNowMs: number;
};

/**
 * Filter `in_review` rows down to those not already covered by facts loaded in
 * this attention read, delegating directly to the shared
 * {@link createIssueReviewPathClassifier} so coverage rules stay in one place
 * with `issueService.listReviewAttention`.
 *
 * Because `reviewPaths` is monotonic in waiting/execution paths and evaluated
 * here at `monitorSafetyNowMs` (`Date.now() + REVIEW_MONITOR_PREFILTER_MARGIN_MS`),
 * any review with at least one path here is guaranteed to classify as
 * `state: "covered"` (`stalled === false`) in `listReviewAttention`.
 */
export function filterSuspectReviews<T extends ReviewCoverageCandidate>(
  companyId: string,
  reviews: readonly T[],
  context: ReviewCoveragePrefilterContext,
): T[] {
  if (reviews.length === 0) return [];
  const reviewIdSet = new Set(reviews.map((review) => review.id));
  const toWaitingPaths = (issueIds: Iterable<string>, status: string) => {
    const paths: Array<{ companyId: string; issueId: string; status: string }> = [];
    for (const issueId of issueIds) {
      if (reviewIdSet.has(issueId)) {
        paths.push({ companyId, issueId, status });
      }
    }
    return paths;
  };
  const classifyReviewPaths = createIssueReviewPathClassifier({
    issues: [...reviews],
    relations: [],
    agents: [...context.agents],
    pendingInteractions: toWaitingPaths(context.pendingInteractionIssueIds, "pending"),
    pendingApprovals: toWaitingPaths(context.pendingApprovalIssueIds, "pending"),
    openRecoveryIssues: toWaitingPaths(context.activeRecoveryIssueIds, "active"),
    now: new Date(context.monitorSafetyNowMs),
  });
  return reviews.filter((review) => classifyReviewPaths(review).length === 0);
}

/**
 * Whether a `summaryOnly` read needs `IssueAudienceContext` for an item.
 * Summary reads still resolve `item.stale` for view counts, but stale falls
 * back to the source lane's issue status (`input.issueStatus`, `relatedIssue`,
 * or issue subject); `resolveAttentionAudience` and `escalateStaleAudience`
 * only consult `ctx` when an item is not `companyScoped` and either lacks an
 * explicit recipient/owner or is a `required` card old enough to escalate past
 * `staleAfterDays`.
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
