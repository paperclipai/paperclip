import { isDeepStrictEqual } from "node:util";
import { conflict } from "../../../errors.js";
import { agentConfigurationRevision } from "../../../lib/agent-configuration-revision.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { agentRecordQueries, AGENT_CONFIGURATION_FIELDS, jsonEqual, type AgentConfigurationPatch, type UpdateAgentOptions } from "../../../lib/agent-records.js";
import type { ActivityPublication } from "../../../types/activity-publication.js";
import { AgentLifecycleConflict, canConfigureAgentConnection } from "../domain/policy.js";
import type { LifecycleEffects } from "./effects.js";
import type { LifecycleAgent } from "../application/ports.js";

export async function updateAgentConfiguration(tx: Db, effects: LifecycleEffects, id: string, data: AgentConfigurationPatch, options?: UpdateAgentOptions, publications: ActivityPublication[] = []) {
  if (!("nestedIndex" in tx)) throw new AgentLifecycleConflict("Configuration integration requires a database transaction");
  assertConfigurationFields(data);
  options = await effects.lockConfigurationInteractions(tx, id, data, options);
  const [current] = await tx.select().from(agents).where(eq(agents.id, id)).for("no key update");
  if (!current) return null;
  if (options?.expectedConfigurationRevision && options.expectedConfigurationRevision !== agentConfigurationRevision(current)) {
    throw conflict("Agent configuration changed while you were editing. Reload the saved configuration and apply your changes again.");
  }
  if (options?.expectedConfiguration && Object.entries(options.expectedConfiguration).some(([key, value]) =>
    !isDeepStrictEqual(current[key as keyof typeof current], value))) {
    throw conflict("Agent configuration changed while saving. Refresh the roster and review the changes again.");
  }
  const patch = await effects.prepareConfiguration(tx, current, data, options);
  assertConfigurationFields(patch);
  const changed = ["adapterType", "adapterConfig", "runtimeConfig", "defaultEnvironmentId"].some(key =>
    Object.prototype.hasOwnProperty.call(patch, key) && !jsonEqual(patch[key as keyof typeof patch], current[key as keyof typeof current]));
  const needsEnvironmentSetup = ["ready", "verifying"].includes(current.lifecycleState)
    && Object.prototype.hasOwnProperty.call(patch, "defaultEnvironmentId")
    && patch.defaultEnvironmentId !== current.defaultEnvironmentId
    && await effects.environmentChangeRequiresSetup(tx, current.defaultEnvironmentId, patch.defaultEnvironmentId, current.lifecycleRequiredPluginIds);
  const pauseForEnvironment = needsEnvironmentSetup && current.lifecycleState === "ready";
  const prepareEnvironment = needsEnvironmentSetup && !current.lifecycleHolds.includes("setup");
  const prepareSetup = changed && current.lifecycleHolds.length === 1 && current.lifecycleHolds[0] === "setup"
    && ["paused", "preparing", "verifying"].includes(current.lifecycleState)
    && await effects.setupRequiresPreparation(tx, current.companyId,
      Object.prototype.hasOwnProperty.call(patch, "defaultEnvironmentId") ? patch.defaultEnvironmentId : current.defaultEnvironmentId,
      { adapterType: patch.adapterType ?? current.adapterType,
        adapterConfig: Object.prototype.hasOwnProperty.call(patch, "adapterConfig") ? patch.adapterConfig : current.adapterConfig });
  const invalidate = changed && (["preparing", "verifying", "resuming"].includes(current.lifecycleState) || prepareSetup || pauseForEnvironment);
  if(prepareSetup&&!canConfigureAgentConnection(current))await effects.beforeConnectionEligibilityRestore?.(tx,current.companyId,current.id);
  if (pauseForEnvironment) await effects.beforeStatusChange(tx, current.companyId, id, current.status, "paused");
  if (invalidate) await effects.notifyWork(tx);
  const [updated] = await tx.update(agents).set({ ...patch, updatedAt: new Date(), ...(invalidate ? {
    lifecycleVersion: current.lifecycleVersion + 1, lifecycleError: null,
    ...(prepareSetup || prepareEnvironment ? { lifecycleState: "preparing" as const } : {}),
    ...(pauseForEnvironment ? { lifecycleState: "pausing" as const, status: "paused", pausedAt: new Date() } : {}),
    ...(!prepareSetup && current.lifecycleHolds.includes("setup") && ["preparing", "verifying"].includes(current.lifecycleState)
      ? { lifecycleState: "pausing" as const } : {}),
    lifecycleOperation: { ...current.lifecycleOperation!, id: randomUUID(), hostComplete: false,
      completedPluginIds: [], attempts: 0, leaseOwner: undefined, leaseUntil: undefined, leaseHolder: undefined,
      retryAt: undefined, retryRequired: undefined, verificationFailures: undefined,
      waitingForSignal: undefined, recheckRequested: undefined,
      // With no new hold, completed pause work resumes automatically, then verifies the new environment.
      ...(pauseForEnvironment ? { resumeState: "verifying" as const,
        pauseCause: { holds: current.lifecycleHolds, companyPauseReason: null } } : {}) },
  } : {}) }).where(eq(agents.id, id)).returning();
  if (pauseForEnvironment) await effects.recordStatus(tx, current.companyId, id, "idle", "paused");
  await effects.completeConfiguration(tx, current, updated, patch, options, publications);
  return agentRecordQueries(tx).getById(id);
}

/** Persist a binding written by the worker that owns the lifecycle operation. */
export async function setLifecycleAdapterConfigInTransaction(
  tx: Db, agent: LifecycleAgent, adapterConfig: Record<string, unknown>,
) {
  const operation = agent.lifecycleOperation;
  if (!("nestedIndex" in tx) || !operation?.leaseOwner ||
      (agent.lifecycleState !== "preparing" && agent.lifecycleState !== "cleaning_up")) {
    throw new AgentLifecycleConflict("A preparing or cleaning-up lifecycle operation must own the adapter binding");
  }
  const [updated] = await tx.update(agents).set({ adapterConfig, updatedAt: new Date() })
    .where(and(
      eq(agents.id, agent.id), eq(agents.companyId, agent.companyId),
      eq(agents.lifecycleState, agent.lifecycleState), eq(agents.lifecycleVersion, agent.lifecycleVersion),
      sql`${agents.lifecycleOperation}->>'id' = ${operation.id}`,
      sql`${agents.lifecycleOperation}->>'leaseOwner' = ${operation.leaseOwner}`,
    )).returning({ id: agents.id });
  if (!updated) throw new AgentLifecycleConflict("The lifecycle operation no longer owns the adapter binding");
}

function assertConfigurationFields(data: AgentConfigurationPatch) {
  if (Object.keys(data).some(field => !AGENT_CONFIGURATION_FIELDS.some(allowed => allowed === field))) {
    throw new AgentLifecycleConflict("Unsupported configuration field; use the command that owns this field, such as a lifecycle command");
  }
}
