import { and, eq, inArray, sql } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, issueThreadInteractions, type Db } from "@paperclipai/db";
import { inUuidArray, textAsUuid } from "../database-id-filter.js";

export const HUMAN_RECOVERY_OWNER_TYPES = ["user", "board"] as const;
const OPEN_RECOVERY_ATTENTION_STATUSES = ["active", "escalated"] as const;

export function recoveryActionAttentionCondition() {
  return and(inArray(issueRecoveryActions.status, [...OPEN_RECOVERY_ATTENTION_STATUSES]),
    inArray(issueRecoveryActions.ownerType, [...HUMAN_RECOVERY_OWNER_TYPES]))!;
}
export const ATTENTION_BUDGET_WARNING_PERCENT = 85;
export const ATTENTION_AGENT_ERROR_STATUS = "error";

function confirmationAudienceKey(row: { issueId: string; addresseeUserId?: string | null; addresseeAgentId?: string | null }) {
  return `${row.issueId}:${row.addresseeUserId ?? ""}:${row.addresseeAgentId ?? ""}`;
}

const PLAN_DOCUMENT_TARGET = { type: "issue_document", key: "plan" } as const;

export function isPlanDocumentTarget(payload: unknown) {
  const target = (payload as { target?: Partial<typeof PLAN_DOCUMENT_TARGET> } | null)?.target;
  return target?.type === PLAN_DOCUMENT_TARGET.type && target.key === PLAN_DOCUMENT_TARGET.key;
}

function payloadFlag(payload: unknown, key: string) {
  return Boolean(payload && typeof payload === "object" && key in payload && (payload as Record<string, unknown>)[key]);
}

/** Payload keys that bind a confirmation to one specific action (tool call, secret, app connection). */
const GOVERNED_CONFIRMATION_PAYLOAD_KEYS = ["toolAction", "secretProposal", "connectionAuthorization"] as const;

/** Governed confirmations gate one action; answering one never answers an ordinary ask, and vice versa. */
function governedAction(payload: unknown) {
  // Truthy, not key presence: the summary read projects absent keys as JSON null.
  return GOVERNED_CONFIRMATION_PAYLOAD_KEYS.some((key) => payloadFlag(payload, key));
}

/**
 * A pending confirmation is superseded once the same issue has a newer
 * ordinary confirmation — pending, or already answered/expired. Without the
 * settled case, answering the newest card (from chat or anywhere else)
 * resurfaces the older ask it replaced. Quality approvals stay
 * independent; tool-action, secret-proposal and app-connection approvals gate
 * one specific action, so they neither hide nor are hidden by a settled
 * confirmation.
 * Only an ask to the same recipient settles it, so one person's answer never
 * hides a request addressed to someone else.
 */
export function collapsePendingConfirmationsToNewest<T extends {
  id: string;
  issueId: string;
  kind: string;
  createdAt: Date;
  payload: unknown;
  addresseeUserId?: string | null;
  addresseeAgentId?: string | null;
}>(rows: T[], newestSettledConfirmationAt: ReadonlyMap<string, Date> = new Map()) {
  const independent = (row: T) => isPlanDocumentTarget(row.payload)
    || payloadFlag(row.payload, "qualityReview")
    || governedAction(row.payload);
  const newestByGroup = new Map<string, T>();
  for (const row of rows) {
    if (row.kind !== "request_confirmation" || independent(row)) continue;
    const groupKey = confirmationAudienceKey(row);
    const newest = newestByGroup.get(groupKey);
    if (
      !newest
      || row.createdAt.getTime() > newest.createdAt.getTime()
      || (row.createdAt.getTime() === newest.createdAt.getTime() && row.id > newest.id)
    ) {
      newestByGroup.set(groupKey, row);
    }
  }

  return rows.filter((row) => {
    if (row.kind !== "request_confirmation" || independent(row)) return true;
    if (newestByGroup.get(confirmationAudienceKey(row))?.id !== row.id) return false;
    const settledAt = newestSettledConfirmationAt.get(confirmationAudienceKey(row));
    return !settledAt || settledAt.getTime() <= row.createdAt.getTime();
  });
}

// Cancelled/failed replacements do not settle the ask, so an older card returns.
const SETTLED_CONFIRMATION_STATUSES = ["accepted", "rejected", "answered", "expired"] as const;

/** Newest answered/expired ordinary confirmation per issue and recipient (see the collapse above). */
export async function loadNewestSettledConfirmationAt(db: Db, companyId: string, issueIds: string[]) {
  const ids = [...new Set(issueIds)];
  if (ids.length === 0) return new Map<string, Date>();
  const rows = await db.select({
    issueId: issueThreadInteractions.issueId,
    addresseeUserId: issueThreadInteractions.addresseeUserId,
    addresseeAgentId: issueThreadInteractions.addresseeAgentId,
    createdAt: sql<string>`max(${issueThreadInteractions.createdAt})::text`,
  }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, companyId),
    inUuidArray(issueThreadInteractions.issueId, ids),
    eq(issueThreadInteractions.kind, "request_confirmation"),
    inArray(issueThreadInteractions.status, [...SETTLED_CONFIRMATION_STATUSES]),
    sql`jsonb_typeof(${issueThreadInteractions.payload}->'qualityReview') is distinct from 'object'`,
    sql`not (${issueThreadInteractions.payload} ?| array['toolAction', 'secretProposal', 'connectionAuthorization'])`,
    sql`(
      ${issueThreadInteractions.payload}->'target'->>'type' = ${PLAN_DOCUMENT_TARGET.type}
      and ${issueThreadInteractions.payload}->'target'->>'key' = ${PLAN_DOCUMENT_TARGET.key}
    ) is not true`,
  )).groupBy(issueThreadInteractions.issueId, issueThreadInteractions.addresseeUserId, issueThreadInteractions.addresseeAgentId);
  return new Map(rows.map((row) => [confirmationAudienceKey(row), new Date(row.createdAt)]));
}

export function readRunIssueId(contextSnapshot: Record<string, unknown> | null) {
  const issueId = contextSnapshot?.issueId ?? contextSnapshot?.taskId;
  return typeof issueId === "string" && issueId.length > 0 ? issueId : null;
}

type FailedRunProbe = { id: string; agentId: string; issueId: string | null; createdAt: Date };

const FAILED_RUN_PROBE_BATCH_SIZE = 1000;

export async function listFailedRunsWithNewerRun(db: Db, companyId: string, failedRuns: FailedRunProbe[]) {
  const withNewerRun = new Set<string>();
  const keyed = failedRuns.filter((run): run is FailedRunProbe & { issueId: string } => run.issueId !== null);
  const unkeyed = failedRuns.filter((run) => run.issueId === null);

  const [keyedIds, unkeyedIds] = await Promise.all([
    listKeyedFailedRunsWithNewerRun(db, companyId, keyed),
    listUnkeyedFailedRunsWithNewerRun(db, companyId, unkeyed),
  ]);

  for (const id of keyedIds) withNewerRun.add(id);
  for (const id of unkeyedIds) withNewerRun.add(id);
  return withNewerRun;
}

async function listUnkeyedFailedRunsWithNewerRun(db: Db, companyId: string, unkeyed: FailedRunProbe[]) {
  if (unkeyed.length === 0) return [];
  const oldestByAgent = new Map<string, Date>();
  for (const run of unkeyed) {
    const existing = oldestByAgent.get(run.agentId);
    if (!existing || run.createdAt < existing) oldestByAgent.set(run.agentId, run.createdAt);
  }
  const agentEntries = [...oldestByAgent.entries()];
  const latestByAgent = new Map<string, Date>();
  for (let start = 0; start < agentEntries.length; start += FAILED_RUN_PROBE_BATCH_SIZE) {
    const batch = agentEntries.slice(start, start + FAILED_RUN_PROBE_BATCH_SIZE);
    const agentIds = batch.map(([agentId]) => agentId);
    const oldestDates = batch.map(([, createdAt]) => createdAt.toISOString());
    // Probe one newest unkeyed run per unique agent via LATERAL LIMIT 1 so
    // thousands of failed runs for one agent still execute one query while
    // stopping at the newest unkeyed run instead of scanning the full window.
    const rows = await db.execute(sql`
      select probe.agent_id as "agentId", latest.created_at as "createdAt"
      from unnest(
        ${sql.param(agentIds)}::uuid[],
        ${sql.param(oldestDates)}::text[]
      ) as probe(agent_id, oldest_created_at)
      cross join lateral (
        select ${heartbeatRuns.createdAt} as created_at
        from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = ${companyId}
          and ${heartbeatRuns.agentId} = probe.agent_id
          and ${heartbeatRuns.createdAt} > probe.oldest_created_at::timestamptz
          and coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId', '') = ''
        order by ${heartbeatRuns.createdAt} desc
        limit 1
      ) latest
    `) as unknown as Array<{ agentId: string; createdAt: Date | string }>;
    for (const row of rows) {
      latestByAgent.set(row.agentId, row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt));
    }
  }
  const withNewerRun: string[] = [];
  for (const run of unkeyed) {
    if ((latestByAgent.get(run.agentId)?.getTime() ?? 0) > run.createdAt.getTime()) {
      withNewerRun.push(run.id);
    }
  }
  return withNewerRun;
}

async function listKeyedFailedRunsWithNewerRun(
  db: Db,
  companyId: string,
  keyed: Array<FailedRunProbe & { issueId: string }>,
) {
  if (keyed.length === 0) return [];
  const boundsByPair = new Map<string, Map<string, { oldest: Date; newest: Date }>>();
  for (const run of keyed) {
    let byIssue = boundsByPair.get(run.agentId);
    if (!byIssue) {
      byIssue = new Map<string, { oldest: Date; newest: Date }>();
      boundsByPair.set(run.agentId, byIssue);
    }
    const existing = byIssue.get(run.issueId);
    if (!existing) {
      byIssue.set(run.issueId, { oldest: run.createdAt, newest: run.createdAt });
    } else {
      if (run.createdAt < existing.oldest) existing.oldest = run.createdAt;
      if (run.createdAt > existing.newest) existing.newest = run.createdAt;
    }
  }
  const pairEntries: Array<{ agentId: string; issueId: string; oldestCreatedAt: Date; newestCreatedAt: Date }> = [];
  for (const [agentId, byIssue] of boundsByPair) {
    for (const [issueId, bounds] of byIssue) {
      pairEntries.push({ agentId, issueId, oldestCreatedAt: bounds.oldest, newestCreatedAt: bounds.newest });
    }
  }
  const latestByPair = new Map<string, Map<string, number>>();
  for (let start = 0; start < pairEntries.length; start += FAILED_RUN_PROBE_BATCH_SIZE) {
    const batch = pairEntries.slice(start, start + FAILED_RUN_PROBE_BATCH_SIZE);
    const agentIds = batch.map((entry) => entry.agentId);
    const issueIds = batch.map((entry) => entry.issueId);
    const newerFromDates = batch.map((entry) => new Date(entry.oldestCreatedAt.getTime() + 1).toISOString());
    const newestFromDates = batch.map((entry) => new Date(entry.newestCreatedAt.getTime() + 1).toISOString());
    const rows = await db.execute(sql`
      select probe.agent_id as "agentId", probe.issue_id as "issueId", latest.created_at as "createdAt"
      from unnest(
        ${sql.param(agentIds)}::uuid[],
        ${sql.param(issueIds)}::text[],
        ${sql.param(newerFromDates)}::text[],
        ${sql.param(newestFromDates)}::text[]
      ) as probe(agent_id, issue_id, newer_from, newest_from)
      cross join lateral (
        select coalesce(legacy_latest.created_at, native_latest.created_at) as created_at
        from (
          select ${textAsUuid(sql`probe.issue_id`)} as issue_uuid
        ) parsed
        left join lateral (
          select ${heartbeatRuns.createdAt} as created_at
          from ${heartbeatRuns}
          where parsed.issue_uuid is not null
            and ${heartbeatRuns.companyId} = ${companyId}
            and ${heartbeatRuns.nativeIssueId} = parsed.issue_uuid
            and ${heartbeatRuns.nativeIssueId} is not null
            and ${heartbeatRuns.agentId} = probe.agent_id
            and ${heartbeatRuns.createdAt} >= probe.newer_from::timestamptz
          order by ${heartbeatRuns.createdAt} desc nulls first, ${heartbeatRuns.id} desc nulls first
          limit 1
        ) native_latest on true
        left join lateral (
          select ${heartbeatRuns.createdAt} as created_at
          from ${heartbeatRuns}
          where (native_latest.created_at is null or native_latest.created_at < probe.newest_from::timestamptz)
            and ${heartbeatRuns.companyId} = ${companyId}
            and coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') = probe.issue_id
            and ${heartbeatRuns.agentId} = probe.agent_id
            and ${heartbeatRuns.createdAt} >= greatest(probe.newer_from::timestamptz, coalesce(native_latest.created_at, '-infinity'::timestamptz))
          order by ${heartbeatRuns.createdAt} desc nulls first, ${heartbeatRuns.id} desc nulls first
          limit 1
        ) legacy_latest on true
        where native_latest.created_at is not null or legacy_latest.created_at is not null
      ) latest
    `) as unknown as Array<{ agentId: string; issueId: string; createdAt: Date | string }>;
    for (const row of rows) {
      let byIssue = latestByPair.get(row.agentId);
      if (!byIssue) {
        byIssue = new Map<string, number>();
        latestByPair.set(row.agentId, byIssue);
      }
      const latestMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Date.parse(row.createdAt);
      byIssue.set(row.issueId, latestMs);
    }
  }
  const withNewerRun: string[] = [];
  for (const run of keyed) {
    const latestMs = latestByPair.get(run.agentId)?.get(run.issueId);
    if (latestMs !== undefined && latestMs >= run.createdAt.getTime() + 1) {
      withNewerRun.push(run.id);
    }
  }
  return withNewerRun;
}


export function requiresReviewAttention(input: {
  hasHumanParticipant: boolean; hasUserAssignee: boolean; hasPendingApproval: boolean; stalled: boolean;
}) {
  return input.hasHumanParticipant || input.hasUserAssignee || input.hasPendingApproval || input.stalled;
}

export function terminalBlockerRequiresAttention<T extends { state?: string; blockingTreeLive?: boolean }>(
  attention: T | null | undefined,
): attention is T & { state: "stalled" | "needs_attention" } {
  return Boolean(attention && !attention.blockingTreeLive && ["stalled", "needs_attention"].includes(attention.state ?? ""));
}
