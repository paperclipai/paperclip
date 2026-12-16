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

async function buildApp(
  storage: StorageService,
  resolveActor: (req: express.Request) => express.Request["actor"] = () => ({
    type: "board",
    source: "session",
    userId: "user-1",
    companyIds: ["company-1"],
    isInstanceAdmin: false,
  }),
) {
  const { assetRoutes } = await import("../routes/assets.js");
  const app = express();
  app.use((req, _res, next) => {
    req.actor = resolveActor(req);
    next();
  });
  app.use("/api", assetRoutes({} as never, storage));
  app.use(errorHandler);
  return app;
}

describe("GET /api/assets/:assetId/content conditional ETag and LRU cache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAssetByIdMock.mockReset();
    canActorReadAssetContentMock.mockReset();
    canActorReadAssetContentMock.mockResolvedValue(true);
  });

  it("emits Cache-Control: private, no-cache on full valid-sha256 responses and serves If-None-Match 304 with zero storage reads", async () => {
    const bytes = Buffer.from("company-logo-png-bytes");
    const asset = makeAsset({ byteSize: bytes.byteLength, sha256: sha256Hex(bytes) });
    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(asset);
    vi.mocked(storage.getObject).mockImplementation(async () => ({
      stream: Readable.from(bytes),
      contentType: "image/png",
      contentLength: bytes.byteLength,
    }));

    const app = await buildApp(storage);

    const first = await request(app).get("/api/assets/asset-1/content").expect(200);
    expect(first.headers["etag"]).toBe(`"${asset.sha256}"`);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers["accept-ranges"]).toBe("bytes");
    expect(first.headers["x-content-type-options"]).toBe("nosniff");
    expect(first.headers).not.toHaveProperty("content-security-policy");
    expect(Buffer.from(first.body)).toEqual(bytes);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    vi.mocked(storage.getObject).mockClear();

    for (const ifNoneMatch of [
      `"${asset.sha256}"`,
      `W/"${asset.sha256}"`,
      "*",
      `"0000000000000000000000000000000000000000000000000000000000000000", W/"${asset.sha256}", "other"`,
    ]) {
      const notModified = await request(app)
        .get("/api/assets/asset-1/content")
        .set("If-None-Match", ifNoneMatch)
        .expect(304);
      expect(notModified.headers["etag"]).toBe(`"${asset.sha256}"`);
      expect(notModified.headers["cache-control"]).toBe("private, no-cache");
      expect(notModified.headers["accept-ranges"]).toBe("bytes");
      expect(notModified.headers["x-content-type-options"]).toBe("nosniff");
      expect(notModified.headers).not.toHaveProperty("content-security-policy");
      expect(notModified.text ?? "").toBe("");
    }
    expect(storage.getObject).not.toHaveBeenCalled();
  });

  it("preserves sandbox CSP on 304 responses for non-inline assets such as SVG or HTML", async () => {
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><circle r='4'/></svg>");
    const asset = makeAsset({
      contentType: "image/svg+xml",
      originalFilename: "logo.svg",
      byteSize: svg.byteLength,
      sha256: sha256Hex(svg),
    });
    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(asset);
    const app = await buildApp(storage);

    const res = await request(app)
      .get("/api/assets/asset-1/content")
      .set("If-None-Match", `"${asset.sha256}"`)
      .expect(304);

    expect(res.headers["etag"]).toBe(`"${asset.sha256}"`);
    expect(res.headers["cache-control"]).toBe("private, no-cache");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(storage.getObject).not.toHaveBeenCalled();
  });

  it("always enforces company and asset-content authorization before 304 revalidation or LRU hits", async () => {
    const bytes = Buffer.from("sensitive-company-logo");
    const asset = makeAsset({ byteSize: bytes.byteLength, sha256: sha256Hex(bytes) });
    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(asset);
    vi.mocked(storage.getObject).mockImplementation(async () => ({
      stream: Readable.from(bytes),
      contentType: "image/png",
      contentLength: bytes.byteLength,
    }));

    const app = await buildApp(storage, (req) => {
      const mode = req.headers["x-test-actor"];
      if (mode === "cross-tenant") {
        return {
          type: "board",
          source: "session",
          userId: "outsider",
          companyIds: ["company-2"],
          isInstanceAdmin: false,
        };
      }
      if (mode === "scoped-key") {
        return {
          type: "board",
          source: "board_key",
          userId: "user-1",
          companyIds: ["company-1"],
          keyCompanyId: "company-1",
          keyScopes: { actions: ["issues:read"] },
          isInstanceAdmin: false,
        };
      }
      return {
        type: "board",
        source: "session",
        userId: "user-1",
        companyIds: ["company-1"],
        isInstanceAdmin: false,
      };
    });

    // Warm the server LRU cache with an authorized read.
    await request(app).get("/api/assets/asset-1/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Cross-tenant requests must get 404 (no existence or ETag oracle) both with and without If-None-Match.
    const crossTenantPlain = await request(app)
      .get("/api/assets/asset-1/content")
      .set("x-test-actor", "cross-tenant")
      .expect(404);
    expect(crossTenantPlain.headers["etag"] ?? "").not.toContain(asset.sha256);

    const crossTenantConditional = await request(app)
      .get("/api/assets/asset-1/content")
      .set("x-test-actor", "cross-tenant")
      .set("If-None-Match", `"${asset.sha256}"`)
      .expect(404);
    expect(crossTenantConditional.headers["etag"] ?? "").not.toContain(asset.sha256);

    // Scoped board key without wildcard access must get 403 before 304 or LRU.
    await request(app)
      .get("/api/assets/asset-1/content")
      .set("x-test-actor", "scoped-key")
      .set("If-None-Match", `"${asset.sha256}"`)
      .expect(403);

    // Revoking canActorReadAssetContent must deny with 404 before 304 or LRU.
    canActorReadAssetContentMock.mockResolvedValueOnce(false);
    await request(app)
      .get("/api/assets/asset-1/content")
      .set("If-None-Match", `"${asset.sha256}"`)
      .expect(404);

    canActorReadAssetContentMock.mockResolvedValueOnce(false);
    await request(app)
      .get("/api/assets/asset-1/content")
      .expect(404);

    // Still authorized user gets LRU cache hit with zero extra storage reads.
    const cachedHit = await request(app).get("/api/assets/asset-1/content").expect(200);
    expect(Buffer.from(cachedHit.body)).toEqual(bytes);
    expect(storage.getObject).toHaveBeenCalledTimes(1);
  });

  it("serves small <=256 KiB assets from the server LRU and coalesces concurrent in-flight misses", async () => {
    const bytes = Buffer.alloc(64 * 1024, 0x2a);
    const asset = makeAsset({ byteSize: bytes.byteLength, sha256: sha256Hex(bytes) });
    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(asset);

    let releaseStream!: () => void;
    vi.mocked(storage.getObject).mockImplementation(async () => {
      const stream = new PassThrough();
      releaseStream = () => {
        stream.write(bytes.subarray(0, 16 * 1024));
        stream.end(bytes.subarray(16 * 1024));
      };
      return {
        stream,
        contentType: "image/png",
        contentLength: bytes.byteLength,
      };
    });

    const app = await buildApp(storage);

    const concurrentPromises = Array.from({ length: 4 }, () =>
      request(app)
        .get("/api/assets/asset-1/content")
        .then((res) => res),
    );

    // Wait until the first request enters storage.getObject, then release bytes once.
    await vi.waitFor(() => {
      expect(storage.getObject).toHaveBeenCalledTimes(1);
    });
    releaseStream();

    const responses = await Promise.all(concurrentPromises);
    expect(storage.getObject).toHaveBeenCalledTimes(1);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers["content-length"]).toBe(String(bytes.byteLength));
      expect(res.headers["cache-control"]).toBe("private, no-cache");
      expect(Buffer.from(res.body)).toEqual(bytes);
    }

    // Subsequent sequential request hits the populated LRU with 0 additional storage reads.
    const hit = await request(app).get("/api/assets/asset-1/content").expect(200);
    expect(Buffer.from(hit.body)).toEqual(bytes);
    expect(storage.getObject).toHaveBeenCalledTimes(1);
  });

  it("evicts oldest entries when the 16 MiB byte budget is exceeded while retaining touched entries", async () => {
    const entrySize = 256 * 1024; // 64 entries fit exactly in 16 MiB
    const payloads = Array.from({ length: 65 }, (_, index) => {
      const buf = Buffer.alloc(entrySize, index + 1);
      return {
        id: `asset-${index}`,
        buf,
        asset: makeAsset({
          id: `asset-${index}`,
          objectKey: `company-1/assets/companies/icon-${index}.png`,
          byteSize: buf.byteLength,
          sha256: sha256Hex(buf),
        }),
      };
    });
    const byId = new Map(payloads.map((item) => [item.id, item]));
    const storage = makeStorage();
    getAssetByIdMock.mockImplementation(async (id: string) => byId.get(id)?.asset ?? null);
    vi.mocked(storage.getObject).mockImplementation(async (_companyId, objectKey) => {
      const found = payloads.find((item) => item.asset.objectKey === objectKey)!;
      return {
        stream: Readable.from(found.buf),
        contentType: "image/png",
        contentLength: found.buf.byteLength,
      };
    });

    const app = await buildApp(storage);

    // Fill 16 MiB completely with assets 0..63.
    for (let i = 0; i < 64; i++) {
      await request(app).get(`/api/assets/asset-${i}/content`).expect(200);
    }
    expect(storage.getObject).toHaveBeenCalledTimes(64);

    // Touch asset-0 so asset-1 becomes the oldest LRU entry.
    await request(app).get("/api/assets/asset-0/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(64);

    // Inserting asset-64 (pushing total over 16 MiB) must evict asset-1, keeping asset-0 cached.
    await request(app).get("/api/assets/asset-64/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(65);

    // asset-0 is still cached (no new storage read).
    await request(app).get("/api/assets/asset-0/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(65);

    // asset-1 was evicted (requires a storage read).
    await request(app).get("/api/assets/asset-1/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(66);
  });

  it("streams assets >256 KiB and Range requests directly without caching partial or errored reads", async () => {
    const largeBytes = Buffer.alloc(256 * 1024 + 1, 0x61);
    const largeAsset = makeAsset({
      id: "asset-large",
      byteSize: largeBytes.byteLength,
      sha256: sha256Hex(largeBytes),
    });
    const smallBytes = Buffer.from("0123456789abcdef");
    const smallAsset = makeAsset({
      id: "asset-small",
      byteSize: smallBytes.byteLength,
      sha256: sha256Hex(smallBytes),
    });
    const mismatchedAsset = makeAsset({
      id: "asset-mismatch",
      byteSize: 32,
      sha256: sha256Hex(Buffer.alloc(32, 1)),
    });

    const storage = makeStorage();
    getAssetByIdMock.mockImplementation(async (id: string) => {
      if (id === "asset-large") return largeAsset;
      if (id === "asset-small") return smallAsset;
      if (id === "asset-mismatch") return mismatchedAsset;
      return null;
    });

    let failSmallOnce = true;
    vi.mocked(storage.getObject).mockImplementation(async (_companyId, objectKey, options) => {
      if (objectKey === largeAsset.objectKey && assetIdFromCall === "asset-large") {
        return {
          stream: Readable.from(largeBytes),
          contentType: "image/png",
          contentLength: largeBytes.byteLength,
        };
      }
      if (options?.range) {
        const slice = smallBytes.subarray(options.range.start, options.range.end + 1);
        return {
          stream: Readable.from(slice),
          contentType: "image/png",
          contentLength: slice.byteLength,
        };
      }
      if (assetIdFromCall === "asset-mismatch") {
        // Return fewer bytes than asset.byteSize to ensure partial reads are never cached.
        return {
          stream: Readable.from(Buffer.from("truncated")),
          contentType: "image/png",
          contentLength: 9,
        };
      }
      if (failSmallOnce) {
        failSmallOnce = false;
        const broken = new PassThrough();
        queueMicrotask(() => broken.destroy(new Error("transient S3 read error")));
        return {
          stream: broken,
          contentType: "image/png",
          contentLength: smallBytes.byteLength,
        };
      }
      return {
        stream: Readable.from(smallBytes),
        contentType: "image/png",
        contentLength: smallBytes.byteLength,
      };
    });

    let assetIdFromCall = "";
    getAssetByIdMock.mockImplementation(async (id: string) => {
      assetIdFromCall = id;
      if (id === "asset-large") return largeAsset;
      if (id === "asset-small") return smallAsset;
      if (id === "asset-mismatch") return mismatchedAsset;
      return null;
    });

    const app = await buildApp(storage);

    // >256 KiB streams directly every time (not stored in LRU), while still allowing browser revalidation.
    const large1 = await request(app).get("/api/assets/asset-large/content").expect(200);
    expect(large1.headers["cache-control"]).toBe("private, no-cache");
    await request(app).get("/api/assets/asset-large/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // Range request with matching If-None-Match still returns 206 Partial Content with private, no-store.
    const rangeRes = await request(app)
      .get("/api/assets/asset-small/content")
      .set("Range", "bytes=0-3")
      .set("If-None-Match", `"${smallAsset.sha256}"`)
      .expect(206);
    expect(rangeRes.headers["cache-control"]).toBe("private, no-store");
    expect(Buffer.from(rangeRes.body)).toEqual(Buffer.from("0123"));
    expect(storage.getObject).toHaveBeenCalledTimes(3);

    // Mismatched byteSize read must NOT be cached in LRU.
    await request(app).get("/api/assets/asset-mismatch/content").expect(200);
    await request(app).get("/api/assets/asset-mismatch/content").expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(5);

    // Errored stream fails and does not poison the cache; next read succeeds and populates LRU.
    await request(app).get("/api/assets/asset-small/content").expect(500);
    expect(storage.getObject).toHaveBeenCalledTimes(6);

    const recovered = await request(app).get("/api/assets/asset-small/content").expect(200);
    expect(Buffer.from(recovered.body)).toEqual(smallBytes);
    expect(storage.getObject).toHaveBeenCalledTimes(7);

    const cachedAfterRecovery = await request(app).get("/api/assets/asset-small/content").expect(200);
    expect(Buffer.from(cachedAfterRecovery.body)).toEqual(smallBytes);
    expect(storage.getObject).toHaveBeenCalledTimes(7);
  });

  it("cancels shared in-flight loads when all waiting clients disconnect or the load times out, while surviving single-waiter disconnects", async () => {
    const { createAssetContentCache, AssetCacheClientAbortedError } = await import("../services/asset-content-cache.js");
    const payload = Buffer.from("coalesced-bytes");

    // 1. Partial disconnect: waiter A aborts, waiter B stays connected -> stream stays alive and caches result.
    const cache1 = createAssetContentCache({ loadTimeoutMs: 5_000 });
    const stream1 = new PassThrough();
    const waitA = new AbortController();
    const waitB = new AbortController();

    const pA = cache1.getOrLoad(
      "c1:a1:sha1",
      payload.byteLength,
      async () => ({ stream: stream1, contentType: "image/png" }),
      { signal: waitA.signal },
    );
    const pB = cache1.getOrLoad(
      "c1:a1:sha1",
      payload.byteLength,
      async () => ({ stream: stream1, contentType: "image/png" }),
      { signal: waitB.signal },
    );

    waitA.abort();
    await expect(pA).rejects.toBeInstanceOf(AssetCacheClientAbortedError);
    expect(stream1.destroyed).toBe(false);
    expect(cache1.inFlightSize).toBe(1);

    stream1.end(payload);
    const resB = await pB;
    expect(resB.kind).toBe("buffer");
    if (resB.kind === "buffer") {
      expect(resB.body).toEqual(payload);
      expect(resB.cached).toBe(true);
    }
    expect(cache1.inFlightSize).toBe(0);

    // 2. Total disconnect: all waiting clients abort -> stream is destroyed and inFlight is cleared so a new read succeeds.
    const cache2 = createAssetContentCache({ loadTimeoutMs: 5_000 });
    const stalledStream = new PassThrough();
    let capturedLoadSignal: AbortSignal | undefined;
    const onlyWaiter = new AbortController();

    const abandonedPromise = cache2.getOrLoad(
      "c1:a2:sha2",
      payload.byteLength,
      async (signal) => {
        capturedLoadSignal = signal;
        return { stream: stalledStream, contentType: "image/png" };
      },
      { signal: onlyWaiter.signal },
    );
    await vi.waitFor(() => {
      expect(capturedLoadSignal).toBeDefined();
    });

    onlyWaiter.abort();
    await expect(abandonedPromise).rejects.toBeInstanceOf(AssetCacheClientAbortedError);
    expect(capturedLoadSignal?.aborted).toBe(true);
    expect(stalledStream.destroyed).toBe(true);
    expect(cache2.inFlightSize).toBe(0);

    const freshAfterAbandon = await cache2.getOrLoad(
      "c1:a2:sha2",
      payload.byteLength,
      async () => ({ stream: Readable.from(payload), contentType: "image/png" }),
    );
    expect(freshAfterAbandon.kind === "buffer" ? freshAfterAbandon.body : null).toEqual(payload);

    // 3. Bounded load lifetime on both stalled streams AND never-settling loaders.
    const cache3 = createAssetContentCache({ loadTimeoutMs: 25 });
    const timedOutStream = new PassThrough();
    await expect(
      cache3.getOrLoad("c1:a3:sha3", payload.byteLength, async () => ({
        stream: timedOutStream,
        contentType: "image/png",
      })),
    ).rejects.toThrow(/timed out/i);
    expect(timedOutStream.destroyed).toBe(true);
    expect(cache3.inFlightSize).toBe(0);
    expect(cache3.inFlightBytes).toBe(0);

    const cacheHungLoader = createAssetContentCache({ loadTimeoutMs: 25, maxInFlightLoads: 1 });
    await expect(
      cacheHungLoader.getOrLoad("c1:hung:sha", payload.byteLength, () => new Promise(() => {})),
    ).rejects.toThrow(/timed out/i);
    // Reservation stays held while the uncooperative background loader remains unsettled, blocking unbounded memory growth.
    expect(cacheHungLoader.inFlightBytes).toBe(payload.byteLength);
  });

  it("bounds concurrent cold loads and in-flight bytes within the cache budget and falls back to direct streaming when full", async () => {
    const {
      createAssetContentCache,
      AssetCacheBypassError,
      DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_LOADS,
    } = await import("../services/asset-content-cache.js");

    // 1. Unit check: maxInFlightLoads and maxInFlightBytes cap concurrent cold misses while still coalescing same-key waiters.
    const payload = Buffer.alloc(1024, 0x33);
    const boundedCache = createAssetContentCache({
      maxEntryBytes: 2048,
      maxTotalBytes: 4096,
      maxInFlightLoads: 2,
      maxInFlightBytes: 2048,
    });
    const s1 = new PassThrough();
    const s2 = new PassThrough();

    const load1 = boundedCache.getOrLoad("c1:k1:sha1", payload.byteLength, async () => ({ stream: s1 }));
    const load1Coalesced = boundedCache.getOrLoad("c1:k1:sha1", payload.byteLength, async () => ({ stream: s1 }));
    const load2 = boundedCache.getOrLoad("c1:k2:sha2", payload.byteLength, async () => ({ stream: s2 }));

    expect(boundedCache.inFlightSize).toBe(2);
    expect(boundedCache.inFlightBytes).toBe(2048);

    // Distinct 3rd cold load exceeds cold-load concurrency / in-flight byte cap -> rejects with AssetCacheBypassError.
    await expect(
      boundedCache.getOrLoad("c1:k3:sha3", payload.byteLength, async () => ({
        stream: Readable.from(payload),
      })),
    ).rejects.toBeInstanceOf(AssetCacheBypassError);

    s1.end(payload);
    s2.end(payload);
    await Promise.all([load1, load1Coalesced, load2]);
    expect(boundedCache.inFlightSize).toBe(0);
    expect(boundedCache.inFlightBytes).toBe(0);
    expect(boundedCache.totalBytes).toBe(2048);

    // 2. Route check: when DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_LOADS distinct cold loads are active,
    // an extra distinct cold asset request seamlessly falls back to direct streaming (200 OK).
    const totalConcurrent = DEFAULT_ASSET_CACHE_MAX_IN_FLIGHT_LOADS + 2;
    const items = Array.from({ length: totalConcurrent }, (_, idx) => {
      const buf = Buffer.from(`icon-payload-${idx}`);
      return {
        id: `cold-${idx}`,
        buf,
        stream: new PassThrough(),
        asset: makeAsset({
          id: `cold-${idx}`,
          objectKey: `company-1/assets/companies/cold-${idx}.png`,
          byteSize: buf.byteLength,
          sha256: sha256Hex(buf),
        }),
      };
    });
    const byId = new Map(items.map((item) => [item.id, item]));
    const byKey = new Map(items.map((item) => [item.asset.objectKey, item]));

    const storage = makeStorage();
    getAssetByIdMock.mockImplementation(async (id: string) => byId.get(id)?.asset ?? null);
    vi.mocked(storage.getObject).mockImplementation(async (_companyId, objectKey) => {
      const item = byKey.get(objectKey)!;
      return {
        stream: item.stream,
        contentType: "image/png",
        contentLength: item.buf.byteLength,
      };
    });

    const app = await buildApp(storage);
    const pendingRequests = items.map((item) =>
      request(app)
        .get(`/api/assets/${item.id}/content`)
        .then((res) => res),
    );

    await vi.waitFor(() => {
      expect(storage.getObject).toHaveBeenCalledTimes(totalConcurrent);
    });
    for (const item of items) {
      item.stream.end(item.buf);
    }

    const results = await Promise.all(pendingRequests);
    for (let idx = 0; idx < totalConcurrent; idx++) {
      expect(results[idx]!.status).toBe(200);
      expect(Buffer.from(results[idx]!.body)).toEqual(items[idx]!.buf);
    }
  });

  it("allows caching for each allowed branding/avatar path and keeps sensitive or non-branding namespaces private, no-store", async () => {
    const allowedBytes = Buffer.from("branding-avatar-bytes");
    const allowedSha = sha256Hex(allowedBytes);
    const allowedKeys = [
      "company-1/assets/companies/2026/12/15/logo.png",
      "company-1/agent-avatars/agent-1/2026/12/15/avatar.png",
      "company-1/assets/profiles/user-1/2026/12/15/avatar.png",
    ];

    const allowedStorage = makeStorage();
    vi.mocked(allowedStorage.getObject).mockImplementation(async () => ({
      stream: Readable.from(allowedBytes),
      contentType: "image/png",
      contentLength: allowedBytes.byteLength,
    }));
    const allowedApp = await buildApp(allowedStorage);

    for (const [idx, objectKey] of allowedKeys.entries()) {
      getAssetByIdMock.mockResolvedValue(
        makeAsset({
          id: `allowed-${idx}`,
          objectKey,
          byteSize: allowedBytes.byteLength,
          sha256: allowedSha,
        }),
      );
      const warm = await request(allowedApp).get(`/api/assets/allowed-${idx}/content`).expect(200);
      expect(warm.headers["cache-control"]).toBe("private, no-cache");
      await request(allowedApp)
        .get(`/api/assets/allowed-${idx}/content`)
        .set("If-None-Match", `"${allowedSha}"`)
        .expect(304);
      // LRU hit without If-None-Match performs zero extra storage reads.
      await request(allowedApp).get(`/api/assets/allowed-${idx}/content`).expect(200);
    }
    expect(allowedStorage.getObject).toHaveBeenCalledTimes(allowedKeys.length);

    const secretBytes = Buffer.from("private-task-attachment-bytes");
    const sha = sha256Hex(secretBytes);
    const sensitiveKeys = [
      "company-1/issues/11111111-1111-4111-8111-111111111111/secret.png",
      "company-1/assets/issues/drafts/draft.png",
      "company-1/assets/agents/agent-1/prompt-image.png",
      "company-1/assets/agent-avatars/forged-via-generic-upload.png",
      "company-1/assets/records/rec-1/attachment.png",
      "company-1/runner-api/capture.txt",
      "company-1/assets/general/imported-task-image.png",
    ];

    const storage = makeStorage();
    vi.mocked(storage.getObject).mockImplementation(async () => ({
      stream: Readable.from(secretBytes),
      contentType: "image/png",
      contentLength: secretBytes.byteLength,
    }));
    const app = await buildApp(storage);

    for (const [idx, objectKey] of sensitiveKeys.entries()) {
      getAssetByIdMock.mockResolvedValue(
        makeAsset({
          id: `sensitive-${idx}`,
          objectKey,
          byteSize: secretBytes.byteLength,
          sha256: sha,
        }),
      );

      const first = await request(app).get(`/api/assets/sensitive-${idx}/content`).expect(200);
      expect(first.headers["cache-control"]).toBe("private, no-store");

      // Matching If-None-Match must NOT return 304 and must NOT read from the server LRU.
      const second = await request(app)
        .get(`/api/assets/sensitive-${idx}/content`)
        .set("If-None-Match", `"${sha}"`)
        .expect(200);
      expect(second.headers["cache-control"]).toBe("private, no-store");
      expect(Buffer.from(second.body)).toEqual(secretBytes);
    }

    // Every single read hit storage directly (2 reads per sensitive namespace, 0 cached in LRU).
    expect(storage.getObject).toHaveBeenCalledTimes(sensitiveKeys.length * 2);

    // Generic POST /companies/:companyId/assets/images rejects reserved 'companies' namespace and non-image 'profiles/*' uploads.
    await request(app)
      .post("/api/companies/company-1/assets/images")
      .field("namespace", "companies")
      .attach("file", Buffer.from("png"), { filename: "forged-logo.png", contentType: "image/png" })
      .expect(400);

    await request(app)
      .post("/api/companies/company-1/assets/images")
      .field("namespace", "profiles/user-1")
      .attach("file", Buffer.from("secret text"), { filename: "notes.txt", contentType: "text/plain" })
      .expect(422);

    // Allowed non-logo image formats (e.g. image/heic from the attachment allowlist) still succeed for profile photos.
    vi.mocked(storage.putFile).mockResolvedValueOnce({
      provider: "s3",
      objectKey: "company-1/assets/profiles/user-1/2026/12/15/photo.heic",
      contentType: "image/heic",
      byteSize: 10,
      sha256: sha,
      originalFilename: "photo.heic",
    });
    createAssetMock.mockResolvedValueOnce(
      makeAsset({
        id: "profile-heic",
        objectKey: "company-1/assets/profiles/user-1/2026/12/15/photo.heic",
        contentType: "image/heic",
        byteSize: 10,
        sha256: sha,
        originalFilename: "photo.heic",
      }),
    );
    await request(app)
      .post("/api/companies/company-1/assets/images")
      .field("namespace", "profiles/user-1")
      .attach("file", Buffer.from("heic-photo"), { filename: "photo.heic", contentType: "image/heic" })
      .expect(201);
  });

  it("streams an oversize >256 KiB body in a single storage read without double-fetching when persisted byteSize is stale", async () => {
    const actualOversize = Buffer.alloc(300 * 1024, 0x5a);
    const staleAsset = makeAsset({
      id: "stale-size-logo",
      objectKey: "company-1/assets/companies/stale-logo.png",
      byteSize: 1024, // Stale DB size <= 256 KiB while actual stream is 300 KiB
      sha256: sha256Hex(actualOversize),
    });

    const storage = makeStorage();
    getAssetByIdMock.mockResolvedValue(staleAsset);
    vi.mocked(storage.getObject).mockImplementation(async () => {
      const chunked = new PassThrough();
      queueMicrotask(() => {
        chunked.write(actualOversize.subarray(0, 512));
        chunked.write(actualOversize.subarray(512, 2048)); // crosses reservedBytes (1024) mid-stream
        chunked.end(actualOversize.subarray(2048));
      });
      return {
        stream: chunked,
        contentType: "image/png",
        // Omit contentLength to exercise mid-stream overflow handoff without double-fetching.
      };
    });

    const app = await buildApp(storage);
    const res = await request(app).get("/api/assets/stale-size-logo/content").expect(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(Buffer.from(res.body)).toEqual(actualOversize);
    // Zero double-fetch: storage.getObject was called exactly once.
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Immediate nextTick source error right after crossing reservedBytes must surface as HTTP 500 without crashing via unhandled 'error'.
    vi.mocked(storage.getObject).mockImplementationOnce(async () => {
      const failingChunked = new PassThrough();
      queueMicrotask(() => {
        failingChunked.write(actualOversize.subarray(0, 512));
        failingChunked.write(actualOversize.subarray(512, 2048)); // crosses reservedBytes (1024), triggering handoff
        process.nextTick(() => {
          failingChunked.destroy(new Error("immediate post-overflow socket reset"));
        });
      });
      return {
        stream: failingChunked,
        contentType: "image/png",
      };
    });

    await request(app).get("/api/assets/stale-size-logo/content").expect(500);
    expect(storage.getObject).toHaveBeenCalledTimes(2);
  });

  it("resizes large >1 MiB raster avatars via ?size=, snaps arbitrary sizes to allowlisted buckets, caches thumbnails in LRU, and serves 304 before storage", async () => {
    // Generate a deterministic >1 MiB high-res RGBA PNG (640x640 noisy pixels so PNG stays >1 MiB).
    const width = 640;
    const height = 640;
    const raw = Buffer.allocUnsafe(width * height * 4);
    let seed = 0x12345678;
    for (let i = 0; i < raw.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed & 0xff;
      raw[i + 1] = (seed >>> 8) & 0xff;
      raw[i + 2] = (seed >>> 16) & 0xff;
      raw[i + 3] = 200; // non-opaque alpha to verify alpha preservation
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

    // 1. Request ?size=64 -> downscales to <=64x64, preserves alpha, much smaller payload, size-qualified ETag.
    const first = await request(app).get("/api/assets/large-avatar/content?size=64").expect(200);
    expect(first.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.headers["accept-ranges"]).toBe("none");
    expect(first.headers["content-type"]).toBe("image/png");
    const firstBody = Buffer.from(first.body);
    expect(firstBody.byteLength).toBeLessThan(64 * 1024);
    const meta = await sharp(firstBody).metadata();
    expect(meta).toMatchObject({ format: "png", width: 64, height: 64, hasAlpha: true });
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 1b. Range header on a ?size= URL does not mix raw bytes: returns 200 with Accept-Ranges: none and resized bytes.
    const rangeOnSized = await request(app)
      .get("/api/assets/large-avatar/content?size=64")
      .set("Range", "bytes=0-99")
      .expect(200);
    expect(rangeOnSized.headers["accept-ranges"]).toBe("none");
    expect(rangeOnSized.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(Buffer.from(rangeOnSized.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 2. Second ?size=64 hits the LRU cache -> 0 additional storage reads.
    const cachedHit = await request(app).get("/api/assets/large-avatar/content?size=64").expect(200);
    expect(cachedHit.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(Buffer.from(cachedHit.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 3. Arbitrary ?size=53 snaps upward to bucket 64 -> reuses the SAME LRU entry (0 extra storage reads).
    const snapped = await request(app).get("/api/assets/large-avatar/content?size=53").expect(200);
    expect(snapped.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(Buffer.from(snapped.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 4. Conditional If-None-Match with size-qualified ETag returns 304 before storage.
    const notModified = await request(app)
      .get("/api/assets/large-avatar/content?size=64")
      .set("If-None-Match", `"${sha}-s64"`)
      .expect(304);
    expect(notModified.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(notModified.headers["cache-control"]).toBe("private, no-cache");
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 5. Raw ETag must NOT falsely match a resized ?size=64 request.
    const rawEtagOnThumb = await request(app)
      .get("/api/assets/large-avatar/content?size=64")
      .set("If-None-Match", `"${sha}"`)
      .expect(200);
    expect(rawEtagOnThumb.headers["etag"]).toBe(`"${sha}-s64"`);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 6. Invalid ?size= returns 400 without touching storage.
    await request(app).get("/api/assets/large-avatar/content?size=abc").expect(400);
    await request(app).get("/api/assets/large-avatar/content?size=0").expect(400);
    await request(app).get("/api/assets/large-avatar/content?size=-32").expect(400);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 7. Omitting ?size= returns raw original unresized bytes and raw ETag.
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

    // Non-avatar issue attachment ignores ?size=, stays private, no-store, unresized.
    const issueRes = await request(app).get("/api/assets/issue-img/content?size=64").expect(200);
    expect(issueRes.headers["cache-control"]).toBe("private, no-store");
    expect(issueRes.headers["etag"]).toBe(`"${privateIssueAsset.sha256}"`);
    expect(Buffer.from(issueRes.body)).toEqual(validPng);

    // SVG company logo ignores ?size=, preserves sandbox CSP and original SVG bytes.
    const svgRes = await request(app).get("/api/assets/svg-logo/content?size=128").expect(200);
    expect(svgRes.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(svgRes.headers["etag"]).toBe(`"${svgLogo.sha256}"`);
    expect(Buffer.from(svgRes.body)).toEqual(svgBytes);

    // Malformed raster bytes fall back safely to original bytes without 500.
    const corruptRes = await request(app).get("/api/assets/corrupt-avatar/content?size=64").expect(200);
    expect(Buffer.from(corruptRes.body)).toEqual(dummyBytes);

    // Revoked actor gets 404 even with invalid ?size= or matching If-None-Match.
    canActorReadAssetContentMock.mockResolvedValueOnce(false);
    await request(app).get("/api/assets/corrupt-avatar/content?size=invalid").expect(404);
  });

  it("coalesces concurrent ?size= resizes, resizes JPEG/WebP, and enforces dedicated compute source-byte and uncacheable budgets", async () => {
    const {
      createAssetContentCache,
      AssetCacheBypassError,
      AssetCacheClientAbortedError,
    } = await import("../services/asset-content-cache.js");

    // 1. Route-level concurrent coalescing + JPEG/WebP format preservation.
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

    // 2. Unit-level compute source-byte budget, concurrency cap, abort, and uncacheable negative-cache bypass.
    const cache = createAssetContentCache({
      maxEntryBytes: 1024,
      maxTotalBytes: 4096,
      maxInFlightComputes: 2,
      maxComputeSourceBytes: 5 * 1024 * 1024,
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

    // Second compute requesting 3 MiB exceeds 5 MiB compute source budget -> AssetCacheBypassError.
    await expect(
      cache.getOrCompute("c1:a2:sha2:s64", 3 * 1024 * 1024, async () => ({
        body: Buffer.from("ok"),
        contentType: "image/png",
      })),
    ).rejects.toBeInstanceOf(AssetCacheBypassError);

    // Waiting client aborting cancels the lone compute flight and releases compute source bytes.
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

    // Oversized computed output (> maxEntryBytes) is marked uncacheable so subsequent requests bypass without re-running loader.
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
});
