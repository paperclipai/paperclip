import { and, eq, isNull, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, toolInvocations, type Db } from "@paperclipai/db";
import { NATIVE_PROVIDER_DURABLE_EVENT_TYPES } from "./native-retired-backup-source.js";

export const NATIVE_PRE_CLAIM_FAILURE_CODE = "native_continuation_requires_reconciliation";

export function nativePreClaimZeroProviderWork() {
  const providerEvents = sql.join([...NATIVE_PROVIDER_DURABLE_EVENT_TYPES].map(value => sql`${value}`), sql`, `);
  return and(
    eq(heartbeatRuns.runtimeMode, "native"),
    eq(nativeRunFinalizations.failureCode, NATIVE_PRE_CLAIM_FAILURE_CODE),
    eq(nativeRunFinalizations.attempt, 0), eq(nativeRunFinalizations.controllerGeneration, 0),
    isNull(nativeRunFinalizations.leaseOwner), isNull(nativeRunFinalizations.leaseExpiresAt),
    isNull(nativeRunFinalizations.assessmentId), isNull(nativeRunFinalizations.decisionId),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId),
    isNull(heartbeatRuns.processStartedAt), isNull(heartbeatRuns.sessionIdAfter),
    eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId),
    sql`not exists (select 1 from ${heartbeatRunEvents} event where event.company_id = ${heartbeatRuns.companyId}
      and event.run_id = ${heartbeatRuns.id} and (event.source_event_id is not null
        or event.event_type in (${providerEvents}) or event.event_type ~ '^(turn|item|tool|semantic_tool|run[.]result)[.]'))`,
    sql`not exists (select 1 from ${toolInvocations} invocation where invocation.company_id = ${heartbeatRuns.companyId}
      and invocation.run_id = ${heartbeatRuns.id})`,
  );
}

export async function nativePreClaimFailureCanRelease(
  db: Db | Parameters<Parameters<Db["transaction"]>[0]>[0],
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "runtimeMode" | "status" | "errorCode" | "nativeIssueId">,
  issueId: string,
): Promise<boolean> {
  if (run.runtimeMode !== "native" || run.status !== "failed"
    || run.errorCode !== NATIVE_PRE_CLAIM_FAILURE_CODE || run.nativeIssueId !== issueId) return false;
  const [evidence] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .innerJoin(nativeRunFinalizations, and(eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
      eq(nativeRunFinalizations.runId, heartbeatRuns.id)))
    .where(and(
      eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
      eq(heartbeatRuns.status, "failed"), eq(heartbeatRuns.errorCode, NATIVE_PRE_CLAIM_FAILURE_CODE),
      eq(heartbeatRuns.nativeIssueId, issueId), nativePreClaimZeroProviderWork(),
      isNull(heartbeatRuns.startedAt), isNull(nativeRunFinalizations.resultId),
      eq(nativeRunFinalizations.phase, "terminal_failure"),
      sql`${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb`,
      sql`not exists (select 1 from ${environmentLeases} lease where lease.company_id = ${heartbeatRuns.companyId}
        and lease.heartbeat_run_id = ${heartbeatRuns.id} and lease.released_at is null)`,
    )).limit(1);
  return Boolean(evidence);
}
