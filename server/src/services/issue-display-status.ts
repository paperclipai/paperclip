import { sql, type SQL } from "drizzle-orm";
import { issues, issueThreadInteractions } from "@paperclipai/db";
import { EXECUTION_RECONCILIATION_CAUSES, PROVIDER_QUOTA_MONITOR_SERVICE_NAME, type IssueDisplayStatus } from "@paperclipai/shared";
import { activeIssueInteractionCondition } from "./issue-question-context.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

const DISPLAYED_NO_REPLAY_HOLD_CAUSES = EXECUTION_RECONCILIATION_CAUSES
  .filter(cause => cause !== "legacy_execution_requires_reconciliation");

function replayHoldFilterSql(alias: string): SQL {
  const ref = sql.raw(alias);
  return sql`${ref}.cause IN (${sql.join(DISPLAYED_NO_REPLAY_HOLD_CAUSES.map(cause => sql`${cause}`), sql`, `)})
    AND ${ref}.evidence->'automaticRecovery'->>'replay' = 'blocked'
    AND ${ref}.evidence->'workspaceRestoreRecovery'->>'schema' IS DISTINCT FROM ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`;
}

function buildIssueDisplayStatusCase(signals: {
  hasActiveRun: SQL;
  hasActiveRecovery: SQL;
  hasReplayHold: SQL;
  hasPendingInteraction: SQL;
}): SQL<IssueDisplayStatus> {
  return sql<IssueDisplayStatus>`CASE
    WHEN ${issues.status} <> 'in_progress'
      OR ${issues.assigneeAgentId} IS NULL OR ${issues.assigneeUserId} IS NOT NULL
      THEN ${issues.status}
    WHEN ${signals.hasActiveRun} THEN 'in_progress'
    WHEN ${signals.hasActiveRecovery} THEN 'blocked'
    WHEN ${issues.conversationAgentId} IS NULL AND ${signals.hasReplayHold} THEN 'blocked'
    WHEN (${issues.executionState}->>'status' = 'pending'
      AND ${issues.executionState}->>'currentParticipant' IS NOT NULL)
      OR ${signals.hasPendingInteraction} THEN 'in_review'
    WHEN ${issues.monitorNextCheckAt} IS NOT NULL
      AND ${issues.executionRunId} IS NULL AND ${issues.checkoutRunId} IS NULL
      AND COALESCE(${issues.executionState}#>>'{monitor,status}', 'scheduled') = 'scheduled'
      AND ${issues.executionPolicy}->'monitor' IS NOT NULL
      AND COALESCE(${issues.executionPolicy}#>>'{monitor,serviceName}', '') <> ${PROVIDER_QUOTA_MONITOR_SERVICE_NAME}
      THEN 'monitoring'
    ELSE 'todo' END`;
}

/** Read-only projection shared by task reads, search, filters and counts.
 * Lifecycle status and locks remain admission/recovery inputs. Neither alone
 * proves that an agent still has active execution.
 */
export function issueDisplayStatusSql(): SQL<IssueDisplayStatus> {
  // Drizzle removes column qualifiers in a single-table SELECT. Keep these
  // outer references explicitly qualified so correlated reads cannot bind to
  // the run/recovery table's own id or company_id instead.
  const issueId = sql`"issues"."id"`;
  const companyId = sql`"issues"."company_id"`;
  return buildIssueDisplayStatusCase({
    hasActiveRun: sql`EXISTS (
      SELECT 1 FROM heartbeat_runs display_run
      WHERE display_run.company_id = ${companyId}
        AND display_run.issue_id = ${issueId}
        AND display_run.status IN ('queued', 'running')
    )`,
    hasActiveRecovery: sql`EXISTS (
      SELECT 1 FROM issue_recovery_actions display_recovery
      WHERE display_recovery.company_id = ${companyId}
        AND display_recovery.source_issue_id = ${issueId}
        AND display_recovery.status IN ('active', 'escalated')
    )`,
    hasReplayHold: sql`EXISTS (
      SELECT 1 FROM issue_recovery_actions display_hold
      WHERE display_hold.company_id = ${companyId}
        AND display_hold.source_issue_id = ${issueId}
        AND ${replayHoldFilterSql("display_hold")}
    )`,
    hasPendingInteraction: sql`EXISTS (
      SELECT 1 FROM ${issueThreadInteractions}
      WHERE ${issueThreadInteractions.companyId} = ${companyId}
        AND ${issueThreadInteractions.issueId} = ${issueId}
        AND ${issueThreadInteractions.status} = 'pending'
        AND ${activeIssueInteractionCondition()}
    )`,
  });
}

/**
 * Candidate-scoped `DISTINCT issue_id` CTEs backing set-based `display_status`
 * derivation for `taskSearchCtes(..., { includeDisplayStatus: true })`.
 *
 * Restricting signal lookups to `display_status_candidates` (the matched
 * `in_progress`, agent-assigned rows) avoids scanning unrelated company history
 * on selective searches while eliminating per-row correlated `EXISTS` SubPlans
 * on broad searches, sharing the exact `buildIssueDisplayStatusCase()` rules.
 */
export function issueDisplayStatusResolutionCtes(companyId: string): SQL {
  const displayStatusCase = buildIssueDisplayStatusCase({
    hasActiveRun: sql`dar.issue_id IS NOT NULL`,
    hasActiveRecovery: sql`COALESCE(drec.has_active_recovery, false)`,
    hasReplayHold: sql`COALESCE(drec.has_replay_hold, false)`,
    hasPendingInteraction: sql`dpi.issue_id IS NOT NULL`,
  });
  return sql`
    display_status_candidates AS MATERIALIZED (
      SELECT mb.id
      FROM matched_base mb
      WHERE mb.status = 'in_progress'
        AND mb.assignee_agent_id IS NOT NULL
        AND mb.assignee_user_id IS NULL
    ),
    display_active_runs AS MATERIALIZED (
      SELECT DISTINCT display_run.issue_id
      FROM display_status_candidates dsc
      JOIN heartbeat_runs display_run
        ON display_run.company_id = ${companyId}
        AND display_run.issue_id = dsc.id
        AND display_run.status IN ('queued', 'running')
    ),
    display_recovery_signals AS MATERIALIZED (
      SELECT
        display_recovery.source_issue_id AS issue_id,
        bool_or(display_recovery.status IN ('active', 'escalated')) AS has_active_recovery,
        bool_or(${replayHoldFilterSql("display_recovery")}) AS has_replay_hold
      FROM display_status_candidates dsc
      LEFT JOIN display_active_runs dar ON dar.issue_id = dsc.id
      JOIN issue_recovery_actions display_recovery
        ON display_recovery.company_id = ${companyId}
        AND display_recovery.source_issue_id = dsc.id
        AND (
          display_recovery.status IN ('active', 'escalated')
          OR (${replayHoldFilterSql("display_recovery")})
        )
      WHERE dar.issue_id IS NULL
      GROUP BY display_recovery.source_issue_id
    ),
    display_pending_interactions AS MATERIALIZED (
      SELECT DISTINCT ${issueThreadInteractions.issueId} AS issue_id
      FROM display_status_candidates dsc
      LEFT JOIN display_active_runs dar ON dar.issue_id = dsc.id
      LEFT JOIN display_recovery_signals drec ON drec.issue_id = dsc.id
      JOIN ${issueThreadInteractions}
        ON ${issueThreadInteractions.companyId} = ${companyId}
        AND ${issueThreadInteractions.issueId} = dsc.id
        AND ${issueThreadInteractions.status} = 'pending'
        AND ${activeIssueInteractionCondition()}
      WHERE dar.issue_id IS NULL
        AND NOT COALESCE(drec.has_active_recovery, false)
    ),
    display_status_resolved AS MATERIALIZED (
      SELECT
        ${issues.id} AS id,
        (${displayStatusCase}) AS display_status
      FROM display_status_candidates dsc
      JOIN ${issues}
        ON ${issues.id} = dsc.id
        AND ${issues.companyId} = ${companyId}
      LEFT JOIN display_active_runs dar ON dar.issue_id = ${issues.id}
      LEFT JOIN display_recovery_signals drec ON drec.issue_id = ${issues.id}
      LEFT JOIN display_pending_interactions dpi ON dpi.issue_id = ${issues.id}
    ),
    matched AS MATERIALIZED (
      SELECT mb.*, COALESCE(dsr.display_status, mb.status) AS display_status
      FROM matched_base mb
      LEFT JOIN display_status_resolved dsr ON dsr.id = mb.id
    )
  `;
}
