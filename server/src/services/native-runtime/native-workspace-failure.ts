import { classifyWorkspaceRestoreFailure } from "@paperclipai/adapter-utils/workspace-restore-merge";
import {
  REMOTE_WORKSPACE_SANDBOX_DISK_FULL_CODE,
  remoteWorkspaceFailureCause,
  sandboxProviderFailureLabel,
} from "../remote-workspace-transport.js";
import {
  findWorkspaceProviderFailure,
  isRetryableWorkspaceProviderFailureKindAndReason,
} from "../workspace-provider-failure.js";
import { HttpError } from "../../errors.js";
import { isPluginWorkspaceFinalizationError } from "./native-plugin-workspace-finalization.js";

export type NativeWorkspaceFailureCode =
  | "workspace_sync_out_failed"
  | "workspace_sync_out_unrecoverable"
  | "workspace_sync_out_unsafe_archive";

export type WorkspaceSaveRestCause =
  | "sandbox_disk_full"
  | "git_operation_in_progress";

export const REMOTE_WORKSPACE_GIT_OPERATION_IN_PROGRESS_CODE =
  "remote_workspace_archive_git_operation_in_progress";

function readFailureText(value: unknown): string {
  return typeof value === "string"
    ? value.trim()
    : value instanceof Error
      ? value.message.trim()
      : "";
}

/**
 * A workspace with an unfinished Git operation (such as a conflicted merge or
 * rebase) fails every copy-back attempt the same way: nothing finishes or
 * aborts the Git operation between automatic attempts.
 */
export function isWorkspaceGitOperationInProgress(value: unknown): boolean {
  const text = readFailureText(value);
  return text === REMOTE_WORKSPACE_GIT_OPERATION_IN_PROGRESS_CODE
    || text.startsWith(`${REMOTE_WORKSPACE_GIT_OPERATION_IN_PROGRESS_CODE}:`);
}

/**
 * Deterministic workspace-save refusals that repeat identically across
 * automatic attempts because the sandbox state does not change between tries.
 */
export function workspaceSaveRestCause(value: unknown): WorkspaceSaveRestCause | null {
  const text = readFailureText(value);
  if (text.startsWith(`${REMOTE_WORKSPACE_SANDBOX_DISK_FULL_CODE}:`)) return "sandbox_disk_full";
  if (isWorkspaceGitOperationInProgress(text)) return "git_operation_in_progress";
  return null;
}

/** Keep initial and recovered copy-back failures on the same retry policy. */
export function classifyNativeWorkspaceFailure(error: unknown): {
  code: NativeWorkspaceFailureCode;
  failureCode: `native_${NativeWorkspaceFailureCode}`;
  permanent: boolean;
} {
  const message = readFailureText(error);
  const code: NativeWorkspaceFailureCode =
    message === "workspace_sync_out_unrecoverable" || message.includes("daytona_sandbox_not_found")
      || classifyWorkspaceRestoreFailure(error) === "restore_invalid_metadata"
      ? "workspace_sync_out_unrecoverable"
      : message === "workspace_sync_out_unsafe_archive" || classifyWorkspaceRestoreFailure(error) === "restore_unsafe_archive"
        ? "workspace_sync_out_unsafe_archive"
        : "workspace_sync_out_failed";
  return { code, failureCode: `native_${code}`, permanent: code !== "workspace_sync_out_failed" };
}

const SAFE_INTERNAL_WORKSPACE_CAUSE_RE = /^(?:remote_workspace|native_workspace)_[a-z_]{1,80}$/;
const WORKSPACE_FAILURE_CAUSE_RE = /^(?:remote_workspace|native_post_result|native_workspace|plugin_workspace)_[a-z_]+(?::[A-Za-z0-9_=;:,.() -]*)?$/;

/**
 * A workspace copy-back cause is server-built text in a fixed grammar (see
 * remoteWorkspaceFailureCause, workspaceFinalizationFailureCause, and the
 * native post-result diagnostic). Re-check the shape before it reaches the run:
 * no paths, no line breaks, bounded length.
 */
export function readWorkspaceFailureCause(value: unknown): string | null {
  return typeof value === "string" && value.length <= 1024 && WORKSPACE_FAILURE_CAUSE_RE.test(value)
    ? value
    : null;
}

function readDetailsCode(details: unknown): string | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const code = (details as Record<string, unknown>).code;
  return typeof code === "string" && /^[a-z][a-z0-9_]{1,63}$/.test(code) ? code : null;
}

export function boundedRemoteWorkspaceCause(
  error: unknown,
  fallbackPrefix: "remote_workspace_save_failed" | "native_workspace_sync_failed" | "remote_workspace_target_failed",
): string {
  const remoteCause = remoteWorkspaceFailureCause(error);
  if (remoteCause) return remoteCause;
  const message = error instanceof Error ? error.message.trim() : "";
  if (SAFE_INTERNAL_WORKSPACE_CAUSE_RE.test(message)) return message;
  if (message === "workspace_sync_out_unrecoverable") {
    return fallbackPrefix === "remote_workspace_save_failed"
      ? "remote_workspace_sync_unrecoverable"
      : "native_workspace_sync_unrecoverable";
  }
  const { label, code, status } = sandboxProviderFailureLabel(error);
  return `${fallbackPrefix}: transport=${label}${code ? ` code=${code}` : ""}${status !== null ? ` status=${status}` : ""}`;
}

const TRANSIENT_PLUGIN_INSPECTION_CAUSE_RE = /^plugin_workspace_inspection_failed: kind=([a-z_]+)(?: reason=([a-z_]+))?$/;

/**
 * Transient plugin workspace provider/transport failures during finalization
 * (such as `remote_incomplete`, `runtime_unavailable`, or RPC timeout) can
 * recover on a longer automatic backoff without stranding the accepted result.
 */
export function isTransientPluginWorkspaceFinalizationCause(value: unknown): boolean {
  const match = TRANSIENT_PLUGIN_INSPECTION_CAUSE_RE.exec(readFailureText(value));
  if (!match) return false;
  return isRetryableWorkspaceProviderFailureKindAndReason(match[1]!, match[2] ?? null);
}

export function pluginWorkspaceFailureCause(
  code: "plugin_workspace_inspection_failed" | "plugin_workspace_branch_mismatch" | "plugin_workspace_owner_mismatch",
  error: unknown,
): string {
  if (isPluginWorkspaceFinalizationError(error)) return error.code;
  const providerFailure = findWorkspaceProviderFailure(error);
  if (providerFailure) {
    return `${code}: kind=${providerFailure.kind}${providerFailure.reason ? ` reason=${providerFailure.reason}` : ""}`;
  }
  if (error instanceof HttpError) {
    const detailCode = readDetailsCode(error.details);
    return `${code}: status=${error.status}${detailCode ? ` reason=${detailCode}` : ""}`;
  }
  const { label, code: errCode, status } = sandboxProviderFailureLabel(error);
  return `${code}: transport=${label}${errCode ? ` code=${errCode}` : ""}${status !== null ? ` status=${status}` : ""}`;
}

export function workspaceFinalizationFailureCause(
  error: unknown,
  options: {
    usesPluginWorkspaceFinalization?: boolean;
    remoteWorkspaceAuthority?: boolean;
    pluginFailureCode?: "plugin_workspace_branch_mismatch" | "plugin_workspace_owner_mismatch";
  } = {},
): string {
  if (options.pluginFailureCode || isPluginWorkspaceFinalizationError(error)) {
    return pluginWorkspaceFailureCause(
      options.pluginFailureCode ?? (isPluginWorkspaceFinalizationError(error) ? error.code : "plugin_workspace_inspection_failed"),
      error,
    );
  }
  const remoteCause = remoteWorkspaceFailureCause(error);
  if (remoteCause) return remoteCause;
  if (options.usesPluginWorkspaceFinalization && !options.remoteWorkspaceAuthority) {
    return pluginWorkspaceFailureCause("plugin_workspace_inspection_failed", error);
  }
  return boundedRemoteWorkspaceCause(
    error,
    options.remoteWorkspaceAuthority ? "remote_workspace_save_failed" : "native_workspace_sync_failed",
  );
}
