import type { NextFunction, Request, Response } from "express";
import { resolveAssetThumbnailSize, type AssetThumbnailSize } from "@paperclipai/shared";
import { isInlineAttachmentContentType, MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import type { StorageService } from "../storage/types.js";
import {
  AssetCacheBypassError,
  AssetCacheClientAbortedError,
  formatAssetEtagToken,
  getAssetContentCache,
  hasValidAssetSha256Etag,
  isResizableRasterContentType,
  matchesIfNoneMatch,
  MAX_CACHEABLE_ASSET_BYTES,
  readBoundedStreamBuffer,
  tryResizeRasterAssetImage,
} from "./asset-content-cache.js";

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

  const contentCache = getAssetContentCache(storage);
  const requestAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      requestAbort.abort();
    }
  };
  res.on("close", onClose);

  try {
    const loaded = await contentCache.getOrCompute(
      cacheKey,
      attachment.byteSize,
      async (signal) => {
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
            sourceMatchesPersistedSize && resized.body.byteLength <= MAX_CACHEABLE_ASSET_BYTES,
        };
      },
      { signal: requestAbort.signal },
    );

    if (res.writableEnded || res.destroyed) {
      return "handled";
    }

    const responseContentType = loaded.contentType || storedResponseContentType;
    setAttachmentDisposition(res, attachment.originalFilename, "inline");
    res.setHeader("Content-Type", responseContentType);
    res.setHeader("Content-Length", String(loaded.body.byteLength));
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(loaded.body);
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
