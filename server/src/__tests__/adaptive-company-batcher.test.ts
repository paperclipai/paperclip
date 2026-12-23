import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import {
  createAdaptiveCompanyBatcher,
  type PendingEntry,
} from "../services/adaptive-company-batcher.js";
import { mintTimeOrderedUuid } from "../services/headless-board-events-write.js";

describe("adaptive-company-batcher", () => {
  it("dispatches idle arrivals immediately with allowFallback=false and coalesces concurrent arrivals with allowFallback=true", async () => {
    const fakeDb = {} as Db;
    const observedBatches: Array<{ ids: string[]; allowFallback: boolean }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const batcher = createAdaptiveCompanyBatcher<{ id: string }, string>(
      async (
        _db,
        _companyId,
        entries: Array<PendingEntry<{ id: string }, string>>,
        allowFallback,
      ) => {
        observedBatches.push({
          ids: entries.map((e) => e.item.id),
          allowFallback,
        });
        if (entries[0]?.item.id === "idle-first") {
          await firstGate;
        }
        for (const entry of entries) {
          entry.resolve(`done:${entry.item.id}`);
        }
      },
    );

    const pFirst = batcher(fakeDb, "co-1", { id: "idle-first" });
    const pSecond = batcher(fakeDb, "co-1", { id: "queued-a" });
    const pThird = batcher(fakeDb, "co-1", { id: "queued-b" });
    releaseFirst();

    await expect(Promise.all([pFirst, pSecond, pThird])).resolves.toEqual([
      "done:idle-first",
      "done:queued-a",
      "done:queued-b",
    ]);
    expect(observedBatches).toEqual([
      { ids: ["idle-first"], allowFallback: false },
      { ids: ["queued-a", "queued-b"], allowFallback: true },
    ]);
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

  it("mints RFC-valid ordered UUIDs within a single wall-clock millisecond and under stale-input interleaving", () => {
    const fixedWallMs = Date.parse("2099-01-01T00:00:00.000Z");
    const sameMsIds = Array.from({ length: 128 }, () => mintTimeOrderedUuid(fixedWallMs));
    const nextMsId = mintTimeOrderedUuid(fixedWallMs + 1);
    const staleInterleavedId = mintTimeOrderedUuid(fixedWallMs);
    const resumedNextMsId = mintTimeOrderedUuid(fixedWallMs + 1);

    for (const id of [
      ...sameMsIds,
      nextMsId,
      staleInterleavedId,
      resumedNextMsId,
    ]) {
      expect(isUuidLike(id)).toBe(true);
    }

    for (let i = 1; i < sameMsIds.length; i += 1) {
      expect(sameMsIds[i]! > sameMsIds[i - 1]!).toBe(true);
    }
    expect(nextMsId > sameMsIds[sameMsIds.length - 1]!).toBe(true);
    expect(staleInterleavedId > nextMsId).toBe(true);
    expect(resumedNextMsId > staleInterleavedId).toBe(true);
  });
});
