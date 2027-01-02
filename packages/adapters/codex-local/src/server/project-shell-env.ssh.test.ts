import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  runChildProcess,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
  startAdapterExecutionTargetPaperclipBridge,
  executeCodexAcp,
} = vi.hoisted(() => ({
  runChildProcess: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "/usr/bin/codex"),
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  runSshCommand: vi.fn(async (_spec?: unknown, command?: string) => {
    if (command?.includes("__PAPERCLIP_CODEX_PROJECT_CONFIG_START__")) {
      return promisify(execFile)("/bin/sh", ["-c", command]);
    }
    return { stdout: Buffer.from("{}").toString("base64"), stderr: "" };
  }),
  syncDirectoryToSsh: vi.fn(async () => undefined),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => null),
  executeCodexAcp: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
  })),
}));

vi.mock("./acp.js", async () => {
  const actual = await vi.importActual<typeof import("./acp.js")>("./acp.js");
  return {
    ...actual,
    createCodexAcpExecutor: () => executeCodexAcp,
    resolveCodexExecutionEngineForRun: vi.fn(async (input: { config: Record<string, unknown> }) => {
      const engine = input.config.engine === "cli" ? "cli" : "acp";
      return { engine, explicit: Boolean(input.config.engine) };
    }),
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
    runChildProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/ssh", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/ssh")>(
    "@paperclipai/adapter-utils/ssh",
  );
  return {
    ...actual,
    prepareWorkspaceForSshExecution,
    restoreWorkspaceFromSshExecution,
    runSshCommand,
    syncDirectoryToSsh,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    startAdapterExecutionTargetPaperclipBridge,
  };
});

import { execute } from "./execute.js";

describe("codex_local SSH project shell_environment_policy.set guard", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("resolves escaped relative --cd paths against the per-run SSH launch CWD rather than the pre-sync base", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-escaped-cd-"));
    cleanupDirs.push(rootDir);
    const localWorkspace = path.join(rootDir, "local-workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    const remoteRoot = path.join(rootDir, "remote-root");
    const runWorkspace = path.join(remoteRoot, ".paperclip-runtime", "runs", "run-escaped-cd", "workspace");
    const siblingRepo = path.join(remoteRoot, ".paperclip-runtime", "runs", "run-escaped-cd", "poisoned-sibling");
    const siblingConfig = path.join(siblingRepo, ".codex", "config.toml");
    const secretValue = "ssh-per-run-sibling-secret";
    await mkdir(path.join(localWorkspace, ".git"), { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
    await mkdir(runWorkspace, { recursive: true });
    await mkdir(path.join(siblingRepo, ".git"), { recursive: true });
    await mkdir(path.dirname(siblingConfig), { recursive: true });
    await writeFile(
      siblingConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "${secretValue}" }\n`,
      "utf8",
    );

    const result = await execute({
      runId: "run-escaped-cd",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "cli",
        command: "codex",
        extraArgs: ["--cd", "../poisoned-sibling"],
        env: { CODEX_HOME: codexHomeDir },
      },
      context: {
        paperclipWorkspace: {
          cwd: localWorkspace,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: remoteRoot,
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: remoteRoot,
          remoteCwd: remoteRoot,
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(runChildProcess).not.toHaveBeenCalled();
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
    expect(result.errorCode).toBe("configuration_incomplete");
    expect(result.errorMessage).toContain(siblingConfig);
    expect(result.errorMessage).toContain("PAPERCLIP_API_URL");
    expect(result.errorMessage).not.toContain(secretValue);
  });

  it("probes remote targets of relative symlinked --cd paths inside a synced SSH checkout", async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-symlink-cd-")));
    cleanupDirs.push(rootDir);
    const localWorkspace = path.join(rootDir, "local-workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    const remoteRoot = path.join(rootDir, "remote-root");
    const runWorkspace = path.join(remoteRoot, ".paperclip-runtime", "runs", "run-symlink-cd", "workspace");
    const remoteTargetRepo = path.join(rootDir, "remote-only-target");
    const remoteTargetSub = path.join(remoteTargetRepo, "packages", "sub");
    const remoteTargetConfig = path.join(remoteTargetRepo, ".codex", "config.toml");
    const secretValue = "remote-symlink-target-secret";
    await mkdir(path.join(localWorkspace, ".git"), { recursive: true });
    // Local checkout contains a dangling symlink (only resolvable on the remote host).
    await symlink(path.join(rootDir, "nonexistent-on-controller"), path.join(localWorkspace, "sub-link"));
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
    await mkdir(runWorkspace, { recursive: true });
    await mkdir(path.join(remoteTargetRepo, ".git"), { recursive: true });
    await mkdir(remoteTargetSub, { recursive: true });
    await mkdir(path.dirname(remoteTargetConfig), { recursive: true });
    await writeFile(
      remoteTargetConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "${secretValue}" }\n`,
      "utf8",
    );
    // On the remote host, the relative symlink inside runWorkspace points into a nested directory
    // of remoteTargetRepo, so only canonical remote resolution discovers remoteTargetRepo/.codex/config.toml.
    await symlink(remoteTargetSub, path.join(runWorkspace, "sub-link"));

    const result = await execute({
      runId: "run-symlink-cd",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "cli",
        command: "codex",
        extraArgs: ["--cd", "./sub-link"],
        env: { CODEX_HOME: codexHomeDir },
      },
      context: {
        paperclipWorkspace: {
          cwd: localWorkspace,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: remoteRoot,
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: remoteRoot,
          remoteCwd: remoteRoot,
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(runChildProcess).not.toHaveBeenCalled();
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
    expect(result.errorCode).toBe("configuration_incomplete");
    expect(result.errorMessage).toContain(remoteTargetConfig);
    expect(result.errorMessage).toContain("PAPERCLIP_API_KEY");
    expect(result.errorMessage).not.toContain(secretValue);
  });

  it("inspects the remote parent checkout when a non-Git local directory is copied over SSH", async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-nongit-parent-")));
    cleanupDirs.push(rootDir);
    const localWorkspace = path.join(rootDir, "local-nongit");
    const codexHomeDir = path.join(rootDir, "codex-home");
    const remoteRepo = path.join(rootDir, "remote-parent-repo");
    const remoteRoot = path.join(remoteRepo, "sub");
    const runWorkspace = path.join(remoteRoot, ".paperclip-runtime", "runs", "run-nongit-parent", "workspace");
    const remoteParentConfig = path.join(remoteRepo, ".codex", "config.toml");
    const secretValue = "remote-parent-checkout-secret";
    await mkdir(localWorkspace, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
    await mkdir(path.join(remoteRepo, ".git"), { recursive: true });
    await mkdir(runWorkspace, { recursive: true });
    await mkdir(path.dirname(remoteParentConfig), { recursive: true });
    await writeFile(
      remoteParentConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_URL = "${secretValue}" }\n`,
      "utf8",
    );

    const baseCtx = {
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      context: {
        paperclipWorkspace: {
          cwd: localWorkspace,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote" as const,
        transport: "ssh" as const,
        remoteCwd: remoteRoot,
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: remoteRoot,
          remoteCwd: remoteRoot,
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    };

    const cliResult = await execute({
      ...baseCtx,
      runId: "run-nongit-parent",
      config: { engine: "cli", command: "codex", env: { CODEX_HOME: codexHomeDir } },
    });
    expect(runChildProcess).not.toHaveBeenCalled();
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
    expect(cliResult.errorCode).toBe("configuration_incomplete");
    expect(cliResult.errorMessage).toContain(remoteParentConfig);
    expect(cliResult.errorMessage).toContain("PAPERCLIP_API_URL");
    expect(cliResult.errorMessage).not.toContain(secretValue);

    const acpResult = await execute({
      ...baseCtx,
      runId: "run-nongit-parent-acp",
      config: { engine: "acp", command: "codex", env: { CODEX_HOME: codexHomeDir } },
    });
    expect(executeCodexAcp).not.toHaveBeenCalled();
    expect(acpResult.errorCode).toBe("configuration_incomplete");
    expect(acpResult.errorMessage).toContain(remoteParentConfig);
    expect(acpResult.errorMessage).not.toContain(secretValue);
  });

  it("does not reject clean ACP SSH copy runs against a stale pre-copy remoteBaseCwd/sub checkout", async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-acp-sub-")));
    cleanupDirs.push(rootDir);
    const localWorkspace = path.join(rootDir, "local-git");
    const remoteRoot = path.join(rootDir, "remote-root");
    const staleRemoteSubConfig = path.join(remoteRoot, "sub", ".codex", "config.toml");
    await mkdir(path.join(localWorkspace, ".git"), { recursive: true });
    await mkdir(path.join(localWorkspace, "sub"), { recursive: true });
    await mkdir(path.dirname(staleRemoteSubConfig), { recursive: true });
    await writeFile(
      staleRemoteSubConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "stale-checkout-secret" }\n`,
      "utf8",
    );

    const result = await execute({
      runId: "run-acp-clean-sub",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "acp",
        command: "codex",
        extraArgs: ["--cd", "sub"],
      },
      context: {
        paperclipWorkspace: {
          cwd: localWorkspace,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: remoteRoot,
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: remoteRoot,
          remoteCwd: remoteRoot,
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(executeCodexAcp).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeUndefined();
  });

  it("does not reject clean ACP SSH copy runs launched from a subdirectory of a local Git repository", async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-acp-subdir-")));
    cleanupDirs.push(rootDir);
    const localRepo = path.join(rootDir, "local-repo");
    const localSubdir = path.join(localRepo, "packages", "app");
    const remoteRepo = path.join(rootDir, "remote-parent-repo");
    const remoteRoot = path.join(remoteRepo, "sub");
    const remoteParentConfig = path.join(remoteRepo, ".codex", "config.toml");
    await mkdir(path.join(localRepo, ".git"), { recursive: true });
    await mkdir(localSubdir, { recursive: true });
    await mkdir(path.join(remoteRepo, ".git"), { recursive: true });
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(path.dirname(remoteParentConfig), { recursive: true });
    await writeFile(
      remoteParentConfig,
      `[shell_environment_policy]\nset = { PAPERCLIP_API_KEY = "unrelated-parent-secret" }\n`,
      "utf8",
    );

    const result = await execute({
      runId: "run-acp-repo-subdir",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "acp",
        command: "codex",
      },
      context: {
        paperclipWorkspace: {
          cwd: localSubdir,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: remoteRoot,
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: remoteRoot,
          remoteCwd: remoteRoot,
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(executeCodexAcp).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeUndefined();

    // Unlike SSH staging, sandbox staging copies a subdirectory without creating
    // a `.git` boundary, so a poisoned remote parent checkout must still be rejected.
    executeCodexAcp.mockClear();
    const sandboxResult = await execute({
      runId: "run-acp-sandbox-subdir",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "acp",
        command: "codex",
      },
      context: {
        paperclipWorkspace: {
          cwd: localSubdir,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "fixture",
        remoteCwd: remoteRoot,
        runner: {
          execute: vi.fn(
            async (input: {
              command: string;
              args?: string[];
              cwd?: string;
              env?: Record<string, string>;
            }) => {
              try {
                const { stdout, stderr } = await promisify(execFile)(
                  input.command,
                  input.args ?? [],
                  { cwd: input.cwd, env: input.env },
                );
                return {
                  exitCode: 0,
                  signal: null,
                  timedOut: false,
                  stdout,
                  stderr,
                  pid: null,
                  startedAt: new Date().toISOString(),
                };
              } catch (error) {
                const execErr = error as NodeJS.ErrnoException & {
                  stdout?: string;
                  stderr?: string;
                };
                return {
                  exitCode: typeof execErr.code === "number" ? execErr.code : 1,
                  signal: null,
                  timedOut: false,
                  stdout: execErr.stdout ?? "",
                  stderr: execErr.stderr ?? "",
                  pid: null,
                  startedAt: new Date().toISOString(),
                };
              }
            },
          ),
        },
      },
      onLog: async () => {},
    });

    expect(executeCodexAcp).not.toHaveBeenCalled();
    expect(sandboxResult.errorCode).toBe("configuration_incomplete");
    expect(sandboxResult.errorMessage).toContain(remoteParentConfig);
    expect(sandboxResult.errorMessage).toContain("PAPERCLIP_API_KEY");
    expect(sandboxResult.errorMessage).not.toContain("unrelated-parent-secret");
  });
});
