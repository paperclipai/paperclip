import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { claudeSessionCwdMatchesExecutionTarget, execute } from "./execute.js";

const SAVED_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const FRESH_SESSION_ID = "22222222-2222-4222-8222-222222222222";
const SILENT_RECOVERY_LOG = "initial call silently fell back to a fresh conversation";

function successfulRun(sessionId: string, stderr = ""): RunProcessResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet" }),
      JSON.stringify({ type: "result", session_id: sessionId, subtype: "success", is_error: false, result: "Done." }),
    ].join("\n"),
    stderr,
    pid: 321,
    startedAt: new Date().toISOString(),
  };
}

function mockClaudeRun(result: RunProcessResult) {
  const attempts: string[][] = [];
  runAdapterExecutionTargetProcess.mockImplementation(
    async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      if (args.includes("--version")) return { ...result, stdout: "2.1.284 (Claude Code)", stderr: "" };
      attempts.push(args);
      return result;
    },
  );
  return attempts;
}

function buildContext(cwd: string, sessionCwd: string) {
  const logs: string[] = [];
  return {
    logs,
    context: {
      runId: "run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: SAVED_SESSION_ID,
        sessionParams: { sessionId: SAVED_SESSION_ID, cwd: sessionCwd },
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { engine: "cli", cwd },
      context: {},
      onLog: async (_stream: string, chunk: string) => {
        logs.push(chunk);
      },
    },
  };
}

describe("claude_local session resume", () => {
  let root: string;
  let workspace: string;
  let alias: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "claude-session-resume-")));
    workspace = path.join(root, "workspace");
    alias = path.join(root, "alias");
    await fs.mkdir(workspace);
    await fs.symlink(workspace, alias);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("logs when the CLI silently replaces a resumed session and does not retry", async () => {
    const attempts = mockClaudeRun(
      successfulRun(FRESH_SESSION_ID, `No conversation found with session ID: ${SAVED_SESSION_ID}`),
    );
    const { context, logs } = buildContext(workspace, workspace);

    const result = await execute(context as never);

    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toEqual(expect.arrayContaining(["--resume", SAVED_SESSION_ID]));
    expect(logs.filter((line) => line.includes(SILENT_RECOVERY_LOG))).toHaveLength(1);
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe(FRESH_SESSION_ID);
  });

  it("does not log a silent recovery when the session resumes", async () => {
    mockClaudeRun(successfulRun(SAVED_SESSION_ID));
    const { context, logs } = buildContext(workspace, workspace);

    await execute(context as never);

    expect(logs.some((line) => line.includes(SILENT_RECOVERY_LOG))).toBe(false);
  });

  it("resumes a session saved through a symlink to the same directory", async () => {
    const attempts = mockClaudeRun(successfulRun(SAVED_SESSION_ID));
    const { context } = buildContext(workspace, alias);

    await execute(context as never);

    expect(attempts[0]).toEqual(expect.arrayContaining(["--resume", SAVED_SESSION_ID]));
  });

  it("starts fresh when the session was saved in a different directory", async () => {
    const attempts = mockClaudeRun(successfulRun(FRESH_SESSION_ID));
    const { context, logs } = buildContext(workspace, root);

    await execute(context as never);

    expect(attempts[0]).not.toContain("--resume");
    expect(logs.some((line) => line.includes(`was saved for cwd "${root}"`))).toBe(true);
  });

  it("compares directories that no longer exist by their resolved path", async () => {
    const missing = path.join(root, "missing");
    const matches = (runtimeSessionCwd: string) => claudeSessionCwdMatchesExecutionTarget({
      runtimeSessionCwd, effectiveExecutionCwd: missing, executionTargetIsRemote: false,
    });

    await expect(matches(`${missing}/../missing`)).resolves.toBe(true);
    await expect(matches(workspace)).resolves.toBe(false);
  });
});
