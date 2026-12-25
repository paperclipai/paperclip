import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { and, asc, eq, inArray, type SQLWrapper } from "drizzle-orm";
import { pluginCompanySettings, plugins, type Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type HostToWorkerMethodName,
  type HostToWorkerMethods,
  type TrialInferenceAckResult,
  type TrialInferenceCredentialsResult,
  type TrialInferenceGetStatusParams,
  type TrialInferenceMarkExhaustedParams,
  type TrialInferenceOnAgentsMigratedParams,
  type TrialInferenceResolveCredentialsParams,
  type TrialInferenceStatusResult,
  type TrialMigrationModelOption,
} from "@paperclipai/plugin-sdk";
import { inUuidArray, isCanonicalUuid } from "../database-id-filter.js";
import { logger } from "../middleware/logger.js";
import { isLoopbackHost } from "../url-utils.js";
import type { RemoteHttpEndpointLookup } from "./remote-http-endpoint-guard.js";
import { guardedRemoteHttpFetch } from "./remote-http-fetch.js";
import { getManagedInstanceConfig } from "./managed-config.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

export const TRIAL_INFERENCE_CAPABILITY = "ai.trial.provide" as const;
export const TRIAL_INFERENCE_DEFAULT_TIMEOUT_MS = 5_000;
export const TRIAL_INFERENCE_MIN_TIMEOUT_MS = 500;
export const TRIAL_INFERENCE_MAX_TIMEOUT_MS = 15_000;
export const DEFAULT_TRIAL_INFERENCE_UPSTREAM_BASE_URL = "https://openrouter.ai/api/v1" as const;

export interface ValidateTrialInferenceBaseUrlOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit test override to permit loopback HTTP/HTTPS (127.0.0.1 / localhost / [::1]). */
  allowLoopback?: boolean;
}

export interface GuardedTrialInferenceFetchOptions extends ValidateTrialInferenceBaseUrlOptions {
  /** Custom fetch override (e.g. unit test double). When omitted or `globalThis.fetch`, uses DNS-pinned `guardedRemoteHttpFetch`. */
  fetchImpl?: typeof fetch;
  /** Optional DNS lookup override for testing DNS-rebinding / private IP resolution checks. */
  lookup?: RemoteHttpEndpointLookup;
  /** Maximum time in milliseconds to wait for DNS resolution (default 5000ms). */
  dnsTimeoutMs?: number;
  /** Response header & idle body timeout in milliseconds when using pinned transport. */
  responseTimeoutMs?: number;
}

export type TrialInferenceMethodName =
  | "getTrialInferenceStatus"
  | "resolveTrialInferenceCredentials"
  | "markTrialInferenceExhausted"
  | "notifyTrialAgentsMigrated";

export interface AuthorizedTrialInferencePlugin {
  pluginId: string;
  pluginKey: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
  managed: true;
}

export interface ResolveTrialInferencePluginOptions {
  companyId?: string | null;
  pluginKey?: string;
  method?: TrialInferenceMethodName;
  workerManager?: PluginWorkerManager | null;
  env?: NodeJS.ProcessEnv;
  allowLoopback?: boolean;
  timeoutMs?: number;
  now?: () => number;
}

export interface ValidatedTrialInferenceCredentials {
  baseUrl: string;
  upstreamBaseUrl?: string;
  apiKey: string;
  model: string;
  defaultModel?: string;
  expiresAt: string | null;
  headers?: Record<string, string>;
}

export interface TrialInferenceRpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fallbackBaseUrl?: string;
}

export interface TrialInferencePluginClient {
  readonly pluginId: string;
  readonly pluginKey: string;
  readonly processToken: symbol | null;
  getStatus(
    params: TrialInferenceGetStatusParams,
    callOptions?: TrialInferenceRpcCallOptions,
  ): Promise<TrialInferenceStatusResult | null>;
  resolveCredentials(
    params: TrialInferenceResolveCredentialsParams,
    callOptions?: TrialInferenceRpcCallOptions,
  ): Promise<ValidatedTrialInferenceCredentials | null>;
  markExhausted(
    params: TrialInferenceMarkExhaustedParams,
    callOptions?: TrialInferenceRpcCallOptions,
  ): Promise<TrialInferenceAckResult>;
  onAgentsMigrated(
    params: TrialInferenceOnAgentsMigratedParams,
    callOptions?: TrialInferenceRpcCallOptions,
  ): Promise<TrialInferenceAckResult>;
}

type ReadyTrialInferencePluginRow = {
  id: string;
  pluginKey: string;
  manifestJson: PaperclipPluginManifestV1 | null;
};

const FORBIDDEN_TRIAL_UPSTREAM_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
]);

function uuidSetFilter(column: SQLWrapper, ids: readonly string[]) {
  if (ids.length === 1) return eq(column as never, ids[0]!);
  if (ids.every(isCanonicalUuid)) return inUuidArray(column, ids);
  return inArray(column as never, ids as string[]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function clampTrialInferenceTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return TRIAL_INFERENCE_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    TRIAL_INFERENCE_MAX_TIMEOUT_MS,
    Math.max(TRIAL_INFERENCE_MIN_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
}

function hasAnyManagedAutoInstalledPlugin(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const config = getManagedInstanceConfig(env);
    return Boolean(config && config.plugins.autoInstall.length > 0);
  } catch {
    return false;
  }
}

/**
 * Operator-trust check for `ai.trial.provide` plugins.
 * Strictly limited to auto-installed plugins declared in
 * `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall` (fail-closed on any error).
 */
export function isOperatorTrustedTrialInferencePlugin(
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return isManagedAutoInstalledPlugin(pluginKey, env);
  } catch {
    return false;
  }
}

export function isTrialInferenceManagedScopeAllowedForCompany(
  pluginKey: string,
  companyId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (
      hasManagedPluginEnabledCompaniesScope(pluginKey, env)
      && !managedPluginEnabledCompanies(pluginKey, env).includes(companyId)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function trialInferenceWorkerSupportsMethod(
  workerManager: PluginWorkerManager,
  pluginId: string,
  method?: TrialInferenceMethodName,
): boolean {
  if (!method) return true;
  const worker = workerManager.getWorker?.(pluginId) as { supportedMethods?: readonly string[] } | undefined;
  if (!worker || !Array.isArray(worker.supportedMethods)) return true;
  return worker.supportedMethods.includes(method);
}

const MAX_TRIAL_MIGRATION_MODEL_OPTIONS = 50;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  return octets as [number, number, number, number];
}

function isLoopbackIpv4(octets: [number, number, number, number]): boolean {
  return octets[0] === 127;
}

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function extractMappedIpv4FromIpv6(host: string): [number, number, number, number] | null {
  const dotted = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (dotted) {
    return parseIpv4Octets(dotted[1]!);
  }
  const hex = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16);
    const lo = Number.parseInt(hex[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function classifyTrialInferenceHost(rawHostname: string): "loopback" | "private" | "public" {
  const normalized = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!normalized) return "private";

  if (isLoopbackHost(normalized) || normalized.endsWith(".localhost")) {
    return "loopback";
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    if (isLoopbackIpv4(ipv4)) return "loopback";
    return isPrivateOrReservedIpv4(ipv4) ? "private" : "public";
  }

  if (normalized.includes(":")) {
    if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
      return "loopback";
    }
    const mappedIpv4 = extractMappedIpv4FromIpv6(normalized);
    if (mappedIpv4) {
      if (isLoopbackIpv4(mappedIpv4)) return "loopback";
      return isPrivateOrReservedIpv4(mappedIpv4) ? "private" : "public";
    }
    if (
      normalized === "::"
      || /^0(?::0){1,7}$/.test(normalized)
      || /^f[cd][0-9a-f]{2}:/.test(normalized) // fc00::/7 ULA (incl. fd00:ec2::254)
      || /^fe[89ab][0-9a-f]:/.test(normalized) // fe80::/10 link-local
      || /^fe[cdef][0-9a-f]:/.test(normalized) // fec0::/10 site-local
      || /^ff[0-9a-f]{2}:/.test(normalized) // ff00::/8 multicast
      || /^64:ff9b(?::1)?:/.test(normalized) // NAT64 mapped ranges
    ) {
      return "private";
    }
    return "public";
  }

  if (
    !normalized.includes(".")
    || normalized.endsWith(".local")
    || normalized.endsWith(".internal")
    || normalized.endsWith(".home.arpa")
  ) {
    return "private";
  }

  return "public";
}

/**
 * Validates that a plugin-returned trial inference `baseUrl` / `upstreamBaseUrl`
 * uses HTTPS (or loopback HTTP/HTTPS in local dev/tests unless production) and
 * carries no embedded credentials, query string, fragment, or private/link-local
 * SSRF destination.
 */
export function validateTrialInferenceBaseUrl(
  rawUrl: string,
  options: ValidateTrialInferenceBaseUrlOptions = {},
): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Trial inference plugin returned an invalid baseUrl");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      "Trial inference plugin baseUrl must not contain credentials, query parameters, or fragments",
    );
  }
  const env = options.env ?? process.env;
  const isProduction = env.NODE_ENV?.trim().toLowerCase() === "production";
  const allowLoopback = options.allowLoopback ?? !isProduction;
  const hostClass = classifyTrialInferenceHost(parsed.hostname);

  const isHttps = parsed.protocol === "https:";
  const isHttp = parsed.protocol === "http:";
  if (!isHttps && !(isHttp && hostClass === "loopback")) {
    throw new Error(
      "Trial inference plugin baseUrl must use HTTPS (or loopback HTTP in tests/local dev)",
    );
  }
  if (hostClass === "loopback") {
    if (!allowLoopback) {
      throw new Error(
        "Trial inference plugin baseUrl must not target loopback or private network hosts",
      );
    }
  } else if (hostClass === "private") {
    throw new Error(
      "Trial inference plugin baseUrl must not target loopback or private network hosts",
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

const DEFAULT_TRIAL_DNS_LOOKUP_TIMEOUT_MS = 5_000;

function defaultTrialDnsLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

function abortReasonAsError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason.trim()
      ? reason
      : "Trial inference upstream request aborted",
  );
  err.name = "AbortError";
  return err;
}

async function lookupTrialHostWithDeadline(
  hostname: string,
  lookup: RemoteHttpEndpointLookup,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<Array<{ address: string; family: number }>> {
  if (signal?.aborted) {
    throw abortReasonAsError(signal);
  }
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.trunc(timeoutMs)
      : DEFAULT_TRIAL_DNS_LOOKUP_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const lookupPromise = lookup(hostname);
  // Avoid unhandled rejections if lookup fails after timeout/abort wins the race.
  lookupPromise.catch(() => undefined);
  try {
    return await Promise.race([
      lookupPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Trial inference DNS lookup timed out after ${effectiveTimeoutMs}ms`));
        }, effectiveTimeoutMs);
        timer.unref?.();
        if (signal) {
          onAbort = () => {
            reject(abortReasonAsError(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function assertApprovedTrialResolvedAddress(address: string, allowLoopback: boolean): void {
  const hostClass = classifyTrialInferenceHost(address);
  if (hostClass === "private" || (hostClass === "loopback" && !allowLoopback)) {
    throw new Error(
      "Trial inference plugin baseUrl must not resolve to loopback or private network hosts",
    );
  }
}

/**
 * SSRF-hardened fetch for trial inference upstream requests:
 * - Re-validates the destination URL (protocol, credentials, host classification).
 * - Resolves DNS with a bounded deadline and `init.signal` abort handling, rejects
 *   any private, link-local, metadata, or disallowed loopback IP addresses, and
 *   pins the socket directly to the approved IP via `guardedRemoteHttpFetch` so
 *   DNS rebinding cannot redirect to internal hosts.
 * - Never follows HTTP redirects (`redirect: "error"` / rejects any 3xx response).
 */
export async function guardedTrialInferenceFetch(
  url: string | URL,
  init: RequestInit = {},
  options: GuardedTrialInferenceFetchOptions = {},
): Promise<Response> {
  if (init.signal?.aborted) {
    throw abortReasonAsError(init.signal);
  }
  const endpoint = url instanceof URL ? url : new URL(url);
  validateTrialInferenceBaseUrl(endpoint.toString(), {
    env: options.env,
    allowLoopback: options.allowLoopback,
  });

  const env = options.env ?? process.env;
  const isProduction = env.NODE_ENV?.trim().toLowerCase() === "production";
  const allowLoopback = options.allowLoopback ?? !isProduction;

  const baseLookup = options.lookup ?? defaultTrialDnsLookup;
  const usesCustomFetch = Boolean(options.fetchImpl && options.fetchImpl !== globalThis.fetch);
  const bareHost = endpoint.hostname.replace(/^\[|\]$/g, "");
  let pinnedLookup: RemoteHttpEndpointLookup | undefined;

  if (isIP(bareHost) === 0 && (!usesCustomFetch || options.lookup !== undefined)) {
    const resolved = await lookupTrialHostWithDeadline(
      bareHost,
      baseLookup,
      options.dnsTimeoutMs ?? DEFAULT_TRIAL_DNS_LOOKUP_TIMEOUT_MS,
      init.signal,
    );
    if (resolved.length === 0) {
      throw new Error("Trial inference upstream hostname did not resolve");
    }
    for (const entry of resolved) {
      assertApprovedTrialResolvedAddress(entry.address, allowLoopback);
    }
    pinnedLookup = async () => resolved;
  }

  let response: Response;
  if (usesCustomFetch) {
    response = await options.fetchImpl!(endpoint.toString(), {
      ...init,
      redirect: "error",
    });
  } else {
    response = await guardedRemoteHttpFetch(endpoint, init, {
      allowPrivateNetwork: allowLoopback,
      ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
      ...(options.responseTimeoutMs !== undefined
        ? { responseTimeoutMs: options.responseTimeoutMs }
        : {}),
      error: (message) => new Error(message),
    });
  }

  if (response.status >= 300 && response.status < 400) {
    throw new Error("Trial inference upstream redirect is not allowed");
  }
  return response;
}

function readOptionalTrimmedBoundedString(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Trial inference plugin returned invalid ${fieldName}`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new Error(`Trial inference plugin returned invalid ${fieldName}`);
  }
  return trimmed;
}

export function validateTrialMigrationModelOptions(
  raw: unknown,
): TrialMigrationModelOption[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_TRIAL_MIGRATION_MODEL_OPTIONS) {
    throw new Error("Trial inference plugin returned invalid migrationTargetModels");
  }
  const normalized: TrialMigrationModelOption[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      throw new Error("Trial inference plugin returned invalid migrationTargetModels");
    }
    const provider = readOptionalTrimmedBoundedString(entry.provider, "migrationTargetModels.provider", 100);
    const model = readOptionalTrimmedBoundedString(entry.model, "migrationTargetModels.model", 200);
    if (!provider || !model) {
      throw new Error("Trial inference plugin returned invalid migrationTargetModels");
    }
    const adapterType = readOptionalTrimmedBoundedString(
      entry.adapterType,
      "migrationTargetModels.adapterType",
      100,
    );
    const runnerProvider = readOptionalTrimmedBoundedString(
      entry.runnerProvider,
      "migrationTargetModels.runnerProvider",
      100,
    );
    const acpxAgent = readOptionalTrimmedBoundedString(
      entry.acpxAgent,
      "migrationTargetModels.acpxAgent",
      100,
    );
    const label = readOptionalTrimmedBoundedString(
      entry.label,
      "migrationTargetModels.label",
      160,
    );
    normalized.push({
      provider,
      model,
      ...(adapterType !== undefined ? { adapterType } : {}),
      ...(runnerProvider !== undefined ? { runnerProvider } : {}),
      ...(acpxAgent !== undefined ? { acpxAgent } : {}),
      ...(label !== undefined ? { label } : {}),
    });
  }
  return normalized;
}

export function validateTrialInferenceHeaders(
  rawHeaders: unknown,
): Record<string, string> | undefined {
  if (rawHeaders === undefined || rawHeaders === null) return undefined;
  if (!isRecord(rawHeaders)) {
    throw new Error("Trial inference plugin returned invalid headers");
  }
  const normalized: Record<string, string> = {};
  const validator = new Headers();
  for (const [rawKey, value] of Object.entries(rawHeaders)) {
    const key = rawKey.trim();
    if (!key || /[\r\n:]/.test(key) || FORBIDDEN_TRIAL_UPSTREAM_HEADERS.has(key.toLowerCase())) {
      throw new Error(`Trial inference plugin returned disallowed header "${key || rawKey}"`);
    }
    if (typeof value !== "string" || /[\r\n]/.test(value)) {
      throw new Error(`Trial inference plugin returned invalid value for header "${key}"`);
    }
    try {
      validator.set(key, value);
    } catch {
      throw new Error(`Trial inference plugin returned invalid header "${key}"`);
    }
    normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function validateTrialInferenceCredentials(
  raw: unknown,
  nowMs: number = Date.now(),
  options: ValidateTrialInferenceBaseUrlOptions & { fallbackBaseUrl?: string } = {},
): ValidatedTrialInferenceCredentials | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) {
    throw new Error("Trial inference plugin returned an invalid credentials payload");
  }

  let validatedUpstreamBaseUrl: string | undefined;
  if (raw.upstreamBaseUrl !== undefined && raw.upstreamBaseUrl !== null) {
    if (typeof raw.upstreamBaseUrl !== "string") {
      throw new Error("Trial inference plugin returned an invalid baseUrl");
    }
    validatedUpstreamBaseUrl = validateTrialInferenceBaseUrl(raw.upstreamBaseUrl, options);
  }

  let validatedBaseUrl: string | undefined;
  if (raw.baseUrl !== undefined && raw.baseUrl !== null) {
    if (typeof raw.baseUrl !== "string") {
      throw new Error("Trial inference plugin returned an invalid baseUrl");
    }
    validatedBaseUrl = validateTrialInferenceBaseUrl(raw.baseUrl, options);
  }

  let baseUrl: string;
  if (validatedUpstreamBaseUrl !== undefined) {
    baseUrl = validatedUpstreamBaseUrl;
  } else if (validatedBaseUrl !== undefined) {
    baseUrl = validatedBaseUrl;
  } else if (raw.upstreamBaseUrl === undefined && raw.baseUrl === undefined) {
    baseUrl = validateTrialInferenceBaseUrl(
      options.fallbackBaseUrl ?? DEFAULT_TRIAL_INFERENCE_UPSTREAM_BASE_URL,
      options,
    );
  } else {
    throw new Error("Trial inference plugin returned an invalid baseUrl");
  }

  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (!apiKey) {
    throw new Error("Trial inference plugin returned an empty credential");
  }

  const defaultModel =
    typeof raw.defaultModel === "string" && raw.defaultModel.trim()
      ? raw.defaultModel.trim()
      : undefined;

  const model = (typeof raw.model === "string" ? raw.model.trim() : "") || defaultModel || "";
  if (!model) {
    throw new Error("Trial inference plugin returned an empty model");
  }

  let expiresAt: string | null = null;
  if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
    if (typeof raw.expiresAt !== "string" || !raw.expiresAt.trim()) {
      throw new Error("Trial inference plugin returned an invalid expiresAt");
    }
    const parsedMs = Date.parse(raw.expiresAt);
    if (!Number.isFinite(parsedMs) || parsedMs <= nowMs) {
      throw new Error("Trial inference plugin returned an expired credential");
    }
    expiresAt = raw.expiresAt.trim();
  }

  const headers = validateTrialInferenceHeaders(raw.headers);

  return {
    baseUrl,
    ...(validatedUpstreamBaseUrl !== undefined ? { upstreamBaseUrl: validatedUpstreamBaseUrl } : {}),
    apiKey,
    model,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    expiresAt,
    ...(headers ? { headers } : {}),
  };
}

function readOptionalNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function readOptionalNullableFiniteNumber(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function validateTrialInferenceStatusResult(
  raw: unknown,
  options: ValidateTrialInferenceBaseUrlOptions = {},
): TrialInferenceStatusResult | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw) || typeof raw.enabled !== "boolean" || typeof raw.exhausted !== "boolean") {
    throw new Error("Trial inference plugin returned an invalid status payload");
  }
  const exhaustReason = readOptionalNullableString(raw.exhaustReason);
  const model = readOptionalNullableString(raw.model);
  const defaultModel = readOptionalNullableString(raw.defaultModel);
  const fastResponseModel = readOptionalNullableString(raw.fastResponseModel);
  let upstreamBaseUrl: string | null | undefined;
  if (raw.upstreamBaseUrl === null) {
    upstreamBaseUrl = null;
  } else if (raw.upstreamBaseUrl !== undefined) {
    if (typeof raw.upstreamBaseUrl !== "string") {
      throw new Error("Trial inference plugin returned an invalid baseUrl");
    }
    upstreamBaseUrl = validateTrialInferenceBaseUrl(raw.upstreamBaseUrl, options);
  }
  const migrationTargetModels = validateTrialMigrationModelOptions(raw.migrationTargetModels);
  const remainingBudgetUsd = readOptionalNullableFiniteNumber(raw.remainingBudgetUsd);
  const limitUsd = readOptionalNullableFiniteNumber(raw.limitUsd);
  const usageUsd = readOptionalNullableFiniteNumber(raw.usageUsd);
  const resetAt = readOptionalNullableString(raw.resetAt);
  const requiresModelForWork =
    typeof raw.requiresModelForWork === "boolean" ? raw.requiresModelForWork : undefined;
  const providerLabel = readOptionalNullableString(raw.providerLabel);

  return {
    enabled: raw.enabled,
    exhausted: raw.exhausted,
    ...(exhaustReason !== undefined ? { exhaustReason } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(fastResponseModel !== undefined ? { fastResponseModel } : {}),
    ...(upstreamBaseUrl !== undefined ? { upstreamBaseUrl } : {}),
    ...(migrationTargetModels !== undefined ? { migrationTargetModels } : {}),
    ...(remainingBudgetUsd !== undefined ? { remainingBudgetUsd } : {}),
    ...(limitUsd !== undefined ? { limitUsd } : {}),
    ...(usageUsd !== undefined ? { usageUsd } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(requiresModelForWork !== undefined ? { requiresModelForWork } : {}),
    ...(providerLabel !== undefined ? { providerLabel } : {}),
  };
}

async function loadReadyTrialInferencePluginRows(db: Db): Promise<ReadyTrialInferencePluginRow[]> {
  return db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));
}

async function loadDisabledTrialInferencePluginsForCompany(
  db: Db,
  candidateIds: readonly string[],
  companyId: string,
): Promise<Set<string>> {
  const disabled = new Set<string>();
  if (candidateIds.length === 0) return disabled;

  const rows = await db
    .select({
      pluginId: pluginCompanySettings.pluginId,
      enabled: pluginCompanySettings.enabled,
    })
    .from(pluginCompanySettings)
    .where(
      and(
        uuidSetFilter(pluginCompanySettings.pluginId, candidateIds),
        eq(pluginCompanySettings.companyId, companyId),
        eq(pluginCompanySettings.enabled, false),
      ),
    );

  for (const row of rows) {
    if (row.enabled !== false) continue;
    const pluginId = typeof row.pluginId === "string" && row.pluginId.length > 0
      ? row.pluginId
      : candidateIds.length === 1
        ? candidateIds[0]!
        : "";
    if (pluginId) disabled.add(pluginId);
  }
  return disabled;
}

/**
 * Resolve an operator-trusted `ai.trial.provide` plugin.
 *
 * Security invariant (fail-closed):
 * - Zero DB reads when no `PluginWorkerManager` is registered or when
 *   `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall` has no managed plugins.
 * - Plugin must have `plugins.status = 'ready'`, declare `"ai.trial.provide"`,
 *   and have a running worker supporting the requested RPC method.
 * - Selection is strictly limited to operator-managed auto-installed plugins
 *   declared in `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`. Third-party
 *   plugins are always rejected.
 * - For company-scoped calls, `pluginCompanySettings.enabled === false` or an
 *   `enabledCompanies` allowlist mismatch excludes the plugin (fail-closed).
 */
export async function resolveAuthorizedTrialInferencePlugin(
  db: Db,
  options: ResolveTrialInferencePluginOptions = {},
): Promise<AuthorizedTrialInferencePlugin | null> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return null;
  if (typeof (db as { select?: unknown })?.select !== "function") return null;

  const env = options.env ?? process.env;
  if (!hasAnyManagedAutoInstalledPlugin(env)) return null;
  const readyPlugins = await loadReadyTrialInferencePluginRows(db);
  const candidates = readyPlugins.filter((plugin) => {
    if (options.pluginKey && plugin.pluginKey !== options.pluginKey) return false;
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes(TRIAL_INFERENCE_CAPABILITY)) return false;
    if (!workerManager.isRunning(plugin.id)) return false;
    if (!trialInferenceWorkerSupportsMethod(workerManager, plugin.id, options.method)) return false;
    if (!isOperatorTrustedTrialInferencePlugin(plugin.pluginKey, env)) return false;
    return true;
  });
  if (candidates.length === 0) return null;

  const companyId = options.companyId?.trim() || null;
  if (!companyId) {
    const selected = candidates[0]!;
    return {
      pluginId: selected.id,
      pluginKey: selected.pluginKey,
      manifest: selected.manifestJson!,
      workerManager,
      processToken: workerManager.getWorker?.(selected.id)?.processToken ?? null,
      managed: true,
    };
  }

  const scopeEligible = candidates.filter((plugin) =>
    isTrialInferenceManagedScopeAllowedForCompany(plugin.pluginKey, companyId, env),
  );
  if (scopeEligible.length === 0) return null;

  const disabledForCompany = await loadDisabledTrialInferencePluginsForCompany(
    db,
    scopeEligible.map((plugin) => plugin.id),
    companyId,
  );

  for (const plugin of scopeEligible) {
    if (disabledForCompany.has(plugin.id)) continue;
    return {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest: plugin.manifestJson!,
      workerManager,
      processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
      managed: true,
    };
  }
  return null;
}

function resolveEffectiveRpcTimeoutMs(
  defaultTimeoutMs: number,
  overrideTimeoutMs?: number,
): number {
  const boundedDefault = clampTrialInferenceTimeoutMs(defaultTimeoutMs);
  if (overrideTimeoutMs === undefined) return boundedDefault;
  if (typeof overrideTimeoutMs !== "number" || !Number.isFinite(overrideTimeoutMs)) {
    return boundedDefault;
  }
  if (overrideTimeoutMs <= 0) return 0;
  return Math.min(boundedDefault, Math.max(1, Math.trunc(overrideTimeoutMs)));
}

async function callTrialInferenceWithTimeout<M extends HostToWorkerMethodName & TrialInferenceMethodName>(
  plugin: AuthorizedTrialInferencePlugin,
  method: M,
  params: HostToWorkerMethods[M][0],
  defaultTimeoutMs: number,
  callOptions?: TrialInferenceRpcCallOptions,
): Promise<HostToWorkerMethods[M][1]> {
  const signal = callOptions?.signal;
  if (signal?.aborted) {
    throw new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
      message: `Trial inference RPC "${method}" aborted`,
    });
  }
  const effectiveTimeoutMs = resolveEffectiveRpcTimeoutMs(defaultTimeoutMs, callOptions?.timeoutMs);
  if (effectiveTimeoutMs <= 0) {
    throw new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
      message: `Trial inference RPC "${method}" timed out after 0ms`,
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      plugin.workerManager.call(plugin.pluginId, method, params, effectiveTimeoutMs),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
              message: `Trial inference RPC "${method}" timed out after ${effectiveTimeoutMs}ms`,
            }),
          );
        }, effectiveTimeoutMs);
        if (signal) {
          onAbort = () => {
            reject(
              new JsonRpcCallError({
                code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
                message: `Trial inference RPC "${method}" aborted`,
              }),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } catch (error) {
    const code =
      error instanceof JsonRpcCallError
        ? error.code
        : typeof (error as { code?: unknown })?.code === "number"
          ? (error as { code: number }).code
          : undefined;
    // Never log raw error messages or payloads for credential resolution RPCs.
    logger.warn(
      {
        pluginId: plugin.pluginId,
        pluginKey: plugin.pluginKey,
        method,
        ...(code !== undefined ? { code } : {}),
        ...(method !== "resolveTrialInferenceCredentials" && error instanceof Error
          ? { errorMessage: error.message }
          : {}),
      },
      "Trial inference plugin RPC failed",
    );
    if (method === "resolveTrialInferenceCredentials") {
      throw new JsonRpcCallError({
        code: code ?? PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
        message:
          code === PLUGIN_RPC_ERROR_CODES.TIMEOUT
            ? `Trial inference RPC "${method}" timed out after ${effectiveTimeoutMs}ms`
            : `Trial inference RPC "${method}" failed`,
      });
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export function createTrialInferencePluginClient(
  plugin: AuthorizedTrialInferencePlugin,
  options: { timeoutMs?: number; now?: () => number; env?: NodeJS.ProcessEnv; allowLoopback?: boolean } = {},
): TrialInferencePluginClient {
  const timeoutMs = clampTrialInferenceTimeoutMs(options.timeoutMs);
  const now = options.now ?? Date.now;
  const urlValidationOptions: ValidateTrialInferenceBaseUrlOptions = {
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.allowLoopback !== undefined ? { allowLoopback: options.allowLoopback } : {}),
  };

  return {
    pluginId: plugin.pluginId,
    pluginKey: plugin.pluginKey,
    processToken: plugin.processToken,

    async getStatus(
      params: TrialInferenceGetStatusParams,
      callOptions?: TrialInferenceRpcCallOptions,
    ): Promise<TrialInferenceStatusResult | null> {
      const raw = await callTrialInferenceWithTimeout(
        plugin,
        "getTrialInferenceStatus",
        params,
        timeoutMs,
        callOptions,
      );
      return validateTrialInferenceStatusResult(raw, urlValidationOptions);
    },

    async resolveCredentials(
      params: TrialInferenceResolveCredentialsParams,
      callOptions?: TrialInferenceRpcCallOptions,
    ): Promise<ValidatedTrialInferenceCredentials | null> {
      const raw: TrialInferenceCredentialsResult | null = await callTrialInferenceWithTimeout(
        plugin,
        "resolveTrialInferenceCredentials",
        params,
        timeoutMs,
        callOptions,
      );
      return validateTrialInferenceCredentials(raw, now(), {
        ...urlValidationOptions,
        ...(callOptions?.fallbackBaseUrl !== undefined
          ? { fallbackBaseUrl: callOptions.fallbackBaseUrl }
          : {}),
      });
    },

    async markExhausted(
      params: TrialInferenceMarkExhaustedParams,
      callOptions?: TrialInferenceRpcCallOptions,
    ): Promise<TrialInferenceAckResult> {
      const raw = await callTrialInferenceWithTimeout(
        plugin,
        "markTrialInferenceExhausted",
        params,
        timeoutMs,
        callOptions,
      );
      return { acknowledged: Boolean(isRecord(raw) && raw.acknowledged === true) };
    },

    async onAgentsMigrated(
      params: TrialInferenceOnAgentsMigratedParams,
      callOptions?: TrialInferenceRpcCallOptions,
    ): Promise<TrialInferenceAckResult> {
      const raw = await callTrialInferenceWithTimeout(
        plugin,
        "notifyTrialAgentsMigrated",
        params,
        timeoutMs,
        callOptions,
      );
      return { acknowledged: Boolean(isRecord(raw) && raw.acknowledged === true) };
    },
  };
}

export async function resolveTrialInferencePluginClient(
  db: Db,
  options: ResolveTrialInferencePluginOptions = {},
): Promise<TrialInferencePluginClient | null> {
  const plugin = await resolveAuthorizedTrialInferencePlugin(db, options);
  if (!plugin) return null;
  return createTrialInferencePluginClient(plugin, {
    timeoutMs: options.timeoutMs,
    now: options.now,
    env: options.env,
    allowLoopback: options.allowLoopback,
  });
}
