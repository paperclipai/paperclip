import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageProvider } from "../storage/types.js";
import { recordS3BodyFailure, withS3FailureDiagnostics } from "../storage/s3-failure.js";
import { endStorageOutageWaitOn, isStorageUnavailableError, sendThroughStorageOutage, waitOutStorageOutages } from "../storage/storage-unavailable.js";
import {
  createObjectByteJournal,
  ObjectJournalBusyError,
  ObjectJournalConflictError,
} from "./object-byte-journal.js";

async function readBody(body: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const bytes of body) chunks.push(Buffer.from(bytes));
  return Buffer.concat(chunks);
}

function storage() {
  const objects = new Map<string, Buffer>();
  const calls = { get: 0, put: 0, maxPut: 0 };
  let loseHeadResponse = false;
  const etag = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const missing = () => Object.assign(new Error("missing"), { name: "NoSuchKey" });
  const conflict = () => Object.assign(new Error("conflict"), { name: "PreconditionFailed" });
  const provider: StorageProvider = {
    id: "s3",
    async getObject({ objectKey, signal }) {
      signal?.throwIfAborted();
      calls.get++;
      const bytes = objects.get(objectKey);
      if (!bytes) throw missing();
      return { stream: Readable.from([bytes]), etag: etag(bytes), contentLength: bytes.length };
    },
    async putObject() {
      throw new Error("unconditional PUT forbidden");
    },
    async putObjectConditional(input) {
      const old = objects.get(input.objectKey);
      if (input.ifNoneMatch ? old : !old || etag(old) !== input.ifMatch) throw conflict();
      const bytes = Buffer.isBuffer(input.body) ? input.body : await readBody(input.body);
      objects.set(input.objectKey, Buffer.from(bytes));
      calls.put++;
      calls.maxPut = Math.max(calls.maxPut, bytes.length);
      if (loseHeadResponse && input.objectKey.endsWith("/head.json")) {
        loseHeadResponse = false;
        throw new Error("response lost after PUT");
      }
      return { etag: etag(bytes) };
    },
    async headObject({ objectKey }) {
      return { exists: objects.has(objectKey) };
    },
    async deleteObject({ objectKey }) {
      objects.delete(objectKey);
    },
    async listObjects({ prefix }) {
      return { keys: [...objects.keys()].filter((k) => k.startsWith(prefix)) };
    },
  };
  return {
    provider,
    objects,
    calls,
    loseResponse: () => {
      loseHeadResponse = true;
    },
  };
}
const authority = async () => undefined;
afterEach(() => vi.useRealTimers());

describe("object byte journal", () => {
  it("keeps another run's shared probe going when one run is stopped during a storage outage", async () => {
    const s = storage();
    const put = s.provider.putObjectConditional!;
    const recoversAt = Date.now() + 1_000;
    s.provider.putObjectConditional = (input) => sendThroughStorageOutage(async () => {
      if (input.objectKey.includes("conditional-probe-") && Date.now() < recoversAt)
        return withS3FailureDiagnostics("put_object", async () => {
          throw Object.assign(new Error("Injected storage outage"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
        });
      return put(input);
    }, input.signal);
    const stopA = new AbortController();
    const claimA = waitOutStorageOutages(async () => {
      endStorageOutageWaitOn(stopA.signal);
      return createObjectByteJournal({ provider: s.provider, prefix: "company/a/log" })
        .claim({ assertAuthority: authority, signal: stopA.signal });
    });
    const claimB = waitOutStorageOutages(() => createObjectByteJournal({ provider: s.provider, prefix: "company/b/log" })
      .claim({ assertAuthority: authority }));
    void claimA.catch(() => undefined);
    setTimeout(() => stopA.abort(new Error("Stopped by a board operator")), 200);
    await expect(claimA).rejects.toBeTruthy();
    await expect(claimB).resolves.toMatchObject({ head: { generation: 1 } });
  }, 30_000);

  it("rereads a head whose download was cut off during a storage outage", async () => {
    const s = storage();
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "company/reset/log" });
    const first = await journal.claim({ assertAuthority: authority });
    const get = s.provider.getObject;
    let cut = false;
    s.provider.getObject = async (input) => {
      const result = await get(input);
      if (cut || !input.objectKey.endsWith("/head.json")) return result;
      cut = true;
      const reset = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
      recordS3BodyFailure(reset, { $metadata: { httpStatusCode: 200 } });
      return { ...result, stream: new Readable({ read() { this.destroy(reset); } }) };
    };
    const next = await waitOutStorageOutages(() => journal.claim({ assertAuthority: authority }));
    expect(cut).toBe(true);
    expect(next.head.generation).toBe(first.head.generation + 1);
  }, 30_000);

  it("keeps a slow store's head write recognizable as a storage outage when its deadline expires", async () => {
    const s = storage();
    const put = s.provider.putObjectConditional!;
    s.provider.putObjectConditional = async (input) => {
      if (!input.objectKey.endsWith("/head.json")) return put(input);
      return withS3FailureDiagnostics("put_object", () => new Promise<never>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => {
          const aborted = new Error("Request aborted");
          aborted.name = "AbortError";
          reject(aborted);
        }, { once: true });
      }), input.signal);
    };
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "company/slow/log" });
    const failure = await journal.claim({ assertAuthority: authority }).catch((error: unknown) => error);
    expect(isStorageUnavailableError(failure)).toBe(true);
  }, 40_000);

  it("sends a read again with a fresh deadline when one GET hangs until its deadline", async () => {
    const s = storage();
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "company/hung/log" });
    const claimed = await journal.claim({ assertAuthority: authority });
    const get = s.provider.getObject;
    let headReads = 0;
    s.provider.getObject = async (input) => {
      if (!input.objectKey.endsWith("/head.json") || ++headReads > 1) return get(input);
      return withS3FailureDiagnostics("get_object", () => new Promise<never>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => {
          const aborted = new Error("Request aborted");
          aborted.name = "AbortError";
          reject(aborted);
        }, { once: true });
      }), input.signal);
    };
    const current = await journal.head();
    expect(headReads).toBe(2);
    expect(current?.etag).toBe(claimed.etag);
  }, 40_000);

  it("does not send a hung read again after its caller aborts", async () => {
    const s = storage();
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "company/hung-stop/log" });
    await journal.claim({ assertAuthority: authority });
    let headReads = 0;
    s.provider.getObject = (input) => {
      headReads++;
      return new Promise<never>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
      });
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("caller stopped")), 100);
    await expect(journal.head(controller.signal)).rejects.toThrow("caller stopped");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(headReads).toBe(1);
  });

  it("stops sending a read that hangs on every attempt and reports it as a storage outage", async () => {
    const s = storage();
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "company/hung-always/log" });
    await journal.claim({ assertAuthority: authority });
    let headReads = 0;
    s.provider.getObject = (input) => {
      headReads++;
      return withS3FailureDiagnostics("get_object", () => new Promise<never>((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => {
          const aborted = new Error("Request aborted");
          aborted.name = "AbortError";
          reject(aborted);
        }, { once: true });
      }), input.signal);
    };
    const failure = await journal.head().catch((error: unknown) => error);
    expect(headReads).toBe(3);
    expect(isStorageUnavailableError(failure)).toBe(true);
  }, 70_000);

  it("keeps a shared capability probe alive for another writer when one claim cancels", async () => {
    const s = storage();
    const put = s.provider.putObjectConditional!;
    let release!: () => void, started!: () => void, admitted!: () => void;
    let probeSignal: AbortSignal | undefined;
    const probing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const joined = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    s.provider.putObjectConditional = async (input) => {
      if (input.objectKey.includes("conditional-probe-") && !probeSignal) {
        probeSignal = input.signal;
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          input.signal!.addEventListener("abort", () => reject(input.signal!.reason), {
            once: true,
          });
          started();
        });
      }
      return put(input);
    };
    const controller = new AbortController();
    const a = createObjectByteJournal({ provider: s.provider, prefix: "company/a/log" });
    const first = a.claim({
      assertAuthority: authority,
      signal: controller.signal,
    });
    void first.catch(() => undefined);
    await probing;
    const b = createObjectByteJournal({ provider: s.provider, prefix: "company/b/log" });
    const second = b.claim({
      assertAuthority: async () => {
        admitted();
      },
    });
    await joined;
    await Promise.resolve();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(probeSignal!.aborted).toBe(false);
    release();
    const writer = await second;
    expect((await b.head())!.head.owner).toBe(writer.head.owner);
  });
  it("recovers committed bytes and stable ranges with no local filesystem", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "company/run/log" });
    let writer = await a.claim({ assertAuthority: authority });
    const expected = Buffer.from("first\n再開\n".repeat(20));
    writer = await a.append(writer, expected.subarray(0, 17));
    writer = await a.append(writer, expected.subarray(17));
    const b = createObjectByteJournal({ provider: s.provider, prefix: "company/run/log" });
    const snapshot = (await b.head())!;
    expect(await b.readRange(snapshot.head, 0, expected.length)).toEqual(expected);
    expect(await b.readRange(snapshot.head, 7, 23)).toEqual(expected.subarray(7, 30));
    expect(await b.readRange(snapshot.head, expected.length, 100)).toEqual(Buffer.alloc(0));
  });
  it("fences stale appends/finalization and preserves a pinned reader snapshot", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let old = await a.claim({ assertAuthority: authority });
    old = await a.append(old, Buffer.from("before"));
    const snapshot = old.head;
    let next = await a.claim({ assertAuthority: authority });
    next = await a.append(next, Buffer.from("after"));
    await expect(a.append(old, Buffer.from("lost"))).rejects.toBeInstanceOf(
      ObjectJournalConflictError,
    );
    await expect(a.close(old)).rejects.toBeInstanceOf(ObjectJournalConflictError);
    expect(await a.readRange(snapshot, 0, 100)).toEqual(Buffer.from("before"));
    expect(await a.readRange(next.head, 0, 100)).toEqual(Buffer.from("beforeafter"));
  });
  it("reconciles an uncertain manifest commit without duplicating output", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await a.claim({ assertAuthority: authority });
    s.loseResponse();
    writer = await a.append(writer, Buffer.from("once"));
    expect(writer.head.end).toBe(4);
    expect(await a.readRange((await a.head())!.head, 0, 100)).toEqual(Buffer.from("once"));
  });
  it("keeps index objects bounded over multiple tree levels", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await a.claim({ assertAuthority: authority });
    for (let i = 0; i < 180; i++)
      writer = await a.append(writer, Buffer.from(String(i).padStart(4, "0")));
    expect(await a.readRange(writer.head, 252, 16)).toEqual(Buffer.from("0063006400650066"));
    expect(await a.readRange(writer.head, 700, 20)).toEqual(Buffer.from("01750176017701780179"));
    expect(s.calls.maxPut).toBeLessThan(20_000);
    expect(s.calls.put).toBeLessThan(180 * 5);
    const reachable = new Set<string>();
    function visit(ref: { key: string }, level: number) {
      reachable.add(ref.key);
      if (level === 0) return;
      const node = JSON.parse(s.objects.get(ref.key)!.toString());
      for (const child of node.children) visit(child, level - 1);
    }
    for (const root of writer.head.roots!) visit(root, root.level);
    expect([...reachable].sort()).toEqual(
      [...s.objects.keys()].filter((key) => key.includes("/objects/")).sort(),
    );
  });
  it("retries a transient head conflict without fencing its current writer", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await journal.claim({ assertAuthority: authority });
    const original = s.provider.putObjectConditional!;
    let conflicts = 0;
    s.provider.putObjectConditional = async (input) => {
      if (input.objectKey.endsWith("/head.json") && conflicts++ === 0)
        throw Object.assign(new Error("in-flight conflict"), {
          name: "ConditionalRequestConflict",
          $metadata: { httpStatusCode: 409 },
        });
      return original(input);
    };
    writer = await journal.append(writer, Buffer.from("once"));
    expect(await journal.readRange(writer.head, 0, 100)).toEqual(Buffer.from("once"));
    expect(conflicts).toBe(2);
  });
  it("waits for a just-written head to become readable instead of failing the claim as another writer's", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await journal.claim({ assertAuthority: authority });
    writer = await journal.append(writer, Buffer.from("kept"));
    const original = s.provider.getObject;
    let hidden = 3;
    s.provider.getObject = async (input) => {
      if (input.objectKey.endsWith("/head.json") && hidden > 0) {
        hidden--;
        throw Object.assign(new Error("not yet visible"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      }
      return original(input);
    };
    const next = await journal.claim({ assertAuthority: authority });
    expect(next.head).toMatchObject({ generation: writer.head.generation + 1, end: 4 });
    expect(next.head.owner).not.toBe(writer.head.owner);
    expect(hidden).toBe(0);
    expect(await journal.readRange(next.head, 0, 100)).toEqual(Buffer.from("kept"));
  });
  function duringClaim(during: () => Promise<void>) {
    let ran = false;
    return async () => {
      if (ran) return;
      ran = true;
      await during();
    };
  }
  it("claims after the superseded writer's late append instead of failing as another writer's", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let old = await journal.claim({ assertAuthority: authority });
    old = await journal.append(old, Buffer.from("before"));
    const next = await journal.claim({
      assertAuthority: duringClaim(async () => {
        old = await journal.append(old, Buffer.from("+late"));
      }),
    });
    expect(next.head).toMatchObject({ generation: old.head.generation + 1, end: 11, closed: false });
    expect(next.head.owner).not.toBe(old.head.owner);
    expect(await journal.readRange(next.head, 0, 100)).toEqual(Buffer.from("before+late"));
    await expect(journal.append(old, Buffer.from("lost"))).rejects.toBeInstanceOf(ObjectJournalConflictError);
  });
  it("claims after the superseded writer closes its log during the claim", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let old = await journal.claim({ assertAuthority: authority });
    old = await journal.append(old, Buffer.from("kept"));
    const next = await journal.claim({
      assertAuthority: duringClaim(async () => {
        old = await journal.append(old, Buffer.from("!"));
        await journal.close(old);
      }),
    });
    expect(next.head).toMatchObject({ generation: old.head.generation + 1, end: 5, closed: false });
    expect(await journal.readRange(next.head, 0, 100)).toEqual(Buffer.from("kept!"));
  });
  it("stops claiming again at the deadline when the superseded writer never stops committing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let old = await journal.claim({ assertAuthority: authority });
    let attempts = 0;
    await expect(journal.claim({
      assertAuthority: async () => {
        attempts++;
        old = await journal.append(old, Buffer.from("x"));
        vi.setSystemTime(Date.now() + 15_000);
      },
    })).rejects.toBeInstanceOf(ObjectJournalConflictError);
    expect(attempts).toBeGreaterThan(2);
    expect(attempts).toBeLessThan(12);
    expect((await journal.head())!.head.owner).toBe(old.head.owner);
  });
  it("still fails a claim when another claim takes the journal first", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    await journal.claim({ assertAuthority: authority });
    let winner!: Awaited<ReturnType<typeof journal.claim>>;
    await expect(journal.claim({
      assertAuthority: duringClaim(async () => {
        winner = await journal.claim({ assertAuthority: authority });
      }),
    })).rejects.toBeInstanceOf(ObjectJournalConflictError);
    expect((await journal.head())!.head).toEqual(winner.head);
    expect((await journal.append(winner, Buffer.from("ok"))).head.end).toBe(2);
  });
  it("still fails a claim when the journal is deleted during the claim", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    const old = await journal.claim({ assertAuthority: authority });
    await journal.close(old);
    await expect(journal.claim({
      assertAuthority: duringClaim(() => journal.remove()),
    })).rejects.toBeInstanceOf(ObjectJournalConflictError);
    expect((await journal.head())!.head.deleted).toBe(true);
  });
  function hideHead(s: ReturnType<typeof storage>, onRead: () => void = () => undefined) {
    const original = s.provider.getObject;
    let reads = 0;
    s.provider.getObject = async (input) => {
      if (input.objectKey.endsWith("/head.json")) {
        reads++;
        onRead();
        throw Object.assign(new Error("not yet visible"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      }
      return original(input);
    };
    return { reads: () => reads };
  }
  it("stops waiting for an unreadable head at the deadline and makes no further storage calls", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    await journal.claim({ assertAuthority: authority });
    const hidden = hideHead(s, () => vi.setSystemTime(Date.now() + 15_000));
    await expect(journal.claim({ assertAuthority: authority })).rejects.toBeInstanceOf(ObjectJournalConflictError);
    const reads = hidden.reads(), puts = s.calls.put;
    expect(reads).toBeGreaterThan(1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect([hidden.reads(), s.calls.put]).toEqual([reads, puts]);
  });
  it("stops a claim that waits for an unreadable head when its caller aborts", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    await journal.claim({ assertAuthority: authority });
    const hidden = hideHead(s);
    const controller = new AbortController();
    const claiming = journal.claim({ assertAuthority: authority, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("caller stopped")), 100);
    await expect(claiming).rejects.toMatchObject({ name: "AbortError" });
    const reads = hidden.reads(), puts = s.calls.put;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect([hidden.reads(), s.calls.put]).toEqual([reads, puts]);
  });
  it("does not accept a provider's 409 response as proof of conditional enforcement", async () => {
    const s = storage(),
      original = s.provider.putObjectConditional!;
    s.provider.putObjectConditional = async (input) => {
      if (s.objects.has(input.objectKey))
        throw Object.assign(new Error("conflict"), { $metadata: { httpStatusCode: 409 } });
      return original(input);
    };
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    await expect(
      journal.claim({ assertAuthority: authority }),
    ).rejects.toThrow("conflict");
    expect(s.objects.size).toBe(0);
  });
  it("retries transient segment failures and acknowledges exactly one batch", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await journal.claim({ assertAuthority: authority });
    const original = s.provider.putObjectConditional!;
    let failures = 2;
    s.provider.putObjectConditional = async (input) => {
      if (input.objectKey.includes("/objects/") && failures-- > 0)
        throw Object.assign(new Error("temporary outage"), { $metadata: { httpStatusCode: 503 } });
      return original(input);
    };
    writer = await journal.append(writer, Buffer.from("one batch"));
    expect(await journal.readRange(writer.head, 0, 100)).toEqual(Buffer.from("one batch"));
  });
  it("rejects corrupt published data and cancelled reads", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await a.claim({ assertAuthority: authority });
    writer = await a.append(writer, Buffer.from("data"));
    const data = [...s.objects].find(([, bytes]) => bytes.toString() === "data")!;
    s.objects.set(data[0], Buffer.from("oops"));
    await expect(a.readRange(writer.head, 0, 4)).rejects.toThrow("integrity");
    await expect(a.readRange(writer.head, 0, 4, AbortSignal.abort())).rejects.toThrow();
  });
  it("sheds only interactive reads under saturated object IO and never a writer", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/busy" });
    let writer = await a.claim({ assertAuthority: authority });
    writer = await a.append(writer, Buffer.from("data"));
    const get = s.provider.getObject;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    s.provider.getObject = async (input) => {
      await gate;
      return get(input);
    };
    const reader = createObjectByteJournal({
      provider: s.provider,
      prefix: "c/r/busy",
      readPriority: "interactive",
    });
    const reads = Array.from({ length: 40 }, () => reader.head());
    await expect(reader.head()).rejects.toBeInstanceOf(ObjectJournalBusyError);
    const other = createObjectByteJournal({ provider: s.provider, prefix: "c/r/writer" });
    const claimed = other.claim({ assertAuthority: authority });
    open();
    const otherWriter = await other.append(await claimed, Buffer.from("more"));
    expect(otherWriter.head.end).toBe(4);
    expect((await Promise.all(reads)).every((snapshot) => snapshot?.head.end === 4)).toBe(true);
  });
  it("releases a queued read's place when its caller aborts", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/abort" });
    let writer = await a.claim({ assertAuthority: authority });
    writer = await a.append(writer, Buffer.from("data"));
    const get = s.provider.getObject;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    s.provider.getObject = async (input) => {
      await gate;
      return get(input);
    };
    const reader = createObjectByteJournal({
      provider: s.provider,
      prefix: "c/r/abort",
      readPriority: "interactive",
    });
    const reads = Array.from({ length: 39 }, () => reader.head());
    const controller = new AbortController();
    const cancelled = reader.head(controller.signal);
    controller.abort(new Error("client_disconnected"));
    await expect(cancelled).rejects.toThrow("client_disconnected");
    const replacement = reader.head();
    open();
    expect((await Promise.all([...reads, replacement])).every((snapshot) => snapshot?.head.end === 4)).toBe(true);
  });
  it("retains a deletion tombstone and denies a subsequent claim", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await a.claim({ assertAuthority: authority });
    writer = await a.append(writer, Buffer.from("private"));
    await a.close(writer);
    await a.remove();
    expect([...s.objects.keys()]).toEqual(["c/r/log/head.json"]);
    expect((await a.head())!.head.deleted).toBe(true);
    await expect(
      a.claim({ assertAuthority: authority }),
    ).rejects.toThrow();
  });
  it("does not claim ownership when execution authority rejects", async () => {
    const s = storage(),
      a = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    await expect(
      a.claim({
        assertAuthority: async () => {
          throw new Error("revoked");
        },
      }),
    ).rejects.toThrow("revoked");
    expect(s.calls.put).toBe(0);
  });
  it("fences a pending first claim when deletion wins before journal creation", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = journal.claim({
      assertAuthority: async () => {
        enter();
        await blocked;
      },
    });
    await entered;
    await journal.remove();
    release();
    await expect(pending).rejects.toBeInstanceOf(ObjectJournalConflictError);
    expect((await journal.head())!.head.deleted).toBe(true);
    expect([...s.objects.keys()]).toEqual(["c/r/log/head.json"]);
  });
  it("rejects a compatible provider which silently ignores conditional writes", async () => {
    const s = storage();
    s.provider.putObjectConditional = async (input) => {
      const bytes = Buffer.from(input.body as Buffer);
      s.objects.set(input.objectKey, bytes);
      return { etag: "ignored-condition" };
    };
    const journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    await expect(
      journal.claim({ assertAuthority: authority }),
    ).rejects.toThrow("does not enforce conditional");
    expect(s.objects.size).toBe(0);
  });
  it("fences an active writer before cleanup and preserves the retry obligation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    let writer = await journal.claim({ assertAuthority: authority });
    writer = await journal.append(writer, Buffer.from("private"));
    await expect(journal.remove()).rejects.toThrow("cleanup_pending");
    expect((await journal.head())!.head.deleted).toBe(true);
    await expect(journal.append(writer, Buffer.from("late"))).rejects.toBeInstanceOf(
      ObjectJournalConflictError,
    );
    vi.setSystemTime(Date.now() + 30_001);
    await journal.remove();
    expect([...s.objects.keys()]).toEqual(["c/r/log/head.json"]);
  });
  it("does not publish a partial batch when a later segment fails", async () => {
    const s = storage(),
      journal = createObjectByteJournal({ provider: s.provider, prefix: "c/r/log" });
    const writer = await journal.claim({ assertAuthority: authority });
    const original = s.provider.putObjectConditional!;
    const failed = Buffer.alloc(1024 * 1024, 2);
    const key = createHash("sha256").update(failed).digest("hex");
    s.provider.putObjectConditional = (input) => {
      if (input.objectKey.endsWith(key)) throw Error("second segment failed");
      return original(input);
    };
    await expect(
      journal.append(writer, Buffer.concat([Buffer.alloc(1024 * 1024, 1), failed])),
    ).rejects.toThrow("second segment failed");
    expect((await journal.head())!.head.end).toBe(0);
  });
});
