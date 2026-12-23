import type { Db } from "@paperclipai/db";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  resolveCloudTrialModel,
} from "@paperclipai/shared";
import type {
  TrialInferenceResolveCredentialsParams,
  TrialInferenceStatusResult,
} from "@paperclipai/plugin-sdk";
import { unprocessable } from "../errors.js";
import {
  CloudTrialExhaustedError,
  CloudTrialWorkRequiresModelError,
  stripOpenRouterPrefix,
  type CloudTrialKeyStore,
} from "./cloud-trial-key-store.js";
import {
  isCompanyOnTrialOnlyInference,
  resolveHeldTrialIssues,
} from "./cloud-trial-status.js";
import { publishLiveEvent } from "./live-events.js";
import type {
  TrialInferenceMethodName,
  ValidatedTrialInferenceCredentials,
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
  ): Promise<TrialInferenceStatusResult | null>;
  resolvePluginCredentials(
    db: Db,
    params: TrialInferenceResolveCredentialsParams,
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
  | { kind: "legacy" }
  | { kind: "disabled" }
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

export function createCloudTrialPluginProxyHelper(
  keyStore: CloudTrialKeyStore,
  pluginHooks: CloudTrialProxyPluginHooks | undefined,
  callbacks: {
    clearCompanyTokens: (companyId: string) => void;
    signProxyToken: (companyId: string, agentId: string, allowedModel: string) => string;
    registerPluginRunToken: (record: PluginProxyTokenContext) => void;
  },
) {
  const { env, fetchImpl, now } = keyStore;
  const pluginExhaustedCompanies = new Set<string>();
  const pluginFastResponseModels = new Map<string, string>();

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
    pluginExhaustedCompanies.add(params.companyId);
    pluginFastResponseModels.delete(params.companyId);
    callbacks.clearCompanyTokens(params.companyId);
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
    const heldIssues = keyStore.getHeldIssues(params.companyId);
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
      keyStore.getGateReason(input.companyId) === "work_requires_model"
        ? keyStore.getHeldIssues(input.companyId)
        : await resolveHeldTrialIssues(db, input.companyId, keyStore, true);
    if (heldIssues.length > 0) {
      throw new CloudTrialWorkRequiresModelError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        heldIssueIds: heldIssues.map((h) => h.id),
      });
    }

    const pluginStatus = await pluginHooks.getPluginStatus(db, input.companyId, false);
    if (pluginStatus) {
      recordFastResponseModelFromStatus(input.companyId, pluginStatus);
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
      if (pluginStatus.exhausted) {
        pluginExhaustedCompanies.add(input.companyId);
        throw new CloudTrialExhaustedError(undefined, {
          companyId: input.companyId,
          agentId: input.agentId,
          runId: input.runId,
        });
      }
      pluginExhaustedCompanies.delete(input.companyId);
    } else if (pluginExhaustedCompanies.has(input.companyId)) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
      });
    }

    const creds = await pluginHooks.resolvePluginCredentials(db, {
      companyId: input.companyId,
      agentId: input.agentId,
      runId: input.runId,
      purpose: "runtime",
    });
    if (!creds) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
      });
    }

    const defaultModel = resolveCloudTrialModel(creds.model);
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
      keyStore.recordRunPrepared();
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
        refreshPluginCredentials: (requestDb?: Db) =>
          pluginHooks.resolvePluginCredentials(requestDb ?? db, {
            companyId: input.companyId,
            agentId: input.agentId,
            runId: input.runId,
            purpose: "runtime",
          }),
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
        PAPERCLIP_OPENROUTER_PROXY_URL: proxyUrl,
        PAPERCLIP_OPENROUTER_PROXY_TOKEN: token,
      },
      secretValues: [token, creds.apiKey],
      defaultModel,
      cleanup: async () => {},
    };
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
        pluginFastResponseModels.delete(tokenRecord.companyId);
        return { kind: "disabled" };
      }

      if (pluginExhaustedCompanies.has(tokenRecord.companyId)) {
        return { kind: "exhausted" };
      }

      if (isCredentialUnexpired(tokenRecord.pluginUpstream)) {
        return { kind: "upstream", upstream: tokenRecord.pluginUpstream };
      }

      if (tokenRecord.refreshPluginCredentials || (db && pluginHooks)) {
        let refreshed: CloudTrialProxyPluginUpstream | null = null;
        try {
          refreshed = tokenRecord.refreshPluginCredentials
            ? await tokenRecord.refreshPluginCredentials(db)
            : await pluginHooks!.resolvePluginCredentials(db!, {
                companyId: tokenRecord.companyId,
                agentId: tokenRecord.agentId,
                runId: tokenRecord.runId,
                purpose: "runtime",
              });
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
      if (pluginExhaustedCompanies.has(tokenRecord.companyId)) {
        return { kind: "exhausted" };
      }
      let resolved: CloudTrialProxyPluginUpstream | null = null;
      try {
        resolved = await pluginHooks.resolvePluginCredentials(db, {
          companyId: tokenRecord.companyId,
          agentId: tokenRecord.agentId,
          runId: tokenRecord.runId,
          purpose: "runtime",
        });
      } catch {
        resolved = null;
      }
      if (!resolved) {
        return { kind: "exhausted" };
      }
      onUpdateUpstream(resolved);
      return { kind: "upstream", upstream: resolved };
    }

    return { kind: "legacy" };
  }

  async function tryCheckPluginFastResponseEligible(
    db: Db,
    companyId: string,
    options: { checkHeldIssues?: boolean; allowRemoteFetch?: boolean } = {},
  ): Promise<boolean | null> {
    if (!pluginHooks) return null;
    const active = await pluginHooks.hasActivePlugin(
      db,
      companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) {
      pluginFastResponseModels.delete(companyId);
      return null;
    }

    const { trialOnly } = await isCompanyOnTrialOnlyInference(db, companyId);
    if (!trialOnly) return false;
    if (pluginExhaustedCompanies.has(companyId) || keyStore.getGateReason(companyId) !== null) {
      return false;
    }
    if (options.checkHeldIssues) {
      const heldIssues = await resolveHeldTrialIssues(db, companyId, keyStore, true);
      if (heldIssues.length > 0) return false;
    }
    if (options.allowRemoteFetch) {
      const pluginStatus = await pluginHooks.getPluginStatus(db, companyId, false);
      recordFastResponseModelFromStatus(companyId, pluginStatus);
      if (pluginStatus && (!pluginStatus.enabled || pluginStatus.exhausted)) {
        return false;
      }
    }
    return true;
  }

  async function resolveFastResponseModel(
    db: Db,
    companyId: string,
    options: { allowRemoteFetch?: boolean } = {},
  ): Promise<string> {
    if (!pluginHooks) return keyStore.configuredFastResponseModel();
    const active = await pluginHooks.hasActivePlugin(
      db,
      companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) {
      pluginFastResponseModels.delete(companyId);
      return keyStore.configuredFastResponseModel();
    }
    const cached = pluginFastResponseModels.get(companyId);
    if (cached) return cached;
    if (options.allowRemoteFetch) {
      const status = await pluginHooks.getPluginStatus(db, companyId, false);
      recordFastResponseModelFromStatus(companyId, status);
      const fromStatus = pluginFastResponseModels.get(companyId);
      if (fromStatus) return fromStatus;
    }
    return keyStore.configuredFastResponseModel();
  }

  async function tryPreparePluginFastResponse(
    db: Db,
    input: {
      companyId: string;
      agentId?: string | null;
      requestId: string;
    },
  ): Promise<PreparedCloudTrialFastResponse | null> {
    if (!pluginHooks) return null;
    const active = await pluginHooks.hasActivePlugin(
      db,
      input.companyId,
      "resolveTrialInferenceCredentials",
    );
    if (!active) {
      pluginFastResponseModels.delete(input.companyId);
      return null;
    }

    const { trialOnly } = await isCompanyOnTrialOnlyInference(db, input.companyId);
    if (!trialOnly) {
      throw unprocessable("Cloud starter inference is not active for this company.", {
        code: "cloud_trial_disabled",
      });
    }

    const heldIssues =
      keyStore.getGateReason(input.companyId) === "work_requires_model"
        ? keyStore.getHeldIssues(input.companyId)
        : await resolveHeldTrialIssues(db, input.companyId, keyStore, true);
    if (heldIssues.length > 0) {
      throw new CloudTrialWorkRequiresModelError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
        heldIssueIds: heldIssues.map((h) => h.id),
      });
    }

    if (pluginExhaustedCompanies.has(input.companyId)) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
      });
    }

    const creds = await pluginHooks.resolvePluginCredentials(db, {
      companyId: input.companyId,
      agentId: input.agentId ?? null,
      runId: `fast-response:${input.requestId}`,
      purpose: "fast_response",
    });
    if (!creds) {
      throw new CloudTrialExhaustedError(undefined, {
        companyId: input.companyId,
        agentId: input.agentId ?? undefined,
        runId: `fast-response:${input.requestId}`,
      });
    }

    const resolvedModel = stripOpenRouterPrefix(creds.model);
    pluginFastResponseModels.set(input.companyId, resolvedModel);

    const upstreamBase = creds.baseUrl;
    const defaultOpenRouterBase = "https://openrouter.ai/api/v1";
    const guardedFetch: typeof fetch = async (url, init) => {
      const rawUrl =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      const targetUrl = rawUrl.startsWith(defaultOpenRouterBase)
        ? `${upstreamBase}${rawUrl.slice(defaultOpenRouterBase.length)}`
        : url;
      let nextInit = init;
      if (creds.headers) {
        const mergedHeaders = new Headers(init?.headers);
        for (const [key, value] of Object.entries(creds.headers)) {
          if (!mergedHeaders.has(key)) mergedHeaders.set(key, value);
        }
        nextInit = { ...init, headers: mergedHeaders };
      }
      const response = await fetchImpl(targetUrl, nextInit);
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
      ?? keyStore.configuredFastResponseModel(),
    tryPreparePluginFastResponse,
    notifyPluginExhaustedAndBroadcast,
    recordFastResponseModelFromStatus,
    clearPluginExhausted: (companyId: string) => {
      pluginExhaustedCompanies.delete(companyId);
    },
    markCompanyPluginExhausted: (companyId: string) => {
      pluginExhaustedCompanies.add(companyId);
      pluginFastResponseModels.delete(companyId);
      callbacks.clearCompanyTokens(companyId);
    },
    clearAll: () => {
      pluginExhaustedCompanies.clear();
      pluginFastResponseModels.clear();
    },
  };
}
