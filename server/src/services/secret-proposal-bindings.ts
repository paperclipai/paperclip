import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companySecrets, userSecretDefinitions } from "@paperclipai/db";
import { conflict, notFound } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";

export type UpdateAgentConfigurationFn = (
  txDb: Db,
  agentId: string,
  data: { adapterConfig: Record<string, unknown> },
  options: { recordRevision: { createdByUserId: string; source: "patch" } },
) => Promise<unknown>;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function isBlankConfigValue(value: unknown): boolean {
  if (value === undefined || value === "") return true;
  const record = asRecord(value);
  return record.type === "plain" && record.value === "";
}

/**
 * Locks the target agent row and pre-checks that its target configPath does not
 * already hold a non-blank value before creating a secret in an external vault.
 */
export async function assertAgentSecretBindingAvailable(
  txDb: Db,
  input: {
    companyId: string;
    targetAgentId: string;
    configPath: string;
  },
): Promise<void> {
  const [target] = await txDb
    .select({ id: agents.id, companyId: agents.companyId, adapterConfig: agents.adapterConfig })
    .from(agents)
    .where(and(eq(agents.id, input.targetAgentId), eq(agents.companyId, input.companyId)))
    .for("update");
  if (!target) throw notFound("Target agent not found");
  const adapterConfig = asRecord(target.adapterConfig);
  const [namespace, key] = input.configPath.split(".", 2);
  const existing = namespace === "env"
    ? asRecord(adapterConfig.env)[key]
    : adapterConfig[input.configPath];
  if (!isBlankConfigValue(existing)) {
    throw conflict(`Agent config path already exists: ${input.configPath}`);
  }
}

export async function applyAgentSecretBinding(
  txDb: Db,
  input: {
    companyId: string;
    proposalId: string;
    targetAgentId: string;
    configPath: string;
    secret: typeof companySecrets.$inferSelect;
    resolvedByUserId: string;
    updateAgentConfiguration: UpdateAgentConfigurationFn;
  },
): Promise<void> {
  const agentSvc = agentService(txDb);
  const target = await agentSvc.getById(input.targetAgentId);
  if (!target || target.companyId !== input.companyId) throw notFound("Target agent not found");
  const adapterConfig = { ...asRecord(target.adapterConfig) };
  const [namespace, key] = input.configPath.split(".", 2);
  const userSecretDefinition = input.secret.scope === "user" && input.secret.userSecretDefinitionId
    ? await txDb.select({ key: userSecretDefinitions.key }).from(userSecretDefinitions).where(and(
        eq(userSecretDefinitions.id, input.secret.userSecretDefinitionId),
        eq(userSecretDefinitions.companyId, input.companyId),
        eq(userSecretDefinitions.status, "active"),
      )).then((rows) => rows[0] ?? null)
    : null;
  if (input.secret.scope === "user" && !userSecretDefinition) {
    throw conflict("Binding proposal user secret definition is not active");
  }
  const binding = userSecretDefinition
    ? {
        type: "user_secret_ref",
        key: userSecretDefinition.key,
        version: "latest",
        required: true,
        allowMissingOverride: false,
      }
    : { type: "secret_ref", secretId: input.secret.id, version: "latest" };
  if (namespace === "env") {
    const env = { ...asRecord(adapterConfig.env) };
    const existing = env[key];
    if (!isBlankConfigValue(existing) && JSON.stringify(existing) !== JSON.stringify(binding)) {
      throw conflict(`Agent config path already exists: ${input.configPath}`);
    }
    adapterConfig.env = { ...env, [key]: binding };
  } else {
    const existing = adapterConfig[input.configPath];
    if (!isBlankConfigValue(existing) && JSON.stringify(existing) !== JSON.stringify(binding)) {
      throw conflict(`Agent config path already exists: ${input.configPath}`);
    }
    adapterConfig[input.configPath] = binding;
  }
  const updated = await input.updateAgentConfiguration(txDb, target.id, { adapterConfig }, {
    recordRevision: { createdByUserId: input.resolvedByUserId, source: "patch" },
  });
  if (!updated) throw notFound("Target agent not found");
  await logActivity(txDb, {
    companyId: input.companyId,
    actorType: "user",
    actorId: input.resolvedByUserId,
    action: "agent.updated",
    entityType: "agent",
    entityId: target.id,
    details: { adapterConfig: true, proposalId: input.proposalId, configPath: input.configPath },
  });
}
