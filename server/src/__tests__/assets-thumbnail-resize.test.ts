import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import express from "express";
import sharp from "sharp";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import type { StorageService } from "../storage/types.js";

const { createAssetMock, getAssetByIdMock, canActorReadAssetContentMock } = vi.hoisted(() => ({
  createAssetMock: vi.fn(),
  getAssetByIdMock: vi.fn(),
  canActorReadAssetContentMock: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  assetService: vi.fn(() => ({
    create: createAssetMock,
    getById: getAssetByIdMock,
  })),
  logActivity: vi.fn(),
}));

vi.mock("../services/asset-content-access.js", () => ({
  canActorReadAssetContent: canActorReadAssetContentMock,
}));

function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeAsset(overrides: Record<string, unknown> = {}) {
  const bytes = Buffer.from("company-logo-png-bytes");
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "asset-1",
    companyId: "company-1",
    provider: "s3",
    objectKey: "company-1/assets/companies/logo.png",
    contentType: "image/png",
    byteSize: bytes.byteLength,
    sha256: sha256Hex(bytes),
    originalFilename: "logo.png",
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeStorage(): StorageService {
  return {
    provider: "s3",
    putFile: vi.fn(),
    getObject: vi.fn(),
    headObject: vi.fn(),
    deleteObject: vi.fn(),
  };
}

async function buildApp(storage: StorageService) {
  const { assetRoutes } = await import("../routes/assets.js");
  const app = express();
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      source: "session",
      userId: "user-1",
      companyIds: ["company-1"],
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", assetRoutes({} as never, storage));
  app.use(errorHandler);
  return app;
}

describe("GET /api/assets/:assetId/content?size= thumbnail resizing and compute budget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAssetByIdMock.mockReset();
    canActorReadAssetContentMock.mockReset();
    canActorReadAssetContentMock.mockResolvedValue(true);
  });

  it("resizes large >1 MiB raster avatars via ?size=, snaps arbitrary sizes to allowlisted buckets, caches thumbnails in LRU, and serves 304 before storage", async () => {
    const width = 640;
    const height = 640;
    const raw = Buffer.allocUnsafe(width * height * 4);
    let seed = 0x12345678;
    for (let i = 0; i < raw.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed & 0xff;
      raw[i + 1] = (seed >>> 8) & 0xff;
      raw[i + 2] = (seed >>> 16) & 0xff;
      raw[i + 3] = 200;
    }
    const largePng = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    expect(largePng.byteLength).toBeGreaterThan(1024 * 1024);

    const sha = sha256Hex(largePng);
    const asset = makeAsset({
      id: "large-avatar",
      objectKey: "company-1/agent-avatars/agent-1/2026/12/16/avatar.png",
      contentType: "image/png",
      byteSize: largePng.byteLength,
      sha256: sha,
      originalFilename: "avatar.png",
    });

    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(asset);
    vi.mocked(storage.getObject).mockImplementation(async () => ({
      stream: Readable.from(largePng),
      contentType: "image/png",
      contentLength: largePng.byteLength,
    }));

    const app = await buildApp(storage);

    const first = await request(app).get("/api/assets/large-avatar/content?size=64").expect(200);
    expect(first.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(first.headers["cache-control"]).toBe("private, max-age=300, must-revalidate");
    expect(first.headers["accept-ranges"]).toBe("none");
    expect(first.headers["content-type"]).toBe("image/png");
    const firstBody = Buffer.from(first.body);
    expect(firstBody.byteLength).toBeLessThan(64 * 1024);
    const meta = await sharp(firstBody).metadata();
    expect(meta).toMatchObject({ format: "png", width: 64, height: 64, hasAlpha: true });
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Range header on a ?size= URL returns 200 with Accept-Ranges: none and resized bytes.
    const rangeOnSized = await request(app)
      .get("/api/assets/large-avatar/content?size=64")
      .set("Range", "bytes=0-99")
      .expect(200);
    expect(rangeOnSized.headers["accept-ranges"]).toBe("none");
    expect(rangeOnSized.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(Buffer.from(rangeOnSized.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Second ?size=64 hits the LRU cache -> 0 additional storage reads.
    const cachedHit = await request(app).get("/api/assets/large-avatar/content?size=64").expect(200);
    expect(cachedHit.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(Buffer.from(cachedHit.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Arbitrary ?size=53 snaps upward to bucket 64 -> reuses the SAME LRU entry.
    const snapped = await request(app).get("/api/assets/large-avatar/content?size=53").expect(200);
    expect(snapped.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(Buffer.from(snapped.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Conditional If-None-Match with size-qualified ETag returns 304 before storage.
    const notModified = await request(app)
      .get("/api/assets/large-avatar/content?size=64")
      .set("If-None-Match", `"${sha}-s64"`)
      .expect(304);
    expect(notModified.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(notModified.headers["cache-control"]).toBe("private, max-age=300, must-revalidate");
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Raw ETag must NOT falsely match a resized ?size=64 request.
    const rawEtagOnThumb = await request(app)
      .get("/api/assets/large-avatar/content?size=64")
      .set("If-None-Match", `"${sha}"`)
      .expect(200);
    expect(rawEtagOnThumb.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Invalid ?size= returns 400 without touching storage.
    await request(app).get("/api/assets/large-avatar/content?size=abc").expect(400);
    await request(app).get("/api/assets/large-avatar/content?size=0").expect(400);
    await request(app).get("/api/assets/large-avatar/content?size=-32").expect(400);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Omitting ?size= returns raw original unresized bytes and raw ETag.
    const rawRes = await request(app).get("/api/assets/large-avatar/content").expect(200);
    expect(rawRes.headers["etag"]).toBe(`"${sha}"`);
    expect(Buffer.from(rawRes.body).byteLength).toBe(largePng.byteLength);
    expect(storage.getObject).toHaveBeenCalledTimes(2);
  });

  it("leaves non-avatar assets and SVG logos untouched on ?size=, enforces authz before ?size=, and falls back safely on malformed raster bytes", async () => {
    const validPng = await sharp({
      create: { width: 200, height: 200, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const privateIssueAsset = makeAsset({
      id: "issue-img",
      objectKey: "company-1/issues/11111111-1111-4111-8111-111111111111/screenshot.png",
      byteSize: validPng.byteLength,
      sha256: sha256Hex(validPng),
    });

    const svgBytes = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><circle r='4'/></svg>");
    const svgLogo = makeAsset({
      id: "svg-logo",
      objectKey: "company-1/assets/companies/logo.svg",
      contentType: "image/svg+xml",
      originalFilename: "logo.svg",
      byteSize: svgBytes.byteLength,
      sha256: sha256Hex(svgBytes),
    });

    const dummyBytes = Buffer.from("fake-png-bytes-not-a-real-image");
    const corruptAvatar = makeAsset({
      id: "corrupt-avatar",
      objectKey: "company-1/assets/profiles/user-1/2026/12/16/avatar.png",
      contentType: "image/png",
      byteSize: dummyBytes.byteLength,
      sha256: sha256Hex(dummyBytes),
    });

    const byId = new Map([
      ["issue-img", { asset: privateIssueAsset, bytes: validPng }],
      ["svg-logo", { asset: svgLogo, bytes: svgBytes }],
      ["corrupt-avatar", { asset: corruptAvatar, bytes: dummyBytes }],
    ]);

    const storage = makeStorage();
    getAssetByIdMock.mockImplementation(async (id: string) => byId.get(id)?.asset ?? null);
    vi.mocked(storage.getObject).mockImplementation(async (_companyId, objectKey) => {
      const found = Array.from(byId.values()).find((item) => item.asset.objectKey === objectKey)!;
      return {
        stream: Readable.from(found.bytes),
        contentType: found.asset.contentType,
        contentLength: found.bytes.byteLength,
      };
    });

    const app = await buildApp(storage);

    const issueRes = await request(app).get("/api/assets/issue-img/content?size=64").expect(200);
    expect(issueRes.headers["cache-control"]).toBe("private, no-store");
    expect(issueRes.headers["etag"]).toBe(`"${privateIssueAsset.sha256}"`);
    expect(Buffer.from(issueRes.body)).toEqual(validPng);

    const svgRes = await request(app).get("/api/assets/svg-logo/content?size=128").expect(200);
    expect(svgRes.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(svgRes.headers["etag"]).toBe(`"${svgLogo.sha256}"`);
    expect(Buffer.from(svgRes.body)).toEqual(svgBytes);

    const corruptRes = await request(app).get("/api/assets/corrupt-avatar/content?size=64").expect(200);
    expect(Buffer.from(corruptRes.body)).toEqual(dummyBytes);

    canActorReadAssetContentMock.mockResolvedValueOnce(false);
    await request(app).get("/api/assets/corrupt-avatar/content?size=invalid").expect(404);
  });

  it("coalesces concurrent ?size= resizes, resizes JPEG/WebP, and enforces dedicated compute source-byte and uncacheable budgets", async () => {
    const {
      createAssetContentCache,
      AssetCacheBypassError,
      AssetCacheClientAbortedError,
    } = await import("../services/asset-content-cache.js");

    const jpegBytes = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 220, g: 80, b: 40 } },
    })
      .jpeg({ quality: 90 })
      .toBuffer();
    const webpBytes = await sharp({
      create: { width: 300, height: 300, channels: 4, background: { r: 40, g: 180, b: 120, alpha: 0.5 } },
    })
      .webp({ quality: 90 })
      .toBuffer();

    const jpegAsset = makeAsset({
      id: "jpeg-logo",
      objectKey: "company-1/assets/companies/logo.jpg",
      contentType: "image/jpeg",
      byteSize: jpegBytes.byteLength,
      sha256: sha256Hex(jpegBytes),
      originalFilename: "logo.jpg",
    });
    const webpAsset = makeAsset({
      id: "webp-logo",
      objectKey: "company-1/assets/companies/logo.webp",
      contentType: "image/webp",
      byteSize: webpBytes.byteLength,
      sha256: sha256Hex(webpBytes),
      originalFilename: "logo.webp",
    });

    const storage = makeStorage();
    getAssetByIdMock.mockImplementation(async (id: string) => {
      if (id === "jpeg-logo") return jpegAsset;
      if (id === "webp-logo") return webpAsset;
      return null;
    });

    let releaseJpeg!: () => void;
    vi.mocked(storage.getObject).mockImplementation(async (_companyId, objectKey) => {
      if (objectKey === jpegAsset.objectKey) {
        const stream = new PassThrough();
        releaseJpeg = () => stream.end(jpegBytes);
        return { stream, contentType: "image/jpeg", contentLength: jpegBytes.byteLength };
      }
      return { stream: Readable.from(webpBytes), contentType: "image/webp", contentLength: webpBytes.byteLength };
    });

    const app = await buildApp(storage);
    const concurrent = Array.from({ length: 3 }, () =>
      request(app)
        .get("/api/assets/jpeg-logo/content?size=64")
        .then((res) => res),
    );
    await vi.waitFor(() => {
      expect(storage.getObject).toHaveBeenCalledTimes(1);
    });
    releaseJpeg();
    const responses = await Promise.all(concurrent);
    expect(storage.getObject).toHaveBeenCalledTimes(1);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe("image/jpeg");
      expect(await sharp(Buffer.from(res.body)).metadata()).toMatchObject({ format: "jpeg", width: 64, height: 48 });
    }

    const webpRes = await request(app).get("/api/assets/webp-logo/content?size=48").expect(200);
    expect(webpRes.headers["content-type"]).toBe("image/webp");
    expect(await sharp(Buffer.from(webpRes.body)).metadata()).toMatchObject({ format: "webp", width: 48, height: 48 });

    const cache = createAssetContentCache({
      maxEntryBytes: 1024,
      maxTotalBytes: 4096,
      maxInFlightComputes: 2,
      maxComputeSourceBytes: 5 * 1024 * 1024,
      maxQueuedComputes: 0,
      loadTimeoutMs: 5_000,
    });

    let finishFirst!: (value: { body: Buffer; contentType: string }) => void;
    const p1 = cache.getOrCompute(
      "c1:a1:sha1:s64",
      3 * 1024 * 1024,
      () => new Promise((resolve) => { finishFirst = resolve; }),
    );
    expect(cache.computeInFlightSize).toBe(1);
    expect(cache.computeInFlightBytes).toBe(3 * 1024 * 1024);

    await expect(
      cache.getOrCompute("c1:a2:sha2:s64", 3 * 1024 * 1024, async () => ({
        body: Buffer.from("ok"),
        contentType: "image/png",
      })),
    ).rejects.toBeInstanceOf(AssetCacheBypassError);

    const abortCtrl = new AbortController();
    const pAborted = cache.getOrCompute(
      "c1:a3:sha3:s64",
      1024 * 1024,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new AssetCacheClientAbortedError()), { once: true });
        }),
      { signal: abortCtrl.signal },
    );
    expect(cache.computeInFlightSize).toBe(2);
    expect(cache.computeInFlightBytes).toBe(4 * 1024 * 1024);
    abortCtrl.abort();
    await expect(pAborted).rejects.toBeInstanceOf(AssetCacheClientAbortedError);

    finishFirst({ body: Buffer.from("thumb"), contentType: "image/png" });
    const res1 = await p1;
    expect(res1.cached).toBe(true);
    expect(cache.computeInFlightSize).toBe(0);
    expect(cache.computeInFlightBytes).toBe(0);

    const oversizedLoader = vi.fn(async () => ({
      body: Buffer.alloc(2048, 0x77),
      contentType: "image/png",
    }));
    const oversized = await cache.getOrCompute("c1:huge:sha:s512", 4096, oversizedLoader);
    expect(oversized.cached).toBe(false);
    expect(oversizedLoader).toHaveBeenCalledTimes(1);
    await expect(
      cache.getOrCompute("c1:huge:sha:s512", 4096, oversizedLoader),
    ).rejects.toBeInstanceOf(AssetCacheBypassError);
    expect(oversizedLoader).toHaveBeenCalledTimes(1);
  });

  it("resizes Records assets for ?size= while preserving access checks and private, no-store policy", async () => {
    const largePng = await sharp({
      create: { width: 1024, height: 768, channels: 4, background: { r: 24, g: 112, b: 224, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const recordAsset = makeAsset({
      id: "record-img-1",
      objectKey: "company-1/assets/records/rec-1/2026/12/16/hero.png",
      contentType: "image/png",
      originalFilename: "hero.png",
      byteSize: largePng.byteLength,
      sha256: sha256Hex(largePng),
    });

    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(recordAsset);
    vi.mocked(storage.getObject).mockImplementation(async () => ({
      stream: Readable.from(largePng),
      contentType: "image/png",
      contentLength: largePng.byteLength,
    }));

    const app = await buildApp(storage);

    const resizedRes = await request(app)
      .get("/api/assets/record-img-1/content?size=128")
      .expect(200);
    expect(resizedRes.headers["cache-control"]).toBe("private, no-store");
    expect(resizedRes.headers["accept-ranges"]).toBe("none");
    expect(resizedRes.headers["etag"]).toBe(`"${recordAsset.sha256}-s128"`);
    const resizedMeta = await sharp(Buffer.from(resizedRes.body)).metadata();
    expect(resizedMeta.width).toBe(128);
    expect(resizedMeta.height).toBe(96);

    // Matching If-None-Match must NOT return 304 (preserving private, no-store),
    // while the bounded server thumbnail LRU avoids repeated storage reads and sharp work.
    const secondRes = await request(app)
      .get("/api/assets/record-img-1/content?size=128")
      .set("If-None-Match", `"${recordAsset.sha256}-s128"`)
      .expect(200);
    expect(secondRes.headers["cache-control"]).toBe("private, no-store");
    const secondMeta = await sharp(Buffer.from(secondRes.body)).metadata();
    expect(secondMeta.width).toBe(128);
    expect(secondMeta.height).toBe(96);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Without ?size=, full-resolution original is returned directly from storage.
    const fullRes = await request(app)
      .get("/api/assets/record-img-1/content")
      .expect(200);
    expect(fullRes.headers["cache-control"]).toBe("private, no-store");
    const fullMeta = await sharp(Buffer.from(fullRes.body)).metadata();
    expect(fullMeta.width).toBe(1024);
    expect(fullMeta.height).toBe(768);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // Access checks remain enforced before serving even a warm cached thumbnail.
    canActorReadAssetContentMock.mockResolvedValueOnce(false);
    await request(app)
      .get("/api/assets/record-img-1/content?size=128")
      .expect(404);
    expect(storage.getObject).toHaveBeenCalledTimes(2);
  });

  it("queues a burst of 16 concurrent 1.4 MiB ?size=64 avatar computes without bypassing to raw originals", async () => {
    const {
      createAssetContentCache,
      DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_COMPUTES,
      DEFAULT_ASSET_CACHE_MAX_COMPUTE_SOURCE_BYTES,
      DEFAULT_ASSET_CACHE_MAX_QUEUED_COMPUTES,
    } = await import("../services/asset-content-cache.js");

    expect(DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_COMPUTES).toBe(4);
    expect(DEFAULT_ASSET_CACHE_MAX_COMPUTE_SOURCE_BYTES).toBe(32 * 1024 * 1024);
    expect(DEFAULT_ASSET_CACHE_MAX_QUEUED_COMPUTES).toBe(32);

    const cache = createAssetContentCache();
    const avatarSourceBytes = Math.round(1.4 * 1024 * 1024);
    const thumbBody = Buffer.from("resized-64px-thumb");
    let maxConcurrentObserved = 0;
    let currentConcurrent = 0;
    const resolvers: Array<() => void> = [];

    const promises = Array.from({ length: 16 }, (_, idx) =>
      cache.getOrCompute(
        `c1:avatar-${idx}:sha-${idx}:s64`,
        avatarSourceBytes,
        async () => {
          currentConcurrent += 1;
          maxConcurrentObserved = Math.max(maxConcurrentObserved, currentConcurrent);
          await new Promise<void>((resolve) => {
            resolvers.push(() => {
              currentConcurrent -= 1;
              resolve();
            });
          });
          return { body: thumbBody, contentType: "image/png" };
        },
      ),
    );

    await vi.waitFor(() => {
      expect(cache.computeInFlightSize).toBe(4);
      expect(cache.computeQueuedSize).toBe(12);
    });

    while (resolvers.length > 0 || cache.computeInFlightSize > 0 || cache.computeQueuedSize > 0) {
      const batch = resolvers.splice(0);
      for (const release of batch) release();
      await new Promise((resolve) => setImmediate(resolve));
    }

    const results = await Promise.all(promises);
    expect(maxConcurrentObserved).toBe(4);
    expect(results).toHaveLength(16);
    for (const res of results) {
      expect(res.kind).toBe("buffer");
      expect(res.body).toEqual(thumbBody);
      expect(res.cached).toBe(true);
    }
    expect(cache.computeInFlightSize).toBe(0);
    expect(cache.computeInFlightBytes).toBe(0);
    expect(cache.computeQueuedSize).toBe(0);
  });

  it("resizes 2880x1800 (5.18 MP) Retina raster images cleanly within the 32 MiB concurrent decode budget", async () => {
    const {
      tryResizeRasterAssetImage,
      MAX_RESIZABLE_INPUT_PIXELS,
      MAX_CONCURRENT_RESIZE_DECODE_BYTES,
    } = await import("../services/asset-content-cache.js");
    expect(MAX_RESIZABLE_INPUT_PIXELS).toBe(8_388_608);
    expect(MAX_CONCURRENT_RESIZE_DECODE_BYTES).toBe(32 * 1024 * 1024);

    const retinaPng = await sharp({
      create: { width: 2880, height: 1800, channels: 4, background: { r: 30, g: 90, b: 180, alpha: 1 } },
    })
      .png({ compressionLevel: 1 })
      .toBuffer();

    const results = await Promise.all([
      tryResizeRasterAssetImage(retinaPng, "image/png", 128),
      tryResizeRasterAssetImage(retinaPng, "image/png", 128),
    ]);
    for (const resized of results) {
      expect(resized).not.toBeNull();
      expect(resized!.contentType).toBe("image/png");
      const meta = await sharp(resized!.body).metadata();
      expect(meta).toMatchObject({ format: "png", width: 128, height: 80 });
    }
  });

  it("cleans up aborted queued compute waiters without leaking slots and rejects overflow beyond maxQueuedComputes", async () => {
    const {
      createAssetContentCache,
      AssetCacheBypassError,
      AssetCacheClientAbortedError,
    } = await import("../services/asset-content-cache.js");

    const cache = createAssetContentCache({
      maxInFlightComputes: 1,
      maxComputeSourceBytes: 4 * 1024 * 1024,
      maxQueuedComputes: 2,
      loadTimeoutMs: 5_000,
    });

    let finishActive!: (value: { body: Buffer; contentType: string }) => void;
    const activeLoader = vi.fn(
      () => new Promise<{ body: Buffer; contentType: string }>((resolve) => { finishActive = resolve; }),
    );
    const pActive = cache.getOrCompute("c1:k1:sha1:s64", 2 * 1024 * 1024, activeLoader);
    expect(cache.computeInFlightSize).toBe(1);
    expect(cache.computeQueuedSize).toBe(0);

    // Queue waiter 1 (abortable) and waiter 2 (surviving).
    const abortCtrl = new AbortController();
    const abortedLoader = vi.fn(async () => ({ body: Buffer.from("never"), contentType: "image/png" }));
    const pQueuedAborted = cache.getOrCompute("c1:k2:sha2:s64", 2 * 1024 * 1024, abortedLoader, {
      signal: abortCtrl.signal,
    });
    const survivingLoader = vi.fn(async () => ({ body: Buffer.from("survived"), contentType: "image/png" }));
    const pQueuedSurviving = cache.getOrCompute("c1:k3:sha3:s64", 2 * 1024 * 1024, survivingLoader);

    expect(cache.computeQueuedSize).toBe(2);

    // Queue is full (2/2) -> 3rd queued waiter must throw AssetCacheBypassError immediately.
    await expect(
      cache.getOrCompute("c1:k4:sha4:s64", 2 * 1024 * 1024, async () => ({
        body: Buffer.from("overflow"),
        contentType: "image/png",
      })),
    ).rejects.toBeInstanceOf(AssetCacheBypassError);

    // Abort waiter 1 while queued -> rejects immediately, removes from queue, never calls loader.
    abortCtrl.abort();
    await expect(pQueuedAborted).rejects.toBeInstanceOf(AssetCacheClientAbortedError);
    expect(abortedLoader).not.toHaveBeenCalled();
    expect(cache.computeQueuedSize).toBe(1);

    // A duplicate waiter for k3 can now enter the freed queue slot and will hit cache after k3 completes.
    const dupLoader = vi.fn(async () => ({ body: Buffer.from("should-not-run"), contentType: "image/png" }));
    const pQueuedDup = cache.getOrCompute("c1:k3:sha3:s64", 2 * 1024 * 1024, dupLoader);
    expect(cache.computeQueuedSize).toBe(2);

    // Finish active compute -> k3 runs, caches, and duplicate k3 resolves from cache without calling dupLoader.
    finishActive({ body: Buffer.from("active-thumb"), contentType: "image/png" });
    const [resActive, resSurviving, resDup] = await Promise.all([pActive, pQueuedSurviving, pQueuedDup]);
    expect(resActive.body).toEqual(Buffer.from("active-thumb"));
    expect(resSurviving.body).toEqual(Buffer.from("survived"));
    expect(resDup.body).toEqual(Buffer.from("survived"));
    expect(survivingLoader).toHaveBeenCalledTimes(1);
    expect(dupLoader).not.toHaveBeenCalled();
    expect(cache.computeInFlightSize).toBe(0);
    expect(cache.computeInFlightBytes).toBe(0);
    expect(cache.computeQueuedSize).toBe(0);
  });

  it("negotiates image/webp on ?size= asset thumbnails with Vary: Accept, distinct ETags, and isolated cache/single-flight keys", async () => {
    const { acceptsWebp, resolveThumbnailNegotiation } = await import("../services/asset-thumbnail-negotiation.js");
    expect(acceptsWebp(undefined)).toBe(false);
    expect(acceptsWebp("*/*")).toBe(false);
    expect(acceptsWebp("image/*")).toBe(false);
    expect(acceptsWebp("image/png, image/jpeg")).toBe(false);
    expect(acceptsWebp("image/webp;q=0")).toBe(false);
    expect(acceptsWebp("image/webp; q=0.000, image/png")).toBe(false);
    expect(acceptsWebp("image/webp;q=invalid")).toBe(false);
    expect(acceptsWebp("image/webp")).toBe(true);
    expect(acceptsWebp("image/avif,image/webp,image/apng,image/*,*/*;q=0.8")).toBe(true);
    expect(acceptsWebp("image/webp;foo=bar;q=0.5")).toBe(true);
    expect(resolveThumbnailNegotiation("image/webp", "image/webp")).toEqual({
      format: "orig",
      preferWebp: false,
      varyAccept: false,
      cacheKeySuffix: "",
    });
    expect(resolveThumbnailNegotiation("image/jpeg", "image/webp")).toEqual({
      format: "webp",
      preferWebp: true,
      varyAccept: true,
      cacheKeySuffix: ":webp",
    });

    const width = 512;
    const height = 512;
    const raw = Buffer.allocUnsafe(width * height * 4);
    let seed = 0x55aa33cc;
    for (let i = 0; i < raw.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed & 0xff;
      raw[i + 1] = (seed >>> 8) & 0xff;
      raw[i + 2] = (seed >>> 16) & 0xff;
      raw[i + 3] = 255;
    }
    const pngBytes = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    const sha = sha256Hex(pngBytes);
    const avatarAsset = makeAsset({
      id: "webp-neg-avatar",
      objectKey: "company-1/agent-avatars/agent-1/2026/12/16/webp-neg.png",
      contentType: "image/png",
      byteSize: pngBytes.byteLength,
      sha256: sha,
      originalFilename: "webp-neg.png",
    });

    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(avatarAsset);
    vi.mocked(storage.getObject).mockImplementation(async () => ({
      stream: Readable.from(pngBytes),
      contentType: "image/png",
      contentLength: pngBytes.byteLength,
    }));

    const app = await buildApp(storage);

    const [webpRes, pngRes] = await Promise.all([
      request(app)
        .get("/api/assets/webp-neg-avatar/content?size=256")
        .set("Accept", "image/webp,image/*,*/*;q=0.8")
        .expect(200),
      request(app)
        .get("/api/assets/webp-neg-avatar/content?size=256")
        .set("Accept", "image/png")
        .expect(200),
    ]);

    expect(webpRes.headers["content-type"]).toBe("image/webp");
    expect(webpRes.headers["vary"]).toContain("Accept");
    expect(webpRes.headers["etag"]).toBe(`"${sha}-s256-webp"`);
    const webpBody = Buffer.from(webpRes.body);
    expect((await sharp(webpBody).metadata()).format).toBe("webp");

    expect(pngRes.headers["content-type"]).toBe("image/png");
    expect(pngRes.headers["vary"]).toContain("Accept");
    expect(pngRes.headers["etag"]).toBe(`"${sha}-s256"`);
    const pngBody = Buffer.from(pngRes.body);
    expect((await sharp(pngBody).metadata()).format).toBe("png");
    expect(webpBody.byteLength).toBeLessThan(pngBody.byteLength / 2);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    const notModWebp = await request(app)
      .get("/api/assets/webp-neg-avatar/content?size=256")
      .set("Accept", "image/webp")
      .set("If-None-Match", `"${sha}-s256-webp"`)
      .expect(304);
    expect(notModWebp.headers["etag"]).toBe(`"${sha}-s256-webp"`);
    expect(notModWebp.headers["vary"]).toContain("Accept");
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    const mismatch = await request(app)
      .get("/api/assets/webp-neg-avatar/content?size=256")
      .set("Accept", "image/webp;q=0")
      .set("If-None-Match", `"${sha}-s256-webp"`)
      .expect(200);
    expect(mismatch.headers["content-type"]).toBe("image/png");
    expect(mismatch.headers["etag"]).toBe(`"${sha}-s256"`);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    const sameDimWebp = await request(app)
      .get("/api/assets/webp-neg-avatar/content?size=512")
      .set("Accept", "image/webp")
      .expect(200);
    expect(sameDimWebp.headers["content-type"]).toBe("image/webp");
    expect(sameDimWebp.headers["etag"]).toBe(`"${sha}-s512-webp"`);
    expect((await sharp(Buffer.from(sameDimWebp.body)).metadata()).format).toBe("webp");

    const fullRes = await request(app)
      .get("/api/assets/webp-neg-avatar/content")
      .set("Accept", "image/webp")
      .expect(200);
    expect(fullRes.headers["content-type"]).toBe("image/png");
    expect(fullRes.headers["etag"]).toBe(`"${sha}"`);
    expect(Buffer.from(fullRes.body).byteLength).toBe(pngBytes.byteLength);
  });
});
