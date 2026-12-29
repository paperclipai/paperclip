import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableRunLogStore } from "../services/run-log-store.js";
import { createCompanyStorageRouter } from "./company-storage-router.js";
import { createStorageService } from "./service.js";
import type { StorageProvider } from "./types.js";

function createMemoryStorageProvider(
  id: "local_disk" | "s3" | "azure_blob",
  options: { failPuts?: boolean } = {},
): StorageProvider & { objects: Map<string, { bytes: Buffer; contentType: string }> } {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  return {
    id,
    objects,
    immutableObjectNamespace: `${id}-ns`,
    async putObject(input) {
      if (options.failPuts) {
        throw new Error(`${id} bucket unreachable`);
      }
      const bytes = Buffer.isBuffer(input.body)
        ? Buffer.from(input.body)
        : await (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of input.body) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            return Buffer.concat(chunks);
          })();
      objects.set(input.objectKey, { bytes, contentType: input.contentType });
      return { integrity: "server_verified_md5" };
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
        etag: '"mem-etag"',
      };
    },
    async headObject(input) {
      const entry = objects.get(input.objectKey);
      if (!entry) return { exists: false };
      return {
        exists: true,
        contentType: entry.contentType,
        contentLength: entry.bytes.length,
        etag: '"mem-etag"',
      };
    },
    async deleteObject(input) {
      objects.delete(input.objectKey);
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
});
