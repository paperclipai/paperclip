import type { AdapterModel } from "@paperclipai/adapter-utils";
import { HttpError } from "../errors.js";
import { classifyRemoteConnectionError } from "./remote-connection-failure.js";

/** Boundless's published catalog and rate card. It needs no credential. */
const CATALOG_URL = "https://inference.boundless.network/api/catalog";
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_UNAVAILABLE = "Could not load Boundless models. Retry or enter a model ID manually.";

let cached: { until: number; models: AdapterModel[] } | undefined;
let pending: Promise<AdapterModel[]> | undefined;

type CatalogEntry = {
  id?: unknown;
  name?: unknown;
  serving?: unknown;
  supports?: unknown;
  access?: unknown;
  retiresAt?: unknown;
  contextTokens?: unknown;
};

function usd(value: number): string {
  return `$${value.toFixed(value < 1 ? 3 : 2).replace(/0+$/, "").replace(/\.$/, "")}`;
}

/**
 * Agents need tool calling, so only serving tool-capable models are offered.
 * Access-by-application models and models with a published retirement are
 * left out, as Boundless's own setup does; manual model entry still works.
 */
export function boundlessCatalogModels(body: unknown, now = Date.now()): AdapterModel[] {
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new Error("Boundless returned an invalid model catalog.");
  return (data as Array<CatalogEntry & Record<string, unknown>>).flatMap((model) => {
    if (typeof model.id !== "string" || !model.id.includes("/") || model.serving !== true) return [];
    if (!Array.isArray(model.supports) || !model.supports.includes("tool-use")) return [];
    if (model.access === "apply") return [];
    if (typeof model.retiresAt === "string") return [];
    const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id;
    const details: string[] = [];
    if (typeof model.contextTokens === "number" && model.contextTokens > 0)
      details.push(`${Math.round(model.contextTokens / 1024)}K context`);
    const input = model.inputPerMillionTokens, output = model.outputPerMillionTokens;
    if (typeof input === "number" && typeof output === "number")
      details.push(`${usd(input)}/${usd(output)} per M tokens`);
    return [{ id: model.id, label: details.length ? `${name} · ${details.join(" · ")}` : name }];
  });
}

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

/** Model IDs are upstream IDs; the harness projection adds any transport prefix. */
export async function listBoundlessModels(refresh = false, request: typeof fetch = fetch): Promise<AdapterModel[]> {
  if (!refresh && cached && cached.until > Date.now()) return cached.models;
  if (pending) return pending;
  pending = (async () => {
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    let body: unknown;
    try {
      const response = await request(CATALOG_URL, { signal, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 408 || response.status === 429 || response.status >= 500) throw catalogUnavailable();
        throw new HttpError(502, CATALOG_UNAVAILABLE, { code: "boundless_catalog_error", status: response.status });
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw signal.aborted || classifyRemoteConnectionError(error) ? catalogUnavailable() : error;
    }
    const models = boundlessCatalogModels(body);
    cached = { until: Date.now() + 60_000, models };
    return models;
  })();
  try { return await pending; } finally { pending = undefined; }
}

/** Test-only reset of the process cache. */
export function resetBoundlessModelCacheForTests() {
  cached = undefined;
  pending = undefined;
}
