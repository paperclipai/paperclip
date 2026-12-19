import { and, eq, inArray, not, or, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { queuedReassignmentHoldPredicate } from "./pre-dispatch-execution-evidence.js";
import { neverStartedDispatchCancellationPredicate } from "./pre-dispatch-review-wait.js";
import { preDispatchExecutionWaitRecoveryActionPredicate } from "./pre-dispatch-execution-wait.js";
import { effectiveReconciliationHoldPredicate } from "./pre-dispatch-execution-evidence.js";
import { legacyShutdownBeforeDispatchCondition } from "./legacy-shutdown-before-dispatch.js";
import { conversationRecoveryActionPredicate } from "./conversation-continuation.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";
import { NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES, unreconciledNativeExportPredicate } from "./native-runtime/native-workspace-reconstruction.js";

const restoreHoldCausesSql = sql.join(
  NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES.map((cause) => sql.raw(`'${cause.replaceAll("'", "''")}'`)),
  sql`, `,
);
const legacyWorkspaceRecoverySchemaSql = sql.raw(`'${LEGACY_WORKSPACE_RECOVERY_SCHEMA.replaceAll("'", "''")}'`);
const NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSE_SET: ReadonlySet<string> = new Set(NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSES);

export type CandidateBlockerAction = typeof issueRecoveryActions.$inferSelect;

export type CandidateActionMeta = {
  isExportCause: boolean;
  isLegacyReconciliation: boolean;
  isRestoreHold: boolean;
  needsRestoreReleaseCheck: boolean;
  needsLegacyNonRestoreExclusions: boolean;
  needsLegacyShutdownExclusion: boolean;
  needsSqlVerification: boolean;
};

export function legacyShutdownBeforeDispatchExclusionSql() {
  return sql`(${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation' and exists (
    select 1 from ${heartbeatRuns}
    where ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
      and ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
      and ${issueRecoveryActions.sourceIssueId} = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
      and ${legacyShutdownBeforeDispatchCondition()}
      and coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
      and ${issueRecoveryActions.evidence}->'workspaceRestoreRecovery' is null
  ))`;
}

export function neverStartedDispatchCancellationExclusionSql() {
  return sql`(${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation' and exists (
    select 1 from ${heartbeatRuns}
    where ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
      and ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
      and ${issueRecoveryActions.sourceIssueId} = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
      and (${heartbeatRuns.issueId} is null or ${heartbeatRuns.issueId} = ${issueRecoveryActions.sourceIssueId})
      and (${neverStartedDispatchCancellationPredicate()} or ${queuedReassignmentHoldPredicate()})
      and ${heartbeatRuns.errorCode} <> 'issue_continuation_waiting_on_review'
      and coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
      and coalesce(${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema', '') <> ${legacyWorkspaceRecoverySchemaSql}
  ))`;
}

export function unreconciledNativeExportRowCandidateSql() {
  return and(
    sql`${issueRecoveryActions.cause} in (${restoreHoldCausesSql})`,
    or(
      and(
        or(
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
          and(eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.resolutionNote, "new_source_execution_path")),
        ),
        sql`${issueRecoveryActions.evidence}->'executionReconciliation'->'workspaceReconstruction' is null`,
      ),
      and(
        eq(issueRecoveryActions.status, "resolved"),
        sql`${issueRecoveryActions.evidence}->'executionReconciliation'->'workspaceReconstruction'->>'schema' = 'paperclip.workspace-reconstruction.v1'`,
        sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
      ),
    ),
  )!;
}

export function executionBlockerRowCandidateSql() {
  return or(unreconciledNativeExportRowCandidateSql(), effectiveReconciliationHoldPredicate())!;
}

export function isOwnNativeResume(action: CandidateBlockerAction, resumingNativeRunId: string | null | undefined): boolean {
  if (!resumingNativeRunId) return false;
  return (
    action.status === "active" &&
    action.wakePolicy?.kind === "resume_native_run" &&
    action.wakePolicy?.runId === resumingNativeRunId &&
    action.evidence.runId === resumingNativeRunId
  );
}

export function classifyCandidateAction(action: CandidateBlockerAction): CandidateActionMeta {
  const isExportCause = NATIVE_WORKSPACE_EXPORT_RECOVERY_CAUSE_SET.has(action.cause);
  const isLegacyReconciliation = action.cause === "legacy_execution_requires_reconciliation";
  const hasUnsafeArchive = action.evidence.workspaceRestoreFailure === "restore_unsafe_archive";
  const workspaceRestoreRecovery = action.evidence.workspaceRestoreRecovery as { schema?: unknown } | null | undefined;
  const hasLegacyRestoreSchema = workspaceRestoreRecovery?.schema === LEGACY_WORKSPACE_RECOVERY_SCHEMA;
  const needsRestoreReleaseCheck = hasLegacyRestoreSchema && !hasUnsafeArchive;
  const needsLegacyNonRestoreExclusions = isLegacyReconciliation && !hasUnsafeArchive && !hasLegacyRestoreSchema;
  const needsLegacyShutdownExclusion = isLegacyReconciliation && !hasUnsafeArchive && workspaceRestoreRecovery == null;
  return {
    isExportCause,
    isLegacyReconciliation,
    isRestoreHold: isExportCause || hasUnsafeArchive || hasLegacyRestoreSchema,
    needsRestoreReleaseCheck,
    needsLegacyNonRestoreExclusions,
    needsLegacyShutdownExclusion,
    needsSqlVerification: isExportCause || isLegacyReconciliation || needsRestoreReleaseCheck,
  };
}

export function verifyCandidateRecoveryActions(
  db: Db,
  companyId: string,
  entries: ReadonlyArray<{ action: CandidateBlockerAction; meta: CandidateActionMeta }>,
  restoreHoldReleasedPredicate: () => SQL,
) {
  if (!entries.length) return Promise.resolve([] as Array<{ id: string }>);
  const predicates: (SQL | undefined)[] = [
    eq(issueRecoveryActions.companyId, companyId),
    entries.length === 1
      ? eq(issueRecoveryActions.id, entries[0]!.action.id)
      : inArray(issueRecoveryActions.id, entries.map((entry) => entry.action.id)),
  ];
  if (entries.some((e) => e.meta.isLegacyReconciliation)) {
    predicates.push(not(conversationRecoveryActionPredicate()!));
  }
  if (entries.some((e) => e.meta.needsLegacyNonRestoreExclusions)) {
    predicates.push(
      not(preDispatchExecutionWaitRecoveryActionPredicate()),
      not(neverStartedDispatchCancellationExclusionSql()),
    );
  }
  if (entries.some((e) => e.meta.needsLegacyShutdownExclusion)) {
    predicates.push(not(legacyShutdownBeforeDispatchExclusionSql()));
  }
  const anyExport = entries.some((e) => e.meta.isExportCause);
  const allExport = entries.every((e) => e.meta.isExportCause);
  if (anyExport) {
    predicates.push(allExport
      ? unreconciledNativeExportPredicate()
      : or(unreconciledNativeExportPredicate(), effectiveReconciliationHoldPredicate()));
  }
  if (entries.some((e) => e.meta.needsRestoreReleaseCheck)) {
    predicates.push(not(restoreHoldReleasedPredicate()));
  }
  return db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(...predicates));
}
