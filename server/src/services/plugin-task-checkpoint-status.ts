import { pluginTaskResumeRefused } from "./plugin-task-resume.js";

/** A provider's attestation about a plugin task's saved checkpoint. */
export interface PluginTaskCheckpointStatusMetadata {
  executionStopped: boolean;
  sessionStateAvailable?: boolean;
}

const unconfirmedPluginCheckpointStatuses = new WeakMap<Error, PluginTaskCheckpointStatusMetadata>();

export function createUnconfirmedPluginCheckpointError(status: PluginTaskCheckpointStatusMetadata): Error {
  const metadata: PluginTaskCheckpointStatusMetadata = {
    executionStopped: status.executionStopped === true,
    ...(typeof status.sessionStateAvailable === "boolean"
      ? { sessionStateAvailable: status.sessionStateAvailable }
      : {}),
  };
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
