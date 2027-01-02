import { and, asc, eq } from "drizzle-orm";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import {
  aiProviderFastResponseResultSchema,
  aiProviderPluginDescriptorSchema,
  type AiProviderPluginDescriptor,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { isLoopbackHost } from "../url-utils.js";
import type { ManagedConfigEnv } from "./managed-config.js";
import {
  isManagedAutoInstalledPlugin,
  isManagedPluginEnabledForCompany,
} from "./managed-plugin-worker-env.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const FAST_RESPONSE_RPC_TIMEOUT_MS = 1_000;
const FORBIDDEN_FAST_RESPONSE_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
]);

export interface ResolvedPluginFastResponseRuntime {
  pluginKey: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  sponsored: boolean;
  headers?: Record<string, string>;
  expiresAt?: string;
}

export interface ResolveFastResponseRuntimeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AiProviderFastResponseResolverOptions {
  fastResponseTimeoutMs?: number;
  env?: ManagedConfigEnv;
}

export function validatePluginAiBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw unprocessable("The AI provider plugin returned an invalid endpoint URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw unprocessable("The AI provider plugin endpoint URL must not contain credentials, query parameters, or fragments.");
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw unprocessable("The AI provider plugin endpoint URL must use HTTPS (or loopback HTTP for local development).");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function parseAiProviderManifestDescriptor(manifest: {
  capabilities?: readonly string[];
  aiProvider?: unknown;
} | null | undefined): AiProviderPluginDescriptor | null {
  if (!manifest?.capabilities?.includes("ai.providers.provide") || !manifest.aiProvider) {
    return null;
  }
  const parsed = aiProviderPluginDescriptorSchema.safeParse(manifest.aiProvider);
  return parsed.success ? parsed.data : null;
}

export function validateFastResponseHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | null | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  const validator = new Headers();
  for (const [rawKey, value] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || /[\r\n:]/.test(key) || FORBIDDEN_FAST_RESPONSE_HEADERS.has(key.toLowerCase())) {
      return null;
    }
    if (typeof value !== "string" || /[\r\n]/.test(value)) {
      return null;
    }
    try {
      validator.set(key, value);
    } catch {
      return null;
    }
    normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function isFastResponseExpiresAtValid(
  expiresAt: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!expiresAt) return true;
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export function createAiProviderFastResponseResolver(
  db: Db,
  workerManager: PluginWorkerManager | undefined,
  options?: AiProviderFastResponseResolverOptions,
) {
  const fastResponseTimeoutMs = options?.fastResponseTimeoutMs ?? FAST_RESPONSE_RPC_TIMEOUT_MS;
  const env = options?.env ?? process.env;

  async function listAuthorizedFastResponsePlugins(
    companyId: string,
    pluginKey?: string,
  ): Promise<Array<typeof plugins.$inferSelect>> {
    if (!workerManager || !companyId) return [];
    if (pluginKey !== undefined && !pluginKey) return [];
    const whereClause =
      pluginKey !== undefined
        ? and(eq(plugins.status, "ready"), eq(plugins.pluginKey, pluginKey))
        : eq(plugins.status, "ready");
    const rows = await db
      .select({
        plugin: plugins,
        configId: pluginConfig.id,
        companyEnabled: pluginCompanySettings.enabled,
      })
      .from(plugins)
      .leftJoin(
        pluginConfig,
        and(eq(pluginConfig.pluginId, plugins.id), eq(pluginConfig.companyId, companyId)),
      )
      .leftJoin(
        pluginCompanySettings,
        and(
          eq(pluginCompanySettings.pluginId, plugins.id),
          eq(pluginCompanySettings.companyId, companyId),
        ),
      )
      .where(whereClause)
      .orderBy(asc(plugins.pluginKey));

    return rows
      .filter(({ plugin, configId, companyEnabled }) => {
        if (companyEnabled === false) return false;
        if (!parseAiProviderManifestDescriptor(plugin.manifestJson)) return false;
        if (!workerManager.isRunning(plugin.id)) return false;
        const worker = workerManager.getWorker?.(plugin.id);
        if (!worker?.supportedMethods?.includes("resolveFastResponseRuntime")) return false;
        if (configId !== null) return true;
        return isManagedPluginEnabledForCompany(plugin.pluginKey, companyId, env);
      })
      .map(({ plugin }) => plugin);
  }

  async function hasFastResponseRuntimeProvider(
    companyId: string,
    pluginKey?: string,
  ): Promise<boolean> {
    if (!workerManager || !companyId) return false;
    try {
      const authorized = await listAuthorizedFastResponsePlugins(companyId, pluginKey);
      return authorized.length > 0;
    } catch {
      return false;
    }
  }

  async function resolveFastResponseRuntime(
    companyId: string,
    resolveOptions?: ResolveFastResponseRuntimeOptions,
  ): Promise<ResolvedPluginFastResponseRuntime | null> {
    if (!workerManager || !companyId) return null;
    if (resolveOptions?.signal?.aborted) return null;
    const rawBudgetMs =
      resolveOptions?.timeoutMs !== undefined
        ? Math.min(fastResponseTimeoutMs, resolveOptions.timeoutMs)
        : fastResponseTimeoutMs;
    if (!Number.isFinite(rawBudgetMs) || rawBudgetMs <= 0) return null;

    const deadlineAt = Date.now() + rawBudgetMs;
    let candidates: Array<typeof plugins.$inferSelect>;
    try {
      candidates = await listAuthorizedFastResponsePlugins(companyId);
    } catch (error) {
      logger.debug(
        { companyId, err: error instanceof Error ? error.message : String(error) },
        "Failed to list AI provider plugins for fast-response runtime resolution",
      );
      return null;
    }
    if (candidates.length === 0) return null;

    const remainingBudgetMs = deadlineAt - Date.now();
    if (remainingBudgetMs <= 0 || resolveOptions?.signal?.aborted) return null;

    async function resolvePluginCandidate(
      plugin: typeof plugins.$inferSelect,
    ): Promise<ResolvedPluginFastResponseRuntime | null> {
      let raw: unknown;
      try {
        raw = await workerManager!.call(
          plugin.id,
          "resolveFastResponseRuntime",
          {
            companyId,
            purpose: "fast_response",
          },
          remainingBudgetMs,
        );
      } catch (error) {
        logger.debug(
          { companyId, pluginKey: plugin.pluginKey, err: error instanceof Error ? error.message : String(error) },
          "AI provider plugin fast-response runtime resolution failed; skipping plugin",
        );
        return null;
      }

      if (raw == null) return null;
      const parsed = aiProviderFastResponseResultSchema.safeParse(raw);
      if (!parsed.success) {
        logger.warn(
          { companyId, pluginKey: plugin.pluginKey },
          "AI provider plugin returned an invalid fast-response runtime payload",
        );
        return null;
      }

      let baseUrl: string;
      try {
        baseUrl = validatePluginAiBaseUrl(parsed.data.baseUrl);
      } catch (error) {
        logger.warn(
          { companyId, pluginKey: plugin.pluginKey, err: error instanceof Error ? error.message : String(error) },
          "AI provider plugin returned an invalid fast-response baseUrl",
        );
        return null;
      }

      if (!isFastResponseExpiresAtValid(parsed.data.expiresAt)) {
        logger.debug(
          { companyId, pluginKey: plugin.pluginKey },
          "AI provider plugin returned an expired fast-response runtime",
        );
        return null;
      }

      const headers = validateFastResponseHeaders(parsed.data.headers);
      if (headers === null) {
        logger.warn(
          { companyId, pluginKey: plugin.pluginKey },
          "AI provider plugin returned invalid fast-response headers",
        );
        return null;
      }

      const allowSponsored = isManagedAutoInstalledPlugin(plugin.pluginKey, env);
      return {
        pluginKey: plugin.pluginKey,
        baseUrl,
        apiKey: parsed.data.apiKey,
        model: parsed.data.model,
        sponsored: parsed.data.sponsored === true && allowSponsored,
        ...(headers ? { headers } : {}),
        ...(parsed.data.expiresAt ? { expiresAt: parsed.data.expiresAt } : {}),
      };
    }

    return await new Promise<ResolvedPluginFastResponseRuntime | null>((resolvePromise) => {
      const results: Array<ResolvedPluginFastResponseRuntime | null | undefined> =
        new Array(candidates.length).fill(undefined);
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (value: ResolvedPluginFastResponseRuntime | null) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolveOptions?.signal?.removeEventListener("abort", onAbort);
        resolvePromise(value);
      };

      const pickBestAvailable = (): ResolvedPluginFastResponseRuntime | null => {
        const nowMs = Date.now();
        for (const result of results) {
          if (result && isFastResponseExpiresAtValid(result.expiresAt, nowMs)) {
            return result;
          }
        }
        return null;
      };

      const tryResolveEarly = () => {
        const nowMs = Date.now();
        for (let i = 0; i < results.length; i += 1) {
          const result = results[i];
          if (result === undefined) {
            return;
          }
          if (result !== null) {
            if (isFastResponseExpiresAtValid(result.expiresAt, nowMs)) {
              finish(result);
              return;
            }
            results[i] = null;
          }
        }
        finish(null);
      };

      const onAbort = () => {
        finish(null);
      };

      if (resolveOptions?.signal) {
        if (resolveOptions.signal.aborted) {
          finish(null);
          return;
        }
        resolveOptions.signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        logger.debug(
          { companyId, timeoutMs: remainingBudgetMs, candidateCount: candidates.length },
          "Timed out resolving AI provider fast-response runtime within budget",
        );
        finish(pickBestAvailable());
      }, remainingBudgetMs);

      for (let i = 0; i < candidates.length; i += 1) {
        const plugin = candidates[i]!;
        void resolvePluginCandidate(plugin).then(
          (resolved) => {
            results[i] = resolved;
            if (!done) tryResolveEarly();
          },
          () => {
            results[i] = null;
            if (!done) tryResolveEarly();
          },
        );
      }
    });
  }

  return {
    hasFastResponseRuntimeProvider,
    resolveFastResponseRuntime,
  };
}
