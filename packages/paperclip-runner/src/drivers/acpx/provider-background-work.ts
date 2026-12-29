import { COPILOT_ACP_EVENT_METHOD } from "./copilot-events.js";
import type { QualifiedAcpxAgent } from "./qualified-profiles.js";
import { isAcpPromptRequest } from "./turn-dispatch-journal.js";

const MAX_TRACKED_ITEMS = 256;
const TERMINAL_TOOL_STATUSES = new Set([
  "completed",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "interrupted",
]);
const TERMINAL_CURSOR_SUBAGENT_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "interrupted",
  "disconnected",
]);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function explicitCopilotBackgroundCount(data: Record<string, unknown>): number | null {
  for (const field of ["count", "activeCount", "runningCount", "live"] as const) {
    const candidate = data[field];
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  for (const field of ["tasks", "backgroundTasks"] as const) {
    const candidate = data[field];
    if (Array.isArray(candidate)) {
      return candidate.length;
    }
  }
  return null;
}

/**
 * Tracks native provider background work across ACP wire messages for non-Claude,
 * non-Grok harnesses (`cursor`, `copilot`, `kimi`, `pi`, `codex`) so warm
 * continuation and cross-run `run.attach` refuse to report `{ live: 0 }` while
 * background tasks, child subagents, or unsettled tool calls remain active.
 */
export function createAcpxProviderBackgroundTracker(agent: QualifiedAcpxAgent) {
  const runningTools = new Set<string>();
  const cursorBackgroundTasks = new Set<string>();
  const cursorSubagents = new Set<string>();
  const copilotSubagents = new Set<string>();
  const copilotSubagentAliases = new Map<string, string>();
  let activePromptIds = new Set<string | number>();
  let copilotReportedCount = 0;
  let copilotSawOpaqueBackgroundChange = false;
  let copilotPostIdleDirty = false;
  let untrackedLive = false;

  const trackBounded = (set: Set<string>, id: string): void => {
    if (set.has(id)) return;
    if (set.size >= MAX_TRACKED_ITEMS) {
      untrackedLive = true;
      return;
    }
    set.add(id);
  };

  const resetConnection = (): void => {
    runningTools.clear();
    cursorBackgroundTasks.clear();
    cursorSubagents.clear();
    copilotSubagents.clear();
    copilotSubagentAliases.clear();
    activePromptIds = new Set();
    copilotReportedCount = 0;
    copilotSawOpaqueBackgroundChange = false;
    copilotPostIdleDirty = false;
    untrackedLive = false;
  };

  return {
    connect(): void {
      resetConnection();
    },
    observe(direction: "inbound" | "outbound", value: unknown): void {
      const message = record(value);
      if (direction === "outbound") {
        if (isAcpPromptRequest(value)) {
          const id = message.id;
          if (typeof id === "string" || typeof id === "number") {
            activePromptIds.add(id);
          }
        }
        return;
      }

      if (message.method === undefined) {
        const id = message.id;
        if ((typeof id === "string" || typeof id === "number") && activePromptIds.delete(id)) {
          if (agent === "copilot" && activePromptIds.size === 0 && copilotSawOpaqueBackgroundChange) {
            // An opaque background-tasks notification occurred during the prompt
            // without a subsequent non-aborted session.idle before prompt settlement.
            copilotPostIdleDirty = true;
          }
        }
        return;
      }

      const method = message.method;
      const params = record(message.params);

      if (agent === "cursor" && method === "cursor/task") {
        const toolCallId = nonEmptyString(params.toolCallId);
        if (toolCallId) {
          cursorBackgroundTasks.delete(toolCallId);
          runningTools.delete(toolCallId);
        }
        return;
      }

      if (agent === "copilot" && method === COPILOT_ACP_EVENT_METHOD) {
        const eventType = nonEmptyString(params.type);
        const data = record(params.data);
        if (eventType === "subagent.started" || eventType === "subagent.configured") {
          const toolCallId = nonEmptyString(data.toolCallId);
          const agentId = nonEmptyString(params.agentId);
          const canonical = toolCallId ?? agentId;
          if (!canonical) {
            untrackedLive = true;
            return;
          }
          trackBounded(copilotSubagents, canonical);
          if (toolCallId && agentId && copilotSubagentAliases.size < MAX_TRACKED_ITEMS * 2) {
            copilotSubagentAliases.set(agentId, toolCallId);
          }
        } else if (eventType === "subagent.completed" || eventType === "subagent.failed") {
          const toolCallId = nonEmptyString(data.toolCallId);
          const agentId = nonEmptyString(params.agentId);
          if (toolCallId) copilotSubagents.delete(toolCallId);
          if (agentId) {
            copilotSubagents.delete(agentId);
            const aliased = copilotSubagentAliases.get(agentId);
            if (aliased) {
              copilotSubagents.delete(aliased);
              copilotSubagentAliases.delete(agentId);
            }
          }
        } else if (eventType === "session.background_tasks_changed") {
          const count = explicitCopilotBackgroundCount(data);
          if (count !== null) {
            copilotReportedCount = count;
            if (count === 0) {
              copilotSawOpaqueBackgroundChange = false;
              copilotPostIdleDirty = false;
            }
          } else if (activePromptIds.size > 0) {
            copilotSawOpaqueBackgroundChange = true;
          } else {
            copilotPostIdleDirty = true;
          }
        } else if (eventType === "session.idle") {
          if (data.aborted !== true) {
            copilotSawOpaqueBackgroundChange = false;
            copilotPostIdleDirty = false;
          } else if (copilotSawOpaqueBackgroundChange) {
            copilotPostIdleDirty = true;
          }
        }
        return;
      }

      if (method !== "session/update") return;
      const update = record(params.update);
      const sessionUpdate = nonEmptyString(update.sessionUpdate);

      if (agent === "cursor" && (sessionUpdate === "subagent_spawned" || sessionUpdate === "subagent_state_update")) {
        const subagentId = nonEmptyString(update.subagentSessionId);
        if (!subagentId) {
          if (sessionUpdate === "subagent_spawned") untrackedLive = true;
          return;
        }
        if (sessionUpdate === "subagent_spawned") {
          trackBounded(cursorSubagents, subagentId);
        } else {
          const state = String(update.state ?? "").toLowerCase();
          if (TERMINAL_CURSOR_SUBAGENT_STATES.has(state)) {
            cursorSubagents.delete(subagentId);
          } else {
            trackBounded(cursorSubagents, subagentId);
          }
        }
        return;
      }

      if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") return;
      const toolCallId = nonEmptyString(update.toolCallId);
      if (!toolCallId) return;
      const status = String(update.status ?? "").toLowerCase();
      const rawOutput = record(update.rawOutput);

      if (agent === "cursor" && rawOutput.isBackground === true) {
        trackBounded(cursorBackgroundTasks, toolCallId);
        runningTools.delete(toolCallId);
        return;
      }

      if (TERMINAL_TOOL_STATUSES.has(status)) {
        runningTools.delete(toolCallId);
      } else if (sessionUpdate === "tool_call" || status === "pending" || status === "in_progress" || status === "running") {
        trackBounded(runningTools, toolCallId);
      }
    },
    isQuiet(): boolean {
      return (
        !untrackedLive &&
        runningTools.size === 0 &&
        cursorBackgroundTasks.size === 0 &&
        cursorSubagents.size === 0 &&
        copilotSubagents.size === 0 &&
        copilotReportedCount === 0 &&
        !copilotSawOpaqueBackgroundChange &&
        !copilotPostIdleDirty
      );
    },
  };
}

export type AcpxProviderBackgroundTracker = ReturnType<typeof createAcpxProviderBackgroundTracker>;
