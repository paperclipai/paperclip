import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { AgentAppearance, AgentAvatarSize, AgentAvatarBackground, AgentAvatarView, CharacterState } from "@paperclipai/shared";
import type { StorageProvider } from "../storage/types.js";
import { createInviteRateLimiter } from "./invite-rate-limit.js";
import { createAgentAvatarPool } from "./agent-avatar-pool.js";

export interface AgentAvatarRequest {
  appearance: AgentAppearance;
  size: AgentAvatarSize;
  scale: 1 | 2;
  pose: CharacterState;
  muted: boolean;
  background?: AgentAvatarBackground;
  view?: AgentAvatarView;
}

export interface AgentAvatarResult {
  bytes: Buffer;
  byteSize: number;
  etag: string;
  readonly stream: Readable;
}

export interface AgentAvatarServiceOptions {
  maxCacheBytes?: number;
}

export const DEFAULT_AGENT_AVATAR_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_AGENT_AVATAR_OBJECT_BYTES = 8 * 1024 * 1024;

export function avatarCacheKey(request: AgentAvatarRequest) {
  const { appearance, size, scale, pose, muted, background, view } = request;
  return `generated-agent-avatars/${appearance.characterVersion}/${muted ? "muted-dream" : appearance.paletteId}/${pose}-${size}-${scale}${background === "paperclip-dark" ? "-paperclip-dark-v1" : ""}${view === "portrait" ? "-portrait-v1" : ""}.png`;
}

export class AvatarAdmissionError extends Error {
  constructor(public readonly retryAfterSeconds: number) { super("Too many cold avatar requests"); }
}

type CacheMetadata = { sha256: string; byteSize: number };
type CachedAvatarEntry = { bytes: Buffer; byteSize: number; etag: string };

function isStorageObjectMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (candidate.status === 404 || candidate.statusCode === 404 || candidate.$metadata?.httpStatusCode === 404) {
    return true;
  }
  return (
    typeof candidate.name === "string" && ["NoSuchKey", "NotFound"].includes(candidate.name)
  ) || (
    typeof candidate.code === "string" && ["NoSuchKey", "NotFound", "ENOENT", "ENOTDIR"].includes(candidate.code)
  );
}

async function readCachedObjectFromStorage(storage: StorageProvider, key: string): Promise<CachedAvatarEntry | null> {
  let object;
  try {
    object = await storage.getObject({ objectKey: key });
  } catch (error) {
    if (isStorageObjectMissing(error)) return null;
    throw error;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of object.stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.length;
      if (total > MAX_AGENT_AVATAR_OBJECT_BYTES) {
        object.stream.destroy();
        return null;
      }
      chunks.push(buf);
    }
  } catch (error) {
    object.stream.destroy();
    if (isStorageObjectMissing(error)) return null;
    throw error;
  }
  if (total === 0) return null;
  if (typeof object.contentLength === "number" && object.contentLength >= 0 && total !== object.contentLength) {
    return null;
  }
  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, byteSize: bytes.length, etag: `"${sha256}"` };
}

function toAvatarResult(entry: CachedAvatarEntry): AgentAvatarResult {
  return {
    bytes: entry.bytes,
    byteSize: entry.byteSize,
    etag: entry.etag,
    get stream() {
      return Readable.from(entry.bytes);
    },
  };
}

export function createAgentAvatarService(
  storage: StorageProvider,
  render?: (request: AgentAvatarRequest) => Promise<Buffer>,
  options?: AgentAvatarServiceOptions,
) {
  const pool = render ? undefined : createAgentAvatarPool();
  const maxCacheBytes = Math.max(0, options?.maxCacheBytes ?? DEFAULT_AGENT_AVATAR_CACHE_BYTES);
  const memoryCache = new Map<string, CachedAvatarEntry>();
  let cachedBytes = 0;
  const pending = new Map<string, Promise<CachedAvatarEntry>>();
  // Only cold keys consume admission; warm images and single-flight joiners
  // remain available. Leave at least half the pool queue for other clients.
  const activeByClient = new Map<string, number>();
  const limiter = createInviteRateLimiter({ maxRequests: 256 });

  function readMemoryCache(key: string): CachedAvatarEntry | undefined {
    const hit = memoryCache.get(key);
    if (!hit) return undefined;
    memoryCache.delete(key);
    memoryCache.set(key, hit);
    return hit;
  }

  function writeMemoryCache(key: string, entry: CachedAvatarEntry): void {
    const existing = memoryCache.get(key);
    if (existing) {
      cachedBytes -= existing.byteSize;
      memoryCache.delete(key);
    }
    if (maxCacheBytes <= 0 || entry.byteSize > maxCacheBytes) return;
    while (cachedBytes + entry.byteSize > maxCacheBytes && memoryCache.size > 0) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = memoryCache.get(oldestKey);
      memoryCache.delete(oldestKey);
      if (oldest) cachedBytes -= oldest.byteSize;
    }
    memoryCache.set(key, entry);
    cachedBytes += entry.byteSize;
  }

  async function loadOrRender(request: AgentAvatarRequest, key: string, client: string): Promise<CachedAvatarEntry> {
    const cached = readMemoryCache(key);
    if (cached) return cached;

    const stored = await readCachedObjectFromStorage(storage, key);
    if (stored) {
      writeMemoryCache(key, stored);
      return stored;
    }

    const active = activeByClient.get(client) ?? 0;
    if (active >= 32) throw new AvatarAdmissionError(5);
    const admission = limiter.consume(client);
    if (!admission.allowed) throw new AvatarAdmissionError(admission.retryAfterSeconds);
    activeByClient.set(client, active + 1);
    try {
      const bytes = await (render ?? pool!.render)(request);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const metadata: CacheMetadata = { sha256, byteSize: bytes.length };
      const metadataKey = `${key}.json`;
      // Both providers publish whole objects atomically. Publish metadata last so
      // readers never consider an unfinished image a completed cache entry.
      await storage.putObject({ objectKey: key, body: bytes, contentLength: bytes.length, contentType: "image/png" });
      const encoded = Buffer.from(JSON.stringify(metadata));
      await storage.putObject({ objectKey: metadataKey, body: encoded, contentLength: encoded.length, contentType: "application/json" });
      const entry: CachedAvatarEntry = { bytes, byteSize: bytes.length, etag: `"${sha256}"` };
      writeMemoryCache(key, entry);
      return entry;
    } finally {
      const remaining = (activeByClient.get(client) ?? 1) - 1;
      if (remaining) activeByClient.set(client, remaining);
      else activeByClient.delete(client);
    }
  }

  return {
    async get(request: AgentAvatarRequest, client = "unknown"): Promise<AgentAvatarResult> {
      const key = avatarCacheKey(request);
      const hit = readMemoryCache(key);
      if (hit) return toAvatarResult(hit);
      let inflight = pending.get(key);
      if (!inflight) {
        inflight = loadOrRender(request, key, client).finally(() => pending.delete(key));
        pending.set(key, inflight);
      }
      return toAvatarResult(await inflight);
    },
    async close() { await pool?.close(); },
  };
}
