export const HEARTBEAT_RUN_TERMINAL_STATUSES = [
  "succeeded",
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
] as const;

export type HeartbeatRunTerminalStatus = (typeof HEARTBEAT_RUN_TERMINAL_STATUSES)[number];

export function isHeartbeatRunTerminalStatus(
  status: string | null | undefined,
): status is HeartbeatRunTerminalStatus {
  return HEARTBEAT_RUN_TERMINAL_STATUSES.includes(status as HeartbeatRunTerminalStatus);
}

export function isHeartbeatRunRuntimeStatusActive(
  status: string | null | undefined,
): boolean {
  return status === "queued" || status === "running";
}
