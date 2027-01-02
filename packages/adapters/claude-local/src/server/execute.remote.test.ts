import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

const {
  runChildProcess,
  executeAcp,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  syncDirectoryToSsh,
  runSshCommand,
  startAdapterExecutionTargetPaperclipBridge,
  prepareAdapterExecutionTargetRuntimeSpy,
} = vi.hoisted(() => ({
  executeAcp: vi.fn(async (_ctx?: unknown) => ({ exitCode: 0, signal: null, timedOut: false, resultJson: { engine: "acp" } })),
  runChildProcess: vi.fn(async (_runId: string, _command: string, args: string[]): Promise<RunProcessResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: args.includes("--version")
      ? "2.1.284 (Claude Code)\n"
      : [
          JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
          JSON.stringify({ type: "assistant", session_id: "claude-session-1", message: { content: [{ type: "text", text: "hello" }] } }),
          JSON.stringify({ type: "result", session_id: "claude-session-1", result: "hello", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }),
        ].join("\n"),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn<typeof import("@paperclipai/adapter-utils/server-utils").ensureCommandResolvable>(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "ssh://fixture@127.0.0.1:2222/remote/workspace :: claude"),
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  syncDirectoryToSsh: vi.fn(async (_input?: { localDir: string; remoteDir: string }) => undefined),
  runSshCommand: vi.fn(async (_spec: unknown, command: string) => ({ stdout: command.includes("mktemp -d") ? "/tmp/paperclip-ssh-runtime.claude\n" : "", stderr: "" })),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => ({
    env: {
      PAPERCLIP_API_URL: "http://127.0.0.1:4310",
      PAPERCLIP_API_KEY: "bridge-token",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
    },
    stop: async () => {},
  })),
  prepareAdapterExecutionTargetRuntimeSpy: vi.fn(),
}));

const { probeClaudeSkillListing } = vi.hoisted(() => ({
  probeClaudeSkillListing: vi.fn(async (_input?: unknown): Promise<string | null> => null),
}));

vi.mock("./skill-listing-probe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skill-listing-probe.js")>();
  return { ...actual, probeClaudeSkillListing };
});

vi.mock("./acp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acp.js")>();
  return { ...actual, createClaudeAcpExecutor: () => executeAcp };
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
    syncDirectoryToSsh,
    runSshCommand,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    prepareAdapterExecutionTargetRuntime: async (
      ...args: Parameters<typeof actual.prepareAdapterExecutionTargetRuntime>
    ) => {
      prepareAdapterExecutionTargetRuntimeSpy(...args);
      const [input] = args;
      if (input.target?.kind === "remote" && input.target.transport === "sandbox") {
        return {
          target: input.target,
          workspaceRemoteDir: input.target.remoteCwd,
          runtimeRootDir: "/remote/.paperclip-runtime/claude",
          assetDirs: {
            skills: "/remote/.paperclip-runtime/claude/skills",
            "mcp-config": "/remote/.paperclip-runtime/claude/mcp-config",
          },
          additionalSourceDirs: {},
          additionalSourceFailures: [],
          workspaceSyncSnapshot: null,
          restoreWorkspace: async () => {},
        };
      }
      return actual.prepareAdapterExecutionTargetRuntime(...args);
    },
    startAdapterExecutionTargetPaperclipBridge,
  };
});

import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";
import { resetClaudeCliCapabilitiesCacheForTests } from "./cli-capabilities.js";

describe("claude remote execution", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetClaudeCliCapabilitiesCacheForTests();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function managedSshAcpContext(engine?: string) {
    return {
      runId: "managed-ssh-acp", agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task" },
      config: { engine, managedAiConnection: { provider: "anthropic", method: "subscription", identity: "selected-account" },
        env: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-selected-token" } } as Record<string, unknown>,
      context: {}, onLog: async () => {},
      executionTarget: { kind: "remote" as const, transport: "ssh" as const, remoteCwd: "/remote/workspace",
        spec: { useHostAuth: false as boolean | undefined, host: "ssh.example.test", port: 22, username: "agent", remoteCwd: "/remote/workspace", remoteWorkspacePath: "/remote/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true },
        workspaceRealization: { mode: "copy" as "copy" | "in_place", authoritativeRoot: "/remote/workspace", pathAliases: [], outboundRestorePaths: [] } },
    };
  }

  it.each([undefined, "acp"].flatMap(engine => (["copy", "in_place"] as const).map(mode => ({ engine, mode }))))(
    "admits managed SSH ACP through the public execution entry (engine=$engine, workspace=$mode)", async ({ engine, mode }) => {
    const ctx = managedSshAcpContext(engine);
    ctx.executionTarget.workspaceRealization.mode = mode;
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>("@paperclipai/adapter-utils/server-utils");
    const bin = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-client-probe-"));
    cleanupDirs.push(bin);
    await writeFile(path.join(bin, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const originalResolve = ensureCommandResolvable.getMockImplementation()!;
    ensureCommandResolvable.mockImplementationOnce(actual.ensureCommandResolvable);
    const previousPath = process.env.PATH;
    process.env.PATH = bin;
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "fixture-server-secret";
    try {
      expect(await execute(ctx)).toMatchObject({ exitCode: 0, resultJson: { engine: "acp" } });
      expect(executeAcp).toHaveBeenCalledWith(ctx);
      const probe = ensureCommandResolvable.mock.calls[0] as unknown as unknown[];
      expect(probe[0]).toBe("claude-agent-acp");
      expect(Object.keys(probe[2] as Record<string, unknown>)).toEqual(["PATH"]);
      expect((probe[2] as Record<string, unknown>).PATH === bin).toBe(true);
      expect(probe[3]).toMatchObject({ remoteExecution: { host: "ssh.example.test", useHostAuth: false } });
    } finally {
      ensureCommandResolvable.mockReset().mockImplementation(originalResolve);
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
    }
  });

  it.each(["host auth", "legacy auth", "missing account", "confinement", "missing SSH client"])("rejects unsupported SSH ACP at the public execution entry: %s", async reason => {
    const ctx = managedSshAcpContext("acp");
    const originalResolve = ensureCommandResolvable.getMockImplementation()!;
    if (reason === "host auth") ctx.executionTarget.spec.useHostAuth = true;
    if (reason === "legacy auth") ctx.executionTarget.spec.useHostAuth = undefined;
    if (reason === "missing account") delete ctx.config.managedAiConnection;
    if (reason === "confinement") ctx.config.filesystemScope = "workspace";
    const previousPath = process.env.PATH;
    if (reason === "missing SSH client") {
      const bin = await mkdtemp(path.join(os.tmpdir(), "paperclip-no-ssh-client-"));
      cleanupDirs.push(bin);
      process.env.PATH = bin;
      const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>("@paperclipai/adapter-utils/server-utils");
      ensureCommandResolvable.mockImplementationOnce(actual.ensureCommandResolvable);
    }
    try {
      expect(await execute(ctx)).toMatchObject({ exitCode: 1, errorCode: "adapter_engine_unavailable" });
      expect(executeAcp).not.toHaveBeenCalled();
    } finally {
      ensureCommandResolvable.mockReset().mockImplementation(originalResolve);
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it.each([false, true])("keeps managed SSH Claude conversations and scrubs credentials (follow-up fails=%s)", async fails => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-ssh-conversation-"));
    cleanupDirs.push(root);
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const homes = await Promise.all(["first", "next"].map(async name => {
      const home = path.join(root, name); await mkdir(home); return home;
    }));
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const originalRun = runChildProcess.getMockImplementation()!;
    const originalSsh = runSshCommand.getMockImplementation()!;
    const originalSync = syncDirectoryToSsh.getMockImplementation()!;
    let firstHome = "";
    let calls = 0;
    const privateRoots: string[] = [];
    runSshCommand.mockImplementation(async (_spec, command) => {
      const result = await promisify(execFile)("sh", ["-c", command]);
      if (command.includes("mktemp -d")) privateRoots.push(result.stdout.trim());
      return result;
    });
    syncDirectoryToSsh.mockImplementation(async input => { await cp(input!.localDir, input!.remoteDir, { recursive: true }); });
    runChildProcess.mockImplementation(async (...args: unknown[]) => {
      const argv = args[2] as string[];
      if (!argv.includes("--print")) return originalRun(args[0] as string, args[1] as string, argv);
      const options = args[3] as { env: Record<string, string>; cwd: string };
      const home = options.env.CLAUDE_CONFIG_DIR!;
      const transcript = path.join(home, "projects", "fixture-workspace", sessionId + ".jsonl");
      calls += 1;
      expect(options.cwd).toBe(workspace);
      if (calls === 1) {
        firstHome = home;
        await mkdir(path.dirname(transcript), { recursive: true });
        await writeFile(transcript, "fixture prior conversation");
      } else if (calls === 2) {
        expect(home).toBe(firstHome);
        expect(argv).toContain("--resume");
        expect(argv).toContain(sessionId);
        expect(await readFile(transcript, "utf8")).toBe("fixture prior conversation");
      } else {
        expect(home).not.toBe(firstHome);
        expect(argv).not.toContain("--resume");
        await expect(stat(transcript)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await writeFile(path.join(home, ".credentials.json"), "fixture credential");
      await writeFile(path.join(home, "settings.json"), "fixture private config");
      if (calls === 2 && fails) throw new Error("fixture Claude follow-up failed");
      return { exitCode: 0, signal: null, timedOut: false, stdout: JSON.stringify({ type: "result", subtype: "success", session_id: sessionId, result: "hello" }), stderr: "", pid: 123, startedAt: new Date().toISOString() };
    });
    const context = {
      agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "claude_local", adapterConfig: {} },
      context: { paperclipWorkspace: { cwd: workspace, source: "project_primary" } },
      executionTarget: { kind: "remote" as const, transport: "ssh" as const, remoteCwd: workspace,
        spec: { useHostAuth: false, host: "ssh.example.test", port: 22, username: "agent", remoteWorkspacePath: workspace, remoteCwd: workspace, privateKey: null, knownHosts: null, strictHostKeyChecking: true },
        workspaceRealization: { mode: "in_place" as const, authoritativeRoot: workspace, pathAliases: [], outboundRestorePaths: [] } },
      onLog: async () => {},
    };
    const config = (home: string) => ({ engine: "cli", command: "claude", managedAiConnection: { provider: "anthropic", method: "subscription", identity: "selected-account", sessionIdentity: "selected-account-session" },
      env: { HOME: home, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_OAUTH_TOKEN: "fixture-token", ANTHROPIC_API_KEY: "" } });
    try {
      const first = await execute({ ...context, runId: "first", config: config(homes[0]!), runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task" } });
      expect(first.sessionId).toBe(sessionId);
      expect(await readdir(firstHome)).toEqual(["projects"]);
      const saved = sessionCodec.deserialize(JSON.parse(JSON.stringify(sessionCodec.serialize(first.sessionParams!))))!;
      await rm(homes[0]!, { recursive: true, force: true });
      const next = execute({ ...context, runId: "next", config: config(homes[1]!), runtime: { sessionId, sessionParams: saved, sessionDisplayId: sessionId, taskKey: "task" } });
      if (fails) await expect(next).rejects.toThrow("fixture Claude follow-up failed");
      else expect((await next).sessionId).toBe(sessionId);
      expect(calls).toBe(2);
      expect(await readdir(firstHome)).toEqual(["projects"]);
      expect((await stat(firstHome)).mode & 0o077).toBe(0);
      await expect(stat(homes[0]!)).rejects.toMatchObject({ code: "ENOENT" });
      if (!fails) {
        const changed = config(homes[1]!);
        changed.managedAiConnection.sessionIdentity = "another-account-session";
        for (const [runId, nextConfig, sessionParams] of [
          ["another-account", changed, saved],
          ["old-params", config(homes[1]!), { sessionId, cwd: workspace, remoteExecution: saved.remoteExecution }],
        ] as const) {
          const result = await execute({ ...context, runId, config: nextConfig, runtime: { sessionId, sessionParams, sessionDisplayId: sessionId, taskKey: "task" } });
          expect(result.resultJson).toMatchObject({ sessionReset: { code: "claude_ssh_session_state_unavailable" } });
          expect(result.sessionParams?.sshClaudeConversationId).not.toBe(saved.sshClaudeConversationId);
        }
        expect(calls).toBe(4);
      }
      for (const dir of privateRoots) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      runChildProcess.mockReset().mockImplementation(originalRun);
      runSshCommand.mockReset().mockImplementation(originalSsh);
      syncDirectoryToSsh.mockReset().mockImplementation(originalSync);
    }
  });

  it.each(["copy", "in_place"] as const)("uses the agent's subscription in a private SSH home without reading the SSH user's Claude login (workspace=%s)", async mode => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-selected-ssh-"));
    cleanupDirs.push(rootDir);
    const remoteMount = path.join(rootDir, "remote-filesystem");
    const workspaceDir = mode === "in_place" ? path.join(remoteMount, "workspace") : path.join(rootDir, "workspace");
    const providerHome = path.join(rootDir, "selected-provider");
    if (mode === "in_place") await writeFile(remoteMount, "The SSH workspace is not a local directory.");
    else await mkdir(workspaceDir);
    await mkdir(providerHome);
    const remoteCwd = mode === "in_place" ? workspaceDir : "/remote/workspace";
    const logs: string[] = [];
    await execute({
      runId: "selected-subscription", agent: { id: "agent-1", companyId: "company-1", name: "Configured agent", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "claude", managedAiConnection: { provider: "anthropic", method: "subscription", identity: "selected-account" },
        env: { HOME: rootDir, CLAUDE_CONFIG_DIR: providerHome, CLAUDE_CODE_OAUTH_TOKEN: "selected-agent-token", ANTHROPIC_API_KEY: "" } },
      context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
      executionTarget: { kind: "remote", transport: "ssh", remoteCwd,
        spec: { useHostAuth: false, host: "127.0.0.1", port: 2222, username: "fixture", remoteWorkspacePath: remoteCwd, remoteCwd, privateKey: null, knownHosts: null, strictHostKeyChecking: false },
        workspaceRealization: { mode, authoritativeRoot: remoteCwd, pathAliases: [], outboundRestorePaths: [] } },
      onLog: async (_stream, chunk) => { logs.push(chunk); },
    });
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({ localDir: providerHome, remoteDir: "/tmp/paperclip-ssh-runtime.claude/config-seed" }));
    const providerCall = runChildProcess.mock.calls.find(call => call[2].includes("--print")) as unknown as [string, string, string[], { env: Record<string, string>; cwd: string }];
    expect(providerCall[3].env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "selected-agent-token", HOME: "/tmp/paperclip-ssh-runtime.claude", ANTHROPIC_API_KEY: "" });
    if (mode === "copy") expect(providerCall[3].env.CLAUDE_CONFIG_DIR).toBe("/tmp/paperclip-ssh-runtime.claude/config");
    else expect(path.posix.relative(remoteCwd, providerCall[3].env.CLAUDE_CONFIG_DIR!)).toMatch(/^\.paperclip-runtime\/claude\/conversations\/[a-f0-9]+\/[a-f0-9]+$/);
    const materialize = runSshCommand.mock.calls.find(call => call[1].includes("config-seed"));
    expect(materialize?.[1]).not.toContain(".claude/\u0024{file}");
    expect(runSshCommand).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("rm -rf -- '/tmp/paperclip-ssh-runtime.claude'"), expect.anything());
    expect(logs.join("")).not.toContain("selected-agent-token");
    if (mode === "in_place") {
      expect(providerCall[3].cwd).toBe(remoteCwd);
      expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
      expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
      expect(await readFile(remoteMount, "utf8")).toBe("The SSH workspace is not a local directory.");
    }
  });

  it("removes the selected account's SSH home when Claude setup fails before launch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-ssh-failure-"));
    cleanupDirs.push(root);
    const workspace = path.join(root, "workspace"), home = path.join(root, "selected");
    await mkdir(workspace); await mkdir(home);
    runSshCommand.mockImplementationOnce(async () => ({ stdout: "/tmp/paperclip-ssh-runtime.failed\n", stderr: "" }))
      .mockRejectedValueOnce(new Error("fixture materialization failure"));
    await expect(execute({ runId: "failed", agent: { id: "agent-1", companyId: "company-1", name: "Selected", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "claude", managedAiConnection: { provider: "anthropic", identity: "selected" }, env: { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_OAUTH_TOKEN: "fixture-selected" } },
      context: { paperclipWorkspace: { cwd: workspace, source: "project_primary" } },
      executionTransport: { remoteExecution: { useHostAuth: false, host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: "/workspace", remoteWorkspacePath: "/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true } }, onLog: async () => {},
    })).rejects.toThrow("fixture materialization failure");
    expect(runChildProcess).not.toHaveBeenCalled();
    expect(runSshCommand).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("rm -rf -- '/tmp/paperclip-ssh-runtime.failed'"), expect.anything());
  });

  it("prepares the workspace, syncs Claude runtime assets, and restores workspace changes for remote SSH execution", async () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    vi.stubEnv("ANTHROPIC_MODEL", "host-only-model");
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-remote-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const alternateWorkspaceDir = path.join(rootDir, "workspace-other");
    const instructionsPath = path.join(rootDir, "instructions.md");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-1/workspace";
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(alternateWorkspaceDir, { recursive: true });
    await writeFile(instructionsPath, "Use the remote workspace.\n", "utf8");

    await execute({
      runId: "run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "claude",
        instructionsFilePath: instructionsPath,
        env: {
          QA_PROJECT_WORKSPACE_CWD: workspaceDir,
          RANDOM_WORKSPACE_CWD: workspaceDir,
          OTHER_ENV: workspaceDir,
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
          strategy: "git_worktree",
          workspaceId: "workspace-1",
          repoUrl: "https://github.com/paperclipai/paperclip.git",
          repoRef: "main",
          branchName: "feature/remote-claude",
          worktreePath: workspaceDir,
        },
        paperclipWorkspaces: [
          {
            workspaceId: "workspace-1",
            cwd: workspaceDir,
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "main",
          },
          {
            workspaceId: "workspace-2",
            cwd: alternateWorkspaceDir,
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "feature/other",
          },
        ],
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(prepareWorkspaceForSshExecution).toHaveBeenCalledTimes(1);
    expect(prepareWorkspaceForSshExecution).toHaveBeenCalledWith(expect.objectContaining({
      localDir: workspaceDir,
      remoteDir: managedRemoteWorkspace,
    }));
    // One sync per registered runtime asset: skills and mcp-config.
    expect(syncDirectoryToSsh).toHaveBeenCalledTimes(2);
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      remoteDir: `${managedRemoteWorkspace}/.paperclip-runtime/claude/skills`,
      followSymlinks: true,
    }));
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      remoteDir: `${managedRemoteWorkspace}/.paperclip-runtime/claude/mcp-config`,
      followSymlinks: true,
    }));
    expect(runChildProcess.mock.calls.filter(call => !call[2].includes("--version"))).toHaveLength(1);
    const call = runChildProcess.mock.calls.find(call => !call[2].includes("--version")) as unknown as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    expect(call?.[2]).toEqual(expect.arrayContaining(["--model", "claude-opus-5-5"]));
    expect(call?.[2]).toContain("--dangerously-skip-permissions");
    expect(call?.[2]).not.toContain("--allowedTools");
    expect(call?.[2]).toContain("--append-system-prompt-file");
    expect(call?.[2]).toContain(
      `${managedRemoteWorkspace}/.paperclip-runtime/claude/skills/agent-instructions.md`,
    );
    expect(call?.[2]).toContain("--add-dir");
    expect(call?.[2]).toContain(`${managedRemoteWorkspace}/.paperclip-runtime/claude/skills`);
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_CWD).toBe(managedRemoteWorkspace);
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_WORKTREE_PATH).toBeUndefined();
    expect(JSON.parse(call?.[3].env.PAPERCLIP_WORKSPACES_JSON ?? "[]")).toEqual([
      {
        workspaceId: "workspace-1",
        cwd: managedRemoteWorkspace,
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "main",
      },
      {
        workspaceId: "workspace-2",
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "feature/other",
      },
    ]);
    expect(call?.[3].env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:4310");
    expect(call?.[3].env.PAPERCLIP_API_BRIDGE_MODE).toBe("queue_v1");
    expect(call?.[3].env.QA_PROJECT_WORKSPACE_CWD).toBe(managedRemoteWorkspace);
    expect(call?.[3].env.RANDOM_WORKSPACE_CWD).toBe(managedRemoteWorkspace);
    expect(call?.[3].env.OTHER_ENV).toBe(workspaceDir);
    expect(call?.[3].remoteExecution?.remoteCwd).toBe(managedRemoteWorkspace);
    expect(startAdapterExecutionTargetPaperclipBridge).toHaveBeenCalledTimes(1);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledWith(expect.objectContaining({
      localDir: workspaceDir,
      remoteDir: managedRemoteWorkspace,
    }));
  });

  it("does not resume saved Claude sessions for remote SSH execution without a matching remote identity", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-remote-resume-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    await execute({
      runId: "run-ssh-no-resume",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "12345678-1234-4abc-9def-123456789012",
        sessionParams: {
          sessionId: "12345678-1234-4abc-9def-123456789012",
          cwd: "/remote/workspace",
        },
        sessionDisplayId: "12345678-1234-4abc-9def-123456789012",
        taskKey: null,
      },
      config: { model: "claude-opus-5",
        engine: "cli",
        command: "claude",
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(runChildProcess.mock.calls.filter(call => !call[2].includes("--version"))).toHaveLength(1);
    const call = runChildProcess.mock.calls.find(call => !call[2].includes("--version")) as unknown as [string, string, string[]] | undefined;
    expect(call?.[2]).not.toContain("--resume");
  });

  it("explains a remote-to-local session reset even when the cwd matches", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-local-reset-"));
    cleanupDirs.push(rootDir);
    vi.stubEnv("PAPERCLIP_HOME", rootDir);
    const onLog = vi.fn(async () => {});

    await execute({
      runId: "run-local-reset",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
      runtime: {
        sessionId: "12345678-1234-4abc-9def-123456789012",
        sessionParams: {
          cwd: rootDir,
          remoteExecution: { transport: "ssh", host: "remote.test", port: 22, username: "fixture", remoteCwd: rootDir },
        },
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { model: "claude-opus-5", engine: "cli", command: "claude", cwd: rootDir, paperclipRuntimeSkills: [] },
      context: {},
      onLog,
    });

    expect(runChildProcess.mock.calls[0]?.[2]).not.toContain("--resume");
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("does not match the current execution target"));
    expect(onLog).not.toHaveBeenCalledWith("stdout", expect.stringContaining("was saved for cwd"));
  });

  it("resumes saved Claude sessions for remote SSH execution when the remote identity matches", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-remote-resume-match-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-ssh-resume/workspace";
    await mkdir(workspaceDir, { recursive: true });

    await execute({
      runId: "run-ssh-resume",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "12345678-1234-4abc-9def-123456789012",
        sessionParams: {
          sessionId: "12345678-1234-4abc-9def-123456789012",
          cwd: managedRemoteWorkspace,
          remoteExecution: {
            transport: "ssh",
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteCwd: managedRemoteWorkspace,
          },
        },
        sessionDisplayId: "12345678-1234-4abc-9def-123456789012",
        taskKey: null,
      },
      config: { model: "claude-opus-5",
        engine: "cli",
        command: "claude",
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(runChildProcess.mock.calls.filter(call => !call[2].includes("--version"))).toHaveLength(1);
    const call = runChildProcess.mock.calls.find(call => !call[2].includes("--version")) as unknown as [string, string, string[]] | undefined;
    expect(call?.[2]).toContain("--resume");
    expect(call?.[2]).toContain("12345678-1234-4abc-9def-123456789012");
  });

  describe("skill listing in the system prompt", () => {
    const savedSessionId = "12345678-1234-4abc-9def-123456789012";
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-skill-listing/workspace";

    async function skillListingContext(sessionParams: Record<string, unknown> | null): Promise<Parameters<typeof execute>[0]> {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-skill-listing-"));
      cleanupDirs.push(rootDir);
      const workspaceDir = path.join(rootDir, "workspace");
      await mkdir(workspaceDir, { recursive: true });
      return {
        runId: "run-skill-listing",
        agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
        runtime: {
          sessionId: sessionParams ? savedSessionId : null,
          sessionParams: sessionParams
            ? {
                sessionId: savedSessionId,
                cwd: managedRemoteWorkspace,
                remoteExecution: { transport: "ssh", host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: managedRemoteWorkspace },
                ...sessionParams,
              }
            : null,
          sessionDisplayId: sessionParams ? savedSessionId : null,
          taskKey: null,
        },
        config: { engine: "cli", command: "claude" },
        context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
        executionTransport: {
          remoteExecution: {
            host: "127.0.0.1", port: 2222, username: "fixture", remoteWorkspacePath: "/remote/workspace",
            remoteCwd: "/remote/workspace", privateKey: "PRIVATE KEY", knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
            strictHostKeyChecking: true,
          },
        },
        onLog: async () => {},
      };
    }

    async function runOnce(sessionParams: Record<string, unknown> | null) {
      const result = await execute(await skillListingContext(sessionParams));
      const call = runChildProcess.mock.calls.find(call => !call[2].includes("--version")) as unknown as
        [string, string, string[], { env: Record<string, string> }];
      return { result, args: call[2], env: call[3].env };
    }

    it("puts the probed listing in the system prompt and hides Claude Code's descriptions", async () => {
      probeClaudeSkillListing.mockResolvedValueOnce("- ralph-code: Use when ralph needs an issue implemented.");
      const { result, args, env } = await runOnce(null);
      const section = args[args.indexOf("--append-system-prompt") + 1];
      expect(section).toContain("## Skills you can invoke");
      expect(section).toContain("- ralph-code: Use when ralph needs an issue implemented.");
      expect(env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe("1");
      expect(result.sessionParams?.skillListingInSystemPrompt).toBe(true);
      const probeArgs = (probeClaudeSkillListing.mock.calls[0]![0] as { args: string[] }).args;
      expect(probeArgs).not.toContain("--resume");
      expect(probeArgs).not.toContain("--append-system-prompt");
    });

    it("keeps descriptions hidden after the session is saved and resumed", async () => {
      probeClaudeSkillListing.mockResolvedValueOnce("- ralph-code: Use when ralph needs an issue implemented.");
      const first = await runOnce(null);
      const saved = sessionCodec.deserialize(JSON.parse(JSON.stringify(sessionCodec.serialize(first.result.sessionParams!))))!;
      expect(saved.skillListingInSystemPrompt).toBe(true);
      runChildProcess.mockClear();
      const { args, env } = await runOnce({ skillListingInSystemPrompt: saved.skillListingInSystemPrompt });
      expect(args).toContain("--resume");
      expect(env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe("1");
    });

    it("does not start Claude when the run is stopped during the probe", async () => {
      const { SkillListingProbeStopped } = await import("./skill-listing-probe.js");
      probeClaudeSkillListing.mockRejectedValueOnce(new SkillListingProbeStopped({
        exitCode: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "", pid: null, startedAt: new Date().toISOString(),
      }));
      const result = await execute(await skillListingContext(null));
      expect(runChildProcess.mock.calls.filter(call => !call[2].includes("--version"))).toEqual([]);
      expect(result.signal).toBe("SIGTERM");
      expect(result.timedOut).toBe(false);
    });

    it("starts as before when the probe finds no listing", async () => {
      const { result, args, env } = await runOnce(null);
      expect(args).not.toContain("--append-system-prompt");
      expect(env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBeUndefined();
      expect(result.sessionParams?.skillListingInSystemPrompt).toBeUndefined();
    });

    it.each([
      [true, "1"],
      [undefined, undefined],
    ])("on resume, hides descriptions only for a session that carries the listing (%s)", async (flag, budget) => {
      const { result, args, env } = await runOnce(flag ? { skillListingInSystemPrompt: true } : {});
      expect(args).toContain("--resume");
      expect(probeClaudeSkillListing).not.toHaveBeenCalled();
      expect(args).not.toContain("--append-system-prompt");
      expect(env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe(budget);
      expect(result.sessionParams?.skillListingInSystemPrompt).toBe(flag);
    });
  });

  it("forwards the duplex_channel_lost transport code on the unparsed Claude result path", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-remote-duplex-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    // The run-disposition seam sets `errorCode: "duplex_channel_lost"` on the
    // process result, and the CLI stdout has no parsed Claude result. This
    // drives `toAdapterResult` into the unparsed branch, which must forward the
    // transport code rather than drop it to a provider classification.
    runChildProcess.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "not a Claude JSON result\n",
      stderr:
        "[paperclip] The sandbox duplex control channel was lost (provider_exit) before the run completed.\n",
      pid: 123,
      startedAt: new Date().toISOString(),
      errorCode: "duplex_channel_lost",
    });

    const result = await execute({
      runId: "run-ssh-duplex-lost",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { model: "claude-opus-5",
        engine: "cli",
        command: "claude",
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(result.errorCode).toBe("duplex_channel_lost");
  });

  describe("CLI-lane model pass-through", () => {
    async function executeWithModel(prefix: string, config: Record<string, unknown>) {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
      cleanupDirs.push(rootDir);
      const workspaceDir = path.join(rootDir, "workspace");
      await mkdir(workspaceDir, { recursive: true });

      const result = await execute({
        runId: "run-model-passthrough",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "Claude Coder",
          adapterType: "claude_local",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: { model: "claude-opus-5",
        engine: "cli",
          command: "claude",
          ...config,
        },
        context: {
          paperclipWorkspace: {
            cwd: workspaceDir,
            source: "project_primary",
          },
        },
        executionTransport: {
          remoteExecution: {
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteWorkspacePath: "/remote/workspace",
            remoteCwd: "/remote/workspace",
            privateKey: "PRIVATE KEY",
            knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
            strictHostKeyChecking: true,
          },
        },
        onLog: async () => {},
      });

      const call = runChildProcess.mock.calls.find((candidate) =>
        (candidate[2] as string[]).includes("--print"),
      ) as unknown as [string, string, string[]] | undefined;
      return { args: call?.[2] ?? [], result };
    }

    it.each(["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5"])("passes %s as --model on the CLI lane", async (model) => {
      const { args } = await executeWithModel("paperclip-claude-model-direct-", {
        model,
      });

      const modelFlag = args.indexOf("--model");
      expect(modelFlag).toBeGreaterThanOrEqual(0);
      expect(args[modelFlag + 1]).toBe(model);
    });

    it("passes the Bedrock-native Fable 5.1 ID as --model under Bedrock auth", async () => {
      const { args } = await executeWithModel("paperclip-claude-model-bedrock-", {
        model: "us.anthropic.claude-fable-5-1",
        env: { CLAUDE_CODE_USE_BEDROCK: "1" },
      });

      const modelFlag = args.indexOf("--model");
      expect(modelFlag).toBeGreaterThanOrEqual(0);
      expect(args[modelFlag + 1]).toBe("us.anthropic.claude-fable-5-1");
    });

    it("skips --model for a direct Anthropic ID under Bedrock auth", async () => {
      const { args } = await executeWithModel("paperclip-claude-model-bedrock-skip-", {
        model: "claude-fable-5-1",
        env: { CLAUDE_CODE_USE_BEDROCK: "1" },
      });

      expect(args).not.toContain("--model");
    });

    it.each([
      ["claude-fable-5-1", "2.1.251", "2.1.247"],
      ["claude-opus-5-5", "2.1.280", "2.1.279"],
      ["claude-sonnet-5-5", "2.1.284", "2.1.283"],
      ["claude-haiku-5-5", "2.1.293", "2.1.292"],
    ])("rejects %s before launch below CLI %s", async (model, minimumVersion, detectedVersion) => {
      runChildProcess.mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `${detectedVersion} (Claude Code)\n`,
        stderr: "",
        pid: 123,
        startedAt: new Date().toISOString(),
      });

      const { args, result } = await executeWithModel("paperclip-claude-model-old-cli-", {
        model,
      });

      expect(args).toEqual([]);
      expect(result.errorCode).toBe("claude_cli_version_incompatible");
      expect(result.errorMessage).toContain(`${model} requires Claude Code ${minimumVersion} or newer`);
      expect(result.resultJson).toMatchObject({
        requiredClaudeCodeVersion: minimumVersion,
        detectedClaudeCodeVersion: detectedVersion,
      });
    });

    it("leaves Fable compatibility to explicitly configured custom CLI wrappers", async () => {
      const { args, result } = await executeWithModel("paperclip-claude-model-wrapper-", {
        command: "/opt/paperclip/claude-wrapper",
        model: "claude-fable-5-1",
      });

      expect(args).toContain("--model");
      expect(args).toContain("claude-fable-5-1");
      expect(result.errorCode).not.toBe("claude_cli_version_incompatible");
      expect(runChildProcess.mock.calls.some((call) =>
        (call[2] as string[]).includes("--version"),
      )).toBe(false);
    });
  });


  it("reselects the full assignment and bootstrap guidance after a failed resume", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-cli-fallback-context-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    runChildProcess
      .mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({
          type: "result",
          session_id: "12345678-1234-4abc-9def-123456789012",
          is_error: true,
          subtype: "error_during_execution",
          result: "No conversation found with session id 12345678-1234-4abc-9def-123456789012",
        }),
        stderr: "",
        pid: 123,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "session-fresh", model: "claude-sonnet" }),
          JSON.stringify({ type: "result", session_id: "session-fresh", subtype: "success", is_error: false, result: "Recovered" }),
        ].join("\n"),
        stderr: "",
        pid: 124,
        startedAt: new Date().toISOString(),
      });

    const result = await execute({
      runId: "run-claude-cli-fallback-context",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "12345678-1234-4abc-9def-123456789012",
        sessionParams: { sessionId: "12345678-1234-4abc-9def-123456789012", cwd: workspaceDir },
        sessionDisplayId: "12345678-1234-4abc-9def-123456789012",
        taskKey: null,
      },
      config: { model: "claude-opus-5",
        engine: "cli",
        command: "claude",
        env: { ANTHROPIC_API_KEY: "fixture-anthropic-key" },
      },
      context: {
        ...createPromptContextFixture(),
        paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" },
      },
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(runChildProcess).toHaveBeenCalledTimes(2);
    const first = (runChildProcess.mock.calls.find(call => !call[2].includes("--version")) as unknown as [string, string, string[], { stdin?: string }])[3]?.stdin ?? "";
    const retry = (runChildProcess.mock.calls[1] as unknown as [string, string, string[], { stdin?: string }])[3]?.stdin ?? "";
    expect(first).toContain("## Compact assignment");
    expect(first).not.toContain("Explain the next step before starting work.");
    expect(retry).toContain("## Owned assignment");
    expect(retry).toContain("Explain the next step before starting work.");
    expect(retry).not.toContain("## Compact assignment");
    expect(retry.indexOf("comment-first")).toBeLessThan(retry.indexOf("comment-second"));
    expect(retry.split("Append the same ledger entry.")).toHaveLength(3);
  });

  it("keeps the host authToken out of remote CLI setup commands and hands Claude only the bridge token", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-remote-token-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const hostSecret = "pcp_host_jwt_super_secret_token";

    await execute({
      runId: "run-remote-token-isolation",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "claude" },
      context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
      authToken: hostSecret,
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(startAdapterExecutionTargetPaperclipBridge).toHaveBeenCalledWith(
      expect.objectContaining({ hostApiToken: hostSecret }),
    );
    for (const sshCall of runSshCommand.mock.calls) {
      expect(JSON.stringify(sshCall)).not.toContain(hostSecret);
    }
    for (const childCall of runChildProcess.mock.calls) {
      expect(JSON.stringify(childCall)).not.toContain(hostSecret);
    }
    const mainCall = runChildProcess.mock.calls.find(call => !call[2].includes("--version")) as unknown as
      | [string, string, string[], { env: Record<string, string> }]
      | undefined;
    expect(mainCall?.[3].env.PAPERCLIP_API_KEY).toBe("bridge-token");
  });

  it("omits the raw host authToken and project-tools entry from staged mcp-config.json on remote sandbox targets while preserving scoped gateways", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-sandbox-mcp-"));
    cleanupDirs.push(rootDir);
    vi.stubEnv("PAPERCLIP_HOME", rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const hostSecret = "pcp_host_jwt_48h_sandbox_secret";
    const sandboxRunnerExecute = vi.fn(async (input: { command: string; args?: string[] }): Promise<RunProcessResult> => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: input.args?.includes("--version")
        ? "2.1.284 (Claude Code)\n"
        : [
            JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sandbox-1", model: "claude-sonnet" }),
            JSON.stringify({ type: "result", session_id: "claude-sandbox-1", result: "ok", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }),
          ].join("\n"),
      stderr: "",
      pid: 456,
      startedAt: new Date().toISOString(),
    }));

    const result = await execute({
      runId: "run-sandbox-mcp-isolation",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude Sandbox", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "claude" },
      context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
      authToken: hostSecret,
      executionTarget: {
        kind: "remote",
        transport: "sandbox",
        providerKey: "test-sandbox",
        remoteCwd: "/remote/workspace",
        runner: { execute: sandboxRunnerExecute },
      },
      runtimeMcp: {
        getServers: () => [
          {
            name: "Paperclip projects",
            url: "https://paperclip.test/api/mcp/project-tools",
            token: hostSecret,
            connectionId: "paperclip-project-tools",
          },
          {
            name: "Paperclip tools",
            url: "https://paperclip.test/api/mcp/gateways/gw-1",
            token: "scoped-gateway-token",
            connectionId: "gw-1",
          },
        ],
      },
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(prepareAdapterExecutionTargetRuntimeSpy).toHaveBeenCalled();
    const prepInput = prepareAdapterExecutionTargetRuntimeSpy.mock.calls[0]?.[0] as {
      assets?: Array<{ key: string; localDir: string }>;
    };
    const mcpAsset = prepInput.assets?.find((asset) => asset.key === "mcp-config");
    expect(mcpAsset?.localDir).toBeTruthy();
    const stagedFiles = await readdir(mcpAsset!.localDir);
    expect(stagedFiles.length).toBeGreaterThan(0);
    const stagedRaw = await readFile(path.join(mcpAsset!.localDir, stagedFiles[0]!), "utf8");
    expect(stagedRaw).not.toContain(hostSecret);
    expect(stagedRaw).not.toContain("Paperclip projects");
    expect(stagedRaw).not.toContain("/api/mcp/project-tools");
    const stagedJson = JSON.parse(stagedRaw) as {
      mcpServers: Record<string, { url: string; headers?: Record<string, string> }>;
    };
    expect(stagedJson.mcpServers["Paperclip tools"]).toEqual(
      expect.objectContaining({
        url: "https://paperclip.test/api/mcp/gateways/gw-1",
        headers: expect.objectContaining({ Authorization: "Bearer scoped-gateway-token" }),
      }),
    );
    for (const call of sandboxRunnerExecute.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(hostSecret);
    }
  });

});
