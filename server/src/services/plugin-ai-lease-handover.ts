export interface ManagedAiRuntimeCleanupOptions {
  /** Keep a plugin-managed AI gateway lease active when handing off a live run across controller restart. */
  preservePluginLease?: boolean;
}

/**
 * Decide whether heartbeat teardown should skip revoking a plugin-managed AI
 * runtime lease. Only preserve the lease when the current execution attempt
 * already dispatched it to a live native runner that is being handed off or
 * still owns the non-terminal run. Pre-dispatch aborts (including
 * restart-recovery attempts suspended before entering dispatch) never passed
 * the newly minted lease to any runner, so they still revoke immediately.
 */
export function shouldPreserveLivePluginAiLease(input: {
  currentAttemptDispatched: boolean;
  nativeSessionResumeScheduled: boolean;
  nativeOwnershipHeld: boolean;
  shutdownHandedOff: boolean;
  latestRunTerminal: boolean;
}): boolean {
  if (!input.currentAttemptDispatched) return false;
  if (input.latestRunTerminal) return false;
  return (
    input.nativeSessionResumeScheduled ||
    input.nativeOwnershipHeld ||
    input.shutdownHandedOff
  );
}
