import type { LiveEvent, LiveEventType } from "@paperclipai/shared";

/**
 * High-frequency run streaming telemetry events that cannot change company
 * attention summary counts. Any state transition that affects attention
 * publishes a separate state-changing event (`heartbeat.run.queued`,
 * `heartbeat.run.status`, `agent.status`, `agent.runtime_state.updated`,
 * `activity.logged`, etc.).
 *
 * Fail-closed: any event type not explicitly listed here invalidates the
 * attention summary cache immediately.
 */
export const ATTENTION_NEUTRAL_LIVE_EVENT_TYPES: ReadonlySet<LiveEventType> = new Set<LiveEventType>([
  "heartbeat.run.log",
  "heartbeat.run.event",
  "heartbeat.run.progress",
  "heartbeat.run.startup_stage",
  "heartbeat.run.activity",
  "heartbeat.run.tool_progress",
]);

export function shouldInvalidateAttentionSummaryForLiveEvent(
  event: Pick<LiveEvent, "type"> | { type?: string | null } | null | undefined,
): boolean {
  const eventType = event?.type;
  if (typeof eventType !== "string" || eventType.length === 0) {
    return true;
  }
  return !ATTENTION_NEUTRAL_LIVE_EVENT_TYPES.has(eventType as LiveEventType);
}
