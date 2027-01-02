import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockRunTargetShellCommand = vi.hoisted(() => vi.fn());
const mockRunProcess = vi.hoisted(() => vi.fn());

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runAdapterExecutionTargetShellCommand: mockRunTargetShellCommand,
  runAdapterExecutionTargetProcess: mockRunProcess,
}));

import { assertCodexCredentialsLaunchable, execute } from "./execute.js";

describe("codex managed-home auth fail-fast", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    mockRunProcess.mockReset();
    vi.unstubAllEnvs();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function runWithProviderKey(key: string, managed = true) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-route-"));
    cleanupDirs.push(root);
    vi.stubEnv("PAPERCLIP_HOME", path.join(root, "paperclip-home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.stubEnv("CODEX_HOME", path.join(root, "empty-shared-home"));
    const home = path.join(root, "provider");
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, "config.toml"), [
      'model_provider = "paperclip"',
      '[model_providers.paperclip]',
      'name = "Paperclip connection"',
      'base_url = "https://gateway.example/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'env_key = "PAPERCLIP_AI_PROVIDER_KEY"',
      "",
    ].join("\n"));

    return execute({
      runId: "run-provider",
      agent: { id: "agent-1", companyId: "company-1", name: "Codex", adapterType: "codex_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      ...(managed ? { managedAiProviderKeyEnv: "PAPERCLIP_AI_PROVIDER_KEY" } : {}),
      config: {
        engine: "cli",
        command: process.execPath,
        cwd: root,
        paperclipRuntimeSkills: [],
        managedAiProviderKeyEnv: "PAPERCLIP_AI_PROVIDER_KEY",
        managedAiConnection: { method: "api_key" },
        managedAiRouting: { protocol: "responses", auth: "bearer" },
        env: { CODEX_HOME: home, OPENAI_API_KEY: "", PAPERCLIP_AI_PROVIDER_KEY: key },
      },
      context: {},
      onLog: async () => {},
    });
  }

  it("launches a generated skill home with the managed provider key and no OpenAI login", async () => {
    mockRunProcess.mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "", stderr: "" });
    await runWithProviderKey("fixture-provider-key");
    expect(mockRunProcess).toHaveBeenCalledOnce();
    const [, , , args, { env }] = mockRunProcess.mock.calls[0]!;
    expect(env.PAPERCLIP_AI_PROVIDER_KEY).toBe("fixture-provider-key");
    expect(env.OPENAI_API_KEY).toBeFalsy();
    expect(args.join(" ")).not.toContain("fixture-provider-key");
    expect(args.join(" ")).not.toContain("PAPERCLIP_AI_PROVIDER_KEY");
    expect(env.CODEX_HOME).toContain("skill-runtimes");
    const toml = await fs.readFile(path.join(env.CODEX_HOME, "config.toml"), "utf8");
    expect(toml).toContain('env_key = "PAPERCLIP_AI_PROVIDER_KEY"');
    expect(toml).not.toContain("fixture-provider-key");
    await expect(fs.access(path.join(env.CODEX_HOME, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an empty managed provider key even when the host has a key", async () => {
    vi.stubEnv("PAPERCLIP_AI_PROVIDER_KEY", "ambient-key");
    await expect(runWithProviderKey("  ")).rejects.toThrow(/non-empty provider key/);
    expect(mockRunProcess).not.toHaveBeenCalled();
  });

  it("does not infer managed credentials from adapter config alone", async () => {
    await expect(runWithProviderKey("fixture-provider-key", false)).rejects.toThrow(/no Codex credentials provisioned/);
    expect(mockRunProcess).not.toHaveBeenCalled();
  });

  it("fails fast when a managed CODEX_HOME has no auth.json and OPENAI_API_KEY is empty", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-failfast-"));
    cleanupDirs.push(root);

    const paperclipHome = path.join(root, "paperclip-home");
    const emptySharedHome = path.join(root, "shared-codex-home");
    const workspaceDir = path.join(root, "workspace");
    // A managed per-agent home with no credentials seeded into it.
    const managedAgentHome = path.join(
      paperclipHome,
      "instances",
      "default",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "codex-home",
    );
    await fs.mkdir(emptySharedHome, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });

    // Source home has no auth.json, so nothing is symlinked into the managed home.
    vi.stubEnv("PAPERCLIP_HOME", paperclipHome);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.stubEnv("CODEX_HOME", emptySharedHome);

    await expect(
      execute({
        runId: "run-failfast",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "CodexCoder",
          adapterType: "codex_local",
          adapterConfig: { engine: "cli" },
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          engine: "cli",
          command: "codex",
          cwd: workspaceDir,
          env: {
            CODEX_HOME: managedAgentHome,
            OPENAI_API_KEY: "",
          },
        },
        context: {},
        onLog: async () => {},
      }),
    ).rejects.toThrow(/no Codex credentials provisioned for managed home/);

    // The managed home must not have been left with a usable auth.json.
    await expect(fs.access(path.join(managedAgentHome, "auth.json"))).rejects.toBeTruthy();
  });
});

describe("codex sandbox-target credential gate", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    mockRunTargetShellCommand.mockReset();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeCredentiallessManagedHome() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-sandbox-gate-"));
    cleanupDirs.push(root);
    const paperclipHome = path.join(root, "paperclip-home");
    const emptySharedHome = path.join(root, "shared-codex-home");
    await fs.mkdir(emptySharedHome, { recursive: true });
    const managedAgentHome = path.join(
      paperclipHome,
      "instances",
      "default",
      "companies",
      "company-1",
      "agents",
      "agent-1",
      "codex-home",
    );
    const env = {
      PAPERCLIP_HOME: paperclipHome,
      PAPERCLIP_INSTANCE_ID: "default",
      CODEX_HOME: emptySharedHome,
    } as NodeJS.ProcessEnv;
    return { env, managedAgentHome };
  }

  const sandboxTarget = {
    kind: "remote",
    transport: "sandbox",
  } as unknown as Parameters<typeof assertCodexCredentialsLaunchable>[0]["target"];

  it("launches against a sandbox that carries its own Codex login", async () => {
    const { env, managedAgentHome } = await makeCredentiallessManagedHome();
    mockRunTargetShellCommand.mockResolvedValue({ exitCode: 0, timedOut: false, stdout: "", stderr: "" });
    const logs: string[] = [];

    await expect(
      assertCodexCredentialsLaunchable({
        runId: "run-sandbox-login",
        companyId: "company-1",
        configuredCodexHome: managedAgentHome,
        configuredApiKey: null,
        effectiveCodexHome: managedAgentHome,
        target: sandboxTarget,
        cwd: "/workspace",
        env,
        onLog: async (_stream, line) => {
          logs.push(line);
        },
      }),
    ).resolves.toBeUndefined();

    expect(mockRunTargetShellCommand).toHaveBeenCalledWith(
      "run-sandbox-login",
      sandboxTarget,
      'test -f "$HOME/.codex/auth.json"',
      expect.objectContaining({ cwd: "/workspace" }),
    );
    expect(logs.join("")).toContain("sandbox's own Codex login");
  });

  it("fails a sandbox run when neither the host nor the sandbox has credentials", async () => {
    const { env, managedAgentHome } = await makeCredentiallessManagedHome();
    mockRunTargetShellCommand.mockResolvedValue({ exitCode: 1, timedOut: false, stdout: "", stderr: "" });

    await expect(
      assertCodexCredentialsLaunchable({
        runId: "run-sandbox-nologin",
        companyId: "company-1",
        configuredCodexHome: managedAgentHome,
        configuredApiKey: null,
        effectiveCodexHome: managedAgentHome,
        target: sandboxTarget,
        cwd: "/workspace",
        env,
        onLog: async () => {},
      }),
    ).rejects.toThrow(/the sandbox has no Codex login/);
  });

  it("proceeds with a warning when the sandbox login probe fails operationally", async () => {
    const { env, managedAgentHome } = await makeCredentiallessManagedHome();
    mockRunTargetShellCommand.mockRejectedValue(new Error("transport lost"));
    const stderrLines: string[] = [];

    await expect(
      assertCodexCredentialsLaunchable({
        runId: "run-probe-error",
        companyId: "company-1",
        configuredCodexHome: managedAgentHome,
        configuredApiKey: null,
        effectiveCodexHome: managedAgentHome,
        target: sandboxTarget,
        cwd: "/workspace",
        env,
        onLog: async (stream, line) => {
          if (stream === "stderr") stderrLines.push(line);
        },
      }),
    ).resolves.toBeUndefined();
    expect(stderrLines.join("")).toContain("Could not verify the sandbox's Codex login");
  });

  it("treats a probe timeout as unverifiable, not as a missing credential", async () => {
    const { env, managedAgentHome } = await makeCredentiallessManagedHome();
    mockRunTargetShellCommand.mockResolvedValue({ exitCode: 0, timedOut: true, stdout: "", stderr: "" });

    await expect(
      assertCodexCredentialsLaunchable({
        runId: "run-probe-timeout",
        companyId: "company-1",
        configuredCodexHome: managedAgentHome,
        configuredApiKey: null,
        effectiveCodexHome: managedAgentHome,
        target: sandboxTarget,
        cwd: "/workspace",
        env,
        onLog: async () => {},
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps the strict host requirement for non-sandbox targets", async () => {
    const { env, managedAgentHome } = await makeCredentiallessManagedHome();

    await expect(
      assertCodexCredentialsLaunchable({
        runId: "run-local",
        companyId: "company-1",
        configuredCodexHome: managedAgentHome,
        configuredApiKey: null,
        effectiveCodexHome: managedAgentHome,
        target: undefined,
        cwd: "/workspace",
        env,
        onLog: async () => {},
      }),
    ).rejects.toThrow(/Sign in to Codex on the host/);
    expect(mockRunTargetShellCommand).not.toHaveBeenCalled();
  });

  it("does not gate at all when a per-agent OPENAI_API_KEY is configured", async () => {
    const { env, managedAgentHome } = await makeCredentiallessManagedHome();

    await expect(
      assertCodexCredentialsLaunchable({
        runId: "run-api-key",
        companyId: "company-1",
        configuredCodexHome: managedAgentHome,
        configuredApiKey: "sk-agent",
        effectiveCodexHome: managedAgentHome,
        target: sandboxTarget,
        cwd: "/workspace",
        env,
        onLog: async () => {},
      }),
    ).resolves.toBeUndefined();
    expect(mockRunTargetShellCommand).not.toHaveBeenCalled();
  });
});
