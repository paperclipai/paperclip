import type { AdapterModel } from "@paperclipai/adapter-utils";
import { HttpError } from "../errors.js";
import { classifyRemoteConnectionError } from "./remote-connection-failure.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

const CATALOG_URL = "https://inference.boundless.network/api/catalog";
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_FRESH_TTL_MS = 10 * 60_000;
const CATALOG_STALE_WHILE_REVALIDATE_MS = 24 * 60 * 60_000;
const BACKGROUND_RETRY_BACKOFF_MS = 30_000;
const CATALOG_UNAVAILABLE = "Could not load Boundless models. Retry or enter a model ID manually.";

let cached: {
  freshUntil: number;
  staleUntil: number;
  models: AdapterModel[];
  contextTokensById: Map<string, number>;
} | undefined;
let pending: Promise<AdapterModel[]> | undefined;
let backgroundRetryAfter = 0;

// Local provenance: only errors this module created for an actual outage of
// the public catalog (its own deadline, a classified transport failure, or a
// rate-limit/server status). They affect crash reporting only.
const unavailable = new WeakSet<Error>();

function catalogUnavailable(): HttpError {
  const error = new HttpError(503, CATALOG_UNAVAILABLE, { code: "boundless_catalog_unavailable" });
  unavailable.add(error);
  return error;
}

/** The public Boundless catalog was unreachable; this is not a Paperclip fault. */
export function isBoundlessCatalogUnavailable(error: unknown): boolean {
  return error instanceof HttpError && unavailable.has(error);
}

/** Map a failure of the outbound catalog request; rethrow anything else unchanged. */
function requestFailure(error: unknown, signal: AbortSignal): unknown {
  return signal.aborted || classifyRemoteConnectionError(error) ? catalogUnavailable() : error;
}

export function resetBoundlessModelsCacheForTest(): void {
  cached = undefined;
  pending = undefined;
  backgroundRetryAfter = 0;
}

function isHarnessCatalogModel(model: {
  id?: unknown;
  name?: unknown;
  serving?: unknown;
  supports?: unknown;
  access?: unknown;
  contextTokens?: unknown;
}): model is { id: string; name?: unknown; access?: unknown; contextTokens?: unknown } {
  if (typeof model.id !== "string" || !model.id.includes("/")) return false;
  if (model.serving === false) return false;
  // Boundless System One models (such as Laya) omit tool-use and cannot act as a harness model.
  if (Array.isArray(model.supports) && !model.supports.includes("tool-use")) return false;
  return true;
}

function startCatalogFetch(): Promise<AdapterModel[]> {
  if (pending) return pending;
  const request = (async () => {
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    let body: {
      data?: Array<{
        id?: unknown;
        name?: unknown;
        serving?: unknown;
        supports?: unknown;
        access?: unknown;
        contextTokens?: unknown;
      }>;
    };
    try {
      const response = await fetch(CATALOG_URL, { redirect: "error", signal });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 408 || response.status === 429 || response.status >= 500) {
          throw catalogUnavailable();
        }
        throw new HttpError(502, CATALOG_UNAVAILABLE, {
          code: "boundless_catalog_error",
          status: response.status,
        });
      }
      body = (await response.json()) as typeof body;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw requestFailure(error, signal);
    }
    if (!Array.isArray(body.data)) {
      throw new Error("Boundless returned an invalid model catalog.");
    }
    const contextTokensById = new Map<string, number>();
    const models = body.data.flatMap((model) => {
      if (!isHarnessCatalogModel(model)) return [];
      if (typeof model.contextTokens === "number" && Number.isInteger(model.contextTokens) && model.contextTokens >= 1024) {
        contextTokensById.set(model.id, model.contextTokens);
      }
      const access = typeof model.access === "string" && model.access.trim() ? model.access.trim() : undefined;
      return [{
        id: model.id,
        label: typeof model.name === "string" && model.name.trim() ? model.name : model.id,
        ...(access ? { access } : {}),
      }];
    });
    const now = Date.now();
    cached = {
      freshUntil: now + CATALOG_FRESH_TTL_MS,
      staleUntil: now + CATALOG_FRESH_TTL_MS + CATALOG_STALE_WHILE_REVALIDATE_MS,
      models,
      contextTokensById,
    };
    backgroundRetryAfter = 0;
    return models;
  })().finally(() => {
    if (pending === request) pending = undefined;
  });
  pending = request;
  return request;
}

function startBackgroundRefresh(now: number): void {
  if (pending || now < backgroundRetryAfter || isIdleTaskDrainActive()) return;
  void trackIdleWork(
    startCatalogFetch().catch(() => {
      backgroundRetryAfter = Date.now() + BACKGROUND_RETRY_BACKOFF_MS;
    }),
  );
}

/** Boundless's public catalog does not require access to anyone's credentials. */
export async function listBoundlessModels(refresh = false): Promise<AdapterModel[]> {
  const now = Date.now();
  if (!refresh && cached) {
    if (cached.freshUntil > now) return cached.models;
    if (cached.staleUntil > now) {
      startBackgroundRefresh(now);
      return cached.models;
    }
  }
  return startCatalogFetch();
}

/**
 * Opportunistically warm a cold or stale Boundless catalog in the background
 * without blocking the caller. Respects idle drain, in-flight coalescing, and
 * failure backoff.
 */
export function warmBoundlessModelsCache(): void {
  const now = Date.now();
  if (cached && cached.freshUntil > now) return;
  startBackgroundRefresh(now);
}

export function getCachedBoundlessModelContextTokens(modelId: string): number | undefined {
  const normalized = modelId.startsWith("paperclip/") ? modelId.slice("paperclip/".length) : modelId;
  if (!normalized) return undefined;
  if (!cached) {
    warmBoundlessModelsCache();
    return undefined;
  }
  const now = Date.now();
  if (cached.freshUntil <= now) startBackgroundRefresh(now);
  return cached.contextTokensById.get(normalized);
}

export async function resolveBoundlessModelLimits(
  modelId: string,
  options?: { timeoutMs?: number },
): Promise<{ contextWindow: number } | undefined> {
  const normalized = modelId.startsWith("paperclip/") ? modelId.slice("paperclip/".length) : modelId;
  if (!normalized) return undefined;
  const cachedTokens = getCachedBoundlessModelContextTokens(normalized);
  if (cachedTokens !== undefined) return { contextWindow: cachedTokens };
  const timeoutMs = options?.timeoutMs ?? 3_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      listBoundlessModels().catch(() => []),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const resolved = cached?.contextTokensById.get(normalized);
  return resolved !== undefined ? { contextWindow: resolved } : undefined;
}
