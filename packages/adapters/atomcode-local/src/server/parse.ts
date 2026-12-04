import { asString, parseJson } from "@paperclipai/adapter-utils/server-utils";

/**
 * AtomCode's `--output-format jsonl` stream, one JSON object per line.
 *
 * Verified event types (AtomCode 5.2.10):
 *   run.started    { session_id, provider, model }
 *   reasoning.delta{ text }
 *   message.delta  { text }
 *   tool.started   { id, name, arguments }
 *   tool.completed { id, content, is_error }
 *   usage          { prompt_tokens, completion_tokens, cached_tokens, ... }
 *   turn.completed { exit_code, stop_reason, total_tokens, ... }
 */

interface ParsedAtomCodeOutput {
  sessionId: string | null;
  provider: string | null;
  model: string | null;
  messages: string[];
  errors: string[];
  toolCalls: Array<{
    toolUseId: string;
    toolName: string;
    args: unknown;
    result: string | null;
    isError: boolean;
  }>;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
  };
  sawTurnCompleted: boolean;
  exitCode: number | null;
  /** `turn.completed` accounting when present; it is the run's own total. */
  turnTotalTokens: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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

export function parseAtomCodeJsonl(stdout: string): ParsedAtomCodeOutput {
  const parser = createAtomCodeJsonlParser();
  parser.feed(stdout);
  return parser.finish();
}

/**
 * Consume JSONL records as they stream in, retaining accounting state.
 *
 * `feed` buffers a trailing partial line so a record split across stream
 * chunks is not lost; `finish` flushes whatever remains (a final record
 * without a trailing newline). The process stdout buffer only retains the
 * last 4 MiB, so long turns must be parsed incrementally to keep the
 * `run.started` record — and the session id it carries.
 */
export function createAtomCodeJsonlParser() {
  const result: ParsedAtomCodeOutput = {
    sessionId: null,
    provider: null,
    model: null,
    messages: [],
    errors: [],
    toolCalls: [],
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    sawTurnCompleted: false,
    exitCode: null,
    turnTotalTokens: null,
  };

  const openTools = new Map<string, { toolUseId: string; toolName: string; args: unknown; result: string | null; isError: boolean }>();

  let pending = "";

  const processText = (text: string): ParsedAtomCodeOutput => {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      const event = asRecord(parseJson(line));
      if (!event) continue;

      switch (asString(event.type, "")) {
        case "run.started": {
          const sessionId = asString(event.session_id, "").trim();
          if (sessionId) result.sessionId = sessionId;
          const provider = asString(event.provider, "").trim();
          if (provider) result.provider = provider;
          const model = asString(event.model, "").trim();
          if (model) result.model = model;
          break;
        }
        case "message.delta": {
          const text = asString(event.text, "");
          if (text) result.messages.push(text);
          break;
        }
        case "tool.started": {
          const toolUseId = asString(event.id, "");
          if (!toolUseId) break;
          const call = {
            toolUseId,
            toolName: asString(event.name, "tool"),
            args: event.arguments ?? {},
            result: null as string | null,
            isError: false,
          };
          openTools.set(toolUseId, call);
          result.toolCalls.push(call);
          break;
        }
        case "tool.completed": {
          const call = openTools.get(asString(event.id, ""));
          if (!call) break;
          call.result = textOf(event.content);
          call.isError = event.is_error === true;
          openTools.delete(call.toolUseId);
          break;
        }
        case "usage": {
          // A run can report usage per round; the run total is the sum.
          result.usage.inputTokens += asNumber(event.prompt_tokens);
          result.usage.outputTokens += asNumber(event.completion_tokens);
          result.usage.cachedInputTokens += asNumber(event.cached_tokens);
          break;
        }
        case "turn.completed": {
          result.sawTurnCompleted = true;
          const exitCode = event.exit_code;
          result.exitCode = typeof exitCode === "number" ? exitCode : null;
          result.turnTotalTokens = asNumber(event.total_tokens, 0) || null;
          // `turn.completed` restates the run totals; trust it over the
          // per-round sum when the two disagree.
          const promptTokens = asNumber(event.prompt_tokens, -1);
          const completionTokens = asNumber(event.completion_tokens, -1);
          if (promptTokens >= 0) result.usage.inputTokens = promptTokens;
          if (completionTokens >= 0) result.usage.outputTokens = completionTokens;
          const cachedTokens = asNumber(event.cached_tokens, -1);
          if (cachedTokens >= 0) result.usage.cachedInputTokens = cachedTokens;
          const stopReason = asString(event.stop_reason, "");
          if (asNumber(event.exit_code, 0) !== 0 && stopReason) result.errors.push(stopReason);
          break;
        }
        default:
          break;
      }
    }
    return result;
  };

  return {
    feed(chunk: string): ParsedAtomCodeOutput {
      if (!chunk) return result;
      pending += chunk;
      const cut = pending.lastIndexOf("\n");
      if (cut === -1) return result;
      const complete = pending.slice(0, cut + 1);
      pending = pending.slice(cut + 1);
      return processText(complete);
    },
    finish(): ParsedAtomCodeOutput {
      const remainder = pending;
      pending = "";
      return remainder.trim() ? processText(remainder) : result;
    },
  };
}

const ATOMCODE_AUTH_REQUIRED_RE =
  /(?:not\s+logged\s+in|login\s+required|unauthori[sz]ed|invalid\s+api\s*key|authentication\s+failed|no\s+provider\s+configured)/i;

export function isAtomCodeAuthRequired(text: string): boolean {
  return ATOMCODE_AUTH_REQUIRED_RE.test(text);
}

export function describeAtomCodeFailure(stdout: string, stderr: string): string | null {
  const parsed = parseAtomCodeJsonl(stdout);
  const fromEvents = parsed.errors.join("; ").trim();
  if (fromEvents) return fromEvents;
  const firstStderr = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstStderr ?? null;
}

export type { ParsedAtomCodeOutput };
