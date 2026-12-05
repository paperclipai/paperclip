import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { activityLog, agents, approvals, budgetIncidents, companies, decisions, decisionTargetIssues, issues, issueThreadInteractions, projects, type Db } from "@paperclipai/db";
import { ATTENTION_RECEIPT_OUTCOME_TEXT, type DecisionHistoryAction, type DecisionHistoryItem, type DecisionHistoryPage, type DecisionHistoryQuery, type DecisionHistoryResultOutcome } from "@paperclipai/shared";
import { approvalReadSqlCondition, issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { badRequest } from "../errors.js";
import { approvalTitle, MAX_INSTIGATOR_CHAIN_DEPTH } from "./attention.js";
import { readAttentionHandledDetails } from "./attention-receipts.js";
import { createAttentionHistoryTiming, type AttentionHistoryTiming } from "./attention-read-timing.js";
import { humanCreatedIssueCondition } from "./issue-participation.js";

type HistoryOptions = DecisionHistoryQuery & {
  actor: AuthorizationActor;
  userId: string;
  issueIds?: string[];
  timing?: AttentionHistoryTiming;
};
type Cursor = { at: string; id: string; sort: "newest" | "oldest" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AUTH_FILTER_BATCH_LIMIT = 1_000;

export function itemVerdictsHistoryLabel(result: unknown): string | null {
  if (!result || typeof result !== "object" || !("outcome" in result) || result.outcome !== "resolved"
    || !("items" in result) || !Array.isArray(result.items)) return null;
  const counts = { approve: 0, reject: 0, defer: 0 };
  for (const item of result.items) {
    if (item?.verdict === "approve" || item?.verdict === "reject" || item?.verdict === "defer") counts[item.verdict as keyof typeof counts]++;
  }
  return [counts.approve ? `${counts.approve} approved` : null, counts.reject ? `${counts.reject} rejected` : null,
    counts.defer ? `${counts.defer} deferred` : null].filter(Boolean).join(" · ") || "Review recorded";
}

function readRecordValue(value: unknown, key: string) {
  return value && typeof value === "object" && !Array.isArray(value) && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * History labels by outcome. An interaction's `result.outcome` is more
 * specific than its status: a withdrawn, skipped or task-closed card is stored
 * as `cancelled` or `expired` (PAP-749 plan §2, Data and §3). A withdraw by a
 * person reads `withdrawn_by_user`; one by the agent itself stays `withdrawn`.
 */
const HISTORY_OUTCOME_LABELS: Record<string, string> = {
  accepted: "Approved", rejected: "Changes requested", answered: "Answers recorded", cancelled: "Cancelled",
  expired: "Expired", failed: "Failed", stale_target: "Superseded", superseded_by_newer_request: "Superseded",
  superseded_by_comment: "Answered in task", withdrawn: "Withdrawn", withdrawn_by_user: "Withdrawn by user",
  skipped: "Skipped", issue_closed: "Closed with task",
};

/** Approval labels by status (PAP-749 plan §3: approvals in history). */
const APPROVAL_OUTCOME_LABELS: Record<string, string> = {
  approved: "Approved", rejected: "Rejected", revision_requested: "Revision requested", cancelled: "Cancelled",
};

/** History outcome filters that read `result.outcome`, not the status. */
const RESULT_OUTCOME_FILTERS = new Set(["withdrawn", "withdrawn_by_user", "skipped", "issue_closed"]);
const RESULT_OUTCOMES: ReadonlySet<string> = new Set<DecisionHistoryResultOutcome>(["withdrawn", "skipped", "issue_closed"]);

/** The specific close an interaction result records, for the history filters and UI. */
export function interactionHistoryResultOutcome(result: unknown): DecisionHistoryResultOutcome | null {
  const outcome = readRecordValue(result, "outcome");
  return typeof outcome === "string" && RESULT_OUTCOMES.has(outcome) ? outcome as DecisionHistoryResultOutcome : null;
}

/**
 * A budget hard stop's approval closes through the budget card: Raise limit
 * approves it and Keep paused rejects it (`budgets.resolveIncident`).
 */
const BUDGET_APPROVAL_ACTIONS: Record<string, DecisionHistoryAction["outcome"]> = {
  approved: "limit_raised", rejected: "kept_paused",
};
const APPROVAL_ACTIONS: Record<string, DecisionHistoryAction["outcome"]> = {
  approved: "approved", rejected: "rejected", revision_requested: "revision_requested", cancelled: "withdrawn",
};

/** An approval's history label: a cancel by a person is a withdraw (PAP-749 plan §2, Rule 6). */
export function approvalHistoryLabel(row: { status: string; decidedByUserId: string | null; type?: string }) {
  if (row.status === "cancelled" && row.decidedByUserId) return HISTORY_OUTCOME_LABELS.withdrawn_by_user!;
  const budgetAction = row.type === "budget_override_required" ? BUDGET_APPROVAL_ACTIONS[row.status] : undefined;
  if (budgetAction) return ATTENTION_RECEIPT_OUTCOME_TEXT[budgetAction];
  return APPROVAL_OUTCOME_LABELS[row.status] ?? "Decision recorded";
}

/**
 * What the person did, in the receipt's words (PAP-767): the UI renders
 * "Kept paused by @dotta" from this, so a history row and the receipt for the
 * same action read the same verb. `null` when no person acted.
 */
export function approvalHistoryAction(row: { status: string; decidedByUserId: string | null; type: string }): DecisionHistoryAction | null {
  if (!row.decidedByUserId) return null;
  const budgetAction = row.type === "budget_override_required" ? BUDGET_APPROVAL_ACTIONS[row.status] : undefined;
  if (budgetAction) return { outcome: budgetAction, detail: null };
  const outcome = APPROVAL_ACTIONS[row.status];
  return outcome ? { outcome, detail: null } : null;
}

export function interactionHistoryAction(row: { kind: string; status: string; result: unknown; resolvedByUserId: string | null }): DecisionHistoryAction | null {
  if (!row.resolvedByUserId) return null;
  const resultOutcome = interactionHistoryResultOutcome(row.result);
  if (resultOutcome === "withdrawn" || resultOutcome === "skipped") return { outcome: resultOutcome, detail: null };
  if (resultOutcome) return null;
  if (row.status === "accepted") return { outcome: "approved", detail: null };
  if (row.status === "rejected") return { outcome: "changes_requested", detail: null };
  if (row.status === "answered") {
    return { outcome: "answered", detail: row.kind === "request_item_verdicts" ? itemVerdictsHistoryLabel(row.result) : null };
  }
  return null;
}

export function decisionHistoryAction(row: { status: string; resolvedByUserId: string | null; chosenLabel: string | null }): DecisionHistoryAction | null {
  if (!row.resolvedByUserId) return null;
  if (row.status === "decided") return { outcome: "decided", detail: row.chosenLabel };
  if (row.status === "cancelled") return { outcome: "withdrawn", detail: null };
  return null;
}


export function interactionHistoryLabel(row: { kind: string; status: string; result: unknown; resolvedByUserId: string | null }) {
  const resultOutcome = readRecordValue(row.result, "outcome");
  const outcome = typeof resultOutcome === "string" ? resultOutcome : row.status;
  const key = outcome === "withdrawn" && row.resolvedByUserId ? "withdrawn_by_user" : outcome;
  return (row.kind === "request_item_verdicts" ? itemVerdictsHistoryLabel(row.result) : null)
    ?? HISTORY_OUTCOME_LABELS[key] ?? HISTORY_OUTCOME_LABELS[row.status] ?? "Decision recorded";
}

/** The reason a person gave when they withdrew, skipped or cancelled the request. */
export function interactionHistoryReason(result: unknown): string | null {
  const reason = readRecordValue(result, "reason") ?? readRecordValue(result, "cancellationReason");
  return typeof reason === "string" && reason.trim() ? reason : null;
}

export function decodeDecisionHistoryCursor(value: string | undefined, sort: Cursor["sort"]): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (parsed.sort !== sort || typeof parsed.id !== "string" || !/^(decision|issue_thread_interaction|approval):[0-9a-f-]{36}$/i.test(parsed.id)
      || typeof parsed.at !== "string" || !Number.isFinite(Date.parse(parsed.at))) throw new Error();
    return parsed;
  } catch { throw badRequest("Invalid decision history cursor"); }
}

export function decisionHistoryTarget(payload: unknown): DecisionHistoryItem["target"] {
  const target = (payload as { target?: Record<string, unknown> } | null)?.target;
  if (target?.type === "issue_document" && typeof target.key === "string" && typeof target.revisionId === "string") {
    return { kind: "issue_document", key: target.key, revisionId: target.revisionId,
      ...(typeof target.issueId === "string" && target.issueId ? { issueId: target.issueId } : {}) };
  }
  if (target?.type === "issue_attachment" && typeof target.attachmentId === "string") {
    return { kind: "issue_attachment", attachmentId: target.attachmentId };
  }
  return null;
}

/** Never follows a custom URL or silently replaces the reviewed revision with latest. */
export function decisionHistoryHref(prefix: string, issueRef: string, sourceKind: DecisionHistoryItem["sourceKind"], sourceId: string, target: DecisionHistoryItem["target"]) {
  const path = `/${encodeURIComponent(prefix)}/issues/${encodeURIComponent(issueRef)}`;
  const anchor = sourceKind === "issue_thread_interaction" ? `interaction-${sourceId}` : `decision-${sourceId}`;
  if (target?.kind === "issue_document") {
    return `${path}#document-${encodeURIComponent(target.key)}&revision=${encodeURIComponent(target.revisionId)}&${sourceKind === "issue_thread_interaction" ? "interaction" : "decision"}=${encodeURIComponent(sourceId)}${target.issueId ? `&documentIssue=${encodeURIComponent(target.issueId)}` : ""}`;
  }
  if (target?.kind === "issue_attachment") return `${path}#${anchor}&attachment=${encodeURIComponent(target.attachmentId)}`;
  return `${path}#${anchor}`;
}

export function pageDecisionHistory(items: DecisionHistoryItem[], limit: number, sort: Cursor["sort"]): DecisionHistoryPage {
  const sorted = [...items].sort((a, b) => {
    const delta = Date.parse(a.resolvedAt) - Date.parse(b.resolvedAt) || a.id.localeCompare(b.id);
    return sort === "oldest" ? delta : -delta;
  });
  const page = sorted.slice(0, limit);
  const last = page.at(-1);
  return { items: page, nextCursor: sorted.length > limit && last
    ? Buffer.from(JSON.stringify({ at: last.resolvedAt, id: last.id, sort })).toString("base64url") : null };
}

type UserReceiptSources = {
  interactionIds: string[];
  decisionIds: string[];
  approvalIds: string[];
};

function uuidAnySql(column: SQL | typeof issues.id | typeof issueThreadInteractions.id | typeof decisions.id | typeof approvals.id, ids: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param([...ids])}::uuid[])`;
}

/**
 * Pre-fetch the source ids named by attention receipts for `userId` in one
 * indexed scan of `activity_log_company_handled_for_created_idx` (plus one PK
 * lookup on `budget_incidents` when any `budget_alert` receipt exists).
 *
 * Every attention receipt written by `attentionHandledDetails` carries
 * `details.handledForUserId`, matching the partial index predicate. Resolving
 * these ids once eliminates correlated per-row `EXISTS` subqueries over
 * `activity_log` across interactions, decisions, and approvals.
 */
async function loadUserReceiptSources(
  db: Db,
  companyId: string,
  userId: string,
  mode: "handled_for_me" | "handled_by_or_for_me",
): Promise<UserReceiptSources> {
  const personCondition = mode === "handled_for_me"
    ? sql`(${activityLog.details} ->> 'handledForUserId') = ${userId}`
    : and(
        sql`(${activityLog.details} ->> 'handledForUserId') >= ''`,
        sql`((${activityLog.details} ->> 'handledForUserId') = ${userId} or (${activityLog.details} -> 'receipt' ->> 'actorUserId') = ${userId})`,
      )!;
  const rows = await db
    .selectDistinct({
      sourceKind: sql<string | null>`${activityLog.details} -> 'receipt' ->> 'sourceKind'`,
      sourceId: sql<string | null>`${activityLog.details} -> 'receipt' ->> 'sourceId'`,
    })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, companyId),
      sql`(${activityLog.details} ->> 'handledForUserId') IS NOT NULL`,
      personCondition,
    ));

  const interactionIds = new Set<string>();
  const decisionIds = new Set<string>();
  const approvalIds = new Set<string>();
  const budgetIncidentIds = new Set<string>();

  for (const row of rows) {
    if (!row.sourceId || !UUID_RE.test(row.sourceId)) continue;
    if (row.sourceKind === "issue_thread_interaction") interactionIds.add(row.sourceId);
    else if (row.sourceKind === "decision") decisionIds.add(row.sourceId);
    else if (row.sourceKind === "approval") approvalIds.add(row.sourceId);
    else if (row.sourceKind === "budget_alert") budgetIncidentIds.add(row.sourceId);
  }

  // A budget hard stop is answered on its budget card, so the receipt names
  // the incident; history lists the incident's approval.
  if (budgetIncidentIds.size > 0) {
    const incidentRows = await db
      .select({ approvalId: budgetIncidents.approvalId })
      .from(budgetIncidents)
      .where(and(
        eq(budgetIncidents.companyId, companyId),
        inArray(budgetIncidents.id, [...budgetIncidentIds]),
        isNotNull(budgetIncidents.approvalId),
      ));
    for (const row of incidentRows) {
      if (row.approvalId) approvalIds.add(row.approvalId);
    }
  }

  return {
    interactionIds: [...interactionIds],
    decisionIds: [...decisionIds],
    approvalIds: [...approvalIds],
  };
}

/**
 * The tasks `userId` instigated: the ones they created by hand, and the agent
 * or routine work under them up to the next hand-made task, the same walk as
 * the live audience (`resolveIssueAudienceContextMap`). Computed once per
 * request and shared across all three history sources.
 */
async function loadInstigatedIssueIds(db: Db, companyId: string, userId: string): Promise<string[]> {
  const root = alias(issues, "history_instigator_root");
  const child = alias(issues, "history_instigator_child");
  const rows = await db.execute(sql`
    with recursive history_instigated(id, depth) as (
      select ${root.id}, 0
      from ${issues} ${sql.identifier("history_instigator_root")}
      where ${root.companyId} = ${companyId}
        and ${root.createdByUserId} = ${userId}
        and ${humanCreatedIssueCondition(root)}
      union all
      select ${child.id}, history_instigated.depth + 1
      from ${issues} ${sql.identifier("history_instigator_child")}
      inner join history_instigated on ${child.parentId} = history_instigated.id
      where ${child.companyId} = ${companyId}
        and not ${humanCreatedIssueCondition(child)}
        and history_instigated.depth < ${MAX_INSTIGATOR_CHAIN_DEPTH}
    )
    select distinct id from history_instigated
  `) as unknown as Array<{ id: string }>;
  return rows.map((row) => row.id).filter((id) => UUID_RE.test(id));
}

/**
 * The card's task makes it `userId`'s: the chat user, else the human assignee,
 * else the instigator. Read from the task as it is now. Escalation owners are
 * left out: a card that reached its project's or the company's decision owner
 * is in their history once they handle it.
 */
function issueAudienceIsUserCondition(userId: string, instigatedIssueIds: readonly string[]) {
  const branches: Array<SQL | undefined> = [
    eq(issues.conversationUserId, userId),
    and(isNull(issues.conversationUserId), eq(issues.assigneeUserId, userId)),
    instigatedIssueIds.length > 0
      ? and(isNull(issues.conversationUserId), isNull(issues.assigneeUserId), uuidAnySql(issues.id, instigatedIssueIds))
      : undefined,
  ];
  return or(...branches);
}

async function filterReadableIssueIds(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
  readable: SQL<boolean>,
): Promise<Set<string>> {
  const unique = [...new Set(issueIds)];
  if (unique.length === 0) return new Set();
  const rows = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, unique), readable));
  return new Set(rows.map((row) => row.id));
}

type HistoryCutoffResult = {
  failed: boolean;
  cutoffMs: number | null;
};

function computeHistoryCutoffMs(
  rows: ReadonlyArray<{ resolvedAt: Date | string | null }>,
  limit: number,
  sort: Cursor["sort"],
): number | null {
  const targetCount = limit + 1;
  if (rows.length < targetCount) return null;
  const times = rows.map((row) => new Date(row.resolvedAt!).getTime());
  times.sort((a, b) => (sort === "oldest" ? a - b : b - a));
  return times[targetCount - 1] ?? null;
}

async function collectAuthorizedHistoryRows<Row extends { sourceId: string; resolvedAt: Date | string | null }>(options: {
  limit: number;
  sort: Cursor["sort"];
  initialCursor: Cursor | null;
  keyPrefix: string;
  fetchBatch: (batchCursor: Cursor | null, batchLimit: number) => Promise<Row[]>;
  filterAuthorized: (batch: Row[]) => Promise<Row[]>;
  getCutoff?: () => Promise<HistoryCutoffResult>;
}): Promise<Row[]> {
  const targetCount = options.limit + 1;
  const collected: Row[] = [];
  let batchCursor = options.initialCursor;
  let batchLimit = targetCount;
  let cutoffResolved = false;
  let cutoffMs: number | null = null;

  while (collected.length < targetCount) {
    const batch = await options.fetchBatch(batchCursor, batchLimit);
    if (batch.length === 0) break;
    if (options.getCutoff && !cutoffResolved) {
      const cutoff = await options.getCutoff();
      if (cutoff.failed) return [];
      cutoffMs = cutoff.cutoffMs;
      cutoffResolved = true;
    }
    let candidates = batch;
    let reachedCutoff = false;
    if (cutoffMs !== null) {
      candidates = [];
      for (const row of batch) {
        const atMs = new Date(row.resolvedAt!).getTime();
        const pastCutoff = options.sort === "oldest" ? atMs > cutoffMs : atMs < cutoffMs;
        if (pastCutoff) {
          reachedCutoff = true;
          break;
        }
        candidates.push(row);
      }
    }
    if (candidates.length > 0) {
      const authorized = await options.filterAuthorized(candidates);
      for (const row of authorized) {
        collected.push(row);
        if (collected.length >= targetCount) break;
      }
    }
    if (reachedCutoff || collected.length >= targetCount || batch.length < batchLimit) break;
    const last = batch[batch.length - 1]!;
    batchCursor = {
      at: new Date(last.resolvedAt!).toISOString(),
      id: `${options.keyPrefix}:${last.sourceId}`,
      sort: options.sort,
    };
    batchLimit = Math.min(batchLimit * 2, MAX_AUTH_FILTER_BATCH_LIMIT);
  }

  return collected;
}

/**
 * The person each answered card was for, when someone else answered it
 * ("Answered by @x for @y"). A transfer is not the answer, so it is skipped.
 */
async function handledForBySource(db: Db, companyId: string, items: Array<Pick<DecisionHistoryItem, "sourceKind" | "sourceId">>) {
  const result = new Map<string, string>();
  if (items.length === 0) return result;
  // A budget hard stop's receipt names the incident, not its approval.
  const approvalIds = items.filter((item) => item.sourceKind === "approval").map((item) => item.sourceId);
  const incidentRows = approvalIds.length === 0 ? [] : await db
    .select({ id: budgetIncidents.id, approvalId: budgetIncidents.approvalId })
    .from(budgetIncidents)
    .where(and(eq(budgetIncidents.companyId, companyId), inArray(budgetIncidents.approvalId, approvalIds)));
  const approvalByIncident = new Map(incidentRows.map((row) => [row.id, row.approvalId!]));
  const sourceIds = [...items.map((item) => item.sourceId), ...approvalByIncident.keys()];
  const rows = await db
    .select({ details: activityLog.details, createdAt: activityLog.createdAt })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, companyId),
      // Match the partial index predicate AND bind the 2nd B-tree key of
      // `activity_log_company_handled_for_created_idx`; without `>= ''`,
      // PostgreSQL estimates high selectivity for `IS NOT NULL` and falls back
      // to a full-table Seq Scan of `activity_log`.
      sql`(${activityLog.details} ->> 'handledForUserId') IS NOT NULL`,
      sql`(${activityLog.details} ->> 'handledForUserId') >= ''`,
      inArray(sql<string>`${activityLog.details} -> 'receipt' ->> 'sourceId'`, sourceIds),
    ))
    .orderBy(desc(activityLog.createdAt));
  for (const row of rows) {
    const receipt = readAttentionHandledDetails(row.details);
    const userId = (row.details as Record<string, unknown> | null)?.handledForUserId;
    if (!receipt || receipt.outcome === "transferred" || typeof userId !== "string") continue;
    const budgetApprovalId = receipt.sourceKind === "budget_alert" ? approvalByIncident.get(receipt.sourceId) : undefined;
    const key = budgetApprovalId ? `approval:${budgetApprovalId}` : `${receipt.sourceKind}:${receipt.sourceId}`;
    if (!result.has(key)) result.set(key, userId);
  }
  return result;
}

export function decisionHistoryService(db: Db) {
  return { async list(companyId: string, options: HistoryOptions): Promise<DecisionHistoryPage> {
    if (options.issueIds?.length === 0) return { items: [], nextCursor: null };
    const limit = Math.max(1, Math.min(options.limit ?? 40, 100));
    const sort = options.sort ?? "newest";
    const cursor = decodeDecisionHistoryCursor(options.cursor, sort);
    const since = options.since ? new Date(options.since) : null;
    if (since && !Number.isFinite(since.getTime())) throw badRequest("Invalid decision history date");
    const timing = options.timing ?? createAttentionHistoryTiming();
    const mine = options.scope === "mine";
    const handledForMe = options.handledForMe === true;

    return timing.run(
      {
        "attention.history.scope": mine ? "mine" : "all",
        "attention.history.sort": sort,
        "attention.history.handled_for_me": handledForMe,
        "attention.history.has_since": Boolean(since),
        "attention.history.has_cursor": Boolean(cursor),
        "attention.history.has_search": Boolean(options.search),
        "attention.history.limit": limit,
      },
      async (setRootAttrs) => {
        const resultOutcomeFilter = options.outcome && RESULT_OUTCOME_FILTERS.has(options.outcome)
          ? options.outcome === "withdrawn_by_user" ? "withdrawn" : options.outcome
          : null;
        const withdrawnFilter = options.outcome === "withdrawn" || options.outcome === "withdrawn_by_user";
        const decisionImpossible = !withdrawnFilter && Boolean(resultOutcomeFilter);
        const approvalImpossible = !withdrawnFilter
          && (Boolean(resultOutcomeFilter) || options.outcome === "answered" || options.outcome === "decided" || options.outcome === "expired");

        const userId = options.userId;
        const needsReceipts = handledForMe || mine;
        // `handledForMe` already requires a receipt naming `userId` in
        // `handledForUserId`, which strictly implies the `mine` scope, so
        // instigator traversal is unnecessary when `handledForMe` is set.
        const needsInstigated = mine && !handledForMe;

        const [bootstrap, scopeInputs] = await Promise.all([
          timing.time("bootstrap", async () => {
            const [readable, companyRows, approvalReadable] = await Promise.all([
              issueReadSqlCondition(db, options.actor),
              db.select({
                prefix: companies.issuePrefix,
                budgetOwnerUserId: companies.budgetOwnerUserId,
              }).from(companies).where(eq(companies.id, companyId)),
              approvalImpossible ? Promise.resolve(null) : approvalReadSqlCondition(db, options.actor),
            ]);
            return { readable, company: companyRows[0] ?? null, approvalReadable };
          }),
          needsReceipts || needsInstigated
            ? timing.time("scope_inputs", async (setScopeAttrs) => {
                const [receipts, instigatedIssueIds] = await Promise.all([
                  needsReceipts
                    ? loadUserReceiptSources(db, companyId, userId, handledForMe ? "handled_for_me" : "handled_by_or_for_me")
                    : Promise.resolve<UserReceiptSources>({ interactionIds: [], decisionIds: [], approvalIds: [] }),
                  needsInstigated
                    ? loadInstigatedIssueIds(db, companyId, userId)
                    : Promise.resolve<string[]>([]),
                ]);
                setScopeAttrs({
                  "attention.history.receipt_source_count":
                    receipts.interactionIds.length + receipts.decisionIds.length + receipts.approvalIds.length,
                  "attention.history.instigated_issue_count": instigatedIssueIds.length,
                });
                return { receipts, instigatedIssueIds };
              })
            : Promise.resolve({
                receipts: { interactionIds: [], decisionIds: [], approvalIds: [] } as UserReceiptSources,
                instigatedIssueIds: [] as string[],
              }),
        ]);

        const { readable, company, approvalReadable } = bootstrap;
        if (!company) {
          setRootAttrs({ "attention.history.item_count": 0 });
          return { items: [], nextCursor: null };
        }
        const { receipts, instigatedIssueIds } = scopeInputs;
        const isBudgetOwner = company.budgetOwnerUserId === userId;

        // Cursor timestamps use the JSON/Date millisecond precision. Normalize SQL
        // ordering to that same precision; the canonical source key breaks ties.
        const rawInteractionTime = issueThreadInteractions.resolvedAt;
        const rawDecisionTime = sql<Date>`coalesce(${decisions.decidedAt}, ${decisions.updatedAt})`;
        const rawApprovalTime = sql<Date>`coalesce(${approvals.decidedAt}, ${approvals.updatedAt})`;
        const interactionTime = sql<Date>`date_trunc('milliseconds', ${rawInteractionTime})`;
        const decisionTime = sql<Date>`date_trunc('milliseconds', ${rawDecisionTime})`;
        const approvalTime = sql<Date>`date_trunc('milliseconds', ${rawApprovalTime})`;
        const interactionKey = sql<string>`'issue_thread_interaction:' || ${issueThreadInteractions.id}`;
        const decisionKey = sql<string>`'decision:' || ${decisions.id}`;
        const approvalKey = sql<string>`'approval:' || ${approvals.id}`;
        // Same fallback as the card title (`approvalTitle`), so search finds what the person sees.
        const approvalTitleSql = sql<string>`coalesce(nullif(btrim(${approvals.payload}->>'title'), ''), nullif(btrim(${approvals.payload}->>'summary'), ''), replace(${approvals.type}, '_', ' '))`;
        const completedItemReview = and(eq(issueThreadInteractions.kind, "request_item_verdicts"),
          eq(issueThreadInteractions.status, "answered"), sql`${issueThreadInteractions.result}->>'outcome' = 'resolved'`);
        // Item reviews retain their canonical answered status, but outcome filters
        // describe the recorded verdicts. A mixed review can match both outcomes.
        const interactionOutcome = options.outcome === "accepted" || options.outcome === "rejected"
          ? or(eq(issueThreadInteractions.status, options.outcome), and(completedItemReview,
            sql`${issueThreadInteractions.result} @> ${JSON.stringify({ items: [{ verdict: options.outcome === "accepted" ? "approve" : "reject" }] })}::jsonb`))
          : options.outcome === "answered"
            ? and(eq(issueThreadInteractions.status, "answered"), sql`${issueThreadInteractions.kind} <> 'request_item_verdicts'`)
            : resultOutcomeFilter
              ? and(sql`${issueThreadInteractions.result}->>'outcome' = ${resultOutcomeFilter}`,
                options.outcome === "withdrawn_by_user" ? isNotNull(issueThreadInteractions.resolvedByUserId) : undefined)
              // "Expired" is a time-out or supersede; a card that closed with its
              // task is stored as expired too but has its own filter.
              : options.outcome === "expired"
                ? and(eq(issueThreadInteractions.status, "expired"),
                  sql`coalesce(${issueThreadInteractions.result}->>'outcome', '') <> 'issue_closed'`)
                : options.outcome ? eq(issueThreadInteractions.status, options.outcome) : undefined;
        // A decision a person withdrew is a cancelled decision with its closer
        // recorded; skipped and task-closed outcomes do not exist for decisions.
        const decisionOutcome = withdrawnFilter
          ? and(eq(decisions.status, "cancelled"), isNotNull(decisions.decidedByUserId))
          : decisionImpossible
            ? sql`false`
            : options.outcome ? eq(decisions.status, options.outcome) : undefined;
        // Approvals use their own statuses. Approved and rejected map to the
        // shared Approved and Changes requested filters; a cancel by a person is
        // a withdraw. Approvals never expire, answer, decide or close with a task.
        const approvalStatusByFilter: Record<string, string> = { accepted: "approved", rejected: "rejected" };
        const approvalOutcome = withdrawnFilter
          ? and(eq(approvals.status, "cancelled"), isNotNull(approvals.decidedByUserId))
          : approvalImpossible
            ? sql`false`
            : options.outcome ? eq(approvals.status, approvalStatusByFilter[options.outcome] ?? options.outcome) : undefined;

        const audienceIsUser = needsInstigated ? issueAudienceIsUserCondition(userId, instigatedIssueIds) : undefined;
        // "Handled by me or for me": what the person answered, withdrew or
        // transferred, what a different person handled for them, and the cards
        // whose audience is them: the addressee or requester, else the task's person.
        const interactionScope = mine && !handledForMe ? or(
          eq(issueThreadInteractions.resolvedByUserId, userId),
          eq(issueThreadInteractions.addresseeUserId, userId),
          and(isNull(issueThreadInteractions.addresseeUserId), audienceIsUser),
          receipts.interactionIds.length > 0 ? uuidAnySql(issueThreadInteractions.id, receipts.interactionIds) : undefined,
        ) : undefined;
        const decisionScope = mine && !handledForMe ? or(
          eq(decisions.decidedByUserId, userId),
          audienceIsUser,
          receipts.decisionIds.length > 0 ? uuidAnySql(decisions.id, receipts.decisionIds) : undefined,
        ) : undefined;
        const approvalScope = mine && !handledForMe ? or(
          eq(approvals.decidedByUserId, userId),
          eq(approvals.requestedByUserId, userId),
          and(isNull(approvals.requestedByUserId), isNotNull(issues.id), audienceIsUser),
          // A hard stop's override approval is folded into the budget owner's card.
          isBudgetOwner ? eq(approvals.type, "budget_override_required") : undefined,
          receipts.approvalIds.length > 0 ? uuidAnySql(approvals.id, receipts.approvalIds) : undefined,
        ) : undefined;

        const searchPattern = options.search ? `%${options.search.replace(/[\\%_]/g, "\\$&")}%` : null;
        const sharedConditions = (
          rawTime: SQL | typeof issueThreadInteractions.resolvedAt,
          truncatedTime: SQL,
          key: SQL,
          title: SQL | typeof decisions.title | typeof issueThreadInteractions.title,
          batchCursor: Cursor | null,
        ) => [
          options.issueIds ? inArray(issues.id, options.issueIds) : undefined,
          options.projectId ? eq(issues.projectId, options.projectId) : undefined,
          searchPattern ? or(ilike(title, searchPattern), ilike(issues.identifier, searchPattern), ilike(issues.title, searchPattern)) : undefined,
          // `since` has millisecond precision, so `t >= since` is equivalent to
          // `date_trunc('milliseconds', t) >= since` while staying index-friendly.
          since ? sql`${rawTime} >= ${since.toISOString()}::timestamptz` : undefined,
          batchCursor ? sql`(${truncatedTime}, ${key}) ${sql.raw(sort === "oldest" ? ">" : "<")} (${batchCursor.at}::timestamptz, ${batchCursor.id})` : undefined,
        ];
        const order = sort === "oldest" ? asc : desc;
        const skipInteractions = handledForMe && receipts.interactionIds.length === 0;
        const skipDecisions = decisionImpossible || (handledForMe && receipts.decisionIds.length === 0);
        const skipApprovals = approvalImpossible || (handledForMe && receipts.approvalIds.length === 0);

        const firstApprovalLink = db
          .select({ issueId: sql<string>`first_link.issue_id`.as("issue_id") })
          .from(sql`issue_approvals first_link`)
          .where(sql`first_link.company_id = ${approvals.companyId} and first_link.approval_id = ${approvals.id}`)
          .orderBy(sql`first_link.issue_id`)
          .limit(1)
          .as("first_approval_link");

        // Three bounded, keyset-paginated candidate reads verified against the
        // exact task/approval read predicates in small batches so authorization
        // subplans only evaluate on candidate rows instead of scanning the full
        // company issue and approval tables. Interactions and decisions also
        // establish an exact timestamp cutoff so approvals that cannot enter
        // the top `limit + 1` page are pruned before `approvalReadSqlCondition`.
        const interactionsPromise = skipInteractions
          ? Promise.resolve([])
          : timing.time("interactions", () =>
              collectAuthorizedHistoryRows({
                limit,
                sort,
                initialCursor: cursor,
                keyPrefix: "issue_thread_interaction",
                fetchBatch: (batchCursor, batchLimit) =>
                  db.select({
                    sourceId: issueThreadInteractions.id,
                    issueId: issues.id,
                    issueIdentifier: issues.identifier,
                    issueTitle: issues.title,
                    agentId: agents.id,
                    agentName: agents.name,
                    projectId: projects.id,
                    projectName: projects.name,
                    title: issueThreadInteractions.title,
                    outcome: issueThreadInteractions.status,
                    resolvedAt: interactionTime,
                    resolvedByUserId: issueThreadInteractions.resolvedByUserId,
                    resolvedByAgentId: issueThreadInteractions.resolvedByAgentId,
                    kind: issueThreadInteractions.kind,
                    payload: issueThreadInteractions.payload,
                    result: issueThreadInteractions.result,
                  })
                    .from(issueThreadInteractions)
                    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, companyId)))
                    .leftJoin(agents, and(eq(agents.id, issueThreadInteractions.createdByAgentId), eq(agents.companyId, companyId)))
                    .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId)))
                    .where(and(
                      eq(issueThreadInteractions.companyId, companyId),
                      isNotNull(issueThreadInteractions.resolvedAt),
                      notInArray(issueThreadInteractions.status, ["pending"]),
                      interactionOutcome,
                      interactionScope,
                      handledForMe ? uuidAnySql(issueThreadInteractions.id, receipts.interactionIds) : undefined,
                      options.agentId ? eq(issueThreadInteractions.createdByAgentId, options.agentId) : undefined,
                      ...sharedConditions(rawInteractionTime, interactionTime, interactionKey, issueThreadInteractions.title, batchCursor),
                    ))
                    .orderBy(order(interactionTime), order(interactionKey))
                    .limit(batchLimit),
                filterAuthorized: async (batch) => {
                  const readableIds = await filterReadableIssueIds(
                    db,
                    companyId,
                    batch.map((row) => row.issueId),
                    readable,
                  );
                  return batch.filter((row) => readableIds.has(row.issueId));
                },
              }),
            );
        const decisionsPromise = skipDecisions
          ? Promise.resolve([])
          : timing.time("decisions", () =>
              collectAuthorizedHistoryRows({
                limit,
                sort,
                initialCursor: cursor,
                keyPrefix: "decision",
                fetchBatch: (batchCursor, batchLimit) =>
                  db.select({
                    sourceId: decisions.id,
                    issueId: issues.id,
                    issueIdentifier: issues.identifier,
                    issueTitle: issues.title,
                    agentId: agents.id,
                    agentName: agents.name,
                    projectId: projects.id,
                    projectName: projects.name,
                    title: decisions.title,
                    outcome: decisions.status,
                    resolvedAt: decisionTime,
                    resolvedByUserId: decisions.decidedByUserId,
                    chosenOptionId: decisions.chosenOptionId,
                    options: decisions.options,
                    metadata: decisions.metadata,
                  })
                    .from(decisions)
                    .innerJoin(issues, and(eq(issues.id, decisions.originIssueId), eq(issues.companyId, companyId)))
                    .leftJoin(agents, and(eq(agents.id, decisions.originAgentId), eq(agents.companyId, companyId)))
                    .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId)))
                    .where(and(
                      eq(decisions.companyId, companyId),
                      notInArray(decisions.status, ["open"]),
                      decisionOutcome,
                      decisionScope,
                      handledForMe ? uuidAnySql(decisions.id, receipts.decisionIds) : undefined,
                      options.agentId ? eq(decisions.originAgentId, options.agentId) : undefined,
                      ...sharedConditions(rawDecisionTime, decisionTime, decisionKey, decisions.title, batchCursor),
                    ))
                    .orderBy(order(decisionTime), order(decisionKey))
                    .limit(batchLimit),
                filterAuthorized: async (batch) => {
                  const decisionIds = batch.map((row) => row.sourceId);
                  const [readableOrigins, targetRows] = await Promise.all([
                    filterReadableIssueIds(db, companyId, batch.map((row) => row.issueId), readable),
                    db.select({
                      decisionId: decisionTargetIssues.decisionId,
                      companyId: decisionTargetIssues.companyId,
                      issueId: decisionTargetIssues.issueId,
                    })
                      .from(decisionTargetIssues)
                      .where(inArray(decisionTargetIssues.decisionId, decisionIds)),
                  ]);
                  const extraTargetIds = targetRows
                    .filter((target) => target.companyId === companyId && !readableOrigins.has(target.issueId))
                    .map((target) => target.issueId);
                  const readableTargets = extraTargetIds.length > 0
                    ? await filterReadableIssueIds(db, companyId, extraTargetIds, readable)
                    : new Set<string>();
                  const blockedDecisionIds = new Set<string>();
                  for (const target of targetRows) {
                    if (
                      target.companyId !== companyId
                      || (!readableOrigins.has(target.issueId) && !readableTargets.has(target.issueId))
                    ) {
                      blockedDecisionIds.add(target.decisionId);
                    }
                  }
                  return batch.filter((row) => readableOrigins.has(row.issueId) && !blockedDecisionIds.has(row.sourceId));
                },
              }),
            );
        const approvalCutoffPromise: Promise<HistoryCutoffResult> = Promise.all([
          interactionsPromise,
          decisionsPromise,
        ]).then(
          ([iRows, dRows]) => ({
            failed: false,
            cutoffMs: computeHistoryCutoffMs([...iRows, ...dRows], limit, sort),
          }),
          () => ({ failed: true, cutoffMs: null }),
        );
        const approvalsPromise = skipApprovals
          ? Promise.resolve([])
          : timing.time("approvals", () =>
              collectAuthorizedHistoryRows({
                limit,
                sort,
                initialCursor: cursor,
                keyPrefix: "approval",
                getCutoff: () => approvalCutoffPromise,
                fetchBatch: (batchCursor, batchLimit) =>
                  db.select({
                    sourceId: approvals.id,
                    linkedIssueId: sql<string | null>`${firstApprovalLink.issueId}`,
                    issueId: issues.id,
                    issueIdentifier: issues.identifier,
                    issueTitle: issues.title,
                    agentId: agents.id,
                    agentName: agents.name,
                    projectId: projects.id,
                    projectName: projects.name,
                    type: approvals.type,
                    payload: approvals.payload,
                    outcome: approvals.status,
                    resolvedAt: approvalTime,
                    resolvedByUserId: approvals.decidedByUserId,
                    decisionNote: approvals.decisionNote,
                  })
                    .from(approvals)
                    .leftJoinLateral(firstApprovalLink, sql`true`)
                    .leftJoin(issues, and(eq(issues.id, firstApprovalLink.issueId), eq(issues.companyId, companyId)))
                    .leftJoin(agents, and(eq(agents.id, approvals.requestedByAgentId), eq(agents.companyId, companyId)))
                    .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId)))
                    .where(and(
                      eq(approvals.companyId, companyId),
                      notInArray(approvals.status, ["pending"]),
                      approvalOutcome,
                      approvalScope,
                      handledForMe ? uuidAnySql(approvals.id, receipts.approvalIds) : undefined,
                      options.agentId ? eq(approvals.requestedByAgentId, options.agentId) : undefined,
                      ...sharedConditions(rawApprovalTime, approvalTime, approvalKey, approvalTitleSql, batchCursor),
                    ))
                    .orderBy(order(approvalTime), order(approvalKey))
                    .limit(batchLimit),
                filterAuthorized: async (batch) => {
                  const candidateIds = batch.map((row) => row.sourceId);
                  const candidateIssueIds = batch.flatMap((row) => (row.issueId ? [row.issueId] : []));
                  const [readableApprovalRows, readableIssues] = await Promise.all([
                    db.select({ id: approvals.id })
                      .from(approvals)
                      .where(and(
                        eq(approvals.companyId, companyId),
                        inArray(approvals.id, candidateIds),
                        approvalReadable!,
                      )),
                    filterReadableIssueIds(db, companyId, candidateIssueIds, readable),
                  ]);
                  const readableApprovalIds = new Set(readableApprovalRows.map((row) => row.id));
                  return batch.filter((row) =>
                    readableApprovalIds.has(row.sourceId)
                    && (row.linkedIssueId === null || (row.issueId !== null && readableIssues.has(row.issueId))),
                  );
                },
              }),
            );
        const [interactionRows, decisionRows, approvalRows] = await Promise.all([
          interactionsPromise,
          decisionsPromise,
          approvalsPromise,
        ]);

        const interactionItems: DecisionHistoryItem[] = interactionRows.map(({ kind, payload, result, ...row }) => {
          const target = decisionHistoryTarget(payload);
          return { ...row, title: row.title ?? row.issueTitle, resolvedAt: new Date(row.resolvedAt!).toISOString(),
            id: `issue_thread_interaction:${row.sourceId}`, sourceKind: "issue_thread_interaction",
            label: interactionHistoryLabel({ kind, status: row.outcome, result, resolvedByUserId: row.resolvedByUserId }),
            action: interactionHistoryAction({ kind, status: row.outcome, result, resolvedByUserId: row.resolvedByUserId }),
            resultOutcome: interactionHistoryResultOutcome(result),
            reason: interactionHistoryReason(result), target,
            href: decisionHistoryHref(company.prefix, row.issueIdentifier ?? row.issueId, "issue_thread_interaction", row.sourceId, target) };
        });
        const decisionItems: DecisionHistoryItem[] = decisionRows.map(({ chosenOptionId, options: choices, metadata, ...row }) => {
          const chosenLabel = choices.find((choice) => choice.id === chosenOptionId)?.label ?? null;
          return {
            ...row, id: `decision:${row.sourceId}`, sourceKind: "decision", resolvedByAgentId: null,
            resolvedAt: new Date(row.resolvedAt).toISOString(), target: null,
            label: chosenLabel ?? (row.outcome === "expired" ? "Expired"
              : row.outcome === "cancelled" ? HISTORY_OUTCOME_LABELS[row.resolvedByUserId ? "withdrawn_by_user" : "cancelled"] : "Decision recorded"),
            action: decisionHistoryAction({ status: row.outcome, resolvedByUserId: row.resolvedByUserId, chosenLabel }),
            resultOutcome: row.outcome === "cancelled" && row.resolvedByUserId ? "withdrawn" : null,
            reason: interactionHistoryReason({ reason: metadata.cancelReason }),
            href: decisionHistoryHref(company.prefix, row.issueIdentifier ?? row.issueId, "decision", row.sourceId, null),
          };
        });
        const approvalItems: DecisionHistoryItem[] = approvalRows.map(({ type, payload, decisionNote, linkedIssueId: _linkedIssueId, ...row }) => {
          const withdrawn = row.outcome === "cancelled" && row.resolvedByUserId != null;
          return {
            ...row, id: `approval:${row.sourceId}`, sourceKind: "approval", resolvedByAgentId: null,
            title: approvalTitle(type, payload), resolvedAt: new Date(row.resolvedAt).toISOString(), target: null,
            label: approvalHistoryLabel({ status: row.outcome, decidedByUserId: row.resolvedByUserId, type }),
            action: approvalHistoryAction({ status: row.outcome, decidedByUserId: row.resolvedByUserId, type }),
            resultOutcome: withdrawn ? "withdrawn" : null,
            // The decision note is the withdraw reason only for a cancel.
            reason: row.outcome === "cancelled" ? interactionHistoryReason({ reason: decisionNote }) : null,
            // An approval's own page lists its linked tasks and the full decision.
            href: `/${encodeURIComponent(company.prefix)}/approvals/${encodeURIComponent(row.sourceId)}`,
          };
        });
        const page = pageDecisionHistory([...interactionItems, ...decisionItems, ...approvalItems], limit, sort);
        const handledFor = await timing.time("handled_for", () => handledForBySource(db, companyId, page.items));
        for (const item of page.items) item.handledForUserId = handledFor.get(item.id) ?? null;
        setRootAttrs({ "attention.history.item_count": page.items.length });
        return page;
      },
    );
  } };
}
