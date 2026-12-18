import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  readPaperclipSkillSyncPreference,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import type { Db } from "@paperclipai/db";
import { skillVersionSelectionMap } from "../services/runtime-skill-selections.js";
import {
  annotateConnectorSkills,
  applyConnectorSkills,
  resolveConnectorAssignments,
} from "../services/connector-runtime.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainEnvBinding(value: unknown): value is { type: "plain"; value: string } {
  return isRecord(value) && value.type === "plain" && typeof value.value === "string";
}

function isUserSecretRefBinding(value: unknown): boolean {
  return isRecord(value) && value.type === "user_secret_ref";
}

export function resolveSkillListingAdapterConfig(
  skillListingEnvKeys: readonly string[] | undefined,
  rawAdapterConfig: Record<string, unknown>,
): { needsSecretResolution: boolean; config: Record<string, unknown> } {
  if (skillListingEnvKeys === undefined) {
    return { needsSecretResolution: true, config: rawAdapterConfig };
  }
  if (skillListingEnvKeys.length === 0) {
    return { needsSecretResolution: false, config: { ...rawAdapterConfig } };
  }
  const rawEnv = isRecord(rawAdapterConfig.env) ? rawAdapterConfig.env : null;
  if (!rawEnv) {
    return { needsSecretResolution: false, config: { ...rawAdapterConfig } };
  }
  const normalizedEnv: Record<string, string> = {};
  for (const key of skillListingEnvKeys) {
    if (!Object.prototype.hasOwnProperty.call(rawEnv, key)) continue;
    const binding = rawEnv[key];
    if (typeof binding === "string") {
      normalizedEnv[key] = binding;
    } else if (isPlainEnvBinding(binding)) {
      normalizedEnv[key] = binding.value;
    } else if (isUserSecretRefBinding(binding)) {
      continue;
    } else {
      return { needsSecretResolution: true, config: rawAdapterConfig };
    }
  }
  return {
    needsSecretResolution: false,
    config: { ...rawAdapterConfig, env: normalizedEnv },
  };
}

export interface AgentSkillConfigProjection {
  id: string;
  companyId: string;
  adapterType: string;
  adapterConfig: Record<string, unknown>;
}

export interface AgentRuntimeScopeProjection {
  id: string;
  companyId: string;
  adapterType: string;
}

export async function buildAgentSkillSnapshotPayload(input: {
  db: Db;
  agent: AgentSkillConfigProjection;
  adapterListSkills: (ctx: AdapterSkillContext) => Promise<AdapterSkillSnapshot>;
  skillListingEnvKeys?: readonly string[];
  resolveSecrets: () => Promise<{ config: Record<string, unknown> }>;
  getExperimentalSettings: () => Promise<{ enableBetaSkills?: boolean }>;
  listReadOnlyRuntimeSkillEntries?: (
    companyId: string,
    opts?: { versionSelections?: Map<string, string | null> },
  ) => Promise<PaperclipSkillEntry[]>;
  listRuntimeSkillEntries: (
    companyId: string,
    opts?: { materializeMissing?: boolean; versionSelections?: Map<string, string | null> },
  ) => Promise<PaperclipSkillEntry[]>;
  withAssignedSkillVersions: (
    snapshot: AdapterSkillSnapshot,
    adapterConfig: Record<string, unknown>,
  ) => AdapterSkillSnapshot;
}): Promise<AdapterSkillSnapshot> {
  const rawAdapterConfig = input.agent.adapterConfig;
  const preference = readPaperclipSkillSyncPreference(rawAdapterConfig);
  const hasRequestedVersionPin = preference.desiredSkillEntries.some(
    (entry) => entry.versionId !== null,
  );
  const fastConfig = resolveSkillListingAdapterConfig(
    input.skillListingEnvKeys,
    rawAdapterConfig,
  );

  const [runtimeConfig, runtimeSkillEntries, connectorAssignments] = await Promise.all([
    fastConfig.needsSecretResolution
      ? input.resolveSecrets().then((resolved) => resolved.config)
      : Promise.resolve(fastConfig.config),
    (async () => {
      const betaSkillsEnabled = hasRequestedVersionPin
        ? (await input.getExperimentalSettings()).enableBetaSkills === true
        : false;
      const versionSelections = skillVersionSelectionMap(preference.desiredSkillEntries, {
        versionPinsEnabled: betaSkillsEnabled,
      });
      return typeof input.listReadOnlyRuntimeSkillEntries === "function"
        ? input.listReadOnlyRuntimeSkillEntries(input.agent.companyId, { versionSelections })
        : input.listRuntimeSkillEntries(input.agent.companyId, {
            materializeMissing: false,
            versionSelections,
          });
    })(),
    resolveConnectorAssignments(input.db, {
      companyId: input.agent.companyId,
      agentId: input.agent.id,
    }),
  ]);

  const runtimeSkillConfig = {
    ...runtimeConfig,
    paperclipRuntimeSkills: runtimeSkillEntries,
  };
  const connectorConfig = await applyConnectorSkills(
    runtimeSkillConfig,
    runtimeSkillConfig.paperclipRuntimeSkills,
    connectorAssignments,
    { materialize: false },
  );
  const snapshot = await input.adapterListSkills({
    agentId: input.agent.id,
    companyId: input.agent.companyId,
    adapterType: input.agent.adapterType,
    config: connectorConfig,
  });
  return annotateConnectorSkills(
    input.withAssignedSkillVersions(snapshot, rawAdapterConfig),
    connectorAssignments,
  );
}
