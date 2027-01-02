import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import {
  isNonRetryablePluginTaskError,
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
  readPluginTaskError,
  type PluginTaskOperationErrorMetadata,
} from "../plugin-task-error.js";

export const PLUGIN_RPC_RECOVERY_BACKOFF_BASE_MS = 60_000;
export const PLUGIN_RPC_RECOVERY_BACKOFF_MAX_MS = 15 * 60_000;
export const PLUGIN_RPC_RECOVERY_MAX_ATTEMPTS = 5;

export type PluginRpcRecoveryDecision =
  | { kind: "allow" }
  | { kind: "backoff"; retryAt: Date; consecutiveFailures: number; delayMs: number }
  | {
      kind: "stop";
      reason: "non_retryable_plugin_rpc" | "plugin_rpc_retry_exhausted";
      consecutiveFailures: number;
      maxAttempts: number;
      pluginTaskError: PluginTaskOperationErrorMetadata | null;
    };

function readRunPluginTaskError(run: {
  resultJson?: Record<string, unknown> | null;
}): PluginTaskOperationErrorMetadata | null {
  return readPluginTaskError({ pluginTaskError: run.resultJson?.pluginTaskError });
}

function isPluginRpcFailedRun(run: {
  status: string;
  errorCode: string | null;
  resultJson?: Record<string, unknown> | null;
}): boolean {
  if (!["failed", "timed_out", "interrupted"].includes(run.status)) return false;
  return (
    Boolean(readRunPluginTaskError(run)) ||
    run.errorCode === PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE ||
    run.errorCode === PLUGIN_TASK_OPERATION_FAILED_CODE
  );
}

function isExplicitUserRetryRun(contextSnapshot: Record<string, unknown> | null | undefined): boolean {
  if (!contextSnapshot || typeof contextSnapshot !== "object") return false;
  return contextSnapshot.explicitUserContinuation === true || contextSnapshot.wakeReason === "task_retry";
}

export async function evaluatePluginRpcRecoveryBackoff(
  db: Db,
  input: { companyId: string; issueId: string; sourceRunId: string; now: Date },
): Promise<PluginRpcRecoveryDecision> {
  const [sourceRun] = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      resultJson: heartbeatRuns.resultJson,
      finishedAt: heartbeatRuns.finishedAt,
      updatedAt: heartbeatRuns.updatedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.sourceRunId)))
    .limit(1);
  if (!sourceRun || !isPluginRpcFailedRun(sourceRun)) return { kind: "allow" };

  const sourcePluginTaskError = readRunPluginTaskError(sourceRun);
  if (sourcePluginTaskError?.workspaceFailureReason === "binding_mismatch") {
    return { kind: "allow" };
  }
  if (
    sourceRun.errorCode === PLUGIN_TASK_OPERATION_FAILED_CODE ||
    isNonRetryablePluginTaskError(sourcePluginTaskError)
  ) {
    return {
      kind: "stop",
      reason: "non_retryable_plugin_rpc",
      consecutiveFailures: 1,
      maxAttempts: PLUGIN_RPC_RECOVERY_MAX_ATTEMPTS,
      pluginTaskError: sourcePluginTaskError,
    };
  }

  const recentRuns = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      resultJson: heartbeatRuns.resultJson,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        or(
          eq(heartbeatRuns.nativeIssueId, input.issueId),
          eq(heartbeatRuns.issueId, input.issueId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.issueId}::text`,
        ),
        inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "interrupted", "cancelled"]),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(PLUGIN_RPC_RECOVERY_MAX_ATTEMPTS + 2);

  let consecutiveFailures = 0;
  for (const run of recentRuns) {
    if (run.status === "succeeded" || !isPluginRpcFailedRun(run)) break;
    consecutiveFailures += 1;
    if (isExplicitUserRetryRun(run.contextSnapshot)) break;
  }
  consecutiveFailures = Math.max(1, consecutiveFailures);

  if (consecutiveFailures >= PLUGIN_RPC_RECOVERY_MAX_ATTEMPTS) {
    return {
      kind: "stop",
      reason: "plugin_rpc_retry_exhausted",
      consecutiveFailures,
      maxAttempts: PLUGIN_RPC_RECOVERY_MAX_ATTEMPTS,
      pluginTaskError: sourcePluginTaskError,
    };
  }

  const anchor = sourceRun.finishedAt ?? sourceRun.updatedAt ?? sourceRun.createdAt;
  const delayMs = Math.min(
    PLUGIN_RPC_RECOVERY_BACKOFF_MAX_MS,
    PLUGIN_RPC_RECOVERY_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1),
  );
  const retryAt = new Date(anchor.getTime() + delayMs);
  if (input.now.getTime() < retryAt.getTime()) {
    return { kind: "backoff", retryAt, consecutiveFailures, delayMs };
  }
  return { kind: "allow" };
}
