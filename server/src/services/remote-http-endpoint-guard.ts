import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { classifyRemoteConnectionError, markRemoteConnectionFailure, readRemoteConnectionFailure } from "./remote-connection-failure.js";

const DEFAULT_DNS_TIMEOUT_MS = 5_000;

type LookupResult = { address: string; family: number };

export type RemoteHttpEndpointLookup = (hostname: string) => Promise<LookupResult[]>;

export type RemoteHttpEndpointGuardOptions = {
  allowPrivateNetwork?: boolean;
  dnsTimeoutMs?: number;
  lookup?: RemoteHttpEndpointLookup;
};

export type RemoteHttpEndpointErrorFactory = (message: string, code: string) => Error;

export function parseRemoteHttpEndpoint(
  value: unknown,
  error: RemoteHttpEndpointErrorFactory,
): URL {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw error("Remote MCP connection requires config.url", "mcp_remote_url_missing");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw error("Remote MCP connection URL is invalid", "mcp_remote_url_invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw error("Remote MCP connection URL must use http or https", "mcp_remote_url_invalid");
  }
  return parsed;
}

export async function assertPublicRemoteHttpEndpoint(
  endpoint: URL,
  options: RemoteHttpEndpointGuardOptions,
  error: RemoteHttpEndpointErrorFactory,
): Promise<void> {
  await resolveApprovedRemoteHttpAddresses(endpoint, options, error);
}

/**
 * Validate a remote endpoint and return the exact address set that was approved.
 *
 * Callers must dial one of the returned addresses instead of letting the socket
 * layer resolve the hostname a second time. A second resolution reopens a
 * DNS-rebinding TOCTOU window: an attacker-controlled name server can answer
 * with a public address while this guard is looking, then with a loopback,
 * private or link-local address a moment later when the connection is made
 * (PAP-17098). Returning the resolved set — rather than a bare `void` — is what
 * lets `guardedRemoteHttpFetch` close that window.
 *
 * Hostnames are always resolved and pinned, including in deployments that
 * allow private networking. Link-local addresses remain outside that allowance,
 * so handing an allowed hostname back to platform fetch would reopen a DNS
 * rebinding path to instance metadata.
 */
export async function resolveApprovedRemoteHttpAddresses(
  endpoint: URL,
  options: RemoteHttpEndpointGuardOptions,
  error: RemoteHttpEndpointErrorFactory,
): Promise<string[]> {
  const hostname = endpoint.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!options.allowPrivateNetwork && (hostname === "localhost" || hostname.endsWith(".localhost"))) {
    throw error("Remote MCP connection URL cannot target private or reserved network addresses", "remote_http_private_endpoint");
  }

  const literalVersion = isIP(hostname);
  if (literalVersion !== 0) {
    if (isAlwaysDeniedLinkLocalIp(hostname) || (!options.allowPrivateNetwork && isPrivateOrReservedIp(hostname))) {
      throw error("Remote MCP connection URL cannot target private or reserved network addresses", "remote_http_private_endpoint");
    }
    return [hostname];
  }

  let results: LookupResult[];
  try {
    results = await lookupWithTimeout(
      hostname,
      options.lookup ?? defaultLookup,
      options.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS,
    );
  } catch (cause) {
    const failure = error("Remote MCP connection hostname could not be resolved", "remote_http_dns_failed");
    const reason = readRemoteConnectionFailure(cause) ?? classifyRemoteConnectionError(cause);
    if (reason === "dns_failure" || reason === "connection_timeout") markRemoteConnectionFailure(failure, reason);
    throw failure;
  }
  if (results.length === 0) {
    throw markRemoteConnectionFailure(error("Remote MCP connection hostname did not resolve", "remote_http_dns_failed"), "dns_failure");
  }
  if (results.some((result) =>
    isAlwaysDeniedLinkLocalIp(result.address)
    || (!options.allowPrivateNetwork && isPrivateOrReservedIp(result.address)))) {
    throw error("Remote MCP connection URL cannot resolve to private or reserved network addresses", "remote_http_private_endpoint");
  }
  return results.map((result) => result.address);
}

/**
 * Reduce an address to the form used for comparing an approved address against
 * the peer a socket actually connected to. `socket.remoteAddress` may come back
 * as an IPv4-mapped IPv6 address or carry an IPv6 zone index, neither of which
 * appears in a DNS answer.
 */
export function normalizeIpAddress(address: string): string {
  const clean = stripIpDecorators(address);
  const hextets = parseIpv6Hextets(clean);
  if (hextets) {
    const mapped = extractMappedIpv4(hextets);
    if (mapped) return mapped;
    return formatIpv6Hextets(hextets);
  }
  return clean;
}

function defaultLookup(hostname: string): Promise<LookupResult[]> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

async function lookupWithTimeout(hostname: string, lookup: RemoteHttpEndpointLookup, timeoutMs: number) {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      lookup(hostname),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(markRemoteConnectionFailure(new Error(`DNS lookup timed out for ${hostname}`), "connection_timeout"));
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function isPrivateOrReservedIp(address: string): boolean {
  const clean = stripIpDecorators(address);
  if (isIP(clean) === 4) return isPrivateOrReservedIpv4(clean);
  const hextets = parseIpv6Hextets(clean);
  if (hextets) return isPrivateOrReservedIpv6(hextets);
  return true;
}

/** Link-local egress is denied in every deployment mode. */
export function isAlwaysDeniedLinkLocalIp(address: string): boolean {
  const clean = stripIpDecorators(address);
  if (isIP(clean) === 4) {
    const octets = parseIpv4Address(clean);
    return octets !== null && octets[0] === 169 && octets[1] === 254;
  }
  const hextets = parseIpv6Hextets(clean);
  if (!hextets) return false;
  if ((hextets[0]! & 0xffc0) === 0xfe80) return true;
  return extractEmbeddedIpv4Hextets(hextets).some(([hi]) => hi === 0xa9fe);
}

function isPrivateOrReservedIpv4(address: string): boolean {
  const octets = parseIpv4Address(address);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv4Address(address: string): [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const parsed = parts.map((part) => {
    if (!/^\d+$/.test(part)) return NaN;
    return Number(part);
  });
  if (parsed.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parsed as [number, number, number, number];
}

function stripIpDecorators(address: string): string {
  return address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
}

function parseIpv6Hextets(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let working = address;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Address(working.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    hextets.push(Number.parseInt(group, 16));
  }
  return hextets;
}

function formatIpv4FromHextets(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function formatIpv6Hextets(hextets: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < hextets.length; i += 1) {
    if (hextets[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = hextets.map((value) => value.toString(16));
  if (bestLen < 2) return hex.join(":");
  const before = hex.slice(0, bestStart).join(":");
  const after = hex.slice(bestStart + bestLen).join(":");
  return `${before}::${after}`;
}

function extractMappedIpv4(hextets: readonly number[]): string | null {
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return formatIpv4FromHextets(hextets[6]!, hextets[7]!);
  }
  return null;
}

function extractEmbeddedIpv4Hextets(hextets: readonly number[]): Array<[number, number]> {
  const h0 = hextets[0]!;
  const h1 = hextets[1]!;
  const h2 = hextets[2]!;
  const h3 = hextets[3]!;
  const h4 = hextets[4]!;
  const h5 = hextets[5]!;
  const h6 = hextets[6]!;
  const h7 = hextets[7]!;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0) {
    if ((h4 === 0 && (h5 === 0 || h5 === 0xffff)) || (h4 === 0xffff && h5 === 0)) {
      return [[h6, h7]];
    }
  }
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return [[h6, h7]];
  }
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
    const candidates: Array<[number, number]> = [[h6, h7]];
    if ((h4 >> 8) === 0) {
      candidates.push(
        [h3, ((h4 & 0xff) << 8) | (h5 >> 8)],
        [((h3 & 0xff) << 8) | (h4 & 0xff), h5],
        [((h4 & 0xff) << 8) | (h5 >> 8), ((h5 & 0xff) << 8) | (h6 >> 8)],
      );
    }
    return candidates;
  }
  if (h0 === 0x2002) {
    return [[h1, h2]];
  }
  if (h0 === 0x2001 && h1 === 0) {
    return [[h6 ^ 0xffff, h7 ^ 0xffff]];
  }
  return [];
}

function isPrivateOrReservedIpv6(hextets: readonly number[]): boolean {
  const mapped = extractMappedIpv4(hextets);
  if (mapped) return isPrivateOrReservedIpv4(mapped);
  const h0 = hextets[0]!;
  const h1 = hextets[1]!;
  const h2 = hextets[2]!;
  const h3 = hextets[3]!;
  const h4 = hextets[4]!;
  const h5 = hextets[5]!;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) return true;
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  if (h0 === 0x2001 && h1 === 0) return true;
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) return true;
  if (h0 === 0x2001 && (h1 & 0xfff0) === 0x0020) return true;
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  if (h0 === 0x2002) return true;
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}
