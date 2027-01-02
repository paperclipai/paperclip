import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execute } from "./execute.js";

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

  it("skips local project config inspection for remote-only in-place checkouts", async () => {
    const repoRoot = await makeTempDir("paperclip-codex-remote-inplace-");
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
      runId: "run-remote-in-place",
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
    // it proceeds to engine selection, where the fake ACP command is unavailable.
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
});
