import { Readable } from "node:stream";
import sharp from "sharp";
import type { GetObjectResult, StorageService } from "../storage/types.js";

export const MAX_CACHEABLE_ASSET_BYTES = 256 * 1024;
export const DEFAULT_ASSET_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_ASSET_CACHE_LOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_LOADS = 16;
export const DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_COMPUTES = 4;
export const DEFAULT_ASSET_CACHE_MAX_COMPUTE_SOURCE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_ASSET_CACHE_MAX_QUEUED_COMPUTES = 32;
const MAX_UNCACHEABLE_COMPUTE_KEYS = 4096;

const SHA256_HEX_ETAG_PATTERN = /^[a-f0-9]{64}$/;
const ASSET_ETAG_TOKEN_PATTERN = /^[a-f0-9]{64}(?:-s\d+(?:-webp)?)?$/;
const RESIZABLE_RASTER_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);
const WEBP_NEGOTIABLE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
]);
const ACCEPT_Q_VALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
// Cap single raster inputs at 8 MP (e.g. 2880x1800 / 3024x1964 Retina screenshots, <=32 MiB RGBA)
// while bounding total process-wide concurrent native sharp RGBA decode memory to <=32 MiB.
export const MAX_RESIZABLE_INPUT_PIXELS = 8_388_608;
export const MAX_CONCURRENT_RESIZE_DECODE_BYTES = 32 * 1024 * 1024;

let activeResizeDecodeBytes = 0;
const resizeDecodeWaiters: Array<{
  bytes: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
}> = [];

function drainResizeDecodeWaiters(): void {
  while (resizeDecodeWaiters.length > 0) {
    const next = resizeDecodeWaiters[0]!;
    if (next.signal?.aborted) {
      resizeDecodeWaiters.shift();
      if (next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
      next.reject(new AssetCacheClientAbortedError());
      continue;
    }
    if (activeResizeDecodeBytes + next.bytes > MAX_CONCURRENT_RESIZE_DECODE_BYTES) {
      break;
    }
    resizeDecodeWaiters.shift();
    if (next.onAbort) next.signal?.removeEventListener("abort", next.onAbort);
    activeResizeDecodeBytes += next.bytes;
    next.resolve(makeResizeDecodeRelease(next.bytes));
  }
}

function makeResizeDecodeRelease(bytes: number): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeResizeDecodeBytes = Math.max(0, activeResizeDecodeBytes - bytes);
    drainResizeDecodeWaiters();
  };
}

function acquireResizeDecodeBudget(bytes: number, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) {
    return Promise.reject(new AssetCacheClientAbortedError());
  }
  const cost = Math.min(Math.max(1, bytes), MAX_CONCURRENT_RESIZE_DECODE_BYTES);
  if (resizeDecodeWaiters.length === 0 && activeResizeDecodeBytes + cost <= MAX_CONCURRENT_RESIZE_DECODE_BYTES) {
    activeResizeDecodeBytes += cost;
    return Promise.resolve(makeResizeDecodeRelease(cost));
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: (typeof resizeDecodeWaiters)[number] = { bytes: cost, signal, resolve, reject };
    if (signal) {
      waiter.onAbort = () => {
        const idx = resizeDecodeWaiters.indexOf(waiter);
        if (idx !== -1) {
          resizeDecodeWaiters.splice(idx, 1);
          drainResizeDecodeWaiters();
        }
        reject(new AssetCacheClientAbortedError());
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    resizeDecodeWaiters.push(waiter);
  });
}

/**
 * Only server-owned company logo (`<companyId>/assets/companies/...`), agent
 * avatar (`<companyId>/agent-avatars/...`), and image-validated user profile
 * avatar (`<companyId>/assets/profiles/<userId>/...`) object keys may use
 * private browser revalidation (`Cache-Control: private, no-cache` / `304`) or
 * reside in the process-wide LRU. Task, draft, agent-prompt (`assets/agents`),
 * record, project, and captured API assets stay `private, no-store` and uncached.
 */
export function hasValidAssetSha256Etag(sha256: string | null | undefined): sha256 is string {
  return typeof sha256 === "string" && SHA256_HEX_ETAG_PATTERN.test(sha256);
}

export function hasValidAssetEtagToken(token: string | null | undefined): token is string {
  return typeof token === "string" && ASSET_ETAG_TOKEN_PATTERN.test(token);
}

export type AssetThumbnailFormat = "orig" | "webp";

export function formatAssetEtagToken(
  sha256: string,
  thumbnailSize?: number | null,
  format: AssetThumbnailFormat = "orig",
): string {
  if (!thumbnailSize) return sha256;
  return format === "webp" ? `${sha256}-s${thumbnailSize}-webp` : `${sha256}-s${thumbnailSize}`;
}

export function isResizableRasterContentType(contentType: string | null | undefined): boolean {
  if (typeof contentType !== "string") return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return RESIZABLE_RASTER_CONTENT_TYPES.has(mediaType);
}

export function isWebpNegotiableContentType(contentType: string | null | undefined): boolean {
  if (typeof contentType !== "string") return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return WEBP_NEGOTIABLE_CONTENT_TYPES.has(mediaType);
}

export function acceptsWebp(acceptHeader: string | string[] | undefined): boolean {
  if (!acceptHeader) return false;
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : acceptHeader;
  for (const part of raw.split(",")) {
    const segments = part.split(";");
    const mediaType = segments[0]?.trim().toLowerCase();
    if (mediaType !== "image/webp") continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eqIdx = param.indexOf("=");
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== "q") continue;
      const val = param.slice(eqIdx + 1).trim();
      if (!ACCEPT_Q_VALUE_PATTERN.test(val)) {
        valid = false;
        break;
      }
      q = Number.parseFloat(val);
    }
    if (valid && q > 0) return true;
  }
  return false;
}

export async function tryResizeRasterAssetImage(
  source: Buffer,
  contentType: string,
  targetSize: number,
  signal?: AbortSignal,
  options?: { preferWebp?: boolean },
): Promise<{ body: Buffer; contentType: string } | null> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new AssetCacheClientAbortedError();
  }
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!RESIZABLE_RASTER_CONTENT_TYPES.has(mediaType)) return null;
  const sourceOutputContentType = mediaType === "image/jpg" ? "image/jpeg" : mediaType;
  const encodeAsWebp = Boolean(options?.preferWebp) && sourceOutputContentType !== "image/webp";
  const outputContentType = encodeAsWebp ? "image/webp" : sourceOutputContentType;
  try {
    const image = sharp(source, { limitInputPixels: MAX_RESIZABLE_INPUT_PIXELS });
    const metadata = await image.metadata();
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new AssetCacheClientAbortedError();
    }
    if (!["png", "jpeg", "webp"].includes(metadata.format ?? "")) return null;
    if ((metadata.pages ?? 1) > 1) return null;
    if (
      metadata.width
      && metadata.height
      && metadata.width * metadata.height > MAX_RESIZABLE_INPUT_PIXELS
    ) {
      return null;
    }
    if (
      !encodeAsWebp
      && metadata.width
      && metadata.height
      && metadata.width <= targetSize
      && metadata.height <= targetSize
      && (!metadata.orientation || metadata.orientation === 1)
      && source.byteLength <= MAX_CACHEABLE_ASSET_BYTES
    ) {
      return { body: source, contentType: outputContentType };
    }
    const decodedRgbaBytes =
      metadata.width && metadata.height
        ? metadata.width * metadata.height * 4
        : MAX_CONCURRENT_RESIZE_DECODE_BYTES;
    const releaseDecodeBudget = await acquireResizeDecodeBudget(decodedRgbaBytes, signal);
    try {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new AssetCacheClientAbortedError();
      }
      const pipeline = image
        .rotate()
        .resize(targetSize, targetSize, { fit: "inside", withoutEnlargement: true });
      let body: Buffer;
      if (encodeAsWebp) {
        body = await pipeline.webp({ quality: 82 }).toBuffer();
      } else if (outputContentType === "image/jpeg") {
        body = await pipeline.jpeg({ quality: 85 }).toBuffer();
      } else if (outputContentType === "image/webp") {
        body = await pipeline.webp({ quality: 85 }).toBuffer();
      } else {
        body = await pipeline.png({ compressionLevel: 9 }).toBuffer();
      }
      return { body, contentType: outputContentType };
    } finally {
      releaseDecodeBudget();
    }
  } catch (err) {
    if (err instanceof AssetCacheClientAbortedError || signal?.aborted) {
      throw err;
    }
    return null;
  }
}

export function isCacheableAssetObjectKey(objectKey: string | null | undefined): boolean {
  if (typeof objectKey !== "string" || !objectKey) return false;
  const parts = objectKey.split("/");
  if (!parts[0]) return false;
  if (parts[1] === "agent-avatars" && Boolean(parts[2]) && parts.length >= 4) {
    return true;
  }
  if (parts[1] === "assets" && parts[2] === "companies" && Boolean(parts[3])) {
    return true;
  }
  if (parts[1] === "assets" && parts[2] === "profiles" && Boolean(parts[3]) && parts.length >= 5) {
    return true;
  }
  return false;
}

/**
 * RFC 9110 §13.1.2 weak entity-tag match for `If-None-Match`.
 * Supports `*`, `"<sha256>"`, `W/"<sha256>"`, and comma-separated entity-tag lists.
 */
export function matchesIfNoneMatch(
  headerValue: string | string[] | undefined,
  expectedEtagToken: string,
): boolean {
  if (!headerValue || !hasValidAssetEtagToken(expectedEtagToken)) return false;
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
      if (candidate === expectedEtagToken) return true;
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

export type LoadedAssetResult =
  | {
    kind: "buffer";
    body: Buffer;
    contentType?: string;
    cached: boolean;
  }
  | {
    kind: "stream";
    stream: Readable;
    contentType?: string;
    contentLength?: number;
  };

export class AssetCacheBypassError extends Error {
  constructor() {
    super("Asset cache cold-load budget exhausted; fall back to direct streaming");
    this.name = "AssetCacheBypassError";
  }
}

export class AssetCacheClientAbortedError extends Error {
  constructor() {
    super("Asset read aborted because waiting client disconnected");
    this.name = "AssetCacheClientAbortedError";
  }
}

function createHandoffStream(prefixChunks: Buffer[], remainder: Readable): Readable {
  let bufferedError: Error | null = null;
  let consumingRemainder = false;
  const onRemainderError = (err: Error) => {
    if (!consumingRemainder) {
      bufferedError = err;
    }
  };
  remainder.on("error", onRemainderError);

  const combined = Readable.from(
    (async function* () {
      if (bufferedError) {
        throw bufferedError;
      }
      for (const chunk of prefixChunks) {
        if (bufferedError) {
          throw bufferedError;
        }
        yield chunk;
      }
      if (bufferedError) {
        throw bufferedError;
      }
      consumingRemainder = true;
      for await (const chunk of remainder) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
    })(),
  );
  combined.on("close", () => {
    remainder.removeListener("error", onRemainderError);
    if (!remainder.destroyed) {
      remainder.destroy();
    }
  });
  return combined;
}

type BoundedStreamReadResult =
  | { kind: "buffer"; body: Buffer }
  | { kind: "overflow"; stream: Readable };

function readBoundedStreamOrOverflow(
  stream: Readable,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BoundedStreamReadResult> {
  return new Promise<BoundedStreamReadResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let ended = false;

    const cleanup = () => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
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

    const onAbort = () => {
      fail(
        signal?.reason instanceof Error
          ? signal.reason
          : new AssetCacheClientAbortedError(),
      );
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        stream.pause();
        cleanup();
        chunks.push(buf);
        resolve({
          kind: "overflow",
          stream: createHandoffStream(chunks, stream),
        });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      ended = true;
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        kind: "buffer",
        body: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes),
      });
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      if (!ended && !settled) {
        fail(new Error("Asset stream closed before completion"));
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("close", onClose);
  });
}

export async function readBoundedStreamBuffer(
  stream: Readable,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const result = await readBoundedStreamOrOverflow(stream, maxBytes, signal);
  if (result.kind === "overflow") {
    result.stream.destroy();
    throw new AssetCacheBypassError();
  }
  return result.body;
}

export interface ComputedAssetContent {
  body: Buffer;
  contentType?: string;
  cacheable?: boolean;
}

export interface ComputedAssetResult {
  kind: "buffer";
  body: Buffer;
  contentType?: string;
  cached: boolean;
}

export interface AssetContentCacheOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  loadTimeoutMs?: number;
  maxInFlightLoads?: number;
  maxInFlightBytes?: number;
  maxInFlightComputes?: number;
  maxComputeSourceBytes?: number;
  maxQueuedComputes?: number;
}

export interface AssetContentCacheLoadOptions {
  signal?: AbortSignal;
}

export interface AssetContentCache {
  get(key: string): CachedAssetContent | undefined;
  getOrLoad(
    key: string,
    expectedByteSize: number,
    loader: (signal: AbortSignal) => Promise<GetObjectResult>,
    options?: AssetContentCacheLoadOptions,
  ): Promise<LoadedAssetResult>;
  getOrCompute(
    key: string,
    expectedSourceBytes: number,
    loader: (signal: AbortSignal) => Promise<ComputedAssetContent>,
    options?: AssetContentCacheLoadOptions,
  ): Promise<ComputedAssetResult>;
  readonly totalBytes: number;
  readonly inFlightBytes: number;
  readonly computeInFlightBytes: number;
  readonly size: number;
  readonly inFlightSize: number;
  readonly computeInFlightSize: number;
  readonly computeQueuedSize: number;
}

type InternalSharedOutcome =
  | {
    kind: "buffer";
    body: Buffer;
    contentType?: string;
    cached: boolean;
  }
  | {
    kind: "stream_once";
    claimStream: () => Readable | null;
    contentType?: string;
    contentLength?: number;
  };

interface InFlightLoadEntry {
  outcomePromise: Promise<InternalSharedOutcome>;
  activeWaiters: number;
  abortSharedLoad: (reason: Error) => void;
}

interface QueuedComputeWaiter {
  key: string;
  expectedSourceBytes: number;
  reservedSourceBytes: number;
  loader: (signal: AbortSignal) => Promise<ComputedAssetContent>;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (result: ComputedAssetResult) => void;
  reject: (err: unknown) => void;
}

export function createAssetContentCache(options?: AssetContentCacheOptions): AssetContentCache {
  const maxEntryBytes = options?.maxEntryBytes ?? MAX_CACHEABLE_ASSET_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_ASSET_CACHE_MAX_TOTAL_BYTES;
  const loadTimeoutMs = options?.loadTimeoutMs ?? DEFAULT_ASSET_CACHE_LOAD_TIMEOUT_MS;
  const maxInFlightLoads = options?.maxInFlightLoads ?? DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_LOADS;
  const maxInFlightBytes = Math.min(
    options?.maxInFlightBytes ?? DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_BYTES,
    maxTotalBytes,
  );
  const maxInFlightComputes =
    options?.maxInFlightComputes ?? DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_COMPUTES;
  const maxComputeSourceBytes =
    options?.maxComputeSourceBytes ?? DEFAULT_ASSET_CACHE_MAX_COMPUTE_SOURCE_BYTES;
  const maxQueuedComputes = Math.max(
    0,
    options?.maxQueuedComputes ?? DEFAULT_ASSET_CACHE_MAX_QUEUED_COMPUTES,
  );
  const entries = new Map<string, CachedAssetContent>();
  const inFlight = new Map<string, InFlightLoadEntry>();
  const uncacheableComputeKeys = new Set<string>();
  const queuedComputeWaiters: QueuedComputeWaiter[] = [];
  let currentTotalBytes = 0;
  let currentInFlightBytes = 0;
  let activeBackgroundLoads = 0;
  let currentComputeSourceBytes = 0;
  let activeComputeLoads = 0;

  function markUncacheableComputeKey(key: string): void {
    uncacheableComputeKeys.delete(key);
    uncacheableComputeKeys.add(key);
    if (uncacheableComputeKeys.size > MAX_UNCACHEABLE_COMPUTE_KEYS) {
      const oldest = uncacheableComputeKeys.values().next().value;
      if (oldest !== undefined) {
        uncacheableComputeKeys.delete(oldest);
      }
    }
  }

  function evictUntilFits(additionalBytes: number): void {
    while (
      entries.size > 0
      && currentTotalBytes + currentInFlightBytes + additionalBytes > maxTotalBytes
    ) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) {
        currentTotalBytes -= oldest.body.byteLength;
      }
    }
  }

  function get(key: string): CachedAssetContent | undefined {
    const existing = entries.get(key);
    if (!existing) return undefined;
    entries.delete(key);
    entries.set(key, existing);
    return existing;
  }

  function set(key: string, entry: CachedAssetContent): boolean {
    const byteLength = entry.body.byteLength;
    if (byteLength <= 0 || byteLength > maxEntryBytes || byteLength > maxTotalBytes) {
      return false;
    }

    // Check whether the entry can fit even if all cached entries were evicted before mutating the LRU.
    if (currentInFlightBytes + byteLength > maxTotalBytes) {
      return false;
    }

    const previous = entries.get(key);
    if (previous) {
      currentTotalBytes -= previous.body.byteLength;
      entries.delete(key);
    }

    evictUntilFits(byteLength);
    if (currentTotalBytes + currentInFlightBytes + byteLength > maxTotalBytes) {
      return false;
    }

    entries.set(key, entry);
    currentTotalBytes += byteLength;
    return true;
  }

  function startSharedFlight(
    key: string,
    releaseReservation: () => void,
    runWork: (context: {
      signal: AbortSignal;
      releaseReservation: () => void;
      setActiveStream: (stream: Readable | null) => void;
      deleteInFlight: () => void;
    }) => Promise<InternalSharedOutcome>,
  ): InFlightLoadEntry {
    const sharedController = new AbortController();
    let activeStream: Readable | null = null;
    let settled = false;
    let rejectAbortRace!: (reason: Error) => void;
    const abortRacePromise = new Promise<InternalSharedOutcome>((_resolve, reject) => {
      rejectAbortRace = reject;
    });

    const deleteInFlight = () => {
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
    };

    const entry: InFlightLoadEntry = {
      outcomePromise: null as unknown as Promise<InternalSharedOutcome>,
      activeWaiters: 0,
      abortSharedLoad: (reason: Error) => {
        if (settled) return;
        deleteInFlight();
        if (!sharedController.signal.aborted) {
          sharedController.abort(reason);
        }
        if (activeStream && !activeStream.destroyed) {
          activeStream.destroy(reason);
        }
        rejectAbortRace(reason);
      },
    };

    const timeoutTimer =
      loadTimeoutMs > 0
        ? setTimeout(() => {
          entry.abortSharedLoad(new Error(`Asset cache load timed out after ${loadTimeoutMs}ms`));
        }, loadTimeoutMs)
        : null;
    timeoutTimer?.unref?.();

    const workPromise = (async (): Promise<InternalSharedOutcome> => {
      try {
        return await runWork({
          signal: sharedController.signal,
          releaseReservation,
          setActiveStream: (stream) => {
            activeStream = stream;
          },
          deleteInFlight,
        });
      } finally {
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        deleteInFlight();
        releaseReservation();
      }
    })();

    void workPromise.catch(() => {});

    const racedOutcomePromise = Promise.race([workPromise, abortRacePromise]);
    void racedOutcomePromise.catch(() => {});

    entry.outcomePromise = racedOutcomePromise;
    inFlight.set(key, entry);
    return entry;
  }

  function startSharedLoad(
    key: string,
    expectedByteSize: number,
    loader: (signal: AbortSignal) => Promise<GetObjectResult>,
  ): InFlightLoadEntry {
    const reservedBytes = Math.min(Math.max(1, expectedByteSize), maxEntryBytes);
    if (
      maxInFlightLoads <= 0
      || activeBackgroundLoads >= maxInFlightLoads
      || currentInFlightBytes + reservedBytes > maxInFlightBytes
    ) {
      throw new AssetCacheBypassError();
    }

    if (currentInFlightBytes + reservedBytes > maxTotalBytes) {
      throw new AssetCacheBypassError();
    }
    evictUntilFits(reservedBytes);
    if (currentTotalBytes + currentInFlightBytes + reservedBytes > maxTotalBytes) {
      throw new AssetCacheBypassError();
    }

    activeBackgroundLoads += 1;
    currentInFlightBytes += reservedBytes;
    let reservationReleased = false;
    const releaseReservation = () => {
      if (reservationReleased) return;
      reservationReleased = true;
      activeBackgroundLoads = Math.max(0, activeBackgroundLoads - 1);
      currentInFlightBytes = Math.max(0, currentInFlightBytes - reservedBytes);
    };

    return startSharedFlight(key, releaseReservation, async ({
      signal,
      releaseReservation: release,
      setActiveStream,
      deleteInFlight,
    }) => {
      const makeStreamOutcome = (
        stream: Readable,
        contentType?: string,
        contentLength?: number,
      ): InternalSharedOutcome => {
        let claimed = false;
        deleteInFlight();
        return {
          kind: "stream_once",
          claimStream: () => {
            if (claimed) return null;
            claimed = true;
            return stream;
          },
          contentType,
          contentLength,
        };
      };

      const object = await loader(signal);
      setActiveStream(object.stream);
      if (signal.aborted) {
        if (!object.stream.destroyed) {
          object.stream.destroy();
        }
        throw signal.reason instanceof Error
          ? signal.reason
          : new AssetCacheClientAbortedError();
      }

      // If storage metadata already shows the object exceeds the cacheable cap or disagrees
      // with persisted byteSize, hand the live stream directly to the caller without buffering.
      if (
        object.contentLength !== undefined
        && (object.contentLength > maxEntryBytes || object.contentLength !== expectedByteSize)
      ) {
        return makeStreamOutcome(
          createHandoffStream([], object.stream),
          object.contentType,
          object.contentLength,
        );
      }

      const readResult = await readBoundedStreamOrOverflow(
        object.stream,
        reservedBytes,
        signal,
      );
      if (readResult.kind === "overflow") {
        return makeStreamOutcome(readResult.stream, object.contentType, object.contentLength);
      }

      release();
      const body = readResult.body;
      const isCompleteCacheableBody =
        expectedByteSize > 0
        && body.byteLength === expectedByteSize
        && body.byteLength <= maxEntryBytes;

      if (isCompleteCacheableBody) {
        const inserted = set(key, { body, contentType: object.contentType });
        return { kind: "buffer", body, contentType: object.contentType, cached: inserted };
      }

      return { kind: "buffer", body, contentType: object.contentType, cached: false };
    });
  }

  function canStartCompute(reservedSourceBytes: number): boolean {
    return (
      maxInFlightComputes > 0
      && activeComputeLoads < maxInFlightComputes
      && reservedSourceBytes <= maxComputeSourceBytes
      && currentComputeSourceBytes + reservedSourceBytes <= maxComputeSourceBytes
    );
  }

  async function awaitSharedComputeEntry(
    entry: InFlightLoadEntry,
    callerSignal?: AbortSignal,
  ): Promise<ComputedAssetResult> {
    const result = await awaitSharedEntry(entry, callerSignal);
    if (result.kind !== "buffer") {
      throw new AssetCacheBypassError();
    }
    return result;
  }

  function dequeueComputeWaiter(waiter: QueuedComputeWaiter): boolean {
    const idx = queuedComputeWaiters.indexOf(waiter);
    if (idx === -1) return false;
    queuedComputeWaiters.splice(idx, 1);
    if (waiter.onAbort) {
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
    }
    return true;
  }

  function drainComputeQueue(): void {
    while (queuedComputeWaiters.length > 0) {
      const next = queuedComputeWaiters[0]!;
      if (next.signal?.aborted) {
        dequeueComputeWaiter(next);
        next.reject(new AssetCacheClientAbortedError());
        continue;
      }
      const cached = get(next.key);
      if (cached) {
        dequeueComputeWaiter(next);
        next.resolve({ kind: "buffer", body: cached.body, contentType: cached.contentType, cached: true });
        continue;
      }
      if (
        uncacheableComputeKeys.has(next.key)
        || maxInFlightComputes <= 0
        || next.reservedSourceBytes > maxComputeSourceBytes
      ) {
        dequeueComputeWaiter(next);
        next.reject(new AssetCacheBypassError());
        continue;
      }
      const existing = inFlight.get(next.key);
      if (existing) {
        dequeueComputeWaiter(next);
        awaitSharedComputeEntry(existing, next.signal).then(next.resolve, next.reject);
        continue;
      }
      if (!canStartCompute(next.reservedSourceBytes)) {
        break;
      }
      dequeueComputeWaiter(next);
      try {
        const entry = startSharedCompute(next.key, next.expectedSourceBytes, next.loader);
        awaitSharedComputeEntry(entry, next.signal).then(next.resolve, next.reject);
      } catch (err) {
        next.reject(err);
      }
    }
  }

  function startSharedCompute(
    key: string,
    expectedSourceBytes: number,
    loader: (signal: AbortSignal) => Promise<ComputedAssetContent>,
  ): InFlightLoadEntry {
    const reservedSourceBytes = Math.max(1, expectedSourceBytes);
    if (!canStartCompute(reservedSourceBytes)) {
      throw new AssetCacheBypassError();
    }

    activeComputeLoads += 1;
    currentComputeSourceBytes += reservedSourceBytes;
    let reservationReleased = false;
    const releaseReservation = () => {
      if (reservationReleased) return;
      reservationReleased = true;
      activeComputeLoads = Math.max(0, activeComputeLoads - 1);
      currentComputeSourceBytes = Math.max(0, currentComputeSourceBytes - reservedSourceBytes);
      drainComputeQueue();
    };

    return startSharedFlight(key, releaseReservation, async ({ signal }) => {
      const computed = await loader(signal);
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new AssetCacheClientAbortedError();
      }
      const isCacheableBody =
        computed.cacheable !== false
        && computed.body.byteLength > 0
        && computed.body.byteLength <= maxEntryBytes;
      if (isCacheableBody) {
        const inserted = set(key, { body: computed.body, contentType: computed.contentType });
        return { kind: "buffer", body: computed.body, contentType: computed.contentType, cached: inserted };
      }
      if (computed.body.byteLength > maxEntryBytes) {
        markUncacheableComputeKey(key);
      }
      return { kind: "buffer", body: computed.body, contentType: computed.contentType, cached: false };
    });
  }

  function unwrapOutcome(outcome: InternalSharedOutcome): LoadedAssetResult {
    if (outcome.kind === "buffer") {
      return outcome;
    }
    const stream = outcome.claimStream();
    if (!stream) {
      throw new AssetCacheBypassError();
    }
    return {
      kind: "stream",
      stream,
      contentType: outcome.contentType,
      contentLength: outcome.contentLength,
    };
  }

  function awaitSharedEntry(
    entry: InFlightLoadEntry,
    callerSignal?: AbortSignal,
  ): Promise<LoadedAssetResult> {
    entry.activeWaiters += 1;

    if (!callerSignal) {
      return entry.outcomePromise
        .then(unwrapOutcome)
        .finally(() => {
          entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        });
    }

    return new Promise<LoadedAssetResult>((resolve, reject) => {
      let detached = false;

      const onCallerAbort = () => {
        if (detached) return;
        detached = true;
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        const abortError = new AssetCacheClientAbortedError();
        if (entry.activeWaiters === 0) {
          entry.abortSharedLoad(abortError);
        }
        reject(abortError);
      };

      if (callerSignal.aborted) {
        onCallerAbort();
        return;
      }

      callerSignal.addEventListener("abort", onCallerAbort, { once: true });

      entry.outcomePromise.then(
        (outcome) => {
          if (detached) return;
          detached = true;
          callerSignal.removeEventListener("abort", onCallerAbort);
          entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
          try {
            resolve(unwrapOutcome(outcome));
          } catch (err) {
            reject(err);
          }
        },
        (err) => {
          if (detached) return;
          detached = true;
          callerSignal.removeEventListener("abort", onCallerAbort);
          entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
          reject(err);
        },
      );
    });
  }

  function getOrLoad(
    key: string,
    expectedByteSize: number,
    loader: (signal: AbortSignal) => Promise<GetObjectResult>,
    loadOptions?: AssetContentCacheLoadOptions,
  ): Promise<LoadedAssetResult> {
    const callerSignal = loadOptions?.signal;
    if (callerSignal?.aborted) {
      return Promise.reject(new AssetCacheClientAbortedError());
    }

    const cached = get(key);
    if (cached) {
      return Promise.resolve({
        kind: "buffer",
        body: cached.body,
        contentType: cached.contentType,
        cached: true,
      });
    }

    let entry = inFlight.get(key);
    if (!entry) {
      try {
        entry = startSharedLoad(key, expectedByteSize, loader);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return awaitSharedEntry(entry, callerSignal);
  }

  async function getOrCompute(
    key: string,
    expectedSourceBytes: number,
    loader: (signal: AbortSignal) => Promise<ComputedAssetContent>,
    loadOptions?: AssetContentCacheLoadOptions,
  ): Promise<ComputedAssetResult> {
    const callerSignal = loadOptions?.signal;
    if (callerSignal?.aborted) {
      throw new AssetCacheClientAbortedError();
    }

    const cached = get(key);
    if (cached) {
      return {
        kind: "buffer",
        body: cached.body,
        contentType: cached.contentType,
        cached: true,
      };
    }

    if (uncacheableComputeKeys.has(key)) {
      throw new AssetCacheBypassError();
    }

    const existing = inFlight.get(key);
    if (existing) {
      return awaitSharedComputeEntry(existing, callerSignal);
    }

    const reservedSourceBytes = Math.max(1, expectedSourceBytes);
    if (maxInFlightComputes <= 0 || reservedSourceBytes > maxComputeSourceBytes) {
      throw new AssetCacheBypassError();
    }

    if (queuedComputeWaiters.length === 0 && canStartCompute(reservedSourceBytes)) {
      const entry = startSharedCompute(key, expectedSourceBytes, loader);
      return awaitSharedComputeEntry(entry, callerSignal);
    }

    if (maxQueuedComputes <= 0 || queuedComputeWaiters.length >= maxQueuedComputes) {
      throw new AssetCacheBypassError();
    }

    return new Promise<ComputedAssetResult>((resolve, reject) => {
      const waiter: QueuedComputeWaiter = {
        key,
        expectedSourceBytes,
        reservedSourceBytes,
        loader,
        signal: callerSignal,
        resolve,
        reject,
      };
      if (callerSignal) {
        waiter.onAbort = () => {
          if (dequeueComputeWaiter(waiter)) {
            drainComputeQueue();
          }
          reject(new AssetCacheClientAbortedError());
        };
        callerSignal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      queuedComputeWaiters.push(waiter);
    });
  }

  return {
    get,
    getOrLoad,
    getOrCompute,
    get totalBytes() {
      return currentTotalBytes;
    },
    get inFlightBytes() {
      return currentInFlightBytes;
    },
    get computeInFlightBytes() {
      return currentComputeSourceBytes;
    },
    get size() {
      return entries.size;
    },
    get inFlightSize() {
      return inFlight.size;
    },
    get computeInFlightSize() {
      return activeComputeLoads;
    },
    get computeQueuedSize() {
      return queuedComputeWaiters.length;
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
