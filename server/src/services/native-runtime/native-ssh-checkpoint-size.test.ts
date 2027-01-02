import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncRemoteRunnerDirectoryOut } from "./native-session-executor.js";

describe("syncRemoteRunnerDirectoryOut oversized checkpoint handling", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("reports runner_remote_checkpoint_archive_too_large when SSH stdout hits maxBuffer", async () => {
    const targetParent = await mkdtemp(join(tmpdir(), "paperclip-checkpoint-size-"));
    dirs.push(targetParent);
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "stdout maxBuffer length exceeded",
        pid: null,
        startedAt: new Date().toISOString(),
      });

    await expect(
      syncRemoteRunnerDirectoryOut({
        runner: { execute } as never,
        sourcePath: "/remote/.claude",
        targetPath: join(targetParent, "claude"),
        mode: 0o700,
      }),
    ).rejects.toThrow(/runner_remote_checkpoint_archive_too_large.*maxBuffer/i);
  });

  it("keeps runner_remote_checkpoint_failed for non-buffer checkpoint errors", async () => {
    const targetParent = await mkdtemp(join(tmpdir(), "paperclip-checkpoint-size-"));
    dirs.push(targetParent);
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "tar: Permission denied",
        pid: null,
        startedAt: new Date().toISOString(),
      });

    await expect(
      syncRemoteRunnerDirectoryOut({
        runner: { execute } as never,
        sourcePath: "/remote/.claude",
        targetPath: join(targetParent, "claude"),
        mode: 0o700,
      }),
    ).rejects.toThrow(/^runner_remote_checkpoint_failed$/);
  });
});
