import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isLoopbackHost } from "../url-utils.js";
import type { RemoteHttpEndpointLookup } from "./remote-http-endpoint-guard.js";
import { guardedRemoteHttpFetch } from "./remote-http-fetch.js";

export const DEFAULT_TRIAL_INFERENCE_UPSTREAM_BASE_URL = "https://openrouter.ai/api/v1" as const;

const DEFAULT_TRIAL_DNS_LOOKUP_TIMEOUT_MS = 5_000;

const FORBIDDEN_TRIAL_UPSTREAM_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateTrialInferenceHeaders(
  rawHeaders: unknown,
): Record<string, string> | undefined {
  if (rawHeaders === undefined || rawHeaders === null) return undefined;
  if (!isPlainRecord(rawHeaders)) {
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
