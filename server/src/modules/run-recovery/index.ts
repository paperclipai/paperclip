import type { Db } from "@paperclipai/db";
import { createRecoverStuckQueuedRuns, type RecoveryPolicy } from "./application/recover-stuck-queued-runs.js";
import { postgresQueuedRunFactsReader, postgresRecoveryActions } from "./adapters/postgres.js";

export {
  decideRecoveryStep,
  describeBlocker,
  diagnoseQueuedRun,
  type Blocker,
  type Diagnosis,
  type QueuedRunFacts,
  type WakeCondition,
} from "./domain/diagnosis.js";
export {
  createRecoverStuckQueuedRuns,
  DEFAULT_RECOVERY_POLICY,
  type RecoveryPassResult,
  type RecoveryPolicy,
} from "./application/recover-stuck-queued-runs.js";
export type { StuckQueuedRun } from "./application/ports.js";
export { QUEUED_RUN_STUCK_ACTION, QUEUED_RUN_WAIT_ACTION, StuckQueuedRunError } from "./adapters/postgres.js";

/** One recoverer per process: it keeps the per-run repair counts. */
export function createStuckQueuedRunRecovery(db: Db, options: { policy?: RecoveryPolicy; onError?: (error: unknown) => void } = {}) {
  return createRecoverStuckQueuedRuns({
    reader: postgresQueuedRunFactsReader(db),
    actions: postgresRecoveryActions(db),
    clock: { now: () => new Date() },
    policy: options.policy,
    onError: options.onError,
  });
}
