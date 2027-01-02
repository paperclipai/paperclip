import {
  ENVIRONMENT_TASK_ERROR_CODES,
  environmentTaskErrorCodeData,
  environmentTaskOperationSchema,
  JSONRPC_ERROR_CODES,
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  PluginEnvironmentTaskError,
  PluginWorkspaceOperationError,
  readEnvironmentTaskErrorCode,
  readEnvironmentTaskErrorDiagnostic,
  readWorkspaceOperationFailureReason,
  WORKSPACE_OPERATION_FAILURE_REASONS,
  workspaceOperationErrorData,
  type PluginEnvironmentTaskErrorCode,
  type PluginEnvironmentTaskOperation,
  type PluginWorkspaceOperationFailureReason,
} from "@paperclipai/plugin-sdk";
import {
  PLUGIN_WORKER_UNAVAILABLE_CODE,
  PluginWorkerUnavailableError,
} from "./plugin-worker-unavailable-error.js";
import { workspaceProviderFailureMessage } from "./workspace-provider-failure.js";
export {
  PLUGIN_TASK_OPERATION_FAILED_CODE,
  PLUGIN_TASK_OPERATION_UNAVAILABLE_CODE,
} from "./plugin-task-error-codes.js";

const PLUGIN_RPC_ERROR_CODE_NAMES: Readonly<Record<number, PluginTaskRpcErrorCodeName>> = {
  [PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE]: "worker_unavailable",
  [PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED]: "capability_denied",
  [PLUGIN_RPC_ERROR_CODES.WORKER_ERROR]: "worker_error",
  [PLUGIN_RPC_ERROR_CODES.TIMEOUT]: "timeout",
  [PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED]: "method_not_implemented",
  [PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED]: "invocation_scope_denied",
  [PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG]: "cross_tenant_config",
  [PLUGIN_RPC_ERROR_CODES.UNKNOWN]: "unknown",
};

export type PluginTaskRpcErrorCodeName =
  | "worker_unavailable"
  | "capability_denied"
  | "worker_error"
  | "timeout"
  | "method_not_implemented"
  | "invocation_scope_denied"
  | "cross_tenant_config"
  | "unknown";

export const PLUGIN_TASK_ERROR_CAUSES = [
  "rpc_timeout",
  "worker_unavailable",
  "capability_denied",
  "method_not_implemented",
  "invocation_scope_denied",
  "cross_tenant_config",
  "worker_timeout",
  "upstream_transport_error",
  "upstream_rate_limited",
  "upstream_auth_error",
  "resource_not_found",
  "invalid_request",
  "worker_exception",
] as const;

export type PluginTaskErrorCause = (typeof PLUGIN_TASK_ERROR_CAUSES)[number];

const PLUGIN_TASK_ERROR_CAUSE_SET: ReadonlySet<string> = new Set(PLUGIN_TASK_ERROR_CAUSES);
const PLUGIN_RPC_ERROR_CODE_NAME_SET: ReadonlySet<string> = new Set(Object.values(PLUGIN_RPC_ERROR_CODE_NAMES));
const PLUGIN_TASK_OPERATION_KINDS: ReadonlySet<string> = new Set(
  environmentTaskOperationSchema.options.map(option => option.shape.kind.value),
);

const NON_RETRYABLE_PLUGIN_RPC_ERROR_CODES: ReadonlySet<PluginTaskRpcErrorCodeName> = new Set([
  "capability_denied",
  "method_not_implemented",
  "invocation_scope_denied",
  "cross_tenant_config",
]);

const NON_RETRYABLE_PLUGIN_TASK_ERROR_CAUSES: ReadonlySet<PluginTaskErrorCause> = new Set([
  "capability_denied",
  "method_not_implemented",
  "invocation_scope_denied",
  "cross_tenant_config",
  "upstream_auth_error",
  "resource_not_found",
  "invalid_request",
]);

const NON_RETRYABLE_WORKSPACE_FAILURE_REASONS: ReadonlySet<PluginWorkspaceOperationFailureReason> = new Set([
  "unsupported_operation",
  "configuration_unavailable",
  "credential_unavailable",
  "storage_grant_unavailable",
  "runtime_connection_invalid",
]);

export const DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE =
  "Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying";

export const RUNNER_REVISION_MISMATCH_MESSAGE =
  "The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically.";

export const RUNNER_REVISION_MISMATCH_EXHAUSTED_MESSAGE =
  "The remote Runner did not finish updating to match this Paperclip version after automatic retries. Check the Runner and Retry.";

export const RUNNER_REVISION_MISMATCH_HELD_MESSAGE =
  "The remote Runner does not match this Paperclip version. Paperclip is not retrying automatically. Check the Runner and Retry.";

export interface PluginTaskOperationErrorMetadata {
  operation: PluginEnvironmentTaskOperation["kind"];
  errorCode?: PluginEnvironmentTaskErrorCode;
  rpcErrorCode?: PluginTaskRpcErrorCodeName;
  workspaceFailureReason?: PluginWorkspaceOperationFailureReason;
  cause?: PluginTaskErrorCause;
  retryable?: boolean;
}

export function isNonRetryablePluginTaskError(
  meta: PluginTaskOperationErrorMetadata | null | undefined,
): boolean {
  if (!meta) return false;
  if (meta.retryable === false) return true;
  if (meta.cause && NON_RETRYABLE_PLUGIN_TASK_ERROR_CAUSES.has(meta.cause)) return true;
  if (meta.rpcErrorCode && NON_RETRYABLE_PLUGIN_RPC_ERROR_CODES.has(meta.rpcErrorCode)) return true;
  if (meta.workspaceFailureReason && NON_RETRYABLE_WORKSPACE_FAILURE_REASONS.has(meta.workspaceFailureReason)) {
    return true;
  }
  return false;
}

function isJsonRpcCallErrorLike(value: unknown): value is JsonRpcCallError {
  if (value instanceof JsonRpcCallError) return true;
  if (!(value instanceof Error) || value.name !== "JsonRpcCallError") return false;
  const code = (value as { code?: unknown }).code;
  return typeof code === "number" && Number.isInteger(code);
}

function readPluginRpcError(error: unknown): JsonRpcCallError | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if (isJsonRpcCallErrorLike(current)) return current;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

export type PluginTaskHostErrorCode =
  | "worker_unavailable"
  | "transport_unavailable"
  | "replacement_unavailable";

export class PluginTaskHostError extends Error {
  readonly hostCode: PluginTaskHostErrorCode;

  constructor(hostCode: PluginTaskHostErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PluginTaskHostError";
    this.hostCode = hostCode;
  }
}

interface HostTaskClassification {
  rpcErrorCode: PluginTaskRpcErrorCodeName;
  cause: PluginTaskErrorCause;
  retryable: boolean;
}

const HOST_ERROR_CLASSIFICATIONS: Readonly<Record<PluginTaskHostErrorCode, HostTaskClassification>> = {
  worker_unavailable: { rpcErrorCode: "worker_unavailable", cause: "worker_unavailable", retryable: true },
  transport_unavailable: { rpcErrorCode: "worker_unavailable", cause: "upstream_transport_error", retryable: true },
  replacement_unavailable: { rpcErrorCode: "unknown", cause: "worker_exception", retryable: true },
};

const NON_RETRYABLE_STANDARD_JSONRPC_CODES: ReadonlySet<number> = new Set([
  JSONRPC_ERROR_CODES.PARSE_ERROR,
  JSONRPC_ERROR_CODES.INVALID_REQUEST,
  JSONRPC_ERROR_CODES.INVALID_PARAMS,
]);

function classifyExternalHostError(current: unknown): HostTaskClassification | null {
  if (current instanceof PluginTaskHostError) {
    return HOST_ERROR_CLASSIFICATIONS[current.hostCode];
  }
  if (current instanceof PluginWorkerUnavailableError) {
    return HOST_ERROR_CLASSIFICATIONS.worker_unavailable;
  }
  if (!current || typeof current !== "object") return null;
  const record = current as { code?: unknown; name?: unknown; message?: unknown };
  if (record.code === PLUGIN_WORKER_UNAVAILABLE_CODE) {
    return HOST_ERROR_CLASSIFICATIONS.worker_unavailable;
  }
  if (
    record.name === "TimeoutError" ||
    record.message === "native_execution_startup_expired" ||
    record.message === "Task asset preparation timed out"
  ) {
    return { rpcErrorCode: "timeout", cause: "rpc_timeout", retryable: true };
  }
  if (typeof record.message === "string" && /^Failed to send "[^"]+" to worker(?:$|: )/.test(record.message)) {
    return HOST_ERROR_CLASSIFICATIONS.transport_unavailable;
  }
  if (
    record.message === "native_execution_startup_completed" ||
    record.message === "Plugin is held for idle sleep" ||
    record.message === "Plugin startup group is retiring" ||
    record.message === "Provider inspection concurrency limit reached"
  ) {
    return HOST_ERROR_CLASSIFICATIONS.worker_unavailable;
  }
  return null;
}

function readHostTaskClassification(error: unknown): HostTaskClassification | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const classified = classifyExternalHostError(current);
    if (classified) return classified;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

export function readPluginRpcErrorCodeName(error: unknown): PluginTaskRpcErrorCodeName | null {
  const rpcError = readPluginRpcError(error);
  if (rpcError) {
    if (Object.prototype.hasOwnProperty.call(PLUGIN_RPC_ERROR_CODE_NAMES, rpcError.code)) {
      return PLUGIN_RPC_ERROR_CODE_NAMES[rpcError.code]!;
    }
    if (rpcError.code === JSONRPC_ERROR_CODES.METHOD_NOT_FOUND) {
      return "method_not_implemented";
    }
    return "unknown";
  }
  return readHostTaskClassification(error)?.rpcErrorCode ?? null;
}

export function hasClassifiedPluginTaskFailure(error: unknown): boolean {
  return (
    readPluginRpcError(error) !== null ||
    readHostTaskClassification(error) !== null ||
    readEnvironmentTaskErrorCode(error) !== null ||
    readEnvironmentTaskErrorDiagnostic(error) !== null ||
    readWorkspaceOperationFailureReason(error) !== null ||
    readPluginTaskError(error) !== null
  );
}

function readStructuredHttpStatus(error: JsonRpcCallError | null): number | null {
  const data = error?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const candidate = record.httpStatus ?? record.statusCode ?? record.status;
  return typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599
    ? candidate
    : null;
}

/**
 * Classifies a plugin worker RPC failure into a closed-enum cause and retryability flag
 * by matching only structured fields and clearly marked HTTP/transport patterns; raw worker
 * text is never copied or exposed.
 */
export function classifyPluginTaskRpcError(
  error: unknown,
  rpcErrorCode: PluginTaskRpcErrorCodeName | null,
  code: PluginEnvironmentTaskErrorCode | null,
  workspaceFailureReason: PluginWorkspaceOperationFailureReason | null,
): { cause?: PluginTaskErrorCause; retryable?: boolean } {
  if (code) return { retryable: true };
  if (workspaceFailureReason) {
    return { retryable: !NON_RETRYABLE_WORKSPACE_FAILURE_REASONS.has(workspaceFailureReason) };
  }
  const rpcError = readPluginRpcError(error);
  if (!rpcError) {
    const hostClassification = readHostTaskClassification(error);
    if (hostClassification) {
      return { cause: hostClassification.cause, retryable: hostClassification.retryable };
    }
  } else if (NON_RETRYABLE_STANDARD_JSONRPC_CODES.has(rpcError.code)) {
    return { cause: "invalid_request", retryable: false };
  }
  if (!rpcErrorCode) return {};
  if (rpcErrorCode === "timeout") return { cause: "rpc_timeout", retryable: true };
  if (rpcErrorCode === "worker_unavailable") return { cause: "worker_unavailable", retryable: true };
  if (NON_RETRYABLE_PLUGIN_RPC_ERROR_CODES.has(rpcErrorCode)) {
    return { cause: rpcErrorCode as PluginTaskErrorCause, retryable: false };
  }

  const structuredStatus = readStructuredHttpStatus(rpcError);
  if (structuredStatus !== null) {
    if (structuredStatus === 429) return { cause: "upstream_rate_limited", retryable: true };
    if (structuredStatus === 401 || structuredStatus === 403) return { cause: "upstream_auth_error", retryable: false };
    if (structuredStatus === 404 || structuredStatus === 410) return { cause: "resource_not_found", retryable: false };
    if (structuredStatus === 400 || structuredStatus === 422) return { cause: "invalid_request", retryable: false };
    if (structuredStatus >= 500) return { cause: "upstream_transport_error", retryable: true };
  }

  const rawMessage = typeof rpcError?.message === "string" ? rpcError.message : "";
  if (/\b(?:etimedout|timed?\s*out|timeout|deadline\s+exceeded|aborterror|aborted)\b/i.test(rawMessage)) {
    return { cause: "worker_timeout", retryable: true };
  }
  // Check explicit transport errors before HTTP status phrases so port/path numbers
  // (e.g. "connect ECONNREFUSED 127.0.0.1:403") never disable retries.
  if (/\b(?:econnrefused|econnreset|enotfound|eai_again|ehostunreach|enetunreach|epipe|socket\s+hang\s+up|fetch\s+failed|network\s+error)\b/i.test(rawMessage)) {
    return { cause: "upstream_transport_error", retryable: true };
  }
  if (/(?:(?:^|[\s(])(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[\s:=]+)429\b|\b429\s+too\s+many\s+requests\b|\btoo\s+many\s+requests\b|\brate[\s_-]*limit(?:ed|ing)?\b)/i.test(rawMessage)) {
    return { cause: "upstream_rate_limited", retryable: true };
  }
  if (/(?:(?:^|[\s(])(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[\s:=]+)(?:401|403)\b|\b(?:401\s+unauthorized|403\s+forbidden)\b|\b(?:unauthorized|forbidden|permission\s+denied|access\s+denied|invalid\s+(?:api\s+)?(?:key|token|credential))\b)/i.test(rawMessage)) {
    return { cause: "upstream_auth_error", retryable: false };
  }
  if (/(?:(?:^|[\s(])(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[\s:=]+)(?:404|410)\b|\b(?:404\s+not\s+found|410\s+gone)\b|\b(?:not\s+found|no\s+such|does\s+not\s+exist)\b)/i.test(rawMessage)) {
    return { cause: "resource_not_found", retryable: false };
  }
  if (/(?:(?:^|[\s(])(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[\s:=]+)(?:400|422)\b|\b(?:400\s+bad\s+request|422\s+unprocessable)\b|\b(?:bad\s+request|invalid\s+(?:request|argument|parameter|input|payload)|validation\s+(?:error|failed)|unsupported\s+(?:operation|method|version))\b)/i.test(rawMessage)) {
    return { cause: "invalid_request", retryable: false };
  }
  if (/(?:(?:^|[\s(])(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[\s:=]+)(?:500|502|503|504)\b|\b(?:bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b)/i.test(rawMessage)) {
    return { cause: "upstream_transport_error", retryable: true };
  }
  return { cause: "worker_exception", retryable: true };
}

export function pluginTaskOperationFailureMessage(
  pluginTaskError: PluginTaskOperationErrorMetadata,
  code: PluginEnvironmentTaskErrorCode | null,
  workspaceFailureReason: PluginWorkspaceOperationFailureReason | null,
): string {
  const taskErrorCode = code ?? pluginTaskError.errorCode ?? null;
  if (taskErrorCode === "runner_revision_mismatch") {
    return RUNNER_REVISION_MISMATCH_MESSAGE;
  }
  if (!code && workspaceFailureReason) {
    return workspaceProviderFailureMessage(workspaceFailureReason) ?? DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE;
  }
  if (!code && isNonRetryablePluginTaskError(pluginTaskError)) {
    return `Plugin-provided Runner execution operation "${pluginTaskError.operation}" failed (${pluginTaskError.cause ?? pluginTaskError.rpcErrorCode ?? "non_retryable"}); automatic retry is disabled`;
  }
  return DEFAULT_PLUGIN_TASK_UNAVAILABLE_MESSAGE;
}

/** Reads only closed-enum plugin task error metadata; never forwards raw worker text. */
export function readPluginTaskError(error: unknown): PluginTaskOperationErrorMetadata | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const raw = typeof current === "object" ? (current as { pluginTaskError?: unknown }).pluginTaskError : undefined;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      const operation = typeof record.operation === "string" && PLUGIN_TASK_OPERATION_KINDS.has(record.operation)
        ? record.operation as PluginEnvironmentTaskOperation["kind"] : null;
      if (operation) {
        const errorCode = typeof record.errorCode === "string"
          && (ENVIRONMENT_TASK_ERROR_CODES as readonly string[]).includes(record.errorCode)
          ? record.errorCode as PluginEnvironmentTaskErrorCode : undefined;
        const rpcErrorCode = typeof record.rpcErrorCode === "string"
          && PLUGIN_RPC_ERROR_CODE_NAME_SET.has(record.rpcErrorCode)
          ? record.rpcErrorCode as PluginTaskRpcErrorCodeName : undefined;
        const workspaceFailureReason = typeof record.workspaceFailureReason === "string"
          && (WORKSPACE_OPERATION_FAILURE_REASONS as readonly string[]).includes(record.workspaceFailureReason)
          ? record.workspaceFailureReason as PluginWorkspaceOperationFailureReason : undefined;
        const cause = typeof record.cause === "string" && PLUGIN_TASK_ERROR_CAUSE_SET.has(record.cause)
          ? record.cause as PluginTaskErrorCause : undefined;
        const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;
        return {
          operation,
          ...(errorCode ? { errorCode } : {}),
          ...(rpcErrorCode ? { rpcErrorCode } : {}),
          ...(workspaceFailureReason ? { workspaceFailureReason } : {}),
          ...(cause ? { cause } : {}),
          ...(retryable !== undefined ? { retryable } : {}),
        };
      }
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

export function buildPluginTaskOperationError(
  operationKind: PluginEnvironmentTaskOperation["kind"],
  error: unknown,
  extras?: {
    credentialHandoffReason?: string | null;
    credentialWritebackDiagnostic?: unknown;
  },
): Error {
  const innerPluginTaskError = readPluginTaskError(error);
  const code = readEnvironmentTaskErrorCode(error);
  const workspaceFailureReason = readWorkspaceOperationFailureReason(error);
  const rpcErrorCode = readPluginRpcErrorCodeName(error);
  const classification = classifyPluginTaskRpcError(error, rpcErrorCode, code, workspaceFailureReason);
  const pluginTaskError: PluginTaskOperationErrorMetadata = innerPluginTaskError ?? {
    operation: operationKind,
    ...(code ? { errorCode: code } : {}),
    ...(rpcErrorCode ? { rpcErrorCode } : {}),
    ...(workspaceFailureReason ? { workspaceFailureReason } : {}),
    ...(classification.cause ? { cause: classification.cause } : {}),
    ...(classification.retryable !== undefined ? { retryable: classification.retryable } : {}),
  };
  const message = pluginTaskOperationFailureMessage(pluginTaskError, code, workspaceFailureReason);
  return Object.assign(new Error(message), {
    ...(code
      ? { data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError(code)) }
      : workspaceFailureReason
        ? { data: workspaceOperationErrorData(new PluginWorkspaceOperationError(workspaceFailureReason)) }
        : {}),
    pluginTaskError,
    ...(extras?.credentialHandoffReason ? { credentialHandoffReason: extras.credentialHandoffReason } : {}),
    ...(extras?.credentialWritebackDiagnostic ? { credentialWritebackDiagnostic: extras.credentialWritebackDiagnostic } : {}),
  });
}
