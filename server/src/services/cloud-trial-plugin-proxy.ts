import type { Db } from "@paperclipai/db";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  resolveCloudTrialModel,
} from "@paperclipai/shared";
import {
  isOpenRouterUrl,
  OPENROUTER_ATTRIBUTION_HEADERS,
} from "@paperclipai/shared/openrouter-attribution";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type TrialInferenceResolveCredentialsParams,
  type TrialInferenceStatusResult,
  type TrialMigrationModelOption,
} from "@paperclipai/plugin-sdk";
import { unprocessable } from "../errors.js";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  stripOpenRouterPrefix,
  type CloudTrialState,
} from "./cloud-trial-types.js";
import {
  isCompanyOnTrialOnlyInference,
  resolveHeldTrialIssues,
} from "./cloud-trial-status.js";
import { publishLiveEvent } from "./live-events.js";
import {
  guardedTrialInferenceFetch,
  type TrialInferenceMethodName,
  type TrialInferenceRpcCallOptions,
  type ValidatedTrialInferenceCredentials,
} from "./trial-inference-plugin.js";
import type {
  PreparedCloudTrialFastResponse,
  PreparedCloudTrialRuntime,
} from "./cloud-trial-proxy.js";

export interface CloudTrialProxyPluginUpstream extends ValidatedTrialInferenceCredentials {
  pluginId: string;
  pluginKey: string;
}

export interface CloudTrialProxyPluginHooks {
  hasActivePlugin(
    db: Db,
    companyId: string,
    method?: TrialInferenceMethodName,
  ): Promise<boolean>;
  isIssuingPluginAuthorized(
    db: Db,
    companyId: string,
    pluginKey: string,
    method?: TrialInferenceMethodName,
  ): Promise<boolean>;
  getPluginStatus(
    db: Db,
    companyId: string,
    refreshUsage?: boolean,
    callOptions?: TrialInferenceRpcCallOptions,
  ): Promise<TrialInferenceStatusResult | null>;
  resolvePluginCredentials(
    db: Db,
    params: TrialInferenceResolveCredentialsParams,
    callOptions?: TrialInferenceRpcCallOptions,
  ): Promise<CloudTrialProxyPluginUpstream | null>;
  markPluginExhausted(
    db: Db | undefined,
    params: {
      companyId: string;
      reason: string;
      statusCode?: number;
      agentId?: string;
      runId?: string;
      pluginKey?: string;
    },
  ): Promise<boolean>;
}

export interface PluginProxyTokenContext {
  token: string;
  companyId: string;
  agentId: string;
  runId: string;
  allowedModel: string;
  pluginUpstream?: CloudTrialProxyPluginUpstream;
  checkPluginAuthorized?: (pluginKey: string, requestDb?: Db) => Promise<boolean>;
  refreshPluginCredentials?: (requestDb?: Db) => Promise<CloudTrialProxyPluginUpstream | null>;
  pluginMarkExhausted?: (reason: string, statusCode?: number, pluginKey?: string) => Promise<void>;
}

export type ResolvedPluginProxyUpstream =
  | { kind: "disabled" }
  | { kind: "work_requires_model" }
  | { kind: "exhausted" }
  | { kind: "upstream"; upstream: CloudTrialProxyPluginUpstream };

export function looksLikeTrialLimitExhausted(status: number, bodyText: string): boolean {
  if (status === 402) return true;
  if (status === 403 || status === 429) {
    return /key\s+limit\s+exceeded|insufficient\s+credits|credit\s+limit|budget\s+exhausted|cloud_trial_exhausted/i.test(
      bodyText,
    );
  }
  return false;
}

function resolveFastResponseTargetUrl(rawUrl: string, effectiveBaseUrl: string): string {
  const normalizedBase = effectiveBaseUrl.replace(/\/+$/, "");
  if (rawUrl.startsWith(`${normalizedBase}/`) || rawUrl === normalizedBase) {
    return rawUrl;
  }
  if (isOpenRouterUrl(rawUrl)) {
    const parsed = new URL(rawUrl);
    const suffix = parsed.pathname.startsWith("/api/v1")
      ? parsed.pathname.slice("/api/v1".length)
      : parsed.pathname;
    return `${normalizedBase}${suffix}${parsed.search}`;
  }
  return rawUrl;
}

export function createCloudTrialPluginProxyHelper(
  state: CloudTrialState,
  pluginHooks: CloudTrialProxyPluginHooks | undefined,
  callbacks: {
    clearCompanyTokens: (companyId: string) => void;
    signProxyToken: (companyId: string, agentId: string, allowedModel: string) => string;
    registerPluginRunToken: (record: PluginProxyTokenContext) => void;
  },
) {
  const { env, fetchImpl, now } = state;
  const pluginExhaustedCompanies = new Set<string>();
  const pluginExhaustionEpochs = new Map<string, number>();
  const pluginRequiresModelForWorkCompanies = new Set<string>();
  const pluginFastResponseModels = new Map<string, string>();
  const pluginUpstreamBaseUrls = new Map<string, string>();
  const pluginStatusHydrated = new Set<string>();
  const pluginDefaultModels = new Map<string, string>();
  const pluginMigrationTargetModels = new Map<string, TrialMigrationModelOption[]>();

  function clearCompanyPluginCaches(companyId: string): void {
    pluginFastResponseModels.delete(companyId);
    pluginRequiresModelForWorkCompanies.delete(companyId);
    pluginUpstreamBaseUrls.delete(companyId);
    pluginStatusHydrated.delete(companyId);
    pluginDefaultModels.delete(companyId);
    pluginMigrationTargetModels.delete(companyId);
  }

  function getPluginExhaustionEpoch(companyId: string): number {
    return pluginExhaustionEpochs.get(companyId) ?? 0;
  }

  function recordCompanyPluginExhaustion(companyId: string): void {
    pluginExhaustionEpochs.set(companyId, getPluginExhaustionEpoch(companyId) + 1);
    pluginExhaustedCompanies.add(companyId);
    state.recordExhaustedAt(companyId);
    pluginFastResponseModels.delete(companyId);
    callbacks.clearCompanyTokens(companyId);
  }

  function isCredentialUnexpired(creds: CloudTrialProxyPluginUpstream | undefined): boolean {
    if (!creds) return false;
    if (!creds.expiresAt) return true;
    const expiresAtMs = Date.parse(creds.expiresAt);
    return Number.isFinite(expiresAtMs) && expiresAtMs > now();
  }

  function recordFastResponseModelFromStatus(
    companyId: string,
    status: TrialInferenceStatusResult | null,
  ): void {
    const raw = status?.fastResponseModel?.trim();
    if (raw) {
      pluginFastResponseModels.set(companyId, stripOpenRouterPrefix(raw));
    }
  }

  /**
   * Synchronizes local in-memory gate caches (`pluginExhaustedCompanies`,
   * `pluginRequiresModelForWorkCompanies`, fast-response model) from a fresh
   * plugin status response so restored/reset credits immediately unblock
   * subsequent fast responses and runtime preparation.
   *
   * When `observedEpoch` is supplied (captured before the status RPC began), a
   * response that raced with a newer exhaustion event will not reopen access.
   */
  function syncPluginStatusState(
    companyId: string,
    status: TrialInferenceStatusResult | null,
    observedEpoch?: number,
  ): void {
    if (!status) return;
    const currentEpoch = getPluginExhaustionEpoch(companyId);
    const staleAgainstExhaustion =
      observedEpoch !== undefined && observedEpoch !== currentEpoch;
    if (!staleAgainstExhaustion) {
      pluginStatusHydrated.add(companyId);
      recordFastResponseModelFromStatus(companyId, status);
      if (status.upstreamBaseUrl) {
        pluginUpstreamBaseUrls.set(companyId, status.upstreamBaseUrl);
      } else {
        pluginUpstreamBaseUrls.delete(companyId);
      }
      const statusDefaultModel = status.defaultModel?.trim() || status.model?.trim();
      if (statusDefaultModel) {
        pluginDefaultModels.set(companyId, statusDefaultModel);
      } else {
        pluginDefaultModels.delete(companyId);
      }
      if (status.migrationTargetModels && status.migrationTargetModels.length > 0) {
        pluginMigrationTargetModels.set(companyId, [...status.migrationTargetModels]);
      } else {
        pluginMigrationTargetModels.delete(companyId);
      }
    }
    if (status.enabled && !status.exhausted) {
      if (!staleAgainstExhaustion) {
        pluginExhaustedCompanies.delete(companyId);
        state.clearExhaustedAt(companyId);
      }
    } else if (status.exhausted) {
      if (!pluginExhaustedCompanies.has(companyId)) {
        pluginExhaustionEpochs.set(companyId, currentEpoch + 1);
      }
      pluginExhaustedCompanies.add(companyId);
      state.recordExhaustedAt(companyId);
    }
    if (status.requiresModelForWork === true) {
      pluginRequiresModelForWorkCompanies.add(companyId);
    } else if (!staleAgainstExhaustion) {
      pluginRequiresModelForWorkCompanies.delete(companyId);
    }
  }

  async function notifyPluginExhaustedAndBroadcast(
    db: Db | undefined,
    params: {
      companyId: string;
      reason: string;
      statusCode?: number;
      agentId?: string;
      runId?: string;
      pluginKey?: string;
      fallbackMarkExhausted?: (reason: string, statusCode?: number, pluginKey?: string) => Promise<void>;
    },
  ): Promise<void> {
    recordCompanyPluginExhaustion(params.companyId);
    if (params.fallbackMarkExhausted) {
      await params.fallbackMarkExhausted(params.reason, params.statusCode, params.pluginKey).catch(() => undefined);
    } else if (pluginHooks) {
      await pluginHooks.markPluginExhausted(db, {
        companyId: params.companyId,
        reason: params.reason,
        statusCode: params.statusCode,
        agentId: params.agentId,
        runId: params.runId,
        pluginKey: params.pluginKey,
      }).catch(() => false);
    }
    const heldIssues = state.getHeldIssues(params.companyId);
    publishLiveEvent({
      companyId: params.companyId,
      type: "cloud_trial.status.updated",
      payload: {
        status: "exhausted",
        gateReason: "exhausted",
        llmBlocked: true,
        heldIssueCount: heldIssues.length,
        reason: params.reason,
      },
    });
  }

  async function tryPreparePluginRuntime(
    db: Db,
    input: {
      companyId: string;
      agentId: string;
      runId: string;
      model?: string;
      probeOnly?: boolean;
    },
  ): Promise<PreparedCloudTrialRuntime | null> {
    if (!pluginHooks) return null;
    const active = await pluginHooks.hasActivePlugin(
      db,
      input.companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) return null;

    const heldIssues =
      state.getHeldIssues(input.companyId).length > 0
        ? state.getHeldIssues(input.companyId)
        : await resolveHeldTrialIssues(db, input.companyId, state, true);
    if (heldIssues.length > 0) {
      throw new CloudTrialWorkRequiresModelError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        heldIssueIds: heldIssues.map((h) => h.id),
      });
    }

    const observedEpoch = getPluginExhaustionEpoch(input.companyId);
    const pluginStatus = await pluginHooks.getPluginStatus(db, input.companyId, false);
    if (pluginStatus) {
      syncPluginStatusState(input.companyId, pluginStatus, observedEpoch);
      if (!pluginStatus.enabled) {
        throw unprocessable("Cloud starter inference is not enabled on this instance.", {
          code: "cloud_trial_disabled",
        });
      }
      if (pluginStatus.requiresModelForWork === true) {
        throw new CloudTrialWorkRequiresModelError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId,
          runId: input.runId,
          heldIssueIds: [],
        });
      }
      if (pluginStatus.exhausted || pluginExhaustedCompanies.has(input.companyId)) {
        throw new CloudTrialExhaustedError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId,
          runId: input.runId,
        });
      }
    } else if (pluginExhaustedCompanies.has(input.companyId)) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
      });
    }

    const cachedUpstreamBaseUrl = pluginUpstreamBaseUrls.get(input.companyId);
    const creds = await pluginHooks.resolvePluginCredentials(
      db,
      {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        purpose: "runtime",
      },
      cachedUpstreamBaseUrl ? { fallbackBaseUrl: cachedUpstreamBaseUrl } : undefined,
    );
    if (!creds) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
      });
    }

    const defaultModel = resolveCloudTrialModel(creds.model);
    if (!defaultModel) {
      throw unprocessable("Trial inference plugin did not supply a valid default model.", {
        code: "cloud_trial_model_unavailable",
      });
    }
    const allowedModel = stripOpenRouterPrefix(creds.model);
    if (input.model?.trim() && stripOpenRouterPrefix(input.model) !== allowedModel) {
      throw unprocessable(
        `Starter inference is limited to ${defaultModel}. Connect a model provider to use other models.`,
        {
          code: "cloud_trial_model_not_allowed",
          allowedModel: defaultModel,
          requestedModel: input.model.trim(),
        },
      );
    }

    const serverOrigin = (env.PAPERCLIP_API_URL?.trim() || "http://127.0.0.1:3100").replace(/\/+$/, "");
    const proxyUrl = `${serverOrigin}/api/internal/cloud-inference/v1`;
    const token = callbacks.signProxyToken(input.companyId, input.agentId, allowedModel);
    if (!input.probeOnly) {
      callbacks.registerPluginRunToken({
        token,
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        allowedModel,
        pluginUpstream: creds,
        checkPluginAuthorized: (pluginKey: string, requestDb?: Db) =>
          pluginHooks.isIssuingPluginAuthorized(
            requestDb ?? db,
            input.companyId,
            pluginKey,
            "resolveTrialInferenceCredentials",
          ),
        refreshPluginCredentials: (requestDb?: Db) => {
          const fallbackBaseUrl = pluginUpstreamBaseUrls.get(input.companyId);
          return pluginHooks.resolvePluginCredentials(
            requestDb ?? db,
            {
              companyId: input.companyId,
              agentId: input.agentId,
              runId: input.runId,
              purpose: "runtime",
            },
            fallbackBaseUrl ? { fallbackBaseUrl } : undefined,
          );
        },
        pluginMarkExhausted: async (reason, statusCode, pluginKey) => {
          await pluginHooks.markPluginExhausted(db, {
            companyId: input.companyId,
            agentId: input.agentId,
            runId: input.runId,
            reason,
            statusCode,
            pluginKey,
          });
        },
      });
    }

    return {
      env: {
        OPENROUTER_API_KEY: "",
        PAPERCLIP_AI_PROXY_BASE_URL: proxyUrl,
        PAPERCLIP_AI_PROXY_TOKEN: token,
        PAPERCLIP_OPENROUTER_PROXY_URL: proxyUrl,
        PAPERCLIP_OPENROUTER_PROXY_TOKEN: token,
      },
      secretValues: [token, creds.apiKey],
      defaultModel,
      cleanup: async () => {},
    };
  }

  async function hydratePluginStatusOnUpstreamCacheMiss(
    db: Db | undefined,
    companyId: string,
  ): Promise<
    | { kind: "ok"; fallbackBaseUrl?: string }
    | { kind: "disabled" }
    | { kind: "work_requires_model" }
    | { kind: "exhausted" }
  > {
    const cached = pluginUpstreamBaseUrls.get(companyId);
    if (cached || pluginStatusHydrated.has(companyId)) {
      return { kind: "ok", fallbackBaseUrl: cached };
    }
    if (!db || !pluginHooks) return { kind: "ok" };
    const observedEpoch = getPluginExhaustionEpoch(companyId);
    const pluginStatus = await pluginHooks.getPluginStatus(db, companyId, false);
    if (pluginStatus) {
      syncPluginStatusState(companyId, pluginStatus, observedEpoch);
      if (!pluginStatus.enabled) return { kind: "disabled" };
      if (pluginStatus.requiresModelForWork === true) return { kind: "work_requires_model" };
      if (pluginStatus.exhausted || pluginExhaustedCompanies.has(companyId)) {
        return { kind: "exhausted" };
      }
    }
    return { kind: "ok", fallbackBaseUrl: pluginUpstreamBaseUrls.get(companyId) };
  }

  async function resolveProxyUpstreamForRequest(
    db: Db | undefined,
    tokenRecord: PluginProxyTokenContext,
    onUpdateUpstream: (upstream: CloudTrialProxyPluginUpstream) => void,
    onEvictToken: () => void,
  ): Promise<ResolvedPluginProxyUpstream> {
    if (tokenRecord.pluginUpstream) {
      // Fail-closed: always re-verify the plugin that issued the current cached
      // credentials (including after credential refresh) is still authorized and
      // enabled for this company before serving cached credentials.
      const currentPluginKey = tokenRecord.pluginUpstream.pluginKey;
      let stillAuthorized = false;
      try {
        if (tokenRecord.checkPluginAuthorized) {
          stillAuthorized = await tokenRecord.checkPluginAuthorized(currentPluginKey, db);
        } else if (db && pluginHooks) {
          stillAuthorized = await pluginHooks.isIssuingPluginAuthorized(
            db,
            tokenRecord.companyId,
            currentPluginKey,
            "resolveTrialInferenceCredentials",
          );
        }
      } catch {
        stillAuthorized = false;
      }

      if (!stillAuthorized) {
        onEvictToken();
        clearCompanyPluginCaches(tokenRecord.companyId);
        return { kind: "disabled" };
      }

      if (pluginRequiresModelForWorkCompanies.has(tokenRecord.companyId)) {
        return { kind: "work_requires_model" };
      }

      if (pluginExhaustedCompanies.has(tokenRecord.companyId)) {
        return { kind: "exhausted" };
      }

      if (isCredentialUnexpired(tokenRecord.pluginUpstream)) {
        return { kind: "upstream", upstream: tokenRecord.pluginUpstream };
      }

      if (tokenRecord.refreshPluginCredentials || (db && pluginHooks)) {
        const statusHydration = await hydratePluginStatusOnUpstreamCacheMiss(
          db,
          tokenRecord.companyId,
        );
        if (statusHydration.kind !== "ok") return statusHydration;
        let refreshed: CloudTrialProxyPluginUpstream | null = null;
        const fallbackBaseUrl = statusHydration.fallbackBaseUrl;
        try {
          refreshed = tokenRecord.refreshPluginCredentials
            ? await tokenRecord.refreshPluginCredentials(db)
            : await pluginHooks!.resolvePluginCredentials(
                db!,
                {
                  companyId: tokenRecord.companyId,
                  agentId: tokenRecord.agentId,
                  runId: tokenRecord.runId,
                  purpose: "runtime",
                },
                fallbackBaseUrl ? { fallbackBaseUrl } : undefined,
              );
        } catch {
          refreshed = null;
        }
        if (refreshed) {
          onUpdateUpstream(refreshed);
          return { kind: "upstream", upstream: refreshed };
        }
      }
      return { kind: "exhausted" };
    }

    if (
      db
      && pluginHooks
      && (await pluginHooks.hasActivePlugin(
        db,
        tokenRecord.companyId,
        "resolveTrialInferenceCredentials",
      ))
    ) {
      if (pluginRequiresModelForWorkCompanies.has(tokenRecord.companyId)) {
        return { kind: "work_requires_model" };
      }
      if (pluginExhaustedCompanies.has(tokenRecord.companyId)) {
        return { kind: "exhausted" };
      }
      const statusHydration = await hydratePluginStatusOnUpstreamCacheMiss(
        db,
        tokenRecord.companyId,
      );
      if (statusHydration.kind !== "ok") return statusHydration;
      let resolved: CloudTrialProxyPluginUpstream | null = null;
      const fallbackBaseUrl = statusHydration.fallbackBaseUrl;
      try {
        resolved = await pluginHooks.resolvePluginCredentials(
          db,
          {
            companyId: tokenRecord.companyId,
            agentId: tokenRecord.agentId,
            runId: tokenRecord.runId,
            purpose: "runtime",
          },
          fallbackBaseUrl ? { fallbackBaseUrl } : undefined,
        );
      } catch {
        resolved = null;
      }
      if (!resolved) {
        return { kind: "exhausted" };
      }
      onUpdateUpstream(resolved);
      return { kind: "upstream", upstream: resolved };
    }

    onEvictToken();
    return { kind: "disabled" };
  }

  async function tryCheckPluginFastResponseEligible(
    db: Db,
    companyId: string,
    options: {
      checkHeldIssues?: boolean;
      allowRemoteFetch?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<boolean | null> {
    if (!pluginHooks) return null;
    if (options.signal?.aborted) return false;
    if (options.timeoutMs !== undefined && options.timeoutMs <= 0) return false;
    const active = await pluginHooks.hasActivePlugin(
      db,
      companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) {
      clearCompanyPluginCaches(companyId);
      return null;
    }

    const { trialOnly } = await isCompanyOnTrialOnlyInference(db, companyId);
    if (!trialOnly) return false;
    if (state.getHeldIssues(companyId).length > 0) {
      return false;
    }
    const deadlineAt = options.timeoutMs !== undefined ? now() + options.timeoutMs : undefined;
    if (options.allowRemoteFetch) {
      const observedEpoch = getPluginExhaustionEpoch(companyId);
      const remaining = deadlineAt !== undefined ? Math.max(0, deadlineAt - now()) : undefined;
      const pluginStatus = await pluginHooks.getPluginStatus(db, companyId, false, {
        ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (pluginStatus) {
        syncPluginStatusState(companyId, pluginStatus, observedEpoch);
        if (
          !pluginStatus.enabled
          || pluginStatus.exhausted
          || pluginStatus.requiresModelForWork === true
        ) {
          return false;
        }
      } else if (options.signal?.aborted || (deadlineAt !== undefined && now() >= deadlineAt)) {
        return false;
      }
    }
    if (
      pluginExhaustedCompanies.has(companyId)
      || pluginRequiresModelForWorkCompanies.has(companyId)
    ) {
      return false;
    }
    if (options.checkHeldIssues) {
      const heldIssues = await resolveHeldTrialIssues(db, companyId, state, true);
      if (heldIssues.length > 0) return false;
    }
    return true;
  }

  async function resolveFastResponseModel(
    db: Db,
    companyId: string,
    options: { allowRemoteFetch?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    if (!pluginHooks) return state.configuredFastResponseModel();
    const active = await pluginHooks.hasActivePlugin(
      db,
      companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) {
      clearCompanyPluginCaches(companyId);
      return state.configuredFastResponseModel();
    }
    const cached = pluginFastResponseModels.get(companyId);
    if (cached) return cached;
    if (options.allowRemoteFetch && !options.signal?.aborted && (options.timeoutMs === undefined || options.timeoutMs > 0)) {
      const observedEpoch = getPluginExhaustionEpoch(companyId);
      const status = await pluginHooks.getPluginStatus(db, companyId, false, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      syncPluginStatusState(companyId, status, observedEpoch);
      const fromStatus = pluginFastResponseModels.get(companyId);
      if (fromStatus) return fromStatus;
    }
    return state.configuredFastResponseModel();
  }

  async function tryPreparePluginFastResponse(
    db: Db,
    input: {
      companyId: string;
      agentId?: string | null;
      requestId: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<PreparedCloudTrialFastResponse | null> {
    if (!pluginHooks) return null;
    const active = await pluginHooks.hasActivePlugin(
      db,
      input.companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) {
      clearCompanyPluginCaches(input.companyId);
      return null;
    }

    const { trialOnly } = await isCompanyOnTrialOnlyInference(db, input.companyId);
    if (!trialOnly) {
      throw unprocessable("Cloud starter inference is not active for this company.", {
        code: "cloud_trial_disabled",
      });
    }

    const heldIssues =
      state.getHeldIssues(input.companyId).length > 0
        ? state.getHeldIssues(input.companyId)
        : await resolveHeldTrialIssues(db, input.companyId, state, true);
    if (heldIssues.length > 0) {
      throw new CloudTrialWorkRequiresModelError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
        heldIssueIds: heldIssues.map((h) => h.id),
      });
    }

    if (pluginRequiresModelForWorkCompanies.has(input.companyId)) {
      throw new CloudTrialWorkRequiresModelError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
        heldIssueIds: [],
      });
    }

    if (pluginExhaustedCompanies.has(input.companyId)) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
      });
    }

    const deadlineAt = input.timeoutMs !== undefined ? now() + input.timeoutMs : undefined;
    const assertWithinFastResponseBudget = () => {
      if (input.signal?.aborted) {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
          message: "Trial inference fast-response preparation aborted",
        });
      }
      if (deadlineAt !== undefined && now() >= deadlineAt) {
        throw new JsonRpcCallError({
          code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
          message: "Trial inference fast-response preparation timed out",
        });
      }
    };
    const remainingRpcOptions = (): TrialInferenceRpcCallOptions => {
      const remaining = deadlineAt !== undefined ? Math.max(0, deadlineAt - now()) : undefined;
      return {
        ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      };
    };

    assertWithinFastResponseBudget();

    const observedEpoch = getPluginExhaustionEpoch(input.companyId);
    const pluginStatus = await pluginHooks.getPluginStatus(
      db,
      input.companyId,
      false,
      remainingRpcOptions(),
    );
    if (pluginStatus) {
      syncPluginStatusState(input.companyId, pluginStatus, observedEpoch);
      if (!pluginStatus.enabled) {
        throw unprocessable("Cloud starter inference is not enabled on this instance.", {
          code: "cloud_trial_disabled",
        });
      }
      if (pluginStatus.requiresModelForWork === true) {
        throw new CloudTrialWorkRequiresModelError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId ?? undefined,
          runId: `fast-response:${input.requestId}`,
          heldIssueIds: [],
        });
      }
      if (pluginStatus.exhausted || pluginExhaustedCompanies.has(input.companyId)) {
        throw new CloudTrialExhaustedError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId ?? undefined,
          runId: `fast-response:${input.requestId}`,
        });
      }
    }

    assertWithinFastResponseBudget();

    const fastFallbackBaseUrl = pluginUpstreamBaseUrls.get(input.companyId);
    const creds = await pluginHooks.resolvePluginCredentials(
      db,
      {
        companyId: input.companyId,
        agentId: input.agentId ?? null,
        runId: `fast-response:${input.requestId}`,
        purpose: "fast_response",
      },
      {
        ...remainingRpcOptions(),
        ...(fastFallbackBaseUrl ? { fallbackBaseUrl: fastFallbackBaseUrl } : {}),
      },
    );
    if (!creds) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
      });
    }

    const resolvedModel = stripOpenRouterPrefix(creds.model);
    pluginFastResponseModels.set(input.companyId, resolvedModel);

    let activeCreds = creds;
    const assertNoTrialStops = () => {
      if (pluginRequiresModelForWorkCompanies.has(input.companyId)) {
        throw new CloudTrialWorkRequiresModelError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId ?? undefined,
          runId: `fast-response:${input.requestId}`,
          heldIssueIds: [],
        });
      }
      if (pluginExhaustedCompanies.has(input.companyId)) {
        throw new CloudTrialExhaustedError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId ?? undefined,
          runId: `fast-response:${input.requestId}`,
        });
      }
    };
    const guardedFetch: typeof fetch = async (url, init) => {
      assertNoTrialStops();

      let refreshedCredential = false;
      if (!isCredentialUnexpired(activeCreds)) {
        const signals = [input.signal, init?.signal].filter(
          (sig): sig is AbortSignal => Boolean(sig),
        );
        const combinedSignal =
          signals.length > 1
            ? AbortSignal.any(signals)
            : signals[0];
        if (combinedSignal?.aborted || (deadlineAt !== undefined && now() >= deadlineAt)) {
          throw new Error("Trial inference fast-response credential expired");
        }
        const remaining = deadlineAt !== undefined ? Math.max(0, deadlineAt - now()) : undefined;
        const refreshFallbackBaseUrl = pluginUpstreamBaseUrls.get(input.companyId);
        let refreshed: CloudTrialProxyPluginUpstream | null = null;
        try {
          refreshed = await pluginHooks.resolvePluginCredentials(
            db,
            {
              companyId: input.companyId,
              agentId: input.agentId ?? null,
              runId: `fast-response:${input.requestId}`,
              purpose: "fast_response",
            },
            {
              ...(remaining !== undefined ? { timeoutMs: remaining } : {}),
              ...(combinedSignal ? { signal: combinedSignal } : {}),
              ...(refreshFallbackBaseUrl ? { fallbackBaseUrl: refreshFallbackBaseUrl } : {}),
            },
          );
        } catch {
          refreshed = null;
        }
        assertNoTrialStops();
        if (
          !refreshed
          || !isCredentialUnexpired(refreshed)
          || stripOpenRouterPrefix(refreshed.model) !== resolvedModel
        ) {
          throw new Error("Trial inference fast-response credential expired");
        }
        activeCreds = refreshed;
        refreshedCredential = true;
      }

      const rawUrl =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      const effectiveBaseUrl =
        activeCreds.upstreamBaseUrl
        ?? activeCreds.baseUrl
        ?? pluginUpstreamBaseUrls.get(input.companyId);
      if (!effectiveBaseUrl) {
        throw new Error("Trial inference plugin did not supply an upstream baseUrl");
      }
      const targetUrl = resolveFastResponseTargetUrl(rawUrl, effectiveBaseUrl);
      const mergedHeaders = new Headers(init?.headers);
      if (!isOpenRouterUrl(targetUrl)) {
        for (const name of Object.keys(OPENROUTER_ATTRIBUTION_HEADERS)) {
          mergedHeaders.delete(name);
        }
      }
      if (refreshedCredential) {
        mergedHeaders.set("authorization", `Bearer ${activeCreds.apiKey}`);
      }
      if (activeCreds.headers) {
        for (const [key, value] of Object.entries(activeCreds.headers)) {
          if (!mergedHeaders.has(key)) mergedHeaders.set(key, value);
        }
      }
      const nextInit: RequestInit = { ...init, headers: mergedHeaders };
      const response = await guardedTrialInferenceFetch(targetUrl, nextInit, {
        env: env as NodeJS.ProcessEnv,
        allowLoopback: state.allowLoopback,
        fetchImpl: state.customFetchImpl ?? (fetchImpl !== fetch ? fetchImpl : undefined),
        lookup: state.lookup,
      });
      if (
        !response.ok
        && (response.status === 402 || response.status === 403 || response.status === 429)
      ) {
        const clonedText = await response.clone().text().catch(() => "");
        if (looksLikeTrialLimitExhausted(response.status, clonedText)) {
          await notifyPluginExhaustedAndBroadcast(db, {
            companyId: input.companyId,
            agentId: input.agentId ?? undefined,
            runId: `fast-response:${input.requestId}`,
            reason: `openrouter_http_${response.status}`,
            statusCode: response.status,
            pluginKey: activeCreds.pluginKey,
          });
        }
      }
      return response;
    };

    return {
      metadata: {
        provider: "openrouter",
        method: "api_key",
      },
      credential: creds.apiKey,
      model: resolvedModel,
      expiresAt: creds.expiresAt,
      fetch: guardedFetch,
      cleanup: async () => {},
    };
  }

  return {
    tryPreparePluginRuntime,
    resolveProxyUpstreamForRequest,
    tryCheckPluginFastResponseEligible,
    resolveFastResponseModel,
    getCachedFastResponseModel: (companyId?: string) =>
      (companyId ? pluginFastResponseModels.get(companyId) : undefined)
      ?? state.configuredFastResponseModel(),
    getCachedUpstreamBaseUrl: (companyId: string) =>
      pluginUpstreamBaseUrls.get(companyId),
    getCachedDefaultModel: (companyId: string) =>
      pluginDefaultModels.get(companyId),
    getCachedMigrationTargetModels: (companyId: string) =>
      pluginMigrationTargetModels.get(companyId),
    tryPreparePluginFastResponse,
    notifyPluginExhaustedAndBroadcast,
    recordFastResponseModelFromStatus,
    getPluginExhaustionEpoch,
    syncPluginStatusState,
    isCompanyExhausted: (companyId: string) => pluginExhaustedCompanies.has(companyId),
    isCompanyRequiresModelForWork: (companyId: string) =>
      pluginRequiresModelForWorkCompanies.has(companyId),
    clearPluginExhausted: (companyId: string) => {
      pluginExhaustedCompanies.delete(companyId);
      pluginRequiresModelForWorkCompanies.delete(companyId);
      state.clearExhaustedAt(companyId);
    },
    markCompanyPluginExhausted: (companyId: string) => {
      recordCompanyPluginExhaustion(companyId);
    },
    clearAll: () => {
      pluginExhaustedCompanies.clear();
      pluginExhaustionEpochs.clear();
      pluginRequiresModelForWorkCompanies.clear();
      pluginFastResponseModels.clear();
      pluginUpstreamBaseUrls.clear();
      pluginStatusHydrated.clear();
      pluginDefaultModels.clear();
      pluginMigrationTargetModels.clear();
    },
  };
}
