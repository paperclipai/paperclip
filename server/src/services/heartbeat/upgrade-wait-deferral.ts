import type { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { executionRetryAttemptCount } from "../execution-recovery-attempt.js";
import {
  COMPUTER_UPDATING_CODE,
  RUNNER_REVISION_MISMATCH_CODE,
  RUNNER_REVISION_MISMATCH_RETRY,
  UPGRADE_WAIT_CALM_MESSAGE,
} from "../runner-revision-mismatch.js";
import type { WORKSPACE_RUNTIME_UPDATING_RETRY } from "../workspace-provider-failure.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;
type UpgradeWaitRetryConfig =
  | typeof RUNNER_REVISION_MISMATCH_RETRY
  | typeof WORKSPACE_RUNTIME_UPDATING_RETRY;

export interface PreTurnUpgradeWaitDeferralDependencies {
  getRun: (runId: string) => Promise<HeartbeatRun | null>;
  setRunStatusIfRunning: (
    runId: string,
    status: "cancelled",
    patch: Partial<typeof heartbeatRuns.$inferInsert>,
  ) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (
    wakeupRequestId: string | null | undefined,
    status: "cancelled",
    patch: { finishedAt: Date; error: string },
  ) => Promise<unknown>;
  scheduleBoundedRetryForRun: (
    run: HeartbeatRun,
    agent: Agent,
    opts: UpgradeWaitRetryConfig,
  ) => Promise<{ outcome: string } | null>;
  appendRunEvent: (
    run: HeartbeatRun,
    event: {
      eventType: string;
      stream: "system";
      level: "info";
      message: string;
      payload: Record<string, unknown>;
    },
  ) => Promise<unknown>;
  releaseIssueExecutionAndPromote: (
    run: HeartbeatRun,
    opts: { suppressImmediateRecovery: boolean },
  ) => Promise<unknown>;
  finalizeAgentStatus: (
    agentId: string,
    outcome: "cancelled",
    error: null,
    opts: { wasFirstHeartbeat?: boolean },
  ) => Promise<unknown>;
  timerClaimWasFirstHeartbeat: (run: HeartbeatRun) => boolean | undefined;
}

/**
 * Calmly defer a pre-turn upgrade-wait refusal (`computer_updating`,
 * `workspace_runtime_updating`, or `runner_revision_mismatch`) while bounded
 * retries remain. Returns `false` when retries are exhausted or when the native
 * projection already committed the run as `failed`, allowing the caller to run
 * the ordinary failure + Sentry decision path.
 */
export async function deferPreTurnUpgradeWait(
  deps: PreTurnUpgradeWaitDeferralDependencies,
  input: {
    run: HeartbeatRun;
    agent: Agent;
    errorCode: string;
    retryConfig: UpgradeWaitRetryConfig;
    extraResultJson?: Record<string, unknown>;
    logPatch?: {
      stdoutExcerpt?: string;
      stderrExcerpt?: string;
      logBytes?: number | null;
      logSha256?: string | null;
      logCompressed?: boolean;
    };
  },
): Promise<boolean> {
  const { run, agent, errorCode, retryConfig, extraResultJson, logPatch } = input;
  const consumedAttempts = executionRetryAttemptCount(run, retryConfig.retryReason);
  if (consumedAttempts >= retryConfig.maxAttempts) {
    return false;
  }
  const now = new Date();
  const cancelWrite = await deps.setRunStatusIfRunning(run.id, "cancelled", {
    error: UPGRADE_WAIT_CALM_MESSAGE,
    errorCode,
    finishedAt: now,
    resultJson: {
      ...extraResultJson,
      executionRecovery: {
        kind: "bootstrap",
        providerWorkStarted: false,
      },
      cancellation: {
        source: "control_plane",
        expected: true,
        initiator: { type: "system" },
        reason: UPGRADE_WAIT_CALM_MESSAGE,
        recordedAt: now.toISOString(),
      },
    },
    ...logPatch,
  });
  if (!cancelWrite.updated) {
    // If the native projection already committed this pre-turn upgrade wait as
    // `failed`, let the caller fall through so it schedules the retry and
    // settles the deferred Sentry decision report.
    if (
      cancelWrite.run?.status === "failed" &&
      (cancelWrite.run.errorCode === RUNNER_REVISION_MISMATCH_CODE ||
        cancelWrite.run.errorCode === COMPUTER_UPDATING_CODE)
    ) {
      return false;
    }
    logger.info(
      { runId: run.id, errorCode, currentStatus: cancelWrite.run?.status ?? null },
      "skipping upgrade-wait deferral finalization because the run already left running state",
    );
    return true;
  }
  await deps.setWakeupStatus(run.wakeupRequestId, "cancelled", {
    finishedAt: now,
    error: UPGRADE_WAIT_CALM_MESSAGE,
  }).catch(() => undefined);

  const cancelledRun = cancelWrite.run ?? (await deps.getRun(run.id).catch(() => null));
  let scheduleOutcome: string | null = null;
  if (cancelledRun) {
    const scheduleResult = await deps.scheduleBoundedRetryForRun(
      cancelledRun,
      agent,
      retryConfig,
    ).catch((retryError) => {
      logger.warn(
        { err: retryError, runId: cancelledRun.id, errorCode },
        "failed to schedule bounded upgrade-wait retry after deferral",
      );
      return null;
    });
    scheduleOutcome = scheduleResult?.outcome ?? null;

    await deps.appendRunEvent(cancelledRun, {
      eventType: "lifecycle",
      stream: "system",
      level: "info",
      message:
        scheduleOutcome === "scheduled"
          ? `Deferred: ${UPGRADE_WAIT_CALM_MESSAGE}. Retry ${consumedAttempts + 1} of ${retryConfig.maxAttempts} scheduled.`
          : `Deferred: ${UPGRADE_WAIT_CALM_MESSAGE}. No retry could be scheduled; releasing the task.`,
      payload: {
        errorCode,
        retryReason: retryConfig.retryReason,
        attempt: consumedAttempts + 1,
        maxAttempts: retryConfig.maxAttempts,
        retryScheduled: scheduleOutcome === "scheduled",
      },
    }).catch(() => undefined);

    if (scheduleOutcome !== "scheduled") {
      await deps.releaseIssueExecutionAndPromote(cancelledRun, {
        suppressImmediateRecovery: true,
      }).catch((releaseError) => {
        logger.error(
          { err: releaseError, runId: cancelledRun.id, errorCode },
          "failed to release issue execution after upgrade-wait deferral",
        );
      });
    }
  }

  await deps.finalizeAgentStatus(agent.id, "cancelled", null, {
    wasFirstHeartbeat: deps.timerClaimWasFirstHeartbeat(run),
  }).catch(() => undefined);
  return true;
}
