import { NativeEnvironmentProbeInterruptedError, providerFailureFromError } from "../../vendor/paperclip-runner/index.js";
import type { AdapterEnvironmentCheck } from "@paperclipai/adapter-utils";

export const RUNNER_PROBE_INTERRUPTED_CODE = "runner_hello_probe_interrupted";

export interface SetupProbeFailureContext {
  model?: string | null;
}

export interface SafeProviderFailureDiagnostics {
  provider?: string;
  model?: string;
  category: string;
  httpStatus?: number;
  providerCode?: string;
}

const SAFE_DIAGNOSTIC_TOKEN_RE = /^[a-zA-Z0-9_.:/@-]{1,160}$/;
const UNSAFE_DIAGNOSTIC_TOKEN_RE = /:\/\/|\b(?:sk-(?:ant-|proj-|or-(?:v1-)?)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]+)\b/i;

function safeDiagnosticToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_DIAGNOSTIC_TOKEN_RE.test(trimmed) || UNSAFE_DIAGNOSTIC_TOKEN_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function safeProviderFailureDiagnostics(
  error: unknown,
  context?: SetupProbeFailureContext & { fallbackProvider?: string | null },
): SafeProviderFailureDiagnostics | null {
  const failure = providerFailureFromError(error);
  if (!failure) return null;
  const rawProvider = safeDiagnosticToken(failure.provider);
  const fallbackProvider = safeDiagnosticToken(context?.fallbackProvider);
  const provider = rawProvider && rawProvider !== "unknown" ? rawProvider : (fallbackProvider ?? rawProvider);
  const model = safeDiagnosticToken(context?.model);
  const httpStatus = typeof failure.httpStatus === "number" ? failure.httpStatus : undefined;
  const providerCode = safeDiagnosticToken(failure.providerCode);
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    category: failure.category,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerCode ? { providerCode } : {}),
  };
}

function formatSetupProbeDetail(diagnostics: SafeProviderFailureDiagnostics | null, model?: string): string | undefined {
  const parts: string[] = [];
  if (diagnostics) {
    parts.push(`category=${diagnostics.category}`);
    if (diagnostics.httpStatus !== undefined) parts.push(`httpStatus=${diagnostics.httpStatus}`);
    if (diagnostics.providerCode) parts.push(`providerCode=${diagnostics.providerCode}`);
    if (diagnostics.model) parts.push(`model=${diagnostics.model}`);
  } else if (model) {
    parts.push(`model=${model}`);
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

export function setupProbeFailure(error: unknown, context?: SetupProbeFailureContext): AdapterEnvironmentCheck {
  const diagnostics = safeProviderFailureDiagnostics(error, context);
  const messages = {
    model_unavailable: "Your account does not have access to the selected model.",
    authentication: "Your sign-in could not be verified. Please sign in again.",
    permission: "Your account does not have permission to make this request.",
    quota_exhausted: "Your account has no usage remaining. Check your plan's limits or available credits.",
    rate_limit: "Your account is temporarily rate limited. Please wait before trying again.",
    overloaded: "The provider is temporarily unavailable. Please try again shortly.",
    timeout: "The provider did not respond in time. Please try again.",
  };
  const detail = formatSetupProbeDetail(diagnostics, safeDiagnosticToken(context?.model));
  if (diagnostics && diagnostics.category in messages) {
    const category = diagnostics.category as keyof typeof messages;
    return {
      code: `runner_hello_probe_${category === "authentication" ? "auth_required" : category}`,
      level: "error",
      message: messages[category],
      ...(detail ? { detail } : {}),
    };
  }
  // The Runner process itself ended during the test. That says nothing about the account.
  if (error instanceof NativeEnvironmentProbeInterruptedError) {
    return { code: RUNNER_PROBE_INTERRUPTED_CODE, level: "error", retryable: true,
      message: "The test stopped before it finished. Your account was not checked. Please try again." };
  }
  return {
    code: "runner_hello_probe_failed",
    level: "error",
    message: "Paperclip could not verify your account. Please try again.",
    ...(detail ? { detail } : {}),
  };
}
