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
import { skillPackageManifest, skillPackageManifestBytes } from "../skill-package-files.js";
import {
  skillPackageStore,
  SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES,
  SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_MANIFEST_BYTES,
  SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES,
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

  it("skillPackageStore.publication admits packages above 256 KiB up to the new limits and falls back above each upper bound", async () => {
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
    const store = skillPackageStore({} as Db, storage);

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

    // 1. Package > 256 KiB (both totalBytes and archiveBytes exceed old cap): directly published
    const mediumId = randomUUID();
    const published = await store.publication(makeVersion(mediumId), makeRow(mediumId));
    expect(published).not.toBeNull();
    expect(published!.manifest.contentHash).toBe(manifest.contentHash);
    expect(published!.archive.equals(archiveBytes)).toBe(true);
    expect(getObject).toHaveBeenCalledTimes(2);

    // 2. Package at exact new totalBytes and archiveBytes upper bounds: admitted and published
    getObject.mockClear();
    const atLimitManifest = {
      format: "paperclip-skill-package/v1" as const,
      contentHash: "a".repeat(64),
      totalBytes: SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES,
      files: [{
        path: "SKILL.md",
        kind: "skill" as const,
        encoding: "utf8" as const,
        executable: false,
        size: SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES,
        sha256: "b".repeat(64),
      }],
    };
    const atLimitManifestBytes = skillPackageManifestBytes(atLimitManifest);
    const atLimitArchiveBytes = Buffer.alloc(SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES, 0x43);
    objects.set("limit-manifest.json", atLimitManifestBytes);
    objects.set("limit-archive.tar.gz", atLimitArchiveBytes);
    const atLimitId = randomUUID();
    const atLimit = await store.publication(makeVersion(atLimitId), {
      ...makeRow(atLimitId),
      contentHash: atLimitManifest.contentHash,
      storage: {
        format: "tar-gzip-v1" as const,
        provider: "s3",
        manifestKey: "limit-manifest.json",
        manifestBytes: atLimitManifestBytes.byteLength,
        manifestSha256: sha256(atLimitManifestBytes),
        archiveKey: "limit-archive.tar.gz",
        archiveBytes: atLimitArchiveBytes.byteLength,
        archiveSha256: sha256(atLimitArchiveBytes),
        fileCount: 1,
        totalBytes: SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES,
      },
    });
    expect(atLimit).not.toBeNull();
    expect(atLimit!.manifest.totalBytes).toBe(SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES);
    expect(atLimit!.archive.byteLength).toBe(SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES);
    expect(getObject).toHaveBeenCalledTimes(2);

    // 3. Receipts 1 byte above each new limit: rejected fail-closed (returns null without hitting storage)
    getObject.mockClear();
    const overTotalId = randomUUID();
    expect(await store.publication(
      makeVersion(overTotalId),
      makeRow(overTotalId, { totalBytes: SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES + 1 }),
    )).toBeNull();

    const overArchiveId = randomUUID();
    expect(await store.publication(
      makeVersion(overArchiveId),
      makeRow(overArchiveId, { archiveBytes: SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES + 1 }),
    )).toBeNull();

    const overManifestId = randomUUID();
    expect(await store.publication(
      makeVersion(overManifestId),
      makeRow(overManifestId, { manifestBytes: SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_MANIFEST_BYTES + 1 }),
    )).toBeNull();
    expect(getObject).not.toHaveBeenCalled();
  });
});
