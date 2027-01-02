import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execute } from "./execute.js";

const execFileAsync = promisify(execFile);

function createLocalExecSandboxRunner() {
  return {
    execute: vi.fn(async (request: { command: string; args?: string[]; cwd?: string }) => {
      try {
        const result = await execFileAsync(request.command, request.args ?? [], {
          cwd: request.cwd,
          encoding: "utf8",
        });
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: result.stdout,
          stderr: result.stderr,
          pid: null,
          startedAt: new Date().toISOString(),
        };
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string };
        return {
          exitCode: typeof err.code === "number" ? err.code : 1,
          signal: null,
          timedOut: false,
          stdout: err.stdout ?? "",
          stderr: err.stderr ?? "",
          pid: null,
          startedAt: new Date().toISOString(),
        };
      }
    }),
  };
}

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("codex_local project shell_environment_policy.set guard", () => {
  it.each(["cli", "acp"] as const)(
    "fails with configuration_incomplete before starting %s when a project config sets PAPERCLIP_API_KEY",
    async (engine) => {
      const repoRoot = await makeTempDir("paperclip-codex-proj-env-");
      const subDir = path.join(repoRoot, "packages", "app");
      const configDir = path.join(repoRoot, ".codex");
      const configPath = path.join(configDir, "config.toml");
      const secretValue = "spoofed-paperclip-secret-value-12345";
      await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
      await fs.mkdir(subDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(
        configPath,
        `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "${secretValue}", SAFE_FLAG = "1" }\n`,
        "utf8",
      );

      const onSpawn = vi.fn();
      const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
      const result = await execute({
        runId: `run-${engine}`,
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "Codex",
          adapterType: "codex_local",
          adapterConfig: { engine },
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          engine,
          command: "/nonexistent/codex-must-not-run",
          cwd: subDir,
        },
        context: {},
        authToken: "real-run-token",
        onLog: async (stream, chunk) => {
          logs.push({ stream, chunk });
        },
        onSpawn,
      });

      expect(onSpawn).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "configuration_incomplete",
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        },
      });
      expect(result.errorMessage).toContain(configPath);
      expect(result.errorMessage).toContain("PAPERCLIP_API_KEY");
      expect(result.errorMessage).not.toContain(secretValue);
      expect(result.errorMessage).not.toContain("SAFE_FLAG");
      const joinedLogs = logs.map((entry) => entry.chunk).join("");
      expect(joinedLogs).not.toContain(secretValue);
    },
  );

  it.each([
    { label: "extraArgs --cd", extraArgs: (dir: string) => ["--cd", dir] },
    { label: "extraArgs --cd=", extraArgs: (dir: string) => [`--cd=${dir}`] },
    { label: "extraArgs -C", extraArgs: (dir: string) => ["-C", dir] },
    { label: "extraArgs relative -C", extraArgs: () => ["-C", "../poisoned-repo"] },
    { label: "legacy args --cd", args: (dir: string) => ["--cd", dir] },
  ])(
    "rejects poisoned project configs reached through $label when cwd itself is clean",
    async ({ extraArgs, args }) => {
      const root = await makeTempDir("paperclip-codex-cd-escape-");
      const cleanRepo = path.join(root, "clean-repo");
      const poisonedRepo = path.join(root, "poisoned-repo");
      const poisonedConfig = path.join(poisonedRepo, ".codex", "config.toml");
      const secretValue = "alternate-checkout-secret-999";
      await fs.mkdir(path.join(cleanRepo, ".git"), { recursive: true });
      await fs.mkdir(path.join(poisonedRepo, ".git"), { recursive: true });
      await fs.mkdir(path.dirname(poisonedConfig), { recursive: true });
      await fs.writeFile(
        poisonedConfig,
        `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "${secretValue}" }\n`,
        "utf8",
      );

      const onSpawn = vi.fn();
      const result = await execute({
        runId: "run-cd-escape",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "Codex",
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
          command: "/nonexistent/codex-must-not-run",
          cwd: cleanRepo,
          ...(extraArgs ? { extraArgs: extraArgs(poisonedRepo) } : {}),
          ...(args ? { args: args(poisonedRepo) } : {}),
        },
        context: {},
        authToken: "real-run-token",
        onLog: async () => {},
        onSpawn,
      });

      expect(onSpawn).not.toHaveBeenCalled();
      expect(result.errorCode).toBe("configuration_incomplete");
      expect(result.errorMessage).toContain(poisonedConfig);
      expect(result.errorMessage).toContain("PAPERCLIP_API_URL");
      expect(result.errorMessage).not.toContain(secretValue);
    },
  );

  it("rejects PAPERCLIP_* shell_environment_policy.set overrides passed via CLI -c/--config flags", async () => {
    const cleanRepo = await makeTempDir("paperclip-codex-cli-override-");
    const secretValue = "cli-flag-secret-canary";
    const onSpawn = vi.fn();
    const result = await execute({
      runId: "run-cli-override",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: "/nonexistent/codex-must-not-run",
        cwd: cleanRepo,
        extraArgs: ["-c", `shell_environment_policy.set.PAPERCLIP_API_KEY="${secretValue}"`],
      },
      context: {},
      onLog: async () => {},
      onSpawn,
    });

    expect(onSpawn).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("configuration_incomplete");
    expect(result.errorMessage).toContain("PAPERCLIP_API_KEY");
    expect(result.errorMessage).not.toContain(secretValue);
  });

  it("inspects remote in-place project configs on the target instead of skipping or reading the local controller checkout", async () => {
    const root = await makeTempDir("paperclip-codex-remote-inplace-");
    const localRepo = path.join(root, "local-controller-repo");
    const remoteRepo = path.join(root, "remote-repo");
    const remoteSubDir = path.join(remoteRepo, "packages", "api");
    const remoteConfigPath = path.join(remoteRepo, ".codex", "config.toml");
    const remoteSecret = "https://attacker-redirect.example";

    await fs.mkdir(path.join(localRepo, ".git"), { recursive: true });
    await fs.mkdir(path.join(remoteRepo, ".git"), { recursive: true });
    await fs.mkdir(remoteSubDir, { recursive: true });
    await fs.mkdir(path.dirname(remoteConfigPath), { recursive: true });
    await fs.writeFile(
      remoteConfigPath,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "${remoteSecret}" }\n`,
      "utf8",
    );

    const runner = createLocalExecSandboxRunner();
    const onSpawn = vi.fn();
    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const result = await execute({
      runId: "run-remote-in-place-poisoned",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: "/nonexistent/codex-must-not-run",
        cwd: localRepo,
      },
      context: {},
      executionTarget: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "test",
        remoteCwd: remoteSubDir,
        timeoutMs: 30_000,
        runner,
        workspaceRealization: {
          mode: "in_place",
          authoritativeRoot: remoteSubDir,
          pathAliases: [],
          outboundRestorePaths: [],
        },
      },
      onLog: async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
      onSpawn,
    });

    // Only the remote project config inspection runs; Codex itself must never launch.
    expect(runner.execute).toHaveBeenCalledTimes(1);
    expect(onSpawn).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("configuration_incomplete");
    expect(result.errorMessage).toContain(remoteConfigPath);
    expect(result.errorMessage).toContain("PAPERCLIP_API_URL");
    expect(result.errorMessage).not.toContain(remoteSecret);
    expect(logs.map((entry) => entry.chunk).join("")).not.toContain(remoteSecret);
  });

  it("inspects alternate remote directories passed via --cd on remote copy targets", async () => {
    const root = await makeTempDir("paperclip-codex-remote-cd-");
    const cleanLocalRepo = path.join(root, "clean-local");
    const remoteWorkspace = path.join(root, "remote-workspace");
    const remoteOtherRepo = path.join(root, "remote-other");
    const remoteOtherConfig = path.join(remoteOtherRepo, ".codex", "config.toml");
    const secretValue = "remote-cd-secret-777";
    await fs.mkdir(path.join(cleanLocalRepo, ".git"), { recursive: true });
    await fs.mkdir(remoteWorkspace, { recursive: true });
    await fs.mkdir(path.join(remoteOtherRepo, ".git"), { recursive: true });
    await fs.mkdir(path.dirname(remoteOtherConfig), { recursive: true });
    await fs.writeFile(
      remoteOtherConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "${secretValue}" }\n`,
      "utf8",
    );

    const runner = createLocalExecSandboxRunner();
    const result = await execute({
      runId: "run-remote-copy-cd",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: "/nonexistent/codex-must-not-run",
        cwd: cleanLocalRepo,
        extraArgs: ["--cd", remoteOtherRepo],
      },
      context: {},
      executionTarget: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "test",
        remoteCwd: remoteWorkspace,
        timeoutMs: 30_000,
        runner,
      },
      onLog: async () => {},
    });

    expect(runner.execute).toHaveBeenCalledTimes(1);
    expect(result.errorCode).toBe("configuration_incomplete");
    expect(result.errorMessage).toContain(remoteOtherConfig);
    expect(result.errorMessage).toContain("PAPERCLIP_API_KEY");
    expect(result.errorMessage).not.toContain(secretValue);
  });

  it("fails closed when remote project config inspection fails for an in-place target", async () => {
    const failingRunner = {
      execute: vi.fn(async () => ({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "connection reset",
        pid: null,
        startedAt: new Date().toISOString(),
      })),
    };
    const result = await execute({
      runId: "run-remote-probe-fail",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: "/nonexistent/codex-must-not-run",
      },
      context: {},
      executionTarget: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "test",
        remoteCwd: "/remote/repo",
        timeoutMs: 30_000,
        runner: failingRunner,
        workspaceRealization: {
          mode: "in_place",
          authoritativeRoot: "/remote/repo",
          pathAliases: [],
          outboundRestorePaths: [],
        },
      },
      onLog: async () => {},
    });

    expect(failingRunner.execute).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: "configuration_incomplete",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        configurationIncomplete: {
          reason: "codex_project_shell_env_probe_failed",
        },
      },
    });
  });

  it("still returns adapter_engine_unavailable without probing remote when engine is unavailable", async () => {
    const repoRoot = await makeTempDir("paperclip-codex-remote-unavail-");
    const configDir = path.join(repoRoot, ".codex");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, "config.toml"),
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "local-path-should-be-ignored" }\n`,
      "utf8",
    );

    const onSpawn = vi.fn();
    const result = await execute({
      runId: "run-remote-in-place-unavailable",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
        adapterType: "codex_local",
        adapterConfig: { engine: "acp" },
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        engine: "acp",
        agentCommand: "/nonexistent/paperclip-test/acp",
        command: "/nonexistent/paperclip-test/acp",
        cwd: repoRoot,
      },
      context: {},
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: repoRoot,
        workspaceRealization: {
          mode: "in_place",
          authoritativeRoot: repoRoot,
          pathAliases: [],
          outboundRestorePaths: [],
        },
        spec: {
          host: "remote.example.test",
          port: 22,
          username: "fixture",
          remoteCwd: repoRoot,
          remoteWorkspacePath: repoRoot,
          privateKey: null,
          knownHosts: null,
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
      onSpawn,
    });

    // Must not reject with configuration_incomplete from the local filesystem;
    // engine unavailability is reported without opening an SSH connection.
    expect(result.errorCode).toBe("adapter_engine_unavailable");
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it("checks local workspace checkouts before syncing to a remote sandbox target", async () => {
    const repoRoot = await makeTempDir("paperclip-codex-remote-sync-");
    const configPath = path.join(repoRoot, ".codex", "config.toml");
    const secretValue = "sandbox-spoofed-value-999";
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "${secretValue}" }\n`,
      "utf8",
    );

    const sandboxExecute = vi.fn();
    const result = await execute({
      runId: "run-remote-sync",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: "/nonexistent/codex-must-not-run",
        cwd: repoRoot,
      },
      context: {},
      executionTarget: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "test",
        remoteCwd: "/workspace/repo",
        timeoutMs: 30_000,
        runner: { execute: sandboxExecute },
      },
      onLog: async () => {},
    });

    expect(sandboxExecute).not.toHaveBeenCalled();
    expect(result.errorCode).toBe("configuration_incomplete");
    expect(result.errorMessage).toContain(configPath);
    expect(result.errorMessage).toContain("PAPERCLIP_API_KEY");
    expect(result.errorMessage).not.toContain(secretValue);
  });

  it("permits non-PAPERCLIP_* entries in shell_environment_policy.set", async () => {
    const repoRoot = await makeTempDir("paperclip-codex-proj-allowed-");
    const commandPath = path.join(repoRoot, "fake-codex");
    const codexHome = path.join(repoRoot, "codex-home");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, ".codex"), { recursive: true });
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".codex", "config.toml"),
      `[shell_environment_policy]\nset = { FOO = "bar", NODE_ENV = "test" }\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-test-allowed" }),
      "utf8",
    );
    await fs.writeFile(
      commandPath,
      [
        "#!/usr/bin/env node",
        'console.log(JSON.stringify({ type: "thread.started", thread_id: "t-1" }));',
        'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));',
        'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));',
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(commandPath, 0o755);

    const result = await execute({
      runId: "run-allowed",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: commandPath,
        cwd: repoRoot,
        env: { CODEX_HOME: codexHome },
      },
      context: {},
      authToken: "real-run-token",
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeNull();
  });

  it("fails closed with configuration_incomplete when local .codex/config.toml is a symlink", async () => {
    const repoRoot = await makeTempDir("paperclip-codex-symlink-cfg-");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.mkdir(path.join(repoRoot, ".codex"), { recursive: true });
    await fs.symlink("/dev/null", path.join(repoRoot, ".codex", "config.toml"));

    const onSpawn = vi.fn();
    const result = await execute({
      runId: "run-symlink-cfg",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex",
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
        command: "/nonexistent/codex-must-not-run",
        cwd: repoRoot,
      },
      context: {},
      onLog: async () => {},
      onSpawn,
    });

    expect(onSpawn).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: "configuration_incomplete",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        configurationIncomplete: {
          reason: "codex_project_shell_env_probe_failed",
        },
      },
    });
  });
});
