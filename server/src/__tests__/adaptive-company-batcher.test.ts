import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import {
  createAdaptiveCompanyBatcher,
  mintTimeOrderedUuid,
  type PendingEntry,
} from "../services/adaptive-company-batcher.js";

describe("adaptive-company-batcher", () => {
  it("falls back to solo execution when a multi-item batch throws and isolates the failing item", async () => {
    const fakeDb = {} as Db;
    const batchSizes: Array<{ size: number; allowFallback: boolean }> = [];

    const batcher = createAdaptiveCompanyBatcher<
      { id: string; shouldFailTx?: boolean },
      string
    >(async (_db, _companyId, entries: Array<PendingEntry<{ id: string; shouldFailTx?: boolean }, string>>, allowFallback) => {
      batchSizes.push({ size: entries.length, allowFallback });
      await new Promise((r) => setTimeout(r, 5));
      if (entries.some((e) => e.item.shouldFailTx)) {
        if (allowFallback && entries.length > 1) {
          for (const single of entries) {
            batchSizes.push({ size: 1, allowFallback: false });
            if (single.item.shouldFailTx) {
              single.reject(new Error(`tx-fail:${single.item.id}`));
            } else {
              single.resolve(`ok:${single.item.id}`);
            }
          }
          return;
        }
      }
      for (const entry of entries) {
        entry.resolve(`ok:${entry.item.id}`);
      }
    });

    const first = batcher(fakeDb, "co-1", { id: "warmup" });
    const [rWarmup, rA, rBad, rB] = await Promise.allSettled([
      first,
      batcher(fakeDb, "co-1", { id: "a" }),
      batcher(fakeDb, "co-1", { id: "bad", shouldFailTx: true }),
      batcher(fakeDb, "co-1", { id: "b" }),
    ]);

    expect(rWarmup).toEqual({ status: "fulfilled", value: "ok:warmup" });
    expect(rA).toEqual({ status: "fulfilled", value: "ok:a" });
    expect(rBad.status).toBe("rejected");
    expect(rB).toEqual({ status: "fulfilled", value: "ok:b" });
    expect(batchSizes.some((b) => b.size === 3 && b.allowFallback === true)).toBe(true);
  });

  it("enforces maxPending queue capacity with 429 backpressure and recovers after drain", async () => {
    const fakeDb = {} as Db;
    let releaseFirstBatch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });

    const batcher = createAdaptiveCompanyBatcher<number, number>(
      async (_db, _companyId, entries) => {
        await gate;
        for (const entry of entries) {
          entry.resolve(entry.item * 2);
        }
      },
      { maxBatchSize: 2, maxPending: 3 },
    );

    const p1 = batcher(fakeDb, "co-cap", 1);
    const p2 = batcher(fakeDb, "co-cap", 2);
    const p3 = batcher(fakeDb, "co-cap", 3);
    const p4 = batcher(fakeDb, "co-cap", 4);
    const overflow = batcher(fakeDb, "co-cap", 5);

    await expect(overflow).rejects.toMatchObject({
      status: 429,
      details: { code: "write_queue_full" },
    });

    releaseFirstBatch();
    await expect(Promise.all([p1, p2, p3, p4])).resolves.toEqual([2, 4, 6, 8]);
    await expect(batcher(fakeDb, "co-cap", 10)).resolves.toBe(20);
  });

  it("mints RFC-valid ordered UUIDs within a single wall-clock millisecond without advancing timestamps", () => {
    const fixedWallMs = Date.parse("2099-01-01T00:00:00.000Z");
    const sameMsIds = Array.from({ length: 128 }, () => mintTimeOrderedUuid(fixedWallMs));
    const nextMsId = mintTimeOrderedUuid(fixedWallMs + 1);

    for (const id of [...sameMsIds, nextMsId]) {
      expect(isUuidLike(id)).toBe(true);
    }

    for (let i = 1; i < sameMsIds.length; i += 1) {
      expect(sameMsIds[i]! > sameMsIds[i - 1]!).toBe(true);
    }
    expect(nextMsId > sameMsIds[sameMsIds.length - 1]!).toBe(true);
  });
});
