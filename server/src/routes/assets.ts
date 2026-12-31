import { canActorReadAssetContent } from "../services/asset-content-access.js";
import {
  AssetCacheBypassError,
  AssetCacheClientAbortedError,
  formatAssetEtagToken,
  getAssetContentCache,
  hasValidAssetSha256Etag,
  isCacheableAssetObjectKey,
  isResizableRasterContentType,
  matchesIfNoneMatch,
  MAX_CACHEABLE_ASSET_BYTES,
  readBoundedStreamBuffer,
  tryResizeRasterAssetImage,
} from "../services/asset-content-cache.js";
import { resolveThumbnailNegotiation } from "../services/asset-thumbnail-negotiation.js";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import type { Db } from "@paperclipai/db";
import {
  ASSET_NAMESPACE_RULE,
  createAssetImageMetadataSchema,
  resolveAssetThumbnailSize,
  type AssetThumbnailSize,
} from "@paperclipai/shared";
import type { StorageService } from "../storage/types.js";
import { assetService, logActivity } from "../services/index.js";
import {
  formatAttachmentSize,
  isAllowedContentType,
  isInlineAttachmentContentType,
  MAX_ATTACHMENT_BYTES,
  MAX_SVG_SANITIZATION_BYTES,
  MAX_THUMBNAIL_SOURCE_BYTES,
  normalizeUploadAttachmentContentType,
} from "../attachment-types.js";
import { HttpError } from "../errors.js";
import type { RecordUploadSpoolLease } from "../services/record-upload-spool-limiter.js";
import {
  attachmentUploadSpoolLimiter,
  createDiskSpoolMulterStorage,
  type SpooledUploadedFile,
} from "../services/upload-spool.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
const SVG_CONTENT_TYPE = "image/svg+xml";
const ALLOWED_COMPANY_LOGO_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  SVG_CONTENT_TYPE,
]);

export function sanitizeSvgBuffer(input: Buffer): Buffer | null {
  const raw = input.toString("utf8").trim();
  if (!raw) return null;

  const baseDom = new JSDOM("");
  const domPurify = createDOMPurify(
    baseDom.window as unknown as Parameters<typeof createDOMPurify>[0],
  );
  domPurify.addHook("uponSanitizeAttribute", (_node, data) => {
    const attrName = data.attrName.toLowerCase();
    const attrValue = (data.attrValue ?? "").trim();

    if (attrName.startsWith("on")) {
      data.keepAttr = false;
      return;
    }

    if ((attrName === "href" || attrName === "xlink:href") && attrValue && !attrValue.startsWith("#")) {
      data.keepAttr = false;
    }
  });

  let parsedDom: JSDOM | null = null;
  try {
    const sanitized = domPurify.sanitize(raw, {
      USE_PROFILES: { svg: true, svgFilters: true, html: false },
      FORBID_TAGS: ["script", "foreignObject"],
      FORBID_CONTENTS: ["script", "foreignObject"],
      RETURN_TRUSTED_TYPE: false,
    });

    parsedDom = new JSDOM(sanitized, { contentType: SVG_CONTENT_TYPE });
    const document = parsedDom.window.document;
    const root = document.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg") return null;

    for (const el of Array.from(root.querySelectorAll("script, foreignObject"))) {
      el.remove();
    }
    for (const el of Array.from(root.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) {
        const attrName = attr.name.toLowerCase();
        const attrValue = attr.value.trim();
        if (attrName.startsWith("on")) {
          el.removeAttribute(attr.name);
          continue;
        }
        if ((attrName === "href" || attrName === "xlink:href") && attrValue && !attrValue.startsWith("#")) {
          el.removeAttribute(attr.name);
        }
      }
    }

    const output = root.outerHTML.trim();
    if (!output || !/^<svg[\s>]/i.test(output)) return null;
    return Buffer.from(output, "utf8");
  } catch {
    return null;
  } finally {
    parsedDom?.window.close();
    baseDom.window.close();
  }
}

export function assetRoutes(db: Db, storage: StorageService) {
  const router = Router();
  const svc = assetService(db);
  const contentCache = getAssetContentCache(storage);
  async function runSingleFileUpload(
    req: Request,
    res: Response,
    uploadDir: string,
    spoolLease: RecordUploadSpoolLease,
  ) {
    const upload = multer({
      storage: createDiskSpoolMulterStorage(uploadDir, spoolLease),
      limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
    });
    await new Promise<void>((resolve, reject) => {
      upload.single("file")(req, res, (err: unknown) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  router.post("/companies/:companyId/assets/images", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    let spoolLease: RecordUploadSpoolLease;
    try {
      spoolLease = attachmentUploadSpoolLimiter.acquire(
        companyId,
        req.header("x-paperclip-spool-lease"),
      );
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) {
        res.setHeader("Retry-After", "5");
        res.status(429).json({ error: err.message, code: "upload_spool_busy" });
        return;
      }
      throw err;
    }

    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-asset-upload-"));
      try {
        await runSingleFileUpload(req, res, tempDir, spoolLease);
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          res.setHeader("Retry-After", "5");
          res.status(429).json({ error: err.message, code: "upload_spool_busy" });
          return;
        }
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            res.status(422).json({
              error: `File is larger than the ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} limit`,
            });
            return;
          }
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      const file = (req as Request & { file?: SpooledUploadedFile }).file;
      if (!file) {
        res.status(400).json({ error: "Missing file field 'file'" });
        return;
      }

      const parsedMeta = createAssetImageMetadataSchema.safeParse(req.body ?? {});
      if (!parsedMeta.success) {
        res.status(400).json({
          error: `Invalid image metadata: ${ASSET_NAMESPACE_RULE}`,
          details: parsedMeta.error.issues,
        });
        return;
      }

      const namespaceSuffix = parsedMeta.data.namespace ?? "general";
      if (namespaceSuffix === "companies" || namespaceSuffix.startsWith("companies/")) {
        res.status(400).json({ error: "Company logos must be uploaded via POST /api/companies/:companyId/logo" });
        return;
      }
      const isProfileAvatarNamespace =
        namespaceSuffix === "profiles" || namespaceSuffix.startsWith("profiles/");
      if (isProfileAvatarNamespace && !/^profiles\/[^/]+$/.test(namespaceSuffix)) {
        res.status(400).json({ error: "Invalid profile image namespace; expected 'profiles/<userId>'" });
        return;
      }
      const contentType = normalizeUploadAttachmentContentType({
        contentType: file.mimetype,
        originalFilename: file.originalname,
        inferCommonExtensions: true,
        isAllowedContentType: (candidate) =>
          candidate === SVG_CONTENT_TYPE || isAllowedContentType(candidate),
      });
      if (contentType !== SVG_CONTENT_TYPE && !isAllowedContentType(contentType)) {
        res.status(422).json({ error: `Unsupported file type: ${contentType || "unknown"}` });
        return;
      }
      if (isProfileAvatarNamespace && !contentType.startsWith("image/")) {
        res.status(422).json({ error: `Unsupported image type: ${contentType || "unknown"}` });
        return;
      }
      if (file.size <= 0) {
        res.status(422).json({ error: "Image is empty" });
        return;
      }
      let sanitizedSvgBody: Buffer | null = null;
      if (contentType === SVG_CONTENT_TYPE) {
        if (file.size > MAX_SVG_SANITIZATION_BYTES) {
          res.status(422).json({
            error: `SVG file is larger than the ${formatAttachmentSize(MAX_SVG_SANITIZATION_BYTES)} sanitization limit`,
          });
          return;
        }
        const rawSvg = await readFile(file.path);
        const sanitized = sanitizeSvgBuffer(rawSvg);
        if (!sanitized || sanitized.length <= 0) {
          res.status(422).json({ error: "SVG could not be sanitized" });
          return;
        }
        sanitizedSvgBody = sanitized;
      }

      const actor = getActorInfo(req);
      const stored = sanitizedSvgBody
        ? await storage.putFile({
            companyId,
            namespace: `assets/${namespaceSuffix}`,
            originalFilename: file.originalname || null,
            contentType,
            body: sanitizedSvgBody,
          })
        : await storage.putFile({
            companyId,
            namespace: `assets/${namespaceSuffix}`,
            originalFilename: file.originalname || null,
            contentType,
            body: createReadStream(file.path),
            byteSize: file.size,
            sha256: file.sha256!,
            sourceFile: file.path,
          });

      const asset = await svc.create(companyId, {
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
      });

      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "asset.created",
        entityType: "asset",
        entityId: asset.id,
        details: {
          ...(namespaceSuffix.startsWith("issues/") ? {} : { originalFilename: asset.originalFilename }),
          contentType: asset.contentType,
          byteSize: asset.byteSize,
        },
      });

      res.status(201).json({
        assetId: asset.id,
        companyId: asset.companyId,
        provider: asset.provider,
        objectKey: asset.objectKey,
        contentType: asset.contentType,
        byteSize: asset.byteSize,
        sha256: asset.sha256,
        originalFilename: asset.originalFilename,
        createdByAgentId: asset.createdByAgentId,
        createdByUserId: asset.createdByUserId,
        createdAt: asset.createdAt,
        updatedAt: asset.updatedAt,
        contentPath: `/api/assets/${asset.id}/content`,
      });
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      spoolLease.release();
    }
  });

  router.post("/companies/:companyId/logo", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    let spoolLease: RecordUploadSpoolLease;
    try {
      spoolLease = attachmentUploadSpoolLimiter.acquire(
        companyId,
        req.header("x-paperclip-spool-lease"),
      );
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) {
        res.setHeader("Retry-After", "5");
        res.status(429).json({ error: err.message, code: "upload_spool_busy" });
        return;
      }
      throw err;
    }

    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-logo-upload-"));
      try {
        await runSingleFileUpload(req, res, tempDir, spoolLease);
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          res.setHeader("Retry-After", "5");
          res.status(429).json({ error: err.message, code: "upload_spool_busy" });
          return;
        }
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            res.status(422).json({
              error: `Image is larger than the ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} limit`,
            });
            return;
          }
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      const file = (req as Request & { file?: SpooledUploadedFile }).file;
      if (!file) {
        res.status(400).json({ error: "Missing file field 'file'" });
        return;
      }

      const contentType = (file.mimetype || "").toLowerCase();
      if (!ALLOWED_COMPANY_LOGO_CONTENT_TYPES.has(contentType)) {
        res.status(422).json({ error: `Unsupported image type: ${contentType || "unknown"}` });
        return;
      }

      if (file.size <= 0) {
        res.status(422).json({ error: "Image is empty" });
        return;
      }

      let sanitizedSvgBody: Buffer | null = null;
      if (contentType === SVG_CONTENT_TYPE) {
        if (file.size > MAX_SVG_SANITIZATION_BYTES) {
          res.status(422).json({
            error: `SVG file is larger than the ${formatAttachmentSize(MAX_SVG_SANITIZATION_BYTES)} sanitization limit`,
          });
          return;
        }
        const rawSvg = await readFile(file.path);
        const sanitized = sanitizeSvgBuffer(rawSvg);
        if (!sanitized || sanitized.length <= 0) {
          res.status(422).json({ error: "SVG could not be sanitized" });
          return;
        }
        sanitizedSvgBody = sanitized;
      }

      const actor = getActorInfo(req);
      const stored = sanitizedSvgBody
        ? await storage.putFile({
            companyId,
            namespace: "assets/companies",
            originalFilename: file.originalname || null,
            contentType,
            body: sanitizedSvgBody,
          })
        : await storage.putFile({
            companyId,
            namespace: "assets/companies",
            originalFilename: file.originalname || null,
            contentType,
            body: createReadStream(file.path),
            byteSize: file.size,
            sha256: file.sha256!,
            sourceFile: file.path,
          });

      const asset = await svc.create(companyId, {
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      });

      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "asset.created",
        entityType: "asset",
        entityId: asset.id,
        details: {
          originalFilename: asset.originalFilename,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          namespace: "assets/companies",
        },
      });

      res.status(201).json({
        assetId: asset.id,
        companyId: asset.companyId,
        provider: asset.provider,
        objectKey: asset.objectKey,
        contentType: asset.contentType,
        byteSize: asset.byteSize,
        sha256: asset.sha256,
        originalFilename: asset.originalFilename,
        createdByAgentId: asset.createdByAgentId,
        createdByUserId: asset.createdByUserId,
        createdAt: asset.createdAt,
        updatedAt: asset.updatedAt,
        contentPath: `/api/assets/${asset.id}/content`,
      });
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      spoolLease.release();
    }
  });

  function isInlineSafeContentType(responseContentType: string): boolean {
    const mediaType = responseContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    return mediaType !== SVG_CONTENT_TYPE && isInlineAttachmentContentType(mediaType);
  }

  function applyAssetContentHeaders(
    res: Response,
    asset: { originalFilename: string | null; byteSize: number },
    options: {
      responseContentType: string;
      contentLength?: number;
      range?: { start: number; end: number };
      allowPrivateRevalidation: boolean;
    },
  ) {
    const inlineSafe = isInlineSafeContentType(options.responseContentType);
    res.attachment(asset.originalFilename || "asset");
    if (inlineSafe) {
      res.setHeader(
        "Content-Disposition",
        String(res.getHeader("Content-Disposition")).replace(/^attachment;/, "inline;"),
      );
    }
    res.setHeader("Content-Type", options.responseContentType);
    if (options.contentLength !== undefined) {
      res.setHeader("Content-Length", String(options.contentLength));
    }
    if (options.range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${options.range.start}-${options.range.end}/${asset.byteSize}`);
    }
    res.setHeader(
      "Cache-Control",
      options.allowPrivateRevalidation ? "private, no-cache" : "private, no-store",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!inlineSafe) {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    }
  }

  function parseThumbnailSizeQuery(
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

  function isRecordAssetObjectKey(objectKey: string | null | undefined): boolean {
    if (typeof objectKey !== "string" || !objectKey) return false;
    const parts = objectKey.split("/");
    return Boolean(parts[0]) && parts[1] === "assets" && parts[2] === "records" && Boolean(parts[3]) && parts.length >= 5;
  }

  router.get("/assets/:assetId/content", async (req, res, next) => {
    const assetId = req.params.assetId as string;
    const asset = await getAccessibleResource(req, res, svc.getById(assetId), "Asset not found");
    if (!asset) return;
    if (!(await canActorReadAssetContent(db, req.actor, asset))) {
      res.status(404).json({ error: "Asset not found" }); return;
    }

    const parsedSize = parseThumbnailSizeQuery(req.query.size);
    if (!parsedSize.ok) {
      res.status(400).json({ error: "Invalid size query parameter" });
      return;
    }

    // Use the persisted size only after resource authorization. Single ranges
    // keep saved API text pages bounded all the way to disk or object storage.
    const validSha256Etag = hasValidAssetSha256Etag(asset.sha256);
    const cacheableBrandingOrAvatarAsset =
      validSha256Etag && isCacheableAssetObjectKey(asset.objectKey);
    const resizableRecordAsset = isRecordAssetObjectKey(asset.objectKey);
    const effectiveThumbnailSize =
      (cacheableBrandingOrAvatarAsset || resizableRecordAsset)
      && parsedSize.size !== null
      && isResizableRasterContentType(asset.contentType)
      && asset.byteSize > 0
      && asset.byteSize <= MAX_THUMBNAIL_SOURCE_BYTES
        ? parsedSize.size
        : null;
    const rawRange = effectiveThumbnailSize !== null ? undefined : req.headers.range;
    const rangeSyntax = rawRange && /^bytes=(\d*)-(\d*)$/i.exec(rawRange);
    const emptyRead = asset.byteSize === 0 && rangeSyntax?.[1] === "0";
    const ranges = rawRange && !emptyRead ? req.range(asset.byteSize) : undefined;
    const thumbnailVariant = resolveThumbnailNegotiation(
      asset.contentType,
      req.headers.accept,
      effectiveThumbnailSize !== null,
    );
    const etagToken = validSha256Etag
      ? formatAssetEtagToken(asset.sha256, effectiveThumbnailSize, thumbnailVariant.format)
      : null;
    res.setHeader("Accept-Ranges", effectiveThumbnailSize !== null ? "none" : "bytes");
    if (thumbnailVariant.varyAccept) {
      res.vary("Accept");
    }
    if (etagToken) res.setHeader("ETag", `"${etagToken}"`);
    if (rawRange && (!rangeSyntax || (!rangeSyntax[1] && !rangeSyntax[2])
      || (!emptyRead && (!Array.isArray(ranges) || ranges.length !== 1)))) {
      res.setHeader("Content-Range", `bytes */${asset.byteSize}`);
      res.status(416).end();
      return;
    }
    const range = Array.isArray(ranges) ? ranges[0] : undefined;

    if (
      !rawRange
      && cacheableBrandingOrAvatarAsset
      && etagToken
      && matchesIfNoneMatch(req.headers["if-none-match"], etagToken)
    ) {
      const inlineSafe = isInlineSafeContentType(asset.contentType || "application/octet-stream");
      res.setHeader("Cache-Control", "private, no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (!inlineSafe) {
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      }
      res.status(304).end();
      return;
    }

    if (effectiveThumbnailSize !== null) {
      const cacheKey = `${asset.companyId}:${asset.id}:${validSha256Etag ? asset.sha256 : "no-sha"}:s${effectiveThumbnailSize}${thumbnailVariant.cacheKeySuffix}`;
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
          asset.byteSize,
          async (signal) => {
            const object = await storage.getObject(asset.companyId, asset.objectKey, { signal });
            if (object.contentLength !== undefined && object.contentLength > MAX_THUMBNAIL_SOURCE_BYTES) {
              if (!object.stream.destroyed) object.stream.destroy();
              throw new AssetCacheBypassError();
            }
            const sourceBuffer = await readBoundedStreamBuffer(
              object.stream,
              MAX_THUMBNAIL_SOURCE_BYTES,
              signal,
            );
            const sourceContentType = asset.contentType || object.contentType || "application/octet-stream";
            const sourceMatchesPersistedSize = sourceBuffer.byteLength === asset.byteSize;
            const resized = await tryResizeRasterAssetImage(
              sourceBuffer,
              sourceContentType,
              effectiveThumbnailSize,
              signal,
              { format: thumbnailVariant.format },
            );
            if (resized) {
              return {
                body: resized.body,
                contentType: resized.contentType,
                cacheable:
                  (cacheableBrandingOrAvatarAsset || (resizableRecordAsset && validSha256Etag))
                  && sourceMatchesPersistedSize
                  && resized.body.byteLength <= MAX_CACHEABLE_ASSET_BYTES,
              };
            }
            return {
              body: sourceBuffer,
              contentType: sourceContentType,
              cacheable:
                cacheableBrandingOrAvatarAsset
                && sourceMatchesPersistedSize
                && sourceBuffer.byteLength <= MAX_CACHEABLE_ASSET_BYTES,
            };
          },
          { signal: requestAbort.signal },
        );
        if (res.writableEnded || res.destroyed) {
          return;
        }
        const responseContentType = loaded.contentType || asset.contentType || "application/octet-stream";
        applyAssetContentHeaders(res, asset, {
          responseContentType,
          contentLength: loaded.body.byteLength,
          allowPrivateRevalidation:
            cacheableBrandingOrAvatarAsset
            && (loaded.cached || loaded.body.byteLength === asset.byteSize),
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(loaded.body);
        }
        return;
      } catch (err) {
        if (err instanceof AssetCacheClientAbortedError || res.writableEnded || res.destroyed) {
          return;
        }
        if (!(err instanceof AssetCacheBypassError)) {
          next(err);
          return;
        }
        res.setHeader("Accept-Ranges", "bytes");
        if (validSha256Etag) {
          res.setHeader("ETag", `"${asset.sha256}"`);
        }
      } finally {
        res.off("close", onClose);
      }
    }

    if (
      !rawRange
      && !range
      && cacheableBrandingOrAvatarAsset
      && asset.byteSize > 0
      && asset.byteSize <= MAX_CACHEABLE_ASSET_BYTES
    ) {
      const cacheKey = `${asset.companyId}:${asset.id}:${asset.sha256}`;
      const requestAbort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          requestAbort.abort();
        }
      };
      res.on("close", onClose);
      try {
        const loaded = await contentCache.getOrLoad(
          cacheKey,
          asset.byteSize,
          (signal) => storage.getObject(asset.companyId, asset.objectKey, { signal }),
          { signal: requestAbort.signal },
        );
        if (res.writableEnded || res.destroyed) {
          if (loaded.kind === "stream" && !loaded.stream.destroyed) {
            loaded.stream.destroy();
          }
          return;
        }
        const responseContentType = asset.contentType || loaded.contentType || "application/octet-stream";
        if (loaded.kind === "stream") {
          res.off("close", onClose);
          applyAssetContentHeaders(res, asset, {
            responseContentType,
            contentLength: loaded.contentLength,
            allowPrivateRevalidation: false,
          });
          loaded.stream.on("error", (err) => {
            next(err);
          });
          res.on("close", () => loaded.stream.destroy());
          loaded.stream.pipe(res);
          return;
        }
        applyAssetContentHeaders(res, asset, {
          responseContentType,
          contentLength: loaded.body.byteLength,
          allowPrivateRevalidation: loaded.cached,
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(loaded.body);
        }
        return;
      } catch (err) {
        if (err instanceof AssetCacheClientAbortedError || res.writableEnded || res.destroyed) {
          return;
        }
        if (!(err instanceof AssetCacheBypassError)) {
          next(err);
          return;
        }
      } finally {
        res.off("close", onClose);
      }
    }

    try {
      const object = await storage.getObject(asset.companyId, asset.objectKey, range ? { range } : undefined);
      const responseContentType = asset.contentType || object.contentType || "application/octet-stream";
      applyAssetContentHeaders(res, asset, {
        responseContentType,
        contentLength: range ? range.end - range.start + 1 : asset.byteSize || object.contentLength || 0,
        range,
        allowPrivateRevalidation: !range && cacheableBrandingOrAvatarAsset,
      });
      object.stream.on("error", (err) => {
        next(err);
      });
      res.on("close", () => object.stream.destroy());
      object.stream.pipe(res);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
