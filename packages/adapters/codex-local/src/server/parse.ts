import {
  asString,
  parseObject,
  parseJson,
} from "@paperclipai/adapter-utils/server-utils";

const CODEX_TRANSIENT_UPSTREAM_RE =
  /(?:we(?:'|’)re\s+currently\s+experiencing\s+high\s+demand|temporary\s+errors|rate[-\s]?limit(?:ed)?|too\s+many\s+requests|\b429\b|server\s+overloaded|service\s+unavailable|try\s+again\s+later)/i;
const CODEX_REMOTE_COMPACTION_RE = /remote\s+compact\s+task/i;
const CODEX_USAGE_LIMIT_RE =
  /you(?:'|’)ve hit your usage limit for .+\.\s+switch to another model now,\s+or try again at\s+([^.!\n]+)(?:[.!]|\n|$)/i;
const CODEX_USAGE_LIMIT_DATED_RE =
  /you(?:'|’)ve hit your usage limit\b[^\n]*?\btry again at\s+([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\b/i;
const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];
// Subscription plans (for example ChatGPT Plus) get a different wording with
// no model name and no "switch to another model" clause: "You've hit your
// usage limit. Upgrade to Pro (...), visit ... to purchase more credits or
// try again at 8:13 PM." The reset clock in this wording is also printed in
// the host's local time, so it goes through the same parseLocalClockTime
// path as the model wording.
const CODEX_USAGE_LIMIT_SUBSCRIPTION_RE =
  /you(?:'|’)ve hit your usage limit\.[^\n]*?\btry again at\s+([^.!\n]+)(?:[.!]|\n|$)/i;
const MAX_DATED_RETRY_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const CODEX_PROVIDER_QUOTA_RE =
  /(?:you(?:'|’)ve hit your usage limit|usage limit|model (?:is )?at capacity|at capacity for this model|capacity limit)/i;
const CODEX_REFRESH_TOKEN_REUSED_RE =
  /(?:refresh[_\s-]?token[_\s-]?reused|refresh token (?:has )?already been used|token reuse detected)/i;
const CODEX_REFRESH_TOKEN_EXPIRED_RE =
  /(?:refresh[_\s-]?token[_\s-]?expired|refresh token (?:has )?expired|expired refresh token)/i;
const CODEX_REFRESH_TOKEN_INVALIDATED_RE =
  /(?:refresh[_\s-]?token[_\s-]?(?:invalidated|revoked|invalid)|refresh token (?:has been )?(?:invalidated|revoked|invalid)|invalid refresh token|missing bearer)/i;
const CODEX_OAUTH_INVALID_GRANT_RE = /\binvalid_grant\b/i;
const CODEX_CONTEXTUAL_REFRESH_AUTH_INVALIDATED_RE =
  /(?:(?:oauth|refresh|access[_\s-]?token|bearer|credential).{0,80}(?:\b401\b|unauthori[sz]ed|\binvalid[\s-]grant\b)|(?:\b401\b|unauthori[sz]ed|\binvalid[\s-]grant\b).{0,80}(?:oauth|refresh|access[_\s-]?token|bearer|credential))/i;

export type CodexAuthRefreshFailureClass =
  | "refresh_token_reused"
  | "refresh_token_expired"
  | "refresh_token_invalidated";

export function parseCodexJsonl(stdout: string) {
  return createCodexJsonlParser()(stdout);
}

/** Consume complete JSONL records once, retaining protocol accounting state. */
export function createCodexJsonlParser() {
  let sessionId: string | null = null;
  let finalMessage: string | null = null;
  let errorMessage: string | null = null;
  let sawProtocolEvent = false;
  let sawProtocolTerminalEvent = false;
  let usageReported = false;
  let usageComplete = false;
  const usage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
  };

  return (stdout: string) => {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      const event = parseJson(line);
      if (!event) continue;

      const type = asString(event.type, "");
      if (type) sawProtocolEvent = true;
      if (type === "error" || type === "turn.completed" || type === "turn.failed") {
        sawProtocolTerminalEvent = true;
        const reported = parseObject(event.usage);
        const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
        const cached = reported.cached_input_tokens ?? 0;
        usageComplete = validCount(reported.input_tokens) && validCount(reported.output_tokens)
          && validCount(cached) && cached <= reported.input_tokens;
        if (usageComplete) {
          usage.inputTokens = reported.input_tokens as number;
          usage.cachedInputTokens = cached as number;
          usage.outputTokens = reported.output_tokens as number;
          usageReported = true;
        }
      }
      if (type === "turn.started") usageComplete = false;
      if (type === "thread.started") {
        sessionId = asString(event.thread_id, sessionId ?? "") || sessionId;
        continue;
      }

      if (type === "error") {
        const msg = asString(event.message, "").trim();
        if (msg) errorMessage = msg;
        continue;
      }

      if (type === "item.completed") {
        const item = parseObject(event.item);
        if (asString(item.type, "") === "agent_message") {
          const text = asString(item.text, "");
          if (text) finalMessage = text;
        }
        continue;
      }

      if (type === "turn.failed") {
        const err = parseObject(event.error);
        const msg = asString(err.message, "").trim();
        if (msg) errorMessage = msg;
      }
    }

    return {
      sessionId,
      summary: finalMessage?.trim() ?? "",
      // Codex includes cache hits in input_tokens; Paperclip stores them separately.
      usage: { ...usage, inputTokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens) },
      usageBasis: "per_run" as const,
      errorMessage,
      sawProtocolEvent,
      sawProtocolTerminalEvent,
      usageReported,
      usageComplete,
    };
  };
}

/**
 * Structural crash detection: the codex CLI can only report an agent-level
 * failure through the JSONL protocol (an `error` event, `turn.failed`, or a
 * finished `turn.completed` followed by a nonzero exit). A nonzero exit after
 * the protocol stream started but before any terminal event means the process
 * died out from under the agent (MCP transport crash, worker panic, killed
 * tool server) — retriable infrastructure, not agent behavior. This
 * deliberately does not match error text: transport failure strings vary, and
 * stdout/stderr can quote agent output that merely discusses network errors.
 */
export function isCodexHarnessCrash(input: {
  exitCode: number | null;
  sawProtocolEvent: boolean;
  sawProtocolTerminalEvent: boolean;
}): boolean {
  if ((input.exitCode ?? 0) === 0) return false;
  return input.sawProtocolEvent && !input.sawProtocolTerminalEvent;
}

export function isCodexUnknownSessionError(stdout: string, stderr: string): boolean {
  const haystack = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  return /unknown (session|thread)|session .* not found|thread .* not found|conversation .* not found|missing rollout path for thread|state db missing rollout path|state db returned stale rollout path|no rollout found for thread id/i.test(
    haystack,
  );
}

function buildCodexErrorHaystack(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): string {
  return [
    input.errorMessage ?? "",
    input.stdout ?? "",
    input.stderr ?? "",
  ]
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

export function classifyCodexAuthRefreshFailure(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): CodexAuthRefreshFailureClass | null {
  // JSONL items contain untrusted agent text and command output. A source-code
  // review may quote an application error such as "expired refresh token";
  // treating that as a provider failure would revoke a healthy shared account.
  // Use only the last protocol error, plus process diagnostics. Retain plain
  // stdout support for CLI failures that occur before the protocol starts.
  const parsed = parseCodexJsonl(input.stdout ?? "");
  const haystack = buildCodexErrorHaystack({
    ...input,
    stdout: parsed.sawProtocolEvent ? parsed.errorMessage : input.stdout,
  });

  if (CODEX_REFRESH_TOKEN_REUSED_RE.test(haystack)) return "refresh_token_reused";
  if (CODEX_REFRESH_TOKEN_EXPIRED_RE.test(haystack)) return "refresh_token_expired";
  if (CODEX_REFRESH_TOKEN_INVALIDATED_RE.test(haystack)) return "refresh_token_invalidated";
  if (CODEX_OAUTH_INVALID_GRANT_RE.test(haystack)) return "refresh_token_invalidated";
  if (CODEX_CONTEXTUAL_REFRESH_AUTH_INVALIDATED_RE.test(haystack)) return "refresh_token_invalidated";
  return null;
}

function readTimeZoneParts(date: Date, timeZone: string) {
  const values = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    year: Number.parseInt(values.get("year") ?? "", 10),
    month: Number.parseInt(values.get("month") ?? "", 10),
    day: Number.parseInt(values.get("day") ?? "", 10),
    hour: Number.parseInt(values.get("hour") ?? "", 10),
    minute: Number.parseInt(values.get("minute") ?? "", 10),
  };
}

function normalizeResetTimeZone(timeZoneHint: string | null | undefined): string | null {
  const normalized = timeZoneHint?.trim();
  if (!normalized) return null;
  if (/^(?:utc|gmt)$/i.test(normalized)) return "UTC";

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(new Date(0));
    return normalized;
  } catch {
    return null;
  }
}

function dateFromTimeZoneWallClock(input: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  timeZone: string;
}): Date | null {
  let candidate = new Date(Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0));
  const targetUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = readTimeZoneParts(candidate, input.timeZone);
    const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
    const offsetMs = targetUtc - actualUtc;
    if (offsetMs === 0) break;
    candidate = new Date(candidate.getTime() + offsetMs);
  }

  const verified = readTimeZoneParts(candidate, input.timeZone);
  if (
    verified.year !== input.year ||
    verified.month !== input.month ||
    verified.day !== input.day ||
    verified.hour !== input.hour ||
    verified.minute !== input.minute
  ) {
    return null;
  }

  return candidate;
}

function nextClockTimeInTimeZone(input: {
  now: Date;
  hour: number;
  minute: number;
  timeZoneHint: string;
}): Date | null {
  const timeZone = normalizeResetTimeZone(input.timeZoneHint);
  if (!timeZone) return null;

  const nowParts = readTimeZoneParts(input.now, timeZone);
  let retryAt = dateFromTimeZoneWallClock({
    year: nowParts.year,
    month: nowParts.month,
    day: nowParts.day,
    hour: input.hour,
    minute: input.minute,
    timeZone,
  });
  if (!retryAt) return null;

  if (retryAt.getTime() <= input.now.getTime()) {
    const nextDay = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1, 0, 0, 0, 0));
    retryAt = dateFromTimeZoneWallClock({
      year: nextDay.getUTCFullYear(),
      month: nextDay.getUTCMonth() + 1,
      day: nextDay.getUTCDate(),
      hour: input.hour,
      minute: input.minute,
      timeZone,
    });
  }

  return retryAt;
}

function parseLocalClockTime(clockText: string, now: Date): Date | null {
  const normalized = clockText.trim();
  const match = normalized.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?(?:\s*\(([^)]+)\)|\s+([A-Z]{2,5}))?$/i);
  if (!match) return null;

  const hour12 = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour24 = hour12 % 12;
  if ((match[3] ?? "").toLowerCase() === "p") hour24 += 12;

  const timeZoneHint = match[4] ?? match[5];
  if (timeZoneHint) {
    const explicitRetryAt = nextClockTimeInTimeZone({
      now,
      hour: hour24,
      minute,
      timeZoneHint,
    });
    if (explicitRetryAt) return explicitRetryAt;
  }

  const retryAt = new Date(now);
  retryAt.setHours(hour24, minute, 0, 0);
  if (retryAt.getTime() <= now.getTime()) {
    retryAt.setDate(retryAt.getDate() + 1);
  }
  return retryAt;
}

function buildCodexStdoutErrorHaystack(stdout: string | null | undefined): string {
  const lines: string[] = [];
  for (const rawLine of (stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = parseJson(line);
    if (!event) {
      lines.push(line);
      continue;
    }
    const type = asString(event.type, "");
    if (type === "error") {
      const message = asString(event.message, "").trim();
      if (message) lines.push(message);
      continue;
    }
    if (type === "turn.failed") {
      const error = parseObject(event.error);
      const message = asString(error.message, "").trim();
      if (message) lines.push(message);
      continue;
    }
    // Other JSONL records are protocol bookkeeping. Item text is tool or
    // agent output, which may quote a quota message from elsewhere; it must
    // not choose the retry time.
  }
  return lines.join("\n");
}

function extractCodexRetryFromText(text: string, now: Date): Date | null {
  const normalized = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  if (!normalized) return null;
  const datedMatch = normalized.match(CODEX_USAGE_LIMIT_DATED_RE);
  if (datedMatch) return parseLocalDateTime(datedMatch, now);
  const usageLimitMatch =
    normalized.match(CODEX_USAGE_LIMIT_RE) ??
    normalized.match(CODEX_USAGE_LIMIT_SUBSCRIPTION_RE);
  if (!usageLimitMatch) return null;
  return parseLocalClockTime(usageLimitMatch[1] ?? "", now);
}

export function extractCodexRetryNotBefore(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}, now = new Date()): Date | null {
  // The current provider error wins over anything quoted in the stream: a
  // tool or agent can repeat an older dated quota message, which must not
  // postpone the real clock-only reset. Protocol stdout is only a fallback,
  // and item text (tool/agent output) is excluded from it.
  for (const text of [
    input.errorMessage,
    input.stderr,
    buildCodexStdoutErrorHaystack(input.stdout),
  ]) {
    const retryAt = extractCodexRetryFromText(text ?? "", now);
    if (retryAt) return retryAt;
  }
  return null;
}

function parseLocalDateTime(match: RegExpMatchArray, now: Date): Date | null {
  const monthText = (match[1] ?? "").toLowerCase();
  const month = MONTH_NAMES.findIndex((name) =>
    monthText === name || monthText === name.slice(0, 3) || (name === "september" && monthText === "sept"),
  );
  const day = Number.parseInt(match[2] ?? "", 10);
  const year = Number.parseInt(match[3] ?? "", 10);
  const hour12 = Number.parseInt(match[4] ?? "", 10);
  const minute = Number.parseInt(match[5] ?? "0", 10);
  if (month < 0 || day < 1 || day > 31 || hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour24 = (hour12 % 12) + ((match[6] ?? "").toLowerCase() === "p" ? 12 : 0);
  const retryAt = new Date(year, month, day, hour24, minute, 0, 0);
  if (
    retryAt.getFullYear() !== year ||
    retryAt.getMonth() !== month ||
    retryAt.getDate() !== day ||
    retryAt.getHours() !== hour24 ||
    retryAt.getMinutes() !== minute
  ) return null;
  const aheadMs = retryAt.getTime() - now.getTime();
  if (aheadMs <= 0 || aheadMs > MAX_DATED_RETRY_WINDOW_MS) return null;
  return retryAt;
}

export function isCodexTransientUpstreamError(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const haystack = buildCodexErrorHaystack(input);

  if (isCodexProviderQuotaError(input)) return false;
  if (!CODEX_TRANSIENT_UPSTREAM_RE.test(haystack)) return false;
  // Keep automatic retries scoped to the observed remote-compaction/high-demand
  // failure shape.
  return CODEX_REMOTE_COMPACTION_RE.test(haystack) || /high\s+demand|temporary\s+errors/i.test(haystack);
}

export function isCodexProviderQuotaError(input: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): boolean {
  const haystack = buildCodexErrorHaystack(input);
  return CODEX_PROVIDER_QUOTA_RE.test(haystack) || extractCodexRetryNotBefore(input) != null;
}
