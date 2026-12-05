export type StartupRecoveryPhase = "starting" | "recovering" | "ready" | "draining";
export type StartupOrphanRecoveryState =
  | { status: "pending" }
  | { status: "complete" }
  | { status: "suppressed"; reason: string };

let phase: StartupRecoveryPhase = "ready";
let updatedAt = new Date().toISOString();
let queuedRunPassPending = false;
let orphanRecovery: StartupOrphanRecoveryState = { status: "complete" };

export function setStartupRecoveryPhase(next: StartupRecoveryPhase): void {
  phase = next;
  updatedAt = new Date().toISOString();
  if (next === "starting") orphanRecovery = { status: "pending" };
}

export function setStartupOrphanRecoveryState(next: StartupOrphanRecoveryState): void {
  orphanRecovery = next;
  updatedAt = new Date().toISOString();
}

export function getStartupRecoveryState(): {
  phase: StartupRecoveryPhase;
  updatedAt: string;
  orphanRecovery: StartupOrphanRecoveryState;
} {
  return { phase, updatedAt, orphanRecovery };
}

/** The server reports ready before its first full queued-run dispatch pass
 * finishes; that pass scales with the backlog. Until it does, a queued turn
 * still waits on this server's recovery, not on anything the user can change. */
export function setStartupQueuedRunPassPending(pending: boolean): void {
  queuedRunPassPending = pending;
}

/** True while this process has not yet run its full queued-run pass: before
 * ready, while draining, or after ready until the first pass finishes. */
export function startupQueuedRunPassOutstanding(): boolean {
  return phase !== "ready" || queuedRunPassPending;
}

export function resetStartupRecoveryStateForTests(): void {
  phase = "ready";
  updatedAt = new Date().toISOString();
  queuedRunPassPending = false;
  orphanRecovery = { status: "complete" };
}
