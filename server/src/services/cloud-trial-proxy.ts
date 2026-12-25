import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { and, eq, ne } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import {
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
  isAgentUsingCloudTrialInference,
  type AiConnectionMetadata,
} from "@paperclipai/shared";
import {
  isOpenRouterUrl,
  OPENROUTER_ATTRIBUTION_HEADERS,
} from "@paperclipai/shared/openrouter-attribution";
import { unprocessable } from "../errors.js";
import { assertCompanyAiBillingPolicyAllowsConnection } from "./ai-billing-policy.js";
import { pipelineToResponse } from "../http/response-pipeline.js";
import {
  readJsonRecord,
  stripOpenRouterPrefix,
  type CloudTrialState,
} from "./cloud-trial-types.js";
import {
  createCloudTrialPluginProxyHelper,
  looksLikeTrialLimitExhausted,
  type CloudTrialProxyPluginHooks,
  type CloudTrialProxyPluginUpstream,
  type PluginProxyTokenContext,
} from "./cloud-trial-plugin-proxy.js";
import {
  guardedTrialInferenceFetch,
} from "./trial-inference-plugin.js";
import { resolveHeldTrialIssues } from "./cloud-trial-status.js";

export type { CloudTrialProxyPluginHooks, CloudTrialProxyPluginUpstream };

const PROXY_REQUEST_TIMEOUT_MS = 180_000;
const MAX_PROXY_REQUEST_BYTES = 16 * 1024 * 1024;
const RUN_TOKEN_PREFIX = "pctrial_";
const SIGNED_TOKEN_PREFIX = "pctrial_v1.";

type RunProxyTokenRecord = PluginProxyTokenContext;

export interface PreparedCloudTrialRuntime {
  env: Record<string, string>;
  secretValues: string[];
  defaultModel: string;
  cleanup: () => Promise<void>;
}

export interface PreparedCloudTrialFastResponse {
  metadata: AiConnectionMetadata;
  credential: string;
  model: string;
  expiresAt?: string | null;
  fetch: typeof fetch;
  cleanup: () => Promise<void>;
}

function deriveProxyTokenSigningKey(env: CloudTrialState["env"]): Buffer {
  const seed =
    env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY?.trim() ||
    env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN?.trim() ||
    env.PAPERCLIP_AGENT_JWT_SECRET?.trim() ||
    env.BETTER_AUTH_SECRET?.trim();
  if (seed) {
    return createHash("sha256")
      .update("paperclip-cloud-trial-proxy-token-v1:")
      .update(seed)
      .digest();
  }
  return randomBytes(32);
}

/**
 * OpenRouter reverse proxy for plugin-backed starter-trial runs.
 *
 * Issues a stable, HMAC-signed per-(companyId, agentId, allowedModel) proxy
 * token so warm OpenCode sessions reused across consecutive turns (or across
 * stack restarts / sleep-wake) keep authenticating through `/api/internal/cloud-inference/v1`
 * without failing on a deleted single-run token. Tokens fail closed immediately
 * on `work_requires_model`, budget exhaustion, wrong model, plugin disablement,
 * or migration.
 */
export function createCloudTrialProxy(
  state: CloudTrialState,
  pluginHooks?: CloudTrialProxyPluginHooks,
) {
  const { env, fetchImpl } = state;
  const signingKey = deriveProxyTokenSigningKey(env);
  const activeRunTokens = new Map<string, RunProxyTokenRecord>();
  const revokedAgents = new Set<string>();

  const agentRevocationKey = (companyId: string, agentId: string) => `${companyId}:${agentId}`;

  function clearCompanyTokens(companyId: string): void {
    for (const [stored, record] of activeRunTokens) {
      if (record.companyId === companyId) {
        activeRunTokens.delete(stored);
      }
    }
  }

  function signProxyToken(companyId: string, agentId: string, allowedModel: string): string {
    const payloadB64 = Buffer.from(
      JSON.stringify({ c: companyId, a: agentId, m: allowedModel }),
      "utf8",
    ).toString("base64url");
    const sigB64 = createHmac("sha256", signingKey).update(payloadB64).digest("base64url");
    return `${SIGNED_TOKEN_PREFIX}${payloadB64}.${sigB64}`;
  }

  const pluginProxy = createCloudTrialPluginProxyHelper(state, pluginHooks, {
    clearCompanyTokens,
    signProxyToken,
    registerPluginRunToken: (record) => {
      revokedAgents.delete(agentRevocationKey(record.companyId, record.agentId));
      activeRunTokens.set(record.token, record);
    },
  });

  function verifySignedProxyToken(presented: string): RunProxyTokenRecord | null {
    if (!presented.startsWith(SIGNED_TOKEN_PREFIX)) return null;
    const rest = presented.slice(SIGNED_TOKEN_PREFIX.length);
    const dotIndex = rest.indexOf(".");
    if (dotIndex <= 0 || dotIndex === rest.length - 1 || rest.indexOf(".", dotIndex + 1) !== -1) {
      return null;
    }
    const payloadB64 = rest.slice(0, dotIndex);
    const sigB64 = rest.slice(dotIndex + 1);
    const expectedSigB64 = createHmac("sha256", signingKey).update(payloadB64).digest("base64url");
    const actualBuf = Buffer.from(sigB64, "utf8");
    const expectedBuf = Buffer.from(expectedSigB64, "utf8");
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return null;
    }
    try {
      const parsed = readJsonRecord(JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")));
      const companyId = typeof parsed.c === "string" ? parsed.c.trim() : "";
      const agentId = typeof parsed.a === "string" ? parsed.a.trim() : "";
      const allowedModel = typeof parsed.m === "string" ? parsed.m.trim() : "";
      if (!companyId || !agentId || !allowedModel) return null;
      if (revokedAgents.has(agentRevocationKey(companyId, agentId))) return null;
      return {
        token: presented,
        companyId,
        agentId,
        runId: activeRunTokens.get(presented)?.runId ?? "warm-session",
        allowedModel,
      };
    } catch {
      return null;
    }
  }

  function findActiveRunToken(presented: string): RunProxyTokenRecord | null {
    const presentedBuf = Buffer.from(presented, "utf8");
    for (const [stored, record] of activeRunTokens) {
      const storedBuf = Buffer.from(stored, "utf8");
      if (storedBuf.length === presentedBuf.length && timingSafeEqual(storedBuf, presentedBuf)) {
        return revokedAgents.has(agentRevocationKey(record.companyId, record.agentId)) ? null : record;
      }
    }
    return verifySignedProxyToken(presented);
  }

  function revokeAgentTokens(companyId: string, agentIds: readonly string[]): void {
    const targets = new Set(agentIds);
    for (const agentId of targets) {
      revokedAgents.add(agentRevocationKey(companyId, agentId));
    }
    for (const [stored, record] of activeRunTokens) {
      if (record.companyId === companyId && targets.has(record.agentId)) {
        activeRunTokens.delete(stored);
      }
    }
  }

  /**
   * Prepares an isolated, proxy-backed runtime environment for a single run of a
   * starter-trial agent via an authorized `ai.trial.provide` plugin. Fails closed
   * with `cloud_trial_disabled` when no plugin is active for the company.
   */
  async function prepareCloudTrialRuntime(
    db: Db,
    input: {
      companyId: string;
      agentId: string;
      runId: string;
      model?: string;
      probeOnly?: boolean;
    },
  ): Promise<PreparedCloudTrialRuntime> {
    const pluginPrepared = await pluginProxy.tryPreparePluginRuntime(db, input);
    if (pluginPrepared) return pluginPrepared;

    throw unprocessable("Cloud starter inference is not enabled on this instance.", {
      code: "cloud_trial_disabled",
    });
  }

  /**
   * Transparent OpenRouter reverse proxy for plugin-backed trial runs.
   * Authenticates strictly via the active per-run token and injects the
   * plugin-resolved credential upstream. Never exposes the raw key to the caller.
   */
  async function proxyOpenRouterRequest(
    req: IncomingMessage & { originalUrl?: string; url?: string; body?: unknown },
    res: ServerResponse,
    subpath: string,
    db?: Db,
  ): Promise<void> {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
    const tokenRecord = bearer ? findActiveRunToken(bearer) : null;
    if (!tokenRecord) {
      const code = bearer.startsWith(RUN_TOKEN_PREFIX)
        ? "proxy_token_not_found_on_instance"
        : "unauthorized";
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code,
            message:
              code === "proxy_token_not_found_on_instance"
                ? "Trial proxy token is no longer active on this server instance"
                : "Invalid or expired trial proxy token",
          },
        }),
      );
      return;
    }

    if (db) {
      // Authoritative DB check so migrated/deleted agents cannot keep using old
      // signed tokens after a server restart or sleep-wake.
      const [agentRow] = await db
        .select({ runtimeConfig: agents.runtimeConfig })
        .from(agents)
        .where(
          and(
            eq(agents.id, tokenRecord.agentId),
            eq(agents.companyId, tokenRecord.companyId),
            ne(agents.status, "terminated"),
          ),
        )
        .limit(1);
      if (!agentRow || !isAgentUsingCloudTrialInference(agentRow.runtimeConfig)) {
        revokeAgentTokens(tokenRecord.companyId, [tokenRecord.agentId]);
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "proxy_token_not_found_on_instance",
              message: "Trial proxy token is no longer active for this agent",
            },
          }),
        );
        return;
      }
    }

    const workGateActive =
      pluginProxy.isCompanyRequiresModelForWork(tokenRecord.companyId) ||
      state.getHeldIssues(tokenRecord.companyId).length > 0 ||
      (db ? (await resolveHeldTrialIssues(db, tokenRecord.companyId, state, true)).length > 0 : false);
    if (workGateActive) {
      activeRunTokens.delete(tokenRecord.token);
      res.statusCode = 402;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code: CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
            message: "Connect a model provider to run tasks and continue chatting.",
          },
        }),
      );
      return;
    }

    const pluginResolution = await pluginProxy.resolveProxyUpstreamForRequest(
      db,
      tokenRecord,
      (upstream) => {
        if (activeRunTokens.has(tokenRecord.token)) {
          activeRunTokens.set(tokenRecord.token, {
            ...tokenRecord,
            pluginUpstream: upstream,
          });
        }
      },
      () => {
        activeRunTokens.delete(tokenRecord.token);
      },
    );

    if (pluginResolution.kind === "disabled") {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code: "cloud_trial_disabled",
            message: "Trial inference provider is no longer enabled for this company.",
          },
        }),
      );
      return;
    }
    if (pluginResolution.kind === "work_requires_model") {
      res.statusCode = 402;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code: CLOUD_TRIAL_WORK_REQUIRES_MODEL_ERROR_CODE,
            message: "Connect a model provider to run tasks and continue chatting.",
          },
        }),
      );
      return;
    }
    if (pluginResolution.kind === "exhausted") {
      res.statusCode = 402;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code: CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
            message: "You need to connect a model provider to continue.",
          },
        }),
      );
      return;
    }

    const upstreamBaseUrl =
      pluginResolution.upstream.upstreamBaseUrl
      ?? pluginResolution.upstream.baseUrl
      ?? pluginProxy.getCachedUpstreamBaseUrl(tokenRecord.companyId);
    if (!upstreamBaseUrl) {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code: "upstream_unavailable",
            message: "Trial inference provider did not supply an upstream base URL",
          },
        }),
      );
      return;
    }
    const upstreamApiKey = pluginResolution.upstream.apiKey;
    const currentAllowedModel = stripOpenRouterPrefix(pluginResolution.upstream.model);
    const extraUpstreamHeaders = pluginResolution.upstream.headers;
    const activePluginKey = pluginResolution.upstream.pluginKey;
    const shouldAttachOpenRouterAttribution = isOpenRouterUrl(upstreamBaseUrl);

    if (tokenRecord.allowedModel !== currentAllowedModel) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            code: "model_not_allowed",
            message: `Trial inference is restricted to ${currentAllowedModel}`,
          },
        }),
      );
      return;
    }

    const normalizedSubpath = subpath.replace(/^\/+/, "");
    if (!["chat/completions", "responses", "models"].includes(normalizedSubpath)) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { code: "unsupported_endpoint", message: "Unsupported proxy endpoint" } }));
      return;
    }

    const method = (req.method ?? "POST").toUpperCase();
    let forwardBody: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      if (req.body !== undefined && req.body !== null) {
        const serialized = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
        forwardBody = Buffer.from(serialized, "utf8");
      } else {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_PROXY_REQUEST_BYTES) {
            res.statusCode = 413;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: { code: "payload_too_large", message: "Request body too large" } }));
            return;
          }
          chunks.push(buf);
        }
        forwardBody = Buffer.concat(chunks);
      }

      if (normalizedSubpath === "chat/completions" || normalizedSubpath === "responses") {
        if (forwardBody.length === 0) {
          res.statusCode = 400;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { code: "invalid_json", message: "Request body is required" } }));
          return;
        }
        try {
          const parsed = readJsonRecord(JSON.parse(forwardBody.toString("utf8")));
          const requestedModel =
            typeof parsed.model === "string" && parsed.model.trim()
              ? stripOpenRouterPrefix(parsed.model)
              : "";
          const disallowedFallbackRoute = parsed.route !== undefined;
          let disallowedModelsList = false;
          if (parsed.models !== undefined) {
            if (
              !Array.isArray(parsed.models) ||
              parsed.models.length === 0 ||
              parsed.models.some(
                (entry) =>
                  typeof entry !== "string" ||
                  !entry.trim() ||
                  stripOpenRouterPrefix(entry) !== tokenRecord.allowedModel,
              )
            ) {
              disallowedModelsList = true;
            }
          }
          if (
            requestedModel !== tokenRecord.allowedModel ||
            disallowedFallbackRoute ||
            disallowedModelsList
          ) {
            res.statusCode = 403;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                error: {
                  code: "model_not_allowed",
                  message: `Trial inference is restricted to ${tokenRecord.allowedModel}`,
                },
              }),
            );
            return;
          }
        } catch {
          res.statusCode = 400;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { code: "invalid_json", message: "Invalid JSON payload" } }));
          return;
        }
      }
    }

    const upstreamAbort = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        upstreamAbort.abort();
      }
    };
    res.on("close", onClientClose);

    try {
      const upstreamUrl = `${upstreamBaseUrl}/${normalizedSubpath}`;
      let upstream: Response;
      try {
        upstream = await guardedTrialInferenceFetch(
          upstreamUrl,
          {
            method,
            headers: {
              ...(shouldAttachOpenRouterAttribution ? OPENROUTER_ATTRIBUTION_HEADERS : {}),
              ...(extraUpstreamHeaders ?? {}),
              accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
              authorization: `Bearer ${upstreamApiKey}`,
              ...(forwardBody ? { "content-type": "application/json" } : {}),
            },
            ...(forwardBody ? { body: new Uint8Array(forwardBody) } : {}),
            signal: AbortSignal.any([upstreamAbort.signal, AbortSignal.timeout(PROXY_REQUEST_TIMEOUT_MS)]),
          },
          {
            env: env as NodeJS.ProcessEnv,
            allowLoopback: state.allowLoopback,
            fetchImpl: state.customFetchImpl ?? (fetchImpl !== fetch ? fetchImpl : undefined),
            lookup: state.lookup,
            responseTimeoutMs: PROXY_REQUEST_TIMEOUT_MS,
          },
        );
      } catch (err) {
        if (upstreamAbort.signal.aborted || res.writableEnded) return;
        res.statusCode = 502;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "upstream_unavailable",
              message: err instanceof Error ? err.message : "Failed to reach inference upstream",
            },
          }),
        );
        return;
      }

      if (upstream.status === 402 || upstream.status === 403 || upstream.status === 429) {
        const text = await upstream.text().catch(() => "");
        if (looksLikeTrialLimitExhausted(upstream.status, text)) {
          await pluginProxy.notifyPluginExhaustedAndBroadcast(db, {
            companyId: tokenRecord.companyId,
            agentId: tokenRecord.agentId,
            runId: tokenRecord.runId,
            reason: `openrouter_http_${upstream.status}`,
            statusCode: upstream.status,
            pluginKey: activePluginKey,
            fallbackMarkExhausted: tokenRecord.pluginMarkExhausted,
          });
          res.statusCode = 402;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
                message: "You need to connect a model provider to continue.",
              },
            }),
          );
          return;
        }
        res.statusCode = upstream.status;
        res.setHeader("content-type", upstream.headers.get("content-type") ?? "application/json");
        res.end(text);
        return;
      }

      res.statusCode = upstream.status;
      const contentType = upstream.headers.get("content-type");
      if (contentType) res.setHeader("content-type", contentType);
      res.setHeader("cache-control", "no-store");

      if (upstream.body) {
        try {
          const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream);
          await pipelineToResponse(nodeStream, res);
        } catch (err) {
          if (!upstreamAbort.signal.aborted && !res.writableEnded) {
            throw err;
          }
        }
      } else {
        res.end(await upstream.text());
      }
    } finally {
      res.off("close", onClientClose);
    }
  }

  /**
   * Fast check for whether a company is currently eligible to use plugin-backed
   * starter inference for default fast responses. Returns `false` with zero
   * outbound HTTP calls when no authorized `ai.trial.provide` plugin is active.
   */
  async function isCloudTrialFastResponseEligible(
    db: Db,
    companyId: string,
    options: {
      checkHeldIssues?: boolean;
      allowRemoteFetch?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<boolean> {
    const pluginEligible = await pluginProxy.tryCheckPluginFastResponseEligible(db, companyId, options);
    return pluginEligible === true;
  }

  /**
   * Prepares an in-process OpenRouter credential + guarded fetch wrapper for a
   * fast-response acknowledgement via an authorized `ai.trial.provide` plugin.
   * Fails closed with `cloud_trial_disabled` when no plugin is active.
   */
  async function prepareCloudTrialFastResponse(
    db: Db,
    input: {
      companyId: string;
      agentId?: string | null;
      requestId: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<PreparedCloudTrialFastResponse> {
    await assertCompanyAiBillingPolicyAllowsConnection(
      db,
      input.companyId,
      { method: "api_key", provider: "openrouter" },
      { forRunAdmission: true },
    );

    const pluginFastResponse = await pluginProxy.tryPreparePluginFastResponse(db, input);
    if (pluginFastResponse) return pluginFastResponse;

    throw unprocessable("Cloud starter inference is not enabled on this instance.", {
      code: "cloud_trial_disabled",
    });
  }

  return {
    prepareCloudTrialRuntime,
    isCloudTrialFastResponseEligible,
    prepareCloudTrialFastResponse,
    resolveFastResponseModel: pluginProxy.resolveFastResponseModel,
    getFastResponseModel: pluginProxy.getCachedFastResponseModel,
    getCachedUpstreamBaseUrl: pluginProxy.getCachedUpstreamBaseUrl,
    getCachedDefaultModel: pluginProxy.getCachedDefaultModel,
    getCachedMigrationTargetModels: pluginProxy.getCachedMigrationTargetModels,
    recordPluginFastResponseModelFromStatus: pluginProxy.recordFastResponseModelFromStatus,
    getPluginExhaustionEpoch: pluginProxy.getPluginExhaustionEpoch,
    syncPluginStatusState: pluginProxy.syncPluginStatusState,
    isCompanyExhausted: pluginProxy.isCompanyExhausted,
    isCompanyRequiresModelForWork: pluginProxy.isCompanyRequiresModelForWork,
    proxyOpenRouterRequest,
    revokeAgentTokens,
    clearCompanyTokens,
    clearPluginExhausted: pluginProxy.clearPluginExhausted,
    markCompanyPluginExhausted: pluginProxy.markCompanyPluginExhausted,
    clearTokens: () => {
      activeRunTokens.clear();
      revokedAgents.clear();
      pluginProxy.clearAll();
    },
  };
}
