export const REMOTE_RUNNER_RECONNECT_GRACE_MS = 7 * 60_000;
export const REMOTE_CONTROLLER_LEASE_MS = 60_000;

export function isExternalRunnerControllerHandoff(input: {
  assignmentControllerGeneration: number;
  controllerGeneration: number;
  phase: string;
  leaseExpiresAt: Date | null;
  recoveryState: string | null;
  lastRecoveryDisposition: string | null;
  lastRecoveryAt: string | null;
  now: Date;
}): boolean {
  if (input.phase !== "observed" || input.recoveryState !== "awaiting_runner_reattach" || !input.leaseExpiresAt) return false;
  const age = input.now.getTime() - Date.parse(input.lastRecoveryAt ?? "");
  if (!Number.isFinite(age) || age < 0 || age >= REMOTE_RUNNER_RECONNECT_GRACE_MS) return false;
  if (input.leaseExpiresAt > input.now) {
    return input.controllerGeneration > input.assignmentControllerGeneration &&
      (input.lastRecoveryDisposition === "reattach_existing_runner" || input.lastRecoveryDisposition === "reattach_remote_runner");
  }
  return input.controllerGeneration === input.assignmentControllerGeneration &&
    input.lastRecoveryDisposition === "restart_suspended" &&
    input.now.getTime() - input.leaseExpiresAt.getTime() < REMOTE_RUNNER_RECONNECT_GRACE_MS;
}

/**
 * How long a local runnerd keeps running with no authenticated controller.
 *
 * A per-turn runner exits with its turn, so it keeps its connection-lease
 * bound (undefined: no separate process grace). A warm runner outlives its
 * turn: if its controller dies without suspending it (SIGKILL, crash), nothing
 * else owns it. It therefore gets the remote grace, which is far longer than a
 * controller restart, so a live turn still reattaches. After the grace, runnerd
 * proves the controller is gone, stops its provider, keeps its durable state for
 * a cold resume, and exits.
 */
export function localRunnerProcessReconnectGraceMs(
  lifecyclePolicy: { mode: "per_turn" | "warm" },
): number | undefined {
  return lifecyclePolicy.mode === "warm" ? REMOTE_RUNNER_RECONNECT_GRACE_MS : undefined;
}
