import type { NextFunction, Request, Response } from "express";
import { resolveAssetThumbnailSize, type AssetThumbnailSize } from "@paperclipai/shared";
import { isInlineAttachmentContentType, MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import type { StorageService } from "../storage/types.js";
import {
  AssetCacheBypassError,
  AssetCacheClientAbortedError,
  createAssetContentCache,
  formatAssetEtagToken,
  hasValidAssetSha256Etag,
  isResizableRasterContentType,
  matchesIfNoneMatch,
  readBoundedStreamBuffer,
  tryResizeRasterAssetImage,
  type AssetContentCache,
} from "./asset-content-cache.js";

export const ATTACHMENT_THUMBNAIL_MAX_ENTRY_BYTES = 512 * 1024;
const ATTACHMENT_THUMBNAIL_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const ATTACHMENT_THUMBNAIL_MAX_CONCURRENT_COMPUTES = 4;
const ATTACHMENT_THUMBNAIL_MAX_QUEUED_COMPUTES = 24;

export interface AttachmentThumbnailTarget {
  id: string;
  companyId: string;
  objectKey: string;
  contentType: string;
  byteSize: number;
  sha256: string | null | undefined;
  originalFilename: string | null;
}

export function parseAttachmentThumbnailSizeQuery(
  raw: unknown,
): { ok: true; size: AssetThumbnailSize | null } | { ok: false } {
  if (raw === undefined) return { ok: true, size: null };
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, size: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
  return { ok: true, size: resolveAssetThumbnailSize(parsed) };
}

class AttachmentThumbnailRawFallbackError extends Error {
  readonly body: Buffer;
  readonly contentType: string;

  constructor(body: Buffer, contentType: string) {
    super("Attachment raster resize fell back to raw bytes");
    this.name = "AttachmentThumbnailRawFallbackError";
    this.body = body;
    this.contentType = contentType;
  }
}

interface ComputeSemaphore {
  acquire(signal: AbortSignal): Promise<() => void>;
}

function createComputeSemaphore(maxConcurrent: number, maxQueued: number): ComputeSemaphore {
  let active = 0;
  const queue: Array<{
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }> = [];

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      while (queue.length > 0 && active < maxConcurrent) {
        const next = queue.shift()!;
        next.signal.removeEventListener("abort", next.onAbort);
        if (next.signal.aborted) {
          next.reject(new AssetCacheClientAbortedError());
          continue;
        }
        active += 1;
        next.resolve(makeRelease());
      }
    };
  };

  return {
    acquire(signal: AbortSignal): Promise<() => void> {
      if (signal.aborted) {
        return Promise.reject(new AssetCacheClientAbortedError());
      }
      if (active < maxConcurrent) {
        active += 1;
        return Promise.resolve(makeRelease());
      }
      if (queue.length >= maxQueued) {
        return Promise.reject(new AssetCacheBypassError());
      }
      return new Promise<() => void>((resolve, reject) => {
        const entry = {
          resolve,
          reject,
          signal,
          onAbort: () => {
            const idx = queue.indexOf(entry);
            if (idx !== -1) queue.splice(idx, 1);
            reject(new AssetCacheClientAbortedError());
          },
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
        queue.push(entry);
      });
    },
  };
}

interface AttachmentThumbnailRuntime {
  cache: AssetContentCache;
  semaphore: ComputeSemaphore;
}

const runtimeByStorage = new WeakMap<StorageService, AttachmentThumbnailRuntime>();

function getAttachmentThumbnailRuntime(storage: StorageService): AttachmentThumbnailRuntime {
  let runtime = runtimeByStorage.get(storage);
  if (!runtime) {
    runtime = {
      cache: createAssetContentCache({
        maxEntryBytes: ATTACHMENT_THUMBNAIL_MAX_ENTRY_BYTES,
        maxTotalBytes: ATTACHMENT_THUMBNAIL_MAX_TOTAL_BYTES,
        maxInFlightComputes: ATTACHMENT_THUMBNAIL_MAX_CONCURRENT_COMPUTES,
        maxComputeSourceBytes: Math.max(MAX_ATTACHMENT_BYTES, 16 * 1024 * 1024),
      }),
      semaphore: createComputeSemaphore(
        ATTACHMENT_THUMBNAIL_MAX_CONCURRENT_COMPUTES,
        ATTACHMENT_THUMBNAIL_MAX_QUEUED_COMPUTES,
      ),
    };
    runtimeByStorage.set(storage, runtime);
  }
  return runtime;
}

function setAttachmentDisposition(
  res: Response,
  originalFilename: string | null,
  disposition: "inline" | "attachment",
) {
  res.attachment(originalFilename ?? "attachment");
  res.setHeader(
    "Content-Disposition",
    String(res.getHeader("Content-Disposition")).replace(/^attachment;/, `${disposition};`),
  );
}

async function computeAttachmentThumbnail(options: {
  storage: StorageService;
  attachment: AttachmentThumbnailTarget;
  effectiveThumbnailSize: AssetThumbnailSize;
  resolveResponseContentType: (objectContentType?: string) => string;
  signal: AbortSignal;
}): Promise<{ body: Buffer; contentType: string; cacheable: boolean }> {
  const { storage, attachment, effectiveThumbnailSize, resolveResponseContentType, signal } = options;
  const object = await storage.getObject(attachment.companyId, attachment.objectKey, { signal });
  if (object.contentLength !== undefined && object.contentLength > MAX_ATTACHMENT_BYTES) {
    if (!object.stream.destroyed) object.stream.destroy();
    throw new AssetCacheBypassError();
  }
  const sourceBuffer = await readBoundedStreamBuffer(
    object.stream,
    MAX_ATTACHMENT_BYTES,
    signal,
  );
  const sourceContentType = resolveResponseContentType(object.contentType);
  const sourceMatchesPersistedSize = sourceBuffer.byteLength === attachment.byteSize;
  const resized = await tryResizeRasterAssetImage(
    sourceBuffer,
    sourceContentType,
    effectiveThumbnailSize,
    signal,
  );
  if (!resized) {
    throw new AttachmentThumbnailRawFallbackError(sourceBuffer, sourceContentType);
  }
  return {
    body: resized.body,
    contentType: resized.contentType,
    cacheable:
      sourceMatchesPersistedSize && resized.body.byteLength <= ATTACHMENT_THUMBNAIL_MAX_ENTRY_BYTES,
  };
}

export async function tryServeAttachmentThumbnail(options: {
  req: Request;
  res: Response;
  next: NextFunction;
  storage: StorageService;
  attachment: AttachmentThumbnailTarget;
  requestedSize: AssetThumbnailSize | null;
  forceDownload: boolean;
  resolveResponseContentType: (objectContentType?: string) => string;
}): Promise<"handled" | "fallback"> {
  const {
    req,
    res,
    next,
    storage,
    attachment,
    requestedSize,
    forceDownload,
    resolveResponseContentType,
  } = options;

  const storedResponseContentType = resolveResponseContentType(undefined);
  const validSha256 = hasValidAssetSha256Etag(attachment.sha256) ? attachment.sha256 : null;

  const effectiveThumbnailSize =
    !forceDownload
    && requestedSize !== null
    && isResizableRasterContentType(storedResponseContentType)
    && attachment.byteSize > 0
    && attachment.byteSize <= MAX_ATTACHMENT_BYTES
      ? requestedSize
      : null;

  if (effectiveThumbnailSize === null) {
    if (validSha256) {
      res.setHeader("ETag", `"${validSha256}"`);
    }
    return "fallback";
  }

  const etagToken = validSha256
    ? formatAssetEtagToken(validSha256, effectiveThumbnailSize)
    : null;
  res.setHeader("Accept-Ranges", "none");
  if (etagToken) {
    res.setHeader("ETag", `"${etagToken}"`);
    if (matchesIfNoneMatch(req.headers["if-none-match"], etagToken)) {
      res.setHeader("Cache-Control", "private, max-age=60");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(304).end();
      return "handled";
    }
  }

  const cacheKey = validSha256
    ? `attachment:${attachment.companyId}:${attachment.id}:${validSha256}:s${effectiveThumbnailSize}`
    : `attachment:${attachment.companyId}:${attachment.id}:${attachment.objectKey}:${attachment.byteSize}:s${effectiveThumbnailSize}`;

  const runtime = getAttachmentThumbnailRuntime(storage);
  const requestAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      requestAbort.abort();
    }
  };
  res.on("close", onClose);

  try {
    let body: Buffer;
    let contentType: string | undefined;

    const cached = runtime.cache.get(cacheKey);
    if (cached) {
      body = cached.body;
      contentType = cached.contentType;
    } else {
      const release = await runtime.semaphore.acquire(requestAbort.signal);
      try {
        try {
          const loaded = await runtime.cache.getOrCompute(
            cacheKey,
            attachment.byteSize,
            (signal) =>
              computeAttachmentThumbnail({
                storage,
                attachment,
                effectiveThumbnailSize,
                resolveResponseContentType,
                signal,
              }),
            { signal: requestAbort.signal },
          );
          body = loaded.body;
          contentType = loaded.contentType;
        } catch (cacheErr) {
          // If the LRU cache marked a large (>512 KiB) thumbnail uncacheable on an earlier
          // request, still compute and serve the resized thumbnail uncached rather than
          // inconsistently falling back to the full raw original.
          if (cacheErr instanceof AssetCacheBypassError && attachment.byteSize <= MAX_ATTACHMENT_BYTES) {
            const uncached = await computeAttachmentThumbnail({
              storage,
              attachment,
              effectiveThumbnailSize,
              resolveResponseContentType,
              signal: requestAbort.signal,
            });
            body = uncached.body;
            contentType = uncached.contentType;
          } else {
            throw cacheErr;
          }
        }
      } finally {
        release();
      }
    }

    if (res.writableEnded || res.destroyed) {
      return "handled";
    }

    const responseContentType = contentType || storedResponseContentType;
    setAttachmentDisposition(res, attachment.originalFilename, "inline");
    res.setHeader("Content-Type", responseContentType);
    res.setHeader("Content-Length", String(body.byteLength));
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
    return "handled";
  } catch (err) {
    if (err instanceof AssetCacheClientAbortedError || res.writableEnded || res.destroyed) {
      return "handled";
    }
    if (err instanceof AttachmentThumbnailRawFallbackError) {
      res.setHeader("Accept-Ranges", "bytes");
      if (validSha256) {
        res.setHeader("ETag", `"${validSha256}"`);
      } else {
        res.removeHeader("ETag");
      }
      if (!req.headers.range) {
        const disposition = isInlineAttachmentContentType(err.contentType)
          ? "inline"
          : "attachment";
        setAttachmentDisposition(res, attachment.originalFilename, disposition);
        res.setHeader("Content-Type", err.contentType);
        res.setHeader("Content-Length", String(err.body.byteLength));
        res.setHeader("Cache-Control", "private, max-age=60");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(err.body);
        }
        return "handled";
      }
      return "fallback";
    }
    if (err instanceof AssetCacheBypassError) {
      res.setHeader("Accept-Ranges", "bytes");
      if (validSha256) {
        res.setHeader("ETag", `"${validSha256}"`);
      } else {
        res.removeHeader("ETag");
      }
      return "fallback";
    }
    next(err);
    return "handled";
  } finally {
    res.off("close", onClose);
  }
}
