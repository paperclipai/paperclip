import type { PrpEvent, PrpTerminalState } from "../../vendor/paperclip-runner/index.js";
import { antigravityModelRefusalMessage, providerRateLimitSnapshotFromNotice, readProviderFailure, type AntigravityAuthRoute, type ProviderFailure, type ProviderRateLimitSnapshot } from "@paperclipai/shared";
import { isProviderInputLimitError, PROVIDER_INPUT_LIMIT_ERROR_CODE } from "../provider-input-limit.js";

/** The runner driver's provider code for a model Google refused for the connection. */
const ANTIGRAVITY_MODEL_UNAVAILABLE_CODE = "antigravity_model_unavailable";

// Shared by every provider whose selected model is rejected, so it names no specific connection.
export const NATIVE_MODEL_REJECTION_MESSAGE =
  "The selected model is not available through the current AI connection. Choose a supported model or a compatible AI connection.";

export const NATIVE_PROVIDER_OVERLOADED_MESSAGE =
  "Selected model is at capacity. Please try a different model.";
export const NATIVE_PROVIDER_OVERLOADED_CODE = "native_provider_overloaded";
export const NATIVE_PROVIDER_CAPACITY_MAX_RETRIES = 2;
export const NATIVE_PROVIDER_OVERLOADED_DIAGNOSTIC = {
  provider: "codex",
  category: "server_overloaded",
} as const;

export const NATIVE_MODEL_REJECTION_DIAGNOSTIC = {
  provider: "codex",
  category: "model_auth_incompatible",
  status: 400,
  authMode: "chatgpt",
} as const;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** Classify only a committed provider terminal, never model prose or tool output. */
export function nativeProviderUsageLimitFromEvent(
  event: Pick<PrpEvent, "sourceKind" | "eventType" | "payload">,
): boolean {
  const payload = record(event.payload);
  if (event.sourceKind !== "runner" || event.eventType !== "turn.failed" || payload.status !== "failed") return false;
  const error = record(payload.error);
  if (error.codexErrorInfo === "usageLimitExceeded") return true;
  // ACP harnesses type the same exhausted allowance as a provider failure.
  // Context, turn and configured budget limits stay ordinary terminals.
  const category = readProviderFailure(error.providerFailure)?.category;
  return category === "quota_exhausted" || category === "rate_limit";
}

/**
 * The provider failure a failed attempt records, and the message it shows.
 *
 * A turn can fail with a typed usage limit and the attempt then end on a later
 * error, such as a busy agent-directory checkpoint after the turn. That error
 * carries no provider failure, so the limit the stream already reported stays
 * the run's failure and explanation; the later error stays in the stderr tail.
 */
export function nativeAttemptProviderFailure(input: {
  sourceFailureCode: string;
  errorFailure: ProviderFailure | null;
  observedUsageLimit: ProviderFailure | null;
  errorMessage: string;
}): { providerFailure: ProviderFailure | null; message: string } {
  if (input.errorFailure) return { providerFailure: input.errorFailure, message: input.errorMessage };
  if (input.sourceFailureCode !== "native_provider_usage_limit" || !input.observedUsageLimit) {
    return { providerFailure: null, message: input.errorMessage };
  }
  const observedMessage = input.observedUsageLimit.message.trim();
  return {
    providerFailure: input.observedUsageLimit,
    message: observedMessage || input.errorMessage,
  };
}

/** An API-key Codex turn whose configured model the Responses API answers with 404. */
export const NATIVE_MODEL_NOT_FOUND_DIAGNOSTIC = {
  provider: "codex",
  category: "model_not_found",
  status: 404,
  authMode: "api_key",
} as const;

/** Reconstruct only the closed diagnostic vocabulary, never provider text. */
export function readNativeModelRejectionDiagnostic(value: unknown) {
  try {
    const entry = record(value);
    for (const diagnostic of [NATIVE_MODEL_REJECTION_DIAGNOSTIC, NATIVE_MODEL_NOT_FOUND_DIAGNOSTIC]) {
      if (Object.entries(diagnostic).every(([key, expected]) => entry[key] === expected)) return { ...diagnostic };
    }
    return null;
  } catch { return null; }
}

/**
 * Codex `CodexErrorInfo` variants. Unit variants arrive as strings; HTTP
 * variants arrive as one-key objects that can carry `httpStatusCode`.
 */
const CODEX_ERROR_INFO_KINDS: ReadonlySet<string> = new Set([
  "contextWindowExceeded", "usageLimitExceeded", "serverOverloaded", "httpConnectionFailed",
  "responseStreamConnectionFailed", "internalServerError", "unauthorized", "badRequest",
  "threadRollbackFailed", "sandboxError", "responseStreamDisconnected",
  "responseTooManyFailedAttempts", "other",
]);
/**
 * `error.code` values the runner itself writes on a failed Codex turn: the
 * Codex driver's `failProtocol` callers and runnerd's Codex backend. A provider
 * error object can also carry `code`, so any other value is `unrecognized`.
 */
const NATIVE_TURN_FAILURE_RUNNER_CODES: ReadonlySet<string> = new Set([
  "thread_binding_mismatch", "turn_binding_mismatch", "turn_start_mismatch", "tool_binding_mismatch",
  "runtime_request_binding_mismatch", "runtime_request_duplicate", "runtime_request_recovery_failed",
  "notification_transport_failed", "provider_event_type_invalid", "invalid_semantic_result",
  "conflicting_semantic_result", "conflicting_turn_terminal", "invalid_spawn_lineage",
  "provider_descendant_capacity_exhausted", "provider_terminal_error_missing", "provider_turn_lost_on_restore",
]);

/**
 * Closed vocabulary for a failed Codex turn that no classifier above claims.
 * It explains generic `Native session failed` reports without provider text.
 */
export interface NativeCodexTurnFailureDiagnostic {
  provider: "codex";
  category: "turn_failed";
  /** A known `CodexErrorInfo` kind, `unrecognized`, or `absent`. */
  codexErrorInfo: string;
  httpStatus?: number;
  /** A known runner-issued failure code, or `unrecognized` for any other code. */
  runnerFailureCode?: string;
}

/**
 * `error.code` values the OpenCode driver writes when it fails a turn itself.
 * Other OpenCode failures carry provider error objects and stay `unrecognized`.
 */
const OPENCODE_TURN_FAILURE_RUNNER_CODES: ReadonlySet<string> = new Set([
  "opencode_server_exited", "opencode_event_stream_lost", "provider_terminal_error_missing",
  "opencode_empty_response", "opencode_output_limit_reached", "opencode_steered_message_unread",
  "opencode_turn_stalled", "opencode_retry_stalled",
]);
const PROVIDER_FAILURE_CATEGORIES: ReadonlySet<string> = new Set<ProviderFailure["category"]>([
  "rate_limit", "quota_exhausted", "authentication", "permission", "model_unavailable", "invalid_request",
  "overloaded", "timeout", "unknown",
]);
const PROVIDER_FAILURE_RETRYABILITY: ReadonlySet<string> = new Set<ProviderFailure["retryability"]>([
  "transient", "requires_action", "unknown",
]);
const OPENCODE_STREAM_FAILURE_KINDS: ReadonlySet<string> = new Set([
  "server_exited", "connection_failed", "http_error", "stream_closed", "stream_error",
]);
const OPENCODE_CONNECTION_ERRORS: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "unrecognized",
]);
/** POSIX, Linux and macOS signal names; any other `signal` value is dropped. */
const OPENCODE_EXIT_SIGNALS: ReadonlySet<string> = new Set([
  "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGIOT", "SIGBUS", "SIGEMT", "SIGFPE",
  "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD",
  "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM",
  "SIGPROF", "SIGWINCH", "SIGIO", "SIGPOLL", "SIGPWR", "SIGINFO", "SIGLOST", "SIGSYS", "SIGUNUSED",
]);

/** Closed vocabulary for a failed OpenCode turn, including a lost `opencode serve`. */
export interface NativeOpenCodeTurnFailureDiagnostic {
  provider: "opencode";
  category: "turn_failed";
  /** A known runner-issued failure code, or `unrecognized` for any other code. */
  runnerFailureCode?: string;
  /** How the driver lost its event stream, when it failed the turn itself. */
  streamFailure?: string;
  exitCode?: number;
  signal?: string;
  connectionError?: string;
  /** Whether the kernel recorded an OOM kill in `opencode serve`'s cgroup, for a signal death. */
  memoryKill?: "observed" | "not_observed";
  /** The nearest cgroup memory limit over `opencode serve`, and that cgroup's peak use. */
  memoryLimitBytes?: number;
  memoryPeakBytes?: number;
  /** `opencode serve`'s resident set at the last memory sample, and its high-water mark. */
  opencodeRssBytes?: number;
  opencodePeakRssBytes?: number;
  /** The limited cgroup's anonymous, shared and file memory at the last sample. */
  cgroupAnonBytes?: number;
  cgroupShmemBytes?: number;
  cgroupFileBytes?: number;
  /** The largest other process at the last sample: a kernel task name and its resident set. */
  largestProcessName?: string;
  largestProcessRssBytes?: number;
  memorySampleAgeMs?: number;
  /** Model traffic through Runner's provider proxy since `opencode serve` started, for a signal death. */
  providerRequests?: number;
  providerResponsesCompleted?: number;
  providerResponsesInterrupted?: number;
  providerRequestBytes?: number;
  providerResponseBytes?: number;
  providerInflightResponses?: number;
  providerInflightResponseBytes?: number;
  providerInflightMs?: number;
  providerInterruptedResponseBytes?: number;
  providerInterruptedMs?: number;
  /** The stream failure's HTTP status, or else the provider error's status. */
  httpStatus?: number;
  /** The provider error's category and retryability, when the turn carried one. */
  providerFailureCategory?: ProviderFailure["category"];
  providerFailureRetryability?: ProviderFailure["retryability"];
}

export type NativeTurnFailureDiagnostic = NativeCodexTurnFailureDiagnostic | NativeOpenCodeTurnFailureDiagnostic;

function httpStatusField(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? { httpStatus: value } : {};
}

function runnerFailureCodeField(value: unknown, codes: ReadonlySet<string> = NATIVE_TURN_FAILURE_RUNNER_CODES) {
  if (typeof value !== "string") return {};
  return { runnerFailureCode: codes.has(value) ? value : "unrecognized" };
}

type OpenCodeMemoryCountKey =
  | "memoryLimitBytes" | "memoryPeakBytes" | "opencodeRssBytes" | "opencodePeakRssBytes"
  | "cgroupAnonBytes" | "cgroupShmemBytes" | "cgroupFileBytes" | "largestProcessRssBytes" | "memorySampleAgeMs"
  | "providerRequests" | "providerResponsesCompleted" | "providerRequestBytes" | "providerResponseBytes"
  | "providerInflightResponses" | "providerInflightResponseBytes" | "providerInflightMs"
  | "providerResponsesInterrupted" | "providerInterruptedResponseBytes" | "providerInterruptedMs";

/** A kernel count: a safe integer, positive for a limit, otherwise zero or more. */
function memoryCountField<K extends OpenCodeMemoryCountKey>(key: K, value: unknown, minimum = 0): { [P in K]?: number } {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
    ? { [key]: value } as { [P in K]?: number } : {};
}

/** Kernel task names are at most 15 bytes; the driver reports any other name as `other`. */
const OPENCODE_PROCESS_NAME = /^[A-Za-z0-9._+:-]{1,15}$/;

function openCodeMemoryFields(
  entry: Record<string, unknown>,
): Pick<NativeOpenCodeTurnFailureDiagnostic, OpenCodeMemoryCountKey | "memoryKill" | "largestProcessName"> {
  const { memoryKill, largestProcessName } = entry;
  return {
    ...(memoryKill === "observed" || memoryKill === "not_observed"
      ? { memoryKill: memoryKill as "observed" | "not_observed" } : {}),
    ...memoryCountField("memoryLimitBytes", entry.memoryLimitBytes, 1),
    ...memoryCountField("memoryPeakBytes", entry.memoryPeakBytes, 1),
    ...memoryCountField("opencodeRssBytes", entry.opencodeRssBytes),
    ...memoryCountField("opencodePeakRssBytes", entry.opencodePeakRssBytes),
    ...memoryCountField("cgroupAnonBytes", entry.cgroupAnonBytes),
    ...memoryCountField("cgroupShmemBytes", entry.cgroupShmemBytes),
    ...memoryCountField("cgroupFileBytes", entry.cgroupFileBytes),
    ...(typeof largestProcessName === "string" && OPENCODE_PROCESS_NAME.test(largestProcessName)
      ? { largestProcessName: largestProcessName as string } : {}),
    ...memoryCountField("largestProcessRssBytes", entry.largestProcessRssBytes),
    ...memoryCountField("memorySampleAgeMs", entry.memorySampleAgeMs),
    ...memoryCountField("providerRequests", entry.providerRequests),
    ...memoryCountField("providerResponsesCompleted", entry.providerResponsesCompleted),
    ...memoryCountField("providerRequestBytes", entry.providerRequestBytes),
    ...memoryCountField("providerResponseBytes", entry.providerResponseBytes),
    ...memoryCountField("providerInflightResponses", entry.providerInflightResponses),
    ...memoryCountField("providerInflightResponseBytes", entry.providerInflightResponseBytes),
    ...memoryCountField("providerInflightMs", entry.providerInflightMs),
    ...memoryCountField("providerResponsesInterrupted", entry.providerResponsesInterrupted),
    ...memoryCountField("providerInterruptedResponseBytes", entry.providerInterruptedResponseBytes),
    ...memoryCountField("providerInterruptedMs", entry.providerInterruptedMs),
  };
}

function openCodeStreamFailureFields(value: unknown): Omit<NativeOpenCodeTurnFailureDiagnostic, "provider" | "category" | "runnerFailureCode"> {
  const entry = record(value);
  const kind = entry.kind ?? entry.streamFailure;
  if (typeof kind !== "string" || !OPENCODE_STREAM_FAILURE_KINDS.has(kind)) return {};
  const { exitCode, signal, connectionError } = entry;
  return {
    streamFailure: kind,
    ...(typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? { exitCode } : {}),
    ...(typeof signal === "string" && OPENCODE_EXIT_SIGNALS.has(signal) ? { signal } : {}),
    ...(typeof connectionError === "string" && OPENCODE_CONNECTION_ERRORS.has(connectionError) ? { connectionError } : {}),
    ...openCodeMemoryFields(entry),
    ...httpStatusField(entry.httpStatus),
  };
}

/** Only the provider error's closed fields; its message and code stay out of diagnostics. */
function openCodeProviderFailureFields(
  category: unknown, retryability: unknown, httpStatus: unknown,
): Pick<NativeOpenCodeTurnFailureDiagnostic, "providerFailureCategory" | "providerFailureRetryability" | "httpStatus"> {
  if (typeof category !== "string" || !PROVIDER_FAILURE_CATEGORIES.has(category)) return {};
  return {
    providerFailureCategory: category as ProviderFailure["category"],
    ...(typeof retryability === "string" && PROVIDER_FAILURE_RETRYABILITY.has(retryability)
      ? { providerFailureRetryability: retryability as ProviderFailure["retryability"] } : {}),
    ...httpStatusField(httpStatus),
  };
}

function openCodeTurnFailure(failure: Record<string, unknown>): NativeOpenCodeTurnFailureDiagnostic {
  const providerFailure = readProviderFailure(failure.providerFailure);
  return {
    provider: "opencode",
    category: "turn_failed",
    ...runnerFailureCodeField(failure.code, OPENCODE_TURN_FAILURE_RUNNER_CODES),
    ...(providerFailure ? openCodeProviderFailureFields(
      providerFailure.category, providerFailure.retryability, providerFailure.httpStatus) : {}),
    ...openCodeStreamFailureFields(failure.opencodeFailure),
  };
}

function codexErrorInfoFields(value: unknown): Pick<NativeCodexTurnFailureDiagnostic, "codexErrorInfo" | "httpStatus"> {
  if (value === undefined || value === null) return { codexErrorInfo: "absent" };
  if (typeof value === "string") return { codexErrorInfo: CODEX_ERROR_INFO_KINDS.has(value) ? value : "unrecognized" };
  const entry = record(value);
  const keys = Object.keys(entry);
  if (keys.length !== 1 || !CODEX_ERROR_INFO_KINDS.has(keys[0]!)) return { codexErrorInfo: "unrecognized" };
  return { codexErrorInfo: keys[0]!, ...httpStatusField(record(entry[keys[0]!]).httpStatusCode) };
}

/** Rebuild a persisted turn-failure diagnostic from its closed vocabulary only. */
export function readNativeTurnFailureDiagnostic(value: unknown): NativeTurnFailureDiagnostic | null {
  try {
    const entry = record(value);
    if (entry.provider === "opencode") {
      if (entry.category !== "turn_failed") return null;
      return {
        provider: "opencode",
        category: "turn_failed",
        ...runnerFailureCodeField(entry.runnerFailureCode, OPENCODE_TURN_FAILURE_RUNNER_CODES),
        ...openCodeProviderFailureFields(entry.providerFailureCategory, entry.providerFailureRetryability, entry.httpStatus),
        ...openCodeStreamFailureFields(entry),
      };
    }
    const kind = entry.codexErrorInfo;
    if (entry.provider !== "codex" || entry.category !== "turn_failed" || typeof kind !== "string" ||
        (kind !== "absent" && kind !== "unrecognized" && !CODEX_ERROR_INFO_KINDS.has(kind))) return null;
    return {
      provider: "codex",
      category: "turn_failed",
      codexErrorInfo: kind,
      ...httpStatusField(entry.httpStatus),
      ...runnerFailureCodeField(entry.runnerFailureCode),
    };
  } catch { return null; }
}

export const ACPX_STALLED_TOOL_ERROR_CODE = "acpx_stalled_tool";
export const ACPX_STALLED_TOOL_FALLBACK_MESSAGE =
  "A pending tool call had no update and Paperclip ended the hung turn.";
export const ACPX_STALLED_TOOL_MESSAGE_PATTERN =
  /^A pending tool call \(kind (read|edit|delete|move|search|execute|think|fetch|switch_mode|other|unknown)\) had no update and the turn remained silent for (\d{1,7})s; Paperclip ended the hung turn\.$/;

export function isAcpxStalledToolMessage(message: unknown): boolean {
  if (typeof message !== "string") return false;
  return (
    ACPX_STALLED_TOOL_MESSAGE_PATTERN.test(message) ||
    message === ACPX_STALLED_TOOL_FALLBACK_MESSAGE ||
    /\bA pending tool call(?: \(kind [^)]+\))? had no update and (?:the turn remained silent for \d+s; )?Paperclip ended the hung turn\b/.test(
      message,
    )
  );
}
const ACPX_STALLED_TOOL_KINDS = new Set([
  "read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other", "unknown",
]);
const CLOSED_ACPX_AGENT = /^[a-z0-9_-]{1,32}$/;

export interface AcpxStalledToolDiagnostic {
  provider: "acpx";
  category: "stalled_tool";
  agent?: string;
  toolKind?: string;
  silentSeconds?: number;
}

/** Reconstruct only the closed ACPX stalled-tool diagnostic vocabulary. */
export function readNativeAcpxStalledToolDiagnostic(value: unknown): AcpxStalledToolDiagnostic | null {
  try {
    const entry = record(value);
    if (entry.provider !== "acpx" || entry.category !== "stalled_tool") return null;
    const safeAgent =
      typeof entry.agent === "string" && CLOSED_ACPX_AGENT.test(entry.agent) ? entry.agent : undefined;
    const safeToolKind =
      typeof entry.toolKind === "string" && ACPX_STALLED_TOOL_KINDS.has(entry.toolKind) ? entry.toolKind : undefined;
    const safeSilentSeconds =
      typeof entry.silentSeconds === "number" &&
      Number.isSafeInteger(entry.silentSeconds) &&
      entry.silentSeconds >= 0 &&
      entry.silentSeconds <= 9_999_999
        ? entry.silentSeconds
        : undefined;
    return {
      provider: "acpx",
      category: "stalled_tool",
      ...(safeAgent ? { agent: safeAgent } : {}),
      ...(safeToolKind ? { toolKind: safeToolKind } : {}),
      ...(safeSilentSeconds !== undefined ? { silentSeconds: safeSilentSeconds } : {}),
    };
  } catch {
    return null;
  }
}

function buildAcpxStalledToolClassification(
  message: unknown,
  agent: string | undefined,
): {
  errorCode: typeof ACPX_STALLED_TOOL_ERROR_CODE;
  errorMessage: string;
  diagnostic: AcpxStalledToolDiagnostic;
} {
  const safeAgent = typeof agent === "string" && CLOSED_ACPX_AGENT.test(agent) ? agent : undefined;
  const matched = typeof message === "string" ? ACPX_STALLED_TOOL_MESSAGE_PATTERN.exec(message) : null;
  if (!matched) {
    return {
      errorCode: ACPX_STALLED_TOOL_ERROR_CODE,
      errorMessage: ACPX_STALLED_TOOL_FALLBACK_MESSAGE,
      diagnostic: {
        provider: "acpx",
        category: "stalled_tool",
        ...(safeAgent ? { agent: safeAgent } : {}),
      },
    };
  }
  const silentSeconds = Number(matched[2]);
  return {
    errorCode: ACPX_STALLED_TOOL_ERROR_CODE,
    errorMessage: matched[0],
    diagnostic: {
      provider: "acpx",
      category: "stalled_tool",
      ...(safeAgent ? { agent: safeAgent } : {}),
      toolKind: matched[1],
      ...(Number.isSafeInteger(silentSeconds) ? { silentSeconds } : {}),
    },
  };
}

export const ACPX_TOOL_CALL_RETIRED_ERROR_CODE = "provider_tool_call_retired";
/** Runnerd's own code for an ACPX turn it failed after a sidecar command was rejected. */
const ACPX_PROVIDER_TRANSPORT_FAILED_CODE = "acpx_provider_transport_failed";
export const ACPX_TOOL_CALL_RETIRED_FALLBACK_MESSAGE =
  "A pending tool call was retired after turn completion.";
const ACPX_TOOL_CALL_RETIRED_MESSAGE_PATTERN =
  /(?:^|:\s*)(ACPX sidecar command ([a-z0-9_.-]{1,64}) was rejected \(retryable=(?:true|false), classification=provider_tool_call_retired\))/;

export interface AcpxToolCallRetiredDiagnostic {
  provider: "acpx";
  category: "provider_tool_call_retired";
  agent?: string;
  command?: string;
}

/** Reconstruct only the closed ACPX retired-tool-call diagnostic vocabulary. */
export function readNativeAcpxToolCallRetiredDiagnostic(value: unknown): AcpxToolCallRetiredDiagnostic | null {
  try {
    const entry = record(value);
    if (entry.provider !== "acpx" || entry.category !== "provider_tool_call_retired") return null;
    const safeAgent =
      typeof entry.agent === "string" && CLOSED_ACPX_AGENT.test(entry.agent) ? entry.agent : undefined;
    const safeCommand =
      typeof entry.command === "string" && /^[a-z0-9_.-]{1,64}$/.test(entry.command) ? entry.command : undefined;
    return {
      provider: "acpx",
      category: "provider_tool_call_retired",
      ...(safeAgent ? { agent: safeAgent } : {}),
      ...(safeCommand ? { command: safeCommand } : {}),
    };
  } catch {
    return null;
  }
}

function buildAcpxToolCallRetiredClassification(
  message: unknown,
  agent: string | undefined,
): {
  errorCode: typeof ACPX_TOOL_CALL_RETIRED_ERROR_CODE;
  errorMessage: string;
  diagnostic: AcpxToolCallRetiredDiagnostic;
} {
  const safeAgent = typeof agent === "string" && CLOSED_ACPX_AGENT.test(agent) ? agent : undefined;
  const matched = typeof message === "string" ? ACPX_TOOL_CALL_RETIRED_MESSAGE_PATTERN.exec(message) : null;
  if (!matched) {
    return {
      errorCode: ACPX_TOOL_CALL_RETIRED_ERROR_CODE,
      errorMessage: ACPX_TOOL_CALL_RETIRED_FALLBACK_MESSAGE,
      diagnostic: {
        provider: "acpx",
        category: "provider_tool_call_retired",
        ...(safeAgent ? { agent: safeAgent } : {}),
      },
    };
  }
  return {
    errorCode: ACPX_TOOL_CALL_RETIRED_ERROR_CODE,
    errorMessage: matched[1],
    diagnostic: {
      provider: "acpx",
      category: "provider_tool_call_retired",
      ...(safeAgent ? { agent: safeAgent } : {}),
      command: matched[2],
    },
  };
}

const TRANSIENT_PROVIDER_REFUSALS: ReadonlySet<string> = new Set<ProviderFailure["category"]>(["overloaded", "rate_limit"]);
const PROVIDER_LIMIT_FAILURE_CATEGORIES: ReadonlySet<string> = new Set(["rate_limit", "quota_exhausted"]);

function providerRateLimitResetAt(snapshot: ProviderRateLimitSnapshot): number | null {
  const observedAt = Date.parse(snapshot.observedAt);
  const resets: number[] = [];
  const push = (value: string | null) => {
    const at = value ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(at) && at > observedAt) resets.push(at);
  };
  const reached = snapshot.limitReached;
  if (reached) {
    push(reached.resetsAt);
    if (reached.resetsAt === null) {
      push(snapshot.windows.find((window) => window.id === reached.windowId)?.resetsAt ?? null);
    }
  }
  for (const window of snapshot.windows) {
    if (window.status === "rejected" || (window.usedPercent ?? 0) >= 100) push(window.resetsAt);
  }
  return resets.length ? Math.max(...resets) : null;
}

export function createNativeRateLimitResetTracker() {
  const bound = new Map<string, { resetAt: number | null; observedAt: number }>();
  let unbound: { resetAt: number | null; observedAt: number } | null = null;
  return {
    observe(event: PrpEvent) {
      const snapshot = providerRateLimitSnapshotFromNotice(event.eventType, record(event.payload));
      const observedAt = snapshot ? Date.parse(snapshot.observedAt) : Number.NaN;
      if (!snapshot || !Number.isFinite(observedAt)) return;
      const entry = { resetAt: providerRateLimitResetAt(snapshot), observedAt };
      if (event.turnId) {
        const prior = bound.get(event.turnId);
        if (!prior || observedAt >= prior.observedAt) bound.set(event.turnId, entry);
      } else if (!unbound || observedAt >= unbound.observedAt) {
        unbound = entry;
      }
    },
    resetFor(turnId: string | null) {
      const turnBound = turnId ? bound.get(turnId) : undefined;
      return (turnBound && unbound && unbound.observedAt > turnBound.observedAt ? unbound : turnBound ?? unbound) ?? null;
    },
  };
}

/** An accepted done report outlives a later transient provider refusal or trailing tool retirement in the same turn. */
export function nativeAcceptedResultOutlivesProviderFailure(input: {
  terminal: Pick<PrpTerminalState, "turnTerminalState" | "runTerminalState" | "reportedWorkDisposition">;
  providerFailure: { errorCode: string; diagnostic?: unknown } | null;
  providerExplanation: ProviderFailure | null;
}): boolean {
  if (input.terminal.runTerminalState !== "failed" || input.terminal.turnTerminalState !== "failed" ||
      input.terminal.reportedWorkDisposition !== "done") return false;
  if (input.providerFailure) {
    if (input.providerFailure.errorCode === NATIVE_PROVIDER_OVERLOADED_CODE) return true;
    if (input.providerFailure.errorCode === ACPX_TOOL_CALL_RETIRED_ERROR_CODE) return true;
    const diagnostic = record(input.providerFailure.diagnostic);
    if (diagnostic.category === ACPX_TOOL_CALL_RETIRED_ERROR_CODE && diagnostic.provider === "acpx") {
      return true;
    }
    return false;
  }
  const failure = input.providerExplanation;
  return failure !== null && failure.retryability === "transient" && TRANSIENT_PROVIDER_REFUSALS.has(failure.category);
}

/** Observe only events accepted by the bound control-plane persistence port. */
export function createNativeProviderFailureObservation(
  provider: { kind: string; model?: string | null; agent?: string },
  options: {
    /** Google Antigravity's connection route, known only where the run's credentials were resolved. */
    antigravityRoute?: AntigravityAuthRoute;
  } = {},
) {
  const antigravity = provider.kind === "acpx" && provider.agent === "antigravity";
  let rejectedTurnId: string | null = null;
  /** A Codex API-key turn whose configured model the Responses API does not serve (404). */
  let missingModelTurnId: string | null = null;
  let overloadedTurnId: string | null = null;
  const stalledToolTurns = new Map<string, ReturnType<typeof buildAcpxStalledToolClassification>>();
  const toolCallRetiredTurns = new Map<string, ReturnType<typeof buildAcpxToolCallRetiredClassification>>();
  const inputLimitTurns = new Set<string>();
  const failedTurns = new Map<string, NativeTurnFailureDiagnostic>();
  const providerFailures = new Map<string, ProviderFailure>();
  /** The first typed usage limit a failed turn reported in this attempt. */
  let usageLimitFailure: ProviderFailure | null = null;
  const rateLimitResets = createNativeRateLimitResetTracker();
  /** A driver-classified, action-required model rejection; `forTerminal` classifies it, so it is not "unclassified". */
  const modelUnavailableTurn = (turnId: string) => {
    const failure = providerFailures.get(turnId);
    return failure?.category === "model_unavailable" && failure.retryability === "requires_action";
  };
  return {
    observe(event: PrpEvent) {
      if (event.sourceKind === "runner" && event.eventType === "turn.failed" && event.turnId
        && event.payload.status === "failed") {
        const error = record(event.payload.error);
        const failure = readProviderFailure(error.providerFailure);
        const errorCode = typeof error.code === "string" ? error.code : null;
        const errorMessage = typeof error.message === "string" ? error.message : null;
        if (event.payload.recoverable !== true && error.recoverable !== true &&
            (errorCode === "input_too_large" || isProviderInputLimitError(errorCode, errorMessage))) {
          inputLimitTurns.add(event.turnId);
        }
        if (failure && !providerFailures.has(event.turnId)) providerFailures.set(event.turnId, failure);
        if (failure && !usageLimitFailure && (failure.category === "quota_exhausted" || failure.category === "rate_limit")) {
          usageLimitFailure = failure;
        }
        // Antigravity's owned patch types Google's 503 as a transient overload:
        // it takes the same bounded capacity retry as Codex's serverOverloaded.
        if (antigravity && failure?.category === "overloaded" && failure.retryability === "transient") {
          overloadedTurnId = event.turnId;
        }
        const errorRecord = record(event.payload.error);
        if (provider.kind === "acpx" && (errorRecord.code === ACPX_STALLED_TOOL_ERROR_CODE || isAcpxStalledToolMessage(errorRecord.message))) {
          stalledToolTurns.set(event.turnId, buildAcpxStalledToolClassification(errorRecord.message, provider.agent));
        }
        if (provider.kind === "acpx") {
          const payload = record(event.payload);
          // A retired tool call failure is only valid when runner synthesized the failure event.
          // An error object from a provider-observed terminal cannot authenticate command
          // rejection or retired tool classification. Runnerd marks its own failure with
          // providerTerminalObserved === false, but the Codex notification facade that carries
          // runnerd ACPX events forwards only { status, error }. Its runner-owned transport code
          // survives that facade; ACPX provider terminals never carry it.
          const isRunnerSynthesized = payload.providerTerminalObserved === false ||
            (payload.providerTerminalObserved === undefined &&
              errorRecord.code === ACPX_PROVIDER_TRANSPORT_FAILED_CODE && errorRecord.recoverable === false);
          if (isRunnerSynthesized) {
            const sidecarRejection = record(errorRecord.sidecarRejection ?? payload.sidecarRejection);
            const commandRejection = record(errorRecord.commandRejection ?? payload.commandRejection);
            const command =
              typeof commandRejection.command === "string"
                ? commandRejection.command
                : typeof sidecarRejection.command === "string"
                  ? sidecarRejection.command
                  : null;
            const message =
              typeof errorRecord.message === "string"
                ? errorRecord.message
                : typeof payload.message === "string"
                  ? payload.message
                  : null;
            const matched = typeof message === "string" ? ACPX_TOOL_CALL_RETIRED_MESSAGE_PATTERN.exec(message) : null;
            const isToolResolve = command === "tool.resolve" || matched?.[2] === "tool.resolve";
            const isToolCallRetired =
              isToolResolve &&
              (commandRejection.classification === ACPX_TOOL_CALL_RETIRED_ERROR_CODE ||
                sidecarRejection.classification === ACPX_TOOL_CALL_RETIRED_ERROR_CODE ||
                sidecarRejection.code === "ACPX_TOOL_CALL_STALE" ||
                matched !== null);

            if (isToolCallRetired) {
              toolCallRetiredTurns.set(event.turnId, buildAcpxToolCallRetiredClassification(message, provider.agent));
            }
          }
        }
      }
      if (event.eventType === "provider.notice.recorded") rateLimitResets.observe(event);
      if ((provider.kind !== "codex" && provider.kind !== "opencode") ||
          event.sourceKind !== "runner" || event.eventType !== "turn.failed" || !event.turnId) return;
      const payload = record(event.payload);
      const failure = record(payload.error);
      if (provider.kind === "opencode") {
        // OpenCode has no classifier above, so every failed turn is diagnosed.
        if (payload.status === "failed") failedTurns.set(event.turnId, openCodeTurnFailure(failure));
        return;
      }
      if (payload.status === "failed") {
        failedTurns.set(event.turnId, {
          provider: "codex",
          category: "turn_failed",
          ...codexErrorInfoFields(failure.codexErrorInfo),
          ...runnerFailureCodeField(failure.code),
        });
      }
      if (payload.status === "failed" && failure.codexErrorInfo === "serverOverloaded") {
        overloadedTurnId = event.turnId;
        return;
      }
      if (!provider.model || payload.status !== "failed" || payload.recoverable === true || failure.recoverable === true ||
          typeof failure.message !== "string" || failure.message.length > 4_096) return;
      // With an API key, Codex retries the Responses API 404 and then fails the turn with this
      // terminal text (codex 0.160.0). Bind it to the configured model; store neither name nor text.
      const info = record(failure.codexErrorInfo);
      const infoKinds = Object.keys(info);
      // Its retried 404s arrive as responseStreamDisconnected with willRetry; only the terminal kind counts.
      if (infoKinds.length === 1 && infoKinds[0] === "httpConnectionFailed" && record(info.httpConnectionFailed).httpStatusCode === 404 &&
          failure.message.startsWith(`unexpected status 404 Not Found: The model \`${provider.model}\` does not exist or you do not have access to it.`)) {
        missingModelTurnId = event.turnId;
        return;
      }
      let response: Record<string, unknown>;
      try { response = record(JSON.parse(failure.message)); } catch { return; }
      const error = record(response.error);
      // This is a provider terminal envelope, not text emitted by a tool or an
      // agent. Bind the exact rejection to the configured model without storing
      // its name or the response. Unknown provider errors retain their behavior.
      if (response.type !== "error" || response.status !== 400 || error.type !== "invalid_request_error" ||
          error.message !== `The '${provider.model}' model is not supported when using Codex with a ChatGPT account.`) return;
      rejectedTurnId = event.turnId;
    },
    /** The typed usage limit a failed turn reported, for an attempt that ends on a later error. */
    usageLimitFailure(): ProviderFailure | null {
      return usageLimitFailure;
    },
    providerFailureForTerminal(turnId: string | null | undefined, terminal: PrpTerminalState) {
      if (!turnId || terminal.turnTerminalState !== "failed" || terminal.runTerminalState !== "failed") return null;
      const failure = providerFailures.get(turnId);
      if (!failure) return null;
      if (failure.retryAt || !PROVIDER_LIMIT_FAILURE_CATEGORIES.has(failure.category)) return failure;
      const evidence = rateLimitResets.resetFor(turnId);
      return evidence?.resetAt != null ? { ...failure, retryAt: new Date(evidence.resetAt).toISOString() } : failure;
    },
    forTerminal(turnId: string | null | undefined, terminal: PrpTerminalState) {
      if (!turnId || terminal.turnTerminalState !== "failed" || terminal.runTerminalState !== "failed") return null;
      if (inputLimitTurns.has(turnId)) return {
        errorCode: PROVIDER_INPUT_LIMIT_ERROR_CODE,
        errorMessage: "The provider rejected this input because it was too large.",
        diagnostic: { category: PROVIDER_INPUT_LIMIT_ERROR_CODE },
      };
      if (turnId === overloadedTurnId) return {
        errorCode: NATIVE_PROVIDER_OVERLOADED_CODE,
        errorMessage: NATIVE_PROVIDER_OVERLOADED_MESSAGE,
        diagnostic: antigravity ? { provider: "antigravity", category: "server_overloaded" } : { ...NATIVE_PROVIDER_OVERLOADED_DIAGNOSTIC },
      };
      const stalledTool = stalledToolTurns.get(turnId);
      if (stalledTool) return stalledTool;
      const toolCallRetired = toolCallRetiredTurns.get(turnId);
      if (toolCallRetired) return toolCallRetired;
      // Every model rejection shares one result; only its closed diagnostic differs.
      const modelRejection = <T>(diagnostic: T, errorMessage: string = NATIVE_MODEL_REJECTION_MESSAGE) => ({
        errorCode: "native_provider_model_rejected" as const, errorMessage, diagnostic,
      });
      if (turnId === missingModelTurnId) return modelRejection({ ...NATIVE_MODEL_NOT_FOUND_DIAGNOSTIC });
      if (turnId === rejectedTurnId) return modelRejection({ ...NATIVE_MODEL_REJECTION_DIAGNOSTIC });
      // A driver's closed category marks a rejected model for any provider. Only an
      // action-required rejection qualifies; a transient one may succeed on retry.
      if (!modelUnavailableTurn(turnId)) return null;
      const failure = providerFailures.get(turnId)!;
      // Antigravity's typed refusal names the configured model and the fix for
      // its connection route. Without the route (a run recovered after a
      // restart), the shared message stays accurate.
      const message = antigravity && failure.providerCode === ANTIGRAVITY_MODEL_UNAVAILABLE_CODE && provider.model && options.antigravityRoute
        ? antigravityModelRefusalMessage(provider.model, options.antigravityRoute) : undefined;
      return modelRejection(failedTurns.get(turnId) ?? { provider: failure.provider, category: failure.category }, message);
    },
    /** Diagnostics only: the failed turn that `forTerminal` did not classify. */
    unclassifiedTurnFailure(turnId: string | null | undefined, terminal: PrpTerminalState) {
      if (!turnId || terminal.turnTerminalState !== "failed" || terminal.runTerminalState !== "failed" ||
          turnId === overloadedTurnId || stalledToolTurns.has(turnId) || toolCallRetiredTurns.has(turnId) ||
          turnId === rejectedTurnId ||
          turnId === missingModelTurnId || inputLimitTurns.has(turnId) || modelUnavailableTurn(turnId)) return null;
      const diagnostic = failedTurns.get(turnId);
      return diagnostic ? { ...diagnostic } : null;
    },
  };
}
