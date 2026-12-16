import { notifyIssueAttentionRetentionWork } from "../retention-work-notifications.js";
import { notifyScheduledRetryDispatch } from "../run-dispatch-notifications.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agentWakeupRequests, environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { accountingForScheduledRetry, executionRetryAttemptCount } from "../execution-recovery-attempt.js";
import { NATIVE_PROVIDER_CAPACITY_MAX_RETRIES, NATIVE_PROVIDER_OVERLOADED_CODE, NATIVE_PROVIDER_OVERLOADED_MESSAGE } from "./native-provider-failure.js";
import { NATIVE_TOOL_RECEIPT_LIMIT_CODE, NATIVE_TOOL_RECEIPT_LIMIT_CONTINUATION_DELAY_MS, NATIVE_TOOL_RECEIPT_LIMIT_HINT,
  NATIVE_TOOL_RECEIPT_LIMIT_MAX_CONTINUATIONS, NATIVE_TOOL_RECEIPT_LIMIT_MESSAGE, nativeRunHasStopRequest } from "./native-tool-receipt-limit.js";
import { NATIVE_ENVIRONMENT_BLOCKER_CODE, NATIVE_ENVIRONMENT_BLOCKER_HINT, NATIVE_ENVIRONMENT_BLOCKER_MAX_RETRIES, NATIVE_ENVIRONMENT_BLOCKER_MESSAGE,
  NATIVE_ENVIRONMENT_BLOCKER_RETRY_DELAY_MS } from "./native-environment-blocker.js";
import { NATIVE_AGENT_BLOCKER_CONTINUATION_CODE, NATIVE_AGENT_BLOCKER_CONTINUATION_DELAY_MS, NATIVE_AGENT_BLOCKER_HINT,
  NATIVE_AGENT_BLOCKER_MAX_CONTINUATIONS, NATIVE_AGENT_BLOCKER_MESSAGE } from "./native-agent-blocker.js";
import { NativeStatusRaceError } from "./status-decision-committer.js";
import { freshSessionRetryContext } from "./fresh-session-retry-context.js";
import { NATIVE_RESUME_REFUSAL_REASONS, NATIVE_RESUME_REFUSED_CONTINUATION_CODE, NATIVE_RESUME_REFUSED_CONTINUATION_DELAY_MS,
  NATIVE_RESUME_REFUSED_MAX_CONTINUATIONS, type NativeResumeRefusalReason, nativeResumeRefusedHint, nativeResumeRefusedMessage,
} from "./native-resume-refused-continuation.js";

type NativeRetryTarget = {
  tx: Db;
  companyId: string;
  issueId: string;
  runId: string;
  agentId: string;
};

type NativeRetryLane = {
  reason: string;
  maxRetries: number;
  delayMs: (attempt: number) => number;
  message: string;
  idempotencyPrefix: string;
  exhaustedError: string;
  context?: (run: typeof heartbeatRuns.$inferSelect) => Record<string, unknown>;
  refuseStopped?: boolean;
};

/** Called under the finalizer's issue/coordinator locks, in the status-effect transaction. */
export async function materializeNativeProviderCapacityRetry(input: NativeRetryTarget) {
  return materializeNativeFreshSessionRetry(input, {
    reason: NATIVE_PROVIDER_OVERLOADED_CODE,
    maxRetries: NATIVE_PROVIDER_CAPACITY_MAX_RETRIES,
    delayMs: attempt => 60_000 * 2 ** (attempt - 1),
    message: NATIVE_PROVIDER_OVERLOADED_MESSAGE,
    idempotencyPrefix: "native-capacity",
    exhaustedError: "native_capacity_retry_exhausted",
    refuseStopped: true,
  });
}

export async function materializeNativeToolReceiptLimitContinuation(input: NativeRetryTarget) {
  return materializeNativeFreshSessionRetry(input, {
    reason: NATIVE_TOOL_RECEIPT_LIMIT_CODE,
    maxRetries: NATIVE_TOOL_RECEIPT_LIMIT_MAX_CONTINUATIONS,
    delayMs: () => NATIVE_TOOL_RECEIPT_LIMIT_CONTINUATION_DELAY_MS,
    message: NATIVE_TOOL_RECEIPT_LIMIT_MESSAGE,
    idempotencyPrefix: "native-tool-receipt-limit",
    exhaustedError: "native_tool_receipt_limit_continuation_exhausted",
    refuseStopped: true,
    context: run => ({
      livenessContinuationSourceRunId: run.id,
      livenessContinuationReason: NATIVE_TOOL_RECEIPT_LIMIT_CODE,
      livenessContinuationInstruction: NATIVE_TOOL_RECEIPT_LIMIT_HINT,
    }),
  });
}

export async function materializeNativeEnvironmentBlockerRetry(input: NativeRetryTarget) {
  return materializeNativeFreshSessionRetry(input, {
    reason: NATIVE_ENVIRONMENT_BLOCKER_CODE,
    maxRetries: NATIVE_ENVIRONMENT_BLOCKER_MAX_RETRIES,
    delayMs: attempt => NATIVE_ENVIRONMENT_BLOCKER_RETRY_DELAY_MS * 2 ** (attempt - 1),
    message: NATIVE_ENVIRONMENT_BLOCKER_MESSAGE,
    idempotencyPrefix: "native-environment-blocker",
    exhaustedError: "native_environment_blocker_retry_exhausted",
    refuseStopped: true,
    context: run => ({
      livenessContinuationSourceRunId: run.id,
      livenessContinuationReason: NATIVE_ENVIRONMENT_BLOCKER_CODE,
      livenessContinuationInstruction: NATIVE_ENVIRONMENT_BLOCKER_HINT,
    }),
  });
}

export async function materializeNativeAgentBlockerContinuation(input: NativeRetryTarget) {
  return materializeNativeFreshSessionRetry(input, {
    reason: NATIVE_AGENT_BLOCKER_CONTINUATION_CODE,
    maxRetries: NATIVE_AGENT_BLOCKER_MAX_CONTINUATIONS,
    delayMs: () => NATIVE_AGENT_BLOCKER_CONTINUATION_DELAY_MS,
    message: NATIVE_AGENT_BLOCKER_MESSAGE,
    idempotencyPrefix: "native-agent-blocker",
    exhaustedError: "native_agent_blocker_continuation_exhausted",
    refuseStopped: true,
    context: run => ({
      livenessContinuationSourceRunId: run.id,
      livenessContinuationReason: NATIVE_AGENT_BLOCKER_CONTINUATION_CODE,
      livenessContinuationInstruction: NATIVE_AGENT_BLOCKER_HINT,
    }),
  });
}

export async function materializeNativeResumeRefusedContinuation(input: NativeRetryTarget, providerRefusal?: "session_state_incompatible")
  : Promise<{ retryId: string; reason: NativeResumeRefusalReason } | null> {
  const [run] = await input.tx.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId),
    eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.nativeIssueId, input.issueId),
  )).for("update");
  if (!run || run.runtimeMode !== "native" || nativeRunHasStopRequest(run.resultJson)
    || executionRetryAttemptCount(run, NATIVE_RESUME_REFUSED_CONTINUATION_CODE) >= NATIVE_RESUME_REFUSED_MAX_CONTINUATIONS) return null;
  const reason = providerRefusal ?? await readLeaseResumeRefusal(input);
  if (!reason) return null;
  const retryId = await materializeNativeFreshSessionRetry(input, {
    reason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE,
    maxRetries: NATIVE_RESUME_REFUSED_MAX_CONTINUATIONS,
    delayMs: () => NATIVE_RESUME_REFUSED_CONTINUATION_DELAY_MS,
    message: nativeResumeRefusedMessage(reason),
    idempotencyPrefix: "native-resume-refused",
    exhaustedError: "native_resume_refused_continuation_exhausted",
    refuseStopped: true,
    context: source => ({
      livenessContinuationSourceRunId: source.id,
      livenessContinuationReason: NATIVE_RESUME_REFUSED_CONTINUATION_CODE,
      livenessContinuationInstruction: nativeResumeRefusedHint(reason),
    }),
  });
  return { retryId, reason };
}

async function readLeaseResumeRefusal(input: NativeRetryTarget) {
  const refusalReason = sql<string>`${environmentLeases.metadata}#>>'{runnerTaskAdmissionRejection,reason}'`;
  const [refusedResume] = await input.tx.select({ reason: refusalReason }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.runId),
    inArray(refusalReason, [...NATIVE_RESUME_REFUSAL_REASONS]),
    sql`coalesce(${environmentLeases.metadata}#>>'{runnerTaskAdmissionRejection,resumeFrom}', ${environmentLeases.metadata}->>'runnerTaskResumeFrom', '') <> ''`,
  )).limit(1);
  return refusedResume?.reason as NativeResumeRefusalReason | undefined;
}

async function materializeNativeFreshSessionRetry(input: NativeRetryTarget, lane: NativeRetryLane) {
  const [run] = await input.tx.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId),
    eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.nativeIssueId, input.issueId),
  )).for("update");
  if (!run || run.runtimeMode !== "native") throw new Error("native_capacity_retry_run_binding_mismatch");
  if (lane.refuseStopped && nativeRunHasStopRequest(run.resultJson)) throw new NativeStatusRaceError();
  // Share the predecessor claim with every other failure-retry lane.
  const [existing] = await input.tx.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.retryOfRunId, run.id),
  )).limit(1);
  if (existing) return existing.id;
  const attempt = executionRetryAttemptCount(run, lane.reason) + 1;
  if (attempt > lane.maxRetries) throw new Error(lane.exhaustedError);
  const now = new Date();
  const dueAt = new Date(now.getTime() + lane.delayMs(attempt));
  const retryId = randomUUID();
  const contextSnapshot = {
    ...freshSessionRetryContext(run.contextSnapshot),
    issueId: input.issueId,
    taskId: input.issueId,
    forceFreshSession: true,
    retryOfRunId: run.id,
    retryReason: lane.reason,
    wakeReason: lane.reason,
    scheduledRetryAttempt: attempt,
    scheduledRetryAt: dueAt.toISOString(),
    executionRetryAccounting: accountingForScheduledRetry(run, lane.reason, attempt),
    ...lane.context?.(run),
  };
  await notifyIssueAttentionRetentionWork(input.tx, { companyId: input.companyId, issueId: input.issueId, runId: run.id });
  await notifyScheduledRetryDispatch(input.tx, { companyId: run.companyId, runId: run.id });
  const [wake] = await input.tx.insert(agentWakeupRequests).values({
    companyId: run.companyId, agentId: run.agentId, source: "automation", triggerDetail: "system",
    reason: lane.reason, status: "queued", runId: retryId,
    idempotencyKey: `${lane.idempotencyPrefix}:${run.companyId}:${run.id}`,
    requestedByActorType: "system", requestedByActorId: "native_finalizer",
    payload: contextSnapshot,
  }).returning({ id: agentWakeupRequests.id });
  await input.tx.insert(heartbeatRuns).values({
    id: retryId, companyId: run.companyId, agentId: run.agentId,
    invocationSource: "automation", triggerDetail: "system", status: "scheduled_retry",
    responsibleUserId: run.responsibleUserId, wakeupRequestId: wake.id,
    retryOfRunId: run.id, scheduledRetryReason: lane.reason,
    scheduledRetryAttempt: attempt, scheduledRetryAt: dueAt,
    error: lane.message, errorCode: lane.reason,
    contextSnapshot,
  });
  return retryId;
}
