import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  issueAttachments,
  recordAttachments,
  recordDatabasePermissions,
  runnerApiResponseReservations,
} from "@paperclipai/db";
import type { Request, Response } from "express";
import type { StorageService } from "../storage/types.js";

const mockDecide = vi.hoisted(() => vi.fn());
const mockCanActorReadHeartbeatRun = vi.hoisted(() => vi.fn());
const mockResolveRecordServiceActor = vi.hoisted(() => vi.fn());
const mockEvaluateEffectivePermissions = vi.hoisted(() => vi.fn());

vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({
    decide: mockDecide,
  }),
}));

vi.mock("../services/heartbeat-run-privacy.js", () => ({
  canActorReadHeartbeatRun: mockCanActorReadHeartbeatRun,
}));

vi.mock("../services/records/common.js", () => ({
  evaluateEffectivePermissions: mockEvaluateEffectivePermissions,
  resolveRecordServiceActorFromAuthorizationActor: mockResolveRecordServiceActor,
  toAuthorizationActorForRecords: vi.fn((actor: unknown) => actor),
}));

import { canActorReadAssetContent } from "../services/asset-content-access.js";
import {
  createAttachmentThumbnailCache,
  tryServeAttachmentThumbnail,
  type AttachmentThumbnailTarget,
} from "../services/attachment-thumbnail.js";

function sha256Hex(input: Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockReqRes(options?: { accept?: string; method?: string }) {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let endedBody: Buffer | null = null;
  const emitter = new EventEmitter();

  const res = Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
      return res;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    removeHeader(name: string) {
      headers.delete(name.toLowerCase());
    },
    vary(field: string) {
      const existing = headers.get("vary");
      headers.set("vary", existing ? `${existing}, ${field}` : field);
      return res;
    },
    attachment(filename?: string) {
      headers.set("content-disposition", `attachment; filename="${filename ?? "attachment"}"`);
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: Buffer | string) {
      res.writableEnded = true;
      if (chunk !== undefined) {
        endedBody = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      return res;
    },
  });

  const req = {
    method: options?.method ?? "GET",
    headers: {
      ...(options?.accept ? { accept: options.accept } : {}),
    },
  } as unknown as Request;

  return {
    req,
    res: res as unknown as Response,
    getStatus: () => statusCode,
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    getBody: () => endedBody,
  };
}

async function makePng(seed: number): Promise<Buffer> {
  return sharp({
    create: {
      width: 400,
      height: 300,
      channels: 4,
      background: {
        r: (seed * 53) % 255,
        g: (seed * 97) % 255,
        b: (seed * 149) % 255,
        alpha: 1,
      },
    },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();
}

function makeTarget(id: string, body: Buffer): AttachmentThumbnailTarget {
  return {
    id,
    companyId: "company-1",
    objectKey: `company-1/issues/issue-1/${id}.png`,
    contentType: "image/png",
    byteSize: body.byteLength,
    sha256: sha256Hex(body),
    originalFilename: `${id}.png`,
  };
}

function createBarrier(expectedCount: number) {
  let arrived = 0;
  let maxConcurrent = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  return {
    get maxConcurrent() {
      return maxConcurrent;
    },
    async enter<T>(value: T): Promise<T> {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      arrived += 1;
      if (arrived >= expectedCount) {
        for (const release of waiters.splice(0)) release();
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Expected ${expectedCount} concurrent calls, but only ${arrived} arrived (sequential await detected)`,
              ),
            );
          }, 150);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      inFlight -= 1;
      return value;
    },
  };
}

function createFakeDb(resolver: (table: unknown) => Promise<unknown[]>) {
  const select = vi.fn(() => {
    let table: unknown = null;
    const chain: Record<string, unknown> = {
      from(t: unknown) {
        table = t;
        return chain;
      },
      leftJoin() {
        return chain;
      },
      where() {
        return chain;
      },
      limit() {
        return chain;
      },
      then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        return resolver(table).then(onFulfilled, onRejected);
      },
    };
    return chain;
  });
  return { select } as any;
}

const boardActor = {
  type: "board" as const,
  userId: "user-1",
  companyIds: ["company-1"],
  source: "session" as const,
  isInstanceAdmin: false,
};

const agentActor = {
  type: "agent" as const,
  companyId: "company-1",
  agentId: "agent-1",
};

describe("tryServeAttachmentThumbnail immediate in-flight coalescing", () => {
  it("coalesces concurrent duplicate requests for an in-flight key without consuming queue slots or overflowing", async () => {
    const fixtures = await Promise.all(
      Array.from({ length: 4 }, async (_, idx) => {
        const body = await makePng(idx + 1);
        const target = makeTarget(`att-in-flight-${idx}`, body);
        const gate = createDeferred<void>();
        return { body, target, gate };
      }),
    );
    const byKey = new Map(fixtures.map((f) => [f.target.objectKey, f]));
    let startedCount = 0;
    const allSlotsOccupied = createDeferred<void>();

    const storage: StorageService = {
      provider: "s3",
      putFile: vi.fn(),
      getObject: vi.fn(async (_companyId, objectKey) => {
        const entry = byKey.get(objectKey);
        if (!entry) throw new Error(`Missing object ${objectKey}`);
        startedCount += 1;
        if (startedCount === fixtures.length) {
          allSlotsOccupied.resolve();
        }
        await entry.gate.promise;
        return {
          stream: Readable.from(entry.body),
          contentType: "image/png",
          contentLength: entry.body.byteLength,
        };
      }),
      headObject: vi.fn(),
      deleteObject: vi.fn(),
    };

    const next = vi.fn();

    // Occupy all 4 default concurrent compute slots with 4 distinct uncached thumbnails.
    const primaryCalls = fixtures.map((f) => {
      const ctx = createMockReqRes();
      return {
        ctx,
        promise: tryServeAttachmentThumbnail({
          req: ctx.req,
          res: ctx.res,
          next,
          storage,
          attachment: f.target,
          requestedSize: 256,
          forceDownload: false,
          resolveResponseContentType: (ct) => ct ?? "image/png",
        }),
      };
    });

    await allSlotsOccupied.promise;

    // Fire 25 concurrent duplicate requests for fixtures[0] while all 4 slots are busy.
    // With an outer ComputeSemaphore (maxQueued=24), duplicates consume queue slots and the 25th overflows to "fallback".
    // With in-flight coalescing before slot acquisition, all 25 coalesce immediately with 0 queue slots used.
    const duplicateCalls = Array.from({ length: 25 }, () => {
      const ctx = createMockReqRes();
      return {
        ctx,
        promise: tryServeAttachmentThumbnail({
          req: ctx.req,
          res: ctx.res,
          next,
          storage,
          attachment: fixtures[0]!.target,
          requestedSize: 256,
          forceDownload: false,
          resolveResponseContentType: (ct) => ct ?? "image/png",
        }),
      };
    });

    // Release all 4 storage reads.
    for (const f of fixtures) {
      f.gate.resolve();
    }

    const primaryOutcomes = await Promise.all(primaryCalls.map((c) => c.promise));
    const duplicateOutcomes = await Promise.all(duplicateCalls.map((c) => c.promise));

    expect(primaryOutcomes).toEqual(["handled", "handled", "handled", "handled"]);
    expect(duplicateOutcomes.every((o) => o === "handled")).toBe(true);
    expect(storage.getObject).toHaveBeenCalledTimes(4);
    expect(next).not.toHaveBeenCalled();

    const expectedBody = primaryCalls[0]!.ctx.getBody();
    expect(expectedBody).not.toBeNull();
    for (const dup of duplicateCalls) {
      expect(dup.ctx.getBody()).toEqual(expectedBody);
      expect(dup.ctx.getHeader("accept-ranges")).toBe("none");
    }
  });

  it("coalesces 8 duplicates under maxInFlightComputes=2 without consuming queue slots while enforcing maxQueuedComputes overflow on distinct keys", async () => {
    const cache = createAttachmentThumbnailCache({
      maxInFlightComputes: 2,
      maxQueuedComputes: 2,
    });

    const fixtures = await Promise.all(
      Array.from({ length: 5 }, async (_, idx) => {
        const body = await makePng(idx + 10);
        const target = makeTarget(`att-bounded-${idx}`, body);
        const gate = createDeferred<void>();
        return { body, target, gate };
      }),
    );
    const byKey = new Map(fixtures.map((f) => [f.target.objectKey, f]));
    let startedCount = 0;
    const bothSlotsOccupied = createDeferred<void>();

    const storage: StorageService = {
      provider: "s3",
      putFile: vi.fn(),
      getObject: vi.fn(async (_companyId, objectKey) => {
        const entry = byKey.get(objectKey);
        if (!entry) throw new Error(`Missing object ${objectKey}`);
        startedCount += 1;
        if (startedCount === 2) {
          bothSlotsOccupied.resolve();
        }
        await entry.gate.promise;
        return {
          stream: Readable.from(entry.body),
          contentType: "image/png",
          contentLength: entry.body.byteLength,
        };
      }),
      headObject: vi.fn(),
      deleteObject: vi.fn(),
    };

    const next = vi.fn();
    const serve = (target: AttachmentThumbnailTarget) => {
      const ctx = createMockReqRes();
      return {
        ctx,
        promise: tryServeAttachmentThumbnail({
          req: ctx.req,
          res: ctx.res,
          next,
          storage,
          attachment: target,
          requestedSize: 256,
          forceDownload: false,
          resolveResponseContentType: (ct) => ct ?? "image/png",
          cache,
        }),
      };
    };

    // 1. Occupy both compute slots with 2 unrelated thumbnails.
    const inFlightA = serve(fixtures[0]!.target);
    const inFlightB = serve(fixtures[1]!.target);
    await bothSlotsOccupied.promise;
    expect(cache.computeInFlightSize).toBe(2);
    expect(cache.computeQueuedSize).toBe(0);

    // 2. Fire 8 concurrent duplicate requests for fixtures[0].
    // All 8 must coalesce onto the in-flight compute without consuming any queue slots.
    const duplicates = Array.from({ length: 8 }, () => serve(fixtures[0]!.target));
    await Promise.resolve();
    expect(cache.computeInFlightSize).toBe(2);
    expect(cache.computeQueuedSize).toBe(0);

    // 3. Fire 2 genuinely distinct keys to fill maxQueuedComputes = 2.
    const queuedC = serve(fixtures[2]!.target);
    const queuedD = serve(fixtures[3]!.target);
    await Promise.resolve();
    expect(cache.computeQueuedSize).toBe(2);

    // 4. A 3rd genuinely distinct key overflows maxQueuedComputes and falls back cleanly.
    const overflowE = serve(fixtures[4]!.target);
    const overflowOutcome = await overflowE.promise;
    expect(overflowOutcome).toBe("fallback");
    expect(overflowE.ctx.getHeader("accept-ranges")).toBe("bytes");
    expect(overflowE.ctx.getHeader("etag")).toBe(`"${fixtures[4]!.target.sha256}"`);

    // 5. Release all gates and verify in-flight, coalesced duplicates, and queued distinct keys succeed.
    for (const f of fixtures) {
      f.gate.resolve();
    }

    const outcomes = await Promise.all([
      inFlightA.promise,
      inFlightB.promise,
      queuedC.promise,
      queuedD.promise,
      ...duplicates.map((d) => d.promise),
    ]);
    expect(outcomes.every((o) => o === "handled")).toBe(true);
    expect(storage.getObject).toHaveBeenCalledTimes(4);
    expect(next).not.toHaveBeenCalled();

    const bodyA = inFlightA.ctx.getBody();
    expect(bodyA).not.toBeNull();
    for (const dup of duplicates) {
      expect(dup.ctx.getBody()).toEqual(bodyA);
      expect(dup.ctx.getHeader("etag")).toBe(`"${fixtures[0]!.target.sha256}-s256"`);
    }
  });
});

describe("canActorReadAssetContent parallel record-actor resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDecide.mockResolvedValue({ allowed: true });
    mockCanActorReadHeartbeatRun.mockResolvedValue(true);
    mockResolveRecordServiceActor.mockResolvedValue({
      actorType: "user",
      actorId: "user-1",
      userId: "user-1",
      agentId: null,
    });
    mockEvaluateEffectivePermissions.mockReturnValue({ read: true });
  });

  it("overlaps resolveRecordServiceActorFromAuthorizationActor concurrently with wave-1 DB lookups when ns === records", async () => {
    const wave1Barrier = createBarrier(4);

    const db = createFakeDb(async (table) => {
      if (table === runnerApiResponseReservations) return wave1Barrier.enter([]);
      if (table === issueAttachments) return wave1Barrier.enter([]);
      if (table === recordAttachments) return wave1Barrier.enter([{ database: { id: "db-1" } }]);
      if (table === recordDatabasePermissions) return [];
      return [];
    });

    mockResolveRecordServiceActor.mockImplementation(async () =>
      wave1Barrier.enter({
        actorType: "user",
        actorId: "user-1",
        userId: "user-1",
        agentId: null,
      }),
    );

    const allowed = await canActorReadAssetContent(db, boardActor, {
      id: "asset-rec-1",
      companyId: "company-1",
      objectKey: "company-1/assets/records/rec-1/photo.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });

    expect(allowed).toBe(true);
    expect(wave1Barrier.maxConcurrent).toBe(4);
    expect(mockResolveRecordServiceActor).toHaveBeenCalledTimes(1);
  });

  it("does not prefetch record actor for non-records namespaces or unauthorized/restricted actors", async () => {
    const dbGeneral = createFakeDb(async () => []);
    const allowedGeneral = await canActorReadAssetContent(dbGeneral, boardActor, {
      id: "asset-gen-1",
      companyId: "company-1",
      objectKey: "company-1/assets/general/photo.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(allowedGeneral).toBe(true);
    expect(mockResolveRecordServiceActor).not.toHaveBeenCalled();

    // Agent with non-standard keyScope on records namespace fails closed before DB or actor resolution.
    const dbRestricted = createFakeDb(async () => []);
    const deniedRestricted = await canActorReadAssetContent(
      dbRestricted,
      {
        ...agentActor,
        keyScope: { kind: "scoped", scopes: ["issues:read"] } as any,
      },
      {
        id: "asset-rec-2",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-2/photo.png",
        createdByAgentId: "agent-1",
        createdByUserId: null,
      },
    );
    expect(deniedRestricted).toBe(false);
    expect(dbRestricted.select).not.toHaveBeenCalled();
    expect(mockResolveRecordServiceActor).not.toHaveBeenCalled();

    // Non-records asset bound to a record database still resolves record actor in wave 2 and enforces ACL.
    const dbCrossBound = createFakeDb(async (table) => {
      if (table === recordAttachments) return [{ database: { id: "db-2" } }];
      if (table === recordDatabasePermissions) return [];
      return [];
    });
    mockEvaluateEffectivePermissions.mockReturnValueOnce({ read: false });
    const deniedCrossBound = await canActorReadAssetContent(dbCrossBound, boardActor, {
      id: "asset-gen-2",
      companyId: "company-1",
      objectKey: "company-1/assets/general/shared.png",
      createdByAgentId: null,
      createdByUserId: "user-1",
    });
    expect(deniedCrossBound).toBe(false);
    expect(mockResolveRecordServiceActor).toHaveBeenCalledTimes(1);
  });

  it("suppresses prefetched record-actor errors on short-circuit denials or unbound board checks, and throws when record actor is actually needed", async () => {
    const actorError = new Error("record actor lookup failed");

    // 1. Short-circuit via capture ownership denial -> returns false without throwing.
    mockResolveRecordServiceActor.mockRejectedValueOnce(actorError);
    const dbCaptureDeny = createFakeDb(async (table) => {
      if (table === runnerApiResponseReservations) {
        return [{ run: { id: "run-1", agentId: "agent-other", responsibleUserId: "user-other" } }];
      }
      return [];
    });
    await expect(
      canActorReadAssetContent(dbCaptureDeny, boardActor, {
        id: "asset-rec-cap",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-cap/file.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      }),
    ).resolves.toBe(false);

    // 2. Short-circuit via issue:read denial -> returns false without throwing.
    mockResolveRecordServiceActor.mockRejectedValueOnce(actorError);
    mockDecide.mockImplementation(async (input: { action: string }) => ({
      allowed: input.action === "company_scope:read",
    }));
    const dbIssueDeny = createFakeDb(async (table) => {
      if (table === issueAttachments) {
        return [{ issueId: "11111111-1111-4111-8111-111111111111" }];
      }
      return [];
    });
    await expect(
      canActorReadAssetContent(dbIssueDeny, boardActor, {
        id: "asset-rec-issue",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-issue/file.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      }),
    ).resolves.toBe(false);

    // 3. Unbound record asset for board actor does not need recordActor -> returns true for creator without throwing.
    mockDecide.mockResolvedValue({ allowed: true });
    mockResolveRecordServiceActor.mockRejectedValueOnce(actorError);
    const dbUnbound = createFakeDb(async () => []);
    await expect(
      canActorReadAssetContent(dbUnbound, boardActor, {
        id: "asset-rec-unbound",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-unbound/file.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      }),
    ).resolves.toBe(true);

    // 4. Bound record asset actually needs recordActor -> rejects with actorError.
    mockResolveRecordServiceActor.mockRejectedValueOnce(actorError);
    const dbBound = createFakeDb(async (table) => {
      if (table === recordAttachments) return [{ database: { id: "db-1" } }];
      if (table === recordDatabasePermissions) return [];
      return [];
    });
    await expect(
      canActorReadAssetContent(dbBound, boardActor, {
        id: "asset-rec-bound",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-bound/file.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      }),
    ).rejects.toThrow("record actor lookup failed");

    // 5. Unbound record asset for agent actor needs recordActor -> rejects with actorError.
    mockResolveRecordServiceActor.mockRejectedValueOnce(actorError);
    await expect(
      canActorReadAssetContent(dbUnbound, agentActor, {
        id: "asset-rec-agent-unbound",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-agent/file.png",
        createdByAgentId: "agent-1",
        createdByUserId: null,
      }),
    ).rejects.toThrow("record actor lookup failed");
  });

  it("does not wait for a pending prefetched record-actor lookup when capture denial or unbound board check answers independently", async () => {
    // 1. Capture ownership denial returns false immediately while record-actor lookup is still pending.
    const pendingCaptureActor = createDeferred<unknown>();
    mockResolveRecordServiceActor.mockReturnValueOnce(pendingCaptureActor.promise);
    const dbCaptureDeny = createFakeDb(async (table) => {
      if (table === runnerApiResponseReservations) {
        return [{ run: { id: "run-1", agentId: "agent-other", responsibleUserId: "user-other" } }];
      }
      return [];
    });
    await expect(
      canActorReadAssetContent(dbCaptureDeny, boardActor, {
        id: "asset-rec-pending-cap",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-pending-cap/file.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      }),
    ).resolves.toBe(false);

    // 2. Unbound board creator check returns true immediately while record-actor lookup is still pending.
    const pendingUnboundActor = createDeferred<unknown>();
    mockResolveRecordServiceActor.mockReturnValueOnce(pendingUnboundActor.promise);
    const dbUnbound = createFakeDb(async () => []);
    await expect(
      canActorReadAssetContent(dbUnbound, boardActor, {
        id: "asset-rec-pending-unbound",
        companyId: "company-1",
        objectKey: "company-1/assets/records/rec-pending-unbound/file.png",
        createdByAgentId: null,
        createdByUserId: "user-1",
      }),
    ).resolves.toBe(true);

    // Rejecting the unused pending promises afterwards must not trigger unhandled rejections.
    pendingCaptureActor.reject(new Error("late unused actor failure 1"));
    pendingUnboundActor.reject(new Error("late unused actor failure 2"));
    await Promise.resolve();
  });
});
