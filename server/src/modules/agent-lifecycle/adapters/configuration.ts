import { isDeepStrictEqual } from "node:util";
import { conflict } from "../../../errors.js";
import { agentConfigurationRevision } from "../../../lib/agent-configuration-revision.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { agentRecordQueries, adapterConfigWithoutInstructions, AGENT_CONFIGURATION_FIELDS, jsonEqual, type AgentConfigurationPatch, type UpdateAgentOptions } from "../../../lib/agent-records.js";
import type { ActivityPublication } from "../../../types/activity-publication.js";
import { AgentLifecycleConflict, canConfigureAgentConnection } from "../domain/policy.js";
import type { LifecycleEffects } from "./effects.js";

export async function detachDeletedSecretFromAgentConfig(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  companyId: string,
  agentId: string,
  configPath: string[],
  secretId: string,
) {
  const ref = JSON.stringify({ type: "secret_ref", secretId });
  const path = sql`array[${sql.join(configPath.map((key) => sql`${key}::text`), sql`, `)}]`;
  const [updated] = await tx.update(agents)
    .set({ adapterConfig: sql`${agents.adapterConfig} #- ${path}`, updatedAt: new Date() })
    .where(and(
      eq(agents.companyId, companyId),
      eq(agents.id, agentId),
      sql`(${agents.adapterConfig} #> ${path}) @> ${ref}::jsonb`,
    ))
    .returning({ id: agents.id });
  return Boolean(updated);
}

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
  const patched = <K extends "adapterType" | "adapterConfig" | "runtimeConfig" | "defaultEnvironmentId">(key: K) =>
    Object.prototype.hasOwnProperty.call(patch, key) && !jsonEqual(patch[key], current[key]);
  const environmentChanged = patched("defaultEnvironmentId");
  const changed = environmentChanged || patched("adapterType") || patched("adapterConfig") || patched("runtimeConfig");
  const executionChanged = environmentChanged || patched("adapterType") || patched("runtimeConfig") || patched("adapterConfig")
    && !jsonEqual(adapterConfigWithoutInstructions(patch.adapterConfig), adapterConfigWithoutInstructions(current.adapterConfig));
  const settingUp = current.lifecycleHolds.includes("setup");
  const needsEnvironmentSetup = environmentChanged && ["ready", "preparing", "verifying"].includes(current.lifecycleState)
    && await effects.environmentChangeRequiresSetup(tx, current.defaultEnvironmentId, patch.defaultEnvironmentId, current.lifecycleRequiredPluginIds);
  const pauseForEnvironment = needsEnvironmentSetup && current.lifecycleState === "ready";
  const draft = changed && current.lifecycleHolds.length === 1 && settingUp
    && ["paused", "preparing", "verifying"].includes(current.lifecycleState);
  const draftNeedsPreparation = draft
    && await effects.setupRequiresPreparation(tx, current.companyId,
      Object.prototype.hasOwnProperty.call(patch, "defaultEnvironmentId") ? patch.defaultEnvironmentId : current.defaultEnvironmentId,
      { adapterType: patch.adapterType ?? current.adapterType,
        adapterConfig: Object.prototype.hasOwnProperty.call(patch, "adapterConfig") ? patch.adapterConfig : current.adapterConfig });
  const prepareSetup = draftNeedsPreparation && (current.lifecycleState === "paused" || needsEnvironmentSetup);
  const stopSetup = draft && !draftNeedsPreparation && current.lifecycleState !== "paused";
  const prepareEnvironment = needsEnvironmentSetup && !settingUp && !pauseForEnvironment;
  const reverify = executionChanged && !settingUp && current.lifecycleState === "verifying";
  const invalidate = prepareSetup || stopSetup || prepareEnvironment || pauseForEnvironment || reverify
    || changed && current.lifecycleState === "resuming";
  if(prepareSetup&&!canConfigureAgentConnection(current))await effects.beforeConnectionEligibilityRestore?.(tx,current.companyId,current.id);
  if (pauseForEnvironment) await effects.beforeStatusChange(tx, current.companyId, id, current.status, "paused");
  if (invalidate) await effects.notifyWork(tx);
  const [updated] = await tx.update(agents).set({ ...patch, updatedAt: new Date(), ...(invalidate ? {
    lifecycleVersion: current.lifecycleVersion + 1, lifecycleError: null,
    ...(prepareSetup || prepareEnvironment ? { lifecycleState: "preparing" as const } : {}),
    ...(pauseForEnvironment ? { lifecycleState: "pausing" as const, status: "paused", pausedAt: new Date() } : {}),
    ...(stopSetup ? { lifecycleState: "pausing" as const } : {}),
    lifecycleOperation: { ...current.lifecycleOperation!,
      responsibleUserId: options?.responsibleUserId ?? options?.recordRevision?.createdByUserId ?? current.lifecycleOperation?.responsibleUserId,
      id: randomUUID(), hostComplete: false,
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

function assertConfigurationFields(data: AgentConfigurationPatch) {
  if (Object.keys(data).some(field => !AGENT_CONFIGURATION_FIELDS.some(allowed => allowed === field))) {
    throw new AgentLifecycleConflict("Unsupported configuration field; use the command that owns this field, such as a lifecycle command");
  }
}
