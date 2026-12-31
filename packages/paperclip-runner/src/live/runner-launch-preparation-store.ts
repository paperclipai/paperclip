import { resolve } from "node:path";
import type { DurableRecoveryIdentity } from "../contracts/durable-recovery.js";
import { parseNativeRuntimeContext, type NativeRuntimeContextSnapshot } from "../contracts/runtime-context.js";
import { readPrivateFile, durableRecoveryInternals } from "../control-plane/durable-prp-control-plane.js";
import { atomicPrivateWrite, atomicPrivateWriteAsync } from "../control-plane/staged-private-write.js";
import { retargetPreparedRunnerProviderLaunch, runnerLaunchRequirementsDigest, validatePreparedRunnerLaunch,
  type PreparedRunnerProviderLaunch, type RunnerProviderLaunchRequirements } from "./runner-provider-launch.js";

interface LaunchPreparation {
  requirements: RunnerProviderLaunchRequirements;
  prepared: PreparedRunnerProviderLaunch;
}

const schema = "paperclip.runner.launch-preparation-store.v1";
const saveQueues = new Map<string, Promise<void>>();
const sameIdentity = (left: DurableRecoveryIdentity, right: DurableRecoveryIdentity) =>
  Object.keys(right).every(key => left[key as keyof DurableRecoveryIdentity] === right[key as keyof DurableRecoveryIdentity]);
const sameSessionLineage = (left: DurableRecoveryIdentity, right: DurableRecoveryIdentity) =>
  left.runnerInstanceId === right.runnerInstanceId &&
  left.environmentLeaseId === right.environmentLeaseId &&
  left.normalizedSessionId === right.normalizedSessionId;

/** Keep the current and previous run through an interrupted authority handoff. */
export class RunnerLaunchPreparationStore {
  readonly #path: string;
  constructor(directory: string) { this.#path = resolve(directory, "launch-preparation.json"); }

  #read(): LaunchPreparation[] {
    const contents = readPrivateFile(this.#path);
    if (contents === null) return [];
    const value = JSON.parse(contents);
    if (value?.schema !== schema || !Array.isArray(value.entries) || value.entries.length > 2) {
      throw new Error("runner_launch_recovery_requirements_unavailable");
    }
    for (const entry of value.entries) {
      if (entry?.requirements?.schema !== "paperclip.runner.launch-requirements.v1"
        || !entry.requirements.identity) throw new Error("runner_launch_recovery_requirements_unavailable");
      validatePreparedRunnerLaunch(entry.requirements, entry.prepared);
    }
    return value.entries;
  }

  load(
    identity: DurableRecoveryIdentity,
    expectedConfigurationId?: string,
    recordedRuntimeContext?: NativeRuntimeContextSnapshot | null,
  ): LaunchPreparation | undefined {
    const entries = this.#read();
    const exact = entries.find(entry => sameIdentity(entry.requirements.identity, identity));
    if (exact) return exact;
    if (!expectedConfigurationId) return undefined;
    const compatible = entries.find(
      entry =>
        sameSessionLineage(entry.requirements.identity, identity) &&
        entry.prepared.configurationId === expectedConfigurationId,
    );
    if (!compatible) return undefined;
    let runtimeContext = compatible.requirements.runtimeContext;
    if (
      recordedRuntimeContext !== undefined &&
      runtimeContext !== null &&
      recordedRuntimeContext !== null
    ) {
      const parsedRecorded = parseNativeRuntimeContext(recordedRuntimeContext);
      runtimeContext = {
        ...runtimeContext,
        mcp: structuredClone(parsedRecorded.mcp),
        aggregateDigest: parsedRecorded.aggregateDigest,
      };
    }
    const requirements: RunnerProviderLaunchRequirements = {
      ...compatible.requirements,
      identity: structuredClone(identity),
      runtimeContext,
    };
    const prepared = retargetPreparedRunnerProviderLaunch(compatible.prepared, requirements);
    return { requirements, prepared };
  }

  #prepareSave(
    requirements: RunnerProviderLaunchRequirements,
    prepared: PreparedRunnerProviderLaunch,
    activeIdentity: DurableRecoveryIdentity,
    options?: { replaceExisting?: boolean; activeConfigurationId?: string },
  ): string | null {
    validatePreparedRunnerLaunch(requirements, prepared);
    const entries = this.#read();
    const existing = entries.find(entry => sameIdentity(entry.requirements.identity, requirements.identity));
    const changed = Boolean(
      existing && (runnerLaunchRequirementsDigest(existing.requirements) !== runnerLaunchRequirementsDigest(requirements)
        || existing.prepared.configurationId !== prepared.configurationId
        || durableRecoveryInternals.canonicalJson(existing.prepared) !== durableRecoveryInternals.canonicalJson(prepared)),
    );
    if (changed && options?.replaceExisting !== true) {
      throw new Error("runner_prepared_launch_recovery_changed");
    }
    if (existing && !changed) return null;
    const exactActive = entries.find(entry =>
      sameIdentity(entry.requirements.identity, activeIdentity) &&
      !sameIdentity(entry.requirements.identity, requirements.identity));
    let active = exactActive;
    if (!active && !sameIdentity(activeIdentity, requirements.identity)) {
      const compatibleActive = entries.find(
        entry =>
          sameSessionLineage(entry.requirements.identity, activeIdentity) &&
          !sameIdentity(entry.requirements.identity, requirements.identity) &&
          (options?.activeConfigurationId !== undefined
            ? entry.prepared.configurationId === options.activeConfigurationId
            : entries.length === 1),
      );
      if (compatibleActive) {
        const activeRequirements: RunnerProviderLaunchRequirements = {
          ...compatibleActive.requirements,
          identity: structuredClone(activeIdentity),
        };
        active = {
          requirements: activeRequirements,
          prepared: retargetPreparedRunnerProviderLaunch(compatibleActive.prepared, activeRequirements),
        };
      }
    }
    return JSON.stringify({
      schema,
      entries: [{ requirements, prepared }, ...(active ? [active] : [])],
    });
  }

  save(
    requirements: RunnerProviderLaunchRequirements,
    prepared: PreparedRunnerProviderLaunch,
    activeIdentity: DurableRecoveryIdentity,
    options?: { replaceExisting?: boolean; activeConfigurationId?: string },
  ): void {
    const payload = this.#prepareSave(requirements, prepared, activeIdentity, options);
    if (payload !== null) atomicPrivateWrite(this.#path, payload);
  }

  async saveAsync(
    requirements: RunnerProviderLaunchRequirements,
    prepared: PreparedRunnerProviderLaunch,
    activeIdentity: DurableRecoveryIdentity,
    options?: { replaceExisting?: boolean; activeConfigurationId?: string },
  ): Promise<void> {
    const previous = saveQueues.get(this.#path) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const payload = this.#prepareSave(requirements, prepared, activeIdentity, options);
      if (payload !== null) await atomicPrivateWriteAsync(this.#path, payload);
    });
    saveQueues.set(this.#path, task);
    try {
      await task;
    } finally {
      if (saveQueues.get(this.#path) === task) {
        saveQueues.delete(this.#path);
      }
    }
  }
}
