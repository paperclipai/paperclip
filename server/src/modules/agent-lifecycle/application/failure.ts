import { readAiConnectionConfigurationFailure } from "../../../lib/ai-connection-configuration-failure.js";
import type { LifecycleFailure } from "./ports.js";

// Only fixed text may leave this boundary. Provider errors can contain secrets.
const connectionReasons = {
  ai_connection_responsible_user_missing: "Set the responsible user before selecting this agent's AI connection.",
  ai_connection_default_missing: "Connect an AI account and choose the responsible user's personal default for this provider.",
  ai_connection_missing: "The selected AI connection is unavailable. Choose an available connection in Configuration.",
  ai_connection_incompatible: "Choose an AI connection compatible with this agent's harness and model in Configuration.",
  ai_connection_unavailable: "Reconnect or validate the selected AI account in Configuration.",
  ai_connection_credential_not_shared: "The credential is not shared with the responsible user. Ask its owner for access or choose an authorized connection.",
} as const;
const reasons = {
  harness_test_failed: "The execution test did not pass. Open Configuration and run the agent test to inspect the failed checks.",
  ai_connection_required: "This agent's environment requires a managed AI connection and an isolated Runner home. Check both in Configuration, then retry.",
  harness_auth_failed: "Authentication failed. Check the agent's AI connection or sign in to its execution tool, then retry.",
  harness_model_unavailable: "The selected model is unavailable. Choose a model supported by the agent's AI connection in Configuration, then retry.",
  harness_command_unavailable: "The execution command was not found. Check the command and its installation in the agent's environment, then retry.",
  harness_cwd_invalid: "The working directory is unavailable. Check the working directory in Configuration, then retry.",
  harness_probe_timed_out: "The execution test timed out. Paperclip will retry automatically. If this continues, run the agent test in Configuration.",
  harness_probe_unexpected_output: "The execution test did not return the expected response. Run the agent test in Configuration to inspect the failed checks.",
  runner_revision_mismatch: "The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically.",
  test_environment_unavailable: "The test environment is unavailable. Check the agent's environment in Configuration. Paperclip will retry automatically.",
  required_plugin_unavailable: "A required plugin is unavailable. Check the plugin's status in Settings. Paperclip will retry automatically.",
  invalid_lifecycle_result: "A required plugin returned an invalid result. Check the plugin's status in Settings. Paperclip will retry automatically.",
} as const;

const transientCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "40001", "40P01", "53300", "57P01"]);
const configurationFailures = new Set([
  "ai_connection_required", "harness_auth_failed", "harness_model_unavailable",
  "harness_command_unavailable", "harness_cwd_invalid", "harness_probe_unexpected_output",
]);

const stopPendingReasons = {
  run_not_terminal: "a run to reach a terminal state",
  run_executing_here: "the local executor to finish stopping and cleaning up",
  run_controller_lease_held: "the run controller to release its lease",
  environment_lease_release_deferred: "a deferred environment release to complete",
  environment_lease_unreleased: "the execution environment to finish cleanup",
  native_finalization_owned: "the native finalization owner to finish",
  native_controller_alive: "the native controller process to stop",
  native_finalization_release_raced: "the native finalization owner to be reconciled",
  remote_stop_unconfirmed: "confirmation that the remote execution stopped",
  run_process_alive: "the run process or process group to stop",
  native_stop_unproven: "native execution stop proof",
  legacy_stop_unproven: "legacy execution stop proof",
  host_step_pending: "the host Stop step to complete",
  plugin_step_pending: "a required plugin Stop step to complete",
} as const;

export function lifecyclePendingMessage(context: Pick<LifecycleFailure, "phase">, pendingReason: string): string | null {
  if (!["pausing", "terminating", "cleaning_up"].includes(context.phase ?? "")) return null;
  const code = pendingReason.split(":", 1)[0];
  const reason = Object.hasOwn(stopPendingReasons, code)
    ? stopPendingReasons[code as keyof typeof stopPendingReasons] : "execution cleanup to be confirmed";
  return `Agent Stop is waiting for ${reason}. Paperclip will check again automatically. New work remains blocked until this step finishes.`;
}

export function lifecycleVerificationNeedsRetry(context: LifecycleFailure, error: unknown): boolean {
  const code = lifecycleFailureCode(error) ?? "";
  return ["verifying", "resuming"].includes(context.phase ?? "") && context.stage === "host"
    && (readAiConnectionConfigurationFailure(error) !== null || context.phase === "verifying"
      && (configurationFailures.has(code) || (code === "harness_test_failed" && (context.verificationFailures ?? 0) >= 3)));
}

export function lifecycleFailureCode(error: unknown): string | undefined {
  const selectionFailure = readAiConnectionConfigurationFailure(error);
  if (selectionFailure) return selectionFailure;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return [candidate?.code, candidate?.cause?.code].find((code): code is string =>
    typeof code === "string" && (Object.hasOwn(reasons, code) || transientCodes.has(code)));
}

export function lifecycleFailureMessage(context: LifecycleFailure, error: unknown): string {
  const phases = {
    preparing: "Agent preparation", verifying: "Execution configuration check", pausing: "Stopping agent execution",
    resuming: "Starting agent resources", terminating: "Stopping agent execution", cleaning_up: "Agent resource cleanup",
  };
  const phase = context.phase && Object.hasOwn(phases, context.phase)
    ? phases[context.phase as keyof typeof phases] : "Agent setup";
  const step = context.stage === "plugin" ? `${phase}: required plugin step`
    : context.stage === "select_plugins" ? `${phase}: finding required plugins`
    : ["save_plugins", "complete_host", "complete_plugin", "transition"].includes(context.stage)
      ? `${phase}: saving progress` : phase;
  const code = lifecycleFailureCode(error);
  const reason = code && Object.hasOwn(connectionReasons, code) ? connectionReasons[code as keyof typeof connectionReasons]
    : code && Object.hasOwn(reasons, code) ? reasons[code as keyof typeof reasons]
    : "Paperclip could not complete this step. It will retry automatically. If this continues, contact your instance administrator.";
  return `${step} failed. ${reason}${lifecycleVerificationNeedsRetry(context, error)
    ? " Automatic verification is paused. Update Configuration or choose Retry now." : ""}`;
}
