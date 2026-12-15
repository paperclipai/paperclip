import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureRemoteWorkspaceDirectory,
  restoreRemoteWorkspaceArchive,
} from "./remote-workspace-snapshot-archive.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("remote workspace snapshot archive capture optimization", () => {
  it("captures and restores mixed small/large files and promisor git repos with exact digest parity", async () => {
    const root = await makeTempDir("pc-archive-perf-");
    const repo = path.join(root, "repo");
    await mkdir(path.join(repo, "src/nested"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Paperclip Test"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });

    // 64 small files (exercising the 16-slot prefetch window + 1 MiB write buffer)
    await Promise.all(
      Array.from({ length: 64 }, (_, i) =>
        writeFile(
          path.join(repo, "src/nested", `file-${String(i).padStart(3, "0")}.ts`),
          `export const n = ${i};\n${"x".repeat(1024)}\n`,
          { mode: i % 8 === 0 ? 0o755 : 0o644 },
        ),
      ),
    );
    // 1 large file (> 512 KiB, exercising direct streaming path alongside prefetched small files)
    const largePayload = Buffer.alloc(1_500_000, 0x5a);
    for (let i = 0; i < largePayload.length; i += 4096) largePayload[i] = i & 0xff;
    await writeFile(path.join(repo, "large.bin"), largePayload, { mode: 0o644 });
    await writeFile(path.join(repo, "empty.txt"), "", { mode: 0o644 });

    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo });
    execFileSync("git", ["repack", "-a", "-d", "-q"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/perf.git"], { cwd: repo });
    execFileSync("git", ["config", "extensions.partialclone", "origin"], { cwd: repo });
    execFileSync("git", ["config", "remote.origin.promisor", "true"], { cwd: repo });
    execFileSync("git", ["config", "remote.origin.partialclonefilter", "blob:none"], { cwd: repo });

    const archiveA = path.join(root, "a.pcws");
    const archiveB = path.join(root, "b.pcws");
    const first = await captureRemoteWorkspaceDirectory({ cwd: repo, archivePath: archiveA });
    const second = await captureRemoteWorkspaceDirectory({ cwd: repo, archivePath: archiveB });

    expect(first.manifestDigest).toBe(second.manifestDigest);
    expect(first.byteSize).toBe(second.byteSize);
    expect(first.entries).toBe(second.entries);
    expect(first.entries).toBeGreaterThan(68);

    const restored = path.join(root, "restored");
    await restoreRemoteWorkspaceArchive({
      archivePath: archiveA,
      targetDir: restored,
      expectedManifestDigest: first.manifestDigest,
    });

    const restoredLarge = await readFile(path.join(restored, "large.bin"));
    expect(createHash("sha256").update(restoredLarge).digest("hex"))
      .toBe(createHash("sha256").update(largePayload).digest("hex"));
    expect(await readFile(path.join(restored, "empty.txt"), "utf8")).toBe("");
    const execStat = await stat(path.join(restored, "src/nested/file-000.ts"));
    expect(execStat.mode & 0o777).toBe(0o755);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: restored, encoding: "utf8" })).toBe("");
  }, 30_000);

  it("handles pre-aborted signals cleanly without leaving a partial archive", async () => {
    const root = await makeTempDir("pc-archive-abort-");
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(src, "a.txt"), "hello");
    const archivePath = path.join(root, "aborted.pcws");
    const controller = new AbortController();
    controller.abort(new Error("cancelled_by_test"));

    await expect(
      captureRemoteWorkspaceDirectory({ cwd: src, archivePath, signal: controller.signal }),
    ).rejects.toThrow("cancelled_by_test");
    await expect(stat(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
