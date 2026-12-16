import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import type { StorageService } from "../storage/types.js";

const { getAssetByIdMock, canActorReadAssetContentMock } = vi.hoisted(() => ({
  getAssetByIdMock: vi.fn(),
  canActorReadAssetContentMock: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  assetService: vi.fn(() => ({
    create: vi.fn(),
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
});
