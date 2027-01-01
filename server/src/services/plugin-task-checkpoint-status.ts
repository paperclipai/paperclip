import { pluginTaskResumeRefused } from "./plugin-task-resume.js";

import { readPluginTaskCheckpointStatus, type PluginTaskCheckpointStatusMetadata } from "./plugin-checkpoint-status-diagnostics.js";

/** A provider's attestation about a plugin task's saved checkpoint. */
export type { PluginTaskCheckpointStatusMetadata } from "./plugin-checkpoint-status-diagnostics.js";

const unconfirmedPluginCheckpointStatuses = new WeakMap<Error, PluginTaskCheckpointStatusMetadata>();

export function createUnconfirmedPluginCheckpointError(status: PluginTaskCheckpointStatusMetadata): Error {
  const metadata: PluginTaskCheckpointStatusMetadata = readPluginTaskCheckpointStatus({
    ...status, executionStopped: status.executionStopped === true,
  }) ?? { executionStopped: false };
  const error = Object.assign(pluginTaskResumeRefused("checkpoint_status_unconfirmed"), {
    pluginTaskCheckpointStatus: metadata,
  });
  unconfirmedPluginCheckpointStatuses.set(error, metadata);
  return error;
}

/**
 * Returns true only when `executeEnvironmentTask` refused `checkpoint_status_unconfirmed`
 * after the provider explicitly attested both `executionStopped: true` and
 * `sessionStateAvailable: false`. An omitted `sessionStateAvailable` remains unknown
 * and fails closed.
 */
export function isConfirmedStoppedUnavailablePluginCheckpoint(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = unconfirmedPluginCheckpointStatuses.get(error);
  return status?.executionStopped === true && status.sessionStateAvailable === false;
}
