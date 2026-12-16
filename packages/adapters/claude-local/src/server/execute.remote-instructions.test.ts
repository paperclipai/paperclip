import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

const { runChildProcess, syncDirectoryToSsh } = vi.hoisted(() => ({
  runChildProcess: vi.fn(async (_runId: string, _command: string, args: string[]): Promise<RunProcessResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: args.includes("--version")
      ? "2.1.284 (Claude Code)\n"
      : [
          JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
          JSON.stringify({ type: "result", session_id: "claude-session-1", result: "hello", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }),
        ].join("\n"),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  syncDirectoryToSsh: vi.fn(async (_input?: { localDir: string; remoteDir: string }) => undefined),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>()),
  ensureCommandResolvable: async () => undefined,
  resolveCommandForLogs: async () => "claude",
  runChildProcess,
}));

vi.mock("@paperclipai/adapter-utils/ssh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/ssh")>()),
  prepareWorkspaceForSshExecution: async () => ({ gitBacked: false }),
  restoreWorkspaceFromSshExecution: async () => undefined,
  syncDirectoryToSsh,
  runSshCommand: async (_spec: unknown, command: string) => ({
    stdout: command.includes("mktemp -d") ? "/tmp/paperclip-ssh-runtime.claude\n" : "",
    stderr: "",
  }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/execution-target")>()),
  startAdapterExecutionTargetPaperclipBridge: async () => ({
    env: {
      PAPERCLIP_API_URL: "http://127.0.0.1:4310",
      PAPERCLIP_API_KEY: "bridge-token",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
    },
    stop: async () => {},
  }),
}));

import { execute } from "./execute.js";
import { resetClaudeCliCapabilitiesCacheForTests } from "./cli-capabilities.js";

describe("claude remote instruction files", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetClaudeCliCapabilitiesCacheForTests();
    await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function runWithInstructions(input: {
    runId: string;
    files: Record<string, string>;
    bundleMode?: "managed";
    remote: boolean;
  }) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), `paperclip-claude-${input.runId}-`));
    cleanupDirs.push(rootDir);
    vi.stubEnv("PAPERCLIP_HOME", path.join(rootDir, "home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    const workspaceDir = path.join(rootDir, "workspace");
    const instructionsDir = path.join(rootDir, "instructions");
    await mkdir(workspaceDir, { recursive: true });
    for (const [relativePath, contents] of Object.entries(input.files)) {
      await mkdir(path.dirname(path.join(instructionsDir, relativePath)), { recursive: true });
      await writeFile(path.join(instructionsDir, relativePath), contents, "utf8");
    }

    await execute({
      runId: input.runId,
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "cli",
        command: "claude",
        instructionsFilePath: path.join(instructionsDir, "AGENTS.md"),
        ...(input.bundleMode ? { instructionsBundleMode: input.bundleMode } : {}),
      },
      context: {
        paperclipWorkspace: { cwd: workspaceDir, source: "project_primary", strategy: "git_worktree" },
      },
      ...(input.remote
        ? {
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
          }
        : {}),
      onLog: async () => {},
    });

    const runCall = runChildProcess.mock.calls
      .map((call) => call as unknown as [string, string, string[], { stdin?: string }])
      .find((call) => Boolean(call[3]?.stdin));
    const args = runCall?.[2] ?? [];
    const bundleFile = args.includes("--append-system-prompt-file")
      ? args[args.indexOf("--append-system-prompt-file") + 1]
      : undefined;
    const remoteBundleDir = `/remote/workspace/.paperclip-runtime/runs/${input.runId}/workspace/.paperclip-runtime/claude/skills`;
    const skillsSync = syncDirectoryToSsh.mock.calls
      .map((call) => (call as unknown as [{ localDir: string; remoteDir: string }])[0])
      .find((sync) => sync.remoteDir === remoteBundleDir);
    const localBundleDir = input.remote ? skillsSync?.localDir : bundleFile ? path.dirname(bundleFile) : undefined;
    const shipped = localBundleDir
      ? (await readdir(localBundleDir, { recursive: true })).map(String).filter((name) => name.endsWith(".md") && !name.startsWith(".claude")).sort()
      : [];
    return { instructionsDir, remoteBundleDir, prompt: runCall?.[3].stdin ?? "", shipped, localBundleDir };
  }

  it("ships the sibling instruction files of a managed bundle, subdirectories included, and points the run prompt at the remote copy", async () => {
    const run = await runWithInstructions({
      runId: "run-siblings",
      remote: true,
      bundleMode: "managed",
      files: {
        "AGENTS.md": "Read ./TOOLS.md first.\n",
        "TOOLS.md": "tools\n",
        "HEARTBEAT.md": "heartbeat\n",
        "SOUL.md": "soul\n",
        "memory/notes.md": "notes\n",
      },
    });

    expect(run.shipped).toEqual(["HEARTBEAT.md", "SOUL.md", "TOOLS.md", "agent-instructions.md", "memory/notes.md"]);
    expect(await readFile(path.join(run.localBundleDir!, "TOOLS.md"), "utf8")).toBe("tools\n");
    expect(run.prompt).toContain(`loaded from ${run.remoteBundleDir}/agent-instructions.md`);
    expect(run.prompt).toContain(`Resolve any relative file references from ${run.remoteBundleDir}/.`);
    expect(run.prompt).not.toContain(run.instructionsDir);
  });

  it("ships only top-level sibling files of an external bundle", async () => {
    const run = await runWithInstructions({
      runId: "run-external",
      remote: true,
      files: { "AGENTS.md": "entry\n", "TOOLS.md": "tools\n", "memory/notes.md": "notes\n" },
    });

    expect(run.shipped).toEqual(["TOOLS.md", "agent-instructions.md"]);
  });

  it("sends only the entry file when it has no siblings and still points the run prompt at the remote copy", async () => {
    const run = await runWithInstructions({
      runId: "run-no-siblings",
      remote: true,
      files: { "AGENTS.md": "Only the entry file.\n" },
    });

    expect(run.shipped).toEqual(["agent-instructions.md"]);
    expect(run.prompt).toContain(`Resolve any relative file references from ${run.remoteBundleDir}/.`);
    expect(run.prompt).not.toContain(run.instructionsDir);
  });

  it("sends no siblings and no instructions directive when the entry file cannot be read", async () => {
    const run = await runWithInstructions({
      runId: "run-no-entry",
      remote: true,
      bundleMode: "managed",
      files: { "TOOLS.md": "tools\n" },
    });

    expect(run.localBundleDir).toBeDefined();
    expect(run.prompt).not.toBe("");
    expect(run.shipped).not.toContain("TOOLS.md");
    expect(run.prompt).not.toContain("Resolve any relative file references from");
    expect(run.prompt).not.toContain(run.instructionsDir);
  });

  it("leaves a local run unchanged: no sibling copies in the bundle, directive on the server path", async () => {
    const run = await runWithInstructions({
      runId: "run-local",
      remote: false,
      bundleMode: "managed",
      files: { "AGENTS.md": "entry\n", "TOOLS.md": "tools\n" },
    });

    expect(syncDirectoryToSsh).not.toHaveBeenCalled();
    expect(run.shipped).toEqual(["agent-instructions.md"]);
    expect(run.prompt).toContain(`Resolve any relative file references from ${run.instructionsDir}/.`);
  });
});
