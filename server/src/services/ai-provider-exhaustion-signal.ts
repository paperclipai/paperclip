import {
  aiProviderCatalogResultSchema,
  type AiProviderCatalogResult,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { isLoopbackHost } from "../url-utils.js";
import { invalidateAiProviderCatalogCache } from "./ai-provider-catalog-cache.js";
import { CloudTrialExhaustedError } from "./cloud-trial-key-store.js";
import { publishLiveEvent } from "./live-events.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const MANAGED_AI_BUDGET_EXHAUSTED_PATTERN =
  /managed_ai_budget_exhausted|budget_exceeded|budget_exhausted|starter credit has been used up/i;

const SINGLE_CATALOG_TIMEOUT_MS = 5_000;

export function isManagedAiBudgetExhaustedMessage(message: string | null | undefined): boolean {
  return typeof message === "string" && MANAGED_AI_BUDGET_EXHAUSTED_PATTERN.test(message);
}

export function throwManagedAiBudgetExhausted(input: {
  companyId: string;
  agentId: string;
  message: string;
}): never {
  publishLiveEvent({
    companyId: input.companyId,
    type: "cloud_trial.status.updated",
    payload: {
      status: "exhausted",
      gateReason: "exhausted",
      llmBlocked: true,
      heldIssueCount: 0,
    },
  });
  throw new CloudTrialExhaustedError(input.message, {
    companyId: input.companyId,
    agentId: input.agentId,
    gateReason: "exhausted",
  });
}

/**
 * Fetches the authenticated live catalog for a single AI provider plugin worker
 * without touching any other installed plugin or creating managed connections.
 */
export function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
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

export async function readSingleAiProviderPluginCatalog(
  workerManager: PluginWorkerManager,
  pluginId: string,
  timeoutMs = SINGLE_CATALOG_TIMEOUT_MS,
): Promise<AiProviderCatalogResult | null> {
  if (!workerManager.isRunning(pluginId)) return null;
  invalidateAiProviderCatalogCache(workerManager, pluginId);
  try {
    const raw = await withRpcTimeout(
      workerManager.call(pluginId, "getAiProviderCatalog", {}),
      timeoutMs,
      "Timed out reading AI provider catalog",
    );
    const parsed = aiProviderCatalogResultSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
