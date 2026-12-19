import * as childProcess from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runLocalGit, withShallowGitWorkspaceClone } from "./git-workspace-sync.js";

vi.mock("node:child_process", { spy: true });

it.each(["main", null])("allows 180 seconds for shallow clone disk steps (branch: %s)", async (branchName) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "paperclip-git-clone-timeout-"));
  try {
    await runLocalGit(repo, ["init", "-b", "main"]);
    await writeFile(path.join(repo, "tracked.txt"), "base\n");
    await runLocalGit(repo, ["add", "tracked.txt"]);
    await runLocalGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base"]);
    const headCommit = (await runLocalGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    const execSpy = vi.mocked(childProcess.execFile);
    execSpy.mockClear();
    try {
      await withShallowGitWorkspaceClone({
        localDir: repo,
        snapshot: { headCommit, branchName, originUrl: null, overlayPaths: [], deletedPaths: [], ignoredPaths: [] },
      }, async (cloneDir) => {
        await expect(readFile(path.join(cloneDir, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      });

      expect(execSpy.mock.calls.map((call) => [call[1]?.[2], (call[2] as childProcess.ExecFileOptions).timeout])).toEqual([
        ["update-ref", 10_000],
        ["init", 10_000],
        ["fetch", 180_000],
        ["checkout", 180_000],
        ["reset", 180_000],
        ["update-ref", 10_000],
      ]);
    } finally {
      execSpy.mockClear();
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
