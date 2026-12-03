import type { TranscriptEntry } from "@paperclipai/adapter-utils";

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const record = asRecord(part);
        return record ? asString(record.text, "") : "";
      })
      .join("");
  }
  const record = asRecord(content);
  return record ? asString(record.text, "") : "";
}

/**
 * Parse one AtomCode `--output-format jsonl` line into transcript entries.
 *
 * Message and reasoning text arrive as deltas, so they are tagged `delta: true`
 * and the viewer coalesces them. Tool calls pair by the event `id`.
 */
export function parseAtomCodeStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  const parsed = asRecord(safeJsonParse(trimmed));
  if (!parsed) return [{ kind: "stdout", ts, text: trimmed }];

  switch (asString(parsed.type)) {
    case "run.started": {
      const sessionId = asString(parsed.session_id, "");
      const model = asString(parsed.model, "");
      if (!sessionId && !model) return [];
      return [{ kind: "init", ts, model, sessionId }];
    }
    case "reasoning.delta": {
      const text = asString(parsed.text, "");
      return text ? [{ kind: "thinking", ts, text, delta: true }] : [];
    }
    case "message.delta": {
      const text = asString(parsed.text, "");
      return text ? [{ kind: "assistant", ts, text, delta: true }] : [];
    }
    case "tool.started": {
      const toolUseId = asString(parsed.id, "");
      const name = asString(parsed.name, "tool");
      return [
        {
          kind: "tool_call",
          ts,
          name,
          input: parsed.arguments ?? {},
          ...(toolUseId ? { toolUseId } : {}),
        },
      ];
    }
    case "tool.completed": {
      const toolUseId = asString(parsed.id, "");
      const content = textOf(parsed.content);
      return [
        {
          kind: "tool_result",
          ts,
          toolUseId,
          content,
          isError: parsed.is_error === true,
        },
      ];
    }
    case "turn.completed": {
      return [
        {
          kind: "result",
          ts,
          text: asString(parsed.stop_reason, "Run completed"),
          inputTokens: asNumber(parsed.prompt_tokens),
          outputTokens: asNumber(parsed.completion_tokens),
          cachedTokens: asNumber(parsed.cached_tokens),
          costUsd: 0,
          subtype: "end",
          isError: asNumber(parsed.exit_code, 0) !== 0,
          errors: [],
        },
      ];
    }
    // `usage` is accounted by the server from the run's usage summary; it has
    // no transcript representation of its own.
    case "usage":
      return [];
    default:
      return [];
  }
}
