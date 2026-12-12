import { createHash } from "node:crypto";
import type { AdapterModel, AdapterModelDiscoveryContext } from "@paperclipai/adapter-utils";
import { models as DIRECT_MODELS } from "../index.js";
import { sortClaudeModels } from "./model-order.js";

const ANTHROPIC_MODELS_ENDPOINT = "/v1/models";
const ANTHROPIC_MODELS_TIMEOUT_MS = 5000;
const ANTHROPIC_MODELS_CACHE_TTL_MS = 60_000;
const ANTHROPIC_API_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const MODELS_CACHE_MAX_ENTRIES = 32;

/**
 * AWS Bedrock model IDs — region-qualified identifiers required by the Bedrock API. Listed in
 * the order the picker shows them (see model-order.ts): newest release of each family first,
 * then older releases grouped by family.
 */
const BEDROCK_MODELS: AdapterModel[] = [
  // Anthropic documents Fable 5.2 on Bedrock only by its global inference profile ID.
  { id: "global.anthropic.claude-fable-5-2", label: "Bedrock Fable 5.2" },
  // Fable 5.1's documented geo inference ID carries no -v1 suffix, unlike earlier entries.
  { id: "us.anthropic.claude-fable-5-1", label: "Bedrock Fable 5.1" },
  { id: "us.anthropic.claude-opus-5-5", label: "Bedrock Opus 5.5" },
  // Sonnet 5.5's documented Bedrock ID is dateless, like Fable 5.1 and Opus 5.5.
  { id: "us.anthropic.claude-sonnet-5-5", label: "Bedrock Sonnet 5.5" },
  { id: "us.anthropic.claude-haiku-5-5", label: "Bedrock Haiku 5.5" },
  { id: "us.anthropic.claude-fable-5", label: "Bedrock Fable 5" },
  { id: "us.anthropic.claude-opus-5", label: "Bedrock Opus 5" },
  { id: "us.anthropic.claude-opus-4-8", label: "Bedrock Opus 4.8" },
  { id: "us.anthropic.claude-opus-4-7", label: "Bedrock Opus 4.7" },
  { id: "us.anthropic.claude-opus-4-6-v1", label: "Bedrock Opus 4.6" },
  { id: "us.anthropic.claude-sonnet-5", label: "Bedrock Sonnet 5" },
  { id: "us.anthropic.claude-sonnet-4-6", label: "Bedrock Sonnet 4.6" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v2:0", label: "Bedrock Sonnet 4.5" },
  { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", label: "Bedrock Haiku 4.5" },
];

type DiscoveryEnv = Record<string, string | undefined>;

const cache = new Map<string, { expiresAt: number; models: AdapterModel[] }>();

function cacheModels(key: string, expiresAt: number, models: AdapterModel[], now: number): void {
  for (const [existingKey, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(existingKey);
  }
  cache.delete(key);
  cache.set(key, { expiresAt, models });
  while (cache.size > MODELS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

function isAgentScoped(ctx?: AdapterModelDiscoveryContext): boolean {
  return ctx?.env !== undefined && Object.keys(ctx.env).length > 0;
}

function discoveryEnv(ctx?: AdapterModelDiscoveryContext): DiscoveryEnv {
  return isAgentScoped(ctx) ? ctx!.env! : process.env;
}

function isBedrockEnv(env: DiscoveryEnv): boolean {
  return (
    env.CLAUDE_CODE_USE_BEDROCK === "1" ||
    env.CLAUDE_CODE_USE_BEDROCK === "true" ||
    (typeof env.ANTHROPIC_BEDROCK_BASE_URL === "string" && env.ANTHROPIC_BEDROCK_BASE_URL.trim().length > 0)
  );
}

function fingerprint(apiKey: string): string {
  const digest = createHash("sha256").update(apiKey).digest("base64url").slice(0, 16);
  return `${apiKey.length}:${digest}`;
}

function dedupeModels(models: AdapterModel[]): AdapterModel[] {
  const seen = new Set<string>();
  const deduped: AdapterModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({ id, label: model.label.trim() || id });
  }
  return deduped;
}

function mergedWithFallback(models: AdapterModel[]): AdapterModel[] {
  // The Anthropic API returns models in its own order; the picker shows the curated one.
  return sortClaudeModels(dedupeModels([
    ...models,
    ...DIRECT_MODELS,
  ]));
}

type AnthropicCredential = { value: string; scheme: "api-key" | "bearer" };

function resolveAnthropicCredential(env: DiscoveryEnv): AnthropicCredential | null {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (apiKey && apiKey.length > 0) return { value: apiKey, scheme: "api-key" };
  const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim();
  return authToken && authToken.length > 0 ? { value: authToken, scheme: "bearer" } : null;
}

export function canDiscoverClaudeModels(): boolean {
  return !isBedrockEnv(process.env) && resolveAnthropicCredential(process.env) !== null;
}

function resolveAnthropicBaseUrl(env: DiscoveryEnv): string {
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
  return baseUrl && baseUrl.length > 0 ? baseUrl.replace(/\/+$/, "") : DEFAULT_ANTHROPIC_BASE_URL;
}

function isCustomGateway(baseUrl: string): boolean {
  return baseUrl !== DEFAULT_ANTHROPIC_BASE_URL;
}

function isAddressableEndpoint(baseUrl: string): boolean {
  let endpoint: URL;
  try {
    endpoint = new URL(baseUrl);
  } catch {
    return false;
  }
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") return false;
  return endpoint.username === "" && endpoint.password === "";
}

function redactEndpoint(baseUrl: string): string {
  try {
    const endpoint = new URL(baseUrl);
    return `${endpoint.protocol}//${endpoint.host}`;
  } catch {
    return "<unparseable>";
  }
}

function readModelEntries(payload: unknown): AdapterModel[] {
  const data = Array.isArray((payload as { data?: unknown })?.data) ? (payload as { data: unknown[] }).data : [];
  const models: AdapterModel[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { id?: unknown; display_name?: unknown; owned_by?: unknown };
    if (typeof record.id !== "string" || record.id.trim().length === 0) continue;
    const displayName =
      typeof record.display_name === "string" && record.display_name.trim().length > 0
        ? record.display_name
        : record.id;
    const label =
      displayName === record.id && typeof record.owned_by === "string" && record.owned_by.trim().length > 0
        ? `${record.id} (${record.owned_by.trim()})`
        : displayName;
    models.push({ id: record.id, label });
  }
  return dedupeModels(models);
}

async function fetchModelList(
  url: string,
  headers: Record<string, string>,
  httpFetch: typeof fetch,
): Promise<AdapterModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ANTHROPIC_MODELS_TIMEOUT_MS);
  try {
    const response = await httpFetch(url, { headers, signal: controller.signal });
    if (!response.ok) return [];
    return readModelEntries(await response.json());
  } catch (error) {
    console.warn("[paperclip] Claude model discovery failed", {
      endpoint: redactEndpoint(url),
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function anthropicDialectHeaders(credential: AnthropicCredential): Record<string, string> {
  return credential.scheme === "bearer"
    ? { "anthropic-version": ANTHROPIC_API_VERSION, authorization: `Bearer ${credential.value}` }
    : { "anthropic-version": ANTHROPIC_API_VERSION, "x-api-key": credential.value };
}

async function fetchGatewayModels(
  credential: AnthropicCredential,
  baseUrl: string,
  httpFetch: typeof fetch,
): Promise<AdapterModel[]> {
  const url = `${baseUrl}${ANTHROPIC_MODELS_ENDPOINT}`;
  const fetchAnthropicDialect = () => fetchModelList(url, anthropicDialectHeaders(credential), httpFetch);
  if (!isCustomGateway(baseUrl)) return fetchAnthropicDialect();

  const openaiDialect = await fetchModelList(url, { authorization: `Bearer ${credential.value}` }, httpFetch);
  return openaiDialect.length > 0 ? openaiDialect : await fetchAnthropicDialect();
}

async function loadClaudeModels(
  ctx?: AdapterModelDiscoveryContext,
  options?: { forceRefresh?: boolean },
): Promise<AdapterModel[]> {
  const env = discoveryEnv(ctx);
  if (isBedrockEnv(env)) return sortClaudeModels(dedupeModels(BEDROCK_MODELS));

  const fallback = sortClaudeModels(dedupeModels(DIRECT_MODELS));
  const credential = resolveAnthropicCredential(env);
  if (!credential) return fallback;

  const now = Date.now();
  const baseUrl = resolveAnthropicBaseUrl(env);
  if (!isAddressableEndpoint(baseUrl)) {
    console.warn("[paperclip] Claude model discovery skipped an unusable endpoint", {
      endpoint: redactEndpoint(baseUrl),
    });
    return fallback;
  }
  if (isAgentScoped(ctx) && isCustomGateway(baseUrl) && ctx?.fetch === undefined) {
    console.warn("[paperclip] Claude model discovery needs a guarded fetch for an agent endpoint", {
      endpoint: redactEndpoint(baseUrl),
    });
    return fallback;
  }

  const cacheKey = `${baseUrl}|${credential.scheme}|${fingerprint(credential.value)}`;
  const cached = cache.get(cacheKey);
  if (options?.forceRefresh !== true && cached && cached.expiresAt > now) {
    return cached.models;
  }

  const fetched = await fetchGatewayModels(credential, baseUrl, ctx?.fetch ?? fetch);
  if (fetched.length > 0) {
    const models = isCustomGateway(baseUrl) ? fetched : mergedWithFallback(fetched);
    cacheModels(cacheKey, now + ANTHROPIC_MODELS_CACHE_TTL_MS, models, now);
    return models;
  }

  if (cached && cached.models.length > 0) return cached.models;

  return fallback;
}

/**
 * Return the model list appropriate for the current auth mode.
 * When Bedrock env vars are detected, returns Bedrock-native model IDs;
 * otherwise returns standard Anthropic API model IDs.
 */
export async function listClaudeModels(ctx?: AdapterModelDiscoveryContext): Promise<AdapterModel[]> {
  return loadClaudeModels(ctx);
}

export async function refreshClaudeModels(ctx?: AdapterModelDiscoveryContext): Promise<AdapterModel[]> {
  return loadClaudeModels(ctx, { forceRefresh: true });
}

export function resetClaudeModelsCacheForTests() {
  cache.clear();
}

/** Check whether a model ID is a Bedrock-native identifier (not an Anthropic API short name). */
/** Bedrock model IDs use region-qualified prefixes (e.g. us.anthropic.*, eu.anthropic.*) or ARNs. */
export function isBedrockModelId(model: string): boolean {
  return /^\w+\.anthropic\./.test(model) || model.startsWith("arn:aws:bedrock:");
}
