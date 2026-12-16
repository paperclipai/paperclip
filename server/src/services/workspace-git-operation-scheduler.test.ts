import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkspaceGitOperationScheduler,
  WORKSPACE_GIT_SCAN_ERROR_CODES,
  WorkspaceGitScanError,
  workspaceGitSchedulerOptionsFromEnv,
  type WorkspaceGitRunner,
} from "./workspace-git-operation-scheduler.js";
import {
  currentProcessSpaceHash,
  observedProcessStartedAt,
} from "./controller-process-identity.js";
import { WORKSPACE_GIT_SCAN_SATURATED_CODE } from "@paperclipai/adapter-utils/git-workspace-sync";

const tempPaths: string[] = [];

async function makeWorkspace(name = "workspace"): Promise<string> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-scheduler-"));
  tempPaths.push(parent);
  const workspace = path.join(parent, name);
  await fs.mkdir(workspace, { recursive: true });
  return workspace;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function scanInput(workspacePath: string, suffix: string, fairnessKeys: string[] = []) {
  return {
    workspacePath,
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", suffix],
    operation: "test.changed_files",
    fairnessKeys,
    cacheTtlMs: 0,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempPaths.splice(0).map((tempPath) => fs.rm(tempPath, { recursive: true, force: true })));
});

it("streams with backpressure and waits for an active sink before releasing cancellation", async () => {
  const workspace = await makeWorkspace();
  const entered = deferred();
  const release = deferred();
  const scheduler = createWorkspaceGitOperationScheduler({
    gitBinary: process.execPath,
    gitArgsPrefix: ["-e", "process.stdout.write(Buffer.alloc(1024*1024)); setInterval(()=>{},1000)", "--"],
    concurrency: 1,
    killGraceMs: 10,
  });
  const controller = new AbortController();
  let settled = false;
  const pending = scheduler.run({
    ...scanInput(workspace, "stream"), signal: controller.signal, maxStdoutBytes: 1,
    onStdout: async (chunk) => {
      expect(chunk.length).toBeLessThanOrEqual(64 * 1024);
      entered.resolve();
      await release.promise;
    },
  });
  const observed = pending.catch((error) => { settled = true; return error; });
  await entered.promise;
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(settled).toBe(false);
  expect(scheduler.snapshot().activeCount).toBe(1);
  release.resolve();
  expect(await observed).toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled });
  expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 });
});

it("does not coalesce or cache caller-owned streaming sinks and fails on a sink error", async () => {
  const workspace = await makeWorkspace();
  const scheduler = createWorkspaceGitOperationScheduler({
    gitBinary: process.execPath, gitArgsPrefix: ["-e", "process.stdout.write('path\\0')", "--"], concurrency: 1,
  });
  const bytes = [0, 0];
  await Promise.all(bytes.map((_, index) => scheduler.run({
    ...scanInput(workspace, "same"), cacheTtlMs: 10000, maxStdoutBytes: 1,
    onStdout: (chunk) => { bytes[index] += chunk.length; },
  })));
  expect(bytes).toEqual([5, 5]);
  expect(scheduler.snapshot()).toMatchObject({ cacheEntryCount: 0, totals: { started: 2, singleFlightJoins: 0 } });
  await expect(scheduler.run({
    ...scanInput(workspace, "same"), onStdout: () => { throw new Error("disk full"); },
  })).rejects.toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.failed });
  expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 });
});

describe("WorkspaceGitOperationScheduler", () => {
  it("loads bounded process defaults and overrides from the environment", () => {
    expect(workspaceGitSchedulerOptionsFromEnv({})).toEqual({
      concurrency: 2,
      queueCapacity: 32,
      timeoutMs: 8_000,
      defaultCacheTtlMs: 10_000,
      maxCacheBytes: 8 * 1024 * 1024,
    });
    expect(workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_WORKSPACE_GIT_SCAN_CONCURRENCY: "4",
      PAPERCLIP_WORKSPACE_GIT_SCAN_QUEUE_CAPACITY: "12",
      PAPERCLIP_WORKSPACE_GIT_SCAN_TIMEOUT_MS: "5000",
      PAPERCLIP_WORKSPACE_GIT_SCAN_CACHE_TTL_MS: "7000",
    })).toEqual({
      concurrency: 4,
      queueCapacity: 12,
      timeoutMs: 5_000,
      defaultCacheTtlMs: 7_000,
      maxCacheBytes: 8 * 1024 * 1024,
    });
  });

  it("divides container git concurrency and cache byte budgets across web and worker roles", () => {
    // 1 web + 1 worker with default container budget
    const web1x1 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "web",
      PAPERCLIP_WORKER_COUNT: "1",
    });
    const worker1x1 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "1",
    });
    expect(web1x1.concurrency).toBe(1);
    expect(worker1x1.concurrency).toBe(1);
    expect(web1x1.concurrency + worker1x1.concurrency).toBeLessThanOrEqual(2);
    expect(web1x1.maxCacheBytes + worker1x1.maxCacheBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(web1x1.maxCacheBytes).toBeLessThan(worker1x1.maxCacheBytes);

    // 1 web + 6 workers with explicit container concurrency & cache caps
    const containerConc = 8;
    const containerCache = 16 * 1024 * 1024;
    const web1x6 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "web",
      PAPERCLIP_WEB_COUNT: "1",
      PAPERCLIP_WORKER_COUNT: "6",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: String(containerConc),
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: String(containerCache),
    });
    const worker1x6 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WEB_COUNT: "1",
      PAPERCLIP_WORKER_COUNT: "6",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: String(containerConc),
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: String(containerCache),
    });
    expect(web1x6.concurrency).toBeGreaterThanOrEqual(1);
    expect(web1x6.concurrency).toBeLessThanOrEqual(2);
    expect(worker1x6.concurrency).toBe(1);
    expect(web1x6.concurrency + 6 * worker1x6.concurrency).toBeLessThanOrEqual(containerConc);
    expect(web1x6.maxCacheBytes + 6 * worker1x6.maxCacheBytes).toBeLessThanOrEqual(containerCache);

    // 2 web + 8 workers with larger container cap
    const web2x8 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "web",
      PAPERCLIP_WEB_COUNT: "2",
      PAPERCLIP_WORKER_COUNT: "8",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "20",
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: String(20 * 1024 * 1024),
    });
    const worker2x8 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WEB_COUNT: "2",
      PAPERCLIP_WORKER_COUNT: "8",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "20",
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: String(20 * 1024 * 1024),
    });
    expect(web2x8.concurrency).toBe(2);
    expect(worker2x8.concurrency).toBe(2);
    expect(2 * web2x8.concurrency + 8 * worker2x8.concurrency).toBeLessThanOrEqual(20);
    expect(2 * web2x8.maxCacheBytes + 8 * worker2x8.maxCacheBytes).toBeLessThanOrEqual(20 * 1024 * 1024);

    // role=all with workerCount > 1 divides evenly
    const all4 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "all",
      PAPERCLIP_WORKER_COUNT: "4",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "12",
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: String(8 * 1024 * 1024),
    });
    expect(all4.concurrency).toBe(3);
    expect(all4.maxCacheBytes).toBe(2 * 1024 * 1024);
  });

  it("handles tiny container caps, explicit per-process concurrency override, and invalid env values safely", () => {
    // Tiny cap below process count activates a shared cross-process container permit cap
    const tinyWorker = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "6",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "2",
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: "0",
      PAPERCLIP_HOME: "/tmp/paperclip-home-test",
    });
    expect(tinyWorker.concurrency).toBe(1);
    expect(tinyWorker.containerConcurrencyCap).toBe(2);
    expect(tinyWorker.containerPermitDir).toBe(path.join("/tmp/paperclip-home-test", "locks", "workspace-git-permits"));
    expect(tinyWorker.maxCacheBytes).toBe(0);

    // Default container cap (2) with 1 web + 6 workers also enforces containerConcurrencyCap=2
    const defaultWorker1x6 = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "6",
    });
    expect(defaultWorker1x6.concurrency).toBe(1);
    expect(defaultWorker1x6.containerConcurrencyCap).toBe(2);

    // Explicit per-process PAPERCLIP_WORKSPACE_GIT_SCAN_CONCURRENCY wins over container split
    const overridden = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "6",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "8",
      PAPERCLIP_WORKSPACE_GIT_SCAN_CONCURRENCY: "5",
    });
    expect(overridden.concurrency).toBe(5);
    expect(overridden.containerConcurrencyCap).toBeUndefined();

    // Invalid env values do not throw (safe at module import) and fall back cleanly
    const invalid = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "bogus",
      PAPERCLIP_WORKER_COUNT: "-3",
      PAPERCLIP_WEB_COUNT: "abc",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "0",
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: "-100",
    });
    expect(invalid).toEqual({
      concurrency: 2,
      queueCapacity: 32,
      timeoutMs: 8_000,
      defaultCacheTtlMs: 10_000,
      maxCacheBytes: 8 * 1024 * 1024,
    });
  });

  it("enforces containerConcurrencyCap across 1 web + 6 workers so aggregate active scans never exceed the cap", async () => {
    const workspace = await makeWorkspace();
    const permitDir = path.join(path.dirname(workspace), "permits");
    let activeAcrossContainer = 0;
    let peakAcrossContainer = 0;
    const releases: Array<() => void> = [];

    const makeRoleScheduler = (role: "web" | "worker") => {
      const options = workspaceGitSchedulerOptionsFromEnv({
        PAPERCLIP_PROCESS_ROLE: role,
        PAPERCLIP_WEB_COUNT: "1",
        PAPERCLIP_WORKER_COUNT: "6",
        PAPERCLIP_CONTAINER_GIT_PERMIT_DIR: permitDir,
      });
      expect(options.concurrency).toBe(1);
      expect(options.containerConcurrencyCap).toBe(2);
      return createWorkspaceGitOperationScheduler({
        ...options,
        runner: () => new Promise((resolve) => {
          activeAcrossContainer += 1;
          peakAcrossContainer = Math.max(peakAcrossContainer, activeAcrossContainer);
          releases.push(() => {
            activeAcrossContainer -= 1;
            resolve({ stdout: "ok", stderr: "" });
          });
        }),
      });
    };

    const schedulers = [
      makeRoleScheduler("web"),
      ...Array.from({ length: 6 }, () => makeRoleScheduler("worker")),
    ];
    expect(schedulers[0]!.snapshot().limits.containerConcurrencyCap).toBe(2);

    const pending = schedulers.map((scheduler, index) => scheduler.run(scanInput(workspace, `proc-${index}`)));

    await vi.waitFor(() => expect(releases).toHaveLength(2));
    // Give the remaining 5 contenders time to attempt acquisition; cap must still hold strictly at 2.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(peakAcrossContainer).toBe(2);
    expect(activeAcrossContainer).toBe(2);

    for (let completed = 0; completed < pending.length; completed += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()?.();
    }
    await Promise.all(pending);

    expect(peakAcrossContainer).toBe(2);
    expect(activeAcrossContainer).toBe(0);
    expect(await fs.readdir(permitDir)).toEqual([]);
  });

  it("reclaims stale container permits from crashed processes and handles abort/timeout cleanly", async () => {
    const workspace = await makeWorkspace();
    const permitDir = path.join(path.dirname(workspace), "permits-recovery");
    await fs.mkdir(permitDir, { recursive: true });

    // Spawn a short-lived child process so we have a guaranteed dead PID.
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(child, "exit");
    const deadPid = child.pid!;

    await fs.writeFile(
      path.join(permitDir, "slot-0.lock"),
      JSON.stringify({
        pid: deadPid,
        hostHash: currentProcessSpaceHash(),
        token: "crashed-holder",
        expiresAt: Date.now() + 60_000,
        childProcessGroupId: null,
        childStartedAt: null,
      }),
      "utf8",
    );

    const holderGate = deferred<void>();
    const holderEntered = deferred<void>();
    const schedulerA = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      containerConcurrencyCap: 1,
      containerPermitDir: permitDir,
      runner: async () => {
        holderEntered.resolve();
        await holderGate.promise;
        return { stdout: "a", stderr: "" };
      },
    });
    const schedulerB = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      containerConcurrencyCap: 1,
      containerPermitDir: permitDir,
      runner: async () => ({ stdout: "b", stderr: "" }),
    });

    // schedulerA immediately reclaims deadPid's stale slot and runs.
    const activeA = schedulerA.run(scanInput(workspace, "a"));
    await holderEntered.promise;

    // While schedulerA holds the sole container permit, an aborted contender cancels cleanly.
    const abortController = new AbortController();
    const abortedB = schedulerB.run({
      ...scanInput(workspace, "b-abort"),
      signal: abortController.signal,
    }).catch((error) => error);
    await vi.waitFor(() => expect(schedulerB.snapshot().activeCount).toBe(1));
    abortController.abort();
    await expect(abortedB).resolves.toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled });
    await vi.waitFor(() => expect(schedulerB.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 }));

    // A short-timeout contender times out with 504 instead of bypassing the cap.
    await expect(schedulerB.run({
      ...scanInput(workspace, "b-timeout"),
      timeoutMs: 50,
    })).rejects.toMatchObject({
      status: 504,
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.timeout,
    });
    expect(schedulerB.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 });

    holderGate.resolve();
    await expect(activeA).resolves.toMatchObject({ stdout: "a" });
    expect(await fs.readdir(permitDir)).toEqual([]);
  });

  it("keeps permit release pending when slot mutex is contended past 250ms so finished scans never strand a slot", async () => {
    const workspace = await makeWorkspace();
    const permitDir = path.join(path.dirname(workspace), "permits-mutex-contention");
    await fs.mkdir(permitDir, { recursive: true });
    const entered = deferred<void>();
    const finishScan = deferred<void>();

    const scheduler = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      containerConcurrencyCap: 1,
      containerPermitDir: permitDir,
      runner: async () => {
        entered.resolve();
        await finishScan.promise;
        return { stdout: "done", stderr: "" };
      },
    });

    const scanPromise = scheduler.run(scanInput(workspace, "contended-release"));
    await entered.promise;

    // Simulate another worker holding slot-0.lock.mu for 350ms (> old 250ms retry cap)
    // right as the scan finishes and attempts to release its permit.
    const muPath = path.join(permitDir, "slot-0.lock.mu");
    await fs.writeFile(
      muPath,
      JSON.stringify({
        pid: process.pid,
        hostHash: currentProcessSpaceHash(),
        token: "slow-fs-contender",
        expiresAt: Date.now() + 5_000,
      }),
      { flag: "wx", encoding: "utf8" },
    );

    finishScan.resolve();
    await new Promise((resolve) => setTimeout(resolve, 350));
    await fs.unlink(muPath);

    await expect(scanPromise).resolves.toMatchObject({ stdout: "done" });
    await vi.waitFor(() => expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 }));
    expect(await fs.readdir(permitDir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("tracks spawned child PGID, stops orphaned detached git groups before reclaiming, and never kills recycled PIDs", async () => {
    const workspace = await makeWorkspace();
    const permitDir = path.join(path.dirname(workspace), "permits-pgid");
    await fs.mkdir(permitDir, { recursive: true });

    // 1. Verify createSpawnRunner records childProcessGroupId & childStartedAt in the permit file while running.
    const pidFile = path.join(path.dirname(workspace), "live-child.pid");
    const spawnScheduler = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      containerConcurrencyCap: 1,
      containerPermitDir: permitDir,
      killGraceMs: 50,
      gitBinary: process.execPath,
      gitArgsPrefix: [
        "-e",
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
        "--",
      ],
    });
    const controller = new AbortController();
    const runningScan = spawnScheduler.run({
      ...scanInput(workspace, "track-pgid"),
      signal: controller.signal,
    }).catch((error) => error);

    await vi.waitFor(async () => {
      const raw = await fs.readFile(path.join(permitDir, "slot-0.lock"), "utf8");
      const parsed = JSON.parse(raw) as { childProcessGroupId: number | null; childStartedAt: string | null };
      const expectedPid = Number(await fs.readFile(pidFile, "utf8"));
      expect(parsed.childProcessGroupId).toBe(expectedPid);
      expect(typeof parsed.childStartedAt).toBe("string");
    });
    controller.abort();
    await expect(runningScan).resolves.toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled });
    await vi.waitFor(() => expect(spawnScheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 }));
    expect(await fs.readdir(permitDir)).toEqual([]);

    // 2. Crashed worker with still-running detached child group (ignoring SIGTERM):
    //    contender must stop and await -pgid BEFORE acquiring the permit and starting its own scan.
    const exitedOwner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(exitedOwner, "exit");
    const deadOwnerPid = exitedOwner.pid!;

    const orphan = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
      stdio: "ignore",
      detached: true,
    });
    await once(orphan, "spawn");
    const orphanExit = once(orphan, "exit");
    try {
      const orphanStartMs = await observedProcessStartedAt(orphan.pid!);
      expect(orphanStartMs).not.toBeNull();
      await fs.writeFile(
        path.join(permitDir, "slot-0.lock"),
        JSON.stringify({
          pid: deadOwnerPid,
          hostHash: currentProcessSpaceHash(),
          token: "crashed-with-orphan",
          expiresAt: Date.now() + 60_000,
          childProcessGroupId: orphan.pid!,
          childStartedAt: new Date(orphanStartMs!).toISOString(),
        }),
        "utf8",
      );

      let orphanAliveWhenNextStarted = true;
      const contender = createWorkspaceGitOperationScheduler({
        concurrency: 1,
        containerConcurrencyCap: 1,
        containerPermitDir: permitDir,
        killGraceMs: 50,
        runner: async () => {
          try {
            process.kill(-orphan.pid!, 0);
            orphanAliveWhenNextStarted = true;
          } catch {
            orphanAliveWhenNextStarted = false;
          }
          return { stdout: "reclaimed", stderr: "" };
        },
      });
      await expect(contender.run(scanInput(workspace, "after-orphan"))).resolves.toMatchObject({
        stdout: "reclaimed",
      });
      await orphanExit;
      expect(orphanAliveWhenNextStarted).toBe(false);
    } finally {
      try { process.kill(-orphan.pid!, "SIGKILL"); } catch { /* already gone */ }
    }

    // 3. Recycled PID safety: mismatched childStartedAt must NEVER signal the unrelated live process.
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      stdio: "ignore",
      detached: true,
    });
    await once(unrelated, "spawn");
    try {
      const unrelatedStartMs = await observedProcessStartedAt(unrelated.pid!);
      expect(unrelatedStartMs).not.toBeNull();
      await fs.writeFile(
        path.join(permitDir, "slot-0.lock"),
        JSON.stringify({
          pid: deadOwnerPid,
          hostHash: currentProcessSpaceHash(),
          token: "stale-recycled-pid",
          expiresAt: Date.now() + 60_000,
          childProcessGroupId: unrelated.pid!,
          childStartedAt: new Date(unrelatedStartMs! - 10_000).toISOString(),
        }),
        "utf8",
      );

      const safeContender = createWorkspaceGitOperationScheduler({
        concurrency: 1,
        containerConcurrencyCap: 1,
        containerPermitDir: permitDir,
        runner: async () => ({ stdout: "safe", stderr: "" }),
      });
      await expect(safeContender.run(scanInput(workspace, "recycled"))).resolves.toMatchObject({ stdout: "safe" });
      // Unrelated process must still be alive!
      expect(() => process.kill(unrelated.pid!, 0)).not.toThrow();
    } finally {
      const unrelatedExit = once(unrelated, "exit");
      try { process.kill(-unrelated.pid!, "SIGKILL"); } catch { /* ignore */ }
      await unrelatedExit;
    }
    expect(await fs.readdir(permitDir)).toEqual([]);
  });

  it("exposes effective limits in snapshot() and enforces saturation and cache eviction under divided worker budgets", async () => {
    const workspace = await makeWorkspace();
    const envOptions = workspaceGitSchedulerOptionsFromEnv({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "6",
      PAPERCLIP_CONTAINER_GIT_MAX_CONCURRENT: "8",
      PAPERCLIP_CONTAINER_GIT_CACHE_MAX_BYTES: "600",
      PAPERCLIP_WORKSPACE_GIT_SCAN_QUEUE_CAPACITY: "1",
    });
    expect(envOptions.concurrency).toBe(1);
    expect(envOptions.maxCacheBytes).toBe(80);

    const releases: Array<() => void> = [];
    let peakActive = 0;
    let active = 0;
    const scheduler = createWorkspaceGitOperationScheduler({
      ...envOptions,
      runner: ({ args }) => new Promise((resolve) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        const label = args.at(-1) ?? "";
        releases.push(() => {
          active -= 1;
          resolve({ stdout: label.repeat(20), stderr: "" });
        });
      }),
    });

    expect(scheduler.snapshot().limits).toEqual({
      concurrency: 1,
      containerConcurrencyCap: null,
      queueCapacity: 1,
      maxCacheEntries: 64,
      maxCacheBytes: 80,
    });

    // Concurrency=1 + queueCapacity=1 => 1 running, 1 queued, 3rd saturates immediately
    const first = scheduler.run({ ...scanInput(workspace, "aaaa"), cacheTtlMs: 5_000 });
    await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(1));
    const second = scheduler.run({ ...scanInput(workspace, "bbbb"), cacheTtlMs: 5_000 });
    await vi.waitFor(() => expect(scheduler.snapshot().queuedCount).toBe(1));

    await expect(scheduler.run(scanInput(workspace, "cccc"))).rejects.toMatchObject({
      status: 503,
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.saturated,
    });

    releases.shift()?.();
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases.shift()?.();
    await Promise.all([first, second]);

    expect(peakActive).toBe(1);
    // Each stdout is 80 bytes and maxCacheBytes is 80, so writing the second evicts the first
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 0,
      queuedCount: 0,
      cacheEntryCount: 1,
      cacheBytes: 80,
      totals: { started: 2, succeeded: 2, saturated: 1 },
    });
  });

  it("enforces process-wide concurrency across unrelated fairness keys", async () => {
    const workspace = await makeWorkspace();
    const releases: Array<() => void> = [];
    let active = 0;
    let peakActive = 0;
    const runner: WorkspaceGitRunner = () => new Promise((resolve) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      releases.push(() => {
        active -= 1;
        resolve({ stdout: "", stderr: "" });
      });
    });
    const scheduler = createWorkspaceGitOperationScheduler({ concurrency: 2, queueCapacity: 8, runner });

    const requests = Array.from({ length: 6 }, (_, index) => scheduler.run(scanInput(
      workspace,
      String(index),
      [`company:${index}`, `actor:${index}`, `issue:${index}`],
    )));

    await vi.waitFor(() => expect(scheduler.snapshot()).toMatchObject({ activeCount: 2, queuedCount: 4 }));
    for (let completed = 0; completed < requests.length; completed += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()?.();
    }
    await Promise.all(requests);

    expect(peakActive).toBe(2);
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedCount: 0, inFlightCount: 0 });
  });

  it("honors per-operation deadlines and keeps different execution bounds out of one flight", async () => {
    const workspace = await makeWorkspace();
    const observedTimeouts: number[] = [];
    const runner: WorkspaceGitRunner = async (input) => {
      observedTimeouts.push(input.timeoutMs);
      return { stdout: "", stderr: "" };
    };
    const scheduler = createWorkspaceGitOperationScheduler({
      concurrency: 2,
      timeoutMs: 8_000,
      runner,
    });
    const input = scanInput(workspace, "same");

    await Promise.all([
      scheduler.run({ ...input, timeoutMs: 10_000, maxStdoutBytes: 1024 }),
      scheduler.run({ ...input, timeoutMs: 12_000, maxStdoutBytes: 1024 }),
    ]);

    expect(observedTimeouts.sort((a, b) => a - b)).toEqual([10_000, 12_000]);
    expect(scheduler.snapshot().totals.singleFlightJoins).toBe(0);
  });

  it("bounds the queue and fails excess work immediately with a typed retryable error", async () => {
    const workspace = await makeWorkspace();
    const releases: Array<() => void> = [];
    const runner: WorkspaceGitRunner = () => new Promise((resolve) => {
      releases.push(() => resolve({ stdout: "", stderr: "" }));
    });
    const scheduler = createWorkspaceGitOperationScheduler({ concurrency: 1, queueCapacity: 1, runner });

    const active = scheduler.run(scanInput(workspace, "active"));
    await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(1));
    const queued = scheduler.run(scanInput(workspace, "queued"));
    await vi.waitFor(() => expect(scheduler.snapshot().queuedCount).toBe(1));

    await expect(scheduler.run(scanInput(workspace, "rejected"))).rejects.toMatchObject({
      status: 503,
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.saturated,
      details: expect.objectContaining({ retryable: true }),
    });
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 1, queuedCount: 1 });

    releases.shift()?.();
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases.shift()?.();
    await Promise.all([active, queued]);
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedCount: 0, inFlightCount: 0 });
  });

  it("coalesces the same canonical key and cleans single-flight state after success and failure", async () => {
    const workspace = await makeWorkspace();
    const alias = `${workspace}-alias`;
    await fs.symlink(workspace, alias, "dir");
    tempPaths.push(alias);
    const gate = deferred<void>();
    let calls = 0;
    let shouldFail = false;
    const runner: WorkspaceGitRunner = async () => {
      calls += 1;
      await gate.promise;
      if (shouldFail) throw new Error("synthetic failure");
      return { stdout: "shared", stderr: "" };
    };
    const scheduler = createWorkspaceGitOperationScheduler({ runner, defaultCacheTtlMs: 0 });

    const first = scheduler.run(scanInput(workspace, "same"));
    // Wait for the first request to register as the single-flight leader before
    // the alias request starts. Both requests call fs.realpath concurrently, so
    // without this barrier the symlink alias can resolve first and become the
    // leader. That race makes the leader and joiner order non-deterministic.
    await vi.waitFor(() => expect(scheduler.snapshot().inFlightCount).toBe(1));
    const joined = scheduler.run(scanInput(alias, "same"));
    await vi.waitFor(() => expect(scheduler.snapshot().totals.singleFlightJoins).toBe(1));
    expect(calls).toBe(1);
    gate.resolve();
    const results = await Promise.all([first, joined]);
    expect(results).toEqual([
      expect.objectContaining({ stdout: "shared" }),
      expect.objectContaining({ stdout: "shared" }),
    ]);
    expect(results.map((result) => result.singleFlightJoined).sort()).toEqual([false, true]);

    shouldFail = true;
    await expect(scheduler.run(scanInput(workspace, "failure"))).rejects.toMatchObject({
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.failed,
    });
    shouldFail = false;
    await expect(scheduler.run(scanInput(workspace, "failure"))).resolves.toMatchObject({ stdout: "shared" });
    expect(calls).toBe(3);
    expect(scheduler.snapshot().inFlightCount).toBe(0);
  });

  it("starts a fresh scan after a file changes while an older scan is still running", async () => {
    const workspace = await makeWorkspace();
    const firstCaptured = deferred();
    const releaseFirst = deferred();
    let calls = 0;
    const runner: WorkspaceGitRunner = async () => {
      calls += 1;
      const files = await fs.readdir(workspace);
      if (calls === 1) {
        firstCaptured.resolve();
        await releaseFirst.promise;
      }
      return { stdout: files.join("\n"), stderr: "" };
    };
    const scheduler = createWorkspaceGitOperationScheduler({ runner, concurrency: 2 });
    const input = scanInput(workspace, "freshness");

    const earlier = scheduler.run(input);
    await firstCaptured.promise;
    await fs.writeFile(path.join(workspace, "unsaved.txt"), "keep this work\n");
    const fresh = await scheduler.run({ ...input, bypassSingleFlight: true });
    releaseFirst.resolve();

    expect((await earlier).stdout).toBe("");
    expect(fresh).toMatchObject({ stdout: "unsaved.txt", cacheHit: false, singleFlightJoined: false });
    expect(scheduler.snapshot()).toMatchObject({
      cacheEntryCount: 0,
      totals: { started: 2, singleFlightJoins: 0 },
    });
  });

  it("serves cached results until TTL expiry and evicts least-recently-used entries", async () => {
    const firstWorkspace = await makeWorkspace("same-name");
    const secondWorkspace = await makeWorkspace("same-name");
    const thirdWorkspace = await makeWorkspace("same-name");
    let now = 1_000;
    let calls = 0;
    const runner: WorkspaceGitRunner = async ({ canonicalWorkspacePath }) => {
      calls += 1;
      return { stdout: `${canonicalWorkspacePath}:${calls}`, stderr: "" };
    };
    const scheduler = createWorkspaceGitOperationScheduler({
      runner,
      now: () => now,
      defaultCacheTtlMs: 100,
      maxCacheEntries: 2,
    });
    const cacheable = (workspacePath: string) => ({
      ...scanInput(workspacePath, "same"),
      cacheTtlMs: 100,
    });

    const first = await scheduler.run(cacheable(firstWorkspace));
    const cacheHit = await scheduler.run(cacheable(firstWorkspace));
    expect(cacheHit).toMatchObject({ stdout: first.stdout, cacheHit: true });
    expect(calls).toBe(1);

    const bypass = await scheduler.run({ ...cacheable(firstWorkspace), cacheTtlMs: 0 });
    expect(bypass.cacheHit).toBe(false);
    expect(calls).toBe(2);

    now += 101;
    await scheduler.run(cacheable(firstWorkspace));
    expect(calls).toBe(3);
    await scheduler.run(cacheable(secondWorkspace));
    // Touch the first entry, then force the second (the LRU) out.
    await scheduler.run(cacheable(firstWorkspace));
    await scheduler.run(cacheable(thirdWorkspace));
    expect(scheduler.snapshot().cacheEntryCount).toBe(2);
    await scheduler.run(cacheable(secondWorkspace));
    expect(calls).toBe(6);
  });

  it("keeps identical display paths in different canonical workspaces isolated", async () => {
    const firstWorkspace = await makeWorkspace("repo");
    const secondWorkspace = await makeWorkspace("repo");
    let calls = 0;
    const scheduler = createWorkspaceGitOperationScheduler({
      runner: async ({ canonicalWorkspacePath }) => {
        calls += 1;
        return { stdout: canonicalWorkspacePath, stderr: "" };
      },
      defaultCacheTtlMs: 1_000,
    });

    const [first, second] = await Promise.all([
      scheduler.run({ ...scanInput(firstWorkspace, "same"), cacheTtlMs: 1_000 }),
      scheduler.run({ ...scanInput(secondWorkspace, "same"), cacheTtlMs: 1_000 }),
    ]);

    expect(first.stdout).not.toBe(second.stdout);
    expect(first.workspaceHash).not.toBe(second.workspaceHash);
    expect(calls).toBe(2);
  });

  it("does not let a repeatedly served fairness group monopolize the next slot", async () => {
    const workspace = await makeWorkspace();
    const order: string[] = [];
    const releases: Array<() => void> = [];
    const runner: WorkspaceGitRunner = ({ args }) => new Promise((resolve) => {
      const name = args.at(-1)!;
      order.push(name);
      releases.push(() => resolve({ stdout: name, stderr: "" }));
    });
    const scheduler = createWorkspaceGitOperationScheduler({ concurrency: 1, queueCapacity: 4, runner });

    const firstA = scheduler.run(scanInput(workspace, "a-1", ["company:a", "actor:a"]));
    await vi.waitFor(() => expect(order).toEqual(["a-1"]));
    const secondA = scheduler.run(scanInput(workspace, "a-2", ["company:a", "actor:a"]));
    const firstB = scheduler.run(scanInput(workspace, "b-1", ["company:b", "actor:b"]));
    await vi.waitFor(() => expect(scheduler.snapshot().queuedCount).toBe(2));
    releases.shift()?.();
    await vi.waitFor(() => expect(order).toEqual(["a-1", "b-1"]));
    releases.shift()?.();
    await vi.waitFor(() => expect(order).toEqual(["a-1", "b-1", "a-2"]));
    releases.shift()?.();

    await Promise.all([firstA, secondA, firstB]);
  });

  it("keeps a shared scan alive for remaining waiters and cancels it after the last disconnect", async () => {
    const workspace = await makeWorkspace();
    let underlyingAborted = false;
    const runner: WorkspaceGitRunner = ({ signal, canonicalWorkspacePath }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        underlyingAborted = true;
        reject(new WorkspaceGitScanError(
          WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled,
          "cancelled",
          { canonicalWorkspacePath },
        ));
      }, { once: true });
    });
    const scheduler = createWorkspaceGitOperationScheduler({ runner });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = scheduler.run({ ...scanInput(workspace, "same"), signal: firstController.signal }).catch((error) => error);
    const second = scheduler.run({ ...scanInput(workspace, "same"), signal: secondController.signal }).catch((error) => error);
    await vi.waitFor(() => expect(scheduler.snapshot().totals.singleFlightJoins).toBe(1));

    firstController.abort();
    await expect(first).resolves.toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled });
    expect(underlyingAborted).toBe(false);
    expect(scheduler.snapshot().activeCount).toBe(1);

    secondController.abort();
    await expect(second).resolves.toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled });
    await vi.waitFor(() => expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 }));
    expect(underlyingAborted).toBe(true);
  });

  it("removes an abandoned queued scan without consuming a scheduler slot", async () => {
    const workspace = await makeWorkspace();
    const gate = deferred<void>();
    const scheduler = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      queueCapacity: 2,
      runner: async () => {
        await gate.promise;
        return { stdout: "", stderr: "" };
      },
    });
    const active = scheduler.run(scanInput(workspace, "active"));
    await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(1));
    const controller = new AbortController();
    const queued = scheduler.run({
      ...scanInput(workspace, "queued"),
      signal: controller.signal,
    }).catch((error) => error);
    await vi.waitFor(() => expect(scheduler.snapshot().queuedCount).toBe(1));

    controller.abort();
    await expect(queued).resolves.toMatchObject({ code: WORKSPACE_GIT_SCAN_ERROR_CODES.cancelled });
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 1, queuedCount: 0, inFlightCount: 1 });

    gate.resolve();
    await active;
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedCount: 0, inFlightCount: 0 });
  });

  it("kills a hung subprocess after the hard timeout and releases the slot for the next scan", async () => {
    const workspace = await makeWorkspace();
    const scriptPath = path.join(path.dirname(workspace), "fake-git.mjs");
    const pidPath = path.join(path.dirname(workspace), "fake-git.pid");
    await fs.writeFile(scriptPath, [
      'import fs from "node:fs";',
      'fs.writeFileSync(process.env.PAPERCLIP_FAKE_GIT_PID_PATH, String(process.pid));',
      'if (process.argv.includes("hang")) {',
      '  process.on("SIGTERM", () => {});',
      '  setInterval(() => {}, 1000);',
      '} else {',
      '  process.stdout.write("ok");',
      '}',
    ].join("\n"), "utf8");
    const scheduler = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      timeoutMs: 500,
      killGraceMs: 50,
      gitBinary: process.execPath,
      gitArgsPrefix: [scriptPath],
    });
    const env = {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      PAPERCLIP_FAKE_GIT_PID_PATH: pidPath,
    };

    await expect(scheduler.run({ ...scanInput(workspace, "hang"), env })).rejects.toMatchObject({
      status: 504,
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.timeout,
    });
    const killedPid = Number(await fs.readFile(pidPath, "utf8"));
    expect(() => process.kill(killedPid, 0)).toThrow();
    const outputScheduler = createWorkspaceGitOperationScheduler({
      concurrency: 1,
      timeoutMs: 1_000,
      killGraceMs: 50,
      gitBinary: process.execPath,
      gitArgsPrefix: ["-e", 'process.stdout.write("x".repeat(65536)); setInterval(() => {}, 1000);'],
    });
    await expect(outputScheduler.run({
      ...scanInput(workspace, "flood"),
      env,
      maxStdoutBytes: 32,
    })).rejects.toMatchObject({
      status: 503,
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.outputLimit,
    });
    expect(outputScheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 });
    await expect(scheduler.run({ ...scanInput(workspace, "ok"), env })).resolves.toMatchObject({
      cacheHit: false,
      singleFlightJoined: false,
    });
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedCount: 0, inFlightCount: 0 });
  });

  it("reports the operation, exit, and Git error line for a failed scan", async () => {
    const workspace = await makeWorkspace();
    const scriptPath = path.join(path.dirname(workspace), "fake-git-failure.mjs");
    await fs.writeFile(scriptPath, [
      'process.stderr.write("warning: ignored detail\\n");',
      'process.stderr.write("fatal: bad revision \'HEAD\'\\n");',
      "process.exit(128);",
    ].join("\n"), "utf8");
    const scheduler = createWorkspaceGitOperationScheduler({
      gitBinary: process.execPath,
      gitArgsPrefix: [scriptPath],
    });

    await expect(scheduler.run({
      ...scanInput(workspace, "failure"),
      operation: "adapter_sync.overlay_diff",
    })).rejects.toMatchObject({
      message: "Workspace Git scan failed (adapter_sync.overlay_diff, exit 128): fatal: bad revision 'HEAD'",
      code: WORKSPACE_GIT_SCAN_ERROR_CODES.failed,
      details: expect.objectContaining({
        operation: "adapter_sync.overlay_diff",
        exitCode: 128,
        signal: null,
        stderr: "warning: ignored detail\nfatal: bad revision 'HEAD'",
      }),
    });
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 });
  });

  it("removes URL credentials from a failed scan message", async () => {
    const workspace = await makeWorkspace();
    const scheduler = createWorkspaceGitOperationScheduler({
      runner: async () => {
        throw new WorkspaceGitScanError(
          WORKSPACE_GIT_SCAN_ERROR_CODES.failed,
          "Workspace Git scan failed",
          {
            exitCode: 128,
            signal: null,
            stderr: "fatal: unable to access 'https://fixture-user:fixture-pa'ssword@example.test/repository.git': denied",
          },
        );
      },
    });

    const error = await scheduler.run({
      ...scanInput(workspace, "credentials"),
      operation: "adapter_sync.remote_probe",
    }).then(
      () => { throw new Error("Expected the Git scan to fail"); },
      (cause) => cause as WorkspaceGitScanError,
    );

    expect(error.message).toBe(
      "Workspace Git scan failed (adapter_sync.remote_probe, exit 128): fatal: unable to access 'https://example.test/repository.git': denied",
    );
    expect(error.message).not.toContain("fixture-user");
    expect(error.message).not.toContain("fixture-pa'ssword");
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, inFlightCount: 0 });
  });

  it("coalesces 500 requests over two repositories into two bounded scans", async () => {
    const firstWorkspace = await makeWorkspace("repo-a");
    const secondWorkspace = await makeWorkspace("repo-b");
    const gate = deferred<void>();
    let active = 0;
    let peakActive = 0;
    let calls = 0;
    const scheduler = createWorkspaceGitOperationScheduler({
      concurrency: 2,
      queueCapacity: 4,
      runner: async () => {
        calls += 1;
        active += 1;
        peakActive = Math.max(peakActive, active);
        await gate.promise;
        active -= 1;
        return { stdout: "", stderr: "" };
      },
    });
    const requests = Array.from({ length: 500 }, (_, index) => scheduler.run(scanInput(
      index % 2 === 0 ? firstWorkspace : secondWorkspace,
      "same",
      [`company:${index % 17}`, `actor:${index % 73}`, `issue:${index}`],
    )));

    await vi.waitFor(() => expect(scheduler.snapshot().totals.singleFlightJoins).toBe(498));
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 2, queuedCount: 0, inFlightCount: 2 });
    gate.resolve();
    await Promise.all(requests);

    expect({ calls, peakActive }).toEqual({ calls: 2, peakActive: 2 });
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedCount: 0, inFlightCount: 0 });
  });
});

describe("WORKSPACE_GIT_SCAN_SATURATED_CODE parity", () => {
  it("stays equal to WORKSPACE_GIT_SCAN_ERROR_CODES.saturated", () => {
    // `adapter-utils` cannot import this module (the reverse direction is
    // allowed, not this one), so `resolveReferencedSourceIgnore` declares its
    // own copy of the saturation code to key its retry off. This test is the
    // one place both literals meet, so the two copies cannot drift apart.
    expect(WORKSPACE_GIT_SCAN_SATURATED_CODE).toBe(WORKSPACE_GIT_SCAN_ERROR_CODES.saturated);
  });
});
