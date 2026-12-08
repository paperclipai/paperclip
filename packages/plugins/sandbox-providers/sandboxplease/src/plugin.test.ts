import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());
const mockGet = vi.hoisted(() => vi.fn());
const mockClientOptions = vi.hoisted(() => vi.fn());
const { MockSandboxPleaseError, MockNotFoundError, MockSandboxEndedError, MockProviderError } = vi.hoisted(() => {
  class MockSandboxPleaseError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  class MockNotFoundError extends MockSandboxPleaseError {}
  class MockSandboxEndedError extends MockSandboxPleaseError {}
  class MockProviderError extends MockSandboxPleaseError {}
  return { MockSandboxPleaseError, MockNotFoundError, MockSandboxEndedError, MockProviderError };
});

vi.mock("sandboxplease", () => ({
  ProviderError: MockProviderError,
  NotFoundError: MockNotFoundError,
  SandboxEndedError: MockSandboxEndedError,
  SandboxPlease: class {
    sandboxes = { create: mockCreate, get: mockGet };
    constructor(options: unknown) {
      mockClientOptions(options);
    }
  },
}));

import manifest from "./manifest.js";
import plugin, { buildCreateParams, buildLoginShellScript, parseDriverConfig } from "./plugin.js";

function createMockSandbox(overrides: {
  id?: string;
  status?: "running" | "paused" | "killed";
  pwd?: string;
  execResult?: { exitCode: number; stdout: string; stderr: string };
} = {}) {
  return {
    id: overrides.id ?? "sbx-123",
    provider: "e2b",
    providerSandboxId: "e2b-native-1",
    status: overrides.status ?? "running",
    info: { expires_at: "2026-12-07T18:00:00.000Z" },
    exec: vi.fn(async (command: string, _options?: unknown) => {
      if (command === "pwd") return { exitCode: 0, stdout: `${overrides.pwd ?? "/home/user"}\n`, stderr: "" };
      if (command.startsWith("mkdir -p") || command.startsWith("rm -f")) return { exitCode: 0, stdout: "", stderr: "" };
      return overrides.execResult ?? { exitCode: 0, stdout: "ok\n", stderr: "" };
    }),
    files: { write: vi.fn().mockResolvedValue(undefined) },
    pause: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
  };
}

const baseParams = {
  driverKey: "sandboxplease",
  companyId: "company-1",
  environmentId: "env-1",
};

describe("SandboxPlease sandbox provider plugin", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockGet.mockReset();
    mockClientOptions.mockReset();
    vi.restoreAllMocks();
    delete process.env.SANDBOXPLEASE_API_KEY;
  });

  it("declares a sandbox provider environment driver", async () => {
    expect(manifest.capabilities).toContain("environment.drivers.register");
    expect(manifest.environmentDrivers?.[0]).toMatchObject({
      driverKey: "sandboxplease",
      kind: "sandbox_provider",
      sandboxCapabilities: { reusableLeases: true },
    });
    expect(plugin.definition.onEnvironmentResumeLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentReleaseLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentDestroyLease).toBeTypeOf("function");
    expect(await plugin.definition.onHealth?.()).toEqual({
      status: "ok",
      message: "SandboxPlease sandbox provider plugin healthy",
    });
  });

  it("normalizes config and defaults to automatic routing", async () => {
    expect(parseDriverConfig({})).toEqual({
      apiKey: null,
      sandbox: "auto",
      size: null,
      template: null,
      providerOrder: [],
      allowFallbacks: true,
      timeoutMs: 3_600_000,
      reuseLease: false,
    });
    const result = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "sandboxplease",
      config: {
        apiKey: "  sp-test  ",
        sandbox: " e2b ",
        size: "small",
        providerOrder: ["e2b", " ", "daytona"],
        allowFallbacks: false,
        timeoutMs: "600000.7",
      },
    });
    expect(result).toEqual({
      ok: true,
      normalizedConfig: {
        apiKey: "sp-test",
        sandbox: "e2b",
        size: "small",
        template: null,
        providerOrder: ["e2b", "daytona"],
        allowFallbacks: false,
        timeoutMs: 600_000,
        reuseLease: false,
      },
    });
  });

  it("rejects an unknown size and an out-of-range lifetime", async () => {
    const result = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "sandboxplease",
      config: { size: "huge", timeoutMs: 90_000_000 },
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        "size must be one of small, standard, large.",
        "timeoutMs must be between 1000 and 86400000.",
      ],
    });
  });

  it("passes routing preferences to the create call and requires pause for reused leases", () => {
    expect(buildCreateParams(parseDriverConfig({}))).toEqual({ sandbox: "auto", timeout: 3600 });
    expect(buildCreateParams(parseDriverConfig({
      sandbox: "e2b",
      size: "standard",
      template: "python:3.12",
      providerOrder: ["e2b", "daytona"],
      allowFallbacks: false,
      timeoutMs: 900_500,
      reuseLease: true,
    }))).toEqual({
      sandbox: "e2b",
      timeout: 901,
      size: "standard",
      template: "python:3.12",
      provider: { order: ["e2b", "daytona"], allow_fallbacks: false, require: ["pause"] },
    });
  });

  it("uses the config key before SANDBOXPLEASE_API_KEY and fails without either", async () => {
    process.env.SANDBOXPLEASE_API_KEY = "sp-env";
    mockCreate.mockResolvedValue(createMockSandbox());
    await plugin.definition.onEnvironmentAcquireLease?.({ ...baseParams, config: { apiKey: "sp-config" }, runId: "run-1" });
    await plugin.definition.onEnvironmentAcquireLease?.({ ...baseParams, config: {}, runId: "run-2" });
    expect(mockClientOptions).toHaveBeenNthCalledWith(1, { apiKey: "sp-config" });
    expect(mockClientOptions).toHaveBeenNthCalledWith(2, { apiKey: "sp-env" });

    delete process.env.SANDBOXPLEASE_API_KEY;
    await expect(
      plugin.definition.onEnvironmentAcquireLease?.({ ...baseParams, config: {}, runId: "run-3" }),
    ).rejects.toThrow("SANDBOXPLEASE_API_KEY");
  });

  it("acquires a lease with a workspace under the sandbox home directory", async () => {
    const sandbox = createMockSandbox({ pwd: "/root" });
    mockCreate.mockResolvedValue(sandbox);

    const lease = await plugin.definition.onEnvironmentAcquireLease?.({
      ...baseParams,
      config: { apiKey: "sp-test", sandbox: "e2b" },
      runId: "run-1",
    });

    expect(sandbox.exec).toHaveBeenCalledWith("mkdir -p '/root/paperclip-workspace'");
    expect(lease).toEqual({
      providerLeaseId: "sbx-123",
      expiresAt: "2026-12-07T18:00:00.000Z",
      metadata: expect.objectContaining({
        provider: "sandboxplease",
        routedProvider: "e2b",
        providerSandboxId: "e2b-native-1",
        sandboxId: "sbx-123",
        remoteCwd: "/root/paperclip-workspace",
        resumedLease: false,
      }),
    });
  });

  it("kills the sandbox when acquire setup fails after creation", async () => {
    const sandbox = createMockSandbox();
    sandbox.exec.mockRejectedValueOnce(new Error("exec failed"));
    mockCreate.mockResolvedValue(sandbox);

    await expect(
      plugin.definition.onEnvironmentAcquireLease?.({ ...baseParams, config: { apiKey: "sp-test" }, runId: "run-1" }),
    ).rejects.toThrow("exec failed");
    expect(sandbox.kill).toHaveBeenCalledTimes(1);
  });

  it("probes by creating a short-lived sandbox and killing it", async () => {
    const sandbox = createMockSandbox();
    mockCreate.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentProbe?.({ ...baseParams, config: { apiKey: "sp-test" } });

    expect(mockCreate).toHaveBeenCalledWith({ sandbox: "auto", timeout: 300 });
    expect(result).toMatchObject({ ok: true, metadata: { routedProvider: "e2b", sandboxId: "sbx-123" } });
    expect(sandbox.kill).toHaveBeenCalledTimes(1);
  });

  it("reports a failed probe with the API error", async () => {
    mockCreate.mockRejectedValue(new MockSandboxPleaseError("no_eligible_provider", "no provider fits"));

    const result = await plugin.definition.onEnvironmentProbe?.({ ...baseParams, config: { apiKey: "sp-test" } });

    expect(result).toMatchObject({ ok: false, metadata: { error: "no provider fits" } });
  });

  it("executes commands with quoted args, env, cwd and a timeout in seconds", async () => {
    const sandbox = createMockSandbox({ execResult: { exitCode: 3, stdout: "out", stderr: "err" } });
    mockGet.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      lease: { providerLeaseId: "sbx-123", metadata: {} },
      command: "node",
      args: ["-e", "console.log('hi')"],
      env: { MESSAGE: "hello world" },
      cwd: "/home/user/paperclip-workspace",
      timeoutMs: 1500,
    });

    expect(mockGet).toHaveBeenCalledWith("sbx-123");
    const [command, options] = sandbox.exec.mock.calls[0]!;
    expect(command).toContain(`exec env MESSAGE='hello world' 'node' '-e' 'console.log('"'"'hi'"'"')'`);
    expect(options).toMatchObject({ cwd: "/home/user/paperclip-workspace", timeout: 2 });
    expect(result).toEqual({ exitCode: 3, timedOut: false, stdout: "out", stderr: "err" });
  });

  it("stages stdin in a file, redirects it, and removes it afterwards", async () => {
    const sandbox = createMockSandbox();
    mockGet.mockResolvedValue(sandbox);

    await plugin.definition.onEnvironmentExecute?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      lease: { providerLeaseId: "sbx-123", metadata: {} },
      command: "cat",
      stdin: "payload",
    });

    const [stagedPath, contents] = sandbox.files.write.mock.calls[0]!;
    expect(stagedPath).toMatch(/^\/tmp\/paperclip-stdin-/);
    expect(contents).toBe("payload");
    expect(sandbox.exec.mock.calls[0]![0]).toContain(`< '${stagedPath}'`);
    expect(sandbox.exec).toHaveBeenLastCalledWith(`rm -f '${stagedPath}'`);
  });

  it("returns partial output and timedOut when the command runs past its timeout", async () => {
    const sandbox = createMockSandbox();
    sandbox.exec.mockImplementationOnce(async (_command: string, options?: unknown) => {
      const handlers = options as { onStdout: (data: string) => void; onStderr: (data: string) => void };
      handlers.onStdout("partial\n");
      handlers.onStderr("warming up");
      throw new MockProviderError(
        "provider_error",
        "[provider_error] e2b: exec failed: deadline_exceeded: the command ran past its 2s timeout\n  hint: retry",
      );
    });
    mockGet.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      lease: { providerLeaseId: "sbx-123", metadata: {} },
      command: "sleep",
      args: ["20"],
      timeoutMs: 2000,
    });

    expect(result).toEqual({
      exitCode: null,
      timedOut: true,
      stdout: "partial\n",
      stderr: "warming up\n[provider_error] e2b: exec failed: deadline_exceeded: the command ran past its 2s timeout\n",
    });
  });

  it("rethrows provider errors that are not timeouts", async () => {
    const sandbox = createMockSandbox();
    sandbox.exec.mockRejectedValueOnce(new MockProviderError("provider_error", "exec failed: connection reset"));
    mockGet.mockResolvedValue(sandbox);

    await expect(plugin.definition.onEnvironmentExecute?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      lease: { providerLeaseId: "sbx-123", metadata: {} },
      command: "true",
    })).rejects.toThrow("connection reset");
  });

  it("resumes a paused sandbox before running a command", async () => {
    const sandbox = createMockSandbox({ status: "paused" });
    mockGet.mockResolvedValue(sandbox);

    const result = await plugin.definition.onEnvironmentExecute?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      lease: { providerLeaseId: "sbx-123", metadata: {} },
      command: "true",
    });

    expect(sandbox.resume).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 0 });
  });

  it("reports an expired lease when the sandbox is gone", async () => {
    mockGet.mockRejectedValue(new MockSandboxEndedError("sandbox_ended", "ended"));

    const result = await plugin.definition.onEnvironmentExecute?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      lease: { providerLeaseId: "sbx-gone", metadata: {} },
      command: "true",
    });

    expect(result).toEqual({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "SandboxPlease sandbox lease is no longer available.\n",
      metadata: { provider: "sandboxplease", sandboxId: "sbx-gone", expired: true },
    });
  });

  it("pauses reusable leases and kills ephemeral leases on release", async () => {
    const reusable = createMockSandbox();
    const ephemeral = createMockSandbox();
    mockGet.mockResolvedValueOnce(reusable).mockResolvedValueOnce(ephemeral);

    await plugin.definition.onEnvironmentReleaseLease?.({
      ...baseParams,
      config: { apiKey: "sp-test", reuseLease: true },
      providerLeaseId: "sbx-1",
    });
    await plugin.definition.onEnvironmentReleaseLease?.({
      ...baseParams,
      config: { apiKey: "sp-test" },
      providerLeaseId: "sbx-2",
    });

    expect(reusable.pause).toHaveBeenCalledTimes(1);
    expect(reusable.kill).not.toHaveBeenCalled();
    expect(ephemeral.kill).toHaveBeenCalledTimes(1);
  });

  it("kills a reusable lease when pausing it fails", async () => {
    const sandbox = createMockSandbox();
    sandbox.pause.mockRejectedValue(new Error("pause failed"));
    mockGet.mockResolvedValue(sandbox);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await plugin.definition.onEnvironmentReleaseLease?.({
      ...baseParams,
      config: { apiKey: "sp-test", reuseLease: true },
      providerLeaseId: "sbx-1",
    });

    expect(sandbox.kill).toHaveBeenCalledTimes(1);
  });

  it("fails the release when killing an ephemeral lease fails", async () => {
    const sandbox = createMockSandbox();
    sandbox.kill.mockRejectedValue(new Error("kill failed"));
    mockGet.mockResolvedValue(sandbox);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      plugin.definition.onEnvironmentReleaseLease?.({
        ...baseParams,
        config: { apiKey: "sp-test" },
        providerLeaseId: "sbx-1",
      }),
    ).rejects.toThrow("kill failed");

    expect(warn).toHaveBeenCalledWith("Failed to kill SandboxPlease sandbox during lease release: kill failed");
  });

  it("fails the release when the kill after a failed pause also fails", async () => {
    const sandbox = createMockSandbox();
    sandbox.pause.mockRejectedValue(new Error("pause failed"));
    sandbox.kill.mockRejectedValue(new Error("kill failed"));
    mockGet.mockResolvedValue(sandbox);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      plugin.definition.onEnvironmentReleaseLease?.({
        ...baseParams,
        config: { apiKey: "sp-test", reuseLease: true },
        providerLeaseId: "sbx-1",
      }),
    ).rejects.toThrow("kill failed");

    expect(sandbox.pause).toHaveBeenCalledTimes(1);
    expect(sandbox.kill).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "Failed to kill SandboxPlease sandbox during lease release fallback cleanup: kill failed",
    );
  });

  it("resumes a paused lease and returns an expired lease for a missing sandbox", async () => {
    const paused = createMockSandbox({ status: "paused" });
    mockGet
      .mockResolvedValueOnce(paused)
      .mockRejectedValueOnce(new MockNotFoundError("not_found", "missing"));

    const resumed = await plugin.definition.onEnvironmentResumeLease?.({
      ...baseParams,
      config: { apiKey: "sp-test", reuseLease: true },
      providerLeaseId: "sbx-123",
    });
    const missing = await plugin.definition.onEnvironmentResumeLease?.({
      ...baseParams,
      config: { apiKey: "sp-test", reuseLease: true },
      providerLeaseId: "sbx-missing",
    });

    expect(paused.resume).toHaveBeenCalledTimes(1);
    expect(resumed).toMatchObject({ providerLeaseId: "sbx-123", metadata: { resumedLease: true } });
    expect(missing).toEqual({ providerLeaseId: null, metadata: { expired: true } });
  });

  it("ignores a destroyed sandbox and fails the destroy when the kill fails", async () => {
    const sandbox = createMockSandbox();
    sandbox.kill.mockRejectedValue(new Error("kill failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mockGet
      .mockResolvedValueOnce(sandbox)
      .mockRejectedValueOnce(new MockNotFoundError("not_found", "missing"));

    await expect(
      plugin.definition.onEnvironmentDestroyLease?.({ ...baseParams, config: { apiKey: "sp-test" }, providerLeaseId: "sbx-1" }),
    ).rejects.toThrow("kill failed");
    await expect(
      plugin.definition.onEnvironmentDestroyLease?.({ ...baseParams, config: { apiKey: "sp-test" }, providerLeaseId: "sbx-2" }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith("Failed to kill SandboxPlease sandbox during lease destroy: kill failed");
  });

  it("rejects unsafe environment variable keys", () => {
    expect(() => buildLoginShellScript({ command: "env", args: [], env: { "BAD-KEY": "x" } }))
      .toThrow("Invalid sandbox environment variable key");
  });
});
