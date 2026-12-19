import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getSandbox, daytonaConstructed, daytonaDisposed } = vi.hoisted(() => ({
  getSandbox: vi.fn(),
  daytonaConstructed: vi.fn(),
  daytonaDisposed: vi.fn(),
}));

vi.mock("@daytonaio/sdk", () => ({
  Daytona: class {
    constructor(config: unknown) {
      daytonaConstructed(config);
    }
    get = getSandbox;
    dispose = daytonaDisposed;
  },
  DaytonaNotFoundError: class extends Error {},
  DaytonaTimeoutError: class extends Error {},
}));

import plugin, { __resetDaytonaSandboxHandleCacheForTest } from "./plugin.js";

describe("Daytona session fallback poll pacing and client reuse", () => {
  beforeEach(() => {
    __resetDaytonaSandboxHandleCacheForTest();
    getSandbox.mockReset();
    daytonaConstructed.mockReset();
    daytonaDisposed.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetDaytonaSandboxHandleCacheForTest();
  });

  it("keeps 1s fallback polling instead of spinning at 0ms when commandTimeoutMs outlives timeoutMs after stream errors", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-spin" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            throw new Error("stream transport error");
          }
          return { stdout: "still running\n", stderr: "" };
        },
      ),
    };
    getSandbox.mockResolvedValue({ id: "sb-spin", state: "started", process });

    const pending = plugin.definition.onEnvironmentExecute!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "key-1", timeoutMs: 2_000 },
      lease: { providerLeaseId: "sb-spin" },
      command: "sleep",
      args: ["10"],
      timeoutMs: 2_000,
      commandTimeoutMs: 10_000,
    });

    // Advance past effectiveTimeoutMs (2_000ms) into the window where
    // deadlineMs - Date.now() is negative while commandDeadline (10_000ms)
    // is still active. Previously this clamped the poll sleep to 0ms and
    // spun continuously.
    await vi.advanceTimersByTimeAsync(5_500);
    const snapshotCalls = process.getSessionCommandLogs.mock.calls.filter(
      (call) => call[2] === undefined,
    ).length;
    // Expect ~1 poll/sec (6 calls in 5.5s), never hundreds/thousands from 0ms spin.
    expect(snapshotCalls).toBeGreaterThanOrEqual(4);
    expect(snapshotCalls).toBeLessThanOrEqual(8);

    exitCode = 0;
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("reuses cached Daytona clients for identical credentials and disposes them on shutdown", async () => {
    getSandbox.mockImplementation(async (id: string) => ({
      id,
      state: "started",
      process: {},
    }));

    await plugin.definition.onEnvironmentInspectLease!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "same-key", apiUrl: "https://app.daytona.io/api" },
      providerLeaseId: "sb-1",
      leaseMetadata: {},
    });
    await plugin.definition.onEnvironmentInspectLease!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "same-key", apiUrl: "https://app.daytona.io/api" },
      providerLeaseId: "sb-2",
      leaseMetadata: {},
    });
    expect(daytonaConstructed).toHaveBeenCalledTimes(1);

    await plugin.definition.onEnvironmentInspectLease!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "other-key", apiUrl: "https://app.daytona.io/api" },
      providerLeaseId: "sb-3",
      leaseMetadata: {},
    });
    expect(daytonaConstructed).toHaveBeenCalledTimes(2);

    await plugin.definition.onShutdown!();
    expect(daytonaDisposed).toHaveBeenCalledTimes(2);
  });
});
