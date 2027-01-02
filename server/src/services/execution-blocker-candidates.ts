import { suppressedRepairDispatchExclusionSql } from "./suppressed-repair-dispatch.js";
import { and, eq, not, or, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { preparedStatements } from "./prepared-statements.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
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
      and ${neverStartedDispatchCancellationPredicate()}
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
          sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
          and(
            sql`${issueRecoveryActions.status} = 'resolved'`,
            sql`${issueRecoveryActions.resolutionNote} = 'new_source_execution_path'`,
          ),
        ),
        sql`${issueRecoveryActions.evidence}->'executionReconciliation'->'workspaceReconstruction' is null`,
      ),
      and(
        sql`${issueRecoveryActions.status} = 'resolved'`,
        sql`${issueRecoveryActions.evidence}->'executionReconciliation'->'workspaceReconstruction'->>'schema' = 'paperclip.workspace-reconstruction.v1'`,
        sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
      ),
    ),
  )!;
}

export function restoreHoldCandidateSql() {
  return or(
    sql`${issueRecoveryActions.cause} in (${restoreHoldCausesSql})`,
    sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' = 'restore_unsafe_archive'`,
    sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${legacyWorkspaceRecoverySchemaSql}`,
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

type VerifyExportMode = "0" | "a" | "s";
type VerifyCandidateShape = `${"1" | "m"}:${"0" | "1"}:${"0" | "1"}:${"0" | "1"}:${VerifyExportMode}:${"0" | "1"}`;

let nextRestorePredicateId = 0;
const verifyCandidateStatementsByPredicate = new WeakMap<
  () => SQL,
  (db: Db, shape: VerifyCandidateShape) => ReturnType<typeof prepareVerifyCandidateStatement>
>();

function prepareVerifyCandidateStatement(
  db: Db,
  shape: VerifyCandidateShape,
  restoreHoldReleasedPredicate: () => SQL,
  predicateId: number,
) {
  const [arity, legacy, nonRestore, shutdown, exportMode, restoreRelease] = shape.split(":") as [
    "1" | "m", "0" | "1", "0" | "1", "0" | "1", VerifyExportMode, "0" | "1",
  ];
  const predicates: (SQL | undefined)[] = [
    eq(issueRecoveryActions.companyId, sql.placeholder("companyId")),
    arity === "1"
      ? eq(issueRecoveryActions.id, sql.placeholder("actionId"))
      : sql`${issueRecoveryActions.id} = any(${sql.placeholder("actionIds")}::uuid[])`,
  ];
  if (legacy === "1") {
    predicates.push(not(conversationRecoveryActionPredicate()!));
  }
  if (nonRestore === "1") {
    predicates.push(
      not(preDispatchExecutionWaitRecoveryActionPredicate()),
      not(neverStartedDispatchCancellationExclusionSql()),
      not(suppressedRepairDispatchExclusionSql()),
    );
  }
  if (shutdown === "1") {
    predicates.push(not(legacyShutdownBeforeDispatchExclusionSql()));
  }
  if (exportMode === "a") {
    predicates.push(unreconciledNativeExportPredicate());
  } else if (exportMode === "s") {
    predicates.push(or(unreconciledNativeExportPredicate(), effectiveReconciliationHoldPredicate()));
  }
  if (restoreRelease === "1") {
    predicates.push(not(restoreHoldReleasedPredicate()));
  }
  const statementSuffix = shape.replaceAll(":", "_");
  return db
    .select({ id: issueRecoveryActions.id })
    .from(issueRecoveryActions)
    .where(and(...predicates))
    .prepare(`exec_blocker_verify_${predicateId}_${statementSuffix}`);
}

function getVerifyCandidateStatements(restoreHoldReleasedPredicate: () => SQL) {
  let statements = verifyCandidateStatementsByPredicate.get(restoreHoldReleasedPredicate);
  if (!statements) {
    const predicateId = ++nextRestorePredicateId;
    statements = preparedStatements((db: Db, shape: VerifyCandidateShape) =>
      prepareVerifyCandidateStatement(db, shape, restoreHoldReleasedPredicate, predicateId),
    );
    verifyCandidateStatementsByPredicate.set(restoreHoldReleasedPredicate, statements);
  }
  return statements;
}

export function verifyCandidateRecoveryActions(
  db: Db,
  companyId: string,
  entries: ReadonlyArray<{ action: CandidateBlockerAction; meta: CandidateActionMeta }>,
  restoreHoldReleasedPredicate: () => SQL,
) {
  if (!entries.length) return Promise.resolve([] as Array<{ id: string }>);
  const arity = entries.length === 1 ? "1" : "m";
  const legacy = entries.some((e) => e.meta.isLegacyReconciliation) ? "1" : "0";
  const nonRestore = entries.some((e) => e.meta.needsLegacyNonRestoreExclusions) ? "1" : "0";
  const shutdown = entries.some((e) => e.meta.needsLegacyShutdownExclusion) ? "1" : "0";
  const anyExport = entries.some((e) => e.meta.isExportCause);
  const exportMode: VerifyExportMode = !anyExport ? "0" : entries.every((e) => e.meta.isExportCause) ? "a" : "s";
  const restoreRelease = entries.some((e) => e.meta.needsRestoreReleaseCheck) ? "1" : "0";
  const shape: VerifyCandidateShape = `${arity}:${legacy}:${nonRestore}:${shutdown}:${exportMode}:${restoreRelease}`;
  const stmt = getVerifyCandidateStatements(restoreHoldReleasedPredicate)(db, shape);
  return arity === "1"
    ? stmt.execute({ companyId, actionId: entries[0]!.action.id })
    : stmt.execute({ companyId, actionIds: entries.map((entry) => entry.action.id) });
}
