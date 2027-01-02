import { NativeSessionDiagnostics } from "../native-runtime/native-session-diagnostics.js";
import { withS3FailureDiagnostics } from "../../storage/s3-failure.js";
import { objectLogFixture } from "./__tests__/object-log-fixture.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { Db, heartbeatRuns } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableRunLogStore } from "../run-log-store.js";
import type { StorageProvider } from "../../storage/types.js";
import {
  buildFusedWarmDeferredExecutionStart,
  createHeartbeatRunOutput,
  isNewRunLog,
  startInvokableHeartbeatExecution,
} from "./run-output.js";
import { createAgentIdentityRedactor, secretEnvironmentValues } from "../agent-identity-redaction.js";
import { formatNativeRunLogEvent } from "../native-runtime/native-run-log-export.js";
import { generateKeyPairSync } from "node:crypto";
import { reportStorageOutageWaitsTo, runInOwnStorageScope } from "../../storage/storage-unavailable.js";
import { clearAllHeartbeatRunRuntimeStatuses, getHeartbeatRunRuntimeStatus } from "../heartbeat-run-runtime-status.js";
import { createStorageWaitNotice, STORAGE_WAIT_PHASE } from "./storage-wait-notice.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));

type Run = typeof heartbeatRuns.$inferSelect;

function createMemoryProvider() {
  const objects = new Map<string, Buffer>();
  const calls = { head: 0, get: 0 };
  const provider: StorageProvider = {
    id: "s3",
    async putObject(input) {
      const chunks: Buffer[] = [];
      for await (const chunk of Readable.from(input.body)) chunks.push(Buffer.from(chunk));
      objects.set(input.objectKey, Buffer.concat(chunks));
    },
    async getObject(input) {
      calls.get++;
      const buf = objects.get(input.objectKey)!;
      return { stream: Readable.from(buf), contentLength: buf.length };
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

// The recorder persists the handle with update().set().where(); capture it the
// way the run row would carry it into a later attempt.
function createRunRowDb(row: Partial<Run>) {
  return {
    async transaction<T>(write: (tx: Db) => Promise<T>): Promise<T> { return write(this as unknown as Db); },
    update: () => ({
      set: (values: Partial<Run>) => ({
        where: async () => {
          Object.assign(row, values);
        },
      }),
    }),
  } as unknown as Db;
}

const newRunRow = {
  id: "run-1",
  companyId: "company-1",
  agentId: "agent-1",
  status: "running",
  logStore: null,
  logRef: null,
  logBytes: null,
  lastOutputSeq: 0,
  lastOutputAt: null,
} as Partial<Run>;

describe("claiming the run log during a storage outage (storage chaos ST1)", () => {
  const outage = () => withS3FailureDiagnostics("put_object", async () => {
    throw Object.assign(new Error("Injected storage outage"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
  });
  const output = (begin: () => Promise<never | { store: "s3_segments"; logRef: string }>, signal?: AbortSignal) =>
    createHeartbeatRunOutput(createRunRowDb({ ...newRunRow }), { run: newRunRow as Run, runId: "run-1", issueId: null,
      runLogStore: { begin, append: async () => 0, enqueue: async () => ({ committed: Promise.resolve(0) }), flush: async () => undefined },
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value }, secretKeys: new Set(),
      appendRunEvent: vi.fn(), getCurrentUserRedactionOptions: async () => ({ enabled: false }), signal });

  it("claims the log once the store is back instead of failing the run", async () => {
    let calls = 0;
    const begin = vi.fn(async () => (++calls < 2 ? outage() : { store: "s3_segments" as const, logRef: "company/agent/run" }));
    await output(begin).begin({ ...newRunRow } as Run);
    expect(begin).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("shows the wait as live status and writes nothing to the run while its log claim waits", async () => {
    clearAllHeartbeatRunRuntimeStatuses();
    const row = { ...newRunRow, contextSnapshot: { issueId: "issue-1" } } as Partial<Run>;
    const writes: Partial<Run>[] = [];
    const db = createRunRowDb(row);
    const update = db.update.bind(db);
    (db as { update: unknown }).update = (table: unknown) => {
      const pending = (update as (t: unknown) => { set: (v: Partial<Run>) => unknown })(table);
      return { set: (values: Partial<Run>) => { writes.push(values); return pending.set(values); } };
    };
    const appendRunEvent = vi.fn(async (_run: unknown, _event: { payload?: { reason?: string } }) => undefined);
    const authority = vi.fn(async () => undefined);
    const seen: Array<{ writes: number; events: number; phase: string | undefined; message: string | undefined }> = [];
    let calls = 0;
    const begin = vi.fn(async (input: { assertWriterAuthority?: () => Promise<void> }) => {
      const status = getHeartbeatRunRuntimeStatus("run-1", { companyId: "company-1", agentId: "agent-1" });
      seen.push({ writes: writes.length, events: appendRunEvent.mock.calls.length, phase: status?.phase, message: status?.message });
      if (++calls < 3) return outage();
      await input.assertWriterAuthority?.();
      return { store: "s3_segments" as const, logRef: "company/agent/run" };
    });
    const recorder = createHeartbeatRunOutput(db, { run: row as Run, runId: "run-1", issueId: "issue-1",
      runLogStore: { begin, append: async () => 0, enqueue: async () => ({ committed: Promise.resolve(0) }), flush: async () => undefined },
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value }, secretKeys: new Set(),
      appendRunEvent: appendRunEvent as never, getCurrentUserRedactionOptions: async () => ({ enabled: false }),
      assertWriterAuthority: authority });
    await runInOwnStorageScope(async () => {
      reportStorageOutageWaitsTo(createStorageWaitNotice({ run: row as Run, appendRunEvent: appendRunEvent as never }));
      await recorder.begin(row as Run);
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(begin).toHaveBeenCalledTimes(3);
    expect(authority).toHaveBeenCalledTimes(1);
    expect(seen.slice(1)).toEqual([
      expect.objectContaining({ writes: 0, events: 0, phase: STORAGE_WAIT_PHASE, message: expect.stringContaining("before starting the run log") }),
      expect.objectContaining({ writes: 0, events: 0, phase: STORAGE_WAIT_PHASE }),
    ]);
    expect(writes).toEqual([expect.objectContaining({ logStore: "s3_segments", logRef: "company/agent/run" })]);
    expect(appendRunEvent).toHaveBeenCalledTimes(1);
    expect(appendRunEvent).toHaveBeenCalledWith(row, expect.objectContaining({ eventType: "lifecycle",
      message: expect.stringMatching(/^Waited \d+s for file storage before starting the run log\.$/),
      payload: expect.objectContaining({ reason: "storage_outage_wait", recovered: true }) }));
    expect(getHeartbeatRunRuntimeStatus("run-1", { companyId: "company-1", agentId: "agent-1" })?.phase).toBe("run_activity");
  }, 30_000);

  it("stops waiting as soon as the run is stopped", async () => {
    const stop = new AbortController();
    const begin = vi.fn(async () => outage());
    setTimeout(() => stop.abort(new Error("Stopped by a user")), 100);
    const startedAt = Date.now();
    await expect(output(begin, stop.signal).begin({ ...newRunRow } as Run)).rejects.toBeTruthy();
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  }, 30_000);
});

async function beginAttempt(store: ReturnType<typeof createDurableRunLogStore>, row: Partial<Run>) {
  const output = createHeartbeatRunOutput(createRunRowDb(row), {
    run: row as Run,
    runId: row.id!,
    issueId: null,
    runLogStore: store,
    identityRedactor: { chunk: (_stream, chunk) => chunk, redact: (value) => value },
    secretKeys: new Set(),
    appendRunEvent: vi.fn(),
    getCurrentUserRedactionOptions: async () => ({ enabled: false }),
  });
  const { onLog } = await output.begin({ ...row } as Run);
  return { output, onLog };
}

let baseDir: string;
beforeEach(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "run-output-test-"));
});
afterEach(async () => {
  await fs.rm(baseDir, { recursive: true, force: true });
});

describe("heartbeat run output log recovery", () => {
  it("keeps active diagnostic identity and current-user redaction while idle retention stays content-free", async () => {
    const row = { ...newRunRow }, store = objectLogFixture(), idle = vi.fn();
    const owner = { companyId: row.companyId!, runId: row.id!, sessionScope: "synthetic-session" };
    const events = vi.fn(async () => undefined);
    const output = createHeartbeatRunOutput(createRunRowDb(row), { run: row as Run, runId: row.id!, issueId: null,
      runLogStore: store, identityRedactor: createAgentIdentityRedactor("SYNTHETIC_PRIVATE_KEY"), secretKeys: new Set(), appendRunEvent: events,
      getCurrentUserRedactionOptions: async () => ({ enabled: true, userNames: ["synthetic-user"], homeDirs: ["/home/synthetic-user"] }) });
    const handlers = await output.begin(row as Run);
    const channel = new NativeSessionDiagnostics(owner, owner, idle, vi.fn());
    const lease = channel.activate(owner, handlers.onLog);
    const text = "diagnostic SYNTHETIC_PRIVATE_KEY /home/synthetic-user/data synthetic-user\n";
    channel.record(text);
    lease.retire();
    const summary = await store.finalize(output.handle!);
    const before = await store.read(output.handle!, { limitBytes: 65536 });
    expect(summary.bytes).toBe(Buffer.byteLength(before.content));
    expect(before.content).toContain("diagnostic");
    for (const value of ["SYNTHETIC_PRIVATE_KEY", "synthetic-user"]) expect(before.content).not.toContain(value);
    channel.record(text);
    expect(idle).toHaveBeenCalledWith(owner, "session_diagnostic");
    expect(JSON.stringify(idle.mock.calls)).not.toContain("synthetic-user");
    expect(JSON.stringify(idle.mock.calls)).not.toContain("SYNTHETIC_PRIVATE_KEY");
    expect((await store.read(output.handle!, { limitBytes: 65536 })).content).toBe(before.content);
    expect(events).not.toHaveBeenCalled();
  });

  it.each(["enqueue", "progress", "export"] as const)("still warns for a genuine %s failure", async phase => {
    const row = { ...newRunRow }, events = vi.fn(async () => undefined);
    const base = createRunRowDb(row);
    const db = { ...base,
      select: () => { throw new Error("synthetic canonical-source read failure"); },
      update: () => ({ set: (values: Partial<Run>) => ({ where: async () => {
        if (phase === "progress" && values.lastOutputSeq !== undefined) throw new Error("synthetic progress write failure");
        Object.assign(row, values);
      } }) }),
    } as unknown as Db;
    const output = createHeartbeatRunOutput(db, { run: row as Run, runId: row.id!, issueId: null,
      runLogStore: { begin: async () => ({ store: "s3_segments", logRef: "synthetic-company/agent/run" }),
        append: async () => 10, enqueue: async () => {
          if (phase === "enqueue") throw new Error("synthetic object admission failure");
          return { committed: Promise.resolve(10) };
        }, flush: async () => undefined },
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value }, secretKeys: new Set(),
      appendRunEvent: events, getCurrentUserRedactionOptions: async () => ({ enabled: false }) });
    const handlers = await output.begin(row as Run);
    if (phase === "export") await handlers.onPersistedNativeLog!(1, "synthetic canonical source");
    else {
      const owner = { companyId: row.companyId!, runId: row.id!, sessionScope: "synthetic-session" };
      const channel = new NativeSessionDiagnostics(owner, owner, vi.fn(), vi.fn());
      const lease = channel.activate(owner, handlers.onLog);
      channel.record("accepted active diagnostic");
      lease.retire();
    }
    await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({ id: row.id, companyId: row.companyId }),
      expect.objectContaining({ level: "warn", payload: { reason: "object_log_persistence_failed" } })));
  });

  it("treats only a run row with no recorded log or output as new", () => {
    expect(isNewRunLog({ logStore: null, logRef: null, logBytes: null, lastOutputSeq: 0 })).toBe(
      true,
    );
    expect(
      isNewRunLog({
        logStore: "local_file",
        logRef: "c/a/r.ndjson",
        logBytes: null,
        lastOutputSeq: 0,
      }),
    ).toBe(false);
    expect(
      isNewRunLog({ logStore: null, logRef: "c/a/r.ndjson", logBytes: null, lastOutputSeq: 0 }),
    ).toBe(false);
    expect(isNewRunLog({ logStore: null, logRef: null, logBytes: null, lastOutputSeq: 3 })).toBe(
      false,
    );
    expect(isNewRunLog({ logStore: null, logRef: null, logBytes: 120, lastOutputSeq: 0 })).toBe(
      false,
    );
  });

  it("makes no remote log recovery request for a new run", async () => {
    const { provider, calls } = createMemoryProvider();
    const store = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const row = { ...newRunRow };
    const { onLog } = await beginAttempt(store, row);
    await onLog("stdout", "hello\n");
    expect(calls).toEqual({ head: 0, get: 0 });
    expect(row.logRef).toBe(path.join("company-1", "agent-1", "run-1.ndjson"));
  });

  it("restores an existing attempt's durable log after local state is lost", async () => {
    const { provider, objects, calls } = createMemoryProvider();
    const row = { ...newRunRow };
    const firstStore = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const first = await beginAttempt(firstStore, row);
    await first.onLog("stdout", "attempt one\n");
    await firstStore.finalize(first.output.handle!);
    expect(calls).toEqual({ head: 0, get: 0 });

    // Process restart on a new pod: local logs and in-memory state are gone,
    // but the run row still records the earlier attempt's log.
    await fs.rm(baseDir, { recursive: true, force: true });
    const restartedStore = createDurableRunLogStore({ basePath: baseDir, s3: { provider } });
    const second = await beginAttempt(restartedStore, row);
    expect(calls).toEqual({ head: 1, get: 1 });
    await second.onLog("stdout", "attempt two\n");
    await restartedStore.finalize(second.output.handle!);

    const lines = objects
      .get(row.logRef!)!
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.chunk)).toEqual(["attempt one\n", "attempt two\n"]);
    expect(lines.map((line) => line.seq)).toEqual([1, 2]);
  });
});

describe("object-backed diagnostic recording", () => {
  it.each(["legacy", "native"])("applies identity redaction before S3 admission when output begins in %s mode", async (runtimeMode) => {
    const privateKeyPem = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const row = { ...newRunRow, runtimeMode } as Run;
    const db = createRunRowDb(row) as Db & { select: () => unknown };
    db.select = (() => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
    })) as typeof db.select;
    const chunks: string[] = [];
    const output = createHeartbeatRunOutput(db, {
      run: row,
      runId: row.id,
      issueId: null,
      secretKeys: new Set(),
      identityRedactor: createAgentIdentityRedactor(privateKeyPem),
      runLogStore: {
        begin: async () => ({
          store: "s3_segments",
          logRef: "company/agent/run",
          initialSourceCursor: 0,
        }),
        append: async () => 0,
        enqueue: async (_handle, event) => {
          chunks.push(event.chunk);
          return { committed: Promise.resolve(100) };
        },
        flush: async () => undefined,
      },
      appendRunEvent: vi.fn(),
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    });
    const handlers = await output.begin(row);
    await handlers.onPersistedNativeLog!(
      1,
      formatNativeRunLogEvent({
        schema: "paperclip.prp.event.v1",
        schemaVersion: 1,
        runId: row.id,
        sourceEventId: "source:1",
        sourceInstanceId: "source",
        sourceKind: "runner",
        sourceSeq: 1,
        normalizedSessionId: "session",
        eventType: "harness.diagnostic",
        priority: 1,
        emittedAt: new Date().toISOString(),
        payload: { text: privateKeyPem },
      }),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).not.toContain(privateKeyPem.split("\n")[1]!);
    expect(chunks[0]).toContain("REDACTED");
  });
  it("admits a burst without serial network waits, publishes after receipts, and coalesces progress", async () => {
    const { publishLiveEvent } = await import("../live-events.js");
    vi.mocked(publishLiveEvent).mockClear();
    const row = { ...newRunRow };
    const writes: Array<Partial<Run>> = [];
    const db = {
      async transaction<T>(write: (tx: Db) => Promise<T>): Promise<T> { return write(this as unknown as Db); },
      update: () => ({
        set: (values: Partial<Run>) => ({
          where: async () => {
            writes.push(values);
            Object.assign(row, values);
          },
        }),
      }),
    } as unknown as Db;
    const commit: Array<() => void> = [];
    const recorder = createHeartbeatRunOutput(db, {
      run: row as Run,
      runId: row.id!,
      issueId: null,
      runLogStore: {
        begin: async () => ({
          store: "s3_segments",
          logRef: "company/agent/run",
          initialBytes: 0,
          initialSequence: 10,
        }),
        append: () => new Promise<number>((resolve) => commit.push(() => resolve(100))),
      },
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: (value) => value },
      secretKeys: new Set(),
      appendRunEvent: vi.fn(),
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    });
    const { onLog } = await recorder.begin(row as Run);
    for (let i = 0; i < 100; i++) await onLog("stdout", `line ${i}\n`);
    expect(commit).toHaveLength(100);
    expect(publishLiveEvent).not.toHaveBeenCalled();
    for (const resolve of commit) resolve();
    await vi.waitFor(() =>
      expect(
        vi
          .mocked(publishLiveEvent)
          .mock.calls.filter(([event]) => event.type === "heartbeat.run.log"),
      ).toHaveLength(100),
    );
    await recorder.flushOutputProgress({ force: true });
    expect(row.lastOutputSeq).toBe(110);
    expect(row.lastOutputBytes).toBe(10000);
    expect(writes.filter((write) => write.lastOutputSeq !== undefined)).toHaveLength(2);
  });

  it.each(["succeeds", "fails"] as const)("holds the log's finalization until a reattach's deferred re-verification %s", async (outcome) => {
    const row = { ...newRunRow, runtimeMode: "native", logStore: "s3_segments", logRef: "company/agent/run", lastOutputSeq: 4 } as Run;
    const db = createRunRowDb(row);
    let releaseRead!: () => void;
    const read = vi.fn(async () => {
      await new Promise<void>(resolve => { releaseRead = resolve; });
      if (outcome === "fails") throw new Error("object store read failed");
      return { content: "", nextOffset: 0, eof: true };
    });
    const appendRunEvent = vi.fn(async (_run: unknown, _event: { payload?: { reason?: string } }) => undefined);
    const output = createHeartbeatRunOutput(db, {
      run: row, runId: row.id, issueId: null, secretKeys: new Set(),
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value },
      runLogStore: {
        begin: async () => ({ store: "s3_segments", logRef: "company/agent/run", initialBytes: 4_000_000, initialSequence: 4,
          initialSourceCursor: 900 }),
        append: async () => 0, enqueue: async () => ({ committed: Promise.resolve(0) }), flush: async () => undefined,
        read: read as never,
      },
      appendRunEvent: appendRunEvent as never, getCurrentUserRedactionOptions: async () => ({ enabled: false }),
      deferNativeLogRecovery: true,
    });
    await output.begin(row);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    let settled = false;
    const settling = output.settleDeferredLogRecovery().then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    releaseRead();
    await settling;
    expect(settled).toBe(true);
    if (outcome === "fails") expect(appendRunEvent.mock.calls.some(([, event]) => event.payload?.reason === "object_log_persistence_failed")).toBe(true);
  });

  it("settles at once when no log re-verification was deferred", async () => {
    const row = { ...newRunRow } as Run;
    const output = createHeartbeatRunOutput(createRunRowDb(row), {
      run: row, runId: row.id, issueId: null, secretKeys: new Set(),
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value },
      runLogStore: { begin: async () => ({ store: "local_file", logRef: "run.ndjson" }), append: async () => 0 } as never,
      appendRunEvent: vi.fn(async () => undefined) as never, getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    });
    await expect(output.settleDeferredLogRecovery()).resolves.toBeUndefined();
  });

  it.each([false, true])("lets a reattach start before its existing log is re-verified (deferred %s)", async (deferNativeLogRecovery) => {
    const row = { ...newRunRow, runtimeMode: "native", logStore: "s3_segments", logRef: "company/agent/run", lastOutputSeq: 4 } as Run;
    const db = createRunRowDb(row);
    let releaseRead!: () => void;
    const readStarted = vi.fn();
    const read = vi.fn(async () => {
      readStarted();
      await new Promise<void>(resolve => { releaseRead = resolve; });
      return { content: "", nextOffset: 0, eof: true };
    });
    const output = createHeartbeatRunOutput(db, {
      run: row, runId: row.id, issueId: null, secretKeys: new Set(),
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: value => value },
      runLogStore: {
        begin: async () => ({ store: "s3_segments", logRef: "company/agent/run", initialBytes: 4_000_000, initialSequence: 4,
          initialSourceCursor: 900 }),
        append: async () => 0, enqueue: async () => ({ committed: Promise.resolve(0) }), flush: async () => undefined,
        read: read as never,
      },
      appendRunEvent: vi.fn(async () => undefined) as never, getCurrentUserRedactionOptions: async () => ({ enabled: false }),
      deferNativeLogRecovery,
    });
    let begun = false;
    const beginning = output.begin(row).then(() => { begun = true; });
    await vi.waitFor(() => expect(readStarted).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(begun).toBe(deferNativeLogRecovery);
    releaseRead();
    await beginning.catch(() => undefined);
  });
});

describe("secret-bound environment values in local run output", () => {
  it("masks resolved secret values in the stored log, excerpt, live event, and adapter events", async () => {
    const { publishLiveEvent } = await import("../live-events.js");
    vi.mocked(publishLiveEvent).mockClear();
    const secret = "sk_test_synthetic_local_0123456789";
    const shortSecret = "pin42";
    const plain = "https://plain.example.test/api";
    const env = { STRIPE_KEY: secret, SHORT_PIN: shortSecret, PLAIN_URL: plain };
    const secretKeys = new Set(["STRIPE_KEY", "SHORT_PIN"]);
    const row = { ...newRunRow };
    const chunks: string[] = [];
    const events = vi.fn(async (_run: unknown, _event: { payload?: Record<string, unknown> }) => undefined);
    const output = createHeartbeatRunOutput(createRunRowDb(row), {
      run: row as Run,
      runId: row.id!,
      issueId: null,
      runLogStore: {
        begin: async () => ({ store: "local_file", logRef: "company/agent/run.ndjson" }),
        append: async (_handle, event) => {
          chunks.push(event.chunk);
          return Buffer.byteLength(event.chunk);
        },
        enqueue: undefined,
        flush: async () => undefined,
      },
      identityRedactor: createAgentIdentityRedactor(undefined, secretEnvironmentValues(env, secretKeys)),
      secretKeys,
      appendRunEvent: events as never,
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    });
    const handlers = await output.begin(row as Run);
    await handlers.onLog("stdout", `STRIPE_KEY=${secret.slice(0, 12)}`);
    await handlers.onLog("stdout", `${secret.slice(12)}\nSHORT_PIN=${shortSecret}\nPLAIN_URL=${plain}\n`);
    await handlers.onAdapterEvent({ eventType: "tool.output", stream: "stdout", level: "info", message: `echo ${secret}`,
      payload: { output: `${secret}\n` } });
    await handlers.onAdapterMeta({ adapterType: "process", command: "synthetic", commandArgs: ["--token", secret],
      env: { ...env } } as never);
    const stored = chunks.join("");
    expect(stored).toBe(`STRIPE_KEY=***REDACTED***\nSHORT_PIN=${shortSecret}\nPLAIN_URL=${plain}\n`);
    expect(output.stdoutExcerpt).not.toContain(secret.slice(12));
    expect(JSON.stringify(vi.mocked(publishLiveEvent).mock.calls)).not.toContain(secret.slice(12));
    const persistedEvents = JSON.stringify(events.mock.calls.map(([, event]) => event));
    expect(persistedEvents).not.toContain(secret);
    expect(persistedEvents).toContain("***REDACTED***");
    expect(persistedEvents).toContain(plain);
  });

  it("batches redacted adapter events through appendRunEventBatch and falls back when unavailable", async () => {
    const secret = "sk_live_synthetic_batch_secret_987654321";
    const row = { ...newRunRow };
    const appendRunEvent = vi.fn(async () => undefined);
    const appendRunEventBatch = vi.fn(async () => undefined);
    const baseInput = {
      run: row as Run,
      runId: row.id!,
      issueId: null,
      runLogStore: {
        begin: async () => ({ store: "local_file" as const, logRef: "company/agent/run.ndjson" }),
        append: async () => 0,
        enqueue: undefined,
        flush: async () => undefined,
      },
      identityRedactor: createAgentIdentityRedactor(undefined, [secret]),
      secretKeys: new Set<string>(),
      appendRunEvent: appendRunEvent as never,
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    };

    const batchedOutput = createHeartbeatRunOutput(createRunRowDb(row), {
      ...baseInput,
      appendRunEventBatch: appendRunEventBatch as never,
    });
    const batchedHandlers = await batchedOutput.begin(row as Run);
    await batchedHandlers.onAdapterEventBatch([
      { eventType: "   ", message: "ignored" },
      { eventType: "run.performance.span", stream: "system", level: "info", message: `span ${secret}`, payload: { span: "a", secret } },
      { eventType: "run.performance.span", stream: "system", level: "info", message: "span b", payload: { span: "b" } },
    ]);
    expect(appendRunEventBatch).toHaveBeenCalledTimes(1);
    expect(appendRunEvent).not.toHaveBeenCalled();
    const [, batch] = appendRunEventBatch.mock.calls[0] as unknown as [Run, Array<{ message?: string; payload?: Record<string, unknown> }>];
    expect(batch).toHaveLength(2);
    expect(batch[0]?.message).toBe("span ***REDACTED***");
    expect(batch[0]?.payload).toEqual({ span: "a", secret: "***REDACTED***" });
    expect(batch[1]?.payload).toEqual({ span: "b" });

    const fallbackOutput = createHeartbeatRunOutput(createRunRowDb(row), baseInput);
    const fallbackHandlers = await fallbackOutput.begin(row as Run);
    await fallbackHandlers.onAdapterEventBatch([
      { eventType: "run.performance.span", message: "one" },
      { eventType: "run.performance.span", message: "two" },
    ]);
    expect(appendRunEvent).toHaveBeenCalledTimes(2);
  });

  it("preserves prior logStore/logRef on aborted resumed runs while restoring null on aborted brand-new runs", async () => {
    const existingLogRow: Partial<Run> = {
      ...newRunRow,
      id: "run-resumed",
      logStore: "local_file",
      logRef: "company-1/agent-1/run-resumed.ndjson",
      logBytes: 512,
      logSha256: "abc123",
      lastOutputSeq: 4,
    };
    const updatePayloads: Array<Record<string, unknown>> = [];
    const resumedDb = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              // Simulate heartbeatRuns update succeeding while agents update returns [] (paused)
              if ("startedAt" in values) {
                updatePayloads.push(values);
                return [{ ...existingLogRow, startedAt: values.startedAt as Date }];
              }
              return [];
            },
          }),
        }),
      }),
    } as unknown as Db;

    const prepareLogHandleSpy = vi.fn(async () => ({
      logStore: "local_file" as const,
      logRef: "company-1/agent-1/overwritten.ndjson",
      storeIsS3: false,
    }));
    const finalizeAbortSpy = vi.fn(async () => {});

    const resumedOutcome = await startInvokableHeartbeatExecution(resumedDb, {
      run: existingLogRow as Run,
      agent: {
        id: "agent-1",
        adapterType: "paperclip_runner",
        status: "idle",
        lifecycleState: "ready",
      } as never,
      startedAt: new Date("2099-01-01T00:00:00.000Z"),
      sessionIdBefore: null,
      context: {},
      nonInvokableStatuses: new Set(["paused", "terminated", "pending_approval"]),
      runOutput: { prepareLogHandle: prepareLogHandleSpy, handle: null },
      finalizeLogHandleOnAbort: finalizeAbortSpy,
      timeExecutionStart: (work) => work(),
    });

    expect(resumedOutcome.runningAgent).toBeNull();
    expect(resumedOutcome.handlePersistedOnRun).toBe(false);
    expect(prepareLogHandleSpy).not.toHaveBeenCalled();
    expect(finalizeAbortSpy).not.toHaveBeenCalled();
    expect(resumedOutcome.run.logStore).toBe("local_file");
    expect(resumedOutcome.run.logRef).toBe("company-1/agent-1/run-resumed.ndjson");
    expect(resumedOutcome.run.logBytes).toBe(512);
    expect(resumedOutcome.run.logSha256).toBe("abc123");

    // Brand-new run where heartbeatRuns SQL raced before agents became paused: restores null
    const freshRow: Partial<Run> = { ...newRunRow, id: "run-fresh-race" };
    let runWrites = 0;
    const freshRaceDb = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if ("startedAt" in values) {
                runWrites += 1;
                return [{ ...freshRow, logStore: "local_file", logRef: "company-1/agent-1/raced.ndjson" }];
              }
              if ("logStore" in values) {
                runWrites += 1;
                return [{ ...freshRow, logStore: values.logStore as null, logRef: values.logRef as null }];
              }
              return [];
            },
          }),
        }),
      }),
    } as unknown as Db;

    const fakeHandle = { store: "local_file" as const, logRef: "company-1/agent-1/raced.ndjson" };
    const runOutputObj: {
      prepareLogHandle: () => Promise<{ logStore: "local_file"; logRef: string; storeIsS3: boolean }>;
      handle: typeof fakeHandle | null;
    } = {
      handle: null,
      prepareLogHandle: async () => {
        runOutputObj.handle = fakeHandle;
        return { logStore: "local_file", logRef: fakeHandle.logRef, storeIsS3: false };
      },
    };
    const freshOutcome = await startInvokableHeartbeatExecution(freshRaceDb, {
      run: freshRow as Run,
      agent: {
        id: "agent-1",
        adapterType: "paperclip_runner",
        status: "idle",
        lifecycleState: "ready",
      } as never,
      startedAt: new Date("2099-01-01T00:00:00.000Z"),
      sessionIdBefore: null,
      context: {},
      nonInvokableStatuses: new Set(["paused", "terminated", "pending_approval"]),
      runOutput: runOutputObj,
      finalizeLogHandleOnAbort: finalizeAbortSpy,
      timeExecutionStart: (work) => work(),
    });

    expect(freshOutcome.runningAgent).toBeNull();
    expect(finalizeAbortSpy).toHaveBeenCalledOnce();
    expect(runWrites).toBe(2);
    expect(freshOutcome.run.logStore).toBeNull();
    expect(freshOutcome.run.logRef).toBeNull();
  });

  it("publishes fused run start without extra DB writes and falls back cleanly on paused agent without emitting run started", async () => {
    let currentRun = { ...newRunRow, id: "run-fused-1" } as Run;
    const publishedStarted = vi.fn(async () => undefined);
    const appendStarted = vi.fn(async () => undefined);
    const abortNotInvokable = vi.fn(async () => undefined);
    const finalizeAbort = vi.fn(async () => undefined);
    const settledOutputs: unknown[] = [];
    const fakeOutputHandle = { store: "local_file" as const, logRef: "co-1/ag-1/run-fused-1.ndjson" };
    const fakeRunOutput = {
      handle: fakeOutputHandle,
      begin: vi.fn(async () => ({ onLog: vi.fn() })),
    } as never;
    const startedAt = new Date("2099-01-01T00:00:00.000Z");
    const committedAt = new Date("2099-01-01T00:00:01.000Z");

    const fusedStarter = buildFusedWarmDeferredExecutionStart({} as Db, {
      getRun: () => currentRun,
      setRun: (next) => {
        currentRun = next;
      },
      agent: {
        id: "agent-1",
        companyId: "company-1",
        adapterType: "paperclip_runner",
        status: "idle",
        lifecycleState: "ready",
      } as never,
      startedAt,
      sessionIdBefore: "sess-prev",
      getContextSnapshot: () => ({ issueId: "iss-1" }),
      fusedPreparedLogPatch: {
        logStore: "local_file",
        logRef: fakeOutputHandle.logRef,
        storeIsS3: false,
      },
      nonInvokableStatuses: new Set(["paused", "terminated", "pending_approval"]),
      runOutput: fakeRunOutput,
      finalizeLogHandleOnAbort: finalizeAbort,
      timeExecutionStart: (work) => work(),
      timeRunOutput: (work) => work(),
      ensureWorkspaceValidatedOnce: async () => undefined,
      appendRunStartedEvent: appendStarted,
      publishPersistedRunStartedEvent: publishedStarted,
      setSettledOutput: (output) => {
        settledOutputs.push(output);
      },
      abortOnNotInvokable: abortNotInvokable,
    });

    await fusedStarter.onFusedCommit({
      startedEventSeq: 1,
      committedAt,
      persistedContextSnapshot: { issueId: "iss-1" },
    });
    expect(currentRun.logRef).toBe(fakeOutputHandle.logRef);
    expect(currentRun.nextEventSeq).toBe(2);
    expect(publishedStarted).toHaveBeenCalledOnce();
    expect(appendStarted).not.toHaveBeenCalled();
    expect(settledOutputs).toHaveLength(1);

    // Paused fallback path: ensureFallbackStarted aborts without emitting run started or calling runOutput.begin
    let pausedRun = { ...newRunRow, id: "run-fused-paused" } as Run;
    const pausedDb = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => ("startedAt" in values ? [pausedRun] : []),
          }),
        }),
      }),
    } as unknown as Db;
    const pausedStarter = buildFusedWarmDeferredExecutionStart(pausedDb, {
      getRun: () => pausedRun,
      setRun: (next) => {
        pausedRun = next;
      },
      agent: {
        id: "agent-1",
        companyId: "company-1",
        adapterType: "paperclip_runner",
        status: "idle",
        lifecycleState: "ready",
      } as never,
      startedAt,
      sessionIdBefore: null,
      getContextSnapshot: () => ({}),
      fusedPreparedLogPatch: {
        logStore: "local_file",
        logRef: "co-1/ag-1/run-fused-paused.ndjson",
        storeIsS3: false,
      },
      nonInvokableStatuses: new Set(["paused", "terminated", "pending_approval"]),
      runOutput: fakeRunOutput,
      finalizeLogHandleOnAbort: finalizeAbort,
      timeExecutionStart: (work) => work(),
      timeRunOutput: (work) => work(),
      ensureWorkspaceValidatedOnce: async () => undefined,
      appendRunStartedEvent: appendStarted,
      publishPersistedRunStartedEvent: publishedStarted,
      setSettledOutput: (output) => {
        settledOutputs.push(output);
      },
      abortOnNotInvokable: abortNotInvokable,
    });
    expect(await pausedStarter.ensureFallbackStarted()).toBe(false);
    expect(finalizeAbort).toHaveBeenCalledOnce();
    expect(abortNotInvokable).toHaveBeenCalledOnce();
    expect(appendStarted).not.toHaveBeenCalled();
    expect(pausedRun.logRef).toBeNull();
  });
});

describe("run output chunk compaction boundaries", () => {
  it("keeps a full 64 KiB JSONL stream intact across PEM prefix carry and redaction growth", async () => {
    const privateKeyPem = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const row = { ...newRunRow };
    const chunks: string[] = [];
    const output = createHeartbeatRunOutput(createRunRowDb(row), {
      run: row as Run,
      runId: row.id!,
      issueId: null,
      runLogStore: {
        begin: async () => ({ store: "local_file", logRef: "company/agent/run.ndjson" }),
        append: async (_handle, event) => {
          chunks.push(event.chunk);
          return Buffer.byteLength(event.chunk);
        },
        enqueue: undefined,
        flush: async () => undefined,
      },
      identityRedactor: createAgentIdentityRedactor(privateKeyPem),
      secretKeys: new Set(),
      appendRunEvent: vi.fn(),
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    });
    const handlers = await output.begin(row as Run);
    const prefix = '{"type":"item.completed","item":{"aggregated_output":"';
    const suffix = '","token":"a","exit_code":0,"status":"completed"}}\n';
    const firstBody = `${"a".repeat(64 * 1024 - prefix.length - 1)}-`;
    const read1 = `${prefix}${firstBody}`;
    const secondBody = "b".repeat(64 * 1024 - suffix.length);
    const read2 = `${secondBody}${suffix}`;
    expect(read1).toHaveLength(64 * 1024);
    expect(read2).toHaveLength(64 * 1024);

    await handlers.onLog("stdout", read1);
    await handlers.onLog("stdout", read2);

    const stored = chunks.join("");
    expect(stored).not.toContain("[paperclip truncated");
    const lines = stored.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as {
      item: { aggregated_output: string; token: string };
    };
    expect(parsed.item.aggregated_output).toBe(firstBody + secondBody);
    expect(parsed.item.token).toBe("***REDACTED***");
  });

  it("still compacts a single chunk that exceeds 64 KiB before redaction", async () => {
    const row = { ...newRunRow };
    const chunks: string[] = [];
    const output = createHeartbeatRunOutput(createRunRowDb(row), {
      run: row as Run,
      runId: row.id!,
      issueId: null,
      runLogStore: {
        begin: async () => ({ store: "local_file", logRef: "company/agent/run.ndjson" }),
        append: async (_handle, event) => {
          chunks.push(event.chunk);
          return Buffer.byteLength(event.chunk);
        },
        enqueue: undefined,
        flush: async () => undefined,
      },
      identityRedactor: { chunk: (_stream, chunk) => chunk, redact: (value) => value },
      secretKeys: new Set(),
      appendRunEvent: vi.fn(),
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    });
    const handlers = await output.begin(row as Run);
    await handlers.onLog("stdout", "x".repeat(64 * 1024 + 1024));

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("[paperclip truncated run log chunk: omitted ");
    expect(chunks[0]!.length).toBeLessThan(64 * 1024);
  });
});
