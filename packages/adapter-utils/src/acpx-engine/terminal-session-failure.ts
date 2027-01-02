import { collectDiagnosticEnvironmentSecrets, redactDiagnosticText, REDACTED_COMMAND_TEXT_VALUE } from "../command-redaction.js";
import type { AdapterExecutionResult } from "../types.js";

export interface AcpxTerminalSessionFailure {
  category: string;
  title?: string;
  details?: string;
}

export interface AcpxTerminalSessionFailureDiagnostic extends AcpxTerminalSessionFailure {
  truncatedFields?: Array<"title" | "details">;
}

const CATEGORIES = new Set(["connection", "access", "limit", "service", "request", "unknown"]);

/** Inspect raw provider text before redaction can remove status codes or limits.
 * Only definition paths qualify: invalid call arguments and overloads remain
 * subject to their existing recovery contracts.
 */
export function classifyToolDefinitionFailure(
  failure: AcpxTerminalSessionFailure,
): Pick<AdapterExecutionResult, "errorCode" | "errorFamily"> | null {
  const text = `${failure.title ?? ""}\n${failure.details ?? ""}`;
  const definitionPath = /\btools(?:\.\d+|\[\d+\])(?:\.(?:function_declarations(?:\.\d+|\[\d+\])|function|custom))?\.(?:name|input_schema|parameters|description|type)\b/i;
  const validation = /at most|too long|max(?:imum)?[_ ]?length|invalid|not valid|must|should|schema|validation|unsupported|missing field/i;
  const namedDefinition = /(?:invalid|unsupported)\s+(?:tool|function)\s+(?:definition|schema|name)|invalid schema for (?:function|tool)/i;
  if ((definitionPath.test(text) && validation.test(text)) || namedDefinition.test(text)) {
    return { errorCode: "provider_tool_definition_invalid", errorFamily: "configuration" };
  }
  return null;
}
// Leave room under the server's 64 KiB run-log chunk limit even when every
// retained character needs JSON escaping. The transcript stores the text once.
const FIELD_LIMITS = { title: 4096, details: 24576 } as const;
const PUBLIC_BOOLEAN_ENV_KEYS = new Set([
  "OPENCODE_ALLOW_ALL_MODELS", "CLAUDE_CODE_USE_BEDROCK", "GOOGLE_GENAI_USE_GCA",
  "CI", "NO_COLOR", "FORCE_COLOR",
]);

function isPublicBooleanSetting(key: string, value: string): boolean {
  return PUBLIC_BOOLEAN_ENV_KEYS.has(key.toUpperCase()) && /^(?:0|1|true|false)$/i.test(value);
}

/** Keep provider diagnostics in the run, after redaction and before truncation. */
export function sanitizeTerminalSessionFailure(
  failure: AcpxTerminalSessionFailure,
  env: Record<string, string>,
  authToken?: string,
  configuredEnv: Record<string, unknown> = {},
): AcpxTerminalSessionFailureDiagnostic {
  const secrets = collectDiagnosticEnvironmentSecrets(env);
  // Configured values can be resolved secret_refs under arbitrary names (for
  // example DATABASE_URL). Key-name heuristics cannot establish they are public.
  for (const [key, value] of Object.entries(configuredEnv)) {
    if (typeof value === "string" && value && !isPublicBooleanSetting(key, value)) secrets.push(value);
  }
  if (authToken) secrets.push(authToken);
  const secretForms = [...new Set(secrets.flatMap((value) => {
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    // A malformed Unicode credential must not discard the entire diagnostic.
    try { forms.push(encodeURIComponent(value)); } catch { /* retain literal forms */ }
    return forms;
  }))].sort((a, b) => b.length - a.length);
  // Replace in one pass so a short value cannot modify a redaction marker
  // inserted for a longer value or cause repeated marker expansion.
  const secretPattern = secretForms.length > 0
    ? new RegExp(secretForms.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gu")
    : null;
  const diagnostic: AcpxTerminalSessionFailureDiagnostic = {
    category: CATEGORIES.has(failure.category) ? failure.category : "unknown",
  };
  for (const field of ["title", "details"] as const) {
    const raw = failure[field];
    if (typeof raw !== "string" || !raw.trim()) continue;
    let text = secretPattern ? raw.replace(secretPattern, () => REDACTED_COMMAND_TEXT_VALUE) : raw;
    text = redactDiagnosticText(text)
      // Keep line breaks and tabs for provider JSON and stack traces, but strip
      // terminal control sequences and characters PostgreSQL cannot store.
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
      .replace(/[\ud800-\udfff]/gu, "\ufffd")
      .trim();
    const limit = FIELD_LIMITS[field];
    if (text.length > limit) {
      (diagnostic.truncatedFields ??= []).push(field);
      // Do not split a UTF-16 surrogate pair into invalid JSONB text.
      const end = (text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
      text = `${text.slice(0, end)}\n[truncated: ${text.length - end} characters omitted]`;
    }
    if (text) diagnostic[field] = text;
  }
  return diagnostic;
}

export function formatTerminalSessionFailure(
  message: string | null,
  diagnostic: AcpxTerminalSessionFailureDiagnostic | null,
): string | null {
  if (!diagnostic) return message;
  return [...new Set([message, diagnostic.title, diagnostic.details].filter(Boolean))].join("\n");
}

/** Advertised on initialize so ACP agents report terminal failures as typed JetBrains AIR metadata. */
export function typedSessionFailureClientCapabilities(): Record<string, unknown> {
  return { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } } } };
}

/**
 * Read a typed terminal failure from the prompt response `_meta`, which ACPX
 * returns on the turn result. The agent still answers with a normal stop
 * reason, so the engine fails the turn itself.
 */
export function typedTerminalSessionFailure(meta: unknown): AcpxTerminalSessionFailure | null {
  const object = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const air = object(object(object(meta)?.jetbrains)?.air);
  if (!air || !Number.isInteger(air.version) || Number(air.version) < 1) return null;
  const failure = object(air.sessionFailure);
  if (!failure || failure.severity !== "error") return null;
  // Keep complete provider text; sanitizeTerminalSessionFailure redacts before bounding.
  return {
    category: typeof failure.category === "string" && CATEGORIES.has(failure.category) ? failure.category : "unknown",
    ...(typeof failure.title === "string" ? { title: failure.title } : {}),
    ...(typeof failure.details === "string" ? { details: failure.details } : {}),
  };
}

type TurnResult =
  | { status: "completed" | "cancelled"; stopReason?: string; _meta?: Record<string, unknown> | null }
  | { status: "failed"; error: { message: string; code?: string; detailCode?: string; retryable?: boolean } };

/** A typed AIR session failure fails the turn even though ACP reported a normal stop. */
export function typedTerminalTurnResult<T extends TurnResult>(
  result: T,
  onFailure: (failure: AcpxTerminalSessionFailure) => void,
): T | { status: "failed"; error: { message: string; code: string } } {
  if (result.status === "failed") return result;
  const failure = typedTerminalSessionFailure(result._meta);
  if (!failure) return result;
  try {
    onFailure(failure);
  } catch {
    // Diagnostics cannot change the failed terminal outcome.
  }
  return { status: "failed", error: { message: `ACP agent reported a terminal ${failure.category} failure.`, code: "RUNTIME" } };
}
