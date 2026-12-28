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

/**
 * Follows Grok's own messages for one session.
 *
 * An interjection that arrives just after the turn ended makes Grok start a
 * turn of its own ("interject-fallback-…"). Paperclip does not own that turn
 * and sends the message again as the next turn, so the stray turn is cancelled.
 */
export function createGrokLiveSteering(cancelStrayTurn: (sessionId: string) => void) {
  const reads = new SteeredInputReads();
  const runningTools = new Set<string>();
  let betweenCalls = false;
  let sessionId: string | null = null;
  let promptId: unknown;
  let answered = false;

  const observeUpdate = (update: Record<string, unknown>): void => {
    const toolCallId = String(update.toolCallId ?? "");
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
        betweenCalls = true;
        break;
      case "tool_call_update":
        if (update.status !== "completed" && update.status !== "failed") break;
        runningTools.delete(toolCallId);
        if (runningTools.size === 0) betweenCalls = false;
        break;
    }
  };

  return {
    begin(turnSessionId: string): void {
      sessionId = turnSessionId;
      promptId = undefined;
      answered = false;
      betweenCalls = false;
      runningTools.clear();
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
      if (sessionId === null || params.sessionId !== sessionId) return;
      if (message.method === "session/update" || message.method === "_x.ai/session_notification") {
        observeUpdate(record(params.update));
      } else if (message.method === "_x.ai/queue/changed"
        && typeof params.runningPromptId === "string" && params.runningPromptId.startsWith("interject-fallback-")) {
        cancelStrayTurn(sessionId);
      }
    },
    /** Grok handles messages in order: an answered prompt means the interjection missed the turn. */
    turnAnswered: (): boolean => answered,
    steered(): void { reads.steered(betweenCalls); },
    takeReads: (): SteeredInputReadEvent[] => reads.take(),
  };
}

export type GrokLiveSteering = ReturnType<typeof createGrokLiveSteering>;
