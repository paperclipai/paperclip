import { supportsPaperclipRunnerPreconfiguredHome } from "../native-runtime/provider-profile.js";
import { agentHarnessType } from "@paperclipai/shared";
import { observabilitySecretValues } from "@paperclipai/adapter-utils/agent-observability";
import { agentObservabilityService, unavailableAgentObservability, type ResolvedAgentObservability } from "../agent-observability.js";
import { agentObservabilityLaunch } from "../agent-observability-launch.js";
import { withSkillActor } from "../skill-access.js";
import type { AuthorizationActor } from "../authorization.js";
import { and, eq, sql } from "drizzle-orm";
import { retryIdempotentDatabaseOperation } from "../../database-retry.js";
import { heartbeatRuns, type Db, type agents, type projects } from "@paperclipai/db";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_BUSY_RETRY_REASON, isNonAssigneeWorkspaceBusyRetry } from "../../modules/run-dispatch/index.js";
import { createAgentIdentityRedactor, secretEnvironmentValues } from "../agent-identity-redaction.js";
import { permittedInstructionsConfig } from "../agent-instructions-policy.js";
import { permittedWorkingFolderConfig } from "../managed-sandbox-host-floor.js";
import { agentIdentityService, supportsManagedAgentIdentity } from "../agent-identity.js";
import { readAiConnectionConfigurationFailure, readAiCredentialAccessFailure } from "../ai-connection-configuration-failure.js";
import { AI_AUTH_ENV_KEYS, isAiConnectionBusy, prepareManagedAiRuntime, stripAiAuthBindings } from "../ai-connection-runtime.js";
import { isAiProviderBudgetExhaustedError } from "../ai-provider-exhaustion-signal.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { assertCompanyAiBillingPolicyAllowsConnection } from "../ai-billing-policy.js";
import { getDefaultCloudTrialInferenceController } from "../cloud-trial-inference.js";
import { isAgentUsingCloudTrialInference } from "@paperclipai/shared";
import { managedAiSessionIdentityCompatible } from "../ai-connection-session.js";
import { preparedSkillBundle } from "../native-runtime/skill-asset-cache.js";
import type { companySkillService } from "../company-skills.js";
import { connectionIntentService } from "../connection-intents.js";
import {
  PLUGIN_RUNNER_AI_CONNECTION_REQUIRED,
  pluginEnvironmentRunnerTaskDriver,
  pluginRunnerAiConnectionRequiredMessage,
  requiresPluginRunnerAiConnection,
} from "../plugin-runner-ai-connection.js";
import { prepareConnectionInstructionDelivery } from "../connection-instructions.js";
import { describeSkillVersion } from "../native-runtime/runtime-context.js";
import { preparedSkillSource } from "../native-runtime/skill-asset-cache.js";
import { applyConnectorSkills, prepareConnectorSkillDelivery, resolveConnectorAssignments, withConnectorResources } from "../connector-runtime.js";
import { withSlackPreparationScope } from "../connectors/slack-authority.js";
import { withMicrosoftTeamsPreparationScope } from "../connectors/microsoft-teams-authority.js";
import { withToolDiscoveryScope } from "../tool-gateway.js";
import { resolveManagedGitHubIdentitySelection } from "../git-credentials.js";
import { resolveAssignedConnectionInstructionsForRun, resolveMcpConnectionSkillsForRun } from "../native-runtime/assigned-mcp-tools.js";
import { applyMcpConnectionSkills } from "../mcp-skill-runtime.js";
import { recordFailedSkillPreparation, type NativeRunHistoricalSpan } from "../native-runtime/native-run-trace.js";
import { collectRunFailureSecretValues } from "../run-failure-diagnostics.js";
import { skillVersionSelectionMap } from "../runtime-skill-selections.js";
import { environmentSkillConfig } from "../environment-skills.js";
import type { selectHeartbeatEnvironment } from "./environment-selection.js";
import { heartbeatExternalProvider } from "./external-provider.js";
import type { createHeartbeatRetries } from "./retries.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import { createHeartbeatPreparationTiming } from "./preparation-timing.js";
import { mcpAppViewsService, renderMcpAppRunContext } from "../mcp-app-views.js";
import { PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY } from "../native-runtime/native-startup-retry.js";
import {
  ConfigurationIncompleteFailure, applyRunScopedMentionedSkillKeys, resolveExecutionRunAdapterConfig,
  resolveRunScopedMentionedSkills, type createHeartbeatRunPreparation, type resolveAcceptedPlanWakeRoutingDecision,
} from "./run-preparation.js";
import { buildExecutionWorkspaceConfigSnapshot, stripWorkspaceRuntimeFromExecutionRunConfig } from "./workspaces.js";
import type { HeartbeatWorkspacePreparationInput } from "./workspace-preparation.js";
import {
  resolveWarmPrepareInputState,
  startWarmPrepareSpeculation,
  type WarmPrepareSpeculation,
} from "./warm-prepare-speculation.js";
import {
  cloneRuntimeConfigWithPreparedSkills,
  defaultWarmTurnPrepareCache,
  diffFingerprints,
  fingerprintsEqual,
  readWarmTurnPrepareRevisionFingerprintDetailed,
  recordWarmPrepareCacheLookupTelemetry,
  recordWarmPrepareCacheStoreTelemetry,
  resolveWarmPrepareCacheStoreSkipReason,
  type WarmTurnObservabilityCacheMode,
  type WarmTurnPrepareCache,
  type WarmTurnEarlyFingerprintPrefetch,
  type WarmTurnPrepareCacheKey,
} from "./warm-turn-prepare-cache.js";

const ACCEPTED_PLAN_CONVERSION_SKILL_KEY =
  "paperclipai/paperclip/paperclip-converting-plans-to-tasks";

type ManagedAiRuntime = Awaited<ReturnType<typeof prepareManagedAiRuntime>>;
type EnvironmentSelection = Awaited<ReturnType<typeof selectHeartbeatEnvironment>>;

/** Preparation and routing must use the same immutable mode as native recovery. */
export function bindHeartbeatRunnerHomeMode(config: Record<string, unknown>, persistedExecution: unknown): Record<string, unknown> {
  const saved = parseObject(persistedExecution);
  if (Object.keys(saved).length === 0) return config;
  // Execution schemas before v7 always used isolated homes.
  const homeMode = saved.homeMode ?? "isolated";
  // Omission already means isolated. Recovery must not add a fingerprinted
  // configuration property merely to restate that unchanged default.
  if (homeMode === "isolated" && config.homeMode === undefined) return config;
  return { ...config, homeMode };
}

export interface HeartbeatExecutionConfigurationInput {
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  task: {
    issueId: string | null;
    context: Record<string, unknown>;
    responsibleUserId: string | null;
    acceptedPlanContinuationWake: boolean;
    acceptedPlanWakeRoutingDecision: Awaited<ReturnType<typeof resolveAcceptedPlanWakeRoutingDecision>> | null;
    taskProjectContext: Pick<typeof projects.$inferSelect, "id" | "env"> | null;
    routineEnvContext: Awaited<ReturnType<ReturnType<typeof createHeartbeatRunPreparation>["getRoutineEnvForExecutionIssue"]>>;
    /** Resolved from the durable Studio test row by task-context, never wake input. */
    pinnedSkillTest?: { key: string; versionId: string } | null;
    /** Restart recovery is reconnecting to this run's live remote Runner. */
    adoptingLiveRunner?: boolean;
    /** Pre-warming an agent-scoped runtime snapshot before any issue exists. */
    prewarmSyntheticIssue?: { originKind: "manual" | "onboarding_first_task"; signal?: AbortSignal } | null;
  };
  config: {
    sourceWorkspaceConfig: Record<string, unknown>;
    aiBinding: AiConnectionBinding | undefined;
  };
  policy: Pick<HeartbeatWorkspacePreparationInput["policy"],
    "trustPreset" | "useIsolatedTaskDirectory" | "requestedExecutionWorkspaceMode"> & { explicitTaskDirectory: boolean };
  environment: Pick<EnvironmentSelection,
    "selectedEnvironmentId" | "selectedEnvironmentForConfig" | "resolvedInstanceSettings" | "persistedNativeExecutionInput"> & {
      existingExecutionWorkspace?: { id: string } | null;
    };
  services: {
    secretsSvc: Parameters<typeof resolveExecutionRunAdapterConfig>[0]["secretsSvc"];
    companySkills: Pick<ReturnType<typeof companySkillService>, "withRuntimeSkillEntries">;
    appendRunEvent: ReturnType<typeof createHeartbeatLifecycle>["appendRunEvent"];
    finalizeAiConnectionBusyDeferral: ReturnType<typeof createHeartbeatRetries>["finalizeAiConnectionBusyDeferral"];
    warmPrepareCache?: WarmTurnPrepareCache;
    pluginWorkerManager?: PluginWorkerManager;
  };
  // The executor must observe these before a later preparation step can throw.
  onFailureSecretsResolved: (readSecrets: () => string[]) => void;
  onManagedAiRuntimeAcquired: (runtime: ManagedAiRuntime) => void;
  onCloudTrialRuntimeCleanup?: (cleanup: () => Promise<void>) => void;
  onIdentityRedactorPrepared: (redactor: ReturnType<typeof createAgentIdentityRedactor>) => void;
  prefetchedWarm?: WarmPrepareSpeculation | null;
  earlyFingerprintPrefetch?: WarmTurnEarlyFingerprintPrefetch | null;
}

export function buildHeartbeatWorkspaceConfiguration(
  sourceWorkspaceConfig: Record<string, unknown>,
  { useIsolatedTaskDirectory, explicitTaskDirectory, requestedExecutionWorkspaceMode }: HeartbeatExecutionConfigurationInput["policy"],
  selectedEnvironmentId: string | null,
) {
  const forceDirectoryStrategy = useIsolatedTaskDirectory || (explicitTaskDirectory && (
    requestedExecutionWorkspaceMode === "agent_default" || Object.keys(parseObject(sourceWorkspaceConfig.workspaceStrategy)).length > 0
  ));
  const mergedConfig: Record<string, unknown> = {
    ...sourceWorkspaceConfig,
    // The base below is already task-owned. Keep directory transport while
    // preserving isolated mode and the mandatory sandbox preflight.
    ...(forceDirectoryStrategy ? { workspaceStrategy: { type: "project_primary" } } : {}),
  };
  return { mergedConfig, configSnapshot: buildExecutionWorkspaceConfigSnapshot(mergedConfig, selectedEnvironmentId) };
}

/** Assembles effective run configuration; the executor retains cleanup ownership. */
export async function prepareHeartbeatExecutionConfiguration(db: Db, input: HeartbeatExecutionConfigurationInput) {
  let activeSpeculation: WarmPrepareSpeculation | null = input.prefetchedWarm ?? null;
  try {
    return await prepareHeartbeatExecutionConfigurationInner(db, input, (spec) => {
      activeSpeculation = spec;
    });
  } finally {
    await activeSpeculation?.dispose();
  }
}

async function prepareHeartbeatExecutionConfigurationInner(
  db: Db,
  input: HeartbeatExecutionConfigurationInput,
  setActiveSpeculation: (spec: WarmPrepareSpeculation | null) => void,
) {
  const { run, agent, onFailureSecretsResolved, onManagedAiRuntimeAcquired, onIdentityRedactorPrepared } = input;
  const time = createHeartbeatPreparationTiming(run.id);
  const { issueId, context, responsibleUserId, acceptedPlanContinuationWake, acceptedPlanWakeRoutingDecision, taskProjectContext, routineEnvContext, pinnedSkillTest } = input.task;
  const { selectedEnvironmentId, selectedEnvironmentForConfig, resolvedInstanceSettings, persistedNativeExecutionInput } = input.environment;
  const useSshHostAuth = selectedEnvironmentForConfig?.driver === "ssh" && selectedEnvironmentForConfig.config.useHostAuth !== false && !persistedNativeExecutionInput;
  let sshRunnerHomeMode: "isolated" | "preconfigured" | undefined;
  if (agent.adapterType === "paperclip_runner" && selectedEnvironmentForConfig?.driver === "ssh" && !persistedNativeExecutionInput) {
    sshRunnerHomeMode = useSshHostAuth && supportsPaperclipRunnerPreconfiguredHome(agent.adapterConfig, { companyId: agent.companyId }) ? "preconfigured" : "isolated";
  }
  const instructionsConfig = await permittedInstructionsConfig(agent, input.config.sourceWorkspaceConfig, agent.adapterType);
  if (instructionsConfig.blocked) {
    throw new ConfigurationIncompleteFailure(
      "This agent's instructions are saved outside Paperclip's managed storage and cannot be loaded for this run. Open the agent's Instructions tab and save them, then run the task again.",
      { code: "INSTRUCTIONS_OUTSIDE_MANAGED_STORAGE" });
  }
  if (instructionsConfig.omitted) {
    await input.services.appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "warn",
      message: "This agent's instructions are saved outside Paperclip's managed storage, so this run did not load them. Save them in the agent's Instructions tab.",
      payload: { code: "INSTRUCTIONS_OUTSIDE_MANAGED_STORAGE" } });
  }
  const permittedConfig = await permittedWorkingFolderConfig(instructionsConfig.config, { companyId: agent.companyId, agentId: agent.id });
  const sourceWorkspaceConfig = agent.adapterType === "paperclip_runner"
    ? { ...permittedConfig,
        homeMode: bindHeartbeatRunnerHomeMode({ ...parseObject(agent.adapterConfig), ...(sshRunnerHomeMode ? { homeMode: sshRunnerHomeMode } : {}) }, persistedNativeExecutionInput).homeMode }
    : permittedConfig;
  const preconfiguredHome = agent.adapterType === "paperclip_runner" && sourceWorkspaceConfig.homeMode === "preconfigured";
  if (preconfiguredHome && pinnedSkillTest) {
    throw new ConfigurationIncompleteFailure("Skill tests require an isolated Runner home to deliver the saved version.", {
      configurationIncomplete: { reason: "skill_unavailable", actionUrl: `/agents/${agent.id}/runtime` },
    });
  }
  // A plugin Runner-task environment runs only managed AI connections or Cloud
  // starter-trial inference. Refuse a new admission before secrets, leases, or
  // provider calls. Resumed native input keeps the contract it was admitted under.
  if (!persistedNativeExecutionInput && heartbeatExternalProvider({ run, agent }) === null && requiresPluginRunnerAiConnection({
    adapterType: agent.adapterType,
    preconfiguredHome,
    hasAiBinding: Boolean(input.config.aiBinding),
    runtimeConfig: agent.runtimeConfig,
    adapterConfig: sourceWorkspaceConfig,
    environmentEnvVars: selectedEnvironmentForConfig?.envVars,
  }) && selectedEnvironmentForConfig && await retryIdempotentDatabaseOperation(() => pluginEnvironmentRunnerTaskDriver(db, selectedEnvironmentForConfig))) {
    throw new ConfigurationIncompleteFailure(pluginRunnerAiConnectionRequiredMessage(preconfiguredHome), {
      configurationIncomplete: { reason: PLUGIN_RUNNER_AI_CONNECTION_REQUIRED, actionUrl: `/agents/${agent.id}/runtime`,
        ...(preconfiguredHome ? { homeMode: "preconfigured" } : {}) },
    });
  }
  const initialHarness = agentHarnessType(agent.adapterType, sourceWorkspaceConfig);
  const observabilityKind = (harness: string) => harness === "codex_local" ? "codex" as const
    : harness === "claude_local" ? "claude" as const
      : harness === "opencode_local" && agent.adapterType === "paperclip_runner" ? "opencode" as const : undefined;
  const unsupportedObservability = !observabilityKind(initialHarness)
    ? "unsupported_harness" as const : preconfiguredHome && initialHarness === "codex_local" ? "unsupported_home_mode" as const : undefined;
  const aiBinding = preconfiguredHome || useSshHostAuth ? undefined : input.config.aiBinding;
  if (selectedEnvironmentForConfig?.driver === "ssh" && selectedEnvironmentForConfig.config.useHostAuth === false && !aiBinding && !persistedNativeExecutionInput) {
    throw new ConfigurationIncompleteFailure("Select an AI account for this agent or enable authentication configured on the remote machine in the SSH environment's advanced settings.", {
      configurationIncomplete: { reason: "ssh_ai_connection_required", actionUrl: `/agents/${agent.id}/runtime` },
    });
  }
  const { trustPreset } = input.policy;
  const { secretsSvc, companySkills, appendRunEvent, finalizeAiConnectionBusyDeferral } = input.services;
  const warmCache = input.services.warmPrepareCache ?? defaultWarmTurnPrepareCache;
  let managedAiRuntime: ManagedAiRuntime | undefined;
  const { mergedConfig, configSnapshot } = buildHeartbeatWorkspaceConfiguration(sourceWorkspaceConfig, input.policy, selectedEnvironmentId);
  const executionRunConfig =
    stripWorkspaceRuntimeFromExecutionRunConfig(mergedConfig);
  const isSyntheticPrewarm = Boolean(input.task.prewarmSyntheticIssue);
  const prewarmSignal = input.task.prewarmSyntheticIssue?.signal;
  if (prewarmSignal?.aborted) {
    return { prepared: false as const };
  }
  // Heartbeat setup updates in-memory context.projectId to the live issue's
  // project before configuration runs, and because `context` aliases
  // `run.contextSnapshot` in memory, Postgres still holds the enqueue-time
  // projectId until workspace preparation completes. For runs entering initial
  // admission, sync Postgres conditionally here so setup-time gateway/policy
  // reads see the setup project while avoiding a write when it already matches.
  // Recovery of an already-admitted run (`persistedNativeExecutionInput` or
  // `adoptingLiveRunner`) must preserve its admitted project pin and fail
  // closed on project drift.
  if (!isSyntheticPrewarm && !persistedNativeExecutionInput && !input.task.adoptingLiveRunner && issueId) {
    const resolvedProjectId =
      taskProjectContext?.id ??
      (typeof context.projectId === "string" && context.projectId.trim().length > 0
        ? context.projectId.trim()
        : null);
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: resolvedProjectId
          ? sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ projectId: resolvedProjectId })}::jsonb`
          : sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) - 'projectId'`,
      })
      .where(
        and(
          eq(heartbeatRuns.id, run.id),
          eq(heartbeatRuns.companyId, agent.companyId),
          resolvedProjectId
            ? sql`nullif(btrim(${heartbeatRuns.contextSnapshot}->>'projectId'), '') is distinct from ${resolvedProjectId}`
            : sql`jsonb_exists(coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb), 'projectId')`,
        ),
      );
  }
  const warmCacheKey: WarmTurnPrepareCacheKey | null = issueId
    ? { companyId: agent.companyId, agentId: agent.id, issueId }
    : null;
  const isCloudTrial = !aiBinding && isAgentUsingCloudTrialInference(agent.runtimeConfig);
  const {
    storedVersions,
    hasStoredVersions,
    storedVersionsInvalid,
    normalizedStoredSkillVersions,
    savedShadowedSkills,
    warmIneligibilityReason,
    warmEligible,
    wakeCommentIds,
    warmInputDigest,
    agentSnapshotKey,
  } = resolveWarmPrepareInputState({
    run,
    agent,
    issueId,
    context,
    responsibleUserId,
    acceptedPlanContinuationWake,
    taskProjectContext,
    routineEnvContext,
    pinnedSkillTest,
    adoptingLiveRunner: input.task.adoptingLiveRunner,
    sourceWorkspaceConfig,
    aiBinding,
    isCloudTrial,
    policy: input.policy,
    environment: input.environment,
  });
  const hasInheritedUserAuthorizedSkills =
    Object.prototype.hasOwnProperty.call(context, "userAuthorizedSkillIds") ||
    (run.contextSnapshot !== null &&
      typeof run.contextSnapshot === "object" &&
      Object.prototype.hasOwnProperty.call(run.contextSnapshot, "userAuthorizedSkillIds"));
  const effectiveWarmEligible = warmEligible && !hasInheritedUserAuthorizedSkills;
  if (!effectiveWarmEligible && warmCacheKey) {
    warmCache.invalidate(warmCacheKey);
    if (
      warmIneligibilityReason === "force_fresh_session" ||
      warmIneligibilityReason === "refresh_tools" ||
      warmIneligibilityReason === "agent_status:paused" ||
      warmIneligibilityReason === "agent_status:terminated"
    ) {
      warmCache.invalidateAgent(agent.companyId, agent.id);
    }
  }
  const reusablePrefetch =
    effectiveWarmEligible && warmCacheKey && input.prefetchedWarm && input.prefetchedWarm.inputDigest === warmInputDigest
      ? input.prefetchedWarm
      : null;
  if (input.prefetchedWarm && !reusablePrefetch) {
    await input.prefetchedWarm.dispose();
  }
  const reportUnavailableObservability = async (snapshot: ResolvedAgentObservability) => {
    if (snapshot.state !== "unavailable") return;
    logger.warn({ runId: run.id, reason: snapshot.reason }, "Agent observability unavailable; execution continues without export");
    const reason = snapshot.reason;
    await appendRunEvent(run, { eventType: "agent_observability.unavailable", stream: "system", level: "warn",
      message: reason === "unsupported_home_mode"
        ? "Company observability was not applied: automatic configuration of caller-owned Codex homes is unsupported."
        : reason === "unsupported_harness" ? "Company observability was not applied: this harness is not supported."
          : "Company observability is unavailable. Execution continues without company export.",
      payload: { reason, revision: snapshot.revision } }).catch(() => {
        logger.warn({ runId: run.id }, "Could not record the agent observability availability diagnostic");
      });
  };
  const warmCacheSpans: NativeRunHistoricalSpan[] = [];
  if (!effectiveWarmEligible) {
    const nowMs = Date.now();
    warmCacheSpans.push(recordWarmPrepareCacheLookupTelemetry({
      runId: run.id, companyId: agent.companyId, agentId: agent.id, issueId,
      startedAtMs: nowMs, endedAtMs: nowMs, outcome: "miss",
      reason: hasInheritedUserAuthorizedSkills ? "ineligible:inherited_user_authorized_skills" : `ineligible:${warmIneligibilityReason}`,
    }));
  } else if (warmCacheKey && !isSyntheticPrewarm) {
    const speculation = reusablePrefetch ?? startWarmPrepareSpeculation({
      db,
      warmCache,
      key: warmCacheKey,
      agentKey: agentSnapshotKey ?? undefined,
      inputDigest: warmInputDigest,
      wakeCommentIds,
      selectedEnvironmentId,
      storedSkillVersions: normalizedStoredSkillVersions,
      savedShadowedSkills,
      runId: run.id,
      companyId: agent.companyId,
      agentId: agent.id,
      issueId: warmCacheKey.issueId,
      responsibleUserId,
      adapterType: agent.adapterType,
      aiBinding,
      pluginWorkerManager: input.services.pluginWorkerManager,
      unsupportedObservability,
      time,
      earlyFingerprintPrefetch: input.earlyFingerprintPrefetch,
    })!;
    setActiveSpeculation(speculation);
    const {
      lookup,
      lookupStartedAtMs,
      lookupEndedAtMs,
      aiRuntimePromise: prefetchedAiPromise,
      observabilityPromise: prefetchedObsPromise,
    } = await speculation.consume();
    warmCacheSpans.push(recordWarmPrepareCacheLookupTelemetry({
      runId: run.id, companyId: agent.companyId, agentId: agent.id, issueId,
      startedAtMs: lookupStartedAtMs, endedAtMs: lookupEndedAtMs,
      outcome: lookup.hit ? "hit" : "miss",
      reason: lookup.hit ? (lookup.scope === "agent" ? "hit_agent_snapshot" : "hit") : lookup.reason,
      changedFields: lookup.hit ? undefined : lookup.changedFields,
      detail: lookup.hit ? undefined : lookup.detail,
    }));
    if (lookup.hit && lookup.snapshot.runScopedMentionedSkillKeys.length > 0) {
      await speculation.dispose();
    } else if (lookup.hit) {
      const cached = lookup.snapshot;
      const identityRedactor = createAgentIdentityRedactor();
      identityRedactor.values.push(...cached.identityRedactorValues);
      onIdentityRedactorPrepared(identityRedactor);
      const secretKeys = new Set<string>(cached.secretKeys);
      onFailureSecretsResolved(() => collectRunFailureSecretValues(cached.resolvedConfig.env, secretKeys));
      let aiConnectionSnapshotPatch: Record<string, unknown> | null = null;
      const cachedObs = cached.observabilityCache;
      const observabilityPromise = prefetchedObsPromise ?? (cachedObs.mode === "enabled"
        ? agentObservabilityService(db).resolve(agent.companyId, { runId: run.id, agentId: agent.id, responsibleUserId, issueId, unavailableReason: unsupportedObservability })
            .catch(() => unavailableAgentObservability(agent.companyId, "configuration_invalid"))
        : Promise.resolve(null));
      if (aiBinding) {
        try {
          const isRemoteTarget = Boolean(
            selectedEnvironmentForConfig && selectedEnvironmentForConfig.driver !== "local",
          );
          if (prefetchedAiPromise) {
            const prefetchedAi = await prefetchedAiPromise;
            if (
              Boolean(prefetchedAi.preparedForRemoteTarget) !== isRemoteTarget ||
              (isRemoteTarget && prefetchedAi.boundRunId !== run.id)
            ) {
              speculation.transferAiRuntimeOwnership();
              await prefetchedAi.cleanup();
              managedAiRuntime = await time("configuration_ai_runtime", () =>
                prepareManagedAiRuntime(db, {
                  companyId: agent.companyId,
                  agentId: agent.id,
                  responsibleUserId,
                  adapterType: agent.adapterType,
                  binding: aiBinding,
                  pluginWorkerManager: input.services.pluginWorkerManager,
                  runId: run.id,
                  isRemoteTarget,
                  config: { ...cached.resolvedConfig },
                }),
              );
              onManagedAiRuntimeAcquired(managedAiRuntime);
            } else {
              managedAiRuntime = prefetchedAi;
              onManagedAiRuntimeAcquired(managedAiRuntime);
              speculation.transferAiRuntimeOwnership();
            }
          } else {
            managedAiRuntime = await time("configuration_ai_runtime", () =>
              prepareManagedAiRuntime(db, {
                companyId: agent.companyId,
                agentId: agent.id,
                responsibleUserId,
                adapterType: agent.adapterType,
                binding: aiBinding,
                pluginWorkerManager: input.services.pluginWorkerManager,
                runId: run.id,
                isRemoteTarget,
                config: { ...cached.resolvedConfig },
              }),
            );
            onManagedAiRuntimeAcquired(managedAiRuntime);
            speculation.transferAiRuntimeOwnership();
          }
        } catch (error) {
          if (isAiConnectionBusy(error) && !persistedNativeExecutionInput) {
            const authorizedNonAssigneeWake =
              parseObject(run.runnerProfileJson).aiConnectionNonAssigneeCommentWake === true ||
              (run.scheduledRetryReason === AI_CONNECTION_BUSY_RETRY_REASON &&
                isNonAssigneeWorkspaceBusyRetry(run.scheduledRetryReason, parseObject(run.contextSnapshot)));
            await finalizeAiConnectionBusyDeferral(run, error, !authorizedNonAssigneeWake);
            return { prepared: false as const };
          }
          warmCache.invalidate(warmCacheKey);
          if (agentSnapshotKey) warmCache.invalidateAgentSnapshot(agentSnapshotKey);
          if (isAiProviderBudgetExhaustedError(error)) {
            throw error;
          }
          if (responsibleUserId && issueId) {
            await connectionIntentService(db).request({ sub: agent.id, company_id: agent.companyId, run_id: run.id, responsible_user_id: responsibleUserId }, aiBinding.provider, { purpose: "ai" }).catch(() => {
              logger.warn({ runId: run.id, agentId: agent.id }, "Could not attach AI connection request; runtime configuration action remains available");
            });
          }
          throw new ConfigurationIncompleteFailure(error instanceof Error ? error.message : "Configure this agent’s AI connection", {
            configurationIncomplete: { reason: "ai_connection_unavailable", companyId: agent.companyId, agentId: agent.id, responsibleUserId,
              ...(!persistedNativeExecutionInput && readAiConnectionConfigurationFailure(error) ? { selectionFailure: readAiConnectionConfigurationFailure(error) } : {}),
              ...(readAiCredentialAccessFailure(error) ? { credentialAccess: readAiCredentialAccessFailure(error) } : {}),
              provider: aiBinding.provider, method: aiBinding.method, actionUrl: `/agents/${agent.id}/runtime`,
              fingerprint: `ai:${agent.id}:${responsibleUserId}:${JSON.stringify(aiBinding)}` },
          });
        }
        const savedAiAccount = parseObject(run.contextSnapshot?.aiConnection);
        if (persistedNativeExecutionInput && !managedAiSessionIdentityCompatible(
          savedAiAccount.sessionIdentity ?? savedAiAccount.identity,
          managedAiRuntime.sessionIdentity,
          managedAiRuntime.identity,
        )) {
          warmCache.invalidate(warmCacheKey);
          if (agentSnapshotKey) warmCache.invalidateAgentSnapshot(agentSnapshotKey);
          throw new ConfigurationIncompleteFailure(
            "The AI account changed while this native run was suspended. Start a new execution.",
            { configurationIncomplete: { reason: "ai_connection_changed", actionUrl: `/agents/${agent.id}/runtime` } },
          );
        }
        Object.assign(cached.resolvedConfig, managedAiRuntime.config);
        const preservedSkillSync = cached.runtimeConfig.paperclipSkillSync;
        cached.runtimeConfig = {
          ...cached.runtimeConfig,
          ...managedAiRuntime.config,
          ...(preservedSkillSync !== undefined ? { paperclipSkillSync: preservedSkillSync } : {}),
        };
        for (const key of AI_AUTH_ENV_KEYS) secretKeys.add(key);
        identityRedactor.addSecretValues(secretEnvironmentValues(cached.resolvedConfig.env, secretKeys));
        context.aiConnection = {
          ...managedAiRuntime.attribution,
          accountName: managedAiRuntime.accountName,
          identity: managedAiRuntime.identity,
          sessionIdentity: managedAiRuntime.sessionIdentity,
        };
        aiConnectionSnapshotPatch = {
          aiConnection: context.aiConnection,
          ...(context.aiRouterTaskKey ? { aiRouterTaskKey: context.aiRouterTaskKey } : {}),
          ...(context.aiRouterSelection ? { aiRouterSelection: context.aiRouterSelection } : {}),
        };
      }
      if (cached.secretManifest.length > 0) {
        context.paperclipSecrets = { manifest: cached.secretManifest };
      }
      context.paperclipWake = {
        ...parseObject(context.paperclipWake),
        connectorSkillInstructions: cached.connectorSkillInstructions,
        mcpAppContext: cached.mcpAppContext,
      };
      cached.runtimeConfig = await prepareConnectionInstructionDelivery({
        resolve: async () => cached.connectionInstructions,
        context,
        config: cached.runtimeConfig,
        native: agent.adapterType === "paperclip_runner",
      });
      const resolvedObsSnapshot = await observabilityPromise;
      const harness = agentHarnessType(agent.adapterType, cached.runtimeConfig);
      let observability = cachedObs.mode === "disabled" ? cachedObs.observability : undefined;
      if (cachedObs.mode === "enabled" && resolvedObsSnapshot) {
        observability = unsupportedObservability !== "unsupported_home_mode" && observabilityKind(harness)
          ? agentObservabilityLaunch(resolvedObsSnapshot, { kind: observabilityKind(harness)!, companyId: agent.companyId, agentId: agent.id })
          : undefined;
        await reportUnavailableObservability(resolvedObsSnapshot);
      } else if (cachedObs.mode === "unavailable_deterministic") {
        await reportUnavailableObservability(
          unavailableAgentObservability(agent.companyId, cachedObs.reason, cachedObs.revision),
        );
      }
      if (observability) {
        identityRedactor.values.push(...observabilitySecretValues(observability));
        identityRedactor.values.sort((a, b) => b.length - a.length);
      }
      // A cached preparation can supply deferred bundles to an already pinned run.
      // Keep its delivery hint without replacing any of that run's pins.
      const skillSnapshotPatchToApply = !hasStoredVersions ? cached.skillSnapshotPatch
        : cached.skillSnapshotPatch?.deferredPluginSkills && !run.contextSnapshot?.deferredPluginSkills
          ? { deferredPluginSkills: true } : null;
      if (skillSnapshotPatchToApply) {
        Object.assign(context, skillSnapshotPatchToApply);
      }
      if (cached.shadowedSkills.length > 0) {
        context.shadowedSkills = cached.shadowedSkills;
      }
      const cachedFingerprint = cached.providerCredentialFingerprint ?? null;
      const hasInheritedWarmFingerprint =
        Object.prototype.hasOwnProperty.call(context, PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY);
      const warmFingerprintPatch = cachedFingerprint
        ? { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: cachedFingerprint }
        : null;
      if (cachedFingerprint) {
        context[PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY] = cachedFingerprint;
      } else if (hasInheritedWarmFingerprint) {
        delete context[PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY];
      }
      const mergedContextSnapshotPatch = {
        ...(aiConnectionSnapshotPatch ?? {}),
        ...(skillSnapshotPatchToApply ?? {}),
        ...(warmFingerprintPatch ?? {}),
      };
      const clearInheritedWarmFingerprint = !cachedFingerprint && hasInheritedWarmFingerprint;
      if (Object.keys(mergedContextSnapshotPatch).length > 0 || clearInheritedWarmFingerprint) {
        const baseSnapshot = clearInheritedWarmFingerprint
          ? sql`(coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) - ${PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY})`
          : sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb)`;
        await db.update(heartbeatRuns).set({
          contextSnapshot: Object.keys(mergedContextSnapshotPatch).length > 0
            ? sql`${baseSnapshot} || ${JSON.stringify(mergedContextSnapshotPatch)}::jsonb`
            : baseSnapshot,
        }).where(eq(heartbeatRuns.id, run.id));
      }
      return {
        prepared: true as const,
        mergedConfig: cached.mergedConfig,
        configSnapshot: cached.configSnapshot,
        runScopedMentionedSkillKeys: cached.runScopedMentionedSkillKeys,
        githubSelection: cached.githubSelection,
        useHostGitHub: cached.useHostGitHub,
        resolvedConfig: cached.resolvedConfig,
        configuredTaskEnvironment: cached.configuredTaskEnvironment,
        secretKeys,
        secretManifest: cached.secretManifest,
        runtimeSkillEntries: cached.runtimeSkillEntries,
        nativeRunnerPreparationSpans: warmCacheSpans,
        runtimeConfig: cached.runtimeConfig,
        agentIdentity: cached.agentIdentity,
        observability,
      };
    }
  }
  const skillActor: AuthorizationActor = { type: "agent", agentId: agent.id, companyId: agent.companyId,
    runId: run.id, source: "agent_jwt", onBehalfOfUserId: responsibleUserId === "local-board" ? null : responsibleUserId };
  const [observabilityResult, mentionedSkills, githubIdentity, warmBeforeFingerprintResult] = await Promise.allSettled([
    agentObservabilityService(db).resolve(agent.companyId, { runId: run.id, agentId: agent.id, responsibleUserId, issueId, unavailableReason: unsupportedObservability })
      .catch(() => unavailableAgentObservability(agent.companyId, "configuration_invalid")),
    preconfiguredHome || pinnedSkillTest
      ? Promise.resolve({ skillKeys: [] as string[], userAuthorizedSkillIds: [] as string[] })
      : time("configuration_mentions", () => retryIdempotentDatabaseOperation(() => resolveRunScopedMentionedSkills({
      db,
      companyId: agent.companyId,
      issueId,
      commentIds: wakeCommentIds,
      actor: skillActor,
    }))),
    time("configuration_github_identity", () => retryIdempotentDatabaseOperation(() => resolveManagedGitHubIdentitySelection(db, agent.companyId, {
      agentId: agent.id, responsibleUserId, allowStandingDelegation: false,
    }))),
    effectiveWarmEligible && warmCacheKey
      ? readWarmTurnPrepareRevisionFingerprintDetailed(db, {
          ...warmCacheKey,
          selectedEnvironmentId,
          wakeCommentIds,
          allowSyntheticPrewarmIssue: Boolean(input.task.prewarmSyntheticIssue),
          prewarmOriginKind: input.task.prewarmSyntheticIssue?.originKind,
          prewarmProjectId: input.task.prewarmSyntheticIssue ? (taskProjectContext?.id ?? null) : null,
        })
      : Promise.resolve(null),
  ]);
  const observabilitySnapshot: ResolvedAgentObservability = observabilityResult.status === "fulfilled"
    ? observabilityResult.value
    : unavailableAgentObservability(agent.companyId, "configuration_invalid");
  const identityRedactor = createAgentIdentityRedactor();
  const earlyObservability = unsupportedObservability === undefined && observabilityKind(initialHarness)
    ? agentObservabilityLaunch(observabilitySnapshot, { kind: observabilityKind(initialHarness)!, companyId: agent.companyId, agentId: agent.id }) : undefined;
  identityRedactor.values.push(...observabilitySecretValues(earlyObservability));
  onIdentityRedactorPrepared(identityRedactor);
  // The executor keeps these values in its failure redactor before any later
  // preparation step can fail. Subsequent provider/identity values extend it.
  onFailureSecretsResolved(() => []);
  if (mentionedSkills.status === "rejected") throw mentionedSkills.reason;
  if (githubIdentity.status === "rejected") throw githubIdentity.reason;
  const { skillKeys: runScopedMentionedSkillKeys, userAuthorizedSkillIds } = mentionedSkills.value;
  if (userAuthorizedSkillIds.length > 0) {
    context.userAuthorizedSkillIds = userAuthorizedSkillIds;
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ userAuthorizedSkillIds })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, run.id));
  } else if (hasInheritedUserAuthorizedSkills) {
    delete context.userAuthorizedSkillIds;
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) - 'userAuthorizedSkillIds'`,
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, run.id));
  }
  const runScopedSkillKeys =
    !pinnedSkillTest && acceptedPlanContinuationWake &&
    !acceptedPlanWakeRoutingDecision?.suppressAcceptedContinuation
      ? [...runScopedMentionedSkillKeys, ACCEPTED_PLAN_CONVERSION_SKILL_KEY]
      : runScopedMentionedSkillKeys;
  const githubSelection = githubIdentity.value;
  const useHostGitHub =
    !githubSelection.configured &&
    trustPreset.kind === "standard" &&
    ["local", "ssh"].includes(
      selectedEnvironmentForConfig?.driver ?? "local",
    );

  if (isCloudTrial) {
    await assertCompanyAiBillingPolicyAllowsConnection(
      db,
      agent.companyId,
      { method: "api_key", provider: "openrouter" },
      { forRunAdmission: true },
    );
  }
  const stripAiEnv = Boolean(aiBinding) || isCloudTrial;
  const { resolvedConfig, configuredTaskEnvironment, providerCredentialFingerprint, secretKeys, secretManifest } =
    await time("configuration_secrets", () => resolveExecutionRunAdapterConfig({
      db,
      managedAiCredentials: stripAiEnv,
      managedGitHubCredentials: !useHostGitHub,
      companyId: agent.companyId,
      agentId: agent.id,
      adapterType: agent.adapterType,
      issueId: isSyntheticPrewarm ? null : issueId,
      heartbeatRunId: isSyntheticPrewarm ? null : run.id,
      environmentId: selectedEnvironmentForConfig?.id ?? null,
      environmentEnv: stripAiEnv ? stripAiAuthBindings(selectedEnvironmentForConfig?.envVars) : selectedEnvironmentForConfig?.envVars ?? null,
      environmentDriver: selectedEnvironmentForConfig?.driver ?? null,
      projectId: taskProjectContext?.id ?? null,
      routineId: routineEnvContext.routineId,
      responsibleUserId,
      executionRunConfig: stripAiEnv ? { ...executionRunConfig, env: stripAiAuthBindings(executionRunConfig.env) } : executionRunConfig,
      projectEnv: stripAiEnv ? stripAiAuthBindings(taskProjectContext?.env) : taskProjectContext?.env ?? null,
      routineEnv: stripAiEnv ? stripAiAuthBindings(routineEnvContext.env) : routineEnvContext.env,
      secretsSvc,
      trustPreset,
    }));
  onFailureSecretsResolved(() => collectRunFailureSecretValues(resolvedConfig.env, secretKeys));
  identityRedactor.addSecretValues(secretEnvironmentValues(resolvedConfig.env, secretKeys));
  if (secretManifest.length > 0) {
    context.paperclipSecrets = {
      manifest: secretManifest,
    };
  } else {
    delete context.paperclipSecrets;
  }
  const baseSkillConfig = pinnedSkillTest
    ? writePaperclipSkillSyncPreference({ ...resolvedConfig }, [pinnedSkillTest])
    : applyRunScopedMentionedSkillKeys({ ...resolvedConfig }, runScopedSkillKeys);
  const nativeRunnerPreparationSpans: NativeRunHistoricalSpan[] = [...warmCacheSpans];
  let skillsPrepareStartedAtMs = Date.now();
  let skillsPrepareEndedAtMs = skillsPrepareStartedAtMs;
  let skillDeliveryConfig: Record<string, unknown> = baseSkillConfig;
  let resolvedShadowedSkills: Array<{ key: string; shadowedBy: string }> = savedShadowedSkills;
  let pendingSkillSnapshotPatch: Record<string, unknown> | null = null;
  const reuseAdmittedSkills = input.task.adoptingLiveRunner === true && hasStoredVersions
    && persistedNativeExecutionInput != null && "runtimeContext" in persistedNativeExecutionInput;
  const prepareSkills = async () => {
    const driver = selectedEnvironmentForConfig?.driver;
    const { config: effectiveResolvedConfig, skillKeys: environmentSkills, shadowedSkills, environmentRows,
      runtimeSkillPackagesVersion } = hasStoredVersions
      ? { config: baseSkillConfig, skillKeys: [] as string[], shadowedSkills: savedShadowedSkills,
          // A retry keeps its original selection. Only the live driver declaration
          // at dispatch can authorize sending an offer.
          runtimeSkillPackagesVersion: driver === "plugin" && run.contextSnapshot?.deferredPluginSkills === true ? 1 : undefined }
      : await retryIdempotentDatabaseOperation(() => environmentSkillConfig(db, agent.companyId, selectedEnvironmentForConfig, baseSkillConfig, false, true));
    const stageOnRunner = driver === "ssh" || driver === "sandbox" || runtimeSkillPackagesVersion !== undefined;
    resolvedShadowedSkills = shadowedSkills ?? [];
    skillDeliveryConfig = effectiveResolvedConfig;
    const runtimeSkillPreference = readPaperclipSkillSyncPreference(effectiveResolvedConfig);
    skillsPrepareStartedAtMs = Date.now();
    try {
      const versionSelections = hasStoredVersions
        ? new Map(Object.entries(storedVersions).filter((entry): entry is [string, string | null] => entry[1] === null || typeof entry[1] === "string"))
        : skillVersionSelectionMap(runtimeSkillPreference.desiredSkillEntries, {
          versionPinsEnabled: resolvedInstanceSettings.experimental.enableBetaSkills === true,
        });
      if (!hasStoredVersions && pinnedSkillTest) versionSelections.set(pinnedSkillTest.key, pinnedSkillTest.versionId);
      return await withSkillActor(skillActor, () => companySkills.withRuntimeSkillEntries(agent.companyId, {
        environmentRows,
        publishVersion: agent.adapterType === "paperclip_runner" && stageOnRunner
          ? async (database, version) => preparedSkillSource(await describeSkillVersion(database, version), "runner")
          : undefined,
        versionSelections, admittedVersionsOnly: reuseAdmittedSkills,
        ...(hasStoredVersions
          ? { onlyKeys: new Set(Object.keys(storedVersions)) }
          : { selectionConfig: effectiveResolvedConfig, includeLegacy: agent.adapterType !== "paperclip_runner" }),
        selectVersions: async resolved => {
          const availableKeys = new Set(resolved.map(entry => entry.key));
          if (!hasStoredVersions && pinnedSkillTest && (!availableKeys.has(pinnedSkillTest.key)
            || shadowedSkills?.some(skill => skill.key === pinnedSkillTest.key))) {
            throw new ConfigurationIncompleteFailure("The skill test's pinned skill is unavailable or no longer permitted.", {
              configurationIncomplete: { reason: "skill_unavailable", actionUrl: "/skills" },
            });
          }
          if (hasStoredVersions && Object.keys(storedVersions).some(key => !availableKeys.has(key))) {
            throw new ConfigurationIncompleteFailure("A pinned skill is unavailable or no longer permitted.", {
              configurationIncomplete: { reason: "skill_unavailable", actionUrl: "/skills" },
            });
          }
          skillDeliveryConfig = writePaperclipSkillSyncPreference(effectiveResolvedConfig,
            resolved.map(entry => ({ key: entry.key, versionId: entry.versionId ?? null })));
          if (!hasStoredVersions) {
            const skillVersions = Object.fromEntries(resolved.map(entry => [entry.key, entry.versionId ?? entry.currentVersionId ?? null]));
            pendingSkillSnapshotPatch = {
              skillVersions, skillSelectionSnapshot: true,
              ...(shadowedSkills?.length ? { shadowedSkills } : {}),
              ...(runtimeSkillPackagesVersion !== undefined && agent.adapterType === "paperclip_runner" && resolved.length
                ? { deferredPluginSkills: true } : {}),
            };
          }
          return availableKeys;
        },
      }, async entries => {
        // Native execution inputs already pin their bundles. A directory adapter
        // can keep using its source past the asset lease, including after restart.
        if (agent.adapterType !== "paperclip_runner" && entries.length) {
          const digests = entries.flatMap(entry => preparedSkillBundle(entry)?.digest ?? []);
          if (digests.length) pendingSkillSnapshotPatch = { ...pendingSkillSnapshotPatch, skillAssetDigests: digests };
        }
        for (const key of [...runScopedMentionedSkillKeys.filter(key => !shadowedSkills?.some(skill => skill.key === key)), ...(hasStoredVersions ? [] : environmentSkills)]) {
          const entry = entries.find(candidate => candidate.key === key);
          if (!entry || entry.sourceStatus === "missing") {
            identityRedactor.addSecretValues(collectRunFailureSecretValues(resolvedConfig.env, secretKeys));
            const detail = identityRedactor.redact(entry?.missingDetail?.trim());
            throw new ConfigurationIncompleteFailure(`A referenced skill is unavailable.${detail ? ` ${detail}` : " Restore its installed version or update the task's skill reference."}`, {
              configurationIncomplete: { reason: "skill_unavailable", skillKey: key, actionUrl: "/skills",
                ...(entry?.versionId ? { skillVersionId: entry.versionId } : {}), ...(detail ? { detail } : {}) },
            });
          }
        }
        return entries;
      }));
    } catch (error) {
      if (agent.adapterType === "paperclip_runner") {
        await recordFailedSkillPreparation({
          runId: run.id,
          startedAtMs: skillsPrepareStartedAtMs,
          onEvent: async (event) => {
            await appendRunEvent(run, event);
          },
        });
      }
      throw error;
    }
  };
  const aiRuntimePreparation = isSyntheticPrewarm
    ? Promise.resolve(null)
    : aiBinding
      ? time("configuration_ai_runtime", () => prepareManagedAiRuntime(db, {
          companyId: agent.companyId,
          agentId: agent.id,
          responsibleUserId,
          adapterType: agent.adapterType,
          binding: aiBinding,
          pluginWorkerManager: input.services.pluginWorkerManager,
          runId: run.id,
          isRemoteTarget: Boolean(selectedEnvironmentForConfig && selectedEnvironmentForConfig.driver !== "local"),
          config: { ...resolvedConfig },
        })).then(runtime => {
          onManagedAiRuntimeAcquired(runtime);
          return { kind: "managed" as const, runtime };
        })
      : isAgentUsingCloudTrialInference(agent.runtimeConfig)
        ? time("configuration_ai_runtime", () => getDefaultCloudTrialInferenceController().prepareCloudTrialRuntime(db, {
            companyId: agent.companyId,
            agentId: agent.id,
            runId: run.id,
            model: typeof resolvedConfig.model === "string" ? resolvedConfig.model : undefined,
          })).then(runtime => {
            input.onCloudTrialRuntimeCleanup?.(runtime.cleanup);
            return { kind: "cloud_trial" as const, runtime };
          })
        : Promise.resolve(null);
  const prepareMcpAppContext = () => typeof context.issueId === "string"
    ? time("configuration_mcp_app_context", () => mcpAppViewsService(db).runContextForIssue(agent.companyId, context.issueId as string))
      .then(renderMcpAppRunContext)
      .catch((error) => {
        logger.warn({ err: error, runId: run.id }, "App context from task widgets could not be loaded; the run continues without it");
        return null;
      })
    : Promise.resolve(null);
  const [preparedAiRuntime, preparedSkills, preparedAssignments, preparedInstructions, preparedAgentIdentity, preparedMcpSkills, preparedMcpAppContext] = await withToolDiscoveryScope(
    db,
    { companyId: agent.companyId, agentId: agent.id, runId: run.id },
    () => withSlackPreparationScope(
      db,
      { companyId: agent.companyId, agentId: agent.id, runId: run.id },
      () => withMicrosoftTeamsPreparationScope(
        db,
        { companyId: agent.companyId, agentId: agent.id, runId: run.id },
        () => {
        // Start the single skill selection before concurrent discovery can
        // occupy the pool and force it to open a new database connection.
        const skillsPreparation = (preconfiguredHome || storedVersionsInvalid ? Promise.resolve([])
          : time(reuseAdmittedSkills ? "configuration_skills_adopted" : "configuration_skills", prepareSkills))
          .finally(() => { skillsPrepareEndedAtMs = Date.now(); });
        const mcpSkillsPreparation = preconfiguredHome ? Promise.resolve(null)
          : time("configuration_mcp_skills", () => retryIdempotentDatabaseOperation(() => resolveMcpConnectionSkillsForRun(db, {
              companyId: agent.companyId,
              agentId: agent.id,
              runId: run.id,
              ...(isSyntheticPrewarm ? { prewarmContext: { responsibleUserId } } : {}),
            })))
            .catch((error) => {
              logger.warn({ err: error, runId: run.id }, "Skills from connected apps could not be prepared; the run continues without them");
              return null;
            });
        const assignmentsPreparation = preconfiguredHome ? Promise.resolve([]) : time("configuration_connector_assignments", () => resolveConnectorAssignments(db, { companyId: agent.companyId, agentId: agent.id, runId: run.id, issueId: typeof context.issueId === "string" ? context.issueId : undefined }));
        const needsManagedAgentIdentity = supportsManagedAgentIdentity(
          agent.adapterType,
          agent.adapterConfig,
          run.runtimeMode === "native" ? run.driverKind : undefined,
        );
        const agentIdentityPreparation = needsManagedAgentIdentity
          ? time("configuration_agent_identity", () =>
              isSyntheticPrewarm
                ? agentIdentityService(db).getExistingAgentIdentity(agent.companyId, agent.id)
                : agentIdentityService(db).ensureAgentIdentity(agent.companyId, agent.id),
            )
          : Promise.resolve(undefined);
        return Promise.allSettled([
          aiRuntimePreparation,
          skillsPreparation,
          assignmentsPreparation,
          assignmentsPreparation.then(() => time("configuration_connection_instructions", () => resolveAssignedConnectionInstructionsForRun(db, {
            companyId: agent.companyId,
            agentId: agent.id,
            runId: run.id,
            ...(isSyntheticPrewarm ? { prewarmContext: { responsibleUserId } } : {}),
          }))),
          agentIdentityPreparation,
          mcpSkillsPreparation,
          prepareMcpAppContext(),
        ]);
      },
      ),
    ),
  );
  let aiConnectionSnapshotPatch: Record<string, unknown> | null = null;
  if (preparedAiRuntime.status === "rejected") {
    const error = preparedAiRuntime.reason;
    if (aiBinding) {
      if (isAiConnectionBusy(error) && !persistedNativeExecutionInput) {
        const authorizedNonAssigneeWake =
          parseObject(run.runnerProfileJson).aiConnectionNonAssigneeCommentWake === true ||
          (run.scheduledRetryReason === AI_CONNECTION_BUSY_RETRY_REASON &&
            isNonAssigneeWorkspaceBusyRetry(run.scheduledRetryReason, parseObject(run.contextSnapshot)));
        await finalizeAiConnectionBusyDeferral(run, error, !authorizedNonAssigneeWake);
        return { prepared: false as const };
      }
      if (isAiProviderBudgetExhaustedError(error)) {
        throw error;
      }
      if (!isSyntheticPrewarm && responsibleUserId && issueId) {
        await connectionIntentService(db).request({ sub: agent.id, company_id: agent.companyId, run_id: run.id, responsible_user_id: responsibleUserId }, aiBinding.provider, { purpose: "ai" }).catch(() => {
          logger.warn({ runId: run.id, agentId: agent.id }, "Could not attach AI connection request; runtime configuration action remains available");
        });
      }
      throw new ConfigurationIncompleteFailure(error instanceof Error ? error.message : "Configure this agent’s AI connection", {
        configurationIncomplete: { reason: "ai_connection_unavailable", companyId: agent.companyId, agentId: agent.id, responsibleUserId,
          ...(!persistedNativeExecutionInput && readAiConnectionConfigurationFailure(error)
            ? { selectionFailure: readAiConnectionConfigurationFailure(error) } : {}),
          ...(readAiCredentialAccessFailure(error)
            ? { credentialAccess: readAiCredentialAccessFailure(error) } : {}),
          provider: aiBinding.provider, method: aiBinding.method, actionUrl: `/agents/${agent.id}/runtime`,
          fingerprint: `ai:${agent.id}:${responsibleUserId}:${JSON.stringify(aiBinding)}` },
      });
    }
    throw error;
  }
  const aiRuntimeOutcome = preparedAiRuntime.value;
    const preAiResolvedConfig = warmEligible ? structuredClone(resolvedConfig) : null;
    const preAiSecretKeys = warmEligible ? new Set(secretKeys) : null;
    const earlyObsSecretSet = new Set(observabilitySecretValues(earlyObservability));
    const preAiIdentityRedactorValues = warmEligible
      ? identityRedactor.values.filter((value) => !earlyObsSecretSet.has(value))
      : null;
    if (aiRuntimeOutcome?.kind === "managed") {
      managedAiRuntime = aiRuntimeOutcome.runtime;
      const savedAiAccount = parseObject(run.contextSnapshot?.aiConnection);
      if (persistedNativeExecutionInput && !managedAiSessionIdentityCompatible(
        savedAiAccount.sessionIdentity ?? savedAiAccount.identity,
        managedAiRuntime.sessionIdentity,
        managedAiRuntime.identity,
      )) {
        throw new ConfigurationIncompleteFailure("The AI account changed while this native run was suspended. Start a new execution.", { configurationIncomplete: { reason: "ai_connection_changed", actionUrl: `/agents/${agent.id}/runtime` } });
      }
      Object.assign(resolvedConfig, managedAiRuntime.config);
    for (const key of AI_AUTH_ENV_KEYS) secretKeys.add(key);
    identityRedactor.addSecretValues(secretEnvironmentValues(resolvedConfig.env, secretKeys));
    context.aiConnection = { ...managedAiRuntime.attribution, accountName: managedAiRuntime.accountName, identity: managedAiRuntime.identity, sessionIdentity: managedAiRuntime.sessionIdentity };
    aiConnectionSnapshotPatch = {
      aiConnection: context.aiConnection,
      ...(context.aiRouterTaskKey ? { aiRouterTaskKey: context.aiRouterTaskKey } : {}),
      ...(context.aiRouterSelection ? { aiRouterSelection: context.aiRouterSelection } : {}),
    };
  } else if (aiRuntimeOutcome?.kind === "cloud_trial") {
    const cloudTrialRuntime = aiRuntimeOutcome.runtime;
    const currentEnv = parseObject(resolvedConfig.env);
    resolvedConfig.env = {
      ...stripAiAuthBindings(currentEnv),
      ...cloudTrialRuntime.env,
    };
    resolvedConfig.model = cloudTrialRuntime.defaultModel;
    for (const key of AI_AUTH_ENV_KEYS) secretKeys.add(key);
    identityRedactor.addSecretValues(cloudTrialRuntime.secretValues);
  }
  if (pendingSkillSnapshotPatch) {
    Object.assign(context, pendingSkillSnapshotPatch);
  }
  if (resolvedShadowedSkills.length) {
    context.shadowedSkills = resolvedShadowedSkills;
  }
  const hasInheritedFingerprint =
    Object.prototype.hasOwnProperty.call(context, PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY);
  const providerCredentialFingerprintPatch = providerCredentialFingerprint
    ? { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: providerCredentialFingerprint }
    : null;
  if (providerCredentialFingerprint) {
    context[PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY] = providerCredentialFingerprint;
  } else if (hasInheritedFingerprint) {
    delete context[PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY];
  }
  const clearInheritedFingerprint = !providerCredentialFingerprint && hasInheritedFingerprint;
  const mergedContextSnapshotPatch = {
    ...(aiConnectionSnapshotPatch ?? {}),
    ...(pendingSkillSnapshotPatch ?? {}),
    ...(providerCredentialFingerprintPatch ?? {}),
  };
  const postWaveUpdates: Promise<unknown>[] = [];
  if (!isSyntheticPrewarm && (Object.keys(mergedContextSnapshotPatch).length > 0 || clearInheritedFingerprint)) {
    const baseSnapshot = clearInheritedFingerprint
      ? sql`(coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) - ${PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY})`
      : sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb)`;
    postWaveUpdates.push(
      db.update(heartbeatRuns).set({
        contextSnapshot: Object.keys(mergedContextSnapshotPatch).length > 0
          ? sql`${baseSnapshot} || ${JSON.stringify(mergedContextSnapshotPatch)}::jsonb`
          : baseSnapshot,
      }).where(eq(heartbeatRuns.id, run.id)),
    );
  }
  if (resolvedShadowedSkills.length && !hasStoredVersions) {
    postWaveUpdates.push(
      appendRunEvent(run, {
        eventType: "skills.shadowed",
        stream: "system",
        level: "warn",
        message: resolvedShadowedSkills.map(({ key, shadowedBy }) => `Skill "${key}" was skipped because required plugin skill "${shadowedBy}" uses the same name.`).join("\n"),
        payload: { shadowedSkills: resolvedShadowedSkills },
      }),
    );
  }
  if (postWaveUpdates.length > 0) {
    await Promise.all(postWaveUpdates);
  }
  if (storedVersionsInvalid) {
    throw new ConfigurationIncompleteFailure("The saved skill selection is incomplete. Recover its exact versions before retrying.", {
      configurationIncomplete: { reason: "skill_unavailable", actionUrl: "/skills" },
    });
  }
  if (preparedSkills.status === "rejected") {
    const err = preparedSkills.reason;
    if (err instanceof ConfigurationIncompleteFailure && typeof err.resultJson?.configurationIncomplete === "object" && err.resultJson.configurationIncomplete !== null) {
      const info = err.resultJson.configurationIncomplete as Record<string, unknown>;
      if (typeof info.detail === "string") {
        info.detail = identityRedactor.redact(info.detail);
        err.message = identityRedactor.redact(err.message);
      }
    }
    throw err;
  }
  if (preparedAssignments.status === "rejected") {
    throw preparedAssignments.reason;
  }
  if (preparedInstructions.status === "rejected") {
    throw preparedInstructions.reason;
  }
  if (preparedAgentIdentity.status === "rejected") {
    throw preparedAgentIdentity.reason;
  }
  if (aiRuntimeOutcome?.kind === "managed") {
    const preparedSkillSync = skillDeliveryConfig.paperclipSkillSync;
    skillDeliveryConfig = {
      ...skillDeliveryConfig,
      ...managedAiRuntime!.config,
      ...(preparedSkillSync !== undefined ? { paperclipSkillSync: preparedSkillSync } : {}),
    };
  } else if (aiRuntimeOutcome?.kind === "cloud_trial") {
    skillDeliveryConfig = { ...skillDeliveryConfig, env: resolvedConfig.env, model: resolvedConfig.model };
  }
  const runtimeSkillEntries = preparedSkills.value;
  if (reuseAdmittedSkills) {
    await appendRunEvent(run, { eventType: "lifecycle", stream: "system", level: "info",
      message: "Reconnecting to the running agent with the skills it already has",
      payload: { skillPreparation: "reused_admitted", skills: runtimeSkillEntries.length } });
  }
  nativeRunnerPreparationSpans.push({
    name: "skills.prepare",
    parentName: "task.prepare",
    startedAtMs: skillsPrepareStartedAtMs,
    endedAtMs: skillsPrepareEndedAtMs,
  });
  const connectorAssignments = preparedAssignments.value;
  const connectionInstructions = withConnectorResources(preparedInstructions.value, connectorAssignments);
  const appliedConnectorSkills = await time("configuration_connector_skills", () => applyConnectorSkills(skillDeliveryConfig, runtimeSkillEntries, connectorAssignments));
  const mcpSkills = preparedMcpSkills.status === "fulfilled" ? preparedMcpSkills.value : null;
  if (mcpSkills?.skipped.length) {
    await appendRunEvent(run, { eventType: "skills.mcp_unavailable", stream: "system", level: "warn",
      message: mcpSkills.skipped.map(({ skillName, appName, reason }) => skillName ? `Skill "${skillName}" from ${appName} was not loaded: ${reason}` : reason).join("\n"),
      payload: { skipped: mcpSkills.skipped } });
  }
  const connectorSkillConfig = mcpSkills?.loaded.length
    ? await time("configuration_mcp_skill_bundles", () => applyMcpConnectionSkills(appliedConnectorSkills, mcpSkills.loaded))
    : appliedConnectorSkills;
  // Both CLI adapters and native context materialization use the same resolved set.
  runtimeSkillEntries.splice(0, runtimeSkillEntries.length, ...connectorSkillConfig.paperclipRuntimeSkills);
  const connectorDelivery = await time("configuration_connector_delivery", () => prepareConnectorSkillDelivery(connectorSkillConfig, agent.adapterType));
  // Always replace this runtime-only field; caller wake data cannot supply skills.
  // App context is server-owned too: a caller's wake data cannot supply it.
  context.paperclipWake = {
    ...parseObject(context.paperclipWake),
    connectorSkillInstructions: connectorDelivery.instructions,
    mcpAppContext: preparedMcpAppContext.status === "fulfilled" ? preparedMcpAppContext.value : null,
  };
  const canStoreWarmCache = Boolean(
    warmEligible &&
    !prewarmSignal?.aborted &&
    !hasStoredVersions &&
    warmCacheKey &&
    preAiResolvedConfig &&
    preAiSecretKeys &&
    preAiIdentityRedactorValues,
  );
  const storeStartedAtMs = Date.now();
  const beforeFp = warmBeforeFingerprintResult.status === "fulfilled" ? warmBeforeFingerprintResult.value : null;
  const afterFpPromise = canStoreWarmCache && warmCacheKey && beforeFp && beforeFp.ok && beforeFp.wakeCommentSkillMentions === 0
    ? readWarmTurnPrepareRevisionFingerprintDetailed(db, {
        ...warmCacheKey,
        selectedEnvironmentId,
        wakeCommentIds,
        prior: beforeFp?.ok ? { fingerprint: beforeFp.fingerprint, watermarks: beforeFp.watermarks } : undefined,
        allowSyntheticPrewarmIssue: Boolean(input.task.prewarmSyntheticIssue),
        prewarmOriginKind: input.task.prewarmSyntheticIssue?.originKind,
        prewarmProjectId: input.task.prewarmSyntheticIssue ? (taskProjectContext?.id ?? null) : null,
      })
    : Promise.resolve(null);
  afterFpPromise.catch(() => null);
  let runtimeConfig = await prepareConnectionInstructionDelivery({
    resolve: async () => connectionInstructions,
    context, config: connectorDelivery.config, native: agent.adapterType === "paperclip_runner",
  });
  const agentIdentity = preparedAgentIdentity.value;
  identityRedactor.values.push(...createAgentIdentityRedactor(agentIdentity?.privateKeyPem).values);
  const harness = agentHarnessType(agent.adapterType, runtimeConfig);
  const observability = unsupportedObservability !== "unsupported_home_mode" && observabilityKind(harness)
    ? agentObservabilityLaunch(observabilitySnapshot, { kind: observabilityKind(harness)!, companyId: agent.companyId, agentId: agent.id }) : undefined;
  identityRedactor.values.push(...observabilitySecretValues(observability));
  identityRedactor.values.sort((a, b) => b.length - a.length);
  await reportUnavailableObservability(observabilitySnapshot);
  onIdentityRedactorPrepared(identityRedactor);
  if (agentIdentity) secretKeys.add("PAPERCLIP_AGENT_PRIVATE_KEY");
  const observabilityCache =
    observabilitySnapshot.state === "disabled"
      ? ({ mode: "disabled", observability } as const)
      : observabilitySnapshot.state === "unavailable" &&
          (observabilitySnapshot.reason === "unsupported_harness" || observabilitySnapshot.reason === "unsupported_home_mode")
        ? ({
            mode: "unavailable_deterministic",
            reason: observabilitySnapshot.reason,
            revision: observabilitySnapshot.revision,
          } as const)
        : ({ mode: "enabled" } as const);
  const observabilityMode: WarmTurnObservabilityCacheMode = observabilityCache.mode;
  if (
    canStoreWarmCache &&
    warmCacheKey &&
    preAiResolvedConfig &&
    preAiSecretKeys &&
    preAiIdentityRedactorValues
  ) {
    const afterFp = await afterFpPromise;
    const changedFields = beforeFp?.ok && afterFp?.ok
      ? diffFingerprints(beforeFp.fingerprint, afterFp.fingerprint)
      : undefined;
    if (
      !prewarmSignal?.aborted &&
      beforeFp?.ok &&
      afterFp?.ok &&
      afterFp.wakeCommentSkillMentions === 0 &&
      fingerprintsEqual(beforeFp.fingerprint, afterFp.fingerprint)
    ) {
      const fp = afterFp;
      let cachedRuntimeConfig = runtimeConfig;
      if (managedAiRuntime) {
        const sanitizedRuntimeConfig = cloneRuntimeConfigWithPreparedSkills(runtimeConfig);
        for (const key of Object.keys(managedAiRuntime.config)) {
          if (key === "paperclipSkillSync") continue;
          if (Object.prototype.hasOwnProperty.call(preAiResolvedConfig, key)) {
            sanitizedRuntimeConfig[key] = structuredClone(preAiResolvedConfig[key]);
          } else {
            delete sanitizedRuntimeConfig[key];
          }
        }
        const strippedEnv = stripAiAuthBindings(parseObject(sanitizedRuntimeConfig.env));
        const preAiEnv = parseObject(preAiResolvedConfig.env);
        sanitizedRuntimeConfig.env = { ...strippedEnv, ...preAiEnv };
        cachedRuntimeConfig = sanitizedRuntimeConfig;
      }
      const cachedSecretKeys = [...preAiSecretKeys, ...(agentIdentity ? ["PAPERCLIP_AGENT_PRIVATE_KEY"] : [])];
      const cachedRedactorValues = [
        ...preAiIdentityRedactorValues,
        ...createAgentIdentityRedactor(agentIdentity?.privateKeyPem).values,
      ].sort((a, b) => b.length - a.length);
      const skillPatchRecord = pendingSkillSnapshotPatch as Record<string, unknown> | null;
      const patchSkillVersions = skillPatchRecord && typeof skillPatchRecord.skillVersions === "object" && skillPatchRecord.skillVersions !== null
        ? skillPatchRecord.skillVersions as Record<string, string | null>
        : null;
      const resolvedSkillVersions = patchSkillVersions ?? normalizedStoredSkillVersions ?? Object.fromEntries(
        runtimeSkillEntries.map(entry => [entry.key, entry.versionId ?? entry.currentVersionId ?? null]),
      );
      const needsManagedAgentIdentity = supportsManagedAgentIdentity(
        agent.adapterType,
        agent.adapterConfig,
        run.runtimeMode === "native" ? run.driverKind : undefined,
      );
      const agentSnapshotEligible = Boolean(
        agentSnapshotKey &&
        runScopedMentionedSkillKeys.length === 0 &&
        userAuthorizedSkillIds.length === 0 &&
        !fp.issueSnapshotOverrides.hasAny &&
        fp.fingerprint.mcpAppViewsRev === "0:" &&
        (!isSyntheticPrewarm || !needsManagedAgentIdentity || Boolean(agentIdentity)),
      );
      warmCache.set(warmCacheKey, warmInputDigest, fp.fingerprint, {
        mergedConfig,
        configSnapshot,
        runScopedMentionedSkillKeys,
        githubSelection,
        useHostGitHub,
        resolvedConfig: preAiResolvedConfig,
        configuredTaskEnvironment,
        secretKeys: cachedSecretKeys,
        secretManifest,
        runtimeSkillEntries,
        runtimeConfig: cachedRuntimeConfig,
        agentIdentity,
        observabilityCache,
        connectionInstructions,
        connectorSkillInstructions: connectorDelivery.instructions ?? null,
        mcpAppContext: preparedMcpAppContext.status === "fulfilled" ? preparedMcpAppContext.value : null,
        skillSnapshotPatch: pendingSkillSnapshotPatch,
        resolvedSkillVersions,
        shadowedSkills: resolvedShadowedSkills,
        identityRedactorValues: cachedRedactorValues,
        hasAiBinding: Boolean(aiBinding),
        providerCredentialFingerprint,
      }, fp.watermarks, {
        agentKey: agentSnapshotKey ?? undefined,
        agentSnapshotEligible,
        agentScopedIssueConfigRev: fp.issueSnapshotOverrides.agentScopedIssueConfigRev,
        agentOnly: isSyntheticPrewarm,
      });
      nativeRunnerPreparationSpans.push(recordWarmPrepareCacheStoreTelemetry({
        runId: run.id, companyId: agent.companyId, agentId: agent.id, issueId,
        startedAtMs: storeStartedAtMs, endedAtMs: Date.now(),
        stored: true, reason: "stored", observabilityMode,
      }));
    } else {
      const skip = resolveWarmPrepareCacheStoreSkipReason(beforeFp, afterFp);
      nativeRunnerPreparationSpans.push(recordWarmPrepareCacheStoreTelemetry({
        runId: run.id, companyId: agent.companyId, agentId: agent.id, issueId,
        startedAtMs: storeStartedAtMs, endedAtMs: Date.now(),
        stored: false, reason: skip.reason, changedFields, detail: skip.detail, observabilityMode,
      }));
    }
  } else {
    const nowMs = Date.now();
    const skipReason = !warmEligible
      ? `ineligible:${warmIneligibilityReason ?? "unknown"}`
      : hasStoredVersions
        ? "stored_skill_versions"
        : "missing_pre_ai_snapshot";
    nativeRunnerPreparationSpans.push(recordWarmPrepareCacheStoreTelemetry({
      runId: run.id, companyId: agent.companyId, agentId: agent.id, issueId,
      startedAtMs: nowMs, endedAtMs: nowMs,
      stored: false, reason: skipReason, observabilityMode,
    }));
  }
  return {
    prepared: true as const,
    mergedConfig, configSnapshot, runScopedMentionedSkillKeys, githubSelection, useHostGitHub,
    resolvedConfig, configuredTaskEnvironment, secretKeys, secretManifest,
    runtimeSkillEntries, nativeRunnerPreparationSpans, runtimeConfig, agentIdentity, observability,
  };
}
