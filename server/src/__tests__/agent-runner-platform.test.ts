import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ execFileSync: vi.fn(), warn: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: probe.execFileSync }));
vi.mock("../middleware/logger.js", () => ({ logger: { warn: probe.warn } }));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const architecture = Object.getOwnPropertyDescriptor(process, "arch")!;

beforeEach(() => {
  vi.resetModules();
  probe.execFileSync.mockReset();
  probe.warn.mockReset();
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  Object.defineProperty(process, "arch", { ...architecture, value: "x64" });
  vi.spyOn(process.report, "getReport").mockImplementation(() => {
    throw new Error("Diagnostic reports must not be used for platform detection");
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "arch", architecture);
});

describe("local runner platform probe", () => {
  it.each([
    ["glibc 2.38\n", "2.38", false],
    ["glibc 2.39\n", "2.39", true],
    [" glibc 2.41\n", "2.41", true],
    ["glibc 2.39.1", "2.39.1", true],
  ] as const)("uses getconf's measured version %s", async (stdout, version, supported) => {
    probe.execFileSync.mockReturnValue(stdout);
    const module = await import("../lib/agent-runner-platform.js");
    expect(module.localAgentRunnerTarget()).toEqual({
      driver: "local", platform: "linux", architecture: "x64",
      libc: "glibc", glibcVersion: version,
    });
    expect(module.localPaperclipRunnerSupported()).toBe(supported);
    expect(process.report.getReport).not.toHaveBeenCalled();
    expect(probe.warn).not.toHaveBeenCalled();
  });

  it("probes lazily on first lookup, caches resolved glibc permanently, and uses bounded sync options", async () => {
    probe.execFileSync.mockReturnValue("glibc 2.41\n");
    const module = await import("../lib/agent-runner-platform.js");
    expect(probe.execFileSync).not.toHaveBeenCalled();
    const first = module.localAgentRunnerTarget();
    expect(first.glibcVersion).toBe("2.41");
    first.glibcVersion = "0.0";
    for (let index = 0; index < 10; index++) {
      expect(module.localAgentRunnerTarget().glibcVersion).toBe("2.41");
    }
    expect(probe.execFileSync).toHaveBeenCalledTimes(1);
    expect(probe.execFileSync).toHaveBeenCalledWith("getconf", ["GNU_LIBC_VERSION"], {
      encoding: "utf8",
      timeout: 1_000,
      killSignal: "SIGKILL",
      maxBuffer: 1_024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  });

  it("succeeds with a real subprocess using the production sync options", async () => {
    const { execFileSync: realExecFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    probe.execFileSync.mockImplementation((_command, _args, options) => {
      expect(options).toEqual({
        encoding: "utf8",
        timeout: 1_000,
        killSignal: "SIGKILL",
        maxBuffer: 1_024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return realExecFileSync(
        process.execPath,
        ["-e", 'process.stdout.write("glibc 2.41\\n")'],
        { ...options, timeout: 10_000 },
      );
    });
    const module = await import("../lib/agent-runner-platform.js");
    expect(module.localAgentRunnerTarget()).toEqual({
      driver: "local",
      platform: "linux",
      architecture: "x64",
      libc: "glibc",
      glibcVersion: "2.41",
    });
    expect(module.localPaperclipRunnerSupported()).toBe(true);
    expect(probe.warn).not.toHaveBeenCalled();
  });

  it.each(["", "musl 1.2.5", "glibc malformed", "glibc 2.39ubuntu1", "glibc 2.41\nprivate-data"])(
    "fails closed and warns without leaking output for unrecognized output %s", async stdout => {
      probe.execFileSync.mockReturnValue(stdout);
      const module = await import("../lib/agent-runner-platform.js");
      expect(module.localAgentRunnerTarget()).toMatchObject({ libc: "unknown" });
      expect(module.localAgentRunnerTarget()).not.toHaveProperty("glibcVersion");
      expect(module.localPaperclipRunnerSupported()).toBe(false);
      expect(probe.warn).toHaveBeenCalledTimes(1);
      expect(probe.warn).toHaveBeenCalledWith(
        { platform: "linux", architecture: "x64", emptyOutput: stdout.trim().length === 0 },
        expect.any(String),
      );
      expect(JSON.stringify(probe.warn.mock.calls)).not.toContain("private-data");
    },
  );

  it.each(["ENOENT", "ETIMEDOUT", "ENOBUFS"])(
    "fails closed and logs sanitized metadata on %s without leaking error output", async code => {
      probe.execFileSync.mockImplementation(() => {
        throw Object.assign(new Error("probe failed"), {
          code,
          stdout: "private-data",
          output: [null, "private-data", null],
          status: 1,
          signal: "SIGTERM",
        });
      });
      const module = await import("../lib/agent-runner-platform.js");
      expect(module.localAgentRunnerTarget()).toMatchObject({ libc: "unknown" });
      expect(module.localPaperclipRunnerSupported()).toBe(false);
      expect(probe.execFileSync).toHaveBeenCalledTimes(1);
      expect(probe.warn).toHaveBeenCalledTimes(1);
      expect(probe.warn).toHaveBeenCalledWith(
        { code, status: 1, signal: "SIGTERM", platform: "linux", architecture: "x64" },
        expect.any(String),
      );
      expect(JSON.stringify(probe.warn.mock.calls)).not.toContain("private-data");
    },
  );

  it("retries after 60 seconds following ETIMEDOUT and caches once resolved", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T00:00:00.000Z"));
    probe.execFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("probe timed out"), { code: "ETIMEDOUT" });
    });
    const module = await import("../lib/agent-runner-platform.js");
    expect(module.localAgentRunnerTarget()).toMatchObject({ libc: "unknown" });
    expect(probe.execFileSync).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(59_999);
    expect(module.localAgentRunnerTarget()).toMatchObject({ libc: "unknown" });
    expect(probe.execFileSync).toHaveBeenCalledTimes(1);
    probe.execFileSync.mockReturnValueOnce("glibc 2.41\n");
    vi.advanceTimersByTime(1);
    expect(module.localAgentRunnerTarget()).toEqual({
      driver: "local",
      platform: "linux",
      architecture: "x64",
      libc: "glibc",
      glibcVersion: "2.41",
    });
    expect(module.localPaperclipRunnerSupported()).toBe(true);
    expect(probe.execFileSync).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(120_000);
    expect(module.localAgentRunnerTarget().glibcVersion).toBe("2.41");
    expect(probe.execFileSync).toHaveBeenCalledTimes(2);
  });

  it("retries after 60 seconds following empty output and warns with emptyOutput", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T00:00:00.000Z"));
    probe.execFileSync.mockReturnValueOnce("");
    const module = await import("../lib/agent-runner-platform.js");
    expect(module.localAgentRunnerTarget()).toMatchObject({ libc: "unknown" });
    expect(probe.execFileSync).toHaveBeenCalledTimes(1);
    expect(probe.warn).toHaveBeenCalledTimes(1);
    expect(probe.warn).toHaveBeenCalledWith(
      { emptyOutput: true, platform: "linux", architecture: "x64" },
      expect.any(String),
    );
    probe.execFileSync.mockReturnValueOnce("glibc 2.43\n");
    vi.advanceTimersByTime(60_000);
    expect(module.localAgentRunnerTarget()).toEqual({
      driver: "local",
      platform: "linux",
      architecture: "x64",
      libc: "glibc",
      glibcVersion: "2.43",
    });
    expect(module.localPaperclipRunnerSupported()).toBe(true);
    expect(probe.execFileSync).toHaveBeenCalledTimes(2);
  });

  it("retries immediately if the system clock moves backwards after a failed probe", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T00:01:00.000Z"));
    probe.execFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("probe timed out"), { code: "ETIMEDOUT" });
    });
    const module = await import("../lib/agent-runner-platform.js");
    expect(module.localAgentRunnerTarget()).toMatchObject({ libc: "unknown" });
    expect(probe.execFileSync).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-24T00:00:59.000Z"));
    probe.execFileSync.mockReturnValueOnce("glibc 2.41\n");
    expect(module.localAgentRunnerTarget()).toEqual({
      driver: "local",
      platform: "linux",
      architecture: "x64",
      libc: "glibc",
      glibcVersion: "2.41",
    });
    expect(probe.execFileSync).toHaveBeenCalledTimes(2);
  });

  it.each(["darwin", "win32"])("does not probe libc on %s", async value => {
    Object.defineProperty(process, "platform", { ...platform, value });
    const module = await import("../lib/agent-runner-platform.js");
    expect(module.localAgentRunnerTarget()).toEqual({ driver: "local", platform: value, architecture: "x64" });
    expect(probe.execFileSync).not.toHaveBeenCalled();
    expect(probe.warn).not.toHaveBeenCalled();
  });
});
