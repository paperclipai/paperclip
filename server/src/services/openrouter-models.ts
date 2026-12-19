import type { AdapterModel } from "@paperclipai/adapter-utils";
import { HttpError } from "../errors.js";
import { classifyRemoteConnectionError } from "./remote-connection-failure.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

const CATALOG_URL = "https://openrouter.ai/api/v1/models?sort=most-popular";
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_FRESH_TTL_MS = 10 * 60_000;
const CATALOG_STALE_WHILE_REVALIDATE_MS = 24 * 60 * 60_000;
const BACKGROUND_RETRY_BACKOFF_MS = 30_000;
const CATALOG_UNAVAILABLE = "Could not load OpenRouter models. Retry or enter a model ID manually.";

let cached: { freshUntil: number; staleUntil: number; models: AdapterModel[] } | undefined;
let pending: Promise<AdapterModel[]> | undefined;
let backgroundRetryAfter = 0;

// Local provenance: only errors this module created for an actual outage of
// the public catalog (its own deadline, a classified transport failure, or a
// rate-limit/server status). They affect crash reporting only.
const unavailable = new WeakSet<Error>();

function catalogUnavailable(): HttpError {
  const error = new HttpError(503, CATALOG_UNAVAILABLE, { code: "openrouter_catalog_unavailable" });
  unavailable.add(error);
  return error;
}

/** The public OpenRouter catalog was unreachable; this is not a Paperclip fault. */
export function isOpenRouterCatalogUnavailable(error: unknown): boolean {
  return error instanceof HttpError && unavailable.has(error);
}

/** Map a failure of the outbound catalog request; rethrow anything else unchanged. */
function requestFailure(error: unknown, signal: AbortSignal): unknown {
  return signal.aborted || classifyRemoteConnectionError(error) ? catalogUnavailable() : error;
}

export function resetOpenRouterModelsCacheForTest(): void {
  cached = undefined;
  pending = undefined;
  backgroundRetryAfter = 0;
}

function startCatalogFetch(): Promise<AdapterModel[]> {
  if (pending) return pending;
  const request = (async () => {
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    let body: { data?: Array<{ id?: unknown; name?: unknown }> };
    try {
      const response = await fetch(CATALOG_URL, { signal });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 408 || response.status === 429 || response.status >= 500) throw catalogUnavailable();
        throw new HttpError(502, CATALOG_UNAVAILABLE, { code: "openrouter_catalog_error", status: response.status });
      }
      body = await response.json() as typeof body;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw requestFailure(error, signal);
    }
    if (!Array.isArray(body.data)) throw new Error("OpenRouter returned an invalid model catalog.");
    const models = body.data.flatMap(model => typeof model.id === "string" && model.id.includes("/")
      ? [{ id: `openrouter/${model.id}`, label: typeof model.name === "string" ? model.name : model.id }]
      : []);
    const now = Date.now();
    cached = {
      freshUntil: now + CATALOG_FRESH_TTL_MS,
      staleUntil: now + CATALOG_FRESH_TTL_MS + CATALOG_STALE_WHILE_REVALIDATE_MS,
      models,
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

/** OpenRouter's public catalog does not require access to anyone's credentials. */
export async function listOpenRouterModels(refresh = false): Promise<AdapterModel[]> {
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
 * Opportunistically warm a cold or stale OpenRouter catalog in the background
 * without blocking the caller. Respects idle drain, in-flight coalescing, and
 * failure backoff.
 */
export function warmOpenRouterModelsCache(): void {
  const now = Date.now();
  if (cached && cached.freshUntil > now) return;
  startBackgroundRefresh(now);
}
