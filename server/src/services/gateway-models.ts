import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { AdapterModel } from "@paperclipai/adapter-utils";
import { describePricing, parseUnitPrice } from "./model-catalog-format.js";

const CATALOG_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 60_000;
const FAILURE_TTL_MS = 30_000;

type CatalogEntry = {
  id?: unknown;
  name?: unknown;
  display_name?: unknown;
  model_info?: {
    max_input_tokens?: unknown;
    max_tokens?: unknown;
    input_cost_per_token?: unknown;
    output_cost_per_token?: unknown;
  };
};

const cache = new Map<string, { until: number; models: AdapterModel[] | null }>();

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function providerLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "gateway";
  }
}

function authHeaders(auth: "bearer" | "api_key" | "none", apiKey: string | null): Record<string, string> {
  if (auth === "none" || !apiKey) return {};
  return auth === "api_key" ? { "x-api-key": apiKey } : { authorization: `Bearer ${apiKey}` };
}

function parseTarget(baseUrl: string): URL | null {
  try {
    return new URL(baseUrl);
  } catch {
    return null;
  }
}

/** A loopback endpoint is the supported case: a model server on this host. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost")
    || host === "::1" || /^127\./.test(host);
}

function isPrivateAddress(address: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (v4) {
    const first = Number(v4[1]);
    const second = Number(v4[2]);
    if (first === 0 || first === 10 || first === 127) return true;
    if (first === 169 && second === 254) return true;
    if (first === 172 && second >= 16 && second <= 31) return true;
    if (first === 192 && second === 168) return true;
    if (first === 100 && second >= 64 && second <= 127) return true;
    return false;
  }
  const v6 = address.toLowerCase();
  if (v6 === "::" || v6 === "::1") return true;
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

/**
 * The connection base URL is member-controlled, so the catalog fetch must not
 * become a way to reach the host network. Loopback is allowed because a local
 * model server is a supported connection; every other destination must be
 * public, and a redirect is never followed.
 */
async function isAllowedDestination(target: URL, signal: AbortSignal): Promise<boolean> {
  if (isLoopbackHost(target.hostname)) return true;
  if (target.protocol !== "https:") return false;
  const resolved = lookup(target.hostname, { all: true, verbatim: true });
  resolved.catch(() => {});
  try {
    const addresses = await Promise.race([
      resolved,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new Error("catalog deadline reached"));
        signal.addEventListener("abort", () => reject(new Error("catalog deadline reached")), { once: true });
      }),
    ]);
    return addresses.length > 0 && addresses.every((entry) => !isPrivateAddress(entry.address));
  } catch {
    return false;
  }
}

function catalogEntries(body: unknown): CatalogEntry[] | null {
  if (Array.isArray(body)) return body as CatalogEntry[];
  if (body && typeof body === "object") {
    const record = body as { data?: unknown; models?: unknown };
    if (Array.isArray(record.data)) return record.data as CatalogEntry[];
    if (Array.isArray(record.models)) return record.models as CatalogEntry[];
  }
  return null;
}

export async function listGatewayModels(input: {
  baseUrl: string;
  auth?: "bearer" | "api_key" | "none";
  apiKey?: string | null;
  /** Test seam: the whole lookup, including name resolution, shares this deadline. */
  timeoutMs?: number;
}): Promise<AdapterModel[] | null> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!baseUrl) return null;
  const auth = input.auth ?? "bearer";
  const apiKey = input.apiKey ?? null;
  const credential = apiKey ? createHash("sha256").update(apiKey).digest("hex") : "";
  const key = `${baseUrl}\u0000${auth}\u0000${credential}`;
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.models;
  const remember = (models: AdapterModel[] | null) => {
    cache.set(key, { until: Date.now() + (models ? CACHE_TTL_MS : FAILURE_TTL_MS), models });
    return models;
  };

  const provider = providerLabel(baseUrl);
  const target = parseTarget(baseUrl);
  const signal = AbortSignal.timeout(input.timeoutMs ?? CATALOG_TIMEOUT_MS);
  if (!target || !(await isAllowedDestination(target, signal))) return remember(null);
  let body: unknown;
  try {
    const response = await fetch(`${baseUrl}/models`, {
      signal,
      headers: authHeaders(auth, apiKey),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return remember(null);
    }
    body = await response.json();
  } catch {
    return remember(null);
  }

  const entries = catalogEntries(body);
  if (!entries) return remember(null);
  const models = entries.flatMap(entry => {
    if (typeof entry?.id !== "string" || entry.id.trim() === "") return [];
    const info = entry.model_info ?? {};
    const detail = describePricing({
      inputPerToken: parseUnitPrice(info.input_cost_per_token),
      outputPerToken: parseUnitPrice(info.output_cost_per_token),
      contextWindow: typeof info.max_input_tokens === "number"
        ? info.max_input_tokens
        : typeof info.max_tokens === "number" ? info.max_tokens : null,
    });
    const label = typeof entry.display_name === "string" ? entry.display_name
      : typeof entry.name === "string" ? entry.name : entry.id;
    return [{ id: entry.id.trim(), label, provider, ...(detail ? { detail } : {}) }];
  })
    .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true, sensitivity: "base" }));

  return remember(models);
}

export function clearGatewayModelsCache(baseUrl: string): void {
  const normalized = normalizeBaseUrl(baseUrl);
  for (const key of [...cache.keys()]) if (key.startsWith(`${normalized}\u0000`)) cache.delete(key);
}
