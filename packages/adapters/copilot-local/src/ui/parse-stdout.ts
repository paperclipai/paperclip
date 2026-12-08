import type { TranscriptEntry } from "@paperclipai/adapter-utils";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

function describeResult(event: Record<string, unknown>): string {
  const sessionId = asString(event.sessionId).trim();
  const premiumRequests = asRecord(event.usage)?.premiumRequests;
  const parts: string[] = [];
  if (sessionId) parts.push(`session: ${sessionId}`);
  if (typeof premiumRequests === "number") {
    parts.push(`${premiumRequests} premium request${premiumRequests === 1 ? "" : "s"} so far`);
  }
  return parts.join(" · ");
}

export function parseCopilotStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const event = parseJsonRecord(line);
  const type = asString(event?.type);
  if (!event || !type) return [{ kind: "stdout", ts, text: line }];
  const data = asRecord(event.data) ?? {};

  switch (type) {
    case "session.start":
      return [
        { kind: "init", ts, model: asString(data.selectedModel) || "unknown", sessionId: asString(data.sessionId) },
      ];
    case "assistant.message": {
      const text = asString(data.content).trim();
      return text ? [{ kind: "assistant", ts, text }] : [];
    }
    case "assistant.reasoning": {
      const text = asString(data.content).trim();
      return text ? [{ kind: "thinking", ts, text }] : [];
    }
    case "session.auto_mode_resolved": {
      const model = asString(data.chosenModel).trim();
      if (!model) return [];
      const reason = asString(data.selectionReason).trim();
      return [{ kind: "system", ts, text: reason ? `Auto mode chose ${model}: ${reason}` : `Auto mode chose ${model}` }];
    }
    case "tool.execution_start":
      return [
        {
          kind: "tool_call",
          ts,
          name: asString(data.toolName) || "tool",
          input: data.arguments ?? {},
          toolUseId: asString(data.toolCallId) || undefined,
        },
      ];
    case "tool.execution_complete":
      return [
        {
          kind: "tool_result",
          ts,
          toolUseId: asString(data.toolCallId) || "tool_result",
          content: asString(asRecord(data.result)?.content) || asString(asRecord(data.error)?.message),
          isError: data.success === false,
        },
      ];
    case "session.error":
      return [{ kind: "stderr", ts, text: asString(data.message).trim() || "Copilot error" }];
    case "result": {
      const text = describeResult(event);
      return text ? [{ kind: "system", ts, text }] : [];
    }
    default:
      return [];
  }
}
