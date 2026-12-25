import { and, eq, ne } from "drizzle-orm";
import { agents, toolConnections, type Db } from "@paperclipai/db";
import {
  DEFAULT_ONBOARDING_VARIANT,
  FREE_INFERENCE_ONBOARDING_VARIANT,
  isAgentUsingCloudTrialInference,
  resolveCloudTrialModel,
  type CloudTrialGateReason,
  type CloudTrialHeldIssueSummary,
  type CloudTrialInferenceState,
  type CloudTrialInferenceStatus,
  type MigrateCloudTrialAgentsInput,
} from "@paperclipai/shared";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { accessService } from "./access.js";
import type { AuthorizationActor } from "./authorization.js";
import type { CloudInstanceEnv } from "./cloud-instance.js";
import {
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "./cloud-onboarding-state.js";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  createCloudTrialState,
  isCloudTrialExhaustedError,
  isCloudTrialGateError,
  isCloudTrialWorkRequiresModelError,
} from "./cloud-trial-types.js";
import {
  migrateCloudTrialAgents,
  type CloudTrialMigrationActor,
} from "./cloud-trial-migration.js";
import {
  createCloudTrialProxy,
  type CloudTrialProxyPluginHooks,
  type PreparedCloudTrialFastResponse,
  type PreparedCloudTrialRuntime,
} from "./cloud-trial-proxy.js";
import {
  assertCompanyTrialLlmNotBlocked,
  canActorConfigureTrialAgent,
  filterReadableHeldIssues,
  findLatestExhaustedTrialRun,
  holdIssueForCloudTrialWorkGate,
  isCloudTrialWorkGateExecutableStatus,
  isCloudTrialWorkGateExemptOriginKind,
  isCompanyOnTrialOnlyInference,
  resolveHeldTrialIssues,
} from "./cloud-trial-status.js";
import { publishLiveEvent } from "./live-events.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { RemoteHttpEndpointLookup } from "./remote-http-endpoint-guard.js";
import {
  resolveAuthorizedTrialInferencePlugin,
  resolveTrialInferencePluginClient,
  TRIAL_INFERENCE_DEFAULT_TIMEOUT_MS,
} from "./trial-inference-plugin.js";

export {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  isCloudTrialExhaustedError,
  isCloudTrialWorkRequiresModelError,
  isCloudTrialGateError,
  isCloudTrialWorkGateExecutableStatus,
  isCloudTrialWorkGateExemptOriginKind,
  type PreparedCloudTrialFastResponse,
  type PreparedCloudTrialRuntime,
};

export function assertCloudTrialInferenceEligible(db: Db, companyId: string): Promise<void> {
  return getDefaultCloudTrialInferenceController().assertEligible(db, companyId);
}

export interface CloudTrialInferenceOptions {
  env?: CloudInstanceEnv;
  fetchImpl?: typeof fetch;
  lookup?: RemoteHttpEndpointLookup;
  allowLoopback?: boolean;
  now?: () => number;
  workerManager?: PluginWorkerManager | null;
  pluginTimeoutMs?: number;
}

export function createCloudTrialInferenceController(opts: CloudTrialInferenceOptions = {}) {
  const state = createCloudTrialState(opts);
  const pluginEnv = (opts.env ?? process.env) as NodeJS.ProcessEnv;
  const pluginTimeoutMs = opts.pluginTimeoutMs ?? TRIAL_INFERENCE_DEFAULT_TIMEOUT_MS;
  const now = opts.now ?? Date.now;

  const pluginHooks: CloudTrialProxyPluginHooks = {
    async hasActivePlugin(db, companyId, method) {
      const plugin = await resolveAuthorizedTrialInferencePlugin(db, {
        companyId,
        method,
        workerManager: opts.workerManager,
        env: pluginEnv,
      });
      return plugin !== null;
    },
    async isIssuingPluginAuthorized(db, companyId, pluginKey, method) {
      const plugin = await resolveAuthorizedTrialInferencePlugin(db, {
        companyId,
        pluginKey,
        method,
        workerManager: opts.workerManager,
        env: pluginEnv,
      });
      return plugin !== null;
    },
    async getPluginStatus(db, companyId, refreshUsage = false, callOptions) {
      const client = await resolveTrialInferencePluginClient(db, {
        companyId,
        method: "getTrialInferenceStatus",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (!client) return null;
      try {
        return await client.getStatus({ companyId, refreshUsage }, callOptions);
      } catch (err) {
        logger.warn(
          { companyId, pluginKey: client.pluginKey, err: err instanceof Error ? err.message : String(err) },
          "Trial inference plugin getStatus failed",
        );
        return null;
      }
    },
    async resolvePluginCredentials(db, params, callOptions) {
      const client = await resolveTrialInferencePluginClient(db, {
        companyId: params.companyId,
        method: "resolveTrialInferenceCredentials",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (!client) return null;
      const creds = await client.resolveCredentials(params, callOptions);
      if (!creds) return null;
      return {
        ...creds,
        pluginId: client.pluginId,
        pluginKey: client.pluginKey,
      };
    },
    async markPluginExhausted(db, params) {
      if (!db) return false;
      const client = await resolveTrialInferencePluginClient(db, {
        companyId: params.companyId,
        pluginKey: params.pluginKey,
        method: "markTrialInferenceExhausted",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (!client) return false;
      try {
        const res = await client.markExhausted({
          companyId: params.companyId,
          reason: params.reason,
          ...(params.statusCode !== undefined ? { statusCode: params.statusCode } : {}),
        });
        return res.acknowledged;
      } catch (err) {
        logger.warn(
          {
            companyId: params.companyId,
            pluginKey: client.pluginKey,
            err: err instanceof Error ? err.message : String(err),
          },
          "Trial inference plugin markExhausted failed",
        );
        return false;
      }
    },
  };

  const proxy = createCloudTrialProxy(state, pluginHooks);

  async function loadCompanyAgents(db: Db, companyId: string) {
    // Read-only, so a replay after a transient connection failure is safe.
    return retryIdempotentDatabaseOperation(() =>
      db
        .select({
          id: agents.id,
          companyId: agents.companyId,
          name: agents.name,
          role: agents.role,
          title: agents.title,
          runtimeConfig: agents.runtimeConfig,
          createdByUserId: agents.createdByUserId,
          lifecycleState: agents.lifecycleState,
          pauseReason: agents.pauseReason,
        })
        .from(agents)
        .where(
          and(
            eq(agents.companyId, companyId),
            ne(agents.status, "terminated"),
            ne(agents.status, "pending_approval"),
          ),
        ),
    );
  }

  async function resolveCanMigrate(
    db: Db,
    companyId: string,
    trialAgentRows: Awaited<ReturnType<typeof loadCompanyAgents>>,
    actor?: AuthorizationActor,
  ): Promise<boolean> {
    if (!actor) return true;
    if (actor.type !== "board" || !actor.userId) return false;
    if (actor.isInstanceAdmin) return true;
    const membership = actor.memberships?.find(
      (m) => m.companyId === companyId && m.status === "active",
    );
    if (membership?.membershipRole === "viewer") return false;
    if (trialAgentRows.length > 0) {
      const checks = await Promise.all(
        trialAgentRows.map((agent) => canActorConfigureTrialAgent(db, actor, agent)),
      );
      return checks.every(Boolean);
    }
    const decision = await accessService(db).decide({
      actor,
      action: "agent_config:update",
      resource: { type: "company", companyId },
    });
    return decision.allowed;
  }

  async function getCompanyStatusFromPlugin(
    db: Db,
    companyId: string,
    client: NonNullable<Awaited<ReturnType<typeof resolveTrialInferencePluginClient>>>,
    options: { refreshUsage?: boolean; actor?: AuthorizationActor },
  ): Promise<CloudTrialInferenceStatus> {
    const observedEpoch = proxy.getPluginExhaustionEpoch(companyId);
    const [pluginStatusResult, companyAgents] = await Promise.all([
      client
        .getStatus({ companyId, refreshUsage: Boolean(options.refreshUsage) })
        .then((status) => ({ status, failed: false }))
        .catch((err) => {
          logger.warn(
            { companyId, pluginKey: client.pluginKey, err: err instanceof Error ? err.message : String(err) },
            "Failed to read trial inference status from plugin",
          );
          return { status: null, failed: true };
        }),
      loadCompanyAgents(db, companyId),
    ]);

    const pluginStatus = pluginStatusResult.status;
    const enabled = Boolean(pluginStatus?.enabled);
    const onboardingVariant = enabled
      ? FREE_INFERENCE_ONBOARDING_VARIANT
      : DEFAULT_ONBOARDING_VARIANT;

    if (pluginStatus) {
      proxy.syncPluginStatusState(companyId, pluginStatus, observedEpoch);
    }

    const trialAgentRows = companyAgents.filter((a) => isAgentUsingCloudTrialInference(a.runtimeConfig));
    const trialAgents = trialAgentRows.map((a) => ({
      id: a.id,
      name: a.name,
      role: a.role,
      title: a.title,
    }));
    const trialAgentIds = trialAgents.map((a) => a.id);

    const heldIssuesPromise =
      trialAgentIds.length > 0
        ? (async () => {
            const allHeldIssues = await resolveHeldTrialIssues(db, companyId, state, true);
            if (!enabled) {
              return { allHeldIssues, heldIssues: [] as CloudTrialHeldIssueSummary[] };
            }
            const heldIssues = await filterReadableHeldIssues(db, companyId, allHeldIssues, options.actor);
            return { allHeldIssues, heldIssues };
          })()
        : Promise.resolve({
            allHeldIssues: [] as CloudTrialHeldIssueSummary[],
            heldIssues: [] as CloudTrialHeldIssueSummary[],
          });

    const [canMigrate, blockedRun, { allHeldIssues, heldIssues }] = await Promise.all([
      resolveCanMigrate(db, companyId, trialAgentRows, options.actor),
      findLatestExhaustedTrialRun(db, companyId, trialAgentIds),
      heldIssuesPromise,
    ]);
    const heldIssueIds = heldIssues.map((h) => h.id);

    const defaultModel = resolveCloudTrialModel(
      pluginStatus?.defaultModel ?? pluginStatus?.model ?? undefined,
    );
    const migrationTargetModels =
      pluginStatus?.migrationTargetModels && pluginStatus.migrationTargetModels.length > 0
        ? [...pluginStatus.migrationTargetModels]
        : undefined;

    if (!pluginStatus || !enabled) {
      return {
        enabled: false,
        onboardingVariant,
        provider: "openrouter",
        status: pluginStatusResult.failed ? "unavailable" : pluginStatus ? "disabled" : "unavailable",
        reason: pluginStatusResult.failed
          ? "plugin_unavailable"
          : pluginStatus?.exhaustReason ?? "feature_disabled",
        gateReason: null,
        llmBlocked: false,
        heldIssueIds: [],
        heldIssues: [],
        limitUsdCents: 0,
        spentUsdCents: 0,
        remainingUsdCents: 0,
        defaultModel,
        ...(migrationTargetModels ? { migrationTargetModels } : {}),
        canMigrate,
        trialAgentIds,
        trialAgents,
        blockedRun,
      };
    }

    const limitUsdCents =
      typeof pluginStatus.limitUsd === "number" && Number.isFinite(pluginStatus.limitUsd)
        ? Math.max(0, Math.round(pluginStatus.limitUsd * 100))
        : 0;
    const spentUsdCents =
      typeof pluginStatus.usageUsd === "number" && Number.isFinite(pluginStatus.usageUsd)
        ? Math.max(0, Math.round(pluginStatus.usageUsd * 100))
        : 0;
    const rawRemainingCents =
      typeof pluginStatus.remainingBudgetUsd === "number" && Number.isFinite(pluginStatus.remainingBudgetUsd)
        ? Math.max(0, Math.round(pluginStatus.remainingBudgetUsd * 100))
        : Math.max(0, limitUsdCents - spentUsdCents);

    const baseStatus: CloudTrialInferenceState = pluginStatus.exhausted ? "exhausted" : "active";
    const effectiveStatus: CloudTrialInferenceState =
      baseStatus === "exhausted" && trialAgentIds.length === 0 && companyAgents.length > 0
        ? "migrated"
        : blockedRun && baseStatus === "active"
          ? "exhausted"
          : baseStatus;

    const gateReason: CloudTrialGateReason | null =
      trialAgentIds.length === 0
        ? null
        : effectiveStatus === "exhausted"
          ? "exhausted"
          : allHeldIssues.length > 0 || pluginStatus.requiresModelForWork === true
            ? "work_requires_model"
            : null;

    return {
      enabled: true,
      onboardingVariant,
      provider: "openrouter",
      status: effectiveStatus,
      ...(pluginStatus.exhaustReason ? { reason: pluginStatus.exhaustReason } : {}),
      gateReason,
      llmBlocked: gateReason !== null,
      heldIssueIds,
      heldIssues,
      limitUsdCents,
      spentUsdCents,
      remainingUsdCents: effectiveStatus === "exhausted" ? 0 : rawRemainingCents,
      defaultModel,
      ...(migrationTargetModels ? { migrationTargetModels } : {}),
      canMigrate,
      trialAgentIds,
      trialAgents,
      blockedRun,
    };
  }

  async function getDisabledCompanyStatus(
    db: Db,
    companyId: string,
    options: { actor?: AuthorizationActor },
  ): Promise<CloudTrialInferenceStatus> {
    const companyAgents = await loadCompanyAgents(db, companyId);
    const trialAgentRows = companyAgents.filter((a) => isAgentUsingCloudTrialInference(a.runtimeConfig));
    const trialAgents = trialAgentRows.map((a) => ({
      id: a.id,
      name: a.name,
      role: a.role,
      title: a.title,
    }));
    const trialAgentIds = trialAgents.map((a) => a.id);

    const [canMigrate, blockedRun] = await Promise.all([
      resolveCanMigrate(db, companyId, trialAgentRows, options.actor),
      findLatestExhaustedTrialRun(db, companyId, trialAgentIds),
      trialAgentIds.length > 0
        ? resolveHeldTrialIssues(db, companyId, state, true)
        : Promise.resolve([]),
    ]);

    return {
      enabled: false,
      onboardingVariant: DEFAULT_ONBOARDING_VARIANT,
      provider: "openrouter",
      status: "disabled",
      reason: "feature_disabled",
      gateReason: null,
      llmBlocked: false,
      heldIssueIds: [],
      heldIssues: [],
      limitUsdCents: 0,
      spentUsdCents: 0,
      remainingUsdCents: 0,
      defaultModel: state.configuredDefaultModel(),
      canMigrate,
      trialAgentIds,
      trialAgents,
      blockedRun,
    };
  }

  return {
    prepareCloudTrialRuntime: proxy.prepareCloudTrialRuntime,
    isCloudTrialFastResponseEligible: proxy.isCloudTrialFastResponseEligible,
    prepareCloudTrialFastResponse: proxy.prepareCloudTrialFastResponse,
    resolveFastResponseModel: proxy.resolveFastResponseModel,
    getFastResponseModel: proxy.getFastResponseModel,
    proxyOpenRouterRequest: proxy.proxyOpenRouterRequest,
    resolveOnboardingConfig: async (
      db: Db,
      options: { forceRefresh?: boolean; companyId?: string } = {},
    ): Promise<{
      onboardingVariant: string;
      trialInferenceEnabled: boolean;
      trialModel?: string;
    }> => {
      if (options.companyId) {
        const client = await resolveTrialInferencePluginClient(db, {
          companyId: options.companyId,
          method: "getTrialInferenceStatus",
          workerManager: opts.workerManager,
          env: pluginEnv,
          timeoutMs: pluginTimeoutMs,
          now,
        });
        if (client) {
          try {
            const observedEpoch = proxy.getPluginExhaustionEpoch(options.companyId);
            const status = await client.getStatus({
              companyId: options.companyId,
              refreshUsage: Boolean(options.forceRefresh),
            });
            proxy.syncPluginStatusState(options.companyId, status, observedEpoch);
            const trialInferenceEnabled = Boolean(status?.enabled);
            const onboardingVariant = trialInferenceEnabled
              ? FREE_INFERENCE_ONBOARDING_VARIANT
              : DEFAULT_ONBOARDING_VARIANT;
            if (pluginEnv === process.env) {
              setResolvedOnboardingVariant(onboardingVariant);
              setResolvedCloudTrialInferenceEnabled(trialInferenceEnabled);
            }
            const resolvedTrialModel =
              status?.defaultModel?.trim() || status?.model?.trim();
            return {
              onboardingVariant,
              trialInferenceEnabled,
              ...(resolvedTrialModel
                ? { trialModel: resolveCloudTrialModel(resolvedTrialModel) }
                : {}),
            };
          } catch (err) {
            logger.warn(
              {
                companyId: options.companyId,
                pluginKey: client.pluginKey,
                err: err instanceof Error ? err.message : String(err),
              },
              "Trial inference plugin getStatus failed during resolveOnboardingConfig",
            );
            return {
              onboardingVariant: DEFAULT_ONBOARDING_VARIANT,
              trialInferenceEnabled: false,
            };
          }
        }
      }
      if (pluginEnv === process.env) {
        setResolvedOnboardingVariant(DEFAULT_ONBOARDING_VARIANT);
        setResolvedCloudTrialInferenceEnabled(false);
      }
      return {
        onboardingVariant: DEFAULT_ONBOARDING_VARIANT,
        trialInferenceEnabled: false,
      };
    },
    assertEligible: async (db: Db, companyId: string) => {
      const client = await resolveTrialInferencePluginClient(db, {
        companyId,
        method: "getTrialInferenceStatus",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (!client) {
        throw unprocessable("Cloud starter inference is not enabled on this instance.", {
          code: "cloud_trial_disabled",
        });
      }
      const status = await client.getStatus({ companyId }).catch(() => null);
      if (!status?.enabled) {
        throw unprocessable("Cloud starter inference is not enabled on this instance.", {
          code: "cloud_trial_disabled",
        });
      }
      const [existingAiConnection] = await db
        .select({ id: toolConnections.id })
        .from(toolConnections)
        .where(
          and(
            eq(toolConnections.companyId, companyId),
            eq(toolConnections.connectionPurpose, "ai"),
            eq(toolConnections.enabled, true),
            eq(toolConnections.status, "active"),
          ),
        )
        .limit(1);
      if (existingAiConnection) {
        throw unprocessable(
          "Cloud starter inference is only available before a model provider is connected.",
          { code: "cloud_trial_ineligible_existing_connection" },
        );
      }
    },
    isCompanyOnTrialOnlyInference: (db: Db, companyId: string) =>
      isCompanyOnTrialOnlyInference(db, companyId),
    holdIssueForWorkGate: async (
      db: Db,
      companyId: string,
      issue: {
        id: string;
        identifier: string | null;
        title: string;
        assigneeAgentId: string | null;
      },
    ) =>
      holdIssueForCloudTrialWorkGate(db, companyId, issue, state, {
        isExhausted: proxy.isCompanyExhausted(companyId),
      }),
    assertTrialLlmNotBlocked: async (db: Db, companyId: string, agentId: string) =>
      assertCompanyTrialLlmNotBlocked(db, companyId, agentId, state, {
        isExhausted: proxy.isCompanyExhausted(companyId),
        requiresModelForWork: proxy.isCompanyRequiresModelForWork(companyId),
      }),
    getCompanyStatus: async (
      db: Db,
      companyId: string,
      options: { refreshUsage?: boolean; actor?: AuthorizationActor } = {},
    ) => {
      const client = await resolveTrialInferencePluginClient(db, {
        companyId,
        method: "getTrialInferenceStatus",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (client) {
        return getCompanyStatusFromPlugin(db, companyId, client, options);
      }
      return getDisabledCompanyStatus(db, companyId, options);
    },
    migrateTrialAgents: async (
      db: Db,
      companyId: string,
      input: MigrateCloudTrialAgentsInput,
      actor: CloudTrialMigrationActor,
    ) => {
      let pluginDefaultModel = proxy.getCachedDefaultModel(companyId);
      let pluginMigrationTargetModels = proxy.getCachedMigrationTargetModels(companyId);
      const statusClient = await resolveTrialInferencePluginClient(db, {
        companyId,
        method: "getTrialInferenceStatus",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (statusClient) {
        try {
          const observedEpoch = proxy.getPluginExhaustionEpoch(companyId);
          const pluginStatus = await statusClient.getStatus({ companyId, refreshUsage: false });
          if (pluginStatus) {
            proxy.syncPluginStatusState(companyId, pluginStatus, observedEpoch);
            pluginDefaultModel =
              pluginStatus.defaultModel?.trim()
              || pluginStatus.model?.trim()
              || undefined;
            pluginMigrationTargetModels =
              pluginStatus.migrationTargetModels && pluginStatus.migrationTargetModels.length > 0
                ? [...pluginStatus.migrationTargetModels]
                : undefined;
          }
        } catch (err) {
          logger.warn(
            {
              companyId,
              pluginKey: statusClient.pluginKey,
              err: err instanceof Error ? err.message : String(err),
            },
            "Trial inference plugin getStatus failed during migrateTrialAgents; using fallback migration defaults",
          );
        }
      }
      const result = await migrateCloudTrialAgents(
        db,
        companyId,
        input,
        actor,
        state,
        pluginDefaultModel || pluginMigrationTargetModels
          ? {
              defaultModel: pluginDefaultModel,
              migrationTargetModels: pluginMigrationTargetModels,
            }
          : undefined,
      );
      const migratedAgentIds = result.agents.map((a) => a.agentId);
      if (migratedAgentIds.length > 0) {
        proxy.revokeAgentTokens(companyId, migratedAgentIds);
        proxy.clearPluginExhausted(companyId);
        const client = await resolveTrialInferencePluginClient(db, {
          companyId,
          method: "notifyTrialAgentsMigrated",
          workerManager: opts.workerManager,
          env: pluginEnv,
          timeoutMs: pluginTimeoutMs,
          now,
        });
        if (client) {
          try {
            await client.onAgentsMigrated({ companyId, agentIds: migratedAgentIds });
          } catch (err) {
            logger.warn(
              {
                companyId,
                pluginKey: client.pluginKey,
                migratedCount: migratedAgentIds.length,
                err: err instanceof Error ? err.message : String(err),
              },
              "Trial inference plugin notifyTrialAgentsMigrated failed after migration",
            );
          }
        }
      }
      return result;
    },
    revokeAgentTokens: proxy.revokeAgentTokens,
    markExhausted: async (
      input: {
        companyId?: string;
        agentId?: string;
        runId?: string;
        spentUsdCents?: number;
        reason?: string;
        statusCode?: number;
      },
      db?: Db,
    ) => {
      if (!db || !input.companyId) return;
      const client = await resolveTrialInferencePluginClient(db, {
        companyId: input.companyId,
        method: "markTrialInferenceExhausted",
        workerManager: opts.workerManager,
        env: pluginEnv,
        timeoutMs: pluginTimeoutMs,
        now,
      });
      if (!client) return;
      const reason = input.reason ?? "budget_exhausted";
      proxy.markCompanyPluginExhausted(input.companyId);
      try {
        await client.markExhausted({
          companyId: input.companyId,
          reason,
          ...(input.statusCode !== undefined ? { statusCode: input.statusCode } : {}),
        });
      } catch (err) {
        logger.warn(
          {
            companyId: input.companyId,
            pluginKey: client.pluginKey,
            err: err instanceof Error ? err.message : String(err),
          },
          "Trial inference plugin markTrialInferenceExhausted failed",
        );
      }
      const heldIssues = state.getHeldIssues(input.companyId);
      publishLiveEvent({
        companyId: input.companyId,
        type: "cloud_trial.status.updated",
        payload: {
          status: "exhausted",
          gateReason: "exhausted",
          llmBlocked: true,
          heldIssueCount: heldIssues.length,
          reason,
        },
      });
    },
    _resetForTests: () => {
      proxy.clearTokens();
      state._resetForTests();
    },
  };
}

export type CloudTrialInferenceController = ReturnType<
  typeof createCloudTrialInferenceController
>;

let defaultController: CloudTrialInferenceController | null = null;

export function setDefaultCloudTrialInferenceController(
  controller: CloudTrialInferenceController,
): void {
  defaultController = controller;
}

export function getDefaultCloudTrialInferenceController(): CloudTrialInferenceController {
  if (!defaultController) {
    defaultController = createCloudTrialInferenceController();
  }
  return defaultController;
}
