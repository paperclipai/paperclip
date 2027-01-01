import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { grokBotRoutines as routine, heartbeatRuns as run, workspaceRestoreFailureCodesSql } from "@paperclipai/db";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../workspace-restore-recovery-state.js";

const descriptor = sql`${run.resultJson}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`;

export function grokWorkspaceInspectionSource() {
  return and(eq(run.driverKind, "grok_bot_mcp"), isNotNull(run.finishedAt),
    inArray(run.status, ["cancelled", "failed", "timed_out", "interrupted"]), descriptor,
    eq(run.runtimeMode, "native"),
    sql`${run.runnerProfileJson}->'nativeExecutionInput' @> jsonb_build_object(
      'schema', 'paperclip.native-execution-input.v6', 'provider', jsonb_build_object('kind', 'grok_bot'),
      'workspace', jsonb_build_object('access', 'none', 'cwd', null),
      'binding', jsonb_build_object('runId', ${run.id}, 'companyId', ${run.companyId},
        'agentId', ${run.agentId}, 'issueId', coalesce(${run.nativeIssueId}, ${run.issueId})))`,
    sql`${run.resultJson}->>'workspaceRestoreFailure' IN (${workspaceRestoreFailureCodesSql})`);
}

export function grokWorkspaceRecoveryPending() {
  return or(grokWorkspaceInspectionSource(), and(
    eq(run.driverKind, "grok_bot_mcp"), descriptor,
    inArray(run.status, ["failed", "interrupted", "timed_out", "cancelled", "succeeded"]),
    sql`NOT (coalesce(${run.resultJson}, '{}'::jsonb) ? 'systemRecoveryAdoption')`,
  ));
}

export function verifiedIdleGrokRoutine() {
  return and(
    sql`EXISTS (SELECT 1 FROM company_secrets s JOIN company_secret_versions v ON v.secret_id = s.id
      WHERE s.id = ${routine.secretId} AND s.company_id = ${routine.companyId} AND s.deleted_at IS NULL AND s.status = 'active'
        AND s.provider = 'local_encrypted' AND s.latest_version = ${routine.secretVersion}
        AND v.version = ${routine.secretVersion} AND v.status = 'current' AND v.revoked_at IS NULL)`,
    sql`EXISTS (SELECT 1 FROM grok_bot_dispatches d
      WHERE d.binding_id = ${routine.bindingId} AND d.binding_generation = ${routine.bindingGeneration}
        AND d.routine_id = ${routine.id} AND d.routine_revision = ${routine.revision} AND d.kind = 'verify'
        AND d.status = 'acknowledged' AND d.acknowledged_at <= ${routine.verifiedAt})`,
    sql`NOT EXISTS (SELECT 1 FROM ${run} WHERE ${run.companyId} = ${routine.companyId}
      AND ${run.agentId} = ${routine.agentId} AND ${grokWorkspaceRecoveryPending()})`,
  );
}
