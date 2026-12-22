import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import { controllerInstances, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { currentControllerBootId, currentProcessSpaceHash } from "./controller-process-identity.js";
import { trackIdleWork } from "./task-admission.js";

export const PEER_IPC_MESSAGE_PATH = "/internal/peer/v1/messages";
export const PEER_IPC_PROTOCOL_VERSION = "1";
export const PEER_IPC_REPLAY_WINDOW_MS = 60_000;
export const PEER_IPC_DEFAULT_TIMEOUT_MS = 1_500;
export const PEER_IPC_DEFAULT_MAX_BODY_BYTES = 512 * 1024;
export const PEER_IPC_PEER_CACHE_TTL_MS = 5_000;
export const PEER_IPC_PEER_CACHE_MAX = 1_024;
export const PEER_IPC_NONCE_CACHE_MAX = 10_000;

export const PEER_IPC_HEADERS = {
  version: "x-paperclip-peer-version",
  bootId: "x-paperclip-peer-boot-id",
  topic: "x-paperclip-peer-topic",
  timestamp: "x-paperclip-peer-timestamp",
  nonce: "x-paperclip-peer-nonce",
  bodySha256: "x-paperclip-peer-body-sha256",
  signature: "x-paperclip-peer-signature",
} as const;

export type ControllerProcessRole = "all" | "web" | "worker";

export type ControllerPeerMetadata = {
  internalUrl: string | null;
  processRole: ControllerProcessRole | null;
  cohortId: string | null;
};

export type PeerInternalUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

export type PeerInstanceRecord = {
  bootId: string;
  internalUrl: string;
  processRole: ControllerProcessRole | null;
  cohortId: string | null;
};

export type PeerTopicContext = {
  topic: string;
  originBootId: string;
  timestampMs: number;
  nonce: string;
  receivedAtMs: number;
};

export type PeerTopicHandler<TPayload = unknown, TResult = unknown> = (
  payload: TPayload,
  context: PeerTopicContext,
) => Promise<TResult> | TResult;

export type PeerSendFailureReason =
  | "self"
  | "missing_secret"
  | "invalid_topic"
  | "peer_not_found"
  | "invalid_internal_url"
  | "payload_too_large"
  | "http_error"
  | "timeout"
  | "network_error";

export type PeerSendResult<TResult = unknown> =
  | { ok: true; bootId: string; status: number; result?: TResult }
  | { ok: false; bootId: string; reason: PeerSendFailureReason; status?: number; error?: string; errorCode?: string };

export type PeerBroadcastFilter = {
  processRole?: ControllerProcessRole | ControllerProcessRole[];
  cohortId?: string | null;
  excludeBootIds?: string[];
};

export type PeerBroadcastResult<TResult = unknown> = {
  attempted: number;
  delivered: number;
  failed: number;
  results: PeerSendResult<TResult>[];
};

export type PeerSendOptions = {
  timeoutMs?: number;
};

export type PeerIpcServiceOptions = {
  localBootId?: string | (() => string);
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  secret?: string | null;
  allowedOrigins?: Iterable<string>;
  timeoutMs?: number;
  maxBodyBytes?: number;
  replayWindowMs?: number;
  peerCacheTtlMs?: number;
  maxCachedPeers?: number;
  maxNonces?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
};

const VALID_PROCESS_ROLES = new Set<ControllerProcessRole>(["all", "web", "worker"]);
const BOOT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOPIC_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const NONCE_RE = /^[A-Za-z0-9._-]{16,128}$/;
const TIMESTAMP_RE = /^\d{10,16}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const HKDF_SALT = "paperclip.peer-ipc.v1";
const HKDF_INFO_DEDICATED = "peer-ipc-dedicated-hmac-v1";
const HKDF_INFO_DERIVED = "peer-ipc-derived-hmac-v1";

function isAllowedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  // Loopback 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918 private ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const addr = raw.toLowerCase();
  if (addr.includes("%")) return null;
  let working = addr;
  // Convert trailing dotted-quad IPv4-mapped suffix into two 16-bit hex groups.
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4Part = working.slice(lastColon + 1);
    if (isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split(".").map((n) => Number(n));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 1 && left.length !== 8) return null;
  if (missing < 0) return null;
  const parts = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isAllowedIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return false;
  // Loopback ::1
  if (
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 &&
    groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1
  ) {
    return true;
  }
  // Unique Local Address (ULA) fc00::/7 (fc00:: - fdff::)
  if ((groups[0]! & 0xfe00) === 0xfc00) {
    return true;
  }
  // IPv4-mapped IPv6 ::ffff:0:0/96 -> enforce the exact IPv4 allowlist
  if (
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 &&
    groups[4] === 0 && groups[5] === 0xffff
  ) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return isAllowedIpv4(`${a}.${b}.${c}.${d}`);
  }
  return false;
}

function parseExplicitAllowedOrigins(
  explicit?: Iterable<string>,
  env?: NodeJS.ProcessEnv,
): Set<string> {
  const origins = new Set<string>();
  const rawList: string[] = [];
  if (explicit) {
    for (const entry of explicit) rawList.push(entry);
  }
  const fromEnv = env?.PAPERCLIP_PEER_IPC_ALLOWED_ORIGINS?.trim();
  if (fromEnv) {
    for (const part of fromEnv.split(",")) rawList.push(part);
  }
  for (const entry of rawList) {
    const trimmed = entry.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password) continue;
      if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) continue;
      if (trimmed.includes("?") || trimmed.includes("#")) continue;
      origins.add(parsed.origin);
    } catch {
      // Ignore malformed allowlist entries; never widen allowed targets.
    }
  }
  return origins;
}

function parseAllowedHostSuffixes(
  explicit?: Iterable<string>,
  env?: NodeJS.ProcessEnv,
): string[] {
  const suffixes: string[] = [];
  const rawList: string[] = [];
  if (explicit) {
    for (const entry of explicit) rawList.push(entry);
  }
  const fromEnv = env?.PAPERCLIP_PEER_IPC_ALLOWED_HOST_SUFFIXES?.trim();
  if (fromEnv) {
    for (const part of fromEnv.split(",")) rawList.push(part);
  }
  for (const entry of rawList) {
    const normalized = entry.trim().toLowerCase();
    if (!normalized || CONTROL_CHAR_RE.test(normalized) || normalized.endsWith(".")) continue;
    const suffix = normalized.startsWith(".") ? normalized : `.${normalized}`;
    const body = suffix.slice(1);
    if (!body || !DNS_HOST_RE.test(body)) continue;
    suffixes.push(suffix);
  }
  return suffixes;
}

/**
 * Strictly validates and normalizes a peer IPC internal URL to its origin
 * (`scheme://host[:port]`). Prevents SSRF by rejecting non-http(s) protocols,
 * embedded credentials, paths, query strings, fragments, cloud metadata IPs
 * (e.g. 169.254.169.254), and arbitrary public hosts. Deployment-specific
 * internal DNS suffixes or origins are supplied via `PAPERCLIP_PEER_IPC_ALLOWED_ORIGINS`
 * or `PAPERCLIP_PEER_IPC_ALLOWED_HOST_SUFFIXES`.
 */
export function parsePeerInternalUrl(
  raw: string | null | undefined,
  options: { allowedOrigins?: Iterable<string>; allowedHostSuffixes?: Iterable<string>; env?: NodeJS.ProcessEnv } = {},
): PeerInternalUrlValidationResult {
  if (typeof raw !== "string") return { ok: false, reason: "empty" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("\\")) {
    return { ok: false, reason: "invalid_characters" };
  }
  if (trimmed.includes("?")) return { ok: false, reason: "query_not_allowed" };
  if (trimmed.includes("#")) return { ok: false, reason: "hash_not_allowed" };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "unsupported_protocol" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "credentials_not_allowed" };
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, reason: "path_not_allowed" };
  }
  if (parsed.search !== "") {
    return { ok: false, reason: "query_not_allowed" };
  }
  if (parsed.hash !== "") {
    return { ok: false, reason: "hash_not_allowed" };
  }
  if (parsed.port === "0") {
    return { ok: false, reason: "invalid_port" };
  }

  const effectiveEnv = options.env ?? process.env;
  const allowedOrigins = parseExplicitAllowedOrigins(options.allowedOrigins, effectiveEnv);
  if (allowedOrigins.has(parsed.origin)) {
    return { ok: true, url: parsed.origin };
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.endsWith(".")) {
    return { ok: false, reason: "invalid_host" };
  }

  const unbracketed = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;

  if (unbracketed === "localhost") {
    return { ok: true, url: parsed.origin };
  }

  const allowedSuffixes = parseAllowedHostSuffixes(options.allowedHostSuffixes, effectiveEnv);
  if (
    allowedSuffixes.length > 0 &&
    DNS_HOST_RE.test(unbracketed) &&
    allowedSuffixes.some((suffix) => unbracketed.length > suffix.length && unbracketed.endsWith(suffix))
  ) {
    return { ok: true, url: parsed.origin };
  }

  const ipVersion = isIP(unbracketed);
  if (ipVersion === 4) {
    return isAllowedIpv4(unbracketed)
      ? { ok: true, url: parsed.origin }
      : { ok: false, reason: "host_not_allowed" };
  }
  if (ipVersion === 6) {
    return isAllowedIpv6(unbracketed)
      ? { ok: true, url: parsed.origin }
      : { ok: false, reason: "host_not_allowed" };
  }

  return { ok: false, reason: "host_not_allowed" };
}

export function normalizePeerInternalUrl(
  raw: string | null | undefined,
  options: { allowedOrigins?: Iterable<string>; allowedHostSuffixes?: Iterable<string>; env?: NodeJS.ProcessEnv } = {},
): string | null {
  const result = parsePeerInternalUrl(raw, options);
  return result.ok ? result.url : null;
}

export function resolveControllerProcessRole(
  env: NodeJS.ProcessEnv = process.env,
): ControllerProcessRole | null {
  const raw = env.PAPERCLIP_PROCESS_ROLE?.trim().toLowerCase();
  if (!raw) return null;
  if (VALID_PROCESS_ROLES.has(raw as ControllerProcessRole)) {
    return raw as ControllerProcessRole;
  }
  logger.warn({ processRole: raw }, "ignoring invalid PAPERCLIP_PROCESS_ROLE value");
  return null;
}

export function resolveControllerCohortId(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env.PAPERCLIP_CONTROLLER_COHORT_ID?.trim() || "";
  if (!raw || raw.length > 256 || CONTROL_CHAR_RE.test(raw)) return null;
  return raw;
}

export function resolveControllerInternalUrl(
  env: NodeJS.ProcessEnv = process.env,
  allowedOrigins?: Iterable<string>,
): string | null {
  const raw = env.PAPERCLIP_PEER_IPC_URL?.trim() || env.PAPERCLIP_INTERNAL_URL?.trim();
  if (!raw) return null;
  const parsed = parsePeerInternalUrl(raw, { env, allowedOrigins });
  if (!parsed.ok) {
    logger.warn({ reason: parsed.reason }, "ignoring invalid controller peer internal URL");
    return null;
  }
  return parsed.url;
}

export function resolveControllerPeerMetadata(
  env: NodeJS.ProcessEnv = process.env,
  allowedOrigins?: Iterable<string>,
): ControllerPeerMetadata {
  return {
    internalUrl: resolveControllerInternalUrl(env, allowedOrigins),
    processRole: resolveControllerProcessRole(env),
    cohortId: resolveControllerCohortId(env),
  };
}

type PeerIpcKeyMaterial = {
  cacheKey: string;
  secret: string;
  info: string;
};

function resolvePeerIpcKeyMaterial(
  env: NodeJS.ProcessEnv = process.env,
  overrideSecret?: string | null,
): PeerIpcKeyMaterial | null {
  const explicit = overrideSecret === undefined ? env.PAPERCLIP_PEER_IPC_SECRET?.trim() : overrideSecret?.trim();
  if (explicit) {
    return { cacheKey: `dedicated:${explicit}`, secret: explicit, info: HKDF_INFO_DEDICATED };
  }
  if (overrideSecret !== undefined) {
    return null;
  }
  const fallback = env.BETTER_AUTH_SECRET?.trim() || env.PAPERCLIP_AGENT_JWT_SECRET?.trim();
  if (!fallback) return null;
  return { cacheKey: `derived:${fallback}`, secret: fallback, info: HKDF_INFO_DERIVED };
}

/**
 * Resolves the 32-byte HMAC-SHA256 signing key for peer IPC.
 * Uses `PAPERCLIP_PEER_IPC_SECRET` when set; otherwise derives a domain-separated
 * HKDF-SHA256 subkey from `BETTER_AUTH_SECRET` (or `PAPERCLIP_AGENT_JWT_SECRET`).
 */
function derivePeerIpcKey(material: PeerIpcKeyMaterial): Buffer {
  return Buffer.from(hkdfSync("sha256", material.secret, HKDF_SALT, material.info, 32));
}

export function resolvePeerIpcKey(
  env: NodeJS.ProcessEnv = process.env,
  overrideSecret?: string | null,
): Buffer | null {
  const material = resolvePeerIpcKeyMaterial(env, overrideSecret);
  if (!material) return null;
  return derivePeerIpcKey(material);
}

function buildCanonicalSigningInput(input: {
  timestamp: string;
  nonce: string;
  originBootId: string;
  topic: string;
  bodySha256: string;
}): string {
  return [
    `v${PEER_IPC_PROTOCOL_VERSION}`,
    "POST",
    PEER_IPC_MESSAGE_PATH,
    input.timestamp,
    input.nonce,
    input.originBootId,
    input.topic,
    input.bodySha256,
  ].join("\n");
}

function computeBodySha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function computeSignature(key: Buffer, canonicalInput: string): string {
  return createHmac("sha256", key).update(canonicalInput).digest("hex");
}

function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  if (!SHA256_HEX_RE.test(expectedHex) || !SHA256_HEX_RE.test(actualHex)) {
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(actualHex, "hex");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function singleHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
    return value[0].trim();
  }
  return null;
}

class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`Peer IPC body exceeded limit of ${limit} bytes`);
  }
}

async function readBoundedRawBody(req: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const preCaptured = (req as IncomingMessage & { rawBody?: unknown }).rawBody;
  if (Buffer.isBuffer(preCaptured)) {
    if (preCaptured.length > maxBodyBytes) {
      throw new BodyTooLargeError(maxBodyBytes);
    }
    return preCaptured;
  }
  if (req.readableEnded) {
    throw new Error("body_already_consumed");
  }
  const declaredLength = singleHeaderValue(req.headers["content-length"]);
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (!Number.isFinite(parsedLength) || parsedLength < 0) {
      throw new Error("invalid_content_length");
    }
    if (parsedLength > maxBodyBytes) {
      req.resume();
      throw new BodyTooLargeError(maxBodyBytes);
    }
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        req.resume();
        fail(new BodyTooLargeError(maxBodyBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new Error("request_aborted"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function sendJsonResponse(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent || res.writableEnded) return;
  const serialized = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(serialized));
  res.end(serialized);
}

type CachedPeerEntry = {
  peer: PeerInstanceRecord;
  expiresAt: number;
};

type CachedPeerList = {
  localBootId: string;
  peers: PeerInstanceRecord[];
  expiresAt: number;
};

function matchesBroadcastFilter(
  peer: PeerInstanceRecord,
  localBootId: string,
  filter?: PeerBroadcastFilter,
): boolean {
  if (peer.bootId === localBootId) return false;
  if (filter?.excludeBootIds?.includes(peer.bootId)) return false;
  if (filter?.cohortId !== undefined && peer.cohortId !== filter.cohortId) return false;
  if (filter?.processRole !== undefined) {
    const allowed = Array.isArray(filter.processRole) ? filter.processRole : [filter.processRole];
    if (!peer.processRole || !allowed.includes(peer.processRole)) return false;
  }
  return true;
}

export interface PeerIpcService {
  readonly localBootId: string;
  isConfigured(): boolean;
  registerTopicHandler<TPayload = unknown, TResult = unknown>(
    topic: string,
    handler: PeerTopicHandler<TPayload, TResult>,
  ): () => void;
  sendToPeer<TResult = unknown>(
    db: Db,
    targetBootId: string,
    topic: string,
    payload: unknown,
    options?: PeerSendOptions,
  ): Promise<PeerSendResult<TResult>>;
  broadcastToPeers<TResult = unknown>(
    db: Db,
    topic: string,
    payload: unknown,
    filter?: PeerBroadcastFilter,
    options?: PeerSendOptions,
  ): Promise<PeerBroadcastResult<TResult>>;
  handleNodeRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  createRouter(options?: { path?: string }): Router;
  invalidatePeerCache(db?: Db, bootId?: string): void;
  registerPeerEndpoint(
    db: Db,
    metadata?: Partial<ControllerPeerMetadata> & { pid?: number; processSpace?: string },
  ): Promise<boolean>;
  resetForTests(): void;
}

export function createPeerIpcService(options: PeerIpcServiceOptions = {}): PeerIpcService {
  const resolveLocalBootId = () =>
    typeof options.localBootId === "function"
      ? options.localBootId()
      : options.localBootId ?? currentControllerBootId();
  const resolveEnv = () =>
    typeof options.env === "function" ? options.env() : options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const defaultTimeoutMs = options.timeoutMs ?? PEER_IPC_DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? PEER_IPC_DEFAULT_MAX_BODY_BYTES;
  const replayWindowMs = options.replayWindowMs ?? PEER_IPC_REPLAY_WINDOW_MS;
  const peerCacheTtlMs = options.peerCacheTtlMs ?? PEER_IPC_PEER_CACHE_TTL_MS;
  const maxCachedPeers = Math.max(1, options.maxCachedPeers ?? PEER_IPC_PEER_CACHE_MAX);
  const maxNonces = options.maxNonces ?? PEER_IPC_NONCE_CACHE_MAX;
  const fetchImpl = options.fetchImpl ?? fetch;

  const topicHandlers = new Map<string, PeerTopicHandler<unknown, unknown>>();
  // Insertion-ordered bounded nonce cache; expired entries pruned lazily on insert (0 timers).
  const seenNonces = new Map<string, number>();
  let peerByBootCache = new WeakMap<Db, Map<string, CachedPeerEntry>>();
  let peerListCache = new WeakMap<Db, CachedPeerList>();
  let cachedSigningKey: { cacheKey: string; key: Buffer } | null = null;

  function getSigningKey(): Buffer | null {
    const material = resolvePeerIpcKeyMaterial(resolveEnv(), options.secret);
    if (!material) {
      cachedSigningKey = null;
      return null;
    }
    if (cachedSigningKey?.cacheKey === material.cacheKey) {
      return cachedSigningKey.key;
    }
    const key = derivePeerIpcKey(material);
    cachedSigningKey = { cacheKey: material.cacheKey, key };
    return key;
  }

  function isNonceSeen(key: string, currentMs: number): boolean {
    const existingExpiry = seenNonces.get(key);
    return existingExpiry !== undefined && existingExpiry > currentMs;
  }

  function recordNonceIfFresh(key: string, currentMs: number): "accepted" | "replay" | "capacity_exceeded" {
    // Lazily prune expired entries from the head of the insertion-ordered Map.
    for (const [entryKey, expiresAt] of seenNonces) {
      if (expiresAt > currentMs) break;
      seenNonces.delete(entryKey);
    }
    const existingExpiry = seenNonces.get(key);
    if (existingExpiry !== undefined && existingExpiry > currentMs) {
      return "replay";
    }
    // Never evict unexpired nonces: fail closed when at capacity so an attacker
    // or traffic spike cannot force replay protection to forget recent nonces.
    if (seenNonces.size >= maxNonces) {
      return "capacity_exceeded";
    }
    seenNonces.set(key, currentMs + replayWindowMs * 2);
    return "accepted";
  }

  function setPeerByBootCacheEntry(
    db: Db,
    peer: PeerInstanceRecord,
    currentMs: number,
    expiresAt: number,
  ): void {
    let map = peerByBootCache.get(db);
    if (!map) {
      map = new Map();
      peerByBootCache.set(db, map);
    }
    // Lazily prune expired entries from the head of the insertion-ordered Map (0 timers).
    for (const [entryBootId, entry] of map) {
      if (entry.expiresAt > currentMs) break;
      map.delete(entryBootId);
    }
    map.delete(peer.bootId);
    while (map.size >= maxCachedPeers) {
      const oldestBootId = map.keys().next().value;
      if (oldestBootId === undefined) break;
      map.delete(oldestBootId);
    }
    map.set(peer.bootId, { peer, expiresAt });
  }

  function invalidatePeerCache(db?: Db, bootId?: string): void {
    if (!db) {
      peerByBootCache = new WeakMap();
      peerListCache = new WeakMap();
      return;
    }
    if (bootId) {
      peerByBootCache.get(db)?.delete(bootId);
    } else {
      peerByBootCache.delete(db);
    }
    peerListCache.delete(db);
  }

  async function resolvePeerByBootId(db: Db, targetBootId: string): Promise<PeerInstanceRecord | null> {
    const currentMs = now();
    const dbCache = peerByBootCache.get(db);
    const cached = dbCache?.get(targetBootId);
    if (cached) {
      if (cached.expiresAt > currentMs) return cached.peer;
      dbCache?.delete(targetBootId);
    }

    const [row] = await db
      .select({
        bootId: controllerInstances.bootId,
        internalUrl: controllerInstances.internalUrl,
        processRole: controllerInstances.processRole,
        cohortId: controllerInstances.cohortId,
      })
      .from(controllerInstances)
      .where(
        and(
          eq(controllerInstances.bootId, targetBootId),
          isNull(controllerInstances.stoppedAt),
          isNull(controllerInstances.fencedAt),
          isNotNull(controllerInstances.internalUrl),
        ),
      )
      .limit(1);

    if (!row || !row.internalUrl) return null;
    const peer: PeerInstanceRecord = {
      bootId: row.bootId,
      internalUrl: row.internalUrl,
      processRole: row.processRole ?? null,
      cohortId: row.cohortId ?? null,
    };

    setPeerByBootCacheEntry(db, peer, currentMs, currentMs + peerCacheTtlMs);
    return peer;
  }

  async function listLivePeers(db: Db, localBootId: string): Promise<PeerInstanceRecord[]> {
    const currentMs = now();
    const cached = peerListCache.get(db);
    if (cached && cached.localBootId === localBootId && cached.expiresAt > currentMs) {
      return cached.peers;
    }

    const rows = await db
      .select({
        bootId: controllerInstances.bootId,
        internalUrl: controllerInstances.internalUrl,
        processRole: controllerInstances.processRole,
        cohortId: controllerInstances.cohortId,
      })
      .from(controllerInstances)
      .where(
        and(
          ne(controllerInstances.bootId, localBootId),
          isNull(controllerInstances.stoppedAt),
          isNull(controllerInstances.fencedAt),
          isNotNull(controllerInstances.internalUrl),
        ),
      );

    const peers: PeerInstanceRecord[] = rows
      .filter((row): row is typeof row & { internalUrl: string } => typeof row.internalUrl === "string" && row.internalUrl.length > 0)
      .map((row) => ({
        bootId: row.bootId,
        internalUrl: row.internalUrl,
        processRole: row.processRole ?? null,
        cohortId: row.cohortId ?? null,
      }));

    const expiresAt = currentMs + peerCacheTtlMs;
    peerListCache.set(db, { localBootId, peers, expiresAt });
    for (const peer of peers) {
      setPeerByBootCacheEntry(db, peer, currentMs, expiresAt);
    }
    return peers;
  }

  async function deliverSignedMessage<TResult>(
    db: Db,
    peer: PeerInstanceRecord,
    topic: string,
    bodyBuf: Buffer,
    bodySha256: string,
    key: Buffer,
    localBootId: string,
    timeoutMs: number,
  ): Promise<PeerSendResult<TResult>> {
    const validated = parsePeerInternalUrl(peer.internalUrl, {
      env: resolveEnv(),
      allowedOrigins: options.allowedOrigins,
    });
    if (!validated.ok) {
      invalidatePeerCache(db, peer.bootId);
      logger.warn(
        { targetBootId: peer.bootId, reason: validated.reason },
        "refusing peer IPC send to invalid internal_url",
      );
      return { ok: false, bootId: peer.bootId, reason: "invalid_internal_url", error: validated.reason };
    }

    const timestamp = String(now());
    const nonce = randomBytes(16).toString("hex");
    const canonical = buildCanonicalSigningInput({
      timestamp,
      nonce,
      originBootId: localBootId,
      topic,
      bodySha256,
    });
    const signature = computeSignature(key, canonical);
    const endpoint = `${validated.url}${PEER_IPC_MESSAGE_PATH}`;

    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [PEER_IPC_HEADERS.version]: PEER_IPC_PROTOCOL_VERSION,
          [PEER_IPC_HEADERS.bootId]: localBootId,
          [PEER_IPC_HEADERS.topic]: topic,
          [PEER_IPC_HEADERS.timestamp]: timestamp,
          [PEER_IPC_HEADERS.nonce]: nonce,
          [PEER_IPC_HEADERS.bodySha256]: bodySha256,
          [PEER_IPC_HEADERS.signature]: signature,
        },
        body: new Uint8Array(bodyBuf),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        if (response.status >= 500) {
          invalidatePeerCache(db, peer.bootId);
        }
        const text = await response.text().catch(() => "");
        let errorCode: string | undefined;
        try {
          const parsedErr = JSON.parse(text) as { error?: unknown };
          if (typeof parsedErr?.error === "string" && parsedErr.error.length > 0) {
            errorCode = parsedErr.error;
          }
        } catch {
          // Non-JSON error body from an intermediary/proxy.
        }
        return {
          ok: false,
          bootId: peer.bootId,
          reason: "http_error",
          status: response.status,
          ...(errorCode ? { errorCode } : {}),
          error: text.slice(0, 200) || `HTTP ${response.status}`,
        };
      }

      const data = await response.json().catch(() => null) as { result?: TResult } | null;
      return {
        ok: true,
        bootId: peer.bootId,
        status: response.status,
        ...(data && Object.hasOwn(data, "result") ? { result: data.result } : {}),
      };
    } catch (error) {
      invalidatePeerCache(db, peer.bootId);
      const isTimeout =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      logger.debug(
        { err: error, targetBootId: peer.bootId, topic },
        "peer IPC delivery failed",
      );
      return {
        ok: false,
        bootId: peer.bootId,
        reason: isTimeout ? "timeout" : "network_error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function sendToPeer<TResult = unknown>(
    db: Db,
    targetBootId: string,
    topic: string,
    payload: unknown,
    sendOptions?: PeerSendOptions,
  ): Promise<PeerSendResult<TResult>> {
    const localBootId = resolveLocalBootId();
    if (!targetBootId || targetBootId === localBootId) {
      return { ok: false, bootId: targetBootId, reason: "self" };
    }
    if (!TOPIC_RE.test(topic)) {
      return { ok: false, bootId: targetBootId, reason: "invalid_topic" };
    }
    const key = getSigningKey();
    if (!key) {
      return { ok: false, bootId: targetBootId, reason: "missing_secret" };
    }
    const bodyBuf = Buffer.from(JSON.stringify(payload ?? null), "utf8");
    if (bodyBuf.length > maxBodyBytes) {
      return { ok: false, bootId: targetBootId, reason: "payload_too_large" };
    }

    let peer: PeerInstanceRecord | null;
    try {
      peer = await resolvePeerByBootId(db, targetBootId);
    } catch (error) {
      logger.warn({ err: error, targetBootId, topic }, "peer IPC lookup failed");
      return {
        ok: false,
        bootId: targetBootId,
        reason: "network_error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!peer) {
      return { ok: false, bootId: targetBootId, reason: "peer_not_found" };
    }

    const bodySha256 = computeBodySha256(bodyBuf);
    return await deliverSignedMessage<TResult>(
      db,
      peer,
      topic,
      bodyBuf,
      bodySha256,
      key,
      localBootId,
      sendOptions?.timeoutMs ?? defaultTimeoutMs,
    );
  }

  async function broadcastToPeers<TResult = unknown>(
    db: Db,
    topic: string,
    payload: unknown,
    filter?: PeerBroadcastFilter,
    sendOptions?: PeerSendOptions,
  ): Promise<PeerBroadcastResult<TResult>> {
    if (!TOPIC_RE.test(topic)) {
      return { attempted: 0, delivered: 0, failed: 0, results: [] };
    }
    const key = getSigningKey();
    if (!key) {
      return { attempted: 0, delivered: 0, failed: 0, results: [] };
    }
    const bodyBuf = Buffer.from(JSON.stringify(payload ?? null), "utf8");
    if (bodyBuf.length > maxBodyBytes) {
      return { attempted: 0, delivered: 0, failed: 0, results: [] };
    }

    const localBootId = resolveLocalBootId();
    let livePeers: PeerInstanceRecord[];
    try {
      livePeers = await listLivePeers(db, localBootId);
    } catch (error) {
      logger.warn({ err: error, topic }, "peer IPC broadcast peer lookup failed");
      return { attempted: 0, delivered: 0, failed: 0, results: [] };
    }

    const targets = livePeers.filter((peer) => matchesBroadcastFilter(peer, localBootId, filter));
    if (targets.length === 0) {
      return { attempted: 0, delivered: 0, failed: 0, results: [] };
    }

    const bodySha256 = computeBodySha256(bodyBuf);
    const timeoutMs = sendOptions?.timeoutMs ?? defaultTimeoutMs;
    const settled = await Promise.all(
      targets.map((peer) =>
        deliverSignedMessage<TResult>(db, peer, topic, bodyBuf, bodySha256, key, localBootId, timeoutMs),
      ),
    );
    const delivered = settled.filter((r) => r.ok).length;
    return {
      attempted: settled.length,
      delivered,
      failed: settled.length - delivered,
      results: settled,
    };
  }

  async function handleVerifiedDispatch(
    req: IncomingMessage,
    res: ServerResponse,
    enforcePath: boolean,
  ): Promise<void> {
    if (enforcePath && req.url !== PEER_IPC_MESSAGE_PATH) {
      sendJsonResponse(res, 404, { ok: false, error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      sendJsonResponse(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    const key = getSigningKey();
    if (!key) {
      sendJsonResponse(res, 503, { ok: false, error: "peer_ipc_unconfigured" });
      return;
    }

    const version = singleHeaderValue(req.headers[PEER_IPC_HEADERS.version]);
    const originBootId = singleHeaderValue(req.headers[PEER_IPC_HEADERS.bootId]);
    const topic = singleHeaderValue(req.headers[PEER_IPC_HEADERS.topic]);
    const timestamp = singleHeaderValue(req.headers[PEER_IPC_HEADERS.timestamp]);
    const nonce = singleHeaderValue(req.headers[PEER_IPC_HEADERS.nonce]);
    const bodySha256Header = singleHeaderValue(req.headers[PEER_IPC_HEADERS.bodySha256]);
    const signatureHeader = singleHeaderValue(req.headers[PEER_IPC_HEADERS.signature]);

    if (
      version !== PEER_IPC_PROTOCOL_VERSION ||
      !originBootId || !BOOT_ID_RE.test(originBootId) ||
      !topic || !TOPIC_RE.test(topic) ||
      !timestamp || !TIMESTAMP_RE.test(timestamp) ||
      !nonce || !NONCE_RE.test(nonce) ||
      !bodySha256Header || !SHA256_HEX_RE.test(bodySha256Header) ||
      !signatureHeader || !SHA256_HEX_RE.test(signatureHeader)
    ) {
      sendJsonResponse(res, 401, { ok: false, error: "invalid_auth_headers" });
      return;
    }

    const currentMs = now();
    const timestampMs = Number(timestamp);
    if (!Number.isSafeInteger(timestampMs) || Math.abs(currentMs - timestampMs) > replayWindowMs) {
      sendJsonResponse(res, 401, { ok: false, error: "timestamp_out_of_window" });
      return;
    }

    // Verify header signature BEFORE reading up to maxBodyBytes of request body
    // so unauthenticated callers cannot force body buffering or SHA-256 work.
    const canonical = buildCanonicalSigningInput({
      timestamp,
      nonce,
      originBootId,
      topic,
      bodySha256: bodySha256Header,
    });
    const expectedSignature = computeSignature(key, canonical);
    if (!timingSafeHexEqual(expectedSignature, signatureHeader)) {
      sendJsonResponse(res, 401, { ok: false, error: "invalid_signature" });
      return;
    }

    const nonceKey = `${originBootId}:${nonce}`;
    if (isNonceSeen(nonceKey, currentMs)) {
      sendJsonResponse(res, 401, { ok: false, error: "replay_detected" });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBoundedRawBody(req, maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJsonResponse(res, 413, { ok: false, error: "payload_too_large" });
        return;
      }
      sendJsonResponse(res, 400, { ok: false, error: "body_read_failed" });
      return;
    }

    const actualBodySha256 = computeBodySha256(rawBody);
    if (!timingSafeHexEqual(actualBodySha256, bodySha256Header)) {
      sendJsonResponse(res, 401, { ok: false, error: "body_digest_mismatch" });
      return;
    }

    // Record nonce ONLY after both signature and body digest verification succeed
    // so unauthenticated or tampered requests cannot pollute the nonce table.
    // Fail closed with 429 if the nonce cache is full of unexpired entries.
    const nonceResult = recordNonceIfFresh(nonceKey, currentMs);
    if (nonceResult === "replay") {
      sendJsonResponse(res, 401, { ok: false, error: "replay_detected" });
      return;
    }
    if (nonceResult === "capacity_exceeded") {
      sendJsonResponse(res, 429, { ok: false, error: "nonce_cache_full" });
      return;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : null;
    } catch {
      sendJsonResponse(res, 400, { ok: false, error: "invalid_json" });
      return;
    }

    const handler = topicHandlers.get(topic);
    if (!handler) {
      sendJsonResponse(res, 404, { ok: false, error: "unknown_topic", topic });
      return;
    }

    try {
      const result = await trackIdleWork(
        Promise.resolve().then(() =>
          handler(parsedPayload, {
            topic,
            originBootId,
            timestampMs,
            nonce,
            receivedAtMs: currentMs,
          }),
        ),
      );
      sendJsonResponse(res, 200, result === undefined ? { ok: true } : { ok: true, result });
    } catch (error) {
      logger.warn({ err: error, topic, originBootId }, "peer IPC topic handler failed");
      sendJsonResponse(res, 500, { ok: false, error: "handler_failed" });
    }
  }

  function registerTopicHandler<TPayload = unknown, TResult = unknown>(
    topic: string,
    handler: PeerTopicHandler<TPayload, TResult>,
  ): () => void {
    if (!TOPIC_RE.test(topic)) {
      throw new Error(`Invalid peer IPC topic: ${topic}`);
    }
    const wrapped = handler as PeerTopicHandler<unknown, unknown>;
    topicHandlers.set(topic, wrapped);
    return () => {
      if (topicHandlers.get(topic) === wrapped) {
        topicHandlers.delete(topic);
      }
    };
  }

  function createRouter(routerOptions: { path?: string } = {}): Router {
    const router = Router();
    const mountPath = routerOptions.path ?? PEER_IPC_MESSAGE_PATH;
    router.all(mountPath, (req: Request, res: Response) => handleVerifiedDispatch(req, res, false));
    return router;
  }

  async function registerPeerEndpoint(
    db: Db,
    metadata?: Partial<ControllerPeerMetadata> & { pid?: number; processSpace?: string },
  ): Promise<boolean> {
    const env = resolveEnv();
    const resolved = resolveControllerPeerMetadata(env, options.allowedOrigins);
    const internalUrl = metadata?.internalUrl !== undefined
      ? (metadata.internalUrl === null ? null : normalizePeerInternalUrl(metadata.internalUrl, { env, allowedOrigins: options.allowedOrigins }))
      : resolved.internalUrl;
    const processRole = metadata?.processRole !== undefined ? metadata.processRole : resolved.processRole;
    const cohortId = metadata?.cohortId !== undefined ? metadata.cohortId : resolved.cohortId;
    const bootId = resolveLocalBootId();

    // Insert with lease_expires_at = now() (not in the future) so an idle peer
    // registering its internal endpoint never blocks scale-to-zero idle sleep.
    const rows = await db.execute(sql`
      insert into controller_instances (boot_id, process_space, pid, lease_expires_at, internal_url, process_role, cohort_id)
      values (
        ${bootId},
        ${metadata?.processSpace ?? currentProcessSpaceHash()},
        ${metadata?.pid ?? process.pid},
        now(),
        ${internalUrl},
        ${processRole},
        ${cohortId}
      )
      on conflict (boot_id) do update set
        internal_url = coalesce(${internalUrl}, controller_instances.internal_url),
        process_role = coalesce(${processRole}, controller_instances.process_role),
        cohort_id = coalesce(${cohortId}, controller_instances.cohort_id)
      where controller_instances.fenced_at is null and controller_instances.stopped_at is null
      returning boot_id
    `) as unknown as Array<{ boot_id: string }>;

    invalidatePeerCache(db, bootId);
    return rows.length > 0;
  }

  function resetForTests(): void {
    topicHandlers.clear();
    seenNonces.clear();
    cachedSigningKey = null;
    invalidatePeerCache();
  }

  return {
    get localBootId() {
      return resolveLocalBootId();
    },
    isConfigured: () => getSigningKey() !== null,
    registerTopicHandler,
    sendToPeer,
    broadcastToPeers,
    handleNodeRequest: (req, res) => handleVerifiedDispatch(req, res, true),
    createRouter,
    invalidatePeerCache,
    registerPeerEndpoint,
    resetForTests,
  };
}

const defaultPeerIpc = createPeerIpcService();

export function peerIpcConfigured(): boolean {
  return defaultPeerIpc.isConfigured();
}

export function registerPeerTopicHandler<TPayload = unknown, TResult = unknown>(
  topic: string,
  handler: PeerTopicHandler<TPayload, TResult>,
): () => void {
  return defaultPeerIpc.registerTopicHandler(topic, handler);
}

export function sendToPeer<TResult = unknown>(
  db: Db,
  targetBootId: string,
  topic: string,
  payload: unknown,
  options?: PeerSendOptions,
): Promise<PeerSendResult<TResult>> {
  return defaultPeerIpc.sendToPeer<TResult>(db, targetBootId, topic, payload, options);
}

export function broadcastToPeers<TResult = unknown>(
  db: Db,
  topic: string,
  payload: unknown,
  filter?: PeerBroadcastFilter,
  options?: PeerSendOptions,
): Promise<PeerBroadcastResult<TResult>> {
  return defaultPeerIpc.broadcastToPeers<TResult>(db, topic, payload, filter, options);
}

export function createPeerIpcHttpHandler(): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return (req, res) => defaultPeerIpc.handleNodeRequest(req, res);
}

export function createPeerIpcRouter(options?: { path?: string }): Router {
  return defaultPeerIpc.createRouter(options);
}

export function invalidatePeerUrlCache(db?: Db, bootId?: string): void {
  defaultPeerIpc.invalidatePeerCache(db, bootId);
}

export function registerPeerEndpoint(
  db: Db,
  metadata?: Partial<ControllerPeerMetadata> & { pid?: number; processSpace?: string },
): Promise<boolean> {
  return defaultPeerIpc.registerPeerEndpoint(db, metadata);
}

export function resetPeerIpcForTests(): void {
  defaultPeerIpc.resetForTests();
}
