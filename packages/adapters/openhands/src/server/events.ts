import { MAX_LOGGED_TEXT_CHARS } from "./constants.js";

export type OpenHandsEvent = Record<string, unknown> & {
  id?: unknown;
  kind?: unknown;
  source?: unknown;
  timestamp?: unknown;
};

const HIDDEN_EVENT_KINDS = new Set(["ConversationStateUpdateEvent", "SystemPromptEvent"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function truncate(text: string, maxChars = MAX_LOGGED_TEXT_CHARS): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}... [truncated ${text.length - maxChars} chars]`;
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const record = asRecord(item);
      if (!record) return "";
      if (record.type === "image") return "[image]";
      return asString(record.text);
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

export function eventKind(event: OpenHandsEvent): string {
  return asString(event.kind);
}

export function isHiddenEvent(event: OpenHandsEvent): boolean {
  return HIDDEN_EVENT_KINDS.has(eventKind(event));
}

export function agentMessageText(event: OpenHandsEvent): string | null {
  if (eventKind(event) !== "MessageEvent" || event.source !== "agent") return null;
  const message = asRecord(event.llm_message);
  const text = contentText(message?.content).trim();
  return text.length > 0 ? text : null;
}

export function agentFinishMessage(event: OpenHandsEvent): string | null {
  if (eventKind(event) !== "ActionEvent" || event.source !== "agent" || event.tool_name !== "finish") return null;
  const action = asRecord(event.action);
  return asString(action?.message).trim();
}

function boundedAction(action: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(action).length <= MAX_LOGGED_TEXT_CHARS * 2) return action;
  return { kind: asString(action.kind), truncated: true };
}

export function projectEvent(event: OpenHandsEvent): Record<string, unknown> {
  const kind = eventKind(event);
  const base = {
    id: asString(event.id),
    kind,
    source: asString(event.source),
    timestamp: asString(event.timestamp),
  };
  if (kind === "MessageEvent") {
    const message = asRecord(event.llm_message);
    return {
      ...base,
      role: asString(message?.role),
      text: truncate(contentText(message?.content)),
    };
  }
  if (kind === "ActionEvent") {
    const action = asRecord(event.action) ?? {};
    const thought = contentText(event.thought).trim();
    const reasoning = asString(event.reasoning_content).trim();
    return {
      ...base,
      toolName: asString(event.tool_name),
      toolCallId: asString(event.tool_call_id),
      summary: truncate(asString(event.summary)),
      ...(thought ? { thought: truncate(thought) } : {}),
      ...(reasoning ? { reasoning: truncate(reasoning) } : {}),
      action: boundedAction(action),
    };
  }
  if (kind === "ObservationEvent") {
    const observation = asRecord(event.observation) ?? {};
    return {
      ...base,
      toolName: asString(event.tool_name),
      toolCallId: asString(event.tool_call_id),
      isError: observation.is_error === true,
      text: truncate(contentText(observation.content)),
    };
  }
  if (kind === "AgentErrorEvent" || kind === "UserRejectObservation") {
    return {
      ...base,
      toolName: asString(event.tool_name),
      toolCallId: asString(event.tool_call_id),
      isError: true,
      text: truncate(asString(event.error) || asString(event.rejection_reason)),
    };
  }
  if (kind === "ConversationErrorEvent") {
    return {
      ...base,
      code: asString(event.code),
      text: truncate(asString(event.detail)),
    };
  }
  return base;
}
