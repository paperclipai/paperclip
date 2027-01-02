import { and, eq } from "drizzle-orm";
import { companySecretBindings, type Db } from "@paperclipai/db";
import { envBindingSchema, type SecretProjectionClass, type SecretVersionSelector } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { forbidden } from "../errors.js";

interface AgentSecretBindingSyncService {
  syncSecretRefsForTarget?: (
    companyId: string,
    target: { targetType: "agent"; targetId: string },
    refs: Array<{
      secretId: string;
      configPath: string;
      versionSelector?: SecretVersionSelector;
      required?: boolean;
      label?: string | null;
      projectionClass?: SecretProjectionClass;
      projectionAllowlistKey?: string | null;
    }>,
    options?: {
      replaceAll?: boolean;
      actor?: { userId?: string | null; agentId?: string | null };
      previouslyBoundSecretIds?: ReadonlySet<string>;
    },
  ) => Promise<unknown>;
  syncEnvBindingsForTarget?: (
    companyId: string,
    target: { targetType: "agent"; targetId: string; pathPrefix?: string },
    envValue: unknown,
    options?: {
      actor?: { userId?: string | null; agentId?: string | null };
      previouslyBoundSecretIds?: ReadonlySet<string>;
    },
  ) => Promise<unknown>;
  syncUserSecretDeclarationsForTarget?: (
    companyId: string,
    target: { targetType: "agent"; targetId: string; pathPrefix?: string },
    refs: Array<{
      definitionKey: string;
      configPath: string;
      envKey: string;
      versionSelector?: SecretVersionSelector;
      required?: boolean;
      allowMissingOverride?: boolean;
      label?: string | null;
    }>,
    options?: { replaceAll?: boolean },
  ) => Promise<unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function collectSecretRefs(adapterConfig: unknown): Array<{
  secretId: string;
  configPath: string;
  versionSelector?: SecretVersionSelector;
  projectionClass?: SecretProjectionClass;
  projectionAllowlistKey?: string | null;
}> {
  const config = asRecord(adapterConfig);
  if (!config) return [];
  const refs: Array<{
    secretId: string;
    configPath: string;
    versionSelector?: SecretVersionSelector;
    projectionClass?: SecretProjectionClass;
    projectionAllowlistKey?: string | null;
  }> = [];

  const envValue = asRecord(config.env);
  for (const [key, rawBinding] of Object.entries(envValue ?? {})) {
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "secret_ref") continue;
    refs.push({
      secretId: binding.secretId,
      configPath: `env.${key}`,
      versionSelector: binding.version ?? "latest",
      projectionClass: binding.projectionClass,
      projectionAllowlistKey: binding.projectionAllowlistKey ?? null,
    });
  }

  for (const [key, rawBinding] of Object.entries(config)) {
    if (key === "env") continue;
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "secret_ref") continue;
    refs.push({
      secretId: binding.secretId,
      configPath: key,
      versionSelector: binding.version ?? "latest",
      projectionClass: binding.projectionClass,
      projectionAllowlistKey: binding.projectionAllowlistKey ?? null,
    });
  }

  return refs;
}

export function collectUserSecretRefs(adapterConfig: unknown): Array<{
  definitionKey: string;
  configPath: string;
  envKey: string;
  versionSelector?: SecretVersionSelector;
  required?: boolean;
  allowMissingOverride?: boolean;
}> {
  const config = asRecord(adapterConfig);
  if (!config) return [];
  const refs: Array<{
    definitionKey: string;
    configPath: string;
    envKey: string;
    versionSelector?: SecretVersionSelector;
    required?: boolean;
    allowMissingOverride?: boolean;
  }> = [];

  const envValue = asRecord(config.env);
  for (const [key, rawBinding] of Object.entries(envValue ?? {})) {
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "user_secret_ref") continue;
    refs.push({
      definitionKey: binding.key,
      configPath: `env.${key}`,
      envKey: key,
      versionSelector: binding.version ?? "latest",
      required: binding.required ?? true,
      allowMissingOverride: binding.allowMissingOverride ?? false,
    });
  }

  for (const [key, rawBinding] of Object.entries(config)) {
    if (key === "env") continue;
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "user_secret_ref") continue;
    refs.push({
      definitionKey: binding.key,
      configPath: key,
      envKey: key,
      versionSelector: binding.version ?? "latest",
      required: binding.required ?? true,
      allowMissingOverride: binding.allowMissingOverride ?? false,
    });
  }

  return refs;
}

export function collectAdapterSecretRefIds(adapterConfig: unknown): Set<string> {
  return new Set(collectSecretRefs(adapterConfig).map((ref) => ref.secretId.trim().toLowerCase()));
}

export function collectEnvSecretRefIds(envValue: unknown): Set<string> {
  const record = asRecord(envValue);
  if (!record) return new Set();
  const ids = new Set<string>();
  for (const rawBinding of Object.values(record)) {
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding === "object" && binding !== null && binding.type === "secret_ref") {
      ids.add(binding.secretId.trim().toLowerCase());
    }
  }
  return ids;
}

export async function syncAgentAdapterEnvBindings(input: {
  secretsSvc: AgentSecretBindingSyncService;
  companyId: string;
  agentId: string;
  adapterConfig: unknown;
  actor?: { userId?: string | null; agentId?: string | null };
  previouslyBoundSecretIds?: ReadonlySet<string>;
}) {
  if (input.secretsSvc.syncSecretRefsForTarget) {
    await input.secretsSvc.syncSecretRefsForTarget(
      input.companyId,
      { targetType: "agent", targetId: input.agentId },
      collectSecretRefs(input.adapterConfig),
      {
        replaceAll: true,
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.previouslyBoundSecretIds ? { previouslyBoundSecretIds: input.previouslyBoundSecretIds } : {}),
      },
    );
    await input.secretsSvc.syncUserSecretDeclarationsForTarget?.(
      input.companyId,
      { targetType: "agent", targetId: input.agentId },
      collectUserSecretRefs(input.adapterConfig),
      { replaceAll: true },
    );
    return;
  }
  const envValue = asRecord(asRecord(input.adapterConfig)?.env);
  await input.secretsSvc.syncEnvBindingsForTarget?.(
    input.companyId,
    { targetType: "agent", targetId: input.agentId },
    envValue,
    input.actor || input.previouslyBoundSecretIds
      ? {
          ...(input.actor ? { actor: input.actor } : {}),
          ...(input.previouslyBoundSecretIds ? { previouslyBoundSecretIds: input.previouslyBoundSecretIds } : {}),
        }
      : undefined,
  );
}

/**
 * Returns the subset of `secretIds` currently granted to `agentId` via active
 * `company_secret_bindings` rows in `companyId`.
 */
export async function loadAgentGrantedCompanySecretIds(
  db: Pick<Db, "select">,
  companyId: string,
  agentId: string,
  secretIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(secretIds.map((id) => id.trim().toLowerCase()))];
  if (uniqueIds.length === 0) return new Set();
  const bindingRows = await db
    .select({ secretId: companySecretBindings.secretId })
    .from(companySecretBindings)
    .where(
      and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, agentId),
        inUuidArray(companySecretBindings.secretId, uniqueIds),
      ),
    );
  return new Set(bindingRows.map((row) => row.secretId.toLowerCase()));
}

/**
 * Ensures an agent caller only introduces company `secret_ref` bindings that it
 * already holds via active `company_secret_bindings` or that are already bound
 * on the target agent.
 */
export async function assertAgentAuthorizedSecretRefs(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    callerAgentId: string | null | undefined;
    nextAdapterConfig: unknown;
    existingTargetAdapterConfig?: unknown;
  },
): Promise<void> {
  const requestedSecretIds = [
    ...new Set(collectSecretRefs(input.nextAdapterConfig).map((ref) => ref.secretId.trim().toLowerCase())),
  ];
  if (requestedSecretIds.length === 0) return;

  const existingTargetSecretIds = new Set(
    collectSecretRefs(input.existingTargetAdapterConfig).map((ref) => ref.secretId.trim().toLowerCase()),
  );
  const newlyBoundSecretIds = requestedSecretIds.filter((id) => !existingTargetSecretIds.has(id));
  if (newlyBoundSecretIds.length === 0) return;

  if (!input.callerAgentId) {
    throw forbidden(
      "Agents cannot bind company secrets they are not granted; submit a secret proposal for board approval instead.",
    );
  }

  const grantedIds = await loadAgentGrantedCompanySecretIds(
    db,
    input.companyId,
    input.callerAgentId,
    newlyBoundSecretIds,
  );

  const unauthorized = newlyBoundSecretIds.filter((id) => !grantedIds.has(id));
  if (unauthorized.length > 0) {
    throw forbidden(
      "Agents cannot bind company secrets they are not granted; submit a secret proposal for board approval instead.",
    );
  }
}
