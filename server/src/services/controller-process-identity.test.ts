import { spawn } from "node:child_process";
import { once } from "node:events";
import { databaseConnectionBudget } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentControllerBootId, processExists, processStartsDefinitelyDiffer, serverDatabaseClientOptions } from "./controller-process-identity.js";
import { isPidAlive, isProcessGroupAlive } from "./local-service-supervisor.js";
import { readProcessStartedAt } from "./hot-restart.js";
import { recoveryProcessMayBeAlive } from "./native-runtime/native-session-executor.js";

describe("server database client options", () => {
  it("names the main pool after this boot so its database sessions can be told apart from an earlier server's", () => {
    const options = serverDatabaseClientOptions({ DATABASE_POOL_MAX: "12" });
    expect(options).toEqual({ applicationName: `paperclip:${currentControllerBootId()}`, maxConnections: 12 });
    expect(options.applicationName!.length).toBeLessThanOrEqual(63);
  });

  it("keeps an operator's DATABASE_APPLICATION_NAME", () => {
    expect(serverDatabaseClientOptions({ DATABASE_APPLICATION_NAME: "paperclip-web" }).applicationName).toBe("paperclip-web");
  });

  it("partitions PAPERCLIP_CONTAINER_DB_POOL_MAX strictly across primary, nested dedicated, private, and listener pools", () => {
    const { privatePools, listeners } = databaseConnectionBudget();
    const fixedReserve = privatePools + listeners;
    const minimumProcessBudget = fixedReserve + 3;

    for (const containerCap of [5 * minimumProcessBudget, 5 * minimumProcessBudget + 10, 5 * minimumProcessBudget + 25]) {
      // Split 1 web + 4 workers: aggregate worst-case connections across all 5 processes <= containerCap
      const web = serverDatabaseClientOptions({
        PAPERCLIP_PROCESS_ROLE: "web",
        PAPERCLIP_WEB_COUNT: "1",
        PAPERCLIP_WORKER_COUNT: "4",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: String(containerCap),
      });
      const worker = serverDatabaseClientOptions({
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WEB_COUNT: "1",
        PAPERCLIP_WORKER_COUNT: "4",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: String(containerCap),
      });
      expect(web.maxConnections).toBeGreaterThanOrEqual(1);
      expect(web.dedicatedConnectionMax).toBe(1);
      expect(worker.maxConnections).toBeGreaterThanOrEqual(1);
      expect(worker.dedicatedConnectionMax).toBeGreaterThanOrEqual(1);
      const webWorstCase = web.maxConnections! + 2 * web.dedicatedConnectionMax! + fixedReserve;
      const workerWorstCase = worker.maxConnections! + 2 * worker.dedicatedConnectionMax! + fixedReserve;
      expect(webWorstCase + 4 * workerWorstCase).toBeLessThanOrEqual(containerCap);
    }

    // Single-process all-in-one with container cap (including minimum budget and 24): primary + 2*dedicated + privatePools + listeners <= cap
    for (const containerCap of [minimumProcessBudget, 24, 48]) {
      const all = serverDatabaseClientOptions({
        PAPERCLIP_PROCESS_ROLE: "all",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: String(containerCap),
      });
      expect(all.maxConnections).toBeGreaterThanOrEqual(1);
      expect(all.dedicatedConnectionMax).toBeGreaterThanOrEqual(1);
      expect(all.maxConnections! + 2 * all.dedicatedConnectionMax! + fixedReserve).toBeLessThanOrEqual(containerCap);
    }
  });

  it("rejects a PAPERCLIP_CONTAINER_DB_POOL_MAX cap too small for a process's required pools", () => {
    const { privatePools, listeners } = databaseConnectionBudget();
    const belowMinimum = privatePools + listeners + 2;
    expect(() =>
      serverDatabaseClientOptions({
        PAPERCLIP_PROCESS_ROLE: "all",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: String(belowMinimum),
      }),
    ).toThrow(/PAPERCLIP_CONTAINER_DB_POOL_MAX/);

    expect(() =>
      serverDatabaseClientOptions({
        PAPERCLIP_PROCESS_ROLE: "worker",
        PAPERCLIP_WEB_COUNT: "1",
        PAPERCLIP_WORKER_COUNT: "4",
        PAPERCLIP_CONTAINER_DB_POOL_MAX: "24",
      }),
    ).toThrow(/PAPERCLIP_CONTAINER_DB_POOL_MAX/);
  });

  it("respects explicit per-process or dedicated pool overrides without re-partitioning", () => {
    const withProcessOverride = serverDatabaseClientOptions({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "4",
      PAPERCLIP_CONTAINER_DB_POOL_MAX: "48",
      PAPERCLIP_PROCESS_DB_POOL_MAX: "10",
    });
    expect(withProcessOverride.maxConnections).toBe(10);
    expect(withProcessOverride.dedicatedConnectionMax).toBeUndefined();

    const withDedicatedOverride = serverDatabaseClientOptions({
      PAPERCLIP_PROCESS_ROLE: "worker",
      PAPERCLIP_WORKER_COUNT: "4",
      PAPERCLIP_CONTAINER_DB_POOL_MAX: "48",
      DATABASE_DEDICATED_CONNECTION_MAX: "3",
    });
    expect(withDedicatedOverride.maxConnections).toBe(9);
    expect(withDedicatedOverride.dedicatedConnectionMax).toBe(3);
  });
});

describe("shared process identity proof", () => {
  afterEach(() => vi.restoreAllMocks());

  it("needs a start-time gap of at least one second to prove a recycled PID", () => {
    const at = new Date("2026-11-07T10:00:00.000Z");
    expect(processStartsDefinitelyDiffer(at, new Date(at.getTime() + 999))).toBe(false);
    expect(processStartsDefinitelyDiffer(at, "2026-11-07T09:59:59.001Z")).toBe(false);
    expect(processStartsDefinitelyDiffer(at, new Date(at.getTime() + 1_000))).toBe(true);
    expect(processStartsDefinitelyDiffer(at, null)).toBe(false);
    expect(processStartsDefinitelyDiffer("not a date", at)).toBe(false);
  });

  it("treats EPERM as a live process in every signal-0 check", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    expect(processExists(4242)).toBe(true);
    expect(isPidAlive(4242)).toBe(true);
    if (process.platform !== "win32" && process.platform !== "linux") expect(isProcessGroupAlive(4242)).toBe(true);
  });

  it("treats ESRCH as a gone process", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    expect(processExists(4242)).toBe(false);
    expect(isPidAlive(4242)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps a live recovered runner whose recorded start differs by under a second", async () => {
    const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore" });
    await once(live, "spawn");
    try {
      const observed = new Date((await readProcessStartedAt(live.pid!))!);
      const startedAt = new Date(observed.getTime() + 500).toISOString();
      await expect(recoveryProcessMayBeAlive({ pid: live.pid!, startedAt })).resolves.toBe(true);
      // The live PID started definitely after the recorded runner: reused, so gone.
      const recycled = new Date(observed.getTime() - 5_000).toISOString();
      await expect(recoveryProcessMayBeAlive({ pid: live.pid!, startedAt: recycled })).resolves.toBe(false);
      // A live PID that started before the recorded runner is an inconsistent
      // stamp (shared prover), never exit evidence.
      const inconsistent = new Date(observed.getTime() + 5_000).toISOString();
      await expect(recoveryProcessMayBeAlive({ pid: live.pid!, startedAt: inconsistent })).resolves.toBe(true);
    } finally {
      const exited = once(live, "exit");
      live.kill("SIGKILL");
      await exited;
    }
  });
});
