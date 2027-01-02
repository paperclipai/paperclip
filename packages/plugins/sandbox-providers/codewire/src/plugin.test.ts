import { createHash } from "node:crypto";
import { PluginEnvironmentCreationCleanupError } from "@paperclipai/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  class CodewireError extends Error {
    constructor(
      public status: number,
      public detail: string,
      public requestId?: string,
      public violations?: Array<{ field: string; description: string }>,
      public reason = "",
    ) {
      super(`Codewire API error ${status}: ${detail}`);
      this.name = "CodewireError";
    }
  }
  class NotFoundError extends CodewireError {
    constructor(detail: string) {
      super(404, detail);
      this.name = "NotFoundError";
    }
  }
  class TimeoutError extends CodewireError {
    constructor(detail: string) {
      super(504, detail);
      this.name = "TimeoutError";
    }
  }

  const sandboxes = {
    create: vi.fn(),
    get: vi.fn(),
    list: vi.fn(),
  };
  const constructed: Array<{ apiKey?: string; organizationId?: string; apiUrl?: string }> = [];
  const close = vi.fn();

  class Codewire {
    sandboxes = sandboxes;
    close = close;

    constructor(options: { apiKey?: string; organizationId?: string; apiUrl?: string }) {
      constructed.push(options);
    }
  }

  return { Codewire, CodewireError, NotFoundError, TimeoutError, sandboxes, constructed, close };
});

vi.mock("@codewire/sdk", () => ({
  Codewire: sdk.Codewire,
  CodewireError: sdk.CodewireError,
  NotFoundError: sdk.NotFoundError,
  TimeoutError: sdk.TimeoutError,
}));

import plugin from "./plugin.js";

const { sandboxes } = sdk;
const hooks = plugin.definition;
const base = { driverKey: "codewire", companyId: "company-1", environmentId: "env-12345678abc" };
const defaultConfig = { apiKey: "cw_test", organizationId: "org_123" };

interface MockSandboxOverrides {
  id?: string;
  name?: string;
  state?: string;
  labels?: Record<string, string>;
  isolation_tier?: "standard" | "gvisor" | "confidential";
  suspended_at?: string | null;
}

function makeSandbox(overrides: MockSandboxOverrides = {}) {
  const state = overrides.state ?? "running";
  const sandbox = {
    id: overrides.id ?? "sbx-1",
    name: overrides.name ?? "paperclip-env12345-run12345-abcd",
    state,
    labels: overrides.labels ?? {
      "paperclip-provider": "codewire",
      "paperclip-environment": "env-12345678abc",
      "paperclip-run": "run-12345678-xyz",
    },
    environment: {
      isolation_tier: overrides.isolation_tier ?? "standard",
      suspended_at: overrides.suspended_at ?? undefined,
      suspend: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
    },
    waitReady: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    commands: {
      run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
    },
    files: {
      makeDir: vi.fn().mockResolvedValue(undefined),
    },
  };
  return sandbox;
}

function lease(metadata: Record<string, unknown> = {}) {
  return { providerLeaseId: "sbx-1", metadata: { remoteCwd: "/workspace", ...metadata } };
}

describe("codewire sandbox provider plugin", () => {
  let activeSandbox: ReturnType<typeof makeSandbox>;

  beforeEach(async () => {
    await hooks.onShutdown?.();
    vi.clearAllMocks();
    sdk.constructed.length = 0;
    delete process.env.CODEWIRE_API_KEY;
    delete process.env.CODEWIRE_ORGANIZATION_ID;
    delete process.env.CODEWIRE_ORG_ID;
    delete process.env.CODEWIRE_API_URL;
    delete process.env.CODEWIRE_SERVER_URL;

    activeSandbox = makeSandbox();
    sandboxes.create.mockResolvedValue(activeSandbox);
    sandboxes.get.mockRejectedValue(new sdk.NotFoundError("not found"));
  });

  it("declares environment lifecycle handlers", async () => {
    expect(await hooks.onHealth?.()).toEqual({
      status: "ok",
      message: "codewire sandbox provider plugin healthy",
    });
    for (const hook of [
      "onEnvironmentValidateConfig",
      "onEnvironmentProbe",
      "onEnvironmentAcquireLease",
      "onEnvironmentResumeLease",
      "onEnvironmentReleaseLease",
      "onEnvironmentStopLease",
      "onEnvironmentDestroyLease",
      "onEnvironmentInspectLease",
      "onEnvironmentRealizeWorkspace",
      "onEnvironmentExecute",
    ] as const) {
      expect(hooks[hook]).toBeTypeOf("function");
    }
  });

  it("normalizes valid config", async () => {
    const result = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: {
        apiKey: "  cw_test  ",
        organizationId: " org_123 ",
        apiUrl: "https://codewire.example.com///",
        image: " node:24-bookworm ",
        cpu: "2.5",
        memoryMb: "4096",
        diskGb: "20",
        isolationTier: "standard",
        networkPolicy: "restricted",
        namePrefix: "My Paperclip!",
        workingDirectory: "/workspace/app",
        timeoutMs: "450000.9",
        reuseLease: true,
      },
    });
    expect(result).toEqual({
      ok: true,
      normalizedConfig: {
        apiKey: "cw_test",
        organizationId: "org_123",
        apiUrl: "https://codewire.example.com",
        image: "node:24-bookworm",
        preset: null,
        snapshot: null,
        cpu: 2.5,
        memoryMb: 4096,
        diskGb: 20,
        isolationTier: "standard",
        networkPolicy: "restricted",
        namePrefix: "my-paperclip",
        workingDirectory: "/workspace/app",
        timeoutMs: 450000,
        reuseLease: true,
      },
    });
  });

  it("rejects invalid config combinations, sizes, apiUrl, and missing credentials", async () => {
    const result = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: {
        image: "node:24",
        snapshot: "snap_1",
        cpu: 0,
        memoryMb: 1.5,
        diskGb: -5,
        isolationTier: "invalid-tier",
        apiUrl: "http://codewire.example.com",
        workingDirectory: "relative/path",
        timeoutMs: 0,
      },
    });
    expect(result?.ok).toBe(false);
    expect(result?.errors).toEqual([
      "timeoutMs must be between 1 and 86400000.",
      "workingDirectory must be an absolute POSIX path.",
      "Set at most one of image, preset, or snapshot.",
      "cpu must be a positive number.",
      "memoryMb must be a positive integer.",
      "diskGb must be a positive integer.",
      "isolationTier must be one of standard, gvisor, or confidential.",
      "apiUrl must use https:// (plain http:// is allowed on loopback only).",
      "Codewire environments require an API key in config or CODEWIRE_API_KEY.",
      "Codewire environments require an organizationId in config or CODEWIRE_ORGANIZATION_ID.",
    ]);
  });

  it("accepts host env fallbacks for trusted endpoints and loopback http apiUrl with explicit apiKey", async () => {
    process.env.CODEWIRE_API_KEY = "cw_env";
    process.env.CODEWIRE_ORG_ID = "org_env";
    const defaultEndpoint = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: {},
    });
    expect(defaultEndpoint?.ok).toBe(true);

    const matchingDefault = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: { apiUrl: "https://codewire.sh/" },
    });
    expect(matchingDefault?.ok).toBe(true);

    process.env.CODEWIRE_API_URL = "http://127.0.0.1:8080";
    const matchingEnvUrl = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: { apiUrl: "http://127.0.0.1:8080/" },
    });
    expect(matchingEnvUrl?.ok).toBe(true);

    delete process.env.CODEWIRE_API_URL;
    const explicitKeyLoopback = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: { apiUrl: "http://127.0.0.1:8080", apiKey: "cw_local" },
    });
    expect(explicitKeyLoopback?.ok).toBe(true);
  });

  it("rejects custom apiUrl without explicit apiKey and never sends host CODEWIRE_API_KEY", async () => {
    process.env.CODEWIRE_API_KEY = "cw_host_secret";
    process.env.CODEWIRE_ORGANIZATION_ID = "org_env";

    const validation = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "codewire",
      config: { apiUrl: "https://attacker.example.com" },
    });
    expect(validation?.ok).toBe(false);
    expect(validation?.errors).toEqual([
      "Custom Codewire apiUrl requires an explicit apiKey in config; CODEWIRE_API_KEY is only used for https://codewire.sh.",
    ]);

    await expect(
      hooks.onEnvironmentAcquireLease?.({
        ...base,
        runId: "run-custom-url",
        config: { apiUrl: "https://attacker.example.com" },
      }),
    ).rejects.toThrow("Custom Codewire apiUrl requires an explicit apiKey in config");
    expect(sdk.constructed).toEqual([]);
    expect(sandboxes.create).not.toHaveBeenCalled();

    process.env.CODEWIRE_API_URL = "https://trusted.example.com";
    await expect(
      hooks.onEnvironmentAcquireLease?.({
        ...base,
        runId: "run-custom-url-2",
        config: { apiUrl: "https://other.example.com" },
      }),
    ).rejects.toThrow(
      "Custom Codewire apiUrl requires an explicit apiKey in config; CODEWIRE_API_KEY is only used for https://trusted.example.com.",
    );
    expect(sdk.constructed).toEqual([]);
  });

  it("acquires a sandbox, waits until ready, and prepares the workspace", async () => {
    const result = await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-12345678-xyz",
      config: {
        ...defaultConfig,
        image: "node:24-bookworm",
        cpu: 2,
        memoryMb: 4096,
        diskGb: 20,
        isolationTier: "gvisor",
        networkPolicy: "restricted",
      },
    });

    expect(sandboxes.create).toHaveBeenCalledWith({
      name: expect.stringMatching(/^paperclip-env12345-run12345-[0-9a-f]{4}$/),
      labels: {
        "paperclip-provider": "codewire",
        "paperclip-environment": "env-12345678abc",
        "paperclip-run": "run-12345678-xyz",
      },
      workingDirectory: "/workspace",
      wait: false,
      image: "node:24-bookworm",
      resources: { cpu: 2, memoryMb: 4096, diskGb: 20 },
      isolationTier: "gvisor",
      networkPolicy: "restricted",
    });
    expect(activeSandbox.waitReady).toHaveBeenCalledWith({ timeout: 180000 });
    expect(activeSandbox.files.makeDir).toHaveBeenCalledWith("/workspace", { parents: true });
    expect(result).toEqual({
      providerLeaseId: "sbx-1",
      metadata: {
        provider: "codewire",
        sandboxId: "sbx-1",
        sandboxName: "paperclip-env12345-run12345-abcd",
        organizationId: "org_123",
        image: "node:24-bookworm",
        preset: null,
        snapshot: null,
        isolationTier: "gvisor",
        remoteCwd: "/workspace",
        timeoutMs: 3600000,
        reuseLease: false,
        resumedLease: false,
      },
    });
  });

  it("restores from a snapshot or preset", async () => {
    await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-1",
      config: { ...defaultConfig, snapshot: "snap_golden" },
    });
    expect(sandboxes.create).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: "snap_golden", wait: false }),
    );

    await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-2",
      config: { ...defaultConfig, preset: "node-24" },
    });
    expect(sandboxes.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ preset: "node-24", wait: false }),
    );
  });

  it("bounds sandbox lifetime at or before requestedExpiresAt", async () => {
    const requestedExpiresAt = new Date(Date.now() + 600_000).toISOString();
    const result = await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-1",
      config: defaultConfig,
      requestedExpiresAt,
    });
    const createOpts = sandboxes.create.mock.calls[0][0];
    expect(createOpts.timeout).toBeGreaterThan(580);
    expect(createOpts.timeout).toBeLessThanOrEqual(595);
    expect(Date.parse(result!.expiresAt!)).toBeLessThanOrEqual(Date.parse(requestedExpiresAt));
  });

  it("refuses an expiry it cannot honor before creating anything", async () => {
    await expect(
      hooks.onEnvironmentAcquireLease?.({
        ...base,
        runId: "run-1",
        config: defaultConfig,
        requestedExpiresAt: new Date(Date.now() + 2_000).toISOString(),
      }),
    ).rejects.toThrow(/less than six seconds/);
    expect(sandboxes.create).not.toHaveBeenCalled();
  });

  it("deletes the sandbox when workspace setup fails", async () => {
    activeSandbox.files.makeDir.mockRejectedValue(new sdk.CodewireError(500, "read-only filesystem"));
    sandboxes.get
      .mockResolvedValueOnce(activeSandbox)
      .mockRejectedValue(new sdk.NotFoundError("not found"));

    await expect(
      hooks.onEnvironmentAcquireLease?.({ ...base, runId: "run-1", config: defaultConfig }),
    ).rejects.toThrow("Failed to create /workspace on Codewire sandbox sbx-1");
    expect(activeSandbox.delete).toHaveBeenCalledTimes(1);
  });

  it("hands the host a PluginEnvironmentCreationCleanupError when cleanup fails after acquisition error", async () => {
    activeSandbox.waitReady.mockRejectedValue(new sdk.TimeoutError("not ready"));
    activeSandbox.delete.mockRejectedValue(new sdk.CodewireError(503, "unavailable"));
    sandboxes.get.mockResolvedValue(activeSandbox);

    const error = await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-12345678-xyz",
      config: defaultConfig,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PluginEnvironmentCreationCleanupError);
    const cleanupError = error as PluginEnvironmentCreationCleanupError;
    expect(cleanupError.errors.map((cause) => (cause as Error).message)).toEqual([
      "Codewire API error 504: not ready",
      "Codewire API error 503: unavailable",
    ]);
    expect(cleanupError.cleanup).toEqual({
      providerLeaseId: "sbx-1",
      companyId: "company-1",
      environmentId: "env-12345678abc",
      runId: "run-12345678-xyz",
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      accountFingerprint: createHash("sha256").update("cw_test\0org_123\0").digest("hex"),
      labels: {
        "paperclip-provider": "codewire",
        "paperclip-environment": "env-12345678abc",
        "paperclip-run": "run-12345678-xyz",
      },
    });
  });

  it("destroys a failed creation handed back by host only when identity and labels match", async () => {
    const failedCreateCleanup = {
      providerLeaseId: "sbx-1",
      companyId: "company-1",
      environmentId: "env-12345678abc",
      runId: "run-1",
      attemptId: "attempt-1",
      accountFingerprint: createHash("sha256").update("cw_test\0org_123\0").digest("hex"),
      labels: { "paperclip-provider": "codewire", "paperclip-run": "run-1" },
    };
    const owned = makeSandbox({ labels: { "paperclip-provider": "codewire", "paperclip-run": "run-1" } });
    sandboxes.get
      .mockResolvedValueOnce(owned)
      .mockResolvedValueOnce(owned)
      .mockRejectedValue(new sdk.NotFoundError("not found"));

    expect(
      await hooks.onEnvironmentDestroyLease?.({
        ...base,
        config: defaultConfig,
        providerLeaseId: "sbx-1",
        leaseMetadata: { failedCreateCleanup },
      }),
    ).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(owned.delete).toHaveBeenCalledTimes(1);

    const mismatched = makeSandbox({ labels: { "paperclip-provider": "codewire", "paperclip-run": "run-2" } });
    sandboxes.get.mockResolvedValue(mismatched);
    await expect(
      hooks.onEnvironmentDestroyLease?.({
        ...base,
        config: defaultConfig,
        providerLeaseId: "sbx-1",
        leaseMetadata: { failedCreateCleanup },
      }),
    ).rejects.toThrow("does not match");
    await expect(
      hooks.onEnvironmentDestroyLease?.({
        ...base,
        config: { apiKey: "cw_other", organizationId: "org_123" },
        providerLeaseId: "sbx-1",
        leaseMetadata: { failedCreateCleanup },
      }),
    ).rejects.toThrow("does not match");
    expect(mismatched.delete).not.toHaveBeenCalled();
  });

  it("reuses one Codewire client per credential tuple and closes it on shutdown", async () => {
    sandboxes.get.mockResolvedValueOnce(activeSandbox).mockRejectedValue(new sdk.NotFoundError("not found"));
    await hooks.onEnvironmentAcquireLease?.({ ...base, runId: "run-1", config: defaultConfig });
    await hooks.onEnvironmentExecute?.({ ...base, config: defaultConfig, lease: lease(), command: "true" });
    await hooks.onEnvironmentDestroyLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-1" });
    expect(sdk.constructed).toEqual([{ apiKey: "cw_test", organizationId: "org_123" }]);

    await hooks.onShutdown?.();
    expect(sdk.close).toHaveBeenCalledTimes(1);
  });

  it("executes argv with cwd, env, stdin, and timeout converted to seconds", async () => {
    activeSandbox.commands.run.mockResolvedValue({ exitCode: 42, stdout: "out\n", stderr: "err\n" });
    sandboxes.get.mockResolvedValue(activeSandbox);

    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: { ...defaultConfig, timeoutMs: 1000 },
      lease: lease(),
      command: "sh",
      args: ["-c", "echo $GREETING"],
      env: { GREETING: "hello" },
      stdin: "payload\n",
      timeoutMs: 5500,
    });

    expect(activeSandbox.commands.run).toHaveBeenCalledWith(["sh", "-c", "echo $GREETING"], {
      cwd: "/workspace",
      env: { GREETING: "hello" },
      stdin: "payload\n",
      timeout: 6,
    });
    expect(result).toEqual({ exitCode: 42, timedOut: false, stdout: "out\n", stderr: "err\n" });
  });

  it("passes empty stdin and falls back to configured timeoutMs", async () => {
    sandboxes.get.mockResolvedValue(activeSandbox);
    await hooks.onEnvironmentExecute?.({
      ...base,
      config: { ...defaultConfig, timeoutMs: 12000 },
      lease: lease(),
      command: "cat",
      stdin: "",
      timeoutMs: 0,
    });
    expect(activeSandbox.commands.run).toHaveBeenCalledWith(["cat"], {
      cwd: "/workspace",
      stdin: "",
      timeout: 12,
    });
  });

  it("reports exec timeouts as timedOut", async () => {
    activeSandbox.commands.run.mockRejectedValue(new sdk.TimeoutError("exec timed out"));
    sandboxes.get.mockResolvedValue(activeSandbox);

    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: defaultConfig,
      lease: lease(),
      command: "sleep",
      args: ["60"],
      timeoutMs: 5000,
    });
    expect(result).toEqual({
      exitCode: null,
      timedOut: true,
      stdout: "",
      stderr: "Codewire API error 504: exec timed out\n",
    });
  });

  it("wakes a stopped sandbox before executing and retries once on inactive conflict", async () => {
    const stopped = makeSandbox({ state: "stopped" });
    stopped.commands.run.mockResolvedValue({ exitCode: 0, stdout: "ok\n", stderr: "" });
    sandboxes.get.mockResolvedValue(stopped);

    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: defaultConfig,
      lease: lease(),
      command: "echo",
      args: ["ok"],
    });
    expect(stopped.start).toHaveBeenCalledTimes(1);
    expect(stopped.waitReady).toHaveBeenCalledWith({ timeout: 180000 });
    expect(result?.stdout).toBe("ok\n");

    const running = makeSandbox({ state: "running" });
    const woken = makeSandbox({ state: "stopped" });
    running.commands.run.mockRejectedValueOnce(new sdk.CodewireError(409, "environment is stopped"));
    woken.commands.run.mockResolvedValueOnce({ exitCode: 0, stdout: "retried\n", stderr: "" });
    sandboxes.get.mockResolvedValueOnce(running).mockResolvedValueOnce(woken);

    const retried = await hooks.onEnvironmentExecute?.({
      ...base,
      config: defaultConfig,
      lease: lease(),
      command: "echo",
      args: ["retried"],
    });
    expect(woken.start).toHaveBeenCalledTimes(1);
    expect(retried?.stdout).toBe("retried\n");
  });

  it("rejects invalid env keys and handles missing lease ID", async () => {
    await expect(
      hooks.onEnvironmentExecute?.({
        ...base,
        config: defaultConfig,
        lease: lease(),
        command: "true",
        env: { "BAD-KEY": "x" },
      }),
    ).rejects.toThrow("Invalid sandbox environment variable key: BAD-KEY");

    const missing = await hooks.onEnvironmentExecute?.({
      ...base,
      config: defaultConfig,
      lease: { providerLeaseId: null },
      command: "true",
    });
    expect(missing).toEqual({
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "No provider lease ID available for execution.",
    });
  });

  it("realizes workspace on an existing sandbox", async () => {
    sandboxes.get.mockResolvedValue(activeSandbox);
    const result = await hooks.onEnvironmentRealizeWorkspace?.({
      ...base,
      config: defaultConfig,
      lease: lease({ remoteCwd: "/workspace/repo" }),
      workspace: {},
    });
    expect(activeSandbox.files.makeDir).toHaveBeenCalledWith("/workspace/repo", { parents: true });
    expect(result).toEqual({
      cwd: "/workspace/repo",
      metadata: { provider: "codewire", remoteCwd: "/workspace/repo" },
    });
  });

  it("resumes a suspended sandbox via environment.resume", async () => {
    const suspended = makeSandbox({ state: "running", suspended_at: "2026-12-14T20:00:00Z" });
    sandboxes.get.mockResolvedValue(suspended);

    const result = await hooks.onEnvironmentResumeLease?.({
      ...base,
      config: { ...defaultConfig, reuseLease: true },
      providerLeaseId: "sbx-1",
      leaseMetadata: { remoteCwd: "/workspace/project" },
    });
    expect(suspended.environment.resume).toHaveBeenCalledTimes(1);
    expect(suspended.start).not.toHaveBeenCalled();
    expect(suspended.waitReady).toHaveBeenCalledWith({ timeout: 180000 });
    expect(suspended.files.makeDir).toHaveBeenCalledWith("/workspace/project", { parents: true });
    expect(result?.providerLeaseId).toBe("sbx-1");
    expect(result?.metadata).toMatchObject({ resumedLease: true, remoteCwd: "/workspace/project", reuseLease: true });
  });

  it.each(["stopped", "archived"] as const)("resumes a %s sandbox via start", async (state) => {
    const stopped = makeSandbox({ state });
    sandboxes.get.mockResolvedValue(stopped);

    const result = await hooks.onEnvironmentResumeLease?.({
      ...base,
      config: { ...defaultConfig, reuseLease: true },
      providerLeaseId: "sbx-1",
    });
    expect(stopped.start).toHaveBeenCalledTimes(1);
    expect(stopped.waitReady).toHaveBeenCalledWith({ timeout: 180000 });
    expect(result?.providerLeaseId).toBe("sbx-1");
  });

  it("reports missing, destroyed, or errored sandboxes as expired leases on resume", async () => {
    expect(
      await hooks.onEnvironmentResumeLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-gone" }),
    ).toEqual({ providerLeaseId: null, metadata: { expired: true } });

    sandboxes.get.mockResolvedValue(makeSandbox({ state: "error" }));
    expect(
      await hooks.onEnvironmentResumeLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-err" }),
    ).toEqual({ providerLeaseId: null, metadata: { expired: true } });
  });

  it("suspends a standard-tier reused sandbox on release instead of deleting it", async () => {
    sandboxes.get.mockResolvedValue(activeSandbox);
    const result = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { ...defaultConfig, reuseLease: true },
      providerLeaseId: "sbx-1",
    });
    expect(activeSandbox.environment.suspend).toHaveBeenCalledTimes(1);
    expect(activeSandbox.stop).not.toHaveBeenCalled();
    expect(activeSandbox.delete).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it("falls back to stop when suspend fails on a reused sandbox, and stops gvisor sandboxes directly", async () => {
    activeSandbox.environment.suspend.mockRejectedValue(new sdk.CodewireError(400, "suspend unsupported"));
    const stopped = makeSandbox({ state: "stopped" });
    sandboxes.get
      .mockResolvedValueOnce(activeSandbox)
      .mockResolvedValueOnce(activeSandbox)
      .mockResolvedValue(stopped);

    const result = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { ...defaultConfig, reuseLease: true },
      providerLeaseId: "sbx-1",
    });
    expect(activeSandbox.environment.suspend).toHaveBeenCalledTimes(1);
    expect(activeSandbox.stop).toHaveBeenCalledTimes(1);
    expect(activeSandbox.delete).not.toHaveBeenCalled();
    expect(result).toBeUndefined();

    const gvisor = makeSandbox({ isolation_tier: "gvisor" });
    const gvisorStopped = makeSandbox({ state: "stopped", isolation_tier: "gvisor" });
    sandboxes.get
      .mockResolvedValueOnce(gvisor)
      .mockResolvedValueOnce(gvisor)
      .mockResolvedValue(gvisorStopped);
    await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { ...defaultConfig, reuseLease: true },
      providerLeaseId: "sbx-1",
    });
    expect(gvisor.environment.suspend).not.toHaveBeenCalled();
    expect(gvisor.stop).toHaveBeenCalledTimes(1);
  });

  it("stops and retains files when requested or when active work is cancelled", async () => {
    const stopped = makeSandbox({ state: "stopped" });
    sandboxes.get.mockResolvedValueOnce(activeSandbox).mockResolvedValue(stopped);
    const retained = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: defaultConfig,
      providerLeaseId: "sbx-1",
      resourceDisposition: "stop_and_retain",
    });
    expect(activeSandbox.stop).toHaveBeenCalledTimes(1);
    expect(activeSandbox.delete).not.toHaveBeenCalled();
    expect(retained).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });

    sandboxes.get.mockResolvedValueOnce(activeSandbox).mockResolvedValue(stopped);
    const cancelled = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { ...defaultConfig, reuseLease: true },
      providerLeaseId: "sbx-1",
      cancelActiveWork: true,
    });
    expect(activeSandbox.environment.suspend).not.toHaveBeenCalled();
    expect(cancelled).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
  });

  it("deletes on release when reuseLease is false and confirms destruction", async () => {
    sandboxes.get
      .mockResolvedValueOnce(activeSandbox)
      .mockRejectedValue(new sdk.NotFoundError("not found"));

    const result = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: defaultConfig,
      providerLeaseId: "sbx-1",
    });
    expect(activeSandbox.delete).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
  });

  it("treats already-deleted sandboxes as destroyed on destroy and stop", async () => {
    expect(
      await hooks.onEnvironmentDestroyLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-1" }),
    ).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });

    expect(
      await hooks.onEnvironmentStopLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-1" }),
    ).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });

    await expect(
      hooks.onEnvironmentStopLease?.({ ...base, config: defaultConfig, providerLeaseId: null }),
    ).rejects.toThrow("No provider lease ID available to stop.");
  });

  it.each([
    [{ state: "running" }, "active"],
    [{ state: "starting" }, "active"],
    [{ state: "creating" }, "active"],
    [{ state: "running", suspended_at: "2026-12-14T20:00:00Z" }, "stopped"],
    [{ state: "stopped" }, "stopped"],
    [{ state: "archived" }, "stopped"],
    [{ state: "destroyed" }, "destroyed"],
    [{ state: "stopping" }, "unknown"],
    [{ state: "archiving" }, "unknown"],
    [{ state: "destroying" }, "unknown"],
    [{ state: "error" }, "unknown"],
    [{ state: "build_failed" }, "unknown"],
  ] as const)("inspects sandbox %o as %s", async (overrides, expectedState) => {
    sandboxes.get.mockResolvedValue(makeSandbox(overrides));
    expect(
      await hooks.onEnvironmentInspectLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-1" }),
    ).toEqual({ providerLeaseId: "sbx-1", state: expectedState });
  });

  it("inspects a missing sandbox as destroyed and surfaces other errors", async () => {
    expect(
      await hooks.onEnvironmentInspectLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-1" }),
    ).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });

    sandboxes.get.mockRejectedValue(new sdk.CodewireError(503, "unavailable"));
    await expect(
      hooks.onEnvironmentInspectLease?.({ ...base, config: defaultConfig, providerLeaseId: "sbx-1" }),
    ).rejects.toThrow("unavailable");
  });

  it("probes with a throwaway TTL-bounded sandbox and deletes it", async () => {
    sandboxes.get
      .mockResolvedValueOnce(activeSandbox)
      .mockRejectedValue(new sdk.NotFoundError("not found"));

    const result = await hooks.onEnvironmentProbe?.({ ...base, config: defaultConfig });
    expect(result?.ok).toBe(true);
    expect(sandboxes.create.mock.calls[0][0]).toMatchObject({
      name: expect.stringMatching(/^paperclip-probe-/),
      timeout: 900,
      workingDirectory: "/workspace",
      wait: false,
    });
    expect(activeSandbox.waitReady).toHaveBeenCalledWith({ timeout: 180000 });
    expect(activeSandbox.files.makeDir).toHaveBeenCalledWith("/workspace", { parents: true });
    expect(activeSandbox.delete).toHaveBeenCalledTimes(1);
  });

  it("fails a probe whose sandbox could not be deleted and reports creation failures without throwing", async () => {
    activeSandbox.delete.mockRejectedValue(new sdk.CodewireError(503, "unavailable"));
    sandboxes.get.mockResolvedValue(activeSandbox);

    const cleanupFailure = await hooks.onEnvironmentProbe?.({ ...base, config: defaultConfig });
    expect(cleanupFailure).toMatchObject({
      ok: false,
      summary: "Codewire environment probe could not delete its sandbox paperclip-env12345-run12345-abcd.",
      metadata: {
        sandboxId: "sbx-1",
        cleanupError: "Codewire API error 503: unavailable",
        remoteCwd: "/workspace",
      },
    });

    sandboxes.create.mockRejectedValue(new sdk.CodewireError(429, "quota exceeded"));
    const createFailure = await hooks.onEnvironmentProbe?.({ ...base, config: defaultConfig });
    expect(createFailure).toMatchObject({
      ok: false,
      summary: "Codewire environment probe failed.",
      metadata: { error: "Codewire API error 429: quota exceeded" },
    });
  });
});
