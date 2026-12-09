import type { AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { readEnvironmentTaskErrorCode } from "@paperclipai/plugin-sdk";
import {
  RUNTIME_UPDATE_WAIT_RETRY_REASON,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  WORKSPACE_RUNTIME_UPDATING_RETRY,
} from "./workspace-provider-failure.js";

export const RUNNER_REVISION_MISMATCH_CODE = "runner_revision_mismatch";
export const COMPUTER_UPDATING_CODE = "computer_updating";

export const RUNNER_REVISION_WAIT_RETRY_REASON = "runner_revision_wait";

export const UPGRADE_WAIT_RETRY_REASONS: ReadonlySet<string> = new Set([
  RUNNER_REVISION_WAIT_RETRY_REASON,
  RUNTIME_UPDATE_WAIT_RETRY_REASON,
]);

export function isUpgradeWaitRetryReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && UPGRADE_WAIT_RETRY_REASONS.has(reason);
}

export const UPGRADE_WAIT_CALM_MESSAGE = "Computer is updating — waiting to start";

export const RUNNER_REVISION_MISMATCH_RETRY = {
  retryReason: RUNNER_REVISION_WAIT_RETRY_REASON, wakeReason: "runner_revision_retry", maxAttempts: 10, delayMs: 60_000,
} as const;

export const COMPUTER_UPDATING_RETRY = WORKSPACE_RUNTIME_UPDATING_RETRY;

export function isRunnerRevisionMismatch(error: unknown): boolean {
  return readEnvironmentTaskErrorCode(error) === RUNNER_REVISION_MISMATCH_CODE;
}

export function isComputerUpdating(error: unknown): boolean {
  return readEnvironmentTaskErrorCode(error) === COMPUTER_UPDATING_CODE;
}

export function upgradeWaitRetryForErrorCode(errorCode: string | null | undefined) {
  if (errorCode === RUNNER_REVISION_MISMATCH_CODE) return RUNNER_REVISION_MISMATCH_RETRY;
  if (errorCode === COMPUTER_UPDATING_CODE || errorCode === WORKSPACE_RUNTIME_UPDATING_CODE) {
    return WORKSPACE_RUNTIME_UPDATING_RETRY;
  }
  return null;
}

export function runnerRevisionMismatchTestResult(adapterType: string, testedAt = new Date().toISOString()): AdapterEnvironmentTestResult {
  return { adapterType, status: "fail", testedAt, checks: [{ code: RUNNER_REVISION_MISMATCH_CODE, level: "error", retryable: true,
    message: "The remote Runner does not match this Paperclip version yet. Paperclip will check again after the Runner update." }] };
}

export function computerUpdatingTestResult(adapterType: string, testedAt = new Date().toISOString()): AdapterEnvironmentTestResult {
  return { adapterType, status: "fail", testedAt, checks: [{ code: COMPUTER_UPDATING_CODE, level: "error", retryable: true,
    message: "The agent computer is currently updating. Paperclip will check again once the update finishes." }] };
}
