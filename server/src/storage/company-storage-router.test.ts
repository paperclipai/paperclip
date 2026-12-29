import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { persistDurableInstructionBundle } from "../services/native-runtime/runtime-instruction-bundle-storage.js";
import { createObjectByteJournal } from "../services/object-byte-journal.js";
import { createObjectRunLogStore } from "../services/object-run-log-store.js";
import { createDurableRunLogStore } from "../services/run-log-store.js";
import { createCompanyStorageRouter } from "./company-storage-router.js";
import { createS3StorageProvider } from "./s3-provider.js";
import { createStorageService } from "./service.js";
import type { StorageProvider } from "./types.js";

function createMemoryStorageProvider(
  id: "local_disk" | "s3" | "azure_blob",
  options: { failPuts?: boolean; namespace?: string } = {},
): StorageProvider & { objects: Map<string, { bytes: Buffer; contentType: string; etag: string }> } {
  const objects = new Map<string, { bytes: Buffer; contentType: string; etag: string }>();
  const readBytes = async (body: Buffer | Readable): Promise<Buffer> => {
    if (Buffer.isBuffer(body)) return Buffer.from(body);
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };
  return {
    id,
    objects,
    immutableObjectNamespace: options.namespace ?? `${id}-ns`,
    async putObject(input) {
      if (options.failPuts) {
        throw new Error(`${id} bucket unreachable`);
      }
      const bytes = await readBytes(input.body);
      const etag = `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
      objects.set(input.objectKey, { bytes, contentType: input.contentType, etag });
      return { integrity: "server_verified_md5" };
    },
    async putObjectConditional(input) {
      if (options.failPuts) {
        throw new Error(`${id} bucket unreachable`);
      }
      const existing = objects.get(input.objectKey);
      if (input.ifNoneMatch === "*" && existing) {
        throw Object.assign(new Error("PreconditionFailed"), {
          name: "PreconditionFailed",
          $metadata: { httpStatusCode: 412 },
        });
      }
      if (input.ifMatch && existing?.etag !== input.ifMatch) {
        throw Object.assign(new Error("PreconditionFailed"), {
          name: "PreconditionFailed",
          $metadata: { httpStatusCode: 412 },
        });
      }
      const bytes = await readBytes(input.body);
      const etag = `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}-${objects.size}"`;
      objects.set(input.objectKey, { bytes, contentType: input.contentType, etag });
      return { etag };
    },
    async getObject(input) {
      const entry = objects.get(input.objectKey);
      if (!entry) {
        const err = Object.assign(new Error("Object not found"), { status: 404, name: "NoSuchKey" });
        throw err;
      }
      const slice = input.range
        ? entry.bytes.subarray(input.range.start, input.range.end + 1)
        : entry.bytes;
      return {
        stream: Readable.from(slice),
        contentType: entry.contentType,
        contentLength: slice.length,
        etag: entry.etag,
      };
    },
    async headObject(input) {
      const entry = objects.get(input.objectKey);
      if (!entry) return { exists: false };
      return {
        exists: true,
        contentType: entry.contentType,
        contentLength: entry.bytes.length,
        etag: entry.etag,
      };
    },
    async deleteObject(input) {
      objects.delete(input.objectKey);
    },
    async listObjects(input) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(input.prefix)).sort();
      return { keys };
    },
  };
}

async function readStream(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("createCompanyStorageRouter", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const companyA = "11111111-1111-4111-8111-111111111111";
  const companyB = "22222222-2222-4222-8222-222222222222";

  it("performs 0 backend lookups when enableByocStorage is false, and caches negative lookups (0 DB queries on hot path)", async () => {
    const defaultProvider = createMemoryStorageProvider("s3");
    const companyAProvider = createMemoryStorageProvider("azure_blob");
    let enabled = false;
    const loadCompanyBackend = vi.fn(async (companyId: string) => {
      if (companyId === companyA) {
        return { provider: companyAProvider, fallbackReadDefault: true };
      }
      return null;
    });

    const router = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultProvider),
      isByocStorageEnabled: async () => enabled,
      loadCompanyBackend,
    });

    // Flag OFF -> 0 calls to loadCompanyBackend, goes straight to default storage
    await router.putFile({
      companyId: companyA,
      namespace: "attachments",
      originalFilename: "off.txt",
      contentType: "text/plain",
      body: Buffer.from("stored-on-default"),
    });
    expect(loadCompanyBackend).not.toHaveBeenCalled();
    expect(defaultProvider.objects.size).toBe(1);
    expect(companyAProvider.objects.size).toBe(0);

    // Flag ON -> company B has no custom backend; first call loads once, subsequent calls do 0 DB queries!
    enabled = true;
    await router.putFile({
      companyId: companyB,
      namespace: "attachments",
      originalFilename: "b1.txt",
      contentType: "text/plain",
      body: Buffer.from("b1"),
    });
    await router.putFile({
      companyId: companyB,
      namespace: "skills",
      originalFilename: "b2.tar.gz",
      contentType: "application/gzip",
      body: Buffer.from("b2"),
    });
    expect(loadCompanyBackend).toHaveBeenCalledTimes(1);
    expect(loadCompanyBackend).toHaveBeenCalledWith(companyB);
  });

  it("isolates company A writes/reads to its BYO provider with zero writes to default storage, enforces cross-company 403, and supports historical read-only fallback", async () => {
    const defaultProvider = createMemoryStorageProvider("s3");
    const defaultService = createStorageService(defaultProvider);
    const companyAProvider = createMemoryStorageProvider("azure_blob");
    let fallbackReadDefault = true;

    // Seed a historical object for company A in default storage prior to BYO activation
    const historical = await defaultService.putFile({
      companyId: companyA,
      namespace: "artifacts",
      originalFilename: "legacy.md",
      contentType: "text/markdown",
      body: Buffer.from("# Historical Artifact"),
    });
    expect(defaultProvider.objects.size).toBe(1);

    const router = createCompanyStorageRouter({
      defaultStorage: defaultService,
      isByocStorageEnabled: async () => true,
      loadCompanyBackend: async (companyId) =>
        companyId === companyA ? { provider: companyAProvider, fallbackReadDefault } : null,
    });

    // New writes for company A go exclusively to companyAProvider (attachments, skills, checkpoints)
    const putAttachment = await router.putFile({
      companyId: companyA,
      namespace: "attachments",
      originalFilename: "spec.pdf",
      contentType: "application/pdf",
      body: Buffer.from("pdf-bytes"),
    });
    expect(putAttachment.provider).toBe("azure_blob");
    expect(companyAProvider.objects.has(putAttachment.objectKey)).toBe(true);
    expect(defaultProvider.objects.has(putAttachment.objectKey)).toBe(false);
    expect(defaultProvider.objects.size).toBe(1); // zero new writes to default storage!

    // Company B continues writing to default storage
    const putB = await router.putFile({
      companyId: companyB,
      namespace: "checkpoints",
      originalFilename: "cp.bin",
      contentType: "application/octet-stream",
      body: Buffer.from("b-checkpoint"),
    });
    expect(putB.provider).toBe("s3");
    expect(defaultProvider.objects.has(putB.objectKey)).toBe(true);
    expect(companyAProvider.objects.has(putB.objectKey)).toBe(false);

    // Cross-company key prefix isolation fails closed with 403
    await expect(router.getObject(companyB, putAttachment.objectKey)).rejects.toMatchObject({
      status: 403,
    });
    await expect(router.getObject(companyA, putB.objectKey)).rejects.toMatchObject({
      status: 403,
    });

    // Historical fallback read succeeds when fallbackReadDefault === true
    const readHistorical = await router.getObject(companyA, historical.objectKey);
    expect(await readStream(readHistorical.stream)).toBe("# Historical Artifact");
    const headHistorical = await router.headObject(companyA, historical.objectKey);
    expect(headHistorical.exists).toBe(true);

    // Disabling fallbackReadDefault + invalidating cache stops fallback reads to default storage
    fallbackReadDefault = false;
    router.invalidateCompany(companyA);
    const headAfterDisableFallback = await router.headObject(companyA, historical.objectKey);
    expect(headAfterDisableFallback.exists).toBe(false);
    await expect(router.getObject(companyA, historical.objectKey)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("fails closed on writes when a company's BYO bucket is unreachable (never falls back to writing customer data to default storage)", async () => {
    const defaultProvider = createMemoryStorageProvider("s3");
    const brokenByoProvider = createMemoryStorageProvider("s3", { failPuts: true });
    const router = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultProvider),
      isByocStorageEnabled: async () => true,
      loadCompanyBackend: async (companyId) =>
        companyId === companyA ? { provider: brokenByoProvider, fallbackReadDefault: true } : null,
    });

    await expect(
      router.putFile({
        companyId: companyA,
        namespace: "attachments",
        originalFilename: "confidential.txt",
        contentType: "text/plain",
        body: Buffer.from("must-not-leak-to-default"),
      }),
    ).rejects.toThrow(/unreachable/);
    expect(defaultProvider.objects.size).toBe(0);
  });

  it("routes company run logs to the company's BYO storage backend on finalize and read after pod restart", async () => {
    const localBase = await mkdtemp(join(tmpdir(), "byoc-run-logs-"));
    tempDirs.push(localBase);
    const defaultLogProvider = createMemoryStorageProvider("s3");
    const companyAByoProvider = createMemoryStorageProvider("azure_blob");

    const store = createDurableRunLogStore({
      basePath: localBase,
      s3: { provider: defaultLogProvider, keyPrefix: "run-logs" },
      resolveCompanyMirror: async (companyId) =>
        companyId === companyA ? { provider: companyAByoProvider, fallbackReadDefault: true } : null,
    });

    const handleA = await store.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-1",
      newRun: true,
    });
    await store.append(handleA, {
      stream: "stdout",
      chunk: "hello from BYO run log\n",
      ts: "2026-12-28T00:00:00.000Z",
      seq: 1,
    });
    await store.finalize(handleA);

    // Stored in company A's BYO bucket under company-prefixed key, ZERO writes to defaultLogProvider!
    expect(defaultLogProvider.objects.size).toBe(0);
    expect(companyAByoProvider.objects.size).toBe(1);
    const [byoKey] = [...companyAByoProvider.objects.keys()];
    expect(byoKey).toMatch(new RegExp(`^${companyA}/run-logs/`));

    // Simulate pod roll wiping local disk -> read serves seamlessly from company A's BYO bucket!
    await rm(localBase, { recursive: true, force: true });
    const restored = await store.read(handleA);
    expect(restored.content).toContain("hello from BYO run log");
  });

  it("does not fail run finalization when company BYO mirror target resolution rejects, and routes external s3_segments run logs per company with historical fallback", async () => {
    const localBase = await mkdtemp(join(tmpdir(), "byoc-run-logs-resilient-"));
    tempDirs.push(localBase);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const localStore = createDurableRunLogStore({
        basePath: localBase,
        resolveCompanyMirror: async () => {
          throw new Error("secret_provider_temporarily_unavailable");
        },
      });
      const localHandle = await localStore.begin({
        companyId: companyA,
        agentId: "agent-1",
        runId: "run-resilient",
        newRun: true,
      });
      await localStore.append(localHandle, {
        stream: "stdout",
        chunk: "still finishes cleanly\n",
        ts: "2026-12-28T00:00:00.000Z",
        seq: 1,
      });
      const summary = await localStore.finalize(localHandle);
      expect(summary.bytes).toBeGreaterThan(0);
    } finally {
      warnSpy.mockRestore();
    }

    // External object run-log store (s3_segments) routes active BYO companies to their BYO bucket
    // while keeping pre-BYO historical handles readable from the default bucket!
    const defaultObjProvider = createMemoryStorageProvider("s3");
    const companyAByoObjProvider = createMemoryStorageProvider("azure_blob");
    let companyAByoActive = false;
    const objectStore = createObjectRunLogStore({
      provider: defaultObjProvider,
      keyPrefix: "run-logs",
      resolveCompanyBackend: async (cid) =>
        cid === companyA && companyAByoActive
          ? { provider: companyAByoObjProvider, fallbackReadDefault: true }
          : null,
      assertWriterAuthority: async () => {},
    });

    // 1. Pre-BYO historical run writes to defaultObjProvider
    const historicalHandle = await objectStore.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-pre-byo",
      newRun: true,
      assertWriterAuthority: async () => {},
    });
    await objectStore.append(historicalHandle, {
      stream: "stdout",
      chunk: "pre-byo-segment\n",
      ts: "2026-12-28T00:00:00.000Z",
      seq: 1,
    });
    await objectStore.finalize(historicalHandle);
    expect(defaultObjProvider.objects.size).toBeGreaterThan(0);
    expect(companyAByoObjProvider.objects.size).toBe(0);
    const defaultObjectCountBeforeByo = defaultObjProvider.objects.size;

    // 2. Activate BYO for Company A -> new run writes 100% to companyAByoObjProvider
    companyAByoActive = true;
    const byoHandle = await objectStore.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-post-byo",
      newRun: true,
      assertWriterAuthority: async () => {},
    });
    await objectStore.append(byoHandle, {
      stream: "stdout",
      chunk: "post-byo-segment\n",
      ts: "2026-12-28T00:01:00.000Z",
      seq: 1,
    });
    await objectStore.finalize(byoHandle);
    expect(defaultObjProvider.objects.size).toBe(defaultObjectCountBeforeByo);
    expect(companyAByoObjProvider.objects.size).toBeGreaterThan(0);
    expect(
      [...companyAByoObjProvider.objects.keys()].every((k) => k.startsWith(`${companyA}/run-logs/`)),
    ).toBe(true);

    expect((await objectStore.read(byoHandle)).content).toContain("post-byo-segment");
    expect((await objectStore.read(historicalHandle)).content).toContain("pre-byo-segment");

    // 3. Mid-run BYO activation between retry attempts preserves attempt #1's log prefix
    // when fallbackReadDefault is true (and removes the migration marker once complete so
    // future reads work even after fallbackReadDefault is turned off)!
    companyAByoActive = false;
    const retryAttempt1 = await objectStore.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-mid-flight-byo",
      newRun: true,
      assertWriterAuthority: async () => {},
    });
    await objectStore.append(retryAttempt1, {
      stream: "stdout",
      chunk: "attempt-1-before-byo\n",
      ts: "2026-12-28T00:02:00.000Z",
      seq: 1,
    });
    await objectStore.flush!(retryAttempt1);

    let fallbackReadsEnabled = true;
    const byoMigrationStore = createObjectRunLogStore({
      provider: defaultObjProvider,
      keyPrefix: "run-logs",
      resolveCompanyBackend: async (cid) =>
        cid === companyA
          ? { provider: companyAByoObjProvider, fallbackReadDefault: fallbackReadsEnabled }
          : null,
      assertWriterAuthority: async () => {},
    });
    const retryAttempt2 = await byoMigrationStore.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-mid-flight-byo",
      newRun: false,
      assertWriterAuthority: async () => {},
    });
    expect(retryAttempt2.initialBytes).toBeGreaterThan(0);
    expect(retryAttempt2.initialSequence).toBe(1);
    await byoMigrationStore.append(retryAttempt2, {
      stream: "stdout",
      chunk: "attempt-2-after-byo\n",
      ts: "2026-12-28T00:02:05.000Z",
      seq: 2,
    });
    await byoMigrationStore.finalize(retryAttempt2);
    fallbackReadsEnabled = false;
    const mergedLog = (await byoMigrationStore.read(retryAttempt2)).content;
    expect(mergedLog).toContain("attempt-1-before-byo");
    expect(mergedLog).toContain("attempt-2-after-byo");

    // 4. Interrupted migration recovery: if a prior migration wrote pending-default-migration-v1.json
    // and claimed an empty (end: 0) head in primaryStore before crashing, the next retry completes
    // copying defaultJournal's prefix and clears the pending marker!
    fallbackReadsEnabled = true;
    const interruptedRunId = "run-interrupted-migration";
    const interruptedAttempt1 = await objectStore.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: interruptedRunId,
      newRun: true,
      assertWriterAuthority: async () => {},
    });
    await objectStore.append(interruptedAttempt1, {
      stream: "stdout",
      chunk: "legacy-before-interrupted-claim\n",
      ts: "2026-12-28T00:03:00.000Z",
      seq: 1,
    });
    await objectStore.flush!(interruptedAttempt1);

    const pendingMarkerKey = `${companyA}/run-logs/segments-v1/${companyA}/agent-1/${interruptedRunId}/pending-default-migration-v1.json`;
    await companyAByoObjProvider.putObject({
      objectKey: pendingMarkerKey,
      body: Buffer.from('{"v":1}', "utf8"),
      contentType: "application/json",
      contentLength: 7,
    });
    const byoPartialJournal = createObjectByteJournal({
      provider: companyAByoObjProvider,
      prefix: `${companyA}/run-logs/segments-v1/${companyA}/agent-1/${interruptedRunId}`,
    });
    await byoPartialJournal.claim({ assertAuthority: async () => {}, newRun: false });

    const recoveredAttempt = await byoMigrationStore.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: interruptedRunId,
      newRun: false,
      assertWriterAuthority: async () => {},
    });
    expect(recoveredAttempt.initialBytes).toBeGreaterThan(0);
    expect((await companyAByoObjProvider.headObject({ objectKey: pendingMarkerKey })).exists).toBe(false);
    await byoMigrationStore.append(recoveredAttempt, {
      stream: "stdout",
      chunk: "resumed-after-interrupted-claim\n",
      ts: "2026-12-28T00:03:05.000Z",
      seq: 2,
    });
    await byoMigrationStore.finalize(recoveredAttempt);
    const recoveredText = (await byoMigrationStore.read(recoveredAttempt)).content;
    expect(recoveredText).toContain("legacy-before-interrupted-claim");
    expect(recoveredText).toContain("resumed-after-interrupted-claim");

    // 5. Healthy open BYO journals remain 100% readable live and resumable even if the instance
    // default bucket returns AccessDenied / 503!
    const brokenDefaultProvider: StorageProvider = {
      id: "s3",
      async putObject() {
        throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied" });
      },
      async getObject() {
        throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied" });
      },
      async headObject() {
        throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied" });
      },
      async deleteObject() {
        throw Object.assign(new Error("AccessDenied"), { name: "AccessDenied" });
      },
    };
    const isolatedStoreA = createObjectRunLogStore({
      provider: brokenDefaultProvider,
      keyPrefix: "run-logs",
      resolveCompanyBackend: async (cid) =>
        cid === companyA
          ? { provider: companyAByoObjProvider, fallbackReadDefault: true }
          : null,
      assertWriterAuthority: async () => {},
    });
    const isolatedStoreB = createObjectRunLogStore({
      provider: brokenDefaultProvider,
      keyPrefix: "run-logs",
      resolveCompanyBackend: async (cid) =>
        cid === companyA
          ? { provider: companyAByoObjProvider, fallbackReadDefault: true }
          : null,
      assertWriterAuthority: async () => {},
    });
    const healthyHandle1 = await isolatedStoreA.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-healthy-byo-while-default-down",
      newRun: true,
      assertWriterAuthority: async () => {},
    });
    await isolatedStoreA.append(healthyHandle1, {
      stream: "stdout",
      chunk: "live-byo-chunk-1\n",
      ts: "2026-12-28T00:04:00.000Z",
      seq: 1,
    });
    await isolatedStoreA.flush!(healthyHandle1);
    // Live read from another replica (isolatedStoreB, no in-memory writer) while journal is unclosed
    // MUST NOT touch brokenDefaultProvider!
    expect((await isolatedStoreB.read(healthyHandle1)).content).toContain("live-byo-chunk-1");
    // Resuming the open BYO journal on isolatedStoreB MUST NOT touch brokenDefaultProvider!
    const healthyHandle2 = await isolatedStoreB.begin({
      companyId: companyA,
      agentId: "agent-1",
      runId: "run-healthy-byo-while-default-down",
      newRun: false,
      assertWriterAuthority: async () => {},
    });
    await isolatedStoreB.append(healthyHandle2, {
      stream: "stdout",
      chunk: "live-byo-chunk-2\n",
      ts: "2026-12-28T00:04:05.000Z",
      seq: 2,
    });
    await isolatedStoreB.finalize(healthyHandle2);
    const healthyFinal = (await isolatedStoreB.read(healthyHandle2)).content;
    expect(healthyFinal).toContain("live-byo-chunk-1");
    expect(healthyFinal).toContain("live-byo-chunk-2");
  });

  it("prevents invalidated in-flight lookups from refilling stale results, switches immediately on durable generation change, and skips local_disk instruction bundle writes when disabled", async () => {
    const defaultProvider = createMemoryStorageProvider("local_disk");
    const byoProviderV1 = createMemoryStorageProvider("s3");
    const byoProviderV2 = createMemoryStorageProvider("azure_blob");

    // 1. In-flight invalidation race: slow first load resolves null AFTER invalidateCompany runs
    let markFirstLoadStarted!: () => void;
    const firstLoadStarted = new Promise<void>((resolve) => {
      markFirstLoadStarted = resolve;
    });
    let releaseFirstLoad!: () => void;
    const firstLoadGate = new Promise<void>((resolve) => {
      releaseFirstLoad = resolve;
    });
    let activeNow = false;
    let loadCalls = 0;
    const raceRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultProvider),
      isByocStorageEnabled: async () => true,
      loadCompanyBackend: async () => {
        loadCalls += 1;
        if (loadCalls === 1) {
          markFirstLoadStarted();
          await firstLoadGate;
          return null;
        }
        return activeNow ? { provider: byoProviderV1, fallbackReadDefault: true } : null;
      },
    });

    const firstEffPromise = raceRouter.effectiveProviderIdForCompany(companyA);
    await firstLoadStarted;
    activeNow = true;
    raceRouter.invalidateCompany(companyA);
    releaseFirstLoad();
    expect(await firstEffPromise).toBe("local_disk");
    // Next lookup must NOT see the stale null from call #1 — it must reload and see "s3"!
    expect(await raceRouter.effectiveProviderIdForCompany(companyA)).toBe("s3");

    // 2. Durable generation descriptor: caches provider per generationKey and switches immediately when generation advances
    let currentGen = "gen-1";
    let buildCount = 0;
    const genRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultProvider),
      loadCompanyBackendGeneration: async (cid) => {
        if (cid !== companyA) return null;
        const gen = currentGen;
        return {
          generationKey: gen,
          providerId: gen === "gen-1" ? "s3" : "azure_blob",
          fallbackReadDefault: true,
          buildProvider: async () => {
            buildCount += 1;
            return gen === "gen-1" ? byoProviderV1 : byoProviderV2;
          },
        };
      },
    });

    const gen1PutA = await genRouter.putFile({
      companyId: companyA,
      namespace: "artifacts",
      originalFilename: "a.txt",
      contentType: "text/plain",
      body: Buffer.from("v1"),
    });
    const gen1PutB = await genRouter.putFile({
      companyId: companyA,
      namespace: "artifacts",
      originalFilename: "b.txt",
      contentType: "text/plain",
      body: Buffer.from("v1b"),
    });
    expect(gen1PutA.provider).toBe("s3");
    expect(gen1PutB.provider).toBe("s3");
    expect(buildCount).toBe(1); // reused across same durable generation!

    // Simulate another replica rotating secrets / switching backend -> generationKey advances without in-process invalidation!
    currentGen = "gen-2";
    const gen2Put = await genRouter.putFile({
      companyId: companyA,
      namespace: "artifacts",
      originalFilename: "c.txt",
      contentType: "text/plain",
      body: Buffer.from("v2"),
    });
    expect(gen2Put.provider).toBe("azure_blob");
    expect(buildCount).toBe(2);
    expect(byoProviderV2.objects.has(gen2Put.objectKey)).toBe(true);

    // 3. Disabled BYO storage on local_disk router must NOT insert assets or write instruction bundles
    const disabledLocalRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultProvider),
      loadCompanyBackendGeneration: async () => null,
    });
    const fakeDb = {
      insert: vi.fn(() => {
        throw new Error("must not insert assets when effectiveProvider is local_disk");
      }),
    };
    const persisted = await persistDurableInstructionBundle(
      fakeDb as never,
      { companyId: companyA, agentId: "agent-1" },
      {
        digest: "a".repeat(64),
        manifestDigest: "b".repeat(64),
        fileCount: 1,
        totalBytes: 5,
      } as never,
      [{ path: "AGENTS.md", content: Buffer.from("hello"), mode: 0o444 }],
      { maxEncodedBytes: 65_536, storage: disabledLocalRouter },
    );
    expect(persisted).toBe(false);
    expect(fakeDb.insert).not.toHaveBeenCalled();
    expect(defaultProvider.objects.size).toBe(0);

    // 4. Switching between two AWS S3 buckets (even without custom endpoint, where immutableObjectNamespace is undefined!)
    // produces distinct destinationCacheKey values and uploads the instruction bundle to the new bucket!
    const awsDefaultA = createS3StorageProvider({ bucket: "aws-bucket-a", region: "us-east-1" });
    const awsDefaultB = createS3StorageProvider({ bucket: "aws-bucket-b", region: "us-east-1" });
    expect(awsDefaultA.immutableObjectNamespace).toBeUndefined();
    expect(awsDefaultB.immutableObjectNamespace).toBeUndefined();
    expect(awsDefaultA.destinationCacheKey).toMatch(/^[a-f0-9]{64}$/);
    expect(awsDefaultA.destinationCacheKey).not.toBe(awsDefaultB.destinationCacheKey);

    const s3BucketA = Object.assign(createMemoryStorageProvider("s3"), {
      immutableObjectNamespace: undefined,
      destinationCacheKey: awsDefaultA.destinationCacheKey,
    });
    const s3BucketB = Object.assign(createMemoryStorageProvider("s3"), {
      immutableObjectNamespace: undefined,
      destinationCacheKey: awsDefaultB.destinationCacheKey,
    });
    let activeS3Bucket = "a";
    const s3SwitchRouter = createCompanyStorageRouter({
      defaultStorage: createStorageService(defaultProvider),
      loadCompanyBackendGeneration: async (cid) =>
        cid === companyA
          ? {
              generationKey: `s3-${activeS3Bucket}`,
              providerId: "s3",
              fallbackReadDefault: false,
              buildProvider: async () => (activeS3Bucket === "a" ? s3BucketA : s3BucketB),
            }
          : null,
    });
    const noopInsertDb = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: async () => {},
        }),
      }),
    };
    const bundleRef = {
      digest: "c".repeat(64),
      manifestDigest: "d".repeat(64),
      fileCount: 1,
      totalBytes: 5,
    } as never;
    const bundleFiles = [{ path: "AGENTS.md", content: Buffer.from("hello"), mode: 0o444 }];
    expect(
      await persistDurableInstructionBundle(
        noopInsertDb as never,
        { companyId: companyA, agentId: "agent-1" },
        bundleRef,
        bundleFiles,
        { maxEncodedBytes: 65_536, storage: s3SwitchRouter },
      ),
    ).toBe(true);
    expect(s3BucketA.objects.size).toBe(1);
    expect(s3BucketB.objects.size).toBe(0);

    activeS3Bucket = "b";
    expect(
      await persistDurableInstructionBundle(
        noopInsertDb as never,
        { companyId: companyA, agentId: "agent-1" },
        bundleRef,
        bundleFiles,
        { maxEncodedBytes: 65_536, storage: s3SwitchRouter },
      ),
    ).toBe(true);
    expect(s3BucketB.objects.size).toBe(1);
  });
});
