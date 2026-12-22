export interface VibeUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface VibeExportSummary {
  schemaVersion: number | null;
  exitCode: number | null;
  sessionId: string | null;
  usage: VibeUsageSummary | null;
  costUsd: number | null;
  costValid: boolean;
  outcome: string | null;
  stopReason: string | null;
  error: { message: string; code: string | null } | null;
  errorValid: boolean;
  hasSubagents: boolean;
  subagentsValid: boolean;
}

function asNonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseUsage(value: unknown): VibeUsageSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const inputTokens = asNonNegativeInteger(record.input_tokens);
  const outputTokens = asNonNegativeInteger(record.output_tokens);
  const cachedInputTokens = asNonNegativeInteger(record.cached_input_tokens);
  if (inputTokens === null || outputTokens === null || cachedInputTokens === null || cachedInputTokens > inputTokens) return null;
  return { inputTokens: inputTokens - cachedInputTokens, outputTokens, cachedInputTokens };
}

export function parseVibeExport(raw: string): VibeExportSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const rawCost = record.cost_usd;
  const costValid = rawCost === undefined || rawCost === null ||
    (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0);
  const errorRecord = typeof record.error === "object" && record.error !== null && !Array.isArray(record.error)
    ? record.error as Record<string, unknown>
    : null;
  const errorMessage = asNonEmptyString(errorRecord?.message);
  const errorCode = asNonEmptyString(errorRecord?.code);
  const errorCodeValid = errorRecord?.code === undefined || errorRecord?.code === null || typeof errorRecord.code === "string";
  const errorValid = record.error === undefined || record.error === null || Boolean(errorRecord && errorMessage && errorCodeValid);
  const subagentsValid = record.subagents === undefined || record.subagents === null || Array.isArray(record.subagents);
  return {
    schemaVersion: asNonNegativeInteger(record.schema_version),
    exitCode: asNonNegativeInteger(record.exit_code),
    sessionId: asNonEmptyString(record.session_id),
    usage: parseUsage(record.usage),
    costUsd: typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null,
    costValid,
    outcome: asNonEmptyString(record.outcome),
    stopReason: asNonEmptyString(record.stop_reason),
    error: errorMessage ? { message: errorMessage, code: errorCode } : null,
    errorValid,
    hasSubagents: Array.isArray(record.subagents)
      ? record.subagents.length > 0
      : record.subagents !== undefined && record.subagents !== null,
    subagentsValid,
  };
}

export interface VibeStreamState {
  sessionId: string | null;
  lastAssistantText: string | null;
  approvalsDenied: number;
}

export interface VibeStreamEntry {
  kind: "assistant" | "tool" | "system" | "raw";
  text: string;
  toolName?: string;
  isError?: boolean;
}

const TOOL_OUTPUT_EXCERPT_CHARS = 2000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    const record = asRecord(block);
    if (record && record.type === "text" && typeof record.text === "string") return record.text;
  }
  return null;
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function excerpt(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > TOOL_OUTPUT_EXCERPT_CHARS
    ? `${trimmed.slice(0, TOOL_OUTPUT_EXCERPT_CHARS)}… (${trimmed.length} chars, truncated)`
    : trimmed;
}

function effectOutputText(state: Record<string, unknown> | null): string {
  if (!state) return "";
  if (typeof state.outputText === "string") return state.outputText;
  const output = asRecord(state.output);
  const content = output?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => asRecord(block))
    .filter(
      (block): block is Record<string, unknown> =>
        block !== null && block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text as string)
    .join("\n");
}

export function createVibeStreamParser(): {
  state: VibeStreamState;
  parseLine: (line: string) => VibeStreamEntry[];
} {
  const state: VibeStreamState = { sessionId: null, lastAssistantText: null, approvalsDenied: 0 };
  const emittedEffects = new Set<string>();

  return {
    state,
    parseLine(line: string) {
      const trimmed = line.trim();
      if (trimmed.length === 0) return [];
      let entry: Record<string, unknown>;
      try {
        entry = asRecord(JSON.parse(trimmed)) ?? {};
      } catch {
        return [{ kind: "raw" as const, text: line }];
      }

      const sessionId = asNonEmptyString(entry.sessionId);
      if (sessionId) state.sessionId = sessionId;

      if (entry.type === "message") {
        if (entry.role === "assistant") {
          const text = firstText(entry.content);
          if (text !== null) {
            state.lastAssistantText = text;
            return [{ kind: "assistant" as const, text }];
          }
        }
        return [];
      }

      if (entry.type === "callback") {
        const detail = asRecord(entry.detail);
        if (detail?.kind !== "approval") return [];
        const output = asRecord(asRecord(entry.state)?.output);
        const decision = output?.decision;
        const denied = decision === "deny" || asRecord(decision)?.type === "deny";
        if (!denied) return [];
        state.approvalsDenied += 1;
        const effect = asRecord(detail.effect);
        const toolName = typeof effect?.toolName === "string" ? effect.toolName : "a tool";
        return [
          {
            kind: "system" as const,
            text: `[paperclip] ${toolName} needed approval and was denied (headless runs cannot prompt; raise the approvalPolicy to allow it).`,
          },
        ];
      }

      if (entry.type === "effect") {
        const id = typeof entry.id === "string" ? entry.id : "";
        if (id.length === 0 || emittedEffects.has(id)) return [];
        const effectState = asRecord(entry.state);
        const status = effectState?.status;
        if (status !== "completed" && status !== "failed") return [];
        emittedEffects.add(id);
        const detail = asRecord(entry.detail);
        const stateDisplay = asRecord(effectState?.display);
        const detailDisplay = asRecord(detail?.display);
        const headline = singleLine(
          typeof stateDisplay?.message === "string" && stateDisplay.message.trim().length > 0
            ? stateDisplay.message
            : typeof detailDisplay?.summary === "string" && detailDisplay.summary.trim().length > 0
              ? detailDisplay.summary
              : typeof entry.title === "string"
                ? entry.title
                : "tool",
        );
        if (status === "failed") {
          const error = asRecord(effectState?.error);
          const message =
            typeof error?.message === "string" ? singleLine(error.message) : "tool call failed";
          return [
            {
              kind: "tool" as const,
              text: `[tool] ${headline} — FAILED: ${message}`,
              toolName: typeof detail?.toolName === "string" ? detail.toolName : undefined,
              isError: true,
            },
          ];
        }
        const out = excerpt(effectOutputText(effectState));
        const toolName = typeof detail?.toolName === "string" ? detail.toolName : undefined;
        return out.length > 0
          ? [
              { kind: "tool" as const, text: `[tool] ${headline}`, toolName, isError: false },
              { kind: "tool" as const, text: out, toolName, isError: false },
            ]
          : [{ kind: "tool" as const, text: `[tool] ${headline}`, toolName, isError: false }];
      }

      return [];
    },
  };
}

const UNKNOWN_SESSION_PATTERNS = [
  /unknown session/i,
  /session\s+\S+\s+not found/i,
  /session not found/i,
  /no session (found|with|matching)/i,
  /cannot resume/i,
  /could not resume/i,
  /failed to (load|resume|find|open) (the )?session/i,
  /resume(ing)? (the )?session (failed|error)/i,
];

export function isVibeUnknownSessionError(summary: VibeExportSummary | null, stderr: string): boolean {
  const structuredMessage = summary?.error?.message ?? "";
  const structuredEvidence = Boolean(
    summary?.schemaVersion === 1 &&
    summary.exitCode !== null &&
    summary.exitCode !== 0 &&
    (summary.outcome === "usage_error" || summary.outcome === "config_error") &&
    summary.errorValid &&
    UNKNOWN_SESSION_PATTERNS.some((pattern) => pattern.test(structuredMessage)),
  );
  const stderrEvidence = stderr.split(/\r?\n/).some((line) =>
    /^\s*Error:\s*/.test(line) && UNKNOWN_SESSION_PATTERNS.some((pattern) => pattern.test(line)),
  );
  return structuredEvidence || stderrEvidence;
}
