import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentControllerBootId, legacyMacProcessSpaceNames, processExists, processStartsDefinitelyDiffer, serverDatabaseClientOptions } from "./controller-process-identity.js";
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
});

describe("legacy macOS PID-space names", () => {
  it("reproduces the earlier scheme for this boot, one rounding bucket either side", () => {
    const bootTimeMs = 1_796_086_915_979; // bucket 2993478
    expect(legacyMacProcessSpaceNames(bootTimeMs, "host-a")).toEqual([
      "1477984c5f68f0e266358f4705d22a4e",
      "ede5c945e2bfbcd3c6fca13d5432b8fa",
      "fbb262b3e96ea9ebec974f4711c3b3fb",
    ]);
  });

  it("names nothing without a hostname or a boot time", () => {
    expect(legacyMacProcessSpaceNames(1_796_086_915_979, "")).toEqual([]);
    expect(legacyMacProcessSpaceNames(Number.NaN, "host-a")).toEqual([]);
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
