import { isAcpPromptRequest } from "./turn-dispatch-journal.js";
import { SteeredInputReads, type SteeredInputReadEvent } from "./steered-input-reads.js";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Grok Build answers `queued` also after its turn ended, so this alone does not prove same-turn delivery. */
export function grokInterjectRequest(sessionId: string, text: string, interjectionId: string) {
  return {
    method: "_x.ai/interject",
    params: { sessionId, text: text.trimStart().startsWith("/") ? `Message:\n${text}` : text, interjectionId },
    accepted: (response: Record<string, unknown>) =>
      response.status === "queued" || record(response.result).status === "queued",
  };
}

const STRAY_TURN_PREFIXES = ["interject-fallback-", "task-completed-", "notifications-"];
const TERMINAL_COMMAND_TOOL = "run_terminal_command";
const SPAWN_SUBAGENT_TOOL = "spawn_subagent";
const MAX_TRACKED_SUBAGENTS = 256;

function extractBackgroundSubagentId(rawOutput: unknown): { startedInBackground: boolean; subagentId: string | null } {
  const output = record(rawOutput);
  const direct = typeof output.subagentId === "string" && output.subagentId.trim()
    ? output.subagentId.trim()
    : typeof output.subagent_id === "string" && output.subagent_id.trim()
      ? output.subagent_id.trim()
      : null;
  const text = typeof rawOutput === "string"
    ? rawOutput
    : typeof output.text === "string"
      ? output.text
      : typeof output.content === "string"
        ? output.content
        : "";
  const match = /\bsubagent_id:\s*([^\s]+)/i.exec(text);
  const startedInBackground = /subagent started in background/i.test(text);
  return {
    startedInBackground,
    subagentId: direct ?? (match?.[1]?.trim() || null),
  };
}

export function grokBackgroundCommandRequest(sessionId: string, toolCallId: string) {
  return { method: "_x.ai/terminal/background", params: { sessionId, terminalId: toolCallId } };
}

/**
 * Follows Grok's own messages for one session.
 *
 * An interjection that arrives just after the turn ended makes Grok start a
 * turn of its own ("interject-fallback-…"). Paperclip does not own that turn
 * and sends the message again as the next turn, so the stray turn is cancelled.
 */
export function createGrokLiveSteering(options: {
  cancelStrayTurn: (sessionId: string) => void;
  backgroundCommand: (sessionId: string, toolCallId: string) => void;
}) {
  const reads = new SteeredInputReads();
  const runningTools = new Set<string>();
  const runningCommands = new Set<string>();
  const pendingBackgroundSpawns = new Set<string>();
  const backgroundSubagents = new Set<string>();
  let backgroundedWork = false;
  let betweenCalls = false;
  let sessionId: string | null = null;
  let promptId: unknown;
  let answered = false;

  const trackSubagent = (set: Set<string>, id: string): void => {
    if (set.has(id)) return;
    if (set.size >= MAX_TRACKED_SUBAGENTS) {
      backgroundedWork = true;
      return;
    }
    set.add(id);
  };

  const observeSubagentLifecycle = (toolCallId: string, update: Record<string, unknown>): void => {
    const toolName = String(record(record(update._meta)["x.ai/tool"]).name ?? "");
    const isSpawn =
      toolName === SPAWN_SUBAGENT_TOOL ||
      update.title === SPAWN_SUBAGENT_TOOL ||
      pendingBackgroundSpawns.has(toolCallId);
    if (!isSpawn) return;
    if (record(update.rawInput).background === true && toolCallId) {
      trackSubagent(pendingBackgroundSpawns, toolCallId);
    }
    const extracted = extractBackgroundSubagentId(update.rawOutput);
    if (pendingBackgroundSpawns.has(toolCallId) || extracted.startedInBackground) {
      if (extracted.subagentId) {
        pendingBackgroundSpawns.delete(toolCallId);
        trackSubagent(backgroundSubagents, extracted.subagentId);
      } else if (extracted.startedInBackground) {
        pendingBackgroundSpawns.delete(toolCallId);
        backgroundedWork = true;
      } else if (
        update.status === "failed" ||
        update.status === "cancelled" ||
        update.status === "canceled" ||
        update.status === "error"
      ) {
        pendingBackgroundSpawns.delete(toolCallId);
      }
    }
  };

  const observeUpdate = (update: Record<string, unknown>): void => {
    const toolCallId = String(update.toolCallId ?? "");
    if (record(update.rawOutput).type === "BackgroundTaskStarted") {
      backgroundedWork = true;
    }
    const rewrittenSubagent = record(record(update._meta).paperclipGrokSubagent);
    if (typeof rewrittenSubagent.childSessionId === "string" && rewrittenSubagent.childSessionId.trim()) {
      const childId = rewrittenSubagent.childSessionId.trim();
      if (rewrittenSubagent.event === "finished") {
        backgroundSubagents.delete(childId);
      } else {
        trackSubagent(backgroundSubagents, childId);
      }
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
      case "tool_call_delta_chunk":
        betweenCalls = false;
        reads.output();
        break;
      case "response_completed":
        betweenCalls = false;
        reads.callEnded();
        break;
      case "tool_call":
        // Grok runs tools only after the model call that asked for them.
        runningTools.add(toolCallId);
        if (record(record(update._meta)["x.ai/tool"]).name === TERMINAL_COMMAND_TOOL) runningCommands.add(toolCallId);
        observeSubagentLifecycle(toolCallId, update);
        betweenCalls = true;
        break;
      case "tool_call_update":
        observeSubagentLifecycle(toolCallId, update);
        if (
          update.status !== "completed" &&
          update.status !== "failed" &&
          update.status !== "cancelled" &&
          update.status !== "canceled" &&
          update.status !== "error"
        ) {
          break;
        }
        runningTools.delete(toolCallId);
        runningCommands.delete(toolCallId);
        if (runningTools.size === 0) betweenCalls = false;
        break;
      case "subagent_finished":
        break;
      case "interaction_resolved": {
        const commandId = String(update.tool_call_id ?? "");
        if (sessionId !== null && reads.pending && runningCommands.has(commandId)) {
          backgroundedWork = true;
          options.backgroundCommand(sessionId, commandId);
        }
        break;
      }
    }
  };

  return {
    begin(turnSessionId: string): void {
      sessionId = turnSessionId;
      promptId = undefined;
      answered = false;
      betweenCalls = false;
      runningTools.clear();
      runningCommands.clear();
      reads.start();
    },
    observe(direction: "inbound" | "outbound", value: unknown): void {
      const message = record(value);
      if (direction === "outbound") {
        if (promptId === undefined && isAcpPromptRequest(value)) promptId = message.id;
        return;
      }
      if (message.method === undefined) {
        if (promptId !== undefined && message.id === promptId) answered = true;
        return;
      }
      const params = record(message.params);
      if (message.method === "session/update" || message.method === "_x.ai/session_notification") {
        const update = record(params.update);
        const targetSessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
        if (update.sessionUpdate === "subagent_finished" && targetSessionId) {
          backgroundSubagents.delete(targetSessionId);
        }
        const rewrittenSubagent = record(record(update._meta).paperclipGrokSubagent);
        if (typeof rewrittenSubagent.childSessionId === "string" && rewrittenSubagent.childSessionId.trim()) {
          const childId = rewrittenSubagent.childSessionId.trim();
          if (rewrittenSubagent.event === "finished") {
            backgroundSubagents.delete(childId);
          } else {
            trackSubagent(backgroundSubagents, childId);
          }
        }
      }
      if (sessionId === null || params.sessionId !== sessionId) return;
      if (message.method === "session/update" || message.method === "_x.ai/session_notification") {
        observeUpdate(record(params.update));
      } else if (message.method === "_x.ai/queue/changed"
        && STRAY_TURN_PREFIXES.some((prefix) => String(params.runningPromptId ?? "").startsWith(prefix))) {
        backgroundedWork = true;
        options.cancelStrayTurn(sessionId);
      }
    },
    /** Grok handles messages in order: an answered prompt means the interjection missed the turn. */
    turnAnswered: (): boolean => answered,
    steered(): void {
      reads.steered(betweenCalls);
      if (sessionId !== null) {
        for (const commandId of runningCommands) {
          backgroundedWork = true;
          options.backgroundCommand(sessionId, commandId);
        }
      }
    },
    hasBackgroundedWork: (): boolean =>
      backgroundedWork ||
      runningTools.size > 0 ||
      runningCommands.size > 0 ||
      pendingBackgroundSpawns.size > 0 ||
      backgroundSubagents.size > 0,
    takeReads: (): SteeredInputReadEvent[] => reads.take(),
  };
}

export type GrokLiveSteering = ReturnType<typeof createGrokLiveSteering>;
