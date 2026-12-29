import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";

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

import plugin, {
  __getDaytonaWritableDirsForTest,
  __resetDaytonaSandboxHandleCacheForTest,
  __setDaytonaPluginContextForTest,
} from "./plugin.js";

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

  it("adaptively backs off unchanged fallback polls up to 5s and resets to 1s when new output arrives", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    let currentStdout = "initial output\n";
    const emitted: string[] = [];
    const restoreCtx = __setDaytonaPluginContextForTest({
      execution: {
        log: (_stream: string, text: string) => emitted.push(text),
      },
    } as unknown as PluginContext);

    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-backoff" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            // Simulate an idle follow socket that never closes on its own.
            stdout(currentStdout);
            return new Promise<void>(() => {});
          }
          return { stdout: currentStdout, stderr: "" };
        },
      ),
    };
    getSandbox.mockResolvedValue({ id: "sb-backoff", state: "started", process });

    try {
      const pending = plugin.definition.onEnvironmentExecute!({
        driverKey: "daytona",
        companyId: "comp-1",
        environmentId: "env-1",
        config: { apiKey: "key-1", timeoutMs: 30_000 },
        lease: { providerLeaseId: "sb-backoff" },
        command: "long-agent-turn",
        args: [],
        commandTimeoutMs: 120_000,
      });

      // Trigger the 15s idle stream fallback.
      await vi.advanceTimersByTimeAsync(15_000);
      const afterIdle = process.getSessionCommandLogs.mock.calls.filter((c) => c[2] === undefined).length;
      expect(afterIdle).toBe(1);

      // Advance 60s with NO new output. Without adaptive backoff this would do
      // 60 full-log polls; with backoff after 6 unchanged polls (1s -> 2s ->
      // 4s -> 5s cap) it should do ~17 polls.
      await vi.advanceTimersByTimeAsync(60_000);
      const afterQuietWindow = process.getSessionCommandLogs.mock.calls.filter((c) => c[2] === undefined).length;
      const quietPolls = afterQuietWindow - afterIdle;
      expect(quietPolls).toBeGreaterThanOrEqual(12);
      expect(quietPolls).toBeLessThanOrEqual(20);

      // Now emit new output: the next poll should deliver it and reset the
      // cadence back to 1s so another poll runs within 1.1s.
      currentStdout += "fresh line\n";
      await vi.advanceTimersByTimeAsync(5_100);
      const afterNewOutput = process.getSessionCommandLogs.mock.calls.filter((c) => c[2] === undefined).length;
      expect(emitted).toContain("fresh line\n");

      await vi.advanceTimersByTimeAsync(1_050);
      const afterResetTick = process.getSessionCommandLogs.mock.calls.filter((c) => c[2] === undefined).length;
      expect(afterResetTick).toBeGreaterThan(afterNewOutput);

      exitCode = 0;
      await vi.advanceTimersByTimeAsync(5_100);
      const result = await pending;
      expect(result).toMatchObject({
        exitCode: 0,
        timedOut: false,
        stdout: "initial output\nfresh line\n",
      });
    } finally {
      restoreCtx();
    }
  });

  it("evicts sandboxHandleWritableDirs on lease release and shutdown", async () => {
    const sandbox = {
      id: "sb-writable",
      state: "started",
      refreshData: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      fs: {
        createFolder: vi.fn().mockResolvedValue(undefined),
        uploadFiles: vi.fn().mockResolvedValue(undefined),
      },
      process: {
        executeCommand: vi.fn().mockResolvedValue({ exitCode: 0, result: "" }),
      },
    };
    getSandbox.mockResolvedValue(sandbox);

    const baseScope = {
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "key-1" },
    };

    await plugin.definition.onEnvironmentSyncIn!({
      ...baseScope,
      lease: { providerLeaseId: "sb-writable", metadata: { remoteCwd: "/home/daytona/paperclip-workspace" } },
      operations: [
        {
          operationId: "op-1",
          files: [
            {
              kind: "file",
              sourcePath: "/nonexistent-will-not-read",
              targetPath: "/home/daytona/paperclip-workspace/out.txt",
              access: "rw",
            },
          ],
        },
      ],
    }).catch(() => undefined);

    expect(
      __getDaytonaWritableDirsForTest({
        ...baseScope,
        lease: { providerLeaseId: "sb-writable" },
      }),
    ).toEqual(["/home/daytona/paperclip-workspace"]);

    await plugin.definition.onEnvironmentReleaseLease!({
      ...baseScope,
      providerLeaseId: "sb-writable",
    });

    expect(
      __getDaytonaWritableDirsForTest({
        ...baseScope,
        lease: { providerLeaseId: "sb-writable" },
      }),
    ).toEqual([]);
  });

  it("deduplicates repeated large ASCII fallback snapshots without prefix copy overhead", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    const base = "x".repeat(256 * 1024);
    let snapshot = base;
    const emitted: string[] = [];
    const restoreCtx = __setDaytonaPluginContextForTest({
      execution: {
        log: (_stream: string, text: string) => emitted.push(text),
      },
    } as unknown as PluginContext);

    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-ascii" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            throw new Error("stream unavailable");
          }
          return { stdout: snapshot, stderr: "" };
        },
      ),
    };
    getSandbox.mockResolvedValue({ id: "sb-ascii", state: "started", process });

    const byteLengthSpy = vi.spyOn(Buffer, "byteLength");
    try {
      const pending = plugin.definition.onEnvironmentExecute!({
        driverKey: "daytona",
        companyId: "comp-1",
        environmentId: "env-1",
        config: { apiKey: "key-1", timeoutMs: 30_000 },
        lease: { providerLeaseId: "sb-ascii" },
        command: "cat",
        args: [],
        commandTimeoutMs: 60_000,
      });

      await vi.advanceTimersByTimeAsync(1_100);
      snapshot = `${base}tail-1\n`;
      await vi.advanceTimersByTimeAsync(1_100);
      snapshot = `${base}tail-1\ntail-2\n`;
      exitCode = 0;
      await vi.advanceTimersByTimeAsync(1_100);
      const result = await pending;
      expect(result).toMatchObject({
        exitCode: 0,
        timedOut: false,
        stdout: `${base}tail-1\ntail-2\n`,
      });
      expect(emitted).toEqual([base, "tail-1\n", "tail-2\n"]);
      // Pure-ASCII prefix fast path should never scan the 256 KiB prefix via Buffer.byteLength.
      expect(byteLengthSpy).not.toHaveBeenCalled();
    } finally {
      byteLengthSpy.mockRestore();
      restoreCtx();
    }
  });

  it("detects a quiet command exiting just before commandDeadline while snapshot reads are backed off", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-near-deadline" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            throw new Error("stream unavailable");
          }
          return { stdout: exitCode === 0 ? "quiet\nfinal\n" : "quiet\n", stderr: "" };
        },
      ),
    };
    getSandbox.mockResolvedValue({ id: "sb-near-deadline", state: "started", process });

    const pending = plugin.definition.onEnvironmentExecute!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "key-1", timeoutMs: 30_000 },
      lease: { providerLeaseId: "sb-near-deadline" },
      command: "quiet-then-exit",
      args: [],
      commandTimeoutMs: 12_000,
    });

    // Advance 10.5s so log snapshot polling has already backed off past 1s.
    await vi.advanceTimersByTimeAsync(10_500);
    // Process exits at 10.5s with only 1.5s remaining before commandDeadline.
    exitCode = 0;
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect(result).toMatchObject({
      exitCode: 0,
      timedOut: false,
      stdout: "quiet\nfinal\n",
    });
  });

  it("deduplicates repeated large multibyte UTF-8 fallback snapshots in O(1) without Buffer.byteLength prefix scans", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    const base = `✓ heading — ${"• item ".repeat(32 * 1024)}\n`;
    let snapshot = base;
    const emitted: string[] = [];
    const restoreCtx = __setDaytonaPluginContextForTest({
      execution: {
        log: (_stream: string, text: string) => emitted.push(text),
      },
    } as unknown as PluginContext);

    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-utf8" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            throw new Error("stream unavailable");
          }
          return { stdout: snapshot, stderr: "" };
        },
      ),
    };
    getSandbox.mockResolvedValue({ id: "sb-utf8", state: "started", process });

    const byteLengthSpy = vi.spyOn(Buffer, "byteLength");
    try {
      const pending = plugin.definition.onEnvironmentExecute!({
        driverKey: "daytona",
        companyId: "comp-1",
        environmentId: "env-1",
        config: { apiKey: "key-1", timeoutMs: 30_000 },
        lease: { providerLeaseId: "sb-utf8" },
        command: "cat",
        args: [],
        commandTimeoutMs: 60_000,
      });

      // Base output is >256 KiB with multibyte UTF-8 characters, so snapshot
      // floor is 2s and anchor verification should avoid Buffer.byteLength.
      await vi.advanceTimersByTimeAsync(2_100);
      snapshot = `${base}✓ tail-1 — done\n`;
      await vi.advanceTimersByTimeAsync(2_100);
      snapshot = `${base}✓ tail-1 — done\n• tail-2\n`;
      exitCode = 0;
      await vi.advanceTimersByTimeAsync(2_100);
      const result = await pending;
      expect(result).toMatchObject({
        exitCode: 0,
        timedOut: false,
        stdout: `${base}✓ tail-1 — done\n• tail-2\n`,
      });
      expect(emitted).toEqual([base, "✓ tail-1 — done\n", "• tail-2\n"]);
      expect(byteLengthSpy).not.toHaveBeenCalled();
    } finally {
      byteLengthSpy.mockRestore();
      restoreCtx();
    }
  });

  it("backs off quiet status polls to 2s and paces large-log snapshot downloads", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    const largePrefix = "a".repeat(300 * 1024);
    let snapshot = largePrefix;
    let tickCount = 0;

    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-large-pace" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            throw new Error("stream unavailable");
          }
          tickCount += 1;
          // Continuously append small lines so the command stays active while >256 KiB.
          if (tickCount <= 6) {
            snapshot += `line-${tickCount}\n`;
          }
          return { stdout: snapshot, stderr: "" };
        },
      ),
    };
    getSandbox.mockResolvedValue({ id: "sb-large-pace", state: "started", process });

    const pending = plugin.definition.onEnvironmentExecute!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "key-1", timeoutMs: 30_000 },
      lease: { providerLeaseId: "sb-large-pace" },
      command: "stream-large",
      args: [],
      commandTimeoutMs: 120_000,
    });

    // Over 10s of active output on a >256 KiB log, snapshot downloads should be
    // paced at >=2s (~5-6 snapshots), never 10+ 1s downloads.
    await vi.advanceTimersByTimeAsync(10_500);
    const activeSnapshots = process.getSessionCommandLogs.mock.calls.filter((c) => c[2] === undefined).length;
    expect(activeSnapshots).toBeGreaterThanOrEqual(4);
    expect(activeSnapshots).toBeLessThanOrEqual(7);

    // Now let output go quiet for 30s and verify status polls back off to ~2s.
    const statusBeforeQuiet = process.getSessionCommand.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    const statusDuringQuiet = process.getSessionCommand.mock.calls.length - statusBeforeQuiet;
    expect(statusDuringQuiet).toBeLessThanOrEqual(22);

    exitCode = 0;
    await vi.advanceTimersByTimeAsync(2_500);
    const result = await pending;
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("does not leak idleActivity requests after a follow socket times out on idle", async () => {
    vi.useFakeTimers();
    let exitCode: number | undefined = undefined;
    const process = {
      createSession: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(undefined),
      executeSessionCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-idle-drain" }),
      getSessionCommand: vi.fn(async () => ({ exitCode })),
      getSessionCommandLogs: vi.fn(
        async (
          _session: string,
          _command: string,
          stdout?: (chunk: string) => void,
        ) => {
          if (stdout) {
            stdout("started\n");
            // Never resolves, simulating an uncancelable Daytona SDK follow socket.
            return new Promise<void>(() => {});
          }
          return { stdout: "started\n", stderr: "" };
        },
      ),
    };
    const sandbox = {
      id: "sb-idle-drain",
      state: "started",
      process,
      refreshData: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    getSandbox.mockResolvedValue(sandbox);

    const pending = plugin.definition.onEnvironmentExecute!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "key-1", timeoutMs: 30_000 },
      lease: { providerLeaseId: "sb-idle-drain" },
      command: "idle-cmd",
      args: [],
      commandTimeoutMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(15_500);
    exitCode = 0;
    await vi.advanceTimersByTimeAsync(1_100);
    await pending;

    // Release the lease and confirm idle drain reports no leaked active requests.
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "daytona",
      companyId: "comp-1",
      environmentId: "env-1",
      config: { apiKey: "key-1" },
      providerLeaseId: "sb-idle-drain",
    });
    const drain = await plugin.definition.onIdleDrain!({} as never);
    expect(drain).toBe("none");
  });
});
