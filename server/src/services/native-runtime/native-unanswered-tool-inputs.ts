import { ENVIRONMENT_LEASE_STATUSES } from "@paperclipai/shared";

/**
 * Closed-vocabulary descriptions for the `journal_tool_input_unanswered`
 * retirement refusal. The refusal reaches run errors and Sentry, so it names
 * only event kinds, Paperclip operation names, command statuses and lease
 * statuses. It never includes tool inputs, results, app tool names or IDs.
 */

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const TOOL_INPUT_EVENT_TYPES = new Set(["semantic_tool.input", "mcp_app.tool_input"]);
// Only these fixed Paperclip lifecycle and core tool names are reported.
// Every other name, including connector, app and unknown `paperclip_*` names,
// is reported as "other".
const REPORTABLE_OPERATIONS: ReadonlySet<string> = new Set([
  "paperclip_finish", "paperclip_block",
  "paperclip_call_assigned_tool", "paperclip_search_assigned_tools", "call_assigned_tool", "search_assigned_tools",
  "request_human_input", "report_progress", "comment_on_task", "set_task_monitor", "set_dependencies",
  "register_deliverable", "read_tool_result", "call_api", "search_api", "connections_search", "connection_request",
  "get_task_context", "get_task_history",
]);
const RESULT_COMMAND_STATUSES = new Set(["pending", "completed", "failed", "rejected", "indeterminate"]);
const MAX_DESCRIBED = 4;

export function isToolInputEvent(event: Record<string, unknown>): boolean {
  return TOOL_INPUT_EVENT_TYPES.has(String(event.eventType));
}

function semanticToolOf(event: Record<string, unknown>): Record<string, unknown> {
  // Controller journal events keep the PRP event under envelope.payload.
  return record(record(record(record(event.envelope).payload).payload).semantic_tool);
}

/** The provider call ID of a saved tool input, or null when it has none. */
export function toolInputCallId(event: Record<string, unknown>): string | null {
  const callId = semanticToolOf(event).callId;
  return typeof callId === "string" && callId.length > 0 ? callId : null;
}

function describeAnswer(event: Record<string, unknown>, commands: readonly Record<string, unknown>[]): string {
  const results = commands.filter(command => command.type === "semantic_tool.result");
  const bound = results.filter(command => record(command.payload).sourceEventId === event.sourceEventId);
  if (bound.length > 0) {
    const status = bound.at(-1)!.status;
    return `result_${typeof status === "string" && RESULT_COMMAND_STATUSES.has(status) ? status : "other"}`;
  }
  const callId = semanticToolOf(event).callId;
  if (typeof callId === "string" && results.some(command => record(command.payload).callId === callId)) {
    return "result_unbound";
  }
  return "no_result";
}

function describeList(values: readonly string[]): string {
  const unique = [...new Set(values)].sort();
  const shown = unique.slice(0, MAX_DESCRIBED);
  return unique.length > shown.length ? `${shown.join(",")},+${unique.length - shown.length}` : shown.join(",");
}

/**
 * Names each unanswered tool input as `<kind>.<operation>.<answer>`, for example
 * `semantic.paperclip_finish.result_rejected` or `mcp_app.other.no_result`.
 */
export function describeUnansweredToolInputs(
  events: readonly Record<string, unknown>[],
  commands: readonly Record<string, unknown>[],
): string {
  return describeList(events.map(event => {
    const kind = event.eventType === "mcp_app.tool_input" ? "mcp_app" : "semantic";
    const operationId = semanticToolOf(event).operationId;
    const operation = typeof operationId === "string" && REPORTABLE_OPERATIONS.has(operationId) ? operationId : "other";
    return `${kind}.${operation}.${describeAnswer(event, commands)}`;
  }));
}

/** Names the prior run's sandbox lease states that kept its Runner from counting as gone. */
export function describePriorSandboxLeaseStatuses(
  leases: readonly { status: unknown; releasedAt: unknown; cleanupStatus: unknown; providerLeaseId: unknown }[],
  currentProviderLeaseId?: string,
): string {
  if (leases.length === 0) return "none";
  return describeList(leases.map(lease => {
    const status = typeof lease.status === "string" && (ENVIRONMENT_LEASE_STATUSES as readonly string[]).includes(lease.status)
      ? lease.status : "other";
    const notes = [
      lease.releasedAt == null ? "unreleased" : null,
      lease.cleanupStatus === "failed" ? "cleanup_failed" : null,
      currentProviderLeaseId !== undefined && lease.providerLeaseId === currentProviderLeaseId ? "current" : null,
    ].filter(note => note !== null);
    return notes.length > 0 ? `${status}_${notes.join("_")}` : status;
  }));
}
