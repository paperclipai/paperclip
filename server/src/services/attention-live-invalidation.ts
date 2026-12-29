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

const BOUNDED_RETRY_EXHAUSTED_PREFIX = "Bounded retry exhausted";

function isPlainRow(candidate: unknown): candidate is Record<string, unknown> {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const proto = Object.getPrototypeOf(candidate);
  return proto === Object.prototype || proto === null;
}

export function shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return true;
  const rows = Array.isArray(payload) ? payload : [payload];
  if (rows.length === 0) return false;
  for (const row of rows) {
    if (!isPlainRow(row)) return true;
    const eventType = row.eventType;
    if (typeof eventType !== "string" || eventType.length === 0) return true;
    if (eventType !== "lifecycle") continue;
    const message = row.message;
    if (message === null || message === undefined) continue;
    if (typeof message !== "string" || message.startsWith(BOUNDED_RETRY_EXHAUSTED_PREFIX)) {
      return true;
    }
  }
  return false;
}

const ATTENTION_NEUTRAL_HEARTBEAT_RUN_COLUMNS: ReadonlySet<string> = new Set([
  "nextEventSeq",
  "nativeSourceCursors",
  "lastOutputAt",
  "lastOutputSeq",
  "lastOutputStream",
  "lastOutputBytes",
  "logBytes",
  "lastUsefulActionAt",
  "usageJson",
  "costAccountingPending",
  "costAccountedAt",
  "accountingProjectionVersion",
  "accountingLastAttemptAt",
  "accountingLastError",
  "accountingAttemptCount",
  "logStore",
  "logRef",
  "logSha256",
  "logCompressed",
  "controllerBootId",
  "controllerLeaseExpiresAt",
  "controllerProcess",
  "executionControlDeadlineAt",
  "processPid",
  "processGroupId",
  "processStartedAt",
  "processHostHash",
  "legacyProcessSettlement",
  "runnerProfileJson",
  "nativePhase",
  "nativePhaseUpdatedAt",
]);

const ATTENTION_NEUTRAL_AGENT_COLUMNS: ReadonlySet<string> = new Set(["lifecycleOperation", "lifecycleError"]);

function changesColumnOutside(set: unknown, neutralColumns: ReadonlySet<string>): boolean {
  if (!isPlainRow(set)) return true;
  const columns = Object.keys(set).filter((column) => column !== "updatedAt" && set[column] !== undefined);
  return columns.length === 0 || columns.some((column) => !neutralColumns.has(column));
}

export function shouldInvalidateAttentionSummaryForHeartbeatRunUpdate(set: unknown): boolean {
  return changesColumnOutside(set, ATTENTION_NEUTRAL_HEARTBEAT_RUN_COLUMNS);
}

export function shouldInvalidateAttentionSummaryForAgentUpdate(set: unknown): boolean {
  return changesColumnOutside(set, ATTENTION_NEUTRAL_AGENT_COLUMNS);
}
