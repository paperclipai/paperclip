import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notFound } from "../errors.js";
import {
  clearObjectJournalReadCache,
  createObjectByteJournal,
} from "../services/object-byte-journal.js";
import {
  OBJECT_JOURNAL_CLOSED_HEAD_CACHE_MAX_ENTRIES,
} from "../services/object-byte-journal-head-cache.js";
import { createDurableRunLogStore } from "../services/run-log-store.js";
import type { StorageProvider } from "../storage/types.js";

function createRangeMemoryProvider(opts: {
  notFoundMode?: "NoSuchKey" | "HttpNotFound";
  invalidRangeMode?: "InvalidRange" | "Http416";
} = {}) {
  const objects = new Map<string, Buffer>();
  const calls = { put: 0, get: 0, head: 0, ranges: [] as Array<{ start: number; end: number } | undefined> };
  const provider: StorageProvider = {
    id: "s3",
    async putObject(input) {
      calls.put++;
      if (Buffer.isBuffer(input.body)) {
        objects.set(input.objectKey, Buffer.from(input.body));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of input.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      objects.set(input.objectKey, Buffer.concat(chunks));
    },
    async getObject(input) {
      calls.get++;
      calls.ranges.push(input.range);
      const buf = objects.get(input.objectKey);
      if (!buf) {
        if (opts.notFoundMode === "HttpNotFound") {
          throw notFound("Object not found");
        }
        throw Object.assign(new Error("Object not found"), { name: "NoSuchKey" });
      }
      if (input.range && (input.range.start >= buf.length || input.range.start > input.range.end)) {
        if (opts.invalidRangeMode === "Http416") {
          throw Object.assign(new Error("Requested range not satisfiable"), {
            name: "RangeNotSatisfiable",
            $metadata: { httpStatusCode: 416 },
          });
        }
        throw Object.assign(new Error("Invalid range"), { name: "InvalidRange" });
      }
      const slice = input.range ? buf.subarray(input.range.start, input.range.end + 1) : buf;
      return { stream: Readable.from([slice]), contentLength: slice.length };
    },
    async headObject(input) {
      calls.head++;
      const buf = objects.get(input.objectKey);
      return buf ? { exists: true, contentLength: buf.length } : { exists: false };
    },
    async deleteObject(input) {
      objects.delete(input.objectKey);
    },
  };
  return { provider, objects, calls };
}

function createJournalMemoryProvider(getLatencyMs = 0) {
  const objects = new Map<string, Buffer>();
  const stats = {
    headGets: 0,
    objectGets: 0,
    inFlightObjectGets: 0,
    maxInFlightObjectGets: 0,
  };
  const etag = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const provider: StorageProvider = {
    id: "s3",
    async putObject() {
      throw new Error("unconditional PUT forbidden");
    },
    async putObjectConditional(input) {
      const old = objects.get(input.objectKey);
      if (input.ifNoneMatch ? old : !old || etag(old) !== input.ifMatch) {
        throw Object.assign(new Error("conflict"), { name: "PreconditionFailed" });
      }
      const chunks: Buffer[] = [];
      if (Buffer.isBuffer(input.body)) chunks.push(input.body);
      else for await (const chunk of input.body) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      objects.set(input.objectKey, bytes);
      return { etag: etag(bytes) };
    },
    async getObject({ objectKey }) {
      const isHead = objectKey.endsWith("/head.json");
      if (isHead) {
        stats.headGets++;
      } else {
        stats.objectGets++;
        stats.inFlightObjectGets++;
        stats.maxInFlightObjectGets = Math.max(stats.maxInFlightObjectGets, stats.inFlightObjectGets);
      }
      try {
        if (!isHead && getLatencyMs > 0) await delay(getLatencyMs);
        const bytes = objects.get(objectKey);
        if (!bytes) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return { stream: Readable.from([bytes]), etag: etag(bytes), contentLength: bytes.length };
      } finally {
        if (!isHead) stats.inFlightObjectGets--;
      }
    },
    async headObject({ objectKey }) {
      return { exists: objects.has(objectKey) };
    },
    async deleteObject({ objectKey }) {
      objects.delete(objectKey);
    },
    async listObjects({ prefix }) {
      return { keys: [...objects.keys()].filter((key) => key.startsWith(prefix)) };
    },
  };
  return { provider, objects, stats };
}

describe("readS3Range single-RTT ranged reads", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "run-log-s3-range-"));
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it("reads < limitBytes, === limitBytes, and > limitBytes payloads in 1 S3 GET with 0 HEAD calls", async () => {
    const { provider, objects, calls } = createRangeMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider, keyPrefix: "logs" } });
    const handle = { store: "local_file" as const, logRef: "co1/ag1/run1.ndjson" };
    objects.set("logs/co1/ag1/run1.ndjson", Buffer.from("0123456789"));

    // Payload < limitBytes (10 < 20)
    const less = await store.read(handle, { offset: 0, limitBytes: 20 });
    expect(less).toEqual({ content: "0123456789", nextOffset: undefined });
    expect(calls.head).toBe(0);
    expect(calls.get).toBe(1);

    // Payload === limitBytes (10 === 10)
    const exact = await store.read(handle, { offset: 0, limitBytes: 10 });
    expect(exact).toEqual({ content: "0123456789", nextOffset: undefined });
    expect(calls.head).toBe(0);
    expect(calls.get).toBe(2);

    // Payload > limitBytes (10 > 4)
    const more = await store.read(handle, { offset: 0, limitBytes: 4 });
    expect(more).toEqual({ content: "0123", nextOffset: 4 });
    expect(calls.head).toBe(0);
    expect(calls.get).toBe(3);

    // Mid-offset exact boundary (6..9 === 4)
    const midExact = await store.read(handle, { offset: 6, limitBytes: 4 });
    expect(midExact).toEqual({ content: "6789", nextOffset: undefined });
    expect(calls.head).toBe(0);
    expect(calls.get).toBe(4);

    // Mid-offset with more bytes remaining (4..7, 2 bytes remain)
    const midMore = await store.read(handle, { offset: 4, limitBytes: 4 });
    expect(midMore).toEqual({ content: "4567", nextOffset: 8 });
    expect(calls.head).toBe(0);
    expect(calls.get).toBe(5);
  });

  it.each(["NoSuchKey", "HttpNotFound"] as const)(
    "preserves 404 notFound semantics in 1 RTT with 0 HEAD calls (%s)",
    async (notFoundMode) => {
      const { provider, calls } = createRangeMemoryProvider({ notFoundMode });
      const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
      const handle = { store: "local_file" as const, logRef: "co1/ag1/missing.ndjson" };

      await expect(store.read(handle, { offset: 0, limitBytes: 100 })).rejects.toMatchObject({
        status: 404,
        message: "Run log not found",
      });
      expect(calls.head).toBe(0);
      expect(calls.get).toBe(1);
    },
  );

  it.each(["InvalidRange", "Http416"] as const)(
    "falls back to HEAD on 416 for 0-byte objects and EOF offsets (%s)",
    async (invalidRangeMode) => {
      const { provider, objects, calls } = createRangeMemoryProvider({ invalidRangeMode });
      const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });

      const emptyHandle = { store: "local_file" as const, logRef: "co1/ag1/empty.ndjson" };
      objects.set(emptyHandle.logRef, Buffer.alloc(0));
      expect(await store.read(emptyHandle, { offset: 0, limitBytes: 100 })).toEqual({
        content: "",
        nextOffset: undefined,
      });
      expect(calls.get).toBe(1);
      expect(calls.head).toBe(1);

      const nonEmptyHandle = { store: "local_file" as const, logRef: "co1/ag1/run.ndjson" };
      objects.set(nonEmptyHandle.logRef, Buffer.from("abcdef"));
      expect(await store.read(nonEmptyHandle, { offset: 6, limitBytes: 100 })).toEqual({
        content: "",
        nextOffset: undefined,
      });
      expect(calls.get).toBe(2);
      expect(calls.head).toBe(2);

      expect(await store.read(nonEmptyHandle, { offset: 50, limitBytes: 100 })).toEqual({
        content: "",
        nextOffset: undefined,
      });
      expect(calls.get).toBe(3);
      expect(calls.head).toBe(3);
    },
  );

  it("preserves limitBytes <= 0 semantics and rethrows non-416/404 errors without HEAD", async () => {
    const { provider, objects, calls } = createRangeMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const handle = { store: "local_file" as const, logRef: "co1/ag1/run.ndjson" };
    objects.set(handle.logRef, Buffer.from("abcdef"));

    expect(await store.read(handle, { offset: 2, limitBytes: 0 })).toEqual({
      content: "",
      nextOffset: 2,
    });
    expect(await store.read(handle, { offset: 6, limitBytes: 0 })).toEqual({
      content: "",
      nextOffset: undefined,
    });
    expect(calls.get).toBe(0);
    expect(calls.head).toBe(2);

    const brokenProvider: StorageProvider = {
      ...provider,
      async getObject() {
        calls.get++;
        throw Object.assign(new Error("InternalError"), { name: "InternalError", $metadata: { httpStatusCode: 500 } });
      },
    };
    const brokenStore = createDurableRunLogStore({ basePath: baseDir, s3: { provider: brokenProvider } });
    const headBefore = calls.head;
    await expect(brokenStore.read(handle, { offset: 0, limitBytes: 10 })).rejects.toThrow("InternalError");
    expect(calls.head).toBe(headBefore);
  });
});

describe("object-byte-journal closed-head LRU and read concurrency", () => {
  it("caches immutable closed heads across repeated reads and fresh journal instances, never caches open heads, and invalidates on remove/reopen", async () => {
    clearObjectJournalReadCache();
    const { provider, stats } = createJournalMemoryProvider();
    const prefix = "logs/segments-v1/co1/ag1/run-closed";
    const journal = createObjectByteJournal({ provider, prefix });

    let writer = await journal.claim({ assertAuthority: async () => undefined, newRun: true });
    writer = await journal.append(writer, Buffer.from("hello world\n"));

    // Mutable (closed: false) head must never be cached.
    stats.headGets = 0;
    const open1 = await journal.head();
    const open2 = await journal.head();
    expect(open1?.head.closed).toBe(false);
    expect(open2?.head.closed).toBe(false);
    expect(stats.headGets).toBe(2);

    // Close the journal; first head() fetches once and caches; subsequent reads hit cache.
    await journal.close(writer);
    stats.headGets = 0;
    const closed1 = await journal.head();
    const closed2 = await journal.head();
    // Fresh journal instance on the same provider (as createObjectRunLogStore.read does) also hits cache.
    const freshReader = createObjectByteJournal({ provider, prefix });
    const closed3 = await freshReader.head();
    expect(closed1?.head.closed).toBe(true);
    expect(closed2).toEqual(closed1);
    expect(closed3).toEqual(closed1);
    expect(stats.headGets).toBe(1);

    // Defensive copy: mutating returned snapshot must not corrupt cached snapshot.
    closed1!.head.closed = false;
    if (closed1!.head.roots?.[0]) {
      closed1!.head.roots[0].end = 999_999;
      closed1!.head.roots.push({ ...closed1!.head.roots[0], level: 9 });
    }
    const closed4 = await freshReader.head();
    expect(closed4?.head.closed).toBe(true);
    expect(closed4?.head.roots?.length).toBe(closed2?.head.roots?.length);
    expect(closed4?.head.roots?.[0]?.end).toBe(closed2?.head.roots?.[0]?.end);
    expect(stats.headGets).toBe(1);

    // Re-claiming a closed journal invalidates the cached closed head.
    const reopened = await journal.claim({ assertAuthority: async () => undefined });
    expect(reopened.head.closed).toBe(false);
    stats.headGets = 0;
    const afterReopen = await freshReader.head();
    expect(afterReopen?.head.closed).toBe(false);
    expect(stats.headGets).toBe(1);

    // Close again, populate cache, then remove() -> cache is invalidated and deleted head is never cached.
    await journal.close(reopened);
    stats.headGets = 0;
    expect((await freshReader.head())?.head.closed).toBe(true);
    expect((await freshReader.head())?.head.closed).toBe(true);
    expect(stats.headGets).toBe(1);

    await journal.remove();
    stats.headGets = 0;
    const deleted1 = await freshReader.head();
    const deleted2 = await freshReader.head();
    expect(deleted1?.head.deleted).toBe(true);
    expect(deleted2?.head.deleted).toBe(true);
    expect(stats.headGets).toBe(2);
  });

  it("evicts least-recently-used closed heads once capacity is exceeded", async () => {
    clearObjectJournalReadCache();
    const { provider, stats } = createJournalMemoryProvider();
    const maxEntries = OBJECT_JOURNAL_CLOSED_HEAD_CACHE_MAX_ENTRIES;
    const prefixes = Array.from({ length: maxEntries + 1 }, (_, i) => `logs/segments-v1/co1/ag1/run-${i}`);

    // Seed closed head objects directly in the memory store so the test stays fast (<50ms).
    for (const prefix of prefixes) {
      const head = {
        v: 1,
        owner: "00000000-0000-4000-8000-000000000001",
        generation: 1,
        end: 0,
        sequence: 0,
        sourceCursor: 0,
        root: null,
        closed: true,
        deleted: false,
        cleanupAfter: 0,
      };
      await provider.putObjectConditional!({
        objectKey: `${prefix}/head.json`,
        body: Buffer.from(JSON.stringify(head)),
        contentLength: Buffer.byteLength(JSON.stringify(head)),
        contentType: "application/json",
        ifNoneMatch: "*",
      });
    }

    // Fill cache to capacity (0 .. maxEntries - 1).
    for (let i = 0; i < maxEntries; i++) {
      await createObjectByteJournal({ provider, prefix: prefixes[i]! }).head();
    }
    expect(stats.headGets).toBe(maxEntries);

    // Touch prefix 0 so prefix 1 becomes the LRU entry.
    await createObjectByteJournal({ provider, prefix: prefixes[0]! }).head();
    expect(stats.headGets).toBe(maxEntries);

    // Insert prefix maxEntries -> evicts prefix 1.
    await createObjectByteJournal({ provider, prefix: prefixes[maxEntries]! }).head();
    expect(stats.headGets).toBe(maxEntries + 1);

    // Prefix 0 must still be cached (0 extra GETs).
    await createObjectByteJournal({ provider, prefix: prefixes[0]! }).head();
    expect(stats.headGets).toBe(maxEntries + 1);

    // Prefix 1 was evicted, so reading it requires a fresh GET.
    await createObjectByteJournal({ provider, prefix: prefixes[1]! }).head();
    expect(stats.headGets).toBe(maxEntries + 2);
  });

  it("reads multi-segment ranges with concurrency above 4 (up to 8)", async () => {
    clearObjectJournalReadCache();
    const { provider, stats } = createJournalMemoryProvider(20);
    const journal = createObjectByteJournal({ provider, prefix: "logs/segments-v1/co1/ag1/run-wide" });

    let writer = await journal.claim({ assertAuthority: async () => undefined, newRun: true });
    // Create 16 independent segments so a range read fans out across > 4 leaf segments.
    for (let i = 0; i < 16; i++) {
      writer = await journal.append(writer, Buffer.from(`seg-${String(i).padStart(2, "0")}\n`));
    }
    writer = await journal.close(writer);

    clearObjectJournalReadCache();
    stats.maxInFlightObjectGets = 0;
    const bytes = await journal.readRange(writer.head, 0, writer.head.end);
    expect(bytes.length).toBe(writer.head.end);
    expect(stats.maxInFlightObjectGets).toBeGreaterThan(4);
    expect(stats.maxInFlightObjectGets).toBeLessThanOrEqual(8);
  });

  it("does not cache a delayed closed-head read that finishes after a local write or remove", async () => {
    clearObjectJournalReadCache();
    const { provider } = createJournalMemoryProvider();
    const prefix = "logs/segments-v1/co1/ag1/run-stale-race";
    const journal = createObjectByteJournal({ provider, prefix });

    let writer = await journal.claim({ assertAuthority: async () => undefined, newRun: true });
    writer = await journal.append(writer, Buffer.from("initial\n"));
    await journal.close(writer);

    // Hold the first head.json GET while a local remove() commits.
    let reachedDelayedRead!: () => void;
    let releaseDelayedRead!: () => void;
    const delayedReadStarted = new Promise<void>((resolve) => { reachedDelayedRead = resolve; });
    const delayedReadGate = new Promise<void>((resolve) => { releaseDelayedRead = resolve; });
    const realGet = provider.getObject.bind(provider);
    let intercepted = false;
    provider.getObject = async (input) => {
      const res = await realGet(input);
      if (!intercepted && input.objectKey === `${prefix}/head.json`) {
        intercepted = true;
        // Buffer the stale closed head bytes before pausing so the stream yields
        // the pre-remove snapshot after remove() has already committed.
        const chunks: Buffer[] = [];
        for await (const chunk of res.stream) chunks.push(Buffer.from(chunk));
        const staleBytes = Buffer.concat(chunks);
        return {
          ...res,
          stream: Readable.from((async function* () {
            reachedDelayedRead();
            await delayedReadGate;
            yield staleBytes;
          })()),
        };
      }
      return res;
    };

    const delayedRead = journal.head();
    await delayedReadStarted;
    await journal.remove();
    releaseDelayedRead();
    const delayedSnapshot = await delayedRead;
    expect(delayedSnapshot?.head.closed).toBe(true);
    expect(delayedSnapshot?.head.deleted).toBe(false);

    // Subsequent head() must observe the live tombstone, not the stale closed head.
    const live = await journal.head();
    expect(live?.head.deleted).toBe(true);
  });

  it("allows unrelated closed-head reads to warm the cache while another run is actively publishing", async () => {
    clearObjectJournalReadCache();
    const { provider, stats } = createJournalMemoryProvider();
    const closedJournal = createObjectByteJournal({ provider, prefix: "logs/segments-v1/co1/ag1/run-hist" });
    const activeJournal = createObjectByteJournal({ provider, prefix: "logs/segments-v1/co1/ag1/run-live" });

    let histWriter = await closedJournal.claim({ assertAuthority: async () => undefined, newRun: true });
    histWriter = await closedJournal.append(histWriter, Buffer.from("done\n"));
    await closedJournal.close(histWriter);

    let liveWriter = await activeJournal.claim({ assertAuthority: async () => undefined, newRun: true });

    // Hold closedJournal's head.json read while activeJournal appends (invalidating only its own key).
    let reachedHistRead!: () => void;
    let releaseHistRead!: () => void;
    const histReadStarted = new Promise<void>((resolve) => { reachedHistRead = resolve; });
    const histReadGate = new Promise<void>((resolve) => { releaseHistRead = resolve; });
    const realGet = provider.getObject.bind(provider);
    let intercepted = false;
    provider.getObject = async (input) => {
      const res = await realGet(input);
      if (!intercepted && input.objectKey === "logs/segments-v1/co1/ag1/run-hist/head.json") {
        intercepted = true;
        const chunks: Buffer[] = [];
        for await (const chunk of res.stream) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        return {
          ...res,
          stream: Readable.from((async function* () {
            reachedHistRead();
            await histReadGate;
            yield bytes;
          })()),
        };
      }
      return res;
    };

    stats.headGets = 0;
    const pendingHist = closedJournal.head();
    await histReadStarted;
    await activeJournal.append(liveWriter, Buffer.from("live chunk\n"));
    releaseHistRead();
    expect((await pendingHist)?.head.closed).toBe(true);
    expect(stats.headGets).toBe(1);

    // closedJournal's head must now be cached (0 extra head GETs).
    expect((await closedJournal.head())?.head.closed).toBe(true);
    expect(stats.headGets).toBe(1);
  });
});
