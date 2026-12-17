import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import express from "express";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageService } from "../storage/types.js";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
  createAttachment: vi.fn(),
  getAttachmentById: vi.fn(),
}));
const mockCompanyService = vi.hoisted(() => ({
  getById: vi.fn(),
}));
const mockWorkProductService = vi.hoisted(() => ({
  createForIssue: vi.fn(),
  getById: vi.fn(),
  update: vi.fn(),
}));
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(async () => ({
    allowed: true,
    explanation: "Allowed by test mock",
  })),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));

function registerRouteMocks() {
  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentTaskCompleted: vi.fn(),
    trackErrorHandlerCrash: vi.fn(),
  }));
  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
  }));
  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));
  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    agentService: () => ({ getById: vi.fn() }),
    companySkillService: () => ({}),
    companyService: () => mockCompanyService,
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => ({}),
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({}),
    heartbeatService: () => ({
      wakeup: vi.fn(async () => undefined),
      reportRunActivity: vi.fn(async () => undefined),
      getRun: vi.fn(async () => null),
      getActiveRunForAgent: vi.fn(async () => null),
      getQueuedAssignmentRunForIssue: vi.fn(async () => null),
      cancelRun: vi.fn(async () => null),
    }),
    instanceSettingsService: () => ({
      get: vi.fn(async () => ({
        id: "instance-settings-1",
        general: { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" },
      })),
      listCompanyIds: vi.fn(async () => ["company-1"]),
    }),
    issueApprovalService: () => ({}),
    issueReferenceService: () => ({
      deleteDocumentSource: async () => undefined,
      diffIssueReferenceSummary: () => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      }),
      emptySummary: () => ({ outbound: [], inbound: [] }),
      listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
      syncComment: async () => undefined,
      syncDocument: async () => undefined,
      syncIssue: async () => undefined,
    }),
    issueThreadInteractionService: () => ({
      listForIssue: vi.fn(async () => []),
      expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
      expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
    }),
    issueRecoveryActionService: () => ({
      getActiveForIssue: vi.fn(async () => null),
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueService: () => mockIssueService,
    logActivity: mockLogActivity,
    projectService: () => ({}),
    routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
    workProductService: () => mockWorkProductService,
  }));
}

function sha256Hex(input: Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function createStorage(bodyByKey: Map<string, { body: Buffer; contentType: string }>): StorageService {
  return {
    provider: "s3",
    putFile: vi.fn(),
    getObject: vi.fn(async (_companyId, objectKey, options) => {
      const entry = bodyByKey.get(objectKey);
      if (!entry) throw new Error(`Missing object ${objectKey}`);
      const range = options?.range;
      const slice = range ? entry.body.subarray(range.start, range.end + 1) : entry.body;
      return {
        stream: Readable.from(slice),
        contentType: entry.contentType,
        contentLength: slice.byteLength,
      };
    }),
    headObject: vi.fn(),
    deleteObject: vi.fn(),
  };
}

function makeAttachment(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "att-1",
    companyId: "company-1",
    issueId: "11111111-1111-4111-8111-111111111111",
    issueCommentId: null,
    assetId: "asset-1",
    provider: "s3",
    objectKey: "company-1/issues/issue-1/screenshot.png",
    contentType: "image/png",
    byteSize: 0,
    sha256: "",
    originalFilename: "screenshot.png",
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function createApp(storage: StorageService, options?: { companyIds?: string[] }) {
  const [{ errorHandler }, { issueRoutes }] = await Promise.all([
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
  ]);
  const app = express();
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "user-1",
      companyIds: options?.companyIds ?? ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes({} as any, storage));
  app.use(errorHandler);
  return app;
}

describe("GET /api/attachments/:attachmentId/content?size= thumbnail resizing and caching", () => {
  beforeAll(async () => {
    vi.resetModules();
    registerRouteMocks();
    await Promise.all([
      vi.importActual("../middleware/index.js"),
      vi.importActual("../routes/issues.js"),
    ]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      explanation: "Allowed by test mock",
    });
    mockIssueService.getById.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      projectId: null,
      parentId: null,
      status: "todo",
      assigneeAgentId: null,
      assigneeUserId: null,
      identifier: "ACM-1",
    });
    mockCompanyService.getById.mockResolvedValue({ id: "company-1" });
  });

  it("resizes large raster attachments, snaps buckets, caches in LRU, serves pre-storage 304, and preserves raw/download URLs", async () => {
    const width = 900;
    const height = 600;
    const raw = Buffer.allocUnsafe(width * height * 4);
    let seed = 0x98765432;
    for (let i = 0; i < raw.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed & 0xff;
      raw[i + 1] = (seed >>> 8) & 0xff;
      raw[i + 2] = (seed >>> 16) & 0xff;
      raw[i + 3] = 255;
    }
    const largePng = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    expect(largePng.byteLength).toBeGreaterThan(512 * 1024);

    const sha = sha256Hex(largePng);
    const attachment = makeAttachment({
      id: "att-large-png",
      objectKey: "company-1/issues/issue-1/large.png",
      contentType: "image/png",
      byteSize: largePng.byteLength,
      sha256: sha,
      originalFilename: "large.png",
    });
    mockIssueService.getAttachmentById.mockResolvedValue(attachment);

    const storage = createStorage(
      new Map([[attachment.objectKey, { body: largePng, contentType: "image/png" }]]),
    );
    const app = await createApp(storage);

    // 1. ?size=200 snaps upward to 256, resizes, and returns size-qualified ETag + Accept-Ranges: none.
    const first = await request(app).get("/api/attachments/att-large-png/content?size=200").expect(200);
    expect(first.headers["etag"]).toBe(`"${sha}-s256"`);
    expect(first.headers["accept-ranges"]).toBe("none");
    expect(first.headers["content-type"]).toBe("image/png");
    expect(first.headers["content-disposition"]).toBe('inline; filename="large.png"');
    expect(first.headers["cache-control"]).toBe("private, max-age=60");
    const firstBody = Buffer.from(first.body);
    expect(firstBody.byteLength).toBeLessThan(largePng.byteLength / 4);
    const meta = await sharp(firstBody).metadata();
    expect(meta.width).toBeLessThanOrEqual(256);
    expect(meta.height).toBeLessThanOrEqual(256);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 2. ?size=256 hits the same LRU cache entry -> 0 extra storage reads.
    const cached = await request(app).get("/api/attachments/att-large-png/content?size=256").expect(200);
    expect(cached.headers["etag"]).toBe(`"${sha}-s256"`);
    expect(Buffer.from(cached.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 3. Range header on a sized thumbnail is ignored (200 + Accept-Ranges: none).
    const ranged = await request(app)
      .get("/api/attachments/att-large-png/content?size=256")
      .set("Range", "bytes=0-31")
      .expect(200);
    expect(ranged.headers["accept-ranges"]).toBe("none");
    expect(Buffer.from(ranged.body)).toEqual(firstBody);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 4. Conditional If-None-Match with size-qualified ETag returns 304 before storage.
    const notModified = await request(app)
      .get("/api/attachments/att-large-png/content?size=256")
      .set("If-None-Match", `"${sha}-s256"`)
      .expect(304);
    expect(notModified.headers["etag"]).toBe(`"${sha}-s256"`);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // Raw ETag must not falsely match sized thumbnail.
    await request(app)
      .get("/api/attachments/att-large-png/content?size=256")
      .set("If-None-Match", `"${sha}"`)
      .expect(200);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 5. ?download=1&size=256 bypasses resizing and serves full raw bytes as attachment.
    const download = await request(app)
      .get("/api/attachments/att-large-png/content?download=1&size=256")
      .expect(200);
    expect(download.headers["content-disposition"]).toBe('attachment; filename="large.png"');
    expect(download.headers["etag"]).toBe(`"${sha}"`);
    expect(download.headers["accept-ranges"]).toBe("bytes");
    expect(Buffer.from(download.body).byteLength).toBe(largePng.byteLength);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // 6. Invalid ?size= returns 400 without touching storage.
    await request(app).get("/api/attachments/att-large-png/content?size=abc").expect(400);
    await request(app).get("/api/attachments/att-large-png/content?size=0").expect(400);
    await request(app).get("/api/attachments/att-large-png/content?size=-12").expect(400);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // 7. Omitting ?size= returns full raw bytes.
    const rawRes = await request(app).get("/api/attachments/att-large-png/content").expect(200);
    expect(rawRes.headers["etag"]).toBe(`"${sha}"`);
    expect(rawRes.headers["accept-ranges"]).toBe("bytes");
    expect(Buffer.from(rawRes.body).byteLength).toBe(largePng.byteLength);
    expect(storage.getObject).toHaveBeenCalledTimes(3);
  });

  it("enforces authz before ?size= validation, passes SVG through, and restores raw headers on corrupt raster fallback", async () => {
    const svgBytes = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><rect width='10' height='10'/></svg>");
    const svgAtt = makeAttachment({
      id: "att-svg",
      objectKey: "company-1/issues/issue-1/icon.svg",
      contentType: "image/svg+xml",
      byteSize: svgBytes.byteLength,
      sha256: sha256Hex(svgBytes),
      originalFilename: "icon.svg",
    });

    const corruptBytes = Buffer.from("not-a-valid-png-file-at-all");
    const corruptAtt = makeAttachment({
      id: "att-corrupt",
      objectKey: "company-1/issues/issue-1/corrupt.png",
      contentType: "image/png",
      byteSize: corruptBytes.byteLength,
      sha256: sha256Hex(corruptBytes),
      originalFilename: "corrupt.png",
    });

    const byId = new Map([
      ["att-svg", svgAtt],
      ["att-corrupt", corruptAtt],
    ]);
    mockIssueService.getAttachmentById.mockImplementation(async (id: string) => byId.get(id) ?? null);

    const storage = createStorage(
      new Map([
        [svgAtt.objectKey, { body: svgBytes, contentType: "image/svg+xml" }],
        [corruptAtt.objectKey, { body: corruptBytes, contentType: "image/png" }],
      ]),
    );
    const app = await createApp(storage);

    // SVG passes through untouched with sandbox CSP.
    const svgRes = await request(app).get("/api/attachments/att-svg/content?size=256").expect(200);
    expect(svgRes.headers["content-security-policy"]).toContain("sandbox");
    expect(svgRes.headers["etag"]).toBe(`"${svgAtt.sha256}"`);
    expect(Buffer.from(svgRes.body)).toEqual(svgBytes);

    // Corrupt PNG falls back to raw bytes and restores Accept-Ranges: bytes + raw ETag.
    const corruptRes = await request(app).get("/api/attachments/att-corrupt/content?size=256").expect(200);
    expect(corruptRes.headers["accept-ranges"]).toBe("bytes");
    expect(corruptRes.headers["etag"]).toBe(`"${corruptAtt.sha256}"`);
    expect(Buffer.from(corruptRes.body)).toEqual(corruptBytes);

    // Authz failure returns 404 even when ?size=invalid (no parameter-validation oracle).
    mockAccessService.decide.mockResolvedValueOnce({ allowed: false, explanation: "Denied" });
    await request(app).get("/api/attachments/att-corrupt/content?size=invalid").expect(404);

    // Cross-company read returns 404 even when ?size=invalid.
    const otherCompanyApp = await createApp(storage, { companyIds: ["company-2"] });
    await request(otherCompanyApp).get("/api/attachments/att-corrupt/content?size=invalid").expect(404);
  });

  it("queues >4 concurrent distinct thumbnail requests without falling back to raw bytes and supports HEAD", async () => {
    const pngs = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const body = await sharp({
          create: {
            width: 600,
            height: 400,
            channels: 4,
            background: { r: 20 + idx * 30, g: 80, b: 180, alpha: 1 },
          },
        })
          .png({ compressionLevel: 1 })
          .toBuffer();
        const sha = sha256Hex(body);
        const att = makeAttachment({
          id: `att-grid-${idx}`,
          objectKey: `company-1/issues/issue-1/grid-${idx}.png`,
          contentType: "image/png",
          byteSize: body.byteLength,
          sha256: sha,
          originalFilename: `grid-${idx}.png`,
        });
        return { att, body, sha };
      }),
    );

    const byId = new Map(pngs.map((item) => [item.att.id, item.att]));
    mockIssueService.getAttachmentById.mockImplementation(async (id: string) => byId.get(id) ?? null);

    const storage = createStorage(
      new Map(pngs.map((item) => [item.att.objectKey, { body: item.body, contentType: "image/png" }])),
    );
    const app = await createApp(storage);

    const responses = await Promise.all(
      pngs.map((item) => request(app).get(`/api/attachments/${item.att.id}/content?size=256`).expect(200)),
    );

    for (let i = 0; i < pngs.length; i += 1) {
      const res = responses[i]!;
      const item = pngs[i]!;
      expect(res.headers["etag"]).toBe(`"${item.sha}-s256"`);
      expect(res.headers["accept-ranges"]).toBe("none");
      const meta = await sharp(Buffer.from(res.body)).metadata();
      expect(meta.width).toBeLessThanOrEqual(256);
      expect(meta.height).toBeLessThanOrEqual(256);
    }

    // HEAD on a sized thumbnail returns 200 with size-qualified ETag and thumbnail Content-Length.
    const headRes = await request(app)
      .head(`/api/attachments/${pngs[0]!.att.id}/content?size=256`)
      .expect(200);
    expect(headRes.headers["etag"]).toBe(`"${pngs[0]!.sha}-s256"`);
    expect(headRes.headers["accept-ranges"]).toBe("none");
    expect(Number(headRes.headers["content-length"])).toBe(Buffer.from(responses[0]!.body).byteLength);
  });

  it("supports 1024 and 1600 modal preview buckets and caches thumbnails up to 1 MiB", async () => {
    const { ATTACHMENT_THUMBNAIL_MAX_ENTRY_BYTES } = await import("../services/attachment-thumbnail.js");
    expect(ATTACHMENT_THUMBNAIL_MAX_ENTRY_BYTES).toBe(1024 * 1024);

    // Build a noisy 2000x1200 WebP/PNG raster large enough that a 1600px preview stays >512 KiB (or tests 1600px bucket resizing & caching).
    const width = 2000;
    const height = 1200;
    const raw = Buffer.allocUnsafe(width * height * 3);
    let seed = 0x13579bdf;
    for (let i = 0; i < raw.length; i += 3) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed & 0xff;
      raw[i + 1] = (seed >>> 8) & 0xff;
      raw[i + 2] = (seed >>> 16) & 0xff;
    }
    const largeWebp = await sharp(raw, { raw: { width, height, channels: 3 } })
      .webp({ quality: 92 })
      .toBuffer();
    const sha = sha256Hex(largeWebp);
    const attachment = makeAttachment({
      id: "att-modal-webp",
      objectKey: "company-1/issues/issue-1/modal.webp",
      contentType: "image/webp",
      byteSize: largeWebp.byteLength,
      sha256: sha,
      originalFilename: "modal.webp",
    });
    mockIssueService.getAttachmentById.mockResolvedValue(attachment);

    const storage = createStorage(
      new Map([[attachment.objectKey, { body: largeWebp, contentType: "image/webp" }]]),
    );
    const app = await createApp(storage);

    const res1024 = await request(app).get("/api/attachments/att-modal-webp/content?size=1024").expect(200);
    expect(res1024.headers["etag"]).toBe(`"${sha}-s1024"`);
    expect(res1024.headers["content-type"]).toBe("image/webp");
    const meta1024 = await sharp(Buffer.from(res1024.body)).metadata();
    expect(meta1024.width).toBe(1024);
    expect(meta1024.height).toBeLessThanOrEqual(1024);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    const res1600 = await request(app).get("/api/attachments/att-modal-webp/content?size=1600").expect(200);
    expect(res1600.headers["etag"]).toBe(`"${sha}-s1600"`);
    expect(res1600.headers["content-type"]).toBe("image/webp");
    const body1600 = Buffer.from(res1600.body);
    expect(body1600.byteLength).toBeGreaterThan(512 * 1024);
    expect(body1600.byteLength).toBeLessThanOrEqual(1024 * 1024);
    const meta1600 = await sharp(body1600).metadata();
    expect(meta1600.width).toBe(1600);
    expect(meta1600.height).toBeLessThanOrEqual(1600);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // Second ?size=1600 request hits the 1 MiB-per-entry LRU cache with 0 extra storage reads.
    const cached1600 = await request(app).get("/api/attachments/att-modal-webp/content?size=1600").expect(200);
    expect(cached1600.headers["etag"]).toBe(`"${sha}-s1600"`);
    expect(Buffer.from(cached1600.body)).toEqual(body1600);
    expect(storage.getObject).toHaveBeenCalledTimes(2);
  });

  it("negotiates image/webp on ?size= thumbnails when Accept includes image/webp without cross-poisoning PNG cache or ETags", async () => {
    const width = 900;
    const height = 600;
    const raw = Buffer.allocUnsafe(width * height * 4);
    let seed = 0x2468ace1;
    for (let i = 0; i < raw.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed & 0xff;
      raw[i + 1] = (seed >>> 8) & 0xff;
      raw[i + 2] = (seed >>> 16) & 0xff;
      raw[i + 3] = 255;
    }
    const largePng = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    const sha = sha256Hex(largePng);
    const attachment = makeAttachment({
      id: "att-webp-neg",
      objectKey: "company-1/issues/issue-1/webp-neg.png",
      contentType: "image/png",
      byteSize: largePng.byteLength,
      sha256: sha,
      originalFilename: "webp-neg.png",
    });
    mockIssueService.getAttachmentById.mockResolvedValue(attachment);

    const storage = createStorage(
      new Map([[attachment.objectKey, { body: largePng, contentType: "image/png" }]]),
    );
    const app = await createApp(storage);

    // 1. Browser Accept header with image/webp gets WebP thumbnail, Vary: Accept, and -webp ETag.
    const webpRes = await request(app)
      .get("/api/attachments/att-webp-neg/content?size=512")
      .set("Accept", "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8")
      .expect(200);
    expect(webpRes.headers["content-type"]).toBe("image/webp");
    expect(webpRes.headers["vary"]).toContain("Accept");
    expect(webpRes.headers["etag"]).toBe(`"${sha}-s512-webp"`);
    const webpBody = Buffer.from(webpRes.body);
    const webpMeta = await sharp(webpBody).metadata();
    expect(webpMeta.format).toBe("webp");
    expect(webpMeta.width).toBeLessThanOrEqual(512);
    expect(webpMeta.height).toBeLessThanOrEqual(512);
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 2. Conditional 304 with -webp ETag and Accept: image/webp preserves Vary: Accept before storage.
    const webp304 = await request(app)
      .get("/api/attachments/att-webp-neg/content?size=512")
      .set("Accept", "image/webp")
      .set("If-None-Match", `"${sha}-s512-webp"`)
      .expect(304);
    expect(webp304.headers["etag"]).toBe(`"${sha}-s512-webp"`);
    expect(webp304.headers["vary"]).toContain("Accept");
    expect(storage.getObject).toHaveBeenCalledTimes(1);

    // 3. Non-WebP client sending -webp ETag must NOT get 304; gets PNG with non-webp ETag and separate cache entry.
    const pngRes = await request(app)
      .get("/api/attachments/att-webp-neg/content?size=512")
      .set("Accept", "image/png")
      .set("If-None-Match", `"${sha}-s512-webp"`)
      .expect(200);
    expect(pngRes.headers["content-type"]).toBe("image/png");
    expect(pngRes.headers["vary"]).toContain("Accept");
    expect(pngRes.headers["etag"]).toBe(`"${sha}-s512"`);
    const pngBody = Buffer.from(pngRes.body);
    const pngMeta = await sharp(pngBody).metadata();
    expect(pngMeta.format).toBe("png");
    expect(webpBody.byteLength).toBeLessThan(pngBody.byteLength / 2);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // 4. */* and explicit image/webp;q=0 must NOT receive WebP and hit the PNG cache entry.
    const wildcardRes = await request(app)
      .get("/api/attachments/att-webp-neg/content?size=512")
      .set("Accept", "*/*")
      .expect(200);
    expect(wildcardRes.headers["content-type"]).toBe("image/png");
    expect(wildcardRes.headers["etag"]).toBe(`"${sha}-s512"`);
    expect(wildcardRes.headers["vary"]).toContain("Accept");

    const rejectedWebpRes = await request(app)
      .get("/api/attachments/att-webp-neg/content?size=512")
      .set("Accept", "image/webp;q=0, image/png;q=1")
      .expect(200);
    expect(rejectedWebpRes.headers["content-type"]).toBe("image/png");
    expect(rejectedWebpRes.headers["etag"]).toBe(`"${sha}-s512"`);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // 5. Subsequent WebP request hits the WebP cache entry (no cross-cache poisoning).
    const cachedWebp = await request(app)
      .get("/api/attachments/att-webp-neg/content?size=512")
      .set("Accept", "image/webp")
      .expect(200);
    expect(cachedWebp.headers["content-type"]).toBe("image/webp");
    expect(Buffer.from(cachedWebp.body)).toEqual(webpBody);
    expect(storage.getObject).toHaveBeenCalledTimes(2);

    // 6. Unresized and ?download=1 preserve original PNG bytes & MIME even with Accept: image/webp.
    const rawRes = await request(app)
      .get("/api/attachments/att-webp-neg/content")
      .set("Accept", "image/webp")
      .expect(200);
    expect(rawRes.headers["content-type"]).toBe("image/png");
    expect(rawRes.headers["etag"]).toBe(`"${sha}"`);
    expect(Buffer.from(rawRes.body).byteLength).toBe(largePng.byteLength);

    const downloadRes = await request(app)
      .get("/api/attachments/att-webp-neg/content?download=1&size=512")
      .set("Accept", "image/webp")
      .expect(200);
    expect(downloadRes.headers["content-type"]).toBe("image/png");
    expect(downloadRes.headers["content-disposition"]).toBe('attachment; filename="webp-neg.png"');
    expect(downloadRes.headers["etag"]).toBe(`"${sha}"`);
    expect(Buffer.from(downloadRes.body).byteLength).toBe(largePng.byteLength);
  });
});
