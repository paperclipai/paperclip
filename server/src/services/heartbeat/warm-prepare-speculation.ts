import type { Db } from "@paperclipai/db";
import type { agents, heartbeatRuns, projects } from "@paperclipai/db";
import {
  agentHarnessType,
  aiRuntimeConnectionBindingSchema,
  isAgentUsingCloudTrialInference,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { deriveCommentId, extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import {
  agentObservabilityService,
  unavailableAgentObservability,
  type ResolvedAgentObservability,
} from "../agent-observability.js";
import { prepareManagedAiRuntime } from "../ai-connection-runtime.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  parseIssueExecutionWorkspaceSettings,
} from "../execution-workspace-policy.js";
import { supportsPaperclipRunnerPreconfiguredHome } from "../native-runtime/provider-profile.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import type { selectHeartbeatEnvironment } from "./environment-selection.js";
import { heartbeatExternalProvider } from "./external-provider.js";
import { createHeartbeatPreparationTiming } from "./preparation-timing.js";
import type { HeartbeatWorkspacePreparationInput } from "./workspace-preparation.js";
import {
  computeWarmTurnPrepareInputDigest,
  computeWarmTurnWorkspacePolicyScope,
  defaultWarmTurnPrepareCache,
  getWarmTurnPrepareCacheIneligibilityReason,
  type WarmTurnAgentSnapshotKey,
  type WarmTurnEarlyFingerprintPrefetch,
  type WarmTurnPrepareCache,
  type WarmTurnPrepareCacheKey,
  type WarmTurnPrepareCacheLookupResult,
} from "./warm-turn-prepare-cache.js";

type ManagedAiRuntime = Awaited<ReturnType<typeof prepareManagedAiRuntime>>;
type EnvironmentSelection = Awaited<ReturnType<typeof selectHeartbeatEnvironment>>;
type WarmPrepareEnvironment = Pick<EnvironmentSelection,
  "selectedEnvironmentId" | "selectedEnvironmentForConfig" | "persistedNativeExecutionInput"
> & Partial<Pick<EnvironmentSelection, "resolvedInstanceSettings">>;

export interface WarmPrepareSpeculation {
  readonly inputDigest: string;
  readonly lookupStartedAtMs: number;
  readonly consume: () => Promise<{
    lookup: WarmTurnPrepareCacheLookupResult;
    lookupStartedAtMs: number;
    lookupEndedAtMs: number;
    aiRuntimePromise: Promise<ManagedAiRuntime> | null;
    observabilityPromise: Promise<ResolvedAgentObservability | null> | null;
  }>;
  readonly transferAiRuntimeOwnership: () => void;
  readonly dispose: () => Promise<void>;
}

export interface EarlyWarmAiAndAccessPrefetch<TAccessProof = unknown> {
  readonly environmentId: string | null;
  readonly consumeEnvironmentAccessIfMatching: (
    actingUserId: string | null,
  ) => Promise<TAccessProof | null> | null;
  readonly adoptAiRuntimeIfMatching: (params: {
    entryVersion: number;
    responsibleUserId: string | null;
    binding: AiConnectionBinding;
    isRemoteTarget: boolean;
    fallback: () => Promise<ManagedAiRuntime>;
  }) => Promise<ManagedAiRuntime> | null;
  readonly dispose: () => Promise<void>;
}

export function startWave1EarlyWarmPrefetches<TAccessProof>(params: {
  db: Db;
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  existingFingerprintPrefetch: WarmTurnEarlyFingerprintPrefetch | null;
  wave1:
    | {
        hintedIssueId: string | null;
        hintedWakeCommentIds: readonly string[];
        issueContext: {
          workMode?: string | null;
          originKind?: string | null;
          conversationAgentId?: string | null;
          conversationUserId?: string | null;
          executionWorkspaceSettings?: unknown;
        } | null;
        candidateEnvironment: EnvironmentSelection["selectedEnvironmentForConfig"];
        localEnvironment: EnvironmentSelection["selectedEnvironmentForConfig"];
      }
    | undefined;
  adoptingLiveRunner: boolean;
  pluginWorkerManager: PluginWorkerManager | undefined;
  resolveResponsibleUserId: (contextSnapshot: Record<string, unknown>) => Promise<string | null>;
  preverifyEnvironmentAccess: (input: {
    environmentId: string;
    actingUserId: string | null;
  }) => Promise<TAccessProof | null>;
  time: <T>(phase: "configuration_ai_runtime", work: () => Promise<T>) => Promise<T>;
}): {
  earlyWarmFingerprintPrefetch: WarmTurnEarlyFingerprintPrefetch | null;
  earlyWarmAiAndAccessPrefetch: EarlyWarmAiAndAccessPrefetch<TAccessProof> | null;
} {
  const { db, run, agent, wave1 } = params;
  let earlyWarmFingerprintPrefetch = params.existingFingerprintPrefetch;
  let earlyWarmAiAndAccessPrefetch: EarlyWarmAiAndAccessPrefetch<TAccessProof> | null = null;
  const wave1RunContext = parseObject(run.contextSnapshot);
  if (
    !earlyWarmFingerprintPrefetch &&
    wave1?.hintedIssueId &&
    wave1.issueContext &&
    wave1.issueContext.workMode !== "skill_test"
  ) {
    const earlyTaskEnvId =
      parseIssueExecutionWorkspaceSettings(wave1.issueContext.executionWorkspaceSettings, {
        includeEnvironmentId: true,
      })?.environmentId ?? null;
    const earlyDerivedCommentId = deriveCommentId(wave1RunContext);
    const earlyWakeCommentIds = [
      ...new Set([
        ...wave1.hintedWakeCommentIds,
        ...extractWakeCommentIds(wave1RunContext),
        ...(earlyDerivedCommentId ? [earlyDerivedCommentId] : []),
      ]),
    ];
    earlyWarmFingerprintPrefetch = defaultWarmTurnPrepareCache.startEarlyFingerprintPrefetch(db, {
      key: { companyId: agent.companyId, agentId: agent.id, issueId: wave1.hintedIssueId },
      selectedEnvironmentId: earlyTaskEnvId ?? agent.defaultEnvironmentId ?? undefined,
      wakeCommentIds: earlyWakeCommentIds,
    });
  }
  if (earlyWarmFingerprintPrefetch && wave1?.issueContext) {
    const earlyTaskEnvId =
      parseIssueExecutionWorkspaceSettings(wave1.issueContext.executionWorkspaceSettings, {
        includeEnvironmentId: true,
      })?.environmentId ?? null;
    const earlySavedProfile = parseObject(run.runnerProfileJson);
    const persistedPoolRaw = earlySavedProfile.aiRouterPoolId;
    earlyWarmAiAndAccessPrefetch = startEarlyWarmAiAndAccessPrefetch(db, {
      run,
      agent,
      issueContext: wave1.issueContext,
      contextSnapshot: wave1RunContext,
      earlyFingerprintPrefetch: earlyWarmFingerprintPrefetch,
      selectedEnvironmentId: earlyTaskEnvId ?? agent.defaultEnvironmentId ?? null,
      candidateEnvironment: wave1.candidateEnvironment,
      localEnvironmentId: wave1.localEnvironment?.id ?? null,
      adoptingLiveRunner: params.adoptingLiveRunner,
      routerHasPersistedInput: Object.keys(parseObject(earlySavedProfile.nativeExecutionInput)).length > 0,
      persistedRouterPoolId:
        typeof persistedPoolRaw === "string" && persistedPoolRaw.trim().length > 0
          ? persistedPoolRaw.trim()
          : null,
      pluginWorkerManager: params.pluginWorkerManager,
      resolveResponsibleUserId: () => params.resolveResponsibleUserId(wave1RunContext),
      preverifyEnvironmentAccess: params.preverifyEnvironmentAccess,
      time: params.time,
    });
  }
  return { earlyWarmFingerprintPrefetch, earlyWarmAiAndAccessPrefetch };
}

export function startEarlyWarmAiAndAccessPrefetch<TAccessProof>(
  db: Db,
  params: {
    run: typeof heartbeatRuns.$inferSelect;
    agent: typeof agents.$inferSelect;
    issueContext: {
      workMode?: string | null;
      originKind?: string | null;
      conversationAgentId?: string | null;
      conversationUserId?: string | null;
    } | null;
    contextSnapshot: Record<string, unknown>;
    earlyFingerprintPrefetch: WarmTurnEarlyFingerprintPrefetch | null;
    selectedEnvironmentId: string | null;
    candidateEnvironment: EnvironmentSelection["selectedEnvironmentForConfig"];
    localEnvironmentId: string | null;
    adoptingLiveRunner: boolean;
    routerHasPersistedInput: boolean;
    persistedRouterPoolId: string | null;
    pluginWorkerManager: PluginWorkerManager | undefined;
    resolveResponsibleUserId: () => Promise<string | null>;
    preverifyEnvironmentAccess?: (input: {
      environmentId: string;
      actingUserId: string | null;
    }) => Promise<TAccessProof | null>;
    time: <T>(phase: "configuration_ai_runtime", work: () => Promise<T>) => Promise<T>;
  },
): EarlyWarmAiAndAccessPrefetch<TAccessProof> | null {
  const { earlyFingerprintPrefetch, issueContext, candidateEnvironment } = params;
  if (
    !earlyFingerprintPrefetch ||
    !issueContext ||
    issueContext.workMode === "skill_test" ||
    issueContext.originKind === "routine_execution" ||
    params.adoptingLiveRunner ||
    params.routerHasPersistedInput ||
    params.persistedRouterPoolId
  ) {
    return null;
  }
  const isConversationIssue = Boolean(
    issueContext.conversationAgentId || issueContext.conversationUserId,
  );
  const isAcceptedPlanWake =
    !isConversationIssue &&
    ((typeof params.contextSnapshot.workspaceRefreshReason === "string" &&
      params.contextSnapshot.workspaceRefreshReason.trim() === "accepted_plan_confirmation") ||
      (issueContext.workMode === "planning" &&
        params.contextSnapshot.interactionKind === "request_confirmation" &&
        params.contextSnapshot.interactionStatus === "accepted"));
  const storedVersions = parseObject(params.contextSnapshot.skillVersions);
  const hasStoredVersions = Object.prototype.hasOwnProperty.call(
    params.contextSnapshot,
    "skillVersions",
  );
  const storedVersionsInvalid =
    hasStoredVersions &&
    (!params.contextSnapshot.skillVersions ||
      typeof params.contextSnapshot.skillVersions !== "object" ||
      Array.isArray(params.contextSnapshot.skillVersions) ||
      Object.values(storedVersions).some(
        (value) =>
          typeof value !== "string" ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value),
      ));
  const warmCacheIneligible =
    !earlyFingerprintPrefetch.peekedResolvedConfig ||
    params.contextSnapshot.workspaceSelectionChanged === true ||
    getWarmTurnPrepareCacheIneligibilityReason({
      issueId: earlyFingerprintPrefetch.key.issueId,
      context: params.contextSnapshot,
      hasStoredSkillVersions: hasStoredVersions,
      storedSkillVersionsInvalid: storedVersionsInvalid,
      agentStatus: params.agent.status,
      pinnedSkillTest: null,
      adoptingLiveRunner: params.adoptingLiveRunner,
      acceptedPlanContinuationWake: isAcceptedPlanWake,
      usesCloudTrialInference: false,
    }) !== null;

  let disposed = false;
  let aiOwnershipAdopted = false;
  const responsibleUserPromise: Promise<{ ok: true; userId: string | null } | { ok: false }> =
    params
      .resolveResponsibleUserId()
      .then((userId) => ({ ok: true as const, userId: userId ?? null }))
      .catch(() => ({ ok: false as const }));

  const canPreverifyEnv = Boolean(
    params.preverifyEnvironmentAccess &&
      candidateEnvironment &&
      candidateEnvironment.id === params.selectedEnvironmentId &&
      candidateEnvironment.status === "active" &&
      candidateEnvironment.driver !== "local" &&
      candidateEnvironment.id !== params.localEnvironmentId,
  );
  const preverifiedEnvId = canPreverifyEnv && candidateEnvironment ? candidateEnvironment.id : null;
  const envAccessSettledPromise =
    canPreverifyEnv && preverifiedEnvId && params.preverifyEnvironmentAccess
      ? responsibleUserPromise.then(async (resolved) => {
          if (!resolved.ok || disposed) return null;
          const proof = await params
            .preverifyEnvironmentAccess!({
              environmentId: preverifiedEnvId,
              actingUserId: resolved.userId,
            })
            .catch(() => null);
          return { actingUserId: resolved.userId, proof };
        })
      : null;

  const adapterCfg = parseObject(params.agent.adapterConfig);
  const rawAiConn = !warmCacheIneligible ? params.agent.runtimeConfig?.aiConnection : undefined;
  const parsedBinding =
    rawAiConn && adapterCfg.homeMode !== "preconfigured" && candidateEnvironment?.driver !== "ssh"
      ? aiRuntimeConnectionBindingSchema.safeParse(rawAiConn)
      : null;
  const earlyBinding: AiConnectionBinding | null =
    parsedBinding?.success && parsedBinding.data.mode !== "router"
      ? parsedBinding.data
      : null;
  if (!envAccessSettledPromise && !earlyBinding) {
    return null;
  }
  const earlyBindingKey = earlyBinding ? JSON.stringify(earlyBinding) : "";
  const earlyIsRemoteTarget = Boolean(
    candidateEnvironment
      ? candidateEnvironment.driver !== "local"
      : params.selectedEnvironmentId &&
          params.localEnvironmentId &&
          params.selectedEnvironmentId !== params.localEnvironmentId,
  );
  const earlyEntryVersion = earlyFingerprintPrefetch.entryVersion;
  const peekedResolvedConfig = earlyFingerprintPrefetch.peekedResolvedConfig ?? {};

  type EarlyAiOutcome =
    | { kind: "skipped" }
    | { kind: "fulfilled"; userId: string | null; value: ManagedAiRuntime }
    | { kind: "rejected"; userId: string | null; reason: unknown };

  const aiOutcomePromise: Promise<EarlyAiOutcome> | null = earlyBinding
    ? responsibleUserPromise.then(async (resolved): Promise<EarlyAiOutcome> => {
        if (!resolved.ok || disposed) return { kind: "skipped" };
        try {
          const value = await params.time("configuration_ai_runtime", () =>
            prepareManagedAiRuntime(db, {
              companyId: params.agent.companyId,
              agentId: params.agent.id,
              responsibleUserId: resolved.userId,
              adapterType: params.agent.adapterType,
              binding: earlyBinding,
              pluginWorkerManager: params.pluginWorkerManager,
              runId: params.run.id,
              isRemoteTarget: earlyIsRemoteTarget,
              config: { ...peekedResolvedConfig },
            }),
          );
          return { kind: "fulfilled", userId: resolved.userId, value };
        } catch (reason) {
          return { kind: "rejected", userId: resolved.userId, reason };
        }
      })
    : null;

  return {
    environmentId: preverifiedEnvId,
    consumeEnvironmentAccessIfMatching: (actingUserId) => {
      if (!envAccessSettledPromise || disposed) return null;
      const normalized = actingUserId ?? null;
      return envAccessSettledPromise.then((res) =>
        res && res.actingUserId === normalized ? res.proof : null,
      );
    },
    adoptAiRuntimeIfMatching: (expected) => {
      if (
        !aiOutcomePromise ||
        aiOwnershipAdopted ||
        disposed ||
        expected.entryVersion !== earlyEntryVersion ||
        expected.isRemoteTarget !== earlyIsRemoteTarget ||
        JSON.stringify(expected.binding) !== earlyBindingKey
      ) {
        return null;
      }
      aiOwnershipAdopted = true;
      const expectedUser = expected.responsibleUserId ?? null;
      return aiOutcomePromise.then(async (outcome) => {
        if (outcome.kind === "fulfilled") {
          if (outcome.userId === expectedUser) return outcome.value;
          await outcome.value.cleanup().catch(() => {});
          return expected.fallback();
        }
        if (outcome.kind === "rejected" && outcome.userId === expectedUser) {
          throw outcome.reason;
        }
        return expected.fallback();
      });
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      if (envAccessSettledPromise) await envAccessSettledPromise.catch(() => {});
      if (aiOutcomePromise && !aiOwnershipAdopted) {
        const outcome = await aiOutcomePromise;
        if (outcome.kind === "fulfilled" && !aiOwnershipAdopted) {
          await outcome.value.cleanup().catch(() => {
            logger.warn({ runId: params.run.id }, "Early warm AI runtime prefetch cleanup failed");
          });
        }
      }
    },
  };
}

export function startWarmPrepareSpeculation(params: {
  db: Db;
  warmCache: WarmTurnPrepareCache;
  key: WarmTurnPrepareCacheKey;
  agentKey?: WarmTurnAgentSnapshotKey;
  inputDigest: string;
  wakeCommentIds: readonly string[];
  selectedEnvironmentId: string | null;
  localEnvironmentId?: string | null;
  selectedEnvironmentForConfig?: { driver?: string | null } | null;
  storedSkillVersions: Record<string, string | null> | null;
  savedShadowedSkills: ReadonlyArray<{ key: string; shadowedBy: string }>;
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  responsibleUserId: string | null;
  adapterType: string;
  aiBinding: AiConnectionBinding | undefined;
  isRemoteTarget?: boolean;
  pluginWorkerManager: PluginWorkerManager | undefined;
  unsupportedObservability: "unsupported_harness" | "unsupported_home_mode" | undefined;
  time: <T>(phase: "configuration_ai_runtime", work: () => Promise<T>) => Promise<T>;
  prepareAiRuntime?: typeof prepareManagedAiRuntime;
  resolveObservability?: () => Promise<ResolvedAgentObservability | null>;
  requirePeekHit?: boolean;
  earlyFingerprintPrefetch?: WarmTurnEarlyFingerprintPrefetch | null;
  earlyAiAndAccessPrefetch?: EarlyWarmAiAndAccessPrefetch<unknown> | null;
}): WarmPrepareSpeculation | null {
  const peeked = params.warmCache.peekCandidate(params.key, params.inputDigest, {
    storedSkillVersions: params.storedSkillVersions,
    savedShadowedSkills: params.savedShadowedSkills,
    agentKey: params.agentKey,
  });
  if (params.requirePeekHit && !peeked) {
    return null;
  }

  const lookupStartedAtMs = Date.now();
  let lookupEndedAtMs = lookupStartedAtMs;
  const lookupPromise = params.warmCache
    .getValidatedDetailed(params.db, params.key, params.inputDigest, {
      wakeCommentIds: params.wakeCommentIds,
      selectedEnvironmentId: params.selectedEnvironmentId,
      storedSkillVersions: params.storedSkillVersions,
      savedShadowedSkills: params.savedShadowedSkills,
      agentKey: params.agentKey,
      earlyFingerprintPrefetch: params.earlyFingerprintPrefetch,
    })
    .finally(() => {
      lookupEndedAtMs = Date.now();
    });

  const prepareAi = params.prepareAiRuntime ?? prepareManagedAiRuntime;
  let aiRuntimeSettledPromise: Promise<PromiseSettledResult<ManagedAiRuntime>> | null = null;
  let aiRuntimePromise: Promise<ManagedAiRuntime> | null = null;
  const effectiveIsRemoteTarget =
    params.isRemoteTarget ??
    Boolean(
      params.selectedEnvironmentForConfig
        ? params.selectedEnvironmentForConfig.driver !== "local"
        : params.selectedEnvironmentId &&
            params.localEnvironmentId &&
            params.selectedEnvironmentId !== params.localEnvironmentId,
    );
  if (peeked && params.aiBinding) {
    const aiBinding = params.aiBinding;
    const runFallbackPrepareAi = () =>
      params.time("configuration_ai_runtime", () =>
        prepareAi(params.db, {
          companyId: params.companyId,
          agentId: params.agentId,
          responsibleUserId: params.responsibleUserId,
          adapterType: params.adapterType,
          binding: aiBinding,
          pluginWorkerManager: params.pluginWorkerManager,
          runId: params.runId,
          isRemoteTarget: effectiveIsRemoteTarget,
          config: { ...peeked.resolvedConfig },
        }),
      );
    const adoptedPromise =
      !params.prepareAiRuntime && params.earlyAiAndAccessPrefetch
        ? params.earlyAiAndAccessPrefetch.adoptAiRuntimeIfMatching({
            entryVersion: peeked.entryVersion,
            responsibleUserId: params.responsibleUserId,
            binding: aiBinding,
            isRemoteTarget: effectiveIsRemoteTarget,
            fallback: runFallbackPrepareAi,
          })
        : null;
    const rawAiPromise = adoptedPromise ?? runFallbackPrepareAi();
    aiRuntimeSettledPromise = rawAiPromise.then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason) => ({ status: "rejected" as const, reason }),
    );
    aiRuntimePromise = aiRuntimeSettledPromise.then((settled) => {
      if (settled.status === "fulfilled") return settled.value;
      throw settled.reason;
    });
    aiRuntimePromise.catch(() => {});
  }

  let observabilityPromise: Promise<ResolvedAgentObservability | null> | null = null;
  if (peeked && peeked.observabilityCache.mode === "enabled") {
    const rawObsPromise = params.resolveObservability
      ? params.resolveObservability()
      : agentObservabilityService(params.db)
          .resolve(params.companyId, {
            runId: params.runId,
            agentId: params.agentId,
            responsibleUserId: params.responsibleUserId,
            issueId: params.issueId,
            unavailableReason: params.unsupportedObservability,
          })
          .catch(() => unavailableAgentObservability(params.companyId, "configuration_invalid"));
    observabilityPromise = rawObsPromise;
    observabilityPromise.catch(() => {});
  }

  let disposed = false;
  let ownershipTransferred = false;
  const transferAiRuntimeOwnership = () => {
    ownershipTransferred = true;
  };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await lookupPromise.catch(() => {});
    if (aiRuntimeSettledPromise && !ownershipTransferred) {
      const settled = await aiRuntimeSettledPromise;
      if (settled.status === "fulfilled" && !ownershipTransferred) {
        await settled.value.cleanup().catch(() => {
          logger.warn({ runId: params.runId }, "Speculative warm AI runtime cleanup failed");
        });
      }
    }
    if (observabilityPromise) {
      await observabilityPromise.catch(() => {});
    }
  };

  return {
    inputDigest: params.inputDigest,
    lookupStartedAtMs,
    transferAiRuntimeOwnership,
    dispose,
    consume: async () => {
      let lookup: WarmTurnPrepareCacheLookupResult;
      try {
        lookup = await lookupPromise;
      } catch (error) {
        await dispose();
        throw error;
      }
      if (lookup.hit) {
        if (peeked && lookup.entryVersion !== peeked.entryVersion) {
          await dispose();
          return {
            lookup,
            lookupStartedAtMs,
            lookupEndedAtMs,
            aiRuntimePromise: null,
            observabilityPromise: null,
          };
        }
        return {
          lookup,
          lookupStartedAtMs,
          lookupEndedAtMs,
          aiRuntimePromise,
          observabilityPromise,
        };
      }
      await dispose();
      return {
        lookup,
        lookupStartedAtMs,
        lookupEndedAtMs,
        aiRuntimePromise: null,
        observabilityPromise: null,
      };
    },
  };
}

export function resolveWarmPrepareInputState(input: {
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  issueId: string | null;
  context: Record<string, unknown>;
  responsibleUserId: string | null;
  acceptedPlanContinuationWake: boolean;
  taskProjectContext: Pick<typeof projects.$inferSelect, "id" | "env"> | null;
  routineEnvContext: { routineId: string | null; env: unknown };
  pinnedSkillTest?: { key: string; versionId: string } | null;
  adoptingLiveRunner?: boolean;
  sourceWorkspaceConfig: Record<string, unknown>;
  aiBinding: AiConnectionBinding | undefined;
  isCloudTrial: boolean;
  policy: Pick<
    HeartbeatWorkspacePreparationInput["policy"],
    "trustPreset" | "useIsolatedTaskDirectory" | "requestedExecutionWorkspaceMode"
  > & { explicitTaskDirectory: boolean };
  environment: WarmPrepareEnvironment;
}) {
  const { run, agent, issueId, context, responsibleUserId } = input;
  const { selectedEnvironmentId, selectedEnvironmentForConfig, persistedNativeExecutionInput, resolvedInstanceSettings } = input.environment;
  const omitStandingConnectionInstructions = Boolean(issueId)
    && input.sourceWorkspaceConfig.provider === "muse"
    && agent.adapterType === "paperclip_runner"
    && resolvedInstanceSettings?.experimental.enableMuse === true
    && !persistedNativeExecutionInput && !run.runtimeModeResolvedAt && !input.adoptingLiveRunner
    && heartbeatExternalProvider({ run, agent }) === "muse";
  const storedVersions = parseObject(run.contextSnapshot?.skillVersions);
  const hasStoredVersions = Object.prototype.hasOwnProperty.call(run.contextSnapshot ?? {}, "skillVersions");
  const storedVersionsInvalid =
    hasStoredVersions &&
    (!run.contextSnapshot?.skillVersions ||
      typeof run.contextSnapshot.skillVersions !== "object" ||
      Array.isArray(run.contextSnapshot.skillVersions) ||
      Object.values(storedVersions).some(
        (value) => typeof value !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value),
      ));
  const normalizedStoredSkillVersions: Record<string, string | null> | null =
    hasStoredVersions && !storedVersionsInvalid
      ? Object.fromEntries(
          Object.entries(storedVersions).filter((entry): entry is [string, string | null] => entry[1] === null || typeof entry[1] === "string"),
        )
      : null;
  const savedShadowedSkills = Array.isArray(run.contextSnapshot?.shadowedSkills)
    ? run.contextSnapshot.shadowedSkills.flatMap((value) => {
        const saved = parseObject(value);
        return typeof saved.key === "string" && typeof saved.shadowedBy === "string" && Object.hasOwn(storedVersions, saved.shadowedBy)
          ? [{ key: saved.key, shadowedBy: saved.shadowedBy }]
          : [];
      })
    : [];
  const warmIneligibilityReason = getWarmTurnPrepareCacheIneligibilityReason({
    issueId,
    context,
    hasStoredSkillVersions: hasStoredVersions,
    storedSkillVersionsInvalid: storedVersionsInvalid,
    agentStatus: agent.status,
    trustPresetKind: input.policy.trustPreset.kind,
    pinnedSkillTest: input.pinnedSkillTest ?? null,
    persistedNativeExecutionInput,
    adoptingLiveRunner: input.adoptingLiveRunner,
    acceptedPlanContinuationWake: input.acceptedPlanContinuationWake,
    routineId: input.routineEnvContext.routineId,
    usesCloudTrialInference: input.isCloudTrial,
  });
  const warmEligible = warmIneligibilityReason === null;
  const derivedWakeCommentId = deriveCommentId(context);
  const wakeCommentIds = [
    ...new Set([...extractWakeCommentIds(context), ...(derivedWakeCommentId ? [derivedWakeCommentId] : [])]),
  ];
  const warmInputDigest = warmEligible
    ? computeWarmTurnPrepareInputDigest({
        responsibleUserId,
        selectedEnvironmentId,
        selectedEnvironmentForConfig,
        aiBinding: input.aiBinding,
        sourceWorkspaceConfig: input.sourceWorkspaceConfig,
        trustPreset: input.policy.trustPreset,
        useIsolatedTaskDirectory: input.policy.useIsolatedTaskDirectory,
        explicitTaskDirectory: input.policy.explicitTaskDirectory,
        requestedExecutionWorkspaceMode: input.policy.requestedExecutionWorkspaceMode,
        projectEnv: input.taskProjectContext?.env ?? null,
        routineId: input.routineEnvContext.routineId,
        routineEnv: input.routineEnvContext.env,
      })
    : "";
  const agentSnapshotKey: WarmTurnAgentSnapshotKey | null = warmEligible
    ? {
        companyId: agent.companyId,
        agentId: agent.id,
        actingUserId: responsibleUserId,
        adapterType: agent.adapterType,
        workspacePolicyScope: computeWarmTurnWorkspacePolicyScope({
          projectId: input.taskProjectContext?.id ?? null,
          selectedEnvironmentId,
          trustPreset: input.policy.trustPreset,
          requestedExecutionWorkspaceMode: input.policy.requestedExecutionWorkspaceMode,
          useIsolatedTaskDirectory: input.policy.useIsolatedTaskDirectory,
          explicitTaskDirectory: input.policy.explicitTaskDirectory,
          routineId: input.routineEnvContext.routineId,
        }),
      }
    : null;
  return {
    storedVersions,
    hasStoredVersions,
    storedVersionsInvalid,
    normalizedStoredSkillVersions,
    savedShadowedSkills,
    warmIneligibilityReason,
    warmEligible,
    wakeCommentIds,
    warmInputDigest: omitStandingConnectionInstructions && warmEligible
      ? `${warmInputDigest}:without-standing-connection-instructions`
      : warmInputDigest,
    omitStandingConnectionInstructions,
    agentSnapshotKey,
  };
}

export function prefetchHeartbeatWarmExecutionConfiguration(
  db: Db,
  input: {
    run: typeof heartbeatRuns.$inferSelect;
    agent: typeof agents.$inferSelect;
    issueId: string | null;
    context: Record<string, unknown>;
    responsibleUserId: string | null;
    acceptedPlanContinuationWake: boolean;
    taskProjectContext: Pick<typeof projects.$inferSelect, "id" | "env"> | null;
    routineEnvContext: { routineId: string | null; env: unknown };
    adoptingLiveRunner?: boolean;
    sourceWorkspaceConfig: Record<string, unknown>;
    aiBinding: AiConnectionBinding | undefined;
    policy: Pick<
      HeartbeatWorkspacePreparationInput["policy"],
      "trustPreset" | "useIsolatedTaskDirectory" | "requestedExecutionWorkspaceMode"
    > & { explicitTaskDirectory: boolean };
    environment: WarmPrepareEnvironment;
    pluginWorkerManager?: PluginWorkerManager;
    warmPrepareCache?: WarmTurnPrepareCache;
    earlyFingerprintPrefetch?: WarmTurnEarlyFingerprintPrefetch | null;
    earlyAiAndAccessPrefetch?: EarlyWarmAiAndAccessPrefetch<unknown> | null;
    bindHomeMode: (config: Record<string, unknown>, persistedExecution: unknown) => Record<string, unknown>;
  },
): WarmPrepareSpeculation | null {
  const { run, agent, issueId, context, responsibleUserId } = input;
  if (!issueId) return null;
  const warmCache = input.warmPrepareCache ?? defaultWarmTurnPrepareCache;
  const warmCacheKey: WarmTurnPrepareCacheKey = { companyId: agent.companyId, agentId: agent.id, issueId };
  if (!warmCache.has(warmCacheKey) && !warmCache.hasAgent(agent.companyId, agent.id)) return null;

  const { selectedEnvironmentId, selectedEnvironmentForConfig, persistedNativeExecutionInput } = input.environment;
  const useSshHostAuth =
    selectedEnvironmentForConfig?.driver === "ssh" &&
    selectedEnvironmentForConfig.config.useHostAuth !== false &&
    !persistedNativeExecutionInput;
  let sshRunnerHomeMode: "isolated" | "preconfigured" | undefined;
  if (agent.adapterType === "paperclip_runner" && selectedEnvironmentForConfig?.driver === "ssh" && !persistedNativeExecutionInput) {
    sshRunnerHomeMode =
      useSshHostAuth && supportsPaperclipRunnerPreconfiguredHome(agent.adapterConfig, { companyId: agent.companyId })
        ? "preconfigured"
        : "isolated";
  }
  const permittedConfig =
    agent.adapterType === "paperclip_runner" &&
    input.sourceWorkspaceConfig.homeMode === "preconfigured" &&
    !persistedNativeExecutionInput &&
    !supportsPaperclipRunnerPreconfiguredHome(agent.adapterConfig, { companyId: agent.companyId })
      ? { ...input.sourceWorkspaceConfig, homeMode: "isolated" }
      : input.sourceWorkspaceConfig;
  const sourceWorkspaceConfig =
    agent.adapterType === "paperclip_runner"
      ? {
          ...permittedConfig,
          homeMode: input.bindHomeMode(
            { ...parseObject(agent.adapterConfig), ...(sshRunnerHomeMode ? { homeMode: sshRunnerHomeMode } : {}) },
            persistedNativeExecutionInput,
          ).homeMode,
        }
      : permittedConfig;
  const preconfiguredHome = agent.adapterType === "paperclip_runner" && sourceWorkspaceConfig.homeMode === "preconfigured";
  const aiBinding = preconfiguredHome || useSshHostAuth ? undefined : input.aiBinding;
  const isCloudTrial = !aiBinding && isAgentUsingCloudTrialInference(agent.runtimeConfig);

  const warmState = resolveWarmPrepareInputState({
    run,
    agent,
    issueId,
    context,
    responsibleUserId,
    acceptedPlanContinuationWake: input.acceptedPlanContinuationWake,
    taskProjectContext: input.taskProjectContext,
    routineEnvContext: input.routineEnvContext,
    adoptingLiveRunner: input.adoptingLiveRunner,
    sourceWorkspaceConfig,
    aiBinding,
    isCloudTrial,
    policy: input.policy,
    environment: input.environment,
  });
  if (!warmState.warmEligible) return null;

  const initialHarness = agentHarnessType(agent.adapterType, sourceWorkspaceConfig);
  const observabilityKind =
    initialHarness === "codex_local"
      ? ("codex" as const)
      : initialHarness === "claude_local"
        ? ("claude" as const)
        : initialHarness === "opencode_local" && agent.adapterType === "paperclip_runner"
          ? ("opencode" as const)
          : undefined;
  const unsupportedObservability = !observabilityKind
    ? ("unsupported_harness" as const)
    : preconfiguredHome && initialHarness === "codex_local"
      ? ("unsupported_home_mode" as const)
      : undefined;

  return startWarmPrepareSpeculation({
    db,
    warmCache,
    key: warmCacheKey,
    agentKey: warmState.agentSnapshotKey ?? undefined,
    inputDigest: warmState.warmInputDigest,
    wakeCommentIds: warmState.wakeCommentIds,
    selectedEnvironmentId,
    selectedEnvironmentForConfig,
    storedSkillVersions: warmState.normalizedStoredSkillVersions,
    savedShadowedSkills: warmState.savedShadowedSkills,
    runId: run.id,
    companyId: agent.companyId,
    agentId: agent.id,
    issueId,
    responsibleUserId,
    adapterType: agent.adapterType,
    aiBinding,
    isRemoteTarget: Boolean(selectedEnvironmentForConfig && selectedEnvironmentForConfig.driver !== "local"),
    pluginWorkerManager: input.pluginWorkerManager,
    unsupportedObservability,
    time: createHeartbeatPreparationTiming(run.id),
    requirePeekHit: true,
    earlyFingerprintPrefetch: input.earlyFingerprintPrefetch,
    earlyAiAndAccessPrefetch: input.earlyAiAndAccessPrefetch,
  });
}

const ROUTER_OVERRIDDEN_ADAPTER_KEYS = new Set([
  "provider",
  "acpxAgent",
  "model",
  "modelReasoningEffort",
  "reasoningEffort",
  "effort",
  "variant",
]);

export interface HeartbeatWarmSpeculationCoordinator<TSelection extends WarmPrepareEnvironment & {
  sourceWorkspaceConfig: Record<string, unknown>;
  detachedCrossStorageReview?: boolean;
  useIsolatedTaskDirectory: boolean;
  explicitTaskDirectory: boolean;
}> {
  readonly readCurrent: () => WarmPrepareSpeculation | null;
  readonly selectWorkspaceWithWarmPrefetch: (
    selectWorkspace: () => Promise<TSelection>,
  ) => Promise<TSelection>;
}

export function createHeartbeatWarmSpeculationCoordinator<
  TSelection extends WarmPrepareEnvironment & {
    sourceWorkspaceConfig: Record<string, unknown>;
    detachedCrossStorageReview?: boolean;
    useIsolatedTaskDirectory: boolean;
    explicitTaskDirectory: boolean;
  },
>(
  db: Db,
  input: {
    run: typeof heartbeatRuns.$inferSelect;
    agent: typeof agents.$inferSelect;
    issueId: string | null;
    workMode: string | null | undefined;
    context: Record<string, unknown>;
    responsibleUserId: string | null;
    acceptedPlanContinuationWake: boolean;
    taskProjectContext: Pick<typeof projects.$inferSelect, "id" | "env"> | null;
    routineEnvContext: { routineId: string | null; env: unknown };
    adoptingLiveRunner: boolean;
    routerHasPersistedInput: boolean;
    requestedAiBinding: { mode?: string } | null | undefined;
    aiBinding: AiConnectionBinding | undefined;
    agentConfig: Record<string, unknown>;
    projectExecutionWorkspacePolicy: Parameters<typeof buildExecutionWorkspaceAdapterConfig>[0]["projectPolicy"];
    issueExecutionWorkspaceSettings: Parameters<typeof buildExecutionWorkspaceAdapterConfig>[0]["issueSettings"];
    issueAssigneeOverrides: {
      useProjectWorkspace?: boolean | null;
      adapterConfig?: Record<string, unknown> | null;
    } | null;
    requestedExecutionWorkspaceMode: HeartbeatWorkspacePreparationInput["policy"]["requestedExecutionWorkspaceMode"];
    trustPreset: HeartbeatWorkspacePreparationInput["policy"]["trustPreset"];
    taskEnvironmentId: string | null;
    candidateEnvironment: EnvironmentSelection["selectedEnvironmentForConfig"];
    pluginWorkerManager?: PluginWorkerManager;
    earlyFingerprintPrefetch?: WarmTurnEarlyFingerprintPrefetch | null;
    earlyAiAndAccessPrefetch?: EarlyWarmAiAndAccessPrefetch<unknown> | null;
    bindHomeMode: (config: Record<string, unknown>, persistedExecution: unknown) => Record<string, unknown>;
  },
): HeartbeatWarmSpeculationCoordinator<TSelection> {
  let prefetchedWarm: WarmPrepareSpeculation | null = null;
  let speculatedEnvironmentId: string | null | undefined;

  if (
    input.issueId &&
    input.workMode !== "skill_test" &&
    !input.adoptingLiveRunner &&
    !input.routerHasPersistedInput &&
    input.earlyFingerprintPrefetch
  ) {
    const earlySelectedEnvId = input.taskEnvironmentId ?? input.agent.defaultEnvironmentId ?? null;
    const earlyCandidateEnv =
      input.candidateEnvironment && input.candidateEnvironment.id === earlySelectedEnvId
        ? input.candidateEnvironment
        : null;
    const earlySourceWorkspaceConfig = buildExecutionWorkspaceAdapterConfig({
      agentConfig: input.agentConfig,
      projectPolicy: input.projectExecutionWorkspacePolicy,
      issueSettings: input.issueExecutionWorkspaceSettings,
      mode: input.requestedExecutionWorkspaceMode,
      legacyUseProjectWorkspace: input.issueAssigneeOverrides?.useProjectWorkspace ?? null,
      adapterConfigOverrides: {
        ...Object.fromEntries(
          Object.entries(input.issueAssigneeOverrides?.adapterConfig ?? {}).filter(
            ([key]) =>
              input.requestedAiBinding?.mode !== "router" ||
              !ROUTER_OVERRIDDEN_ADAPTER_KEYS.has(key),
          ),
        ),
        ...(input.requestedAiBinding?.mode === "router"
          ? parseObject(parseObject(input.context.aiRouterSelection).runtimeConfig)
          : {}),
      },
    });
    speculatedEnvironmentId = earlySelectedEnvId;
    prefetchedWarm = prefetchHeartbeatWarmExecutionConfiguration(db, {
      run: input.run,
      agent: input.agent,
      issueId: input.issueId,
      context: input.context,
      responsibleUserId: input.responsibleUserId,
      acceptedPlanContinuationWake: input.acceptedPlanContinuationWake,
      taskProjectContext: input.taskProjectContext,
      routineEnvContext: input.routineEnvContext,
      adoptingLiveRunner: input.adoptingLiveRunner,
      sourceWorkspaceConfig: earlySourceWorkspaceConfig,
      aiBinding: input.aiBinding,
      policy: {
        trustPreset: input.trustPreset,
        useIsolatedTaskDirectory: false,
        explicitTaskDirectory: false,
        requestedExecutionWorkspaceMode: input.requestedExecutionWorkspaceMode,
      },
      environment: {
        persistedNativeExecutionInput: null,
        selectedEnvironmentId: earlySelectedEnvId,
        selectedEnvironmentForConfig: earlyCandidateEnv,
      },
      pluginWorkerManager: input.pluginWorkerManager,
      earlyFingerprintPrefetch: input.earlyFingerprintPrefetch,
      earlyAiAndAccessPrefetch: input.earlyAiAndAccessPrefetch,
      bindHomeMode: input.bindHomeMode,
    });
  }

  return {
    readCurrent: () => prefetchedWarm,
    selectWorkspaceWithWarmPrefetch: async (selectWorkspace) => {
      const selection = await selectWorkspace();
      if (
        prefetchedWarm &&
        (selection.selectedEnvironmentId !== speculatedEnvironmentId ||
          selection.detachedCrossStorageReview ||
          selection.useIsolatedTaskDirectory ||
          selection.explicitTaskDirectory)
      ) {
        await prefetchedWarm.dispose().catch(() => {});
        prefetchedWarm = null;
      }
      if (!prefetchedWarm && input.workMode !== "skill_test") {
        const effectiveRequestedMode = selection.detachedCrossStorageReview
          ? "isolated_workspace"
          : input.requestedExecutionWorkspaceMode;
        prefetchedWarm = prefetchHeartbeatWarmExecutionConfiguration(db, {
          run: input.run,
          agent: input.agent,
          issueId: input.issueId,
          context: input.context,
          responsibleUserId: input.responsibleUserId,
          acceptedPlanContinuationWake: input.acceptedPlanContinuationWake,
          taskProjectContext: input.taskProjectContext,
          routineEnvContext: input.routineEnvContext,
          adoptingLiveRunner: input.adoptingLiveRunner,
          sourceWorkspaceConfig: selection.sourceWorkspaceConfig,
          aiBinding: input.aiBinding,
          policy: {
            trustPreset: input.trustPreset,
            useIsolatedTaskDirectory: selection.useIsolatedTaskDirectory,
            explicitTaskDirectory: selection.explicitTaskDirectory,
            requestedExecutionWorkspaceMode: effectiveRequestedMode,
          },
          environment: selection,
          pluginWorkerManager: input.pluginWorkerManager,
          earlyFingerprintPrefetch: input.earlyFingerprintPrefetch,
          earlyAiAndAccessPrefetch: input.earlyAiAndAccessPrefetch,
          bindHomeMode: input.bindHomeMode,
        });
      }
      return selection;
    },
  };
}
