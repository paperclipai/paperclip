import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasVerifiedFileManifestDigest,
  recordFileManifestVerification,
  relocateFileManifestVerification,
} from "../file-manifest-cache.js";
import {
  SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES,
  SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES,
  SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES,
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

  it("direct publication limits exceed the 256KB file-LRU cap to admit multi-file repository skills", () => {
    expect(SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES).toBeGreaterThan(SKILL_PACKAGE_VERSION_FILE_CACHE_MAX_ENTRY_BYTES);
    expect(SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_TOTAL_BYTES).toBeGreaterThanOrEqual(SKILL_PACKAGE_DIRECT_PUBLICATION_MAX_ARCHIVE_BYTES);
  });
});
