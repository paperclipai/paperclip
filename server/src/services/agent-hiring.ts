import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { assertNoInitialAgentInteractionPermissions, preserveAgentInteractionPermissions } from "../lib/agent-interaction-permissions.js";
import { assertEphemeralAgentInstructions } from "./agent-instructions.js";
import { initializeDurableAgentFiles } from "./agent-file-durability.js";
import { notifyAttentionRetentionWork } from "./retention-work-notifications.js";
import { agentAppearanceSchema, randomAgentAppearance } from "@paperclipai/shared";
import { normalizePaperclipRunnerAdapterConfig } from "@paperclipai/adapter-utils/server-utils";
import { agents, toolConnectionInstalls, principalPermissionGrants, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { unprocessable } from "../errors.js";
import { agentRecordQueries, isPlainRecord, configPatchFromApprovalPayload, normalizeRuntimeConfigForNewAgent,
  deduplicateAgentName, type CreateAgentData, type CreateAgentOptions, type AgentConfigurationPatch, type AgentHireRecord } from "../lib/agent-records.js";
import { CEO_HIRING_DENIAL_KEY, assertHumanOnlyRecordDatabasePermissionGrant, normalizeAgentPermissions, permissionsImplyLowTrust, filterNewStandardAgentDefaultGrantKeys,
  newStandardAgentGrantScope } from "../lib/agent-permissions.js";
import { readBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { secretService, assertClaudeOAuthBindingInvariant } from "./secrets.js";
import { agentCredentialService } from "./agent-credentials.js";
import { agentIdentityService } from "./agent-identity.js";
import { initializePrimaryAgent } from "./primary-agent.js";
import { resolveAgentRunnerTaskDriverForCompany, resolveNewAgentRunnerForCompany } from "./agent-runner-selection.js";
import { instanceSettingsService } from "./instance-settings.js";
import { assertProviderApiPlacementPolicy, isProviderApiSetupDraft, resolveProviderApiPlacement } from "./native-runtime/provider-api-placement.js";
import { assertSingleAgentStarterBindingInTransaction } from "./ai-provider-exhaustion-signal.js";

export async function prepareAgentHire(db: Db, companyId: string, input: CreateAgentData, options?: CreateAgentOptions): Promise<CreateAgentData> {
  assertNoInitialAgentInteractionPermissions(input.permissions);
  assertHumanOnlyRecordDatabasePermissionGrant({
    actorType: options?.createdByAgentId ? "agent" : "board",
    requestedPermissions: input.permissions,
  });
  await assertAgentInteraction(db, { companyId, actorAgentId: options?.createdByAgentId, actorCompanyId: options?.createdByAgentCompanyId,
    operation: "mention", texts: [JSON.stringify(input), ...(options?.interactionTexts ?? [])], lock: "update" });
  await notifyAttentionRetentionWork(db, { companyId });
  const { runner, ...data } = input;
  const selection = options?.runnerResolved
    ? { adapterType: data.adapterType ?? "process", adapterConfig: isPlainRecord(data.adapterConfig) ? data.adapterConfig : {} }
    : await resolveNewAgentRunnerForCompany(db, companyId, {
        ...data, adapterConfig: isPlainRecord(data.adapterConfig) ? data.adapterConfig : {}, runner,
        // A built-in that still needs setup cannot run yet, so like any setup draft it may have no model.
        setupOnly: options?.setupOnly === true
          || (options?.allowBuiltInAgentMetadata === true && data.metadata?.paperclipBuiltInSetupRequired === true),
        defaultEnvironmentId: data.defaultEnvironmentId ?? undefined,
      });
  data.adapterType = selection.adapterType;
  data.adapterConfig = selection.adapterConfig;
  if ("defaultEnvironmentId" in selection && (typeof selection.defaultEnvironmentId === "string" || selection.defaultEnvironmentId === null)) {
    data.defaultEnvironmentId = selection.defaultEnvironmentId;
  }
  const { ensureManager, assertBuiltInAgentMetadataMutationAllowed } = agentRecordQueries(db);
  if (data.appearance?.customAvatarAssetId) throw unprocessable("Create the agent before uploading its avatar");
  assertBuiltInAgentMetadataMutationAllowed(null, data.metadata, options);
  if (data.reportsTo) {
    await ensureManager(companyId, data.reportsTo);
  }

  const existingAgents = await db
    .select({ id: agents.id, name: agents.name, status: agents.status })
    .from(agents)
    .where(eq(agents.companyId, companyId));
  const uniqueName = deduplicateAgentName(data.name, existingAgents.filter(agent => agent.id !== options?.setupAgentId));

  const role = data.role ?? "general";
  // Only the permissions control records a CEO hiring restriction.
  const requestedPermissions = data.permissions && typeof data.permissions === "object" && !Array.isArray(data.permissions)
    ? Object.fromEntries(Object.entries(data.permissions).filter(([key]) => key !== CEO_HIRING_DENIAL_KEY)) : data.permissions;
  const normalizedPermissions = normalizeAgentPermissions(requestedPermissions, { context: "create" });
  const adapterType = data.adapterType ?? "process";
  const hireActor =
    options?.createdByUserId || options?.createdByAgentId
      ? { userId: options?.createdByUserId ?? null, agentId: options?.createdByAgentId ?? null }
      : undefined;
  const rawAdapterConfig = isPlainRecord(data.adapterConfig)
    ? await secretService(db).normalizeAdapterConfigForPersistence(companyId, data.adapterConfig, {
        adapterType,
        ...(hireActor ? { actor: hireActor } : {}),
        target: {
          targetType: "agent",
          targetId: options?.setupAgentId ?? data.id ?? null,
          isNewTarget: !options?.setupAgentId,
        },
      })
    : {};
  const adapterConfig = normalizePaperclipRunnerAdapterConfig(adapterType, rawAdapterConfig);
  const profile = { adapterType, adapterConfig };
  const providerApiDraft = options?.setupOnly === true && isProviderApiSetupDraft(profile);
  const providerApi = providerApiDraft ? null : resolveProviderApiPlacement({ agent: profile });
  if (providerApi) assertProviderApiPlacementPolicy(await instanceSettingsService(db).getGeneral(), providerApi.provider);
  const taskDriver = !providerApiDraft && !providerApi && adapterType === "paperclip_runner" && !["openai_dot", "grok_bot", "claude_duet", "muse"].includes(String(adapterConfig.provider))
    ? await resolveAgentRunnerTaskDriverForCompany(db, companyId, data.defaultEnvironmentId) : undefined;
  const runtimeConfig = normalizeRuntimeConfigForNewAgent(data.runtimeConfig, taskDriver?.defaultMaxConcurrentRuns);
  if (data.status !== "terminated") {
    await assertSingleAgentStarterBindingInTransaction(db, {
      companyId,
      targetAgentId: options?.setupAgentId ?? data.id ?? null,
      runtimeConfig,
    });
  }
  if (taskDriver?.warmTaskVersion === 1) {
    adapterConfig.lifecycleMode = "warm";
  }
  await agentCredentialService(db).enforceClaudeOAuthBindingClaim(db, {
    companyId, consume: true, environmentId: data.defaultEnvironmentId ?? null,
    childAdapterConfig: adapterConfig, claudeLogin: options?.claudeLogin,
    decision: assertClaudeOAuthBindingInvariant({ adapterType, nextConfig: adapterConfig }),
  });
  return { ...data, name: uniqueName,
    appearance: data.appearance == null ? randomAgentAppearance() : agentAppearanceSchema.parse(data.appearance),
    role, adapterType, adapterConfig, permissions: normalizedPermissions, runtimeConfig };
}

export async function initializeAgentHire(txDb: Db, created: AgentHireRecord, options?: CreateAgentOptions) {
  const tx = txDb;
  const companyId = created.companyId;
  assertEphemeralAgentInstructions({ ...created, name: "" });
  await initializeDurableAgentFiles(txDb, created);
  await agentIdentityService(txDb).ensureAgentIdentity(companyId, created.id);
  // New standard agents receive the standard direct grants at activation.
  // Low-trust and bundled agents keep their explicit, narrower grants.
  if (!options?.setupOnly && created.status !== "pending_approval" && !permissionsImplyLowTrust(created.permissions) &&
      !readBuiltInAgentMarker(created.metadata)) {
    const defaultGrantKeys = filterNewStandardAgentDefaultGrantKeys(created.permissions);
    if (defaultGrantKeys.length > 0) {
      await tx.insert(principalPermissionGrants).values(
        defaultGrantKeys.map((permissionKey) => ({
          companyId,
          principalType: "agent" as const,
          principalId: created.id,
          permissionKey,
          scope: newStandardAgentGrantScope(permissionKey, created.id),
        })),
      ).onConflictDoNothing();
    }
  }
  if (options?.aiConnectionInstall) {
    const install = options.aiConnectionInstall;
    const connectionIds = [...new Set([install.connectionId, ...(install.memberConnectionIds ?? [])])];
    await tx.insert(toolConnectionInstalls).values(connectionIds.map(connectionId => ({
      companyId, connectionId,
      targetType: "agent" as const, targetId: created.id,
      createdByUserId: install.createdByUserId,
    }))).onConflictDoNothing();
  }
  await agentCredentialService(txDb).syncAgentSecretBindings(created, txDb, null, {
    createdByUserId: options?.createdByUserId ?? null,
    createdByAgentId: options?.createdByAgentId ?? null,
  });
  if (!options?.setupOnly && options?.createdByUserId && !readBuiltInAgentMarker(created.metadata)) {
    await initializePrimaryAgent(txDb, companyId, options.createdByUserId, created.id);
  }
  if (options?.afterCreate) {
    await options.afterCreate(txDb, created);
  }
}

export async function prepareAgentHireApproval(txDb: Db, existing: AgentHireRecord, approvedPayload?: Record<string, unknown> | null): Promise<AgentConfigurationPatch> {
  const approvedPatch = approvedPayload ? configPatchFromApprovalPayload(approvedPayload) : {};
  const patch = { ...approvedPatch } as AgentConfigurationPatch;
  const hasApprovedAdapterConfig = Object.prototype.hasOwnProperty.call(patch, "adapterConfig") && isPlainRecord(patch.adapterConfig);
  if (
    Object.prototype.hasOwnProperty.call(patch, "adapterConfig") &&
    isPlainRecord(patch.adapterConfig)
  ) {
    const normalizedAdapterConfig = await secretService(txDb).normalizeAdapterConfigForPersistence(
      existing.companyId, patch.adapterConfig, { adapterType: (patch.adapterType ?? existing.adapterType) as string },
    );
    patch.adapterConfig = normalizePaperclipRunnerAdapterConfig(
      (patch.adapterType ?? existing.adapterType) as string,
      normalizedAdapterConfig,
    );
  } else if (
    Object.prototype.hasOwnProperty.call(patch, "adapterType")
    && isPlainRecord(existing.adapterConfig)
  ) {
    patch.adapterConfig = normalizePaperclipRunnerAdapterConfig(
      patch.adapterType as string,
      existing.adapterConfig,
    );
  }
  if (patch.permissions !== undefined) {
    // The pending-approval activation replays the original hire
    // request, so the new-agent creation default applies.
    patch.permissions = normalizeAgentPermissions(preserveAgentInteractionPermissions(existing.permissions, patch.permissions), { context: "create" });
  }
  if (hasApprovedAdapterConfig) {
    await agentCredentialService(txDb).enforceClaudeOAuthBindingClaim(txDb, {
      companyId: existing.companyId, consume: false, environmentId: null,
      childAdapterConfig: patch.adapterConfig,
      decision: assertClaudeOAuthBindingInvariant({ adapterType: patch.adapterType ?? existing.adapterType,
        nextConfig: patch.adapterConfig, priorConfig: existing.adapterConfig }),
    });
  }
  assertEphemeralAgentInstructions({ ...existing, ...patch, name: "" });
  if (Object.prototype.hasOwnProperty.call(patch, "runtimeConfig")) {
    await assertSingleAgentStarterBindingInTransaction(txDb, {
      companyId: existing.companyId,
      targetAgentId: existing.id,
      runtimeConfig: patch.runtimeConfig,
    });
  }
  return patch;
}

export async function completeAgentHireApproval(txDb: Db, updated: AgentHireRecord, existing: AgentHireRecord) {
  const tx = txDb;
  await agentCredentialService(txDb).syncAgentSecretBindings(updated, txDb, existing.adapterConfig);
  if (!permissionsImplyLowTrust(updated.permissions) && !readBuiltInAgentMarker(updated.metadata)) {
    const defaultGrantKeys = filterNewStandardAgentDefaultGrantKeys(updated.permissions);
    if (defaultGrantKeys.length > 0) {
      await tx.insert(principalPermissionGrants).values(
        defaultGrantKeys.map((permissionKey) => ({
          companyId: updated.companyId,
          principalType: "agent" as const,
          principalId: updated.id,
          permissionKey,
          scope: newStandardAgentGrantScope(permissionKey, updated.id),
        })),
      ).onConflictDoNothing();
    }
  }
}
