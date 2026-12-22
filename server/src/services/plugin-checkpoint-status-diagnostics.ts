/**
 * The provider status attestation behind a `checkpoint_status_unconfirmed`
 * refusal. Exact checkpoint resume reads the retained predecessor task's
 * status and refuses unless it is both stopped and still holds its session.
 * Which of those it lacked decides the follow-up: a task that is still running
 * needs stopping, while a stopped task that does not report availability
 * is a provider contract gap. The values are closed vocabulary.
 */

/** Mirrors the plugin SDK's environment task `status.phase` enum. */
export const PLUGIN_TASK_STATUS_PHASES = [
  "preparing", "running", "completed", "failed", "cancelled", "interrupted",
] as const;

export type PluginTaskStatusPhase = typeof PLUGIN_TASK_STATUS_PHASES[number];

export interface PluginTaskCheckpointStatusMetadata {
  executionStopped: boolean;
  sessionStateAvailable?: boolean;
  /** The provider's task phase. Absent when the answer was not a `status` result. */
  phase?: PluginTaskStatusPhase;
}

const phases: ReadonlySet<string> = new Set(PLUGIN_TASK_STATUS_PHASES);

export function readPluginTaskCheckpointStatus(value: unknown): PluginTaskCheckpointStatusMetadata | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const { executionStopped, sessionStateAvailable, phase } = value as Record<string, unknown>;
    if (typeof executionStopped !== "boolean") return null;
    return {
      executionStopped,
      ...(typeof sessionStateAvailable === "boolean" ? { sessionStateAvailable } : {}),
      ...(typeof phase === "string" && phases.has(phase) ? { phase: phase as PluginTaskStatusPhase } : {}),
    };
  } catch {
    return null;
  }
}

/** Reads the attestation that `createUnconfirmedPluginCheckpointError` attached, through `cause` links. */
export function readUnconfirmedPluginCheckpointStatus(error: unknown): PluginTaskCheckpointStatusMetadata | null {
  let candidate = error;
  for (let depth = 0; depth < 5 && candidate && typeof candidate === "object"; depth++) {
    try {
      const record = candidate as Record<string, unknown>;
      const status = readPluginTaskCheckpointStatus(record.pluginTaskCheckpointStatus);
      if (status) return status;
      candidate = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}
