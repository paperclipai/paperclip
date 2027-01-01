import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { captureRemoteWorkspaceDirectory } from "./remote-workspace-snapshot-archive.js";
import {
  REMOTE_WORKSPACE_SANDBOX_DISK_FULL,
  restoreRemoteWorkspaceDirectory,
  type RemoteWorkspaceTarget,
} from "./remote-workspace-transport.js";

const exec = promisify(execFile);

describe("remote workspace restore transport performance and safety", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pc-restore-perf-")));
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  async function makeSandboxTarget(
    remoteCwd: string,
    hooks?: {
      onExecute?: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string } | undefined>;
      onSyncIn?: () => Promise<void>;
    },
  ): Promise<RemoteWorkspaceTarget> {
    await fs.mkdir(path.dirname(remoteCwd), { recursive: true });
    const transfer: NonNullable<CommandManagedRuntimeRunner["syncIn"]> = async (operations) => {
      await hooks?.onSyncIn?.();
      const results = [];
      for (const operation of operations) {
        let bytes = 0;
        for (const file of operation.files) {
          await fs.mkdir(path.dirname(file.targetPath), { recursive: true });
          await fs.cp(file.sourcePath, file.targetPath, { recursive: file.kind === "directory", force: true });
          if (file.kind === "file") bytes += (await fs.stat(file.targetPath)).size;
        }
        results.push({
          operationId: operation.operationId,
          filesTransferred: operation.files.length,
          bytesTransferred: bytes,
        });
      }
      return { operations: results };
    };
    const runner: CommandManagedRuntimeRunner = {
      execute: async (input) => {
        const override = await hooks?.onExecute?.(input.args ?? []);
        if (override) {
          return {
            ...override,
            timedOut: false,
            signal: null,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          };
        }
        try {
          const result = await exec(input.command, input.args ?? [], {
            cwd: input.cwd ?? path.dirname(remoteCwd),
            env: { ...process.env, ...input.env },
            timeout: input.timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
          });
          return {
            exitCode: 0,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: false,
            signal: null,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          };
        } catch (error) {
          const failed = error as { code?: number; stdout?: string; stderr?: string };
          return {
            exitCode: typeof failed.code === "number" ? failed.code : 1,
            stdout: failed.stdout ?? "",
            stderr: failed.stderr ?? "",
            timedOut: false,
            signal: null,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          };
        }
      },
      syncIn: transfer,
      syncOut: transfer,
    };
    return {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: path.dirname(remoteCwd),
      runner,
      provider: "daytona",
      leaseId: "lease-perf",
      sandboxId: "sandbox-perf",
      timeoutMs: 300_000,
    } as RemoteWorkspaceTarget;
  }

  async function buildFixtureArchive() {
    const sourceDir = path.join(scratch, "source");
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, "hello.txt"), "restored workspace payload\n");
    const archivePath = path.join(scratch, "workspace.pcws");
    const captured = await captureRemoteWorkspaceDirectory({ cwd: sourceDir, archivePath });
    return { archivePath, manifestDigest: captured.manifestDigest };
  }

  it("overlaps archive helper install with archive upload and short-circuits already-restored retries", async () => {
    const { archivePath, manifestDigest } = await buildFixtureArchive();
    const restoreRoot = path.join(scratch, "sandbox-parent", "workspace");
    const restorationIdentity = "a".repeat(64);

    let active = 0;
    let maxConcurrent = 0;
    let executeCount = 0;
    let syncInCount = 0;
    let releaseHelper!: () => void;
    const uploadEntered = new Promise<void>((resolve) => {
      releaseHelper = resolve;
    });

    const target = await makeSandboxTarget(restoreRoot, {
      onExecute: async (args) => {
        executeCount += 1;
        const isHelperInstall = args.some((arg) => arg.endsWith("archive.cjs")) && !args.includes("reclaim") && !args.includes("extract");
        if (isHelperInstall) {
          active += 1;
          maxConcurrent = Math.max(maxConcurrent, active);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              uploadEntered,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 1_000);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
            active -= 1;
          }
        }
        return undefined;
      },
      onSyncIn: async () => {
        syncInCount += 1;
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        releaseHelper();
        try {
          await Promise.resolve();
        } finally {
          active -= 1;
        }
      },
    });

    const coldStart = performance.now();
    await restoreRemoteWorkspaceDirectory({
      target,
      remoteCwd: restoreRoot,
      archivePath,
      manifestDigest,
      restorationIdentity,
      restorationEpoch: 1,
    });
    const coldMs = performance.now() - coldStart;

    expect(maxConcurrent).toBe(2);
    expect(executeCount).toBe(3);
    expect(syncInCount).toBe(1);
    expect(await fs.readFile(path.join(restoreRoot, "hello.txt"), "utf8")).toBe("restored workspace payload\n");

    executeCount = 0;
    syncInCount = 0;
    const retryStart = performance.now();
    await restoreRemoteWorkspaceDirectory({
      target,
      remoteCwd: restoreRoot,
      archivePath,
      manifestDigest,
      restorationIdentity,
      restorationEpoch: 1,
    });
    const retryMs = performance.now() - retryStart;

    expect(executeCount).toBe(1);
    expect(syncInCount).toBe(0);
    expect(await fs.readFile(path.join(restoreRoot, "hello.txt"), "utf8")).toBe("restored workspace payload\n");
    console.log(
      `[remote-ws-transport-perf] cold=${coldMs.toFixed(1)}ms (maxConcurrent=${maxConcurrent}, exec=3, syncIn=1) already_restored=${retryMs.toFixed(1)}ms (exec=${executeCount}, syncIn=${syncInCount})`,
    );
  });

  it("preserves archive_helper disk-full error precedence while settling concurrent upload failure", async () => {
    const { archivePath, manifestDigest } = await buildFixtureArchive();
    const restoreRoot = path.join(scratch, "sandbox-disk-full", "workspace");
    let uploadSettled = false;

    const target = await makeSandboxTarget(restoreRoot, {
      onExecute: async (args) => {
        const isHelperInstall = args.some((arg) => arg.endsWith("archive.cjs")) && !args.includes("reclaim") && !args.includes("extract");
        if (isHelperInstall) {
          return { exitCode: 1, stdout: "", stderr: REMOTE_WORKSPACE_SANDBOX_DISK_FULL };
        }
        return undefined;
      },
      onSyncIn: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        uploadSettled = true;
        throw new Error("synthetic_concurrent_upload_failure");
      },
    });

    await expect(
      restoreRemoteWorkspaceDirectory({
        target,
        remoteCwd: restoreRoot,
        archivePath,
        manifestDigest,
        restorationIdentity: "b".repeat(64),
        restorationEpoch: 1,
      }),
    ).rejects.toThrow(
      /^remote_workspace_operation_failed: operation=archive_helper; remote_workspace_restore_failed: stage=helper reason=sandbox_disk_full$/,
    );
    expect(uploadSettled).toBe(true);
  });
});
