import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  approvals,
  connectionIntentDeliveries,
  heartbeatRuns,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
} from "@paperclipai/db";
import { parseIssueExecutionState } from "../issue-execution-policy.js";
import { visibleIssueCondition } from "../issue-visibility.js";

const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
const ACTIVE_WAKEUP_STATUSES = ["queued", "deferred_issue_execution", "claimed"] as const;

function sqlStringLiterals(values: readonly string[]) {
  return sql.join(
    values.map((value) => sql.raw(`'${value.replaceAll("'", "''")}'`)),
    sql`, `,
  );
}

const ACTIVE_RUN_STATUSES_SQL = sqlStringLiterals(ACTIVE_RUN_STATUSES);
const ACTIVE_WAKEUP_STATUSES_SQL = sqlStringLiterals(ACTIVE_WAKEUP_STATUSES);

export const DISPOSITION_REPAIR_MAX_ATTEMPTS = 5;
export const DISPOSITION_REPAIR_BASE_DELAYS_MS = [0, 60_000, 120_000, 240_000, 480_000] as const;

type DispositionRepairIssue = Pick<
  typeof issues.$inferSelect,
  | "id"
  | "companyId"
  | "status"
  | "assigneeAgentId"
  | "assigneeUserId"
  | "executionPolicy"
  | "executionState"
  | "monitorNextCheckAt"
>;

export const dispositionRepairIssueFields = {
  id: issues.id,
  companyId: issues.companyId,
  status: issues.status,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  executionPolicy: issues.executionPolicy,
  executionState: issues.executionState,
  monitorNextCheckAt: issues.monitorNextCheckAt,
};

export type DispositionRepairSourceState = {
  fingerprint: string;
  dependencyIssueIds: string[];
  hasActiveExecutionPath: boolean;
  hasDurableWaitingPath: boolean;
  durablePathReason: string | null;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function boundedRecoveryDelayMs(
  attempt: number,
  fingerprint: string,
  delays: readonly number[],
  lane: string,
) {
  const baseDelayMs = delays[attempt - 1];
  if (baseDelayMs === undefined) throw new Error(`Invalid ${lane} attempt: ${attempt}`);
  if (baseDelayMs === 0) return { baseDelayMs, jitterMs: 0, delayMs: 0 };

  const jitterBoundMs = Math.floor(baseDelayMs * 0.1);
  const sample = Number.parseInt(
    createHash("sha256").update(`${fingerprint}:${attempt}`).digest("hex").slice(0, 8),
    16,
  );
  const jitterMs = sample % (jitterBoundMs + 1);
  return { baseDelayMs, jitterMs, delayMs: baseDelayMs + jitterMs };
}

export function dispositionRepairDelayMs(attempt: number, fingerprint: string) {
  return boundedRecoveryDelayMs(
    attempt,
    fingerprint,
    DISPOSITION_REPAIR_BASE_DELAYS_MS,
    "disposition repair",
  );
}

export type DurableWaitingFacts = {
  hasBlocker: boolean;
  hasPendingInteraction: boolean;
  hasPendingApproval: boolean;
  hasPendingConnectionDelivery: boolean;
};

export type ActiveRecoveryReadinessTarget = {
  actionId: string;
  companyId: string;
  issueId: string;
  succeededAfter?: Date | null;
  latestRunId?: string | null;
};

export type ActiveRecoveryReadinessFacts = DurableWaitingFacts & {
  actionId: string;
  hasOpenChild: boolean;
  hasNewSourcePath: boolean;
};

const CONNECTION_DELIVERY_ISSUE_STATUSES = new Set(["in_progress", "in_review"]);
const connectionDeliveryIsFresh = sql`${connectionIntentDeliveries.createdAt} > now() - interval '5 minutes'`;

function dispositionRepairDurablePathReason(issue: DispositionRepairIssue, facts: DurableWaitingFacts) {
  return issue.assigneeUserId
    ? "user_owner"
    : facts.hasBlocker
      ? "blocker"
      : issue.monitorNextCheckAt && issue.monitorNextCheckAt.getTime() > Date.now()
        ? "monitor"
        : parseIssueExecutionState(issue.executionState)?.status === "pending"
          ? "execution_stage"
          : facts.hasPendingInteraction
            ? "interaction"
            : facts.hasPendingApproval
              ? "approval"
              : facts.hasPendingConnectionDelivery && CONNECTION_DELIVERY_ISSUE_STATUSES.has(issue.status)
                ? "connection_delivery"
                : null;
}

export function resolveDispositionRepairDurableWaitingState(
  issue: DispositionRepairIssue,
  facts: DurableWaitingFacts,
): Pick<DispositionRepairSourceState, "hasDurableWaitingPath" | "durablePathReason"> {
  const durablePathReason = dispositionRepairDurablePathReason(issue, facts);
  return { hasDurableWaitingPath: durablePathReason !== null, durablePathReason };
}

export async function readActiveRecoveryReadinessBatch(
  db: Db,
  targets: readonly ActiveRecoveryReadinessTarget[],
): Promise<Map<string, ActiveRecoveryReadinessFacts>> {
  const byActionId = new Map<string, ActiveRecoveryReadinessFacts>();
  if (targets.length === 0) return byActionId;

  const actionIds = targets.map((target) => target.actionId);
  const companyIds = targets.map((target) => target.companyId);
  const issueIds = targets.map((target) => target.issueId);
  const succeededAfters = targets.map((target) => target.succeededAfter ? target.succeededAfter.toISOString() : "");
  const latestRunIds = targets.map((target) => target.latestRunId ?? "");

  const rows = await db.execute<ActiveRecoveryReadinessFacts>(sql`with targets as (
    select *
    from unnest(
      ${sql.param(actionIds)}::uuid[],
      ${sql.param(companyIds)}::uuid[],
      ${sql.param(issueIds)}::uuid[],
      ${sql.param(succeededAfters)}::text[],
      ${sql.param(latestRunIds)}::text[]
    ) as t(action_id, company_id, issue_id, succeeded_after, latest_run_id)
  ),
  null_issue_active_wakes as materialized (
    select
      ${agentWakeupRequests.companyId} as company_id,
      ${agentWakeupRequests.payload} ->> 'taskId' as task_id,
      coalesce(${agentWakeupRequests.payload} ->> 'recoveryActionId', '') as recovery_action_id
    from ${agentWakeupRequests}
    where ${agentWakeupRequests.companyId} in (select distinct company_id from targets)
      and ${agentWakeupRequests.status} in (${ACTIVE_WAKEUP_STATUSES_SQL})
      and (${agentWakeupRequests.payload} ->> 'issueId') is null
      and (${agentWakeupRequests.payload} ->> 'taskId') is not null
  )
  select
    target.action_id as "actionId",
    exists (
      select 1 from ${issueRelations}
      inner join ${issues} on ${issues.companyId} = ${issueRelations.companyId}
        and ${issues.id} = ${issueRelations.issueId}
      where ${issueRelations.companyId} = target.company_id
        and ${issueRelations.relatedIssueId} = target.issue_id
        and ${issueRelations.type} = 'blocks'
        and ${issues.status} not in ('done', 'cancelled')
        and ${issues.hiddenAt} is null
    ) as "hasBlocker",
    exists (
      select 1 from ${issueThreadInteractions}
      where ${issueThreadInteractions.companyId} = target.company_id
        and ${issueThreadInteractions.issueId} = target.issue_id
        and ${issueThreadInteractions.status} = 'pending'
    ) as "hasPendingInteraction",
    exists (
      select 1 from ${issueApprovals}
      inner join ${approvals} on ${issueApprovals.approvalId} = ${approvals.id}
        and ${issueApprovals.companyId} = ${approvals.companyId}
      where ${issueApprovals.companyId} = target.company_id
        and ${approvals.companyId} = target.company_id
        and ${issueApprovals.issueId} = target.issue_id
        and ${approvals.status} in ('pending', 'revision_requested')
    ) as "hasPendingApproval",
    exists (
      select 1 from ${connectionIntentDeliveries}
      inner join ${issueThreadInteractions} on ${issueThreadInteractions.id} = ${connectionIntentDeliveries.interactionId}
        and ${issueThreadInteractions.companyId} = ${connectionIntentDeliveries.companyId}
      where ${connectionIntentDeliveries.companyId} = target.company_id
        and ${issueThreadInteractions.issueId} = target.issue_id
        and ${connectionIntentDeliveries.deliveredAt} is null
        and ${connectionDeliveryIsFresh}
    ) as "hasPendingConnectionDelivery",
    exists (
      select 1 from ${issues}
      where ${issues.companyId} = target.company_id
        and ${issues.parentId} = target.issue_id
        and ${visibleIssueCondition()}
        and ${issues.status} not in ('done', 'cancelled')
    ) as "hasOpenChild",
    (
      exists (
        select 1 from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = target.company_id
          and ${heartbeatRuns.status} in (${ACTIVE_RUN_STATUSES_SQL})
          and coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') = target.issue_id::text
          and coalesce(${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId', '') <> target.action_id::text
      )
      or exists (
        select 1 from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = target.company_id
          and ${agentWakeupRequests.status} in (${ACTIVE_WAKEUP_STATUSES_SQL})
          and (${agentWakeupRequests.payload} ->> 'issueId') = target.issue_id::text
          and coalesce(${agentWakeupRequests.payload} ->> 'recoveryActionId', '') <> target.action_id::text
      )
      or exists (
        select 1 from null_issue_active_wakes wake
        where wake.company_id = target.company_id
          and wake.task_id = target.issue_id::text
          and wake.recovery_action_id <> target.action_id::text
      )
      or (
        target.succeeded_after <> ''
        and exists (
          select 1 from ${heartbeatRuns}
          where ${heartbeatRuns.companyId} = target.company_id
            and ${heartbeatRuns.issueId} = target.issue_id
            and ${heartbeatRuns.status} = 'succeeded'
            and ${heartbeatRuns.createdAt} > greatest(
              target.succeeded_after::timestamptz,
              coalesce(
                (
                  select latest_failed.created_at
                  from ${heartbeatRuns} as latest_failed
                  where target.latest_run_id <> ''
                    and latest_failed.company_id = target.company_id
                    and latest_failed.id = target.latest_run_id::uuid
                ),
                '-infinity'::timestamptz
              )
            )
            and coalesce(${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId', '') <> target.action_id::text
        )
      )
    ) as "hasNewSourcePath"
  from targets as target`);

  for (const row of rows) {
    byActionId.set(row.actionId, row);
  }
  return byActionId;
}

export async function collectDispositionRepairSourceState(
  db: Db,
  input: {
    issue: DispositionRepairIssue;
    excludeRunId?: string | null;
    excludeWakeupRequestId?: string | null;
  },
): Promise<DispositionRepairSourceState> {
  const issue = input.issue;
  const [blockers, children, interactions, linkedApprovals, workProducts, activeRuns, queuedWakes, pendingDeliveries] =
    await Promise.all([
      db
        .select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
        .from(issueRelations)
        .innerJoin(
          issues,
          and(eq(issues.companyId, issueRelations.companyId), eq(issues.id, issueRelations.issueId)),
        )
        .where(
          and(
            eq(issueRelations.companyId, issue.companyId),
            eq(issueRelations.relatedIssueId, issue.id),
            eq(issueRelations.type, "blocks"),
            notInArray(issues.status, ["done", "cancelled"]),
            sql`${issues.hiddenAt} is null`,
          ),
        ),
      db
        .select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, issue.companyId),
            eq(issues.parentId, issue.id),
            notInArray(issues.status, ["done", "cancelled"]),
            sql`${issues.hiddenAt} is null`,
          ),
        ),
      db
        .select({
          id: issueThreadInteractions.id,
          status: issueThreadInteractions.status,
          kind: issueThreadInteractions.kind,
          continuationPolicy: issueThreadInteractions.continuationPolicy,
          updatedAt: issueThreadInteractions.updatedAt,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            inArray(issueThreadInteractions.status, ["pending", "accepted", "answered"]),
          ),
        ),
      db
        .select({ id: approvals.id, status: approvals.status, decidedAt: approvals.decidedAt })
        .from(issueApprovals)
        .innerJoin(
          approvals,
          and(
            eq(issueApprovals.approvalId, approvals.id),
            eq(issueApprovals.companyId, approvals.companyId),
          ),
        )
        .where(
          and(
            eq(issueApprovals.companyId, issue.companyId),
            eq(approvals.companyId, issue.companyId),
            eq(issueApprovals.issueId, issue.id),
            inArray(approvals.status, ["pending", "revision_requested", "approved"]),
          ),
        ),
      db
        .select({
          id: issueWorkProducts.id,
          type: issueWorkProducts.type,
          status: issueWorkProducts.status,
          reviewState: issueWorkProducts.reviewState,
          updatedAt: issueWorkProducts.updatedAt,
        })
        .from(issueWorkProducts)
        .where(
          and(
            eq(issueWorkProducts.companyId, issue.companyId),
            eq(issueWorkProducts.issueId, issue.id),
          ),
        ),
      db
        .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, issue.companyId),
            inArray(heartbeatRuns.status, [...ACTIVE_RUN_STATUSES]),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
            input.excludeRunId ? ne(heartbeatRuns.id, input.excludeRunId) : sql`true`,
          ),
        ),
      db
        .select({ id: agentWakeupRequests.id, agentId: agentWakeupRequests.agentId, status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, issue.companyId),
            inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issue.id}`,
            input.excludeWakeupRequestId
              ? ne(agentWakeupRequests.id, input.excludeWakeupRequestId)
              : sql`true`,
          ),
        ),
      db
        .select({ interactionId: connectionIntentDeliveries.interactionId })
        .from(connectionIntentDeliveries)
        .innerJoin(
          issueThreadInteractions,
          and(
            eq(issueThreadInteractions.id, connectionIntentDeliveries.interactionId),
            eq(issueThreadInteractions.companyId, connectionIntentDeliveries.companyId),
          ),
        )
        .where(
          and(
            eq(connectionIntentDeliveries.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            isNull(connectionIntentDeliveries.deliveredAt),
            connectionDeliveryIsFresh,
          ),
        )
        .limit(1),
    ]);

  const durablePathReason = dispositionRepairDurablePathReason(issue, {
    hasBlocker: blockers.length > 0,
    hasPendingInteraction: interactions.some((row) => row.status === "pending"),
    hasPendingApproval: linkedApprovals.some((row) => row.status === "pending" || row.status === "revision_requested"),
    hasPendingConnectionDelivery: pendingDeliveries.length > 0,
  });

  const durableState = {
    source: {
      status: issue.status,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      executionPolicy: issue.executionPolicy,
      executionState: issue.executionState,
      monitorNextCheckAt: issue.monitorNextCheckAt?.toISOString() ?? null,
    },
    blockers: blockers.sort((a, b) => a.id.localeCompare(b.id)),
    children: children.sort((a, b) => a.id.localeCompare(b.id)),
    interactions: interactions
      .map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    approvals: linkedApprovals
      .map((row) => ({ ...row, decidedAt: row.decidedAt?.toISOString() ?? null }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    workProducts: workProducts
      .map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
  const digest = createHash("sha256").update(stableJson(durableState)).digest("hex");

  return {
    fingerprint: `disposition_repair:v1:${digest}`,
    dependencyIssueIds: [...new Set([...blockers.map((row) => row.id), ...children.map((row) => row.id)])],
    hasActiveExecutionPath: activeRuns.length > 0 || queuedWakes.length > 0,
    hasDurableWaitingPath: durablePathReason !== null,
    durablePathReason,
  };
}
