import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { StorageProvider } from "../storage/types.js";
import { S3_CLIENT_MAX_SOCKETS } from "../storage/s3-client-limits.js";
import { OBJECT_JOURNAL_IO_CEILING, OBJECT_JOURNAL_READ_IO_RESERVE, OBJECT_JOURNAL_UPLOAD_SLOTS, ObjectJournalBusyError,
  objectJournalIOSlots, objectJournalUploadActivity, objectJournalUploadSlots } from "./object-byte-journal.js";
import { createObjectRunLogStore } from "./object-run-log-store.js";

async function readBody(body: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const bytes of body) chunks.push(Buffer.from(bytes));
  return Buffer.concat(chunks);
}

function memory() {
  const objects = new Map<string, Buffer>();
  let puts = 0,
    unavailable = false;
  const etag = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const provider: StorageProvider = {
    id: "s3",
    async putObject() {
      throw Error("unconditional");
    },
    async putObjectConditional(i) {
      if (unavailable) throw Error("storage offline");
      const old = objects.get(i.objectKey);
      if (i.ifNoneMatch ? old : !old || etag(old) !== i.ifMatch)
        throw Object.assign(Error("conflict"), { name: "PreconditionFailed" });
      const b = Buffer.isBuffer(i.body) ? i.body : await readBody(i.body);
      objects.set(i.objectKey, Buffer.from(b));
      puts++;
      return { etag: etag(b) };
    },
    async getObject(i) {
      const b = objects.get(i.objectKey);
      if (!b) throw Object.assign(Error("missing"), { name: "NoSuchKey" });
      return { stream: Readable.from([b]), etag: etag(b) };
    },
    async headObject(i) {
      return { exists: objects.has(i.objectKey) };
    },
    async deleteObject(i) {
      objects.delete(i.objectKey);
    },
    async listObjects(i) {
      return { keys: [...objects.keys()].filter((k) => k.startsWith(i.prefix)) };
    },
  };
  return {
    provider,
    objects,
    puts: () => puts,
    offline: (value: boolean) => {
      unavailable = value;
    },
  };
}
const input = { companyId: "company", agentId: "agent", runId: "run" };
const event = (seq: number) => ({
  stream: "stdout" as const,
  chunk: "再開",
  ts: "2026-10-30T00:00:00Z",
  seq,
});

describe("S3 run log store", () => {
  it("removes every object of a finalized log and stays removable", async () => {
    const m = memory(), store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs",
      assertWriterAuthority: async () => undefined });
    const handle = await store.begin(input);
    await store.append(handle, { ...event(1), chunk: "tool result content" });
    await store.finalize(handle);
    expect([...m.objects.keys()].some((key) => key.includes(handle.logRef))).toBe(true);
    await store.remove!(handle);
    await store.remove!(handle);
    expect([...m.objects.keys()].filter((key) => key.includes(handle.logRef) && !key.endsWith("/head.json"))).toEqual([]);
    await expect(store.read(handle)).rejects.toThrow("Run log not found");
  });
  it("awaits a successor flush started by another drain waiter before finalizing", async () => {
    const m = memory(), store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", flushMs: 1000,
      segmentBytes: 1024, assertWriterAuthority: async () => undefined });
    const handle = await store.begin(input), put = m.provider.putObjectConditional!.bind(m.provider);
    let firstEntered!: () => void, secondEntered!: () => void, releaseFirst!: () => void, releaseSecond!: () => void;
    const firstStarted = new Promise<void>(resolve => { firstEntered = resolve; });
    const secondStarted = new Promise<void>(resolve => { secondEntered = resolve; });
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    let publications = 0;
    m.provider.putObjectConditional = async value => {
      if (value.objectKey.endsWith("/head.json") && Buffer.isBuffer(value.body)) {
        const head = JSON.parse(value.body.toString());
        if (!head.closed && head.end > 0) {
          publications++;
          if (publications === 1) { firstEntered(); await firstGate; }
          else if (publications === 2) { secondEntered(); await secondGate; }
        }
      }
      return put(value);
    };
    const first = await store.enqueue!(handle, { ...event(1), chunk: "first ".repeat(200) });
    const firstCommitted = first.committed.catch(error => error);
    await firstStarted;
    const second = await store.enqueue!(handle, { ...event(2), chunk: "second" });
    const secondCommitted = second.committed.catch(error => error);
    let finalized = false;
    const finalizing = store.finalize(handle).then(result => { finalized = true; return result; });
    releaseFirst();
    await secondStarted;
    await new Promise<void>(resolve => setImmediate(resolve));
    const finalizedBeforeSecondCommit = finalized;
    releaseSecond();
    const summary = await finalizing;
    const committed = await Promise.all([firstCommitted, secondCommitted]);
    const content = (await store.read(handle)).content;
    expect(finalizedBeforeSecondCommit).toBe(false);
    expect(committed.every(value => typeof value === "number")).toBe(true);
    expect(summary.bytes).toBe(Buffer.byteLength(content));
    expect(content.trim().split("\n").map(line => JSON.parse(line).seq)).toEqual([1, 2]);
  });

  it("rejects outer records exceeding 8MiB without losing later bounded appends", async () => {
    const m = memory(), store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined });
    const handle = await store.begin(input);
    await expect(store.append(handle, { ...event(1), chunk: "x".repeat(8 * 1024 * 1024) }))
      .rejects.toThrow("Object run log record exceeds pending-byte limit");
    await store.append(handle, event(1));
    const content = (await store.read(handle)).content;
    expect(content.trim().split("\n")).toHaveLength(1);
    expect((await store.finalize(handle)).bytes).toBe(Buffer.byteLength(content));
  });

  it("begins a new run log with one head read and no source proof read", async () => {
    const m = memory(), options = { provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined };
    const get = m.provider.getObject.bind(m.provider), reads: string[] = [];
    m.provider.getObject = async value => { reads.push(value.objectKey); return get(value); };
    const headReads = () => reads.filter(key => key.endsWith("/head.json")).length;
    const proofReads = () => reads.filter(key => key.includes("/objects/source-prefix-proof-v1-")).length;
    const handle = await createObjectRunLogStore(options).begin(input);
    expect(handle.initialSourcePrefixVerified).toBe(false);
    expect({ head: headReads(), proof: proofReads() }).toEqual({ head: 1, proof: 0 });
    reads.length = 0;
    const resumed = await createObjectRunLogStore(options).begin(input);
    expect(resumed.initialSourcePrefixVerified).toBe(false);
    expect({ head: headReads(), proof: proofReads() }).toEqual({ head: 1, proof: 1 });
  });

  it("keeps live byte appends deliverable after a proof-only outage and requires cold prefix verification", async () => {
    const m = memory(), options = { provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined };
    const put = m.provider.putObjectConditional!.bind(m.provider);
    let proofUnavailable = false, proofFailures = 0;
    m.provider.putObjectConditional = async value => {
      if (proofUnavailable && value.objectKey.includes("/objects/source-prefix-proof-v1-")) {
        proofFailures++;
        throw Object.assign(new Error("proof storage unavailable"), { $metadata: { httpStatusCode: 503 } });
      }
      return put(value);
    };
    const store = createObjectRunLogStore(options), handle = await store.begin(input);
    await store.recordVerifiedSourcePrefix!(handle, 0);
    proofUnavailable = true;
    const first = await store.append(handle, { ...event(1), sourceCursor: 2, preservesSourceCoverage: true })
      .catch(error => error);
    // The existing byte/index/head publication succeeded despite the proof PUT failure.
    expect((await store.read(handle)).content.trim().split("\n")).toHaveLength(1);
    proofUnavailable = false;
    const second = await store.append(handle, { ...event(2), sourceCursor: 5, preservesSourceCoverage: true })
      .catch(error => error);
    const summary = await store.finalize(handle);
    const cold = createObjectRunLogStore(options), resumed = await cold.begin(input);
    const content = (await cold.read(resumed)).content;
    expect(resumed.initialSourceCursor).toBe(5);
    // Absence selects the maintained consumer's mandatory full source-prefix scan.
    expect(resumed.initialSourcePrefixVerified).toBe(false);
    proofUnavailable = true;
    // A complete legacy proof can advance the old max cursor before its optional
    // proof PUT fails. The public recorder must retain that known committed head.
    await cold.recordVerifiedSourcePrefix!(resumed, 8);
    expect(resumed.initialSourcePrefixVerified).toBe(false);
    proofUnavailable = false;
    const third = await cold.append(resumed, { ...event(3), sourceCursor: 11, preservesSourceCoverage: true });
    await cold.finalize(resumed);
    const final = await store.begin(input);
    const finalContent = (await store.read(final)).content;
    await store.finalize(final);
    expect(proofFailures).toBeGreaterThan(0);
    expect(first).toBeTypeOf("number");
    expect(second).toBeTypeOf("number");
    expect(third).toBeTypeOf("number");
    expect(summary.bytes).toBe(Buffer.byteLength(content));
    expect(finalContent.trim().split("\n").map(line => JSON.parse(line).seq)).toEqual([1, 2, 3]);
    expect(final.initialSourceCursor).toBe(11);
    expect(final.initialSourcePrefixVerified).toBe(false);
  });

  it.each(["internal-deadline", "caller-abort"] as const)("distinguishes proof %s after the byte head committed", async kind => {
    const m = memory(), caller = new AbortController();
    const options = { provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined };
    const store = createObjectRunLogStore(options), handle = await store.begin({ ...input, signal: caller.signal });
    await store.recordVerifiedSourcePrefix!(handle, 0);
    const put = m.provider.putObjectConditional!.bind(m.provider);
    const deadline = new AbortController();
    let entered!: () => void;
    const proofStarted = new Promise<void>(resolve => { entered = resolve; });
    m.provider.putObjectConditional = async value => {
      if (!value.objectKey.includes("/objects/source-prefix-proof-v1-")) return put(value);
      entered();
      return new Promise((_resolve, reject) => {
        if (value.signal!.aborted) reject(value.signal!.reason);
        else value.signal!.addEventListener("abort", () => reject(value.signal!.reason), { once: true });
      });
    };
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let first: unknown;
    const callerReason = new Error("caller revoked writer");
    try {
      const pending = store.append(handle, { ...event(1), sourceCursor: 2, preservesSourceCoverage: true })
        .catch(error => error);
      await proofStarted;
      if (kind === "internal-deadline") deadline.abort(new DOMException("proof deadline", "TimeoutError"));
      else caller.abort(callerReason);
      first = await pending;
    } finally { timeout.mockRestore(); m.provider.putObjectConditional = put; }
    const second = await store.append(handle, { ...event(2), sourceCursor: 5, preservesSourceCoverage: true })
      .catch(error => error);
    const summary = await store.finalize(handle);
    const cold = createObjectRunLogStore(options), resumed = await cold.begin(input);
    await cold.finalize(resumed);
    expect(resumed.initialSourcePrefixVerified).toBe(false);
    if (kind === "internal-deadline") {
      expect(first).toBeTypeOf("number");
      expect(second).toBeTypeOf("number");
      expect(summary.bytes).not.toBeNull();
      expect(resumed.initialSourceCursor).toBe(5);
    } else {
      expect(first).toBe(callerReason);
      expect(second).toBe(callerReason);
      expect(summary.bytes).toBeNull();
      expect(resumed.initialSourceCursor).toBe(2);
    }
  });

  it("keeps an unknown head publication failure fatal", async () => {
    const m = memory(), store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined });
    const handle = await store.begin(input);
    await store.recordVerifiedSourcePrefix!(handle, 0);
    const put = m.provider.putObjectConditional!.bind(m.provider);
    m.provider.putObjectConditional = async value => {
      if (value.objectKey.endsWith("/head.json")) throw new Error("unknown head publication failure");
      return put(value);
    };
    await expect(store.append(handle, { ...event(1), sourceCursor: 2, preservesSourceCoverage: true }))
      .rejects.toThrow("unknown head publication failure");
    await expect(store.append(handle, { ...event(2), sourceCursor: 5, preservesSourceCoverage: true }))
      .rejects.toThrow("unknown head publication failure");
    expect((await store.read(handle)).content).toBe("");
    await store.finalize(handle);
  });

  it("binds source proof to exact immutable bytes and invalidates it on ordinary appends", async () => {
    const m = memory(), options = { provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined };
    const store = createObjectRunLogStore(options), handle = await store.begin(input);
    expect(handle.initialSourcePrefixVerified).toBe(false);
    await store.recordVerifiedSourcePrefix!(handle, 0);
    await store.append(handle, { ...event(1), sourceCursor: 2, preservesSourceCoverage: true });
    await store.finalize(handle);
    const replacement = createObjectRunLogStore(options), verified = await replacement.begin(input);
    expect(verified.initialSourceCursor).toBe(2);
    expect(verified.initialSourcePrefixVerified).toBe(true);
    const head = JSON.parse([...m.objects].find(([key]) => key.endsWith("/head.json"))![1].toString());
    expect(Object.keys(head).sort()).toEqual([
      "cleanupAfter", "closed", "deleted", "end", "generation", "owner", "root", "roots", "sequence", "sourceCursor", "v",
    ]);
    // An older/generic caller cannot carry the attestation across new bytes,
    // even when it reuses the old max cursor or calls its payload a diagnostic.
    await replacement.append(verified, { ...event(2), sourceCursor: 2,
      chunk: '{"type":"paperclip.prp.event","event":{"duplicate":true}}' });
    await replacement.finalize(verified);
    const legacy = await store.begin(input);
    expect(legacy.initialSourceCursor).toBe(2);
    expect(legacy.initialSourcePrefixVerified).toBe(false);
    await store.finalize(legacy);
  });

  it("fails closed when an existing exact-prefix proof is malformed or changed", async () => {
    const m = memory(), options = { provider: m.provider, keyPrefix: "logs", flushMs: 1,
      assertWriterAuthority: async () => undefined };
    const store = createObjectRunLogStore(options), handle = await store.begin(input);
    await store.recordVerifiedSourcePrefix!(handle, 0);
    await store.append(handle, { ...event(1), sourceCursor: 2, preservesSourceCoverage: true });
    await store.finalize(handle);
    const proofs = [...m.objects.keys()].filter(key => key.includes("/objects/source-prefix-proof-v1-"));
    expect(proofs.length).toBeGreaterThan(0);
    for (const key of proofs) m.objects.set(key, Buffer.from('{"schema":"changed-proof"}'));
    await expect(createObjectRunLogStore(options).begin(input))
      .rejects.toThrow("object_journal_source_prefix_proof_invalid");
  });

  it("resumes a run log through the prefix read and proof while the store still hides the head it just published", async () => {
    const m = memory(),
      options = { provider: m.provider, keyPrefix: "logs", flushMs: 10, assertWriterAuthority: async () => undefined };
    const lagged = { ...input, runId: "lagged-run" };
    const a = createObjectRunLogStore(options),
      handle = await a.begin(lagged);
    await Promise.all([1, 2, 3].map((seq) => a.append(handle, event(seq))));
    const b = createObjectRunLogStore(options),
      successor = await b.begin(lagged);
    const original = m.provider.getObject;
    let hiddenHeadReads = 0;
    m.provider.getObject = async (i) => {
      if (i.objectKey === "logs/segments-v1/company/agent/lagged-run/head.json") {
        hiddenHeadReads++;
        throw Object.assign(Error("not yet visible"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      }
      return original(i);
    };
    const read = await b.read(successor, { limitBytes: successor.initialBytes });
    expect(read.content.trim().split("\n").map((line) => JSON.parse(line).seq)).toEqual([1, 2, 3]);
    await b.recordVerifiedSourcePrefix!(successor, 0);
    expect(successor.initialSourcePrefixVerified).toBe(false);
    expect(hiddenHeadReads).toBeGreaterThanOrEqual(2);
    m.provider.getObject = original;
    await b.append(successor, event(4));
    const resumed = await b.read(successor);
    expect(resumed.content.trim().split("\n").map((line) => JSON.parse(line).seq)).toEqual([1, 2, 3, 4]);
  });
  it("fails a read of a run log that was never written", async () => {
    const m = memory(),
      store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", assertWriterAuthority: async () => undefined });
    await expect(store.read({ store: "s3_segments", logRef: "company/agent/never-written", attemptId: "attempt" }))
      .rejects.toMatchObject({ status: 404, message: "Run log not found" });
  });
  it("batches concurrent appends, confirms durability, and resumes offsets/sequence on a replacement", async () => {
    const m = memory(),
      options = {
        provider: m.provider,
        keyPrefix: "logs",
        flushMs: 10,
        assertWriterAuthority: async () => undefined,
      };
    const a = createObjectRunLogStore(options),
      handle = await a.begin(input),
      before = m.puts();
    const sizes = await Promise.all(
      Array.from({ length: 100 }, (_, i) => a.append(handle, event(i + 1))),
    );
    expect(m.puts() - before).toBe(2);
    const b = createObjectRunLogStore(options);
    const read = await b.read(handle);
    expect(read.content.trim().split("\n")).toHaveLength(100);
    const successor = await b.begin(input);
    expect(successor.initialSequence).toBe(100);
    expect(successor.initialBytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
    await b.append(successor, event(101));
    const summary = await b.finalize(successor);
    expect(summary.bytes).toBeGreaterThan(successor.initialBytes!);
    expect(summary.sha256).toBe(
      createHash("sha256")
        .update((await b.read(successor)).content)
        .digest("hex"),
    );
    await expect(a.append(handle, event(102))).rejects.toThrow("another writer");
  });
  it("finalization flushes already accepted writes and rejects later append admission", async () => {
    const m = memory(),
      store = createObjectRunLogStore({
        provider: m.provider,
        keyPrefix: "logs",
        flushMs: 1000,
        assertWriterAuthority: async () => undefined,
      });
    const h = await store.begin(input),
      pending = store.append(h, event(1));
    const finalizing = store.finalize(h);
    await expect(store.append(h, event(2))).rejects.toThrow("closed");
    const [size, result] = await Promise.all([pending, finalizing]);
    expect(result.bytes).toBe(size);
  });
  it.each(["commit", "storage failure", "Stop"] as const)("settles pre-close bounded admission through %s and fences new producers", async mode => {
    const m = memory(), original = m.provider.putObjectConditional!;
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cancellation = new AbortController();
    m.provider.putObjectConditional = async value => {
      if (value.objectKey.includes("/objects/") && !entered) {
        entered = true;
        await gate;
        value.signal?.throwIfAborted();
        if (mode === "storage failure") throw new Error("controlled upload failure");
      }
      return original(value);
    };
    const store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", assertWriterAuthority: async () => undefined });
    const handle = await store.begin({ ...input, signal: cancellation.signal });
    const first = await store.enqueue!(handle, { ...event(1), chunk: "a".repeat(7 * 1024 * 1024) });
    const committed = first.committed.catch(error => error);
    await vi.waitFor(() => expect(entered).toBe(true));
    let admitted = false;
    const waiting = store.enqueue!(handle, { ...event(2), chunk: "b".repeat(2 * 1024 * 1024) })
      .then(receipt => { admitted = true; return receipt.committed; }).catch(error => error);
    let finalized = false;
    const finalizing = store.finalize(handle).then(value => { finalized = true; return value; });
    try {
      await expect(store.enqueue!(handle, event(3))).rejects.toThrow("closed");
      const peer = await store.begin({ ...input, runId: "peer" });
      await store.append(peer, { ...event(1), chunk: "peer output" });
      expect((await store.finalize(peer)).bytes).toBeGreaterThan(0);
      expect(admitted).toBe(false);
      expect(finalized).toBe(false);
      if (mode === "Stop") cancellation.abort(new Error("controlled Stop"));
    } finally { release(); }
    const [firstResult, secondResult, summary] = await Promise.all([committed, waiting, finalizing]);
    if (mode === "commit") {
      expect(admitted).toBe(true);
      expect(summary.bytes).toBe(Number(firstResult) + Number(secondResult));
      const hash = createHash("sha256");
      let offset = 0, chunks = 0;
      for (;;) {
        const page = await store.read(handle, { offset, limitBytes: 1024 * 1024 });
        hash.update(page.content);
        chunks += (page.content.match(/"chunk":/g) ?? []).length;
        if (page.nextOffset === undefined) break;
        offset = page.nextOffset;
      }
      expect(chunks).toBe(2);
      expect(summary.sha256).toBe(hash.digest("hex"));
    } else {
      expect(firstResult).toBeInstanceOf(Error);
      expect(secondResult).toBeInstanceOf(Error);
      expect(admitted).toBe(false);
      expect(summary).toMatchObject({ bytes: null, sha256: null });
    }
  });
  it("drains an admission waiting on global capacity while other writers flush", async () => {
    const m = memory(), original = m.provider.putObjectConditional!;
    let release!: () => void, uploads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    m.provider.putObjectConditional = async value => {
      if (value.objectKey.includes("/objects/")) { uploads++; await gate; }
      return original(value);
    };
    const store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", assertWriterAuthority: async () => undefined });
    const handles = [], committed = [];
    for (let index = 0; index < 9; index++) {
      const handle = await store.begin({ ...input, runId: `full-${index}` });
      handles.push(handle);
      committed.push((await store.enqueue!(handle, { ...event(1), chunk: "x".repeat(7 * 1024 * 1024) })).committed);
    }
    await vi.waitFor(() => expect(uploads).toBe(4));
    const target = await store.begin({ ...input, runId: "waiting" });
    let admitted = false, finalized = false;
    const waiting = store.enqueue!(target, { ...event(1), chunk: "y".repeat(2 * 1024 * 1024) })
      .then(receipt => { admitted = true; return receipt.committed; });
    const finalizing = store.finalize(target).then(value => { finalized = true; return value; });
    try {
      await expect(store.enqueue!(target, event(2))).rejects.toThrow("closed");
      expect(admitted).toBe(false);
      expect(finalized).toBe(false);
    } finally { release(); }
    const [bytes, summary] = await Promise.all([waiting, finalizing]);
    expect(admitted).toBe(true);
    expect(summary.bytes).toBe(bytes);
    await Promise.all(committed);
    await Promise.all(handles.map(handle => store.finalize(handle)));
  });
  it("does not acknowledge a batch when storage fails", async () => {
    const m = memory(),
      store = createObjectRunLogStore({
        provider: m.provider,
        keyPrefix: "logs",
        flushMs: 1,
        assertWriterAuthority: async () => undefined,
      });
    const h = await store.begin(input);
    m.offline(true);
    await expect(store.append(h, event(1))).rejects.toThrow("storage offline");
    m.offline(false);
    expect((await store.read(h)).content).toBe("");
  });
  it("preserves UTF-8 and byte offsets across tiny pages and aligned tails", async () => {
    const m = memory(),
      store = createObjectRunLogStore({
        provider: m.provider,
        keyPrefix: "logs",
        flushMs: 1,
        assertWriterAuthority: async () => undefined,
      });
    const h = await store.begin(input);
    await store.append(h, { ...event(1), chunk: "再開😀" });
    await store.append(h, event(2));
    const full = Buffer.from((await store.read(h)).content);
    let offset = 0,
      text = "";
    for (;;) {
      const page = await store.read(h, { offset, limitBytes: 7 });
      text += page.content;
      if (page.nextOffset === undefined) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(Buffer.from(text)).toEqual(full);
    const start = full.indexOf(Buffer.from("再")) + 1;
    const tail = await store.read(h, { offset: start, limitBytes: 1000, alignStartToRecord: true });
    expect(Buffer.from(tail.content)).toEqual(full);
  });
  it("backpressures admission at capacity without poisoning the writer or losing accepted output", async () => {
    const m = memory(),
      original = m.provider.putObjectConditional!;
    let release!: () => void,
      entered = false;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    m.provider.putObjectConditional = async (input) => {
      if (input.objectKey.includes("/objects/") && !entered) {
        entered = true;
        await blocked;
      }
      return original(input);
    };
    const store = createObjectRunLogStore({
      provider: m.provider,
      keyPrefix: "logs",
      assertWriterAuthority: async () => undefined,
    });
    const h = await store.begin(input);
    const first = await store.enqueue!(h, { ...event(1), chunk: "a".repeat(7 * 1024 * 1024) });
    await vi.waitFor(() => expect(entered).toBe(true));
    let admitted = false;
    const second = store.enqueue!(h, { ...event(2), chunk: "b".repeat(2 * 1024 * 1024) }).then(
      (receipt) => {
        admitted = true;
        return receipt.committed;
      },
    );
    await Promise.resolve();
    expect(admitted).toBe(false);
    release();
    await Promise.all([first.committed, second]);
    await store.append(h, event(3));
    expect((await store.finalize(h)).bytes).toBeGreaterThan(9 * 1024 * 1024);
  });
  it("bounds ordinary reads while explicit internal reads keep queuing", async () => {
    const m = memory(),
      store = createObjectRunLogStore({
        provider: m.provider,
        keyPrefix: "logs",
        assertWriterAuthority: async () => undefined,
      });
    const handle = await store.begin(input);
    await store.append(handle, event(1));
    await store.finalize(handle);
    const get = m.provider.getObject;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    m.provider.getObject = async (i) => {
      await gate;
      return get(i);
    };
    const polls = Array.from({ length: 40 }, () => store.read(handle));
    const excess = store.read(handle);
    let rejected: unknown;
    void excess.catch((error) => { rejected = error; });
    let internal: ReturnType<typeof store.read> | undefined;
    try {
      await vi.waitFor(() => expect(rejected).toBeInstanceOf(ObjectJournalBusyError));
      internal = store.read(handle, { priority: "background" });
      open();
      for (const poll of await Promise.allSettled(polls))
        if (poll.status === "rejected") expect(poll.reason).toBeInstanceOf(ObjectJournalBusyError);
      expect((await internal).content.trim().split("\n")).toHaveLength(1);
    } finally {
      open();
      await Promise.allSettled([...polls, excess, ...(internal ? [internal] : [])]);
    }
  });

  it("keeps the object storage sockets the journal may use within the storage client's budget", () => {
    expect(OBJECT_JOURNAL_UPLOAD_SLOTS.ceiling + OBJECT_JOURNAL_READ_IO_RESERVE).toBeLessThanOrEqual(OBJECT_JOURNAL_IO_CEILING);
    expect(OBJECT_JOURNAL_IO_CEILING).toBeLessThanOrEqual(S3_CLIENT_MAX_SOCKETS / 2);
  });

  async function uploadsInFlightWithOpenRuns(runs: number) {
    const m = memory(),
      store = createObjectRunLogStore({ provider: m.provider, keyPrefix: "logs", flushMs: 30_000,
        assertWriterAuthority: async () => undefined });
    const slotsBefore = objectJournalUploadSlots();
    const handles = [];
    for (let run = 0; run < runs; run++) handles.push(await store.begin({ ...input, runId: `run-${run}` }));
    const put = m.provider.putObjectConditional!.bind(m.provider);
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    let inFlight = 0, peak = 0;
    m.provider.putObjectConditional = async value => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await gate;
        return await put(value);
      } finally {
        inFlight--;
      }
    };
    const appended = await Promise.all(handles.map(handle => store.enqueue!(handle, event(1))));
    const flushes = handles.map(handle => store.flush!(handle));
    await vi.waitFor(() => expect(inFlight).toBe(Math.min(runs, objectJournalUploadSlots())));
    await new Promise<void>(resolve => setImmediate(resolve));
    const waiting = { slotsBefore, slots: objectJournalUploadSlots(), ioSlots: objectJournalIOSlots() };
    open();
    await Promise.all(flushes);
    await Promise.all(appended.map(entry => entry.committed));
    await Promise.all(handles.map(handle => store.finalize(handle, { computeDigest: false })));
    return { ...waiting, peak, slotsAfterFinalize: objectJournalUploadSlots() };
  }

  it("gives a log upload slot to each ten open runs, so 200 runs upload at least twenty logs at once", async () => {
    const result = await uploadsInFlightWithOpenRuns(200);
    expect(result.slotsBefore).toBe(OBJECT_JOURNAL_UPLOAD_SLOTS.floor);
    expect(result.peak).toBeGreaterThanOrEqual(20);
    expect(result.peak).toBeLessThanOrEqual(result.ioSlots);
  });

  it("caps log uploads at the storage budget with 1,000 open runs and finishes every run's upload", async () => {
    const result = await uploadsInFlightWithOpenRuns(1_000);
    expect(result.slots).toBe(OBJECT_JOURNAL_UPLOAD_SLOTS.ceiling);
    expect(result.peak).toBeLessThanOrEqual(result.ioSlots);
    expect(result.ioSlots).toBeLessThanOrEqual(S3_CLIENT_MAX_SOCKETS / 2);
    expect(result.slotsAfterFinalize).toBeLessThan(result.slots);
  });

  it("starts waiting uploads when runs open and starts no new upload after runs close until the count is under the limit", async () => {
    const options = { keyPrefix: "logs", flushMs: 30_000, assertWriterAuthority: async () => undefined };
    const busy = memory(), idle = memory();
    const busyStore = createObjectRunLogStore({ ...options, provider: busy.provider });
    const idleStore = createObjectRunLogStore({ ...options, provider: idle.provider });
    const busyHandles = [];
    for (let run = 0; run < 40; run++) busyHandles.push(await busyStore.begin({ ...input, runId: `busy-${run}` }));
    const slotsBefore = objectJournalUploadSlots();
    const put = busy.provider.putObjectConditional!.bind(busy.provider);
    const held: Array<() => void> = [];
    busy.provider.putObjectConditional = async value => {
      await new Promise<void>(resolve => held.push(resolve));
      return put(value);
    };
    const appended = await Promise.all(busyHandles.map(handle => busyStore.enqueue!(handle, event(1))));
    const flushes = busyHandles.map(handle => busyStore.flush!(handle));
    await vi.waitFor(() => expect(objectJournalUploadActivity().active).toBe(slotsBefore));
    expect(objectJournalUploadActivity().waiting).toBe(40 - slotsBefore);

    const idleHandles = [];
    for (let run = 0; run < 160; run++) idleHandles.push(await idleStore.begin({ ...input, runId: `idle-${run}` }));
    const grown = objectJournalUploadSlots();
    expect(grown).toBeGreaterThanOrEqual(slotsBefore + 16);
    expect(objectJournalUploadActivity().active).toBe(grown);
    await vi.waitFor(() => expect(held).toHaveLength(grown));

    const closing = Promise.all(idleHandles.map(handle => idleStore.finalize(handle, { computeDigest: false })));
    let previous = grown, shrankWhileBusy = false;
    while (held.length || objectJournalUploadActivity().waiting || objectJournalUploadSlots() > slotsBefore) {
      held.shift()?.();
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      const { active } = objectJournalUploadActivity(), limit = objectJournalUploadSlots();
      expect(active).toBeLessThanOrEqual(Math.max(previous, limit));
      if (active > limit && limit === slotsBefore) shrankWhileBusy = true;
      previous = active;
    }
    await closing;
    busy.provider.putObjectConditional = put;
    await Promise.all(flushes);
    await Promise.all(appended.map(entry => entry.committed));
    await Promise.all(busyHandles.map(handle => busyStore.finalize(handle, { computeDigest: false })));
    expect(shrankWhileBusy).toBe(true);
    expect(objectJournalUploadActivity()).toEqual({ active: 0, waiting: 0 });
  });
  it("skips initial head read and duplicate authority check for qualified newRun claims", async () => {
    const m = memory();
    const getObjectSpy = vi.spyOn(m.provider, "getObject");
    const putConditionalSpy = vi.spyOn(m.provider, "putObjectConditional");
    const assertWriterAuthority = vi.fn(async () => undefined);
    const store = createObjectRunLogStore({
      provider: m.provider,
      keyPrefix: "logs",
      assertWriterAuthority,
    });

    const warmup = await store.begin({ ...input, runId: "warmup-run", newRun: true });
    await store.finalize(warmup, { computeDigest: false });

    getObjectSpy.mockClear();
    putConditionalSpy.mockClear();
    assertWriterAuthority.mockClear();

    const fresh = await store.begin({ ...input, runId: "fresh-run", newRun: true });
    expect(fresh).toMatchObject({
      store: "s3_segments",
      initialBytes: 0,
      initialSequence: 0,
      initialSourceCursor: 0,
      initialSourcePrefixVerified: false,
    });
    expect(getObjectSpy).toHaveBeenCalledTimes(0);
    expect(assertWriterAuthority).toHaveBeenCalledTimes(1);
    expect(putConditionalSpy).toHaveBeenCalledTimes(1);
    expect(putConditionalSpy.mock.calls[0]?.[0]).toMatchObject({ ifNoneMatch: "*" });
    await store.finalize(fresh, { computeDigest: false });
  });
  it("recovers existing head atomically if newRun is passed for an already-started log", async () => {
    const m = memory();
    const assertWriterAuthority = vi.fn(async () => undefined);
    const store = createObjectRunLogStore({
      provider: m.provider,
      keyPrefix: "logs",
      assertWriterAuthority,
    });

    const first = await store.begin({ ...input, runId: "raced-run", newRun: true });
    const appendedBytes = await store.append(first, event(1));
    expect(appendedBytes).toBeGreaterThan(0);

    const recovered = await store.begin({ ...input, runId: "raced-run", newRun: true });
    expect(recovered.initialBytes).toBe(appendedBytes);
    expect(recovered.initialSequence).toBe(1);
    const content = (await store.read(recovered)).content;
    expect(content).toContain("再開");
    await store.finalize(recovered, { computeDigest: false });
  });
  it("rejects without publishing a head when writer authority is revoked during qualification", async () => {
    const m = memory();
    let authorityCalls = 0;
    const store = createObjectRunLogStore({
      provider: m.provider,
      keyPrefix: "logs",
      assertWriterAuthority: async () => {
        authorityCalls += 1;
        if (authorityCalls === 2) throw new Error("authority revoked during qualification");
      },
    });

    await expect(store.begin({ ...input, runId: "revoked-qual-run", newRun: true })).rejects.toThrow(
      "authority revoked during qualification",
    );
    expect(authorityCalls).toBe(2);
    expect(
      await m.provider.headObject({
        objectKey: `logs/segments-v1/${input.companyId}/${input.agentId}/revoked-qual-run/head.json`,
      }),
    ).toMatchObject({ exists: false });
  });
  it("rejects newRun against a deleted tombstone without overwriting it", async () => {
    const m = memory();
    const store = createObjectRunLogStore({
      provider: m.provider,
      keyPrefix: "logs",
      assertWriterAuthority: async () => undefined,
    });

    const first = await store.begin({ ...input, runId: "deleted-tombstone-run", newRun: true });
    await store.append(first, event(1));
    await store.finalize(first, { computeDigest: false });
    await store.remove!(first);

    await expect(store.begin({ ...input, runId: "deleted-tombstone-run", newRun: true })).rejects.toThrow();
    const head = await m.provider.getObject({
      objectKey: `logs/segments-v1/${first.logRef}/head.json`,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of head.stream) chunks.push(Buffer.from(chunk));
    expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toMatchObject({ deleted: true });
  });
});
