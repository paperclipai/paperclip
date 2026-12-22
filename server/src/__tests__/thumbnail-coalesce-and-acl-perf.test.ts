import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import type { StorageService } from "../storage/types.js";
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
