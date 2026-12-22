import type { TranscriptEntry } from "@paperclipai/adapter-utils";

const EVENT_PREFIX = "[openhands:event] ";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseEvent(line: string): Record<string, unknown> | null {
  const start = line.indexOf(EVENT_PREFIX);
  if (start === -1) return null;
  try {
    return asRecord(JSON.parse(line.slice(start + EVENT_PREFIX.length)));
  } catch {
    return null;
  }
}

export function parseOpenHandsStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  const event = parseEvent(trimmed);
  if (!event) return [{ kind: "stdout", ts, text: trimmed }];
  const kind = asString(event.kind);
  const toolUseId = asString(event.toolCallId) || asString(event.id);

  if (kind === "PaperclipInit") {
    return [{ kind: "init", ts, model: asString(event.model), sessionId: asString(event.conversationId) }];
  }
  if (kind === "PaperclipResult") {
    const status = asString(event.status);
    return [{
      kind: "result",
      ts,
      text: asString(event.text),
      inputTokens: asNumber(event.inputTokens),
      outputTokens: asNumber(event.outputTokens),
      cachedTokens: asNumber(event.cachedTokens),
      costUsd: asNumber(event.costUsd),
      subtype: status || "unknown",
      isError: status !== "finished" && status !== "idle",
      errors: [],
    }];
  }
  if (kind === "MessageEvent") {
    const text = asString(event.text);
    if (!text) return [];
    return event.source === "user" ? [{ kind: "user", ts, text }] : [{ kind: "assistant", ts, text }];
  }
  if (kind === "ActionEvent") {
    const entries: TranscriptEntry[] = [];
    const thinking = asString(event.reasoning) || asString(event.thought);
    if (thinking) entries.push({ kind: "thinking", ts, text: thinking });
    entries.push({
      kind: "tool_call",
      ts,
      name: asString(event.toolName) || "tool",
      input: event.action ?? {},
      ...(toolUseId ? { toolUseId } : {}),
    });
    return entries;
  }
  if (kind === "ObservationEvent" || kind === "AgentErrorEvent" || kind === "UserRejectObservation") {
    const toolName = asString(event.toolName);
    return [{
      kind: "tool_result",
      ts,
      toolUseId,
      ...(toolName ? { toolName } : {}),
      content: asString(event.text),
      isError: event.isError === true,
    }];
  }
  if (kind === "ConversationErrorEvent") {
    const code = asString(event.code);
    const text = asString(event.text);
    return [{ kind: "stderr", ts, text: code ? `${code}: ${text}` : text || "OpenHands conversation error" }];
  }
  if (kind === "PauseEvent") {
    return [{ kind: "system", ts, text: "OpenHands conversation paused" }];
  }
  if (kind === "InterruptEvent") {
    return [{ kind: "system", ts, text: "OpenHands run interrupted" }];
  }
  if (kind === "Condensation" || kind === "CondensationSummaryEvent") {
    return [{ kind: "system", ts, text: "OpenHands condensed the conversation context" }];
  }
  return [{ kind: "system", ts, text: `OpenHands event: ${kind || "unknown"}` }];
}
