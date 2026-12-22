import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { encryptFileOffThread } from "../storage/file-crypto-pool.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageService } from "../storage/types.js";
import {
  configureWorkspaceSnapshotArchiveCacheForTests,
  loadWorkspaceSnapshotArchive,
  newWorkspaceSnapshotStorageTiming,
  type WorkspaceSnapshotRef,
} from "./remote-workspace-snapshot-storage.js";

const SCHEMA = "paperclip.workspace-snapshot.v1";
const KEY_SCHEMA = "paperclip.workspace-snapshot-key.v1";
const MAGIC = Buffer.from("PCWSE1\n");

async function createEncryptedSnapshotFixture(input: {
  dir: string;
  storage: StorageService;
  companyId: string;
  workspaceId: string;
  generation?: number;
  payload: Buffer;
}): Promise<{ ref: WorkspaceSnapshotRef; plaintextSha256: string }> {
  const id = randomUUID();
  const generation = input.generation ?? 1;
  const plainPath = path.join(input.dir, `plain-${id}.bin`);
  const encPath = path.join(input.dir, `enc-${id}.bin`);
  await fs.writeFile(plainPath, input.payload);
  const dataKey = randomBytes(32);
  const iv = randomBytes(12);
  const aad = Buffer.from(JSON.stringify([SCHEMA, input.companyId, input.workspaceId, id, generation]));
  const sealed = await encryptFileOffThread({
    source: plainPath,
    target: encPath,
    prefix: Buffer.concat([MAGIC, iv]),
    key: dataKey,
    iv,
    aad,
  });
  const { material } = await localEncryptedProvider.createVersion({
    value: JSON.stringify({
      schema: KEY_SCHEMA,
      id,
      companyId: input.companyId,
      workspaceId: input.workspaceId,
      generation,
      dataKey: dataKey.toString("base64"),
      plaintextSha256: sealed.plaintextSha256,
      plaintextBytes: sealed.plaintextBytes,
    }),
  });
  dataKey.fill(0);
  const objectKey = `${input.companyId}/workspace-snapshots/${input.workspaceId}/${id}/${randomUUID()}.pcws`;
  const encryptedBytes = await fs.readFile(encPath);
  await input.storage.putFile({
    companyId: input.companyId,
    namespace: "workspace-snapshots",
    objectKey,
    originalFilename: null,
    contentType: "application/octet-stream",
    body: encryptedBytes,
    byteSize: sealed.byteSize,
    sha256: sealed.sha256,
    sourceFile: encPath,
  });
  const ref: WorkspaceSnapshotRef = {
    schema: SCHEMA,
    id,
    companyId: input.companyId,
    workspaceId: input.workspaceId,
    generation,
    objectKey,
    sha256: sealed.sha256,
    byteSize: sealed.byteSize,
    key: material,
    manifestDigest: createHash("sha256").update(id).digest("hex"),
  };
  return { ref, plaintextSha256: sealed.plaintextSha256 };
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await fs.readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

describe("remote workspace snapshot storage streaming digest and local archive cache", () => {
  let root: string;
  let storageDir: string;
  let baseStorage: StorageService;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-snap-cache-test-"));
    storageDir = path.join(root, "storage");
    await fs.mkdir(storageDir, { recursive: true });
    baseStorage = createStorageService(createLocalDiskStorageProvider(storageDir));
  });

  afterEach(async () => {
    await configureWorkspaceSnapshotArchiveCacheForTests(baseStorage, { clear: true });
    await fs.rm(root, { recursive: true, force: true });
  });

  it("streams ciphertext digest on cold miss, serves warm hits from verified local cache, and honors bypassCache", async () => {
    const companyId = randomUUID();
    const workspaceId = randomUUID();
    const payload = randomBytes(16 * 1024 * 1024);
    const { ref, plaintextSha256 } = await createEncryptedSnapshotFixture({
      dir: root,
      storage: baseStorage,
      companyId,
      workspaceId,
      payload,
    });

    let getObjectCalls = 0;
    const storage: StorageService = {
      ...baseStorage,
      getObject: async (cid, key, opts) => {
        getObjectCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 80));
        return baseStorage.getObject(cid, key, opts);
      },
    };

    try {
      const coldTarget = path.join(root, "cold.pcws");
      const coldTiming = newWorkspaceSnapshotStorageTiming();
      const coldStart = performance.now();
      await loadWorkspaceSnapshotArchive({
        storage,
        reference: ref,
        targetPath: coldTarget,
        timing: coldTiming,
      });
      const coldMs = performance.now() - coldStart;

      expect(getObjectCalls).toBe(1);
      expect(await sha256File(coldTarget)).toBe(plaintextSha256);
      const coldStat = await fs.lstat(coldTarget);
      expect(coldStat.nlink).toBe(1);
      expect(coldStat.mode & 0o777).toBe(0o600);
      expect(coldTiming).toMatchObject({
        downloadMs: expect.any(Number),
        decryptMs: expect.any(Number),
        plaintextVerifyMs: expect.any(Number),
        publishMs: expect.any(Number),
        bytes: ref.byteSize,
      });

      const warmTarget = path.join(root, "warm.pcws");
      const warmTiming = newWorkspaceSnapshotStorageTiming();
      const warmStart = performance.now();
      await loadWorkspaceSnapshotArchive({
        storage,
        reference: ref,
        targetPath: warmTarget,
        timing: warmTiming,
      });
      const warmMs = performance.now() - warmStart;

      expect(getObjectCalls).toBe(1);
      expect(await sha256File(warmTarget)).toBe(plaintextSha256);
      const warmStat = await fs.lstat(warmTarget);
      expect(warmStat.nlink).toBe(1);
      expect(warmStat.mode & 0o777).toBe(0o600);
      expect(warmTiming.downloadMs).toBe(0);
      expect(warmTiming.decryptMs).toBe(0);
      expect(warmTiming.bytes).toBe(ref.byteSize);
      expect(warmMs).toBeLessThan(coldMs);

      const bypassTarget = path.join(root, "bypass.pcws");
      const bypassTiming = newWorkspaceSnapshotStorageTiming();
      await loadWorkspaceSnapshotArchive({
        storage,
        reference: ref,
        targetPath: bypassTarget,
        bypassCache: true,
        timing: bypassTiming,
      });
      expect(getObjectCalls).toBe(2);
      expect(bypassTiming.plaintextVerifyMs).toBe(0);
      expect(await sha256File(bypassTarget)).toBe(plaintextSha256);

      console.log(
        `[snapshot-storage-perf] 16MiB cold=${coldMs.toFixed(1)}ms warm=${warmMs.toFixed(1)}ms (getObject calls: cold=1 warm=0)`,
      );
    } finally {
      await configureWorkspaceSnapshotArchiveCacheForTests(storage, { clear: true });
    }
  });

  it("deduplicates concurrent in-flight downloads and keeps shared download alive when one waiter aborts", async () => {
    const companyId = randomUUID();
    const workspaceId = randomUUID();
    const payload = randomBytes(512 * 1024);
    const { ref, plaintextSha256 } = await createEncryptedSnapshotFixture({
      dir: root,
      storage: baseStorage,
      companyId,
      workspaceId,
      payload,
    });

    let getObjectCalls = 0;
    let releaseDownload!: () => void;
    let downloadEntered!: () => void;
    const downloadEnteredPromise = new Promise<void>((resolve) => {
      downloadEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const storage: StorageService = {
      ...baseStorage,
      getObject: async (cid, key, opts) => {
        getObjectCalls += 1;
        downloadEntered();
        await gate;
        return baseStorage.getObject(cid, key, opts);
      },
    };

    try {
      const caller1TempParent = await fs.mkdtemp(path.join(root, "caller1-scratch-"));
      const target1 = path.join(root, "concurrent-1.pcws");
      const target2 = path.join(root, "concurrent-2.pcws");
      const target3 = path.join(root, "concurrent-3.pcws");
      const abort1 = new AbortController();

      const p1 = loadWorkspaceSnapshotArchive({
        storage,
        reference: ref,
        targetPath: target1,
        signal: abort1.signal,
        temporaryParent: caller1TempParent,
      });
      await downloadEnteredPromise;
      const p2 = loadWorkspaceSnapshotArchive({ storage, reference: ref, targetPath: target2 });
      const p3 = loadWorkspaceSnapshotArchive({ storage, reference: ref, targetPath: target3 });
      await expect.poll(
        async () => (await configureWorkspaceSnapshotArchiveCacheForTests(storage, {})).inFlightWaiters,
      ).toBe(3);

      abort1.abort(new Error("caller_1_cancelled"));
      await expect(p1).rejects.toMatchObject({ name: "AbortError" });
      await fs.rm(caller1TempParent, { recursive: true, force: true });

      releaseDownload();
      await Promise.all([p2, p3]);

      expect(getObjectCalls).toBe(1);
      expect(await sha256File(target2)).toBe(plaintextSha256);
      expect(await sha256File(target3)).toBe(plaintextSha256);
    } finally {
      await configureWorkspaceSnapshotArchiveCacheForTests(storage, { clear: true });
    }
  });

  it("enforces bounded LRU eviction by total bytes", async () => {
    const companyId = randomUUID();
    const workspaceId = randomUUID();
    const size = 128 * 1024;
    const snapA = await createEncryptedSnapshotFixture({
      dir: root,
      storage: baseStorage,
      companyId,
      workspaceId,
      generation: 1,
      payload: randomBytes(size),
    });
    const snapB = await createEncryptedSnapshotFixture({
      dir: root,
      storage: baseStorage,
      companyId,
      workspaceId,
      generation: 2,
      payload: randomBytes(size),
    });
    const snapC = await createEncryptedSnapshotFixture({
      dir: root,
      storage: baseStorage,
      companyId,
      workspaceId,
      generation: 3,
      payload: randomBytes(size),
    });

    const calls = new Map<string, number>();
    const storage: StorageService = {
      ...baseStorage,
      getObject: async (cid, key, opts) => {
        calls.set(key, (calls.get(key) ?? 0) + 1);
        return baseStorage.getObject(cid, key, opts);
      },
    };

    try {
      await configureWorkspaceSnapshotArchiveCacheForTests(storage, {
        maxBytes: 256 * 1024,
        maxEntryBytes: 256 * 1024,
      });

      await loadWorkspaceSnapshotArchive({ storage, reference: snapA.ref, targetPath: path.join(root, "a1.pcws") });
      await loadWorkspaceSnapshotArchive({ storage, reference: snapB.ref, targetPath: path.join(root, "b1.pcws") });
      await loadWorkspaceSnapshotArchive({ storage, reference: snapC.ref, targetPath: path.join(root, "c1.pcws") });

      const stats = await configureWorkspaceSnapshotArchiveCacheForTests(storage, {});
      expect(stats.entries).toBe(2);
      expect(stats.totalBytes).toBe(256 * 1024);

      await loadWorkspaceSnapshotArchive({ storage, reference: snapB.ref, targetPath: path.join(root, "b2.pcws") });
      expect(calls.get(snapB.ref.objectKey)).toBe(1);

      await loadWorkspaceSnapshotArchive({ storage, reference: snapA.ref, targetPath: path.join(root, "a2.pcws") });
      expect(calls.get(snapA.ref.objectKey)).toBe(2);
      expect(await sha256File(path.join(root, "a2.pcws"))).toBe(snapA.plaintextSha256);
    } finally {
      await configureWorkspaceSnapshotArchiveCacheForTests(storage, { clear: true });
    }
  });

  it("rejects ciphertext tampering, self-heals tampered cache files, and enforces company scoping", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const workspaceId = randomUUID();
    const payload = randomBytes(64 * 1024);
    const { ref, plaintextSha256 } = await createEncryptedSnapshotFixture({
      dir: root,
      storage: baseStorage,
      companyId,
      workspaceId,
      payload,
    });

    let getObjectCalls = 0;
    const storage: StorageService = {
      ...baseStorage,
      getObject: async (cid, key, opts) => {
        getObjectCalls += 1;
        return baseStorage.getObject(cid, key, opts);
      },
    };

    try {
      await loadWorkspaceSnapshotArchive({ storage, reference: ref, targetPath: path.join(root, "initial.pcws") });
      expect(getObjectCalls).toBe(1);

      const { cacheDir } = await configureWorkspaceSnapshotArchiveCacheForTests(storage, {});
      expect(cacheDir).toBeTruthy();
      const cachedFiles = await fs.readdir(cacheDir!);
      expect(cachedFiles).toHaveLength(1);
      const cachedFile = path.join(cacheDir!, cachedFiles[0]!);
      const handle = await fs.open(cachedFile, "r+");
      try {
        const byte = Buffer.alloc(1);
        await handle.read(byte, 0, 1, 0);
        byte[0] = byte[0]! ^ 0xff;
        await handle.write(byte, 0, 1, 0);
      } finally {
        await handle.close();
      }

      const healedTarget = path.join(root, "healed.pcws");
      await loadWorkspaceSnapshotArchive({ storage, reference: ref, targetPath: healedTarget });
      expect(getObjectCalls).toBe(2);
      expect(await sha256File(healedTarget)).toBe(plaintextSha256);

      await expect(
        loadWorkspaceSnapshotArchive({
          storage,
          reference: { ...ref, companyId: otherCompanyId },
          targetPath: path.join(root, "cross-company.pcws"),
        }),
      ).rejects.toThrow("remote_workspace_snapshot_reference_invalid");

      const tamperedStorage: StorageService = {
        ...baseStorage,
        getObject: async (cid, key, opts) => {
          const obj = await baseStorage.getObject(cid, key, opts);
          const chunks: Buffer[] = [];
          for await (const chunk of obj.stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const buf = Buffer.concat(chunks);
          buf[buf.length - 1] = buf[buf.length - 1]! ^ 0xff;
          const { Readable } = await import("node:stream");
          return { ...obj, stream: Readable.from([buf]) };
        },
      };

      const badTarget = path.join(root, "tampered.pcws");
      await expect(
        loadWorkspaceSnapshotArchive({ storage: tamperedStorage, reference: ref, targetPath: badTarget }),
      ).rejects.toThrow("remote_workspace_snapshot_object_hash_mismatch");
      await expect(fs.lstat(badTarget)).rejects.toMatchObject({ code: "ENOENT" });

      // Tampering inside the MAGIC header still fails with object_hash_mismatch before ciphertext_header_invalid.
      const tamperedHeaderStorage: StorageService = {
        ...baseStorage,
        getObject: async (cid, key, opts) => {
          const obj = await baseStorage.getObject(cid, key, opts);
          const chunks: Buffer[] = [];
          for await (const chunk of obj.stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const buf = Buffer.concat(chunks);
          buf[0] = buf[0]! ^ 0xff;
          const { Readable } = await import("node:stream");
          return { ...obj, stream: Readable.from([buf]) };
        },
      };
      await expect(
        loadWorkspaceSnapshotArchive({
          storage: tamperedHeaderStorage,
          reference: ref,
          targetPath: path.join(root, "tampered-header.pcws"),
          bypassCache: true,
        }),
      ).rejects.toThrow("remote_workspace_snapshot_object_hash_mismatch");

      // Truncated and oversized streams fail with their expected errors.
      const truncatedStorage: StorageService = {
        ...baseStorage,
        getObject: async (cid, key, opts) => {
          const obj = await baseStorage.getObject(cid, key, opts);
          const chunks: Buffer[] = [];
          for await (const chunk of obj.stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const buf = Buffer.concat(chunks).subarray(0, ref.byteSize - 5);
          const { Readable } = await import("node:stream");
          return { ...obj, stream: Readable.from([buf]) };
        },
      };
      await expect(
        loadWorkspaceSnapshotArchive({
          storage: truncatedStorage,
          reference: ref,
          targetPath: path.join(root, "truncated.pcws"),
          bypassCache: true,
        }),
      ).rejects.toThrow("remote_workspace_snapshot_object_hash_mismatch");

      const oversizedStorage: StorageService = {
        ...baseStorage,
        getObject: async (cid, key, opts) => {
          const obj = await baseStorage.getObject(cid, key, opts);
          const chunks: Buffer[] = [];
          for await (const chunk of obj.stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const buf = Buffer.concat([...chunks, Buffer.from("extra")]);
          const { Readable } = await import("node:stream");
          return { ...obj, stream: Readable.from([buf]) };
        },
      };
      await expect(
        loadWorkspaceSnapshotArchive({
          storage: oversizedStorage,
          reference: ref,
          targetPath: path.join(root, "oversized.pcws"),
          bypassCache: true,
        }),
      ).rejects.toThrow("remote_workspace_snapshot_object_size_mismatch");
    } finally {
      await configureWorkspaceSnapshotArchiveCacheForTests(storage, { clear: true });
    }
  });
});
