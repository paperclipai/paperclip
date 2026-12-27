import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { StorageService } from "../../storage/types.js";
import {
  hasVerifiedFileManifestDigest,
  recordFileManifestVerification,
  relocateFileManifestVerification,
} from "../file-manifest-cache.js";
import { MAX_SKILL_MANIFEST_BYTES, MAX_SKILL_PACKAGE_BYTES, skillPackageManifest, skillPackageManifestBytes, validateSkillPackageManifest } from "../skill-package-files.js";
import {
  skillPackageStore,
  withSkillPackageReadScope,
  SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES,
  type StoredSkillVersion,
} from "../skill-package-store.js";
import { materializeAsset } from "./runtime-context.js";
import { verifyAndCaptureTreeSnapshot } from "./skill-asset-cache.js";
import { removeRuntimeAssetTree } from "./runtime-asset-retention.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs.splice(0).map(dir =>
      removeRuntimeAssetTree(dir).catch(() => fs.rm(dir, { recursive: true, force: true })),
    ),
  );
});

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

describe("cold-pod skill materialization & asset verification optimizations", () => {
  it("skips fs.open re-hashing in verifyAndCaptureTreeSnapshot when file-manifest-cache holds the exact stat signature, and fails closed on tampering", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "paperclip-fast-verify-"));
    tempDirs.push(root);
    const staging = path.join(root, "staging");
    const published = path.join(root, "published");
    await fs.mkdir(path.join(staging, "sub"), { recursive: true });

    const files = [
      { path: "SKILL.md", content: Buffer.from("# Fast verify skill\n", "utf8"), executable: false, mode: 0o444 },
      { path: "sub/run.sh", content: Buffer.from("#!/bin/sh\necho ok\n", "utf8"), executable: true, mode: 0o555 },
    ];
    const manifest = files.map(f => ({
      path: f.path,
      size: f.content.byteLength,
      sha256: sha256(f.content),
      executable: f.executable,
      mode: f.mode,
    }));

    for (const file of files) {
      const target = path.join(staging, file.path);
      await fs.writeFile(target, file.content, { mode: file.mode });
      await fs.chmod(target, file.mode);
      const stat = await fs.lstat(target, { bigint: true });
      recordFileManifestVerification(target, stat, sha256(file.content));
    }

    await fs.rename(staging, published);
    relocateFileManifestVerification(staging, published, manifest);

    const publishedSkillStat = await fs.lstat(path.join(published, "SKILL.md"), { bigint: true });
    expect(hasVerifiedFileManifestDigest(path.join(published, "SKILL.md"), publishedSkillStat, manifest[0]!.sha256)).toBe(true);

    // Verification hits fast stat+digest cache without calling fs.open on the already-verified files
    const openSpy = vi.spyOn(fs, "open");
    const snapshot = await verifyAndCaptureTreeSnapshot(published, manifest);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.files.map(f => f.path)).toEqual(["SKILL.md", "sub/run.sh"]);
    expect(openSpy).not.toHaveBeenCalled();

    // Tampering with a file (same byte length, different bytes) changes ctimeNs -> cache misses and fails closed
    const tamperedPath = path.join(published, "SKILL.md");
    await fs.chmod(tamperedPath, 0o644);
    await fs.writeFile(tamperedPath, Buffer.from("# Tampered  skill!!\n", "utf8"));
    await fs.chmod(tamperedPath, 0o444);

    const tamperedSnapshot = await verifyAndCaptureTreeSnapshot(published, manifest);
    expect(tamperedSnapshot).toBeNull();
    expect(openSpy).toHaveBeenCalled();
  });

  it("materializeAsset records file verification on cold write so post-publish verify avoids re-opening files", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "paperclip-materialize-fast-"));
    tempDirs.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);

    const files = Array.from({ length: 12 }, (_, idx) => ({
      path: idx === 0 ? "SKILL.md" : `refs/file-${idx}.md`,
      content: Buffer.from(`content-${idx}-${"x".repeat(256)}\n`, "utf8"),
      mode: 0o444,
    }));

    const openSpy = vi.spyOn(fs, "open");
    const bundle = await materializeAsset(files);
    expect(bundle.fileCount).toBe(12);

    // 12 writes during staging + 1 manifest read for rememberPublishedAsset;
    // zero extra fs.open calls during verifyMaterializedAsset!
    const bundlePathOpens = openSpy.mock.calls.filter(([p]) =>
      typeof p === "string" && p.startsWith(bundle.rootPath),
    );
    expect(bundlePathOpens).toHaveLength(0);
  });

  it("buffers small archives, streams larger packages once and enforces the package bounds", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "paperclip-pub-limits-"));
    tempDirs.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);

    const companyId = randomUUID();
    const skillId = randomUUID();
    const versionId = randomUUID();
    const mediumContent = `# Skill\n${"a".repeat(SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES + 1024)}\n`;
    const manifest = skillPackageManifest([{ path: "SKILL.md", kind: "skill", content: mediumContent }]);
    const manifestBytes = skillPackageManifestBytes(manifest);
    const archiveBytes = Buffer.alloc(SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES + 2048, 0x42);

    const objects = new Map<string, Buffer>([
      ["manifest.json", manifestBytes],
      ["archive.tar.gz", archiveBytes],
    ]);
    const getObject = vi.fn(async (_companyId: string, key: string) => {
      const buf = objects.get(key);
      if (!buf) throw new Error(`missing object: ${key}`);
      return {
        stream: Readable.from([buf]),
        contentLength: buf.byteLength,
        contentType: "application/octet-stream",
      };
    });
    const storage = {
      provider: "s3",
      getObject,
    } as unknown as StorageService;
    const db = {} as Db;
    const store = skillPackageStore(db, storage);

    const makeVersion = (snapshotId: string): StoredSkillVersion => ({
      id: versionId,
      companyId,
      companySkillId: skillId,
      revisionNumber: 1,
      packageSnapshotId: snapshotId,
      repositorySnapshotId: null,
      repositorySkillPath: null,
      repositoryWrapper: null,
      packageFileMap: null,
      fileInventory: [],
      label: null,
      createdByActorType: "system",
      createdByActorId: null,
      createdAt: new Date(),
      migrationAt: null,
    } as unknown as StoredSkillVersion);

    const makeRow = (snapshotId: string, overrides: Partial<{ totalBytes: number; archiveBytes: number; manifestBytes: number }> = {}) => ({
      id: snapshotId,
      companyId,
      contentHash: manifest.contentHash,
      createdAt: new Date(),
      upload: null,
      restorable: false,
      restoreRetryAt: null,
      storage: {
        format: "tar-gzip-v1" as const,
        provider: "s3" as const,
        manifestKey: "manifest.json",
        manifestBytes: overrides.manifestBytes ?? manifestBytes.byteLength,
        manifestSha256: sha256(manifestBytes),
        archiveKey: "archive.tar.gz",
        archiveBytes: overrides.archiveBytes ?? archiveBytes.byteLength,
        archiveSha256: sha256(archiveBytes),
        fileCount: manifest.files.length,
        totalBytes: overrides.totalBytes ?? manifest.totalBytes,
      },
    });

    await withSkillPackageReadScope(db, async () => {
      // Crossing the memory limit changes how the same verified archive is
      // delivered. Both paths share a single fetch across staggered readers.
      for (const size of [SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES, archiveBytes.length, 4 * 1024 * 1024]) {
        const id = randomUUID();
        const bytes = Buffer.alloc(size, 0x42);
        objects.set("archive.tar.gz", bytes);
        const row = makeRow(id, { archiveBytes: size });
        row.storage.archiveSha256 = sha256(bytes);
        store.remember(makeVersion(id), row);
        getObject.mockClear();
        expect((await store.manifest(companyId, id)).contentHash).toBe(manifest.contentHash);
        for (let read = 0; read < 2; read++) {
          await store.withArchive(companyId, id, async archive => {
            expect(Buffer.isBuffer(archive)).toBe(size <= SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES);
            const content = typeof archive === "string" ? await fs.readFile(archive) : archive;
            expect(content.equals(bytes)).toBe(true);
          }, true);
        }
        expect(getObject).toHaveBeenCalledTimes(2);
      }

      getObject.mockClear();
      const id = randomUUID();
      store.remember(makeVersion(id), makeRow(id, { archiveBytes: MAX_SKILL_PACKAGE_BYTES + MAX_SKILL_MANIFEST_BYTES + 1 }));
      await expect(store.withArchive(companyId, id, async () => {}, true)).rejects.toThrow("Invalid skill package archive size");
      expect(getObject).not.toHaveBeenCalled();
    });

    const atSize = (size: number) => ({ ...manifest, totalBytes: size, files: [{ ...manifest.files[0]!, size }] });
    expect(validateSkillPackageManifest(atSize(MAX_SKILL_PACKAGE_BYTES)).totalBytes).toBe(MAX_SKILL_PACKAGE_BYTES);
    expect(() => validateSkillPackageManifest(atSize(MAX_SKILL_PACKAGE_BYTES + 1))).toThrow("byte bound");
  });
});
