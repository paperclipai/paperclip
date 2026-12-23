import type { AiProviderRouting } from "@paperclipai/shared";
import {
  getCachedBoundlessModelContextTokens,
  resolveBoundlessModelLimits,
} from "./boundless-models.js";
import {
  getCachedOpenRouterModelLimits,
  resolveOpenRouterModelLimits,
} from "./openrouter-models.js";

export interface OpenCodeModelLimits {
  contextWindow: number;
  outputLimit?: number;
}

const GATEWAY_CACHE_TTL_MS = 10 * 60_000;
const GATEWAY_CACHE_MAX_ENTRIES = 128;
const DEFAULT_GATEWAY_TIMEOUT_MS = 2_000;

const gatewayLimitsCache = new Map<
  string,
  { expiresAt: number; limitsById: Map<string, OpenCodeModelLimits> }
>();

export function resetGatewayModelLimitsCacheForTest(): void {
  gatewayLimitsCache.clear();
}

function validContextWindow(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 1024
    && value <= 100_000_000
    ? value
    : undefined;
}

function validOutputLimit(value: unknown, contextWindow: number): number | undefined {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 256
    && value <= contextWindow
    ? value
    : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function extractEntryLimits(entry: Record<string, unknown>): OpenCodeModelLimits | undefined {
  const limit = record(entry.limit);
  const topProvider = record(entry.top_provider);
  const contextWindow =
    validContextWindow(entry.context_length)
    ?? validContextWindow(entry.context_window)
    ?? validContextWindow(entry.contextTokens)
    ?? validContextWindow(entry.max_model_len)
    ?? validContextWindow(entry.max_context_length)
    ?? validContextWindow(limit.context)
    ?? validContextWindow(topProvider.context_length);
  if (contextWindow === undefined) return undefined;
  const outputLimit =
    validOutputLimit(entry.max_completion_tokens, contextWindow)
    ?? validOutputLimit(entry.max_output_tokens, contextWindow)
    ?? validOutputLimit(entry.outputTokens, contextWindow)
    ?? validOutputLimit(limit.output, contextWindow)
    ?? validOutputLimit(topProvider.max_completion_tokens, contextWindow);
  return outputLimit !== undefined ? { contextWindow, outputLimit } : { contextWindow };
}

function stripProviderPrefix(model: string): string {
  if (model.startsWith("paperclip/")) return model.slice("paperclip/".length);
  if (model.startsWith("openrouter/")) return model.slice("openrouter/".length);
  return model;
}

async function fetchGatewayModelLimits(input: {
  baseUrl: string;
  auth: AiProviderRouting["auth"];
  credential: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<Map<string, OpenCodeModelLimits>> {
  const normalizedBase = input.baseUrl.replace(/\/+$/, "");
  const now = Date.now();
  const cached = gatewayLimitsCache.get(normalizedBase);
  if (cached && cached.expiresAt > now) {
    return cached.limitsById;
  }
  const limitsById = new Map<string, OpenCodeModelLimits>();
  const headers: Record<string, string> = {};
  if (input.auth === "bearer" && input.credential) {
    headers.Authorization = `Bearer ${input.credential}`;
  } else if (input.auth === "api_key" && input.credential) {
    headers["x-api-key"] = input.credential;
  }
  const fetchFn = input.fetchImpl ?? fetch;
  try {
    const response = await fetchFn(`${normalizedBase}/models`, {
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return limitsById;
    }
    const body = await response.json() as unknown;
    const entries = Array.isArray(body)
      ? body
      : Array.isArray(record(body).data)
        ? (record(body).data as unknown[])
        : [];
    for (const raw of entries) {
      const entry = record(raw);
      if (typeof entry.id !== "string" || !entry.id.trim()) continue;
      const limits = extractEntryLimits(entry);
      if (limits) limitsById.set(entry.id.trim(), limits);
    }
    if (gatewayLimitsCache.size >= GATEWAY_CACHE_MAX_ENTRIES) {
      const oldestKey = gatewayLimitsCache.keys().next().value;
      if (oldestKey !== undefined) gatewayLimitsCache.delete(oldestKey);
    }
    gatewayLimitsCache.set(normalizedBase, {
      expiresAt: Date.now() + GATEWAY_CACHE_TTL_MS,
      limitsById,
    });
  } catch {
    return limitsById;
  }
  return limitsById;
}

export async function resolveOpenCodeModelLimits(input: {
  route: AiProviderRouting;
  baseUrl: string;
  credential: string;
  model: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<OpenCodeModelLimits | undefined> {
  if (!input.model) return undefined;
  if (input.route.kind === "boundless") {
    return resolveBoundlessModelLimits(input.model, { timeoutMs: input.timeoutMs });
  }
  if (input.route.kind === "openrouter") {
    return resolveOpenRouterModelLimits(input.model, { timeoutMs: input.timeoutMs });
  }
  const modelId = stripProviderPrefix(input.model);
  if (input.baseUrl) {
    const gatewayLimits = await fetchGatewayModelLimits({
      baseUrl: input.baseUrl,
      auth: input.route.auth,
      credential: input.credential,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
    });
    const matched = gatewayLimits.get(modelId);
    if (matched) return matched;
  }
  const cachedOpenRouter = getCachedOpenRouterModelLimits(modelId);
  if (cachedOpenRouter) return cachedOpenRouter;
  const cachedBoundless = getCachedBoundlessModelContextTokens(modelId);
  if (cachedBoundless !== undefined) return { contextWindow: cachedBoundless };
  return undefined;
}
