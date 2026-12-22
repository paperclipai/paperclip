import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, environmentLeases, type Db } from "@paperclipai/db";
import { parseNativeExecutionInput } from "../vendor/paperclip-runner/index.js";
import { noRetainedExecutionPredicate } from "./pre-dispatch-execution-evidence.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function skillRunDirectlyActiveConditionSql(alias: string) {
  const col = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(${col("status")} not in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
    or ${col("finished_at")} is null
    or ${col("controller_lease_expires_at")} > now())`;
}

export function unsettledFinalizationConditionSql(alias: string) {
  const col = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(${col("phase")} <> 'committed' or ${col("lease_owner")} is not null or ${col("recovery_state")} is not null)`;
}

export function unsettledEnvironmentLeaseConditionSql(alias: string) {
  const col = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(${col("status")} = 'pending_cleanup' or ${col("cleanup_status")} = 'failed'
    or ${col("metadata")} ? 'nativeWorkspaceExportResume'
    or (${col("released_at")} is null and not coalesce(${col("status")} = 'retained'
      and ${col("lease_policy")} = 'reuse_by_environment' and ${col("cleanup_status")} = 'success', false)))`;
}

export function skillRunNeedsFilesSql(options: { releaseBlockedFailures?: boolean } = {}) {
  const unstartedAdmission = and(
    inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]), noRetainedExecutionPredicate(),
    isNull(heartbeatRuns.finishedAt), isNull(heartbeatRuns.runnerInstanceId),
    isNull(heartbeatRuns.nativePhase), isNull(heartbeatRuns.nativePhaseUpdatedAt),
    sql`not (coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) ?| array['skillVersions', 'skillSelectionSnapshot'])`,
  );
  // For version pins, a blocked terminal failure is a recorded dead end: Retry
  // and fresh continuation start new runs that select skills again. Only a
  // same-run resume, a scheduled attempt, or a lease holder reads its pins again.
  // Runtime asset preservation keeps its broader retention.
  const blockedFailureSettled = options.releaseBlockedFailures ? sql`and not (f.phase = 'terminal_failure'
          and f.recovery_state is not distinct from 'blocked' and f.lease_owner is null and f.next_attempt_at is null
          and not exists (select 1 from ${issueRecoveryActions} a
            where a.company_id = f.company_id and a.source_issue_id = f.issue_id and a.status in ('active', 'escalated')
            and a.wake_policy->>'kind' = 'resume_native_run' and a.wake_policy->>'runId' = f.run_id::text))` : sql``;
  return sql`not (${unstartedAdmission}) and (
      ${heartbeatRuns.status} not in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
      or ${heartbeatRuns.finishedAt} is null
      or ${heartbeatRuns.controllerLeaseExpiresAt} > now()
      or exists (select 1 from ${nativeRunFinalizations} f
        where f.company_id = ${heartbeatRuns.companyId} and f.run_id = ${heartbeatRuns.id}
        and ${unsettledFinalizationConditionSql("f")}
        ${blockedFailureSettled})
      or exists (select 1 from ${environmentLeases} l
        where l.company_id = ${heartbeatRuns.companyId} and l.heartbeat_run_id = ${heartbeatRuns.id}
        and ${unsettledEnvironmentLeaseConditionSql("l")})
    )`;
}

// A terminal run can still own provider execution or recovery. Only fully settled
// runs release their pins. A null result means the selection could not be proven.
export async function protectedVersions(db: Db, companyId: string, targetSkill?: { createdAt: Date }): Promise<Set<string> | null> {
  const rows = await db.select({
    id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, nativeIssueId: heartbeatRuns.nativeIssueId,
    status: heartbeatRuns.status, finishedAt: heartbeatRuns.finishedAt,
    pins: sql<unknown>`${heartbeatRuns.contextSnapshot}->'skillVersions'`,
    // Avoid loading large execution inputs for runs with the modern pin map.
    legacyInput: sql<unknown>`case when ${heartbeatRuns.runtimeMode} = 'native'
      and not coalesce(${heartbeatRuns.contextSnapshot} ? 'skillVersions', false)
      then ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput' end`,
  })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), skillRunNeedsFilesSql({ releaseBlockedFailures: true })));
  const versions = new Set<string>();
  for (const { pins, legacyInput, id, agentId, nativeIssueId, status, finishedAt } of rows) {
    if (legacyInput != null) {
      // Older native runs captured the complete selection in their immutable
      // execution input before contextSnapshot.skillVersions was introduced.
      // Use the recovery parser (including digest validation) and the exact run
      // binding. Never repair a malformed modern pin map with a different source.
      try {
        const input = parseNativeExecutionInput(legacyInput);
        if (!("runtimeContext" in input) || input.binding.companyId !== companyId
          || input.binding.runId !== id || input.binding.agentId !== agentId
          || input.binding.issueId !== nativeIssueId) return null;
        for (const skill of input.runtimeContext.skills) {
          if (skill.versionId === null) {
            if (targetSkill && finishedAt && targetSkill.createdAt > finishedAt
              && ["succeeded", "failed", "timed_out", "cancelled", "interrupted"].includes(status)) continue;
            return null;
          }
          if (!uuid.test(skill.versionId)) return null;
          versions.add(skill.versionId);
        }
        continue;
      } catch { return null; }
    }
    // Legacy/incomplete preparation is not proof that no skill is in use.
    if (!pins || typeof pins !== "object" || Array.isArray(pins)) return null;
    for (const version of Object.values(pins)) {
      if (typeof version !== "string" || !uuid.test(version)) return null;
      versions.add(version);
    }
  }
  return versions;
}
