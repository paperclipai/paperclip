import type { Readable } from "node:stream";
import type { GetObjectResult, StorageService } from "../storage/types.js";

export const MAX_CACHEABLE_ASSET_BYTES = 256 * 1024;
export const DEFAULT_ASSET_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const SHA256_HEX_ETAG_PATTERN = /^[a-f0-9]{64}$/;

export function hasValidAssetSha256Etag(sha256: string | null | undefined): sha256 is string {
  return typeof sha256 === "string" && SHA256_HEX_ETAG_PATTERN.test(sha256);
}

/**
 * RFC 9110 §13.1.2 weak entity-tag match for `If-None-Match`.
 * Supports `*`, `"<sha256>"`, `W/"<sha256>"`, and comma-separated entity-tag lists.
 */
export function matchesIfNoneMatch(
  headerValue: string | string[] | undefined,
  expectedSha256: string,
): boolean {
  if (!headerValue || !hasValidAssetSha256Etag(expectedSha256)) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  if (raw.trim() === "*") return true;

  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === " " || raw[i] === "\t" || raw[i] === ",")) {
      i += 1;
    }
    if (i >= len) break;

    if (raw[i] === "*") {
      let j = i + 1;
      while (j < len && (raw[j] === " " || raw[j] === "\t")) j += 1;
      if (j >= len || raw[j] === ",") return true;
    }

    if (raw.startsWith("W/", i)) {
      i += 2;
    }

    if (raw[i] !== '"') {
      while (i < len && raw[i] !== ",") i += 1;
      continue;
    }

    const tagStart = i + 1;
    const closeQuote = raw.indexOf('"', tagStart);
    if (closeQuote === -1) return false;

    const candidate = raw.slice(tagStart, closeQuote);
    i = closeQuote + 1;
    while (i < len && (raw[i] === " " || raw[i] === "\t")) i += 1;
    if (i >= len || raw[i] === ",") {
      if (candidate === expectedSha256) return true;
    } else {
      while (i < len && raw[i] !== ",") i += 1;
    }
  }

  return false;
}

export interface CachedAssetContent {
  body: Buffer;
  contentType?: string;
}

export interface LoadedAssetContent extends CachedAssetContent {
  cached: boolean;
}

export class AssetCacheOversizeStreamError extends Error {
  constructor() {
    super("Asset stream exceeded cacheable entry byte limit");
    this.name = "AssetCacheOversizeStreamError";
  }
}

function readBoundedStream(stream: Readable, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let ended = false;

    const cleanup = () => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!stream.destroyed) {
        stream.destroy();
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        fail(new AssetCacheOversizeStreamError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      ended = true;
      if (settled) return;
      settled = true;
      cleanup();
      resolve(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      if (!ended && !settled) {
        fail(new Error("Asset stream closed before completion"));
      }
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("close", onClose);
  });
}

export interface AssetContentCacheOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

export interface AssetContentCache {
  get(key: string): CachedAssetContent | undefined;
  getOrLoad(
    key: string,
    expectedByteSize: number,
    loader: () => Promise<GetObjectResult>,
  ): Promise<LoadedAssetContent>;
  readonly totalBytes: number;
  readonly size: number;
}

export function createAssetContentCache(options?: AssetContentCacheOptions): AssetContentCache {
  const maxEntryBytes = options?.maxEntryBytes ?? MAX_CACHEABLE_ASSET_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_ASSET_CACHE_MAX_TOTAL_BYTES;
  const entries = new Map<string, CachedAssetContent>();
  const inFlight = new Map<string, Promise<LoadedAssetContent>>();
  let currentTotalBytes = 0;

  function get(key: string): CachedAssetContent | undefined {
    const existing = entries.get(key);
    if (!existing) return undefined;
    entries.delete(key);
    entries.set(key, existing);
    return existing;
  }

  function set(key: string, entry: CachedAssetContent): void {
    const byteLength = entry.body.byteLength;
    if (byteLength <= 0 || byteLength > maxEntryBytes || byteLength > maxTotalBytes) {
      return;
    }

    const previous = entries.get(key);
    if (previous) {
      currentTotalBytes -= previous.body.byteLength;
      entries.delete(key);
    }

    while (entries.size > 0 && currentTotalBytes + byteLength > maxTotalBytes) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) {
        currentTotalBytes -= oldest.body.byteLength;
      }
    }

    entries.set(key, entry);
    currentTotalBytes += byteLength;
  }

  function getOrLoad(
    key: string,
    expectedByteSize: number,
    loader: () => Promise<GetObjectResult>,
  ): Promise<LoadedAssetContent> {
    const cached = get(key);
    if (cached) {
      return Promise.resolve({ ...cached, cached: true });
    }

    const existingInFlight = inFlight.get(key);
    if (existingInFlight) {
      return existingInFlight;
    }

    const loadPromise = (async (): Promise<LoadedAssetContent> => {
      const object = await loader();
      const body = await readBoundedStream(object.stream, maxEntryBytes);
      const isCompleteCacheableBody =
        expectedByteSize > 0
        && body.byteLength === expectedByteSize
        && body.byteLength <= maxEntryBytes;

      if (isCompleteCacheableBody) {
        set(key, { body, contentType: object.contentType });
        return { body, contentType: object.contentType, cached: true };
      }

      return { body, contentType: object.contentType, cached: false };
    })();

    inFlight.set(key, loadPromise);
    void loadPromise.then(
      () => {
        if (inFlight.get(key) === loadPromise) inFlight.delete(key);
      },
      () => {
        if (inFlight.get(key) === loadPromise) inFlight.delete(key);
      },
    );

    return loadPromise;
  }

  return {
    get,
    getOrLoad,
    get totalBytes() {
      return currentTotalBytes;
    },
    get size() {
      return entries.size;
    },
  };
}

const cacheByStorage = new WeakMap<StorageService, AssetContentCache>();

export function getAssetContentCache(storage: StorageService): AssetContentCache {
  let cache = cacheByStorage.get(storage);
  if (!cache) {
    cache = createAssetContentCache();
    cacheByStorage.set(storage, cache);
  }
  return cache;
}
