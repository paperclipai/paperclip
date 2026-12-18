import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { packageSha256, type SkillPackageManifest } from "./skill-package-files.js";

const storeMocks = vi.hoisted(() => ({
  manifest: vi.fn(),
  withPackage: vi.fn(),
  readVersionFile: vi.fn(),
  descriptor: vi.fn(),
  publication: vi.fn(),
  versionFiles: vi.fn(),
}));

vi.mock("./skill-package-store.js", () => ({
  skillPackageStore: () => storeMocks,
  skillVersionUsesWholePackage: () => true,
}));

import { skillPackageRuntime } from "./skill-package-runtime.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  while (tempRoots.length) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("skillPackageRuntime.prepare().populate", () => {
  it("populates files concurrently with bounded concurrency, deduplicated mkdirs, and exact read-only modes", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "paperclip-skill-populate-"));
    tempRoots.push(root);
    const sourceDir = path.join(root, "pkg-source");
    const stagingDir = path.join(root, "staging");
    await fs.mkdir(stagingDir, { recursive: true });

    const manifestFiles: SkillPackageManifest["files"] = [];
    const expectedContents = new Map<string, { body: string; executable: boolean }>();

    // Create 32 files across 3 subdirectories (mix of executable and regular).
    for (let i = 0; i < 32; i++) {
      const sub = `group-${i % 3}`;
      const rel = i === 0 ? "SKILL.md" : `${sub}/file-${String(i).padStart(2, "0")}.txt`;
      const executable = i % 4 === 1;
      const body = `skill-content-${i}\n`;
      const abs = path.join(sourceDir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, body);
      expectedContents.set(rel, { body, executable });
      manifestFiles.push({
        path: rel,
        kind: i === 0 ? "skill" : executable ? "script" : "reference",
        encoding: "utf8",
        executable,
        size: Buffer.byteLength(body),
        sha256: packageSha256(body),
      });
    }

    const manifest: SkillPackageManifest = {
      format: "paperclip-skill-package/v1",
      contentHash: "a".repeat(64),
      totalBytes: manifestFiles.reduce((sum, f) => sum + f.size, 0),
      files: manifestFiles,
    };

    storeMocks.manifest.mockResolvedValue(manifest);
    storeMocks.withPackage.mockImplementation(
      async (_companyId: string, _packageId: string, action: (pkgRoot: string) => Promise<void>) =>
        action(sourceDir),
    );

    const version = {
      id: "ver-1",
      companyId: "company-1",
      companySkillId: "skill-1",
      packageSnapshotId: "pkg-1",
      repositorySnapshotId: null,
      repositorySkillPath: null,
      packageFileMap: null,
    } as never;

    const prepared = await skillPackageRuntime({} as Db).prepare(version);

    let inFlight = 0;
    let peakInFlight = 0;
    const realCopyFile = fs.copyFile.bind(fs);
    const copySpy = vi.spyOn(fs, "copyFile").mockImplementation(async (src, dest, mode) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      // Small yield so concurrent callers overlap deterministically.
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        return await realCopyFile(src, dest, mode);
      } finally {
        inFlight--;
      }
    });
    const mkdirSpy = vi.spyOn(fs, "mkdir");

    await prepared.populate(stagingDir);

    // Must run concurrently (> 1) and stay bounded (<= 24).
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(24);
    expect(copySpy).toHaveBeenCalledTimes(32);

    // Only the 3 unique subdirectories under stagingDir should be mkdir'd, not 24 times.
    const stagingMkdirs = mkdirSpy.mock.calls.filter(([dir]) => String(dir).startsWith(stagingDir));
    expect(stagingMkdirs).toHaveLength(3);

    // Every file must have exact content and read-only mode (0o555 exec / 0o444 non-exec).
    for (const [rel, { body, executable }] of expectedContents) {
      const target = path.join(stagingDir, rel);
      expect(await fs.readFile(target, "utf8")).toBe(body);
      const stat = await fs.stat(target);
      expect(stat.mode & 0o777).toBe(executable ? 0o555 : 0o444);
    }
  });

  it("propagates copy errors cleanly without hanging the concurrency limiter", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "paperclip-skill-populate-err-"));
    tempRoots.push(root);
    const sourceDir = path.join(root, "pkg-source");
    const stagingDir = path.join(root, "staging");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(stagingDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, "SKILL.md"), "# ok\n");

    const manifest: SkillPackageManifest = {
      format: "paperclip-skill-package/v1",
      contentHash: "b".repeat(64),
      totalBytes: 10,
      files: [
        { path: "SKILL.md", kind: "skill", encoding: "utf8", executable: false, size: 5, sha256: packageSha256("# ok\n") },
        { path: "missing.txt", kind: "reference", encoding: "utf8", executable: false, size: 5, sha256: packageSha256("12345") },
      ],
    };

    storeMocks.manifest.mockResolvedValue(manifest);
    storeMocks.withPackage.mockImplementation(
      async (_companyId: string, _packageId: string, action: (pkgRoot: string) => Promise<void>) =>
        action(sourceDir),
    );

    const version = {
      id: "ver-2",
      companyId: "company-1",
      companySkillId: "skill-1",
      packageSnapshotId: "pkg-2",
      repositorySnapshotId: null,
      repositorySkillPath: null,
      packageFileMap: null,
    } as never;

    const prepared = await skillPackageRuntime({} as Db).prepare(version);
    await expect(prepared.populate(stagingDir)).rejects.toThrow();
  });
});
