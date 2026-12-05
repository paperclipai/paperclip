import { asNumber, asString, parseJson, parseObject } from "@paperclipai/adapter-utils/server-utils";
import { applyTurnBoundary, createTurnBoundaryState } from "../shared/turn-boundary.js";

export interface ParsedGrokJsonl {
  sessionId: string | null;
  summary: string;
  thought: string;
  errorMessage: string | null;
  stopReason: string | null;
  requestId: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number | null;
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = parseObject(value);
  const message =
    asString(rec.message, "").trim() ||
    asString(rec.error, "").trim() ||
    asString(rec.detail, "").trim() ||
    asString(rec.code, "").trim();
  if (message) return message;
  try {
    return JSON.stringify(rec);
  } catch {
    return "";
  }
}

export function parseGrokJsonl(stdout: string): ParsedGrokJsonl {
  let sessionId: string | null = null;
  let stopReason: string | null = null;
  let requestId: string | null = null;
  let errorMessage: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let costUsd: number | null = null;
  const thoughtParts: string[] = [];
  const textParts: string[] = [];
  const thoughtBoundary = createTurnBoundaryState();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const event = parseJson(line);
    if (!event) continue;

    const type = asString(event.type, "").trim();
    if (type === "thought") {
      const text = asString(event.data, "");
      if (text) thoughtParts.push(applyTurnBoundary(thoughtBoundary, text));
      continue;
    }

    if (type === "text") {
      const text = asString(event.data, "");
      if (text) textParts.push(text);
      continue;
    }

    if (type === "end") {
      sessionId = asString(event.sessionId, "").trim() || sessionId;
      stopReason = asString(event.stopReason, "").trim() || stopReason;
      requestId = asString(event.requestId, "").trim() || requestId;
      const usage = parseObject(event.usage);
      inputTokens = asNumber(usage.input_tokens, inputTokens);
      outputTokens = asNumber(usage.output_tokens, outputTokens);
      cachedInputTokens = asNumber(usage.cache_read_input_tokens, cachedInputTokens);
      const totalCostUsd = event.total_cost_usd;
      if (typeof totalCostUsd === "number" && Number.isFinite(totalCostUsd)) {
        costUsd = totalCostUsd;
      }
      continue;
    }

    if (type === "error") {
      const text = errorText(event.error ?? event.message ?? event.detail ?? event.data).trim();
      if (text) errorMessage = text;
    }
  }

  return {
    sessionId,
    summary: textParts.join("").trim(),
    thought: thoughtParts.join("").trim(),
    errorMessage,
    stopReason,
    requestId,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    costUsd,
  };
}

const GROK_PROVIDER_QUOTA_RE =
  /(?:usage\s+balance\s+exhausted|status\s+402\b(?:\s+payment\s+required)?|["']?http_status["']?\s*:\s*402\b|\b402\s+payment\s+required\b|usage\s+limit\s+(?:reached|exceeded)|quota\s+(?:limit\s+)?exceeded|insufficient\s+(?:credits|balance)|out\s+of\s+credits)/i;

function readErrorHttpStatus(event: Record<string, unknown>): number | null {
  for (const record of [
    event,
    parseObject(event.error),
    parseObject(event.detail),
    parseObject(event.data),
  ]) {
    for (const candidate of [record.http_status, record.httpStatus, record.status]) {
      if (typeof candidate === "number" && Number.isInteger(candidate)) return candidate;
    }
  }
  return null;
}

export function isGrokUnknownSessionError(stdout: string, stderr: string): boolean {
  const haystack = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");

  return /unknown\s+session|session(?:\s+.*)?\s+not\s+found|resume\s+.*\s+not\s+found|invalid\s+session/i.test(haystack);
}

export function isGrokProviderQuotaError(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  for (const rawLine of (input.stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = parseJson(line);
    if (!event || asString(event.type, "").trim() !== "error") continue;
    if (readErrorHttpStatus(event) === 402) return true;
    const text = errorText(event.error ?? event.message ?? event.detail ?? event.data).trim();
    if (text && GROK_PROVIDER_QUOTA_RE.test(text)) return true;
  }

  const haystack = [input.errorMessage ?? "", input.stderr ?? ""]
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return GROK_PROVIDER_QUOTA_RE.test(haystack);
}
