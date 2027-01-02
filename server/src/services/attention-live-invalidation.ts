import type { LiveEventType } from "@paperclipai/shared";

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

const ATTENTION_NEUTRAL_ACTIVITY_ACTIONS: ReadonlySet<unknown> = new Set([
  "asset.created",
  "cost.reported",
  "environment.lease_acquired",
  "environment.lease_released",
  "environment.lease_replacement_requested",
  "issue.execution_waiting",
  "tool_gateway.call_allowed",
  "tool_gateway.call_completed",
  "tool_gateway.discovery",
  "tool_gateway.session_created",
]);

export function shouldInvalidateAttentionSummaryForLiveEvent(
  event: { type?: string | null; payload?: unknown } | null | undefined,
): boolean {
  const eventType = event?.type;
  if (typeof eventType !== "string" || eventType.length === 0) {
    return true;
  }
  if (eventType === "activity.logged" && isPlainRow(event?.payload)) {
    return !ATTENTION_NEUTRAL_ACTIVITY_ACTIONS.has(event.payload.action);
  }
  if (eventType === "agent.session.goal.changed") {
    return !isPlainRow(event?.payload) || event.payload.goalStatusChanged !== false;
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
  "sessionIdBefore",
  "sessionIdAfter",
  "executionStatusDeliveryId",
  "livenessState",
  "livenessReason",
  "continuationAttempt",
  "nextAction",
]);

const ATTENTION_NEUTRAL_AGENT_COLUMNS: ReadonlySet<string> = new Set(["lifecycleOperation", "lifecycleError"]);

const ATTENTION_NEUTRAL_WAKEUP_COLUMNS: ReadonlySet<string> = new Set([
  "coalescedCount",
  "claimedAt",
  "finishedAt",
  "error",
  "triggerDetail",
  "requestedByActorType",
  "requestedByActorId",
]);

function changesColumnOutside(set: unknown, neutralColumns: ReadonlySet<string>): boolean {
  if (!isPlainRow(set)) return true;
  const columns = Object.keys(set).filter((column) => column !== "updatedAt" && set[column] !== undefined);
  return columns.length === 0 || columns.some((column) => !neutralColumns.has(column));
}

const attentionNeutralRunUpdates = new WeakSet<object>();
const attentionNeutralWakeupUpdates = new WeakSet<object>();

export function attentionNeutralRunUpdate<T extends object>(set: T): T {
  attentionNeutralRunUpdates.add(set);
  return set;
}

export function attentionNeutralWakeupUpdate<T extends object>(set: T): T {
  attentionNeutralWakeupUpdates.add(set);
  return set;
}

export function shouldInvalidateAttentionSummaryForHeartbeatRunUpdate(set: unknown): boolean {
  if (typeof set === "object" && set !== null && attentionNeutralRunUpdates.has(set)) return false;
  return changesColumnOutside(set, ATTENTION_NEUTRAL_HEARTBEAT_RUN_COLUMNS);
}

export function shouldInvalidateAttentionSummaryForAgentUpdate(set: unknown): boolean {
  return changesColumnOutside(set, ATTENTION_NEUTRAL_AGENT_COLUMNS);
}

export function shouldInvalidateAttentionSummaryForWakeupUpdate(set: unknown): boolean {
  if (typeof set === "object" && set !== null && attentionNeutralWakeupUpdates.has(set)) return false;
  if (!isPlainRow(set)) return true;
  const definedColumns = Object.keys(set).filter((column) => set[column] !== undefined);
  if (definedColumns.length === 0) return true;
  return definedColumns.some(
    (column) => column !== "updatedAt" && !ATTENTION_NEUTRAL_WAKEUP_COLUMNS.has(column),
  );
}

const CLEAR_CAUSE_NAME = /^[A-Za-z0-9_.-]{1,60}$/;
const MAX_CLEAR_CAUSE_COLUMNS = 4;

function causeName(candidate: unknown): string {
  return typeof candidate === "string" && CLEAR_CAUSE_NAME.test(candidate) ? candidate : "unknown";
}

export function attentionSummaryClearCauseForMutation(tableName: unknown, method: string, set?: unknown): string {
  const cause = `${causeName(tableName)}.${method}`;
  if (method !== "update" || !isPlainRow(set)) return cause;
  const columns = Object.keys(set).filter((column) => column !== "updatedAt" && set[column] !== undefined).map(causeName);
  const shown = columns.slice(0, MAX_CLEAR_CAUSE_COLUMNS).join("+");
  return `${cause}(${shown}${columns.length > MAX_CLEAR_CAUSE_COLUMNS ? "+more" : ""})`;
}

export function attentionSummaryClearCauseForLiveEvent(event: { type?: unknown; payload?: unknown } | null | undefined): string {
  const type = causeName(event?.type);
  const action = isPlainRow(event?.payload) ? event.payload.action : undefined;
  return action === undefined ? `event.${type}` : `event.${type}(${causeName(action)})`;
}

export function mutationChangedNoRows(result: unknown, returnsRows: boolean): boolean {
  if (!result || typeof result !== "object") return false;
  const count = (result as { count?: unknown }).count;
  if (typeof count === "number") return count === 0;
  return returnsRows && Array.isArray(result) && result.length === 0;
}
