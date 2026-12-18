import { beforeEach, describe, expect, it, vi } from "vitest";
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

import { execute } from "./execute.js";

// A Claude CLI result event that already reached a completed terminal result
// (terminal_reason: completed / subtype success, no error) while leftover
// background shells kept the process alive, forcing the adapter to terminate
// it through terminalResultCleanup.
const COMPLETED_RESULT_EVENT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "QA ACCEPT on PR #28",
  stop_reason: "completed",
  terminal_reason: "completed",
  session_id: "claude-session-1",
};

function buildProcResult(resultEvent: Record<string, unknown>, extraStdout = ""): RunProcessResult {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
      ...(extraStdout
        ? [
            JSON.stringify({
              type: "assistant",
              session_id: "claude-session-1",
              message: { content: [{ type: "text", text: extraStdout }] },
            }),
          ]
        : []),
      JSON.stringify({ type: "result", session_id: "claude-session-1", ...resultEvent }),
    ].join("\n"),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
  };
}

function mockExecutionResult(result: RunProcessResult) {
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version")
      ? { ...result, exitCode: 0, stdout: "2.1.284 (Claude Code)" }
      : result,
  );
}

function buildContext() {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "QA Engineer",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli" },
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

const terminalResultCleanup: NonNullable<RunProcessResult["terminalResultCleanup"]> = {
  kind: "terminal_result_cleanup",
  stopped: true,
  stopReason: "unmanaged_background_task_stopped",
  reason: "unmanaged background task stopped; no durable live path",
  terminalResultSeen: true,
  signal: "SIGTERM",
  forceKilled: false,
};

describe("claude_local completed-result background cleanup classification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("treats a completed result that needed background-task cleanup as succeeded (exitCode 0, no signal)", async () => {
    mockExecutionResult({
      ...buildProcResult(COMPLETED_RESULT_EVENT),
      exitCode: 143,
      signal: "SIGTERM",
      terminalResultCleanup,
    });

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.errorCode).toBeNull();
    expect(result.errorMessage).toBeNull();
    expect((result.resultJson ?? {}) as Record<string, unknown>).toMatchObject({
      unmanagedBackgroundTask: terminalResultCleanup,
      terminalResultCleanupWarning: expect.stringContaining("completed result"),
    });
    expect(result.summary).toContain("QA ACCEPT on PR #28");
  });

  it.each([
    { exitCode: 143, signal: null },
    { exitCode: null, signal: "SIGTERM" },
    { exitCode: null, signal: "SIGKILL" },
  ] as const)("reclassifies to succeeded regardless of the exit/signal the cleanup used: %j", async (stop) => {
    mockExecutionResult({
      ...buildProcResult(COMPLETED_RESULT_EVENT),
      exitCode: stop.exitCode,
      signal: stop.signal,
      terminalResultCleanup: { ...terminalResultCleanup, signal: stop.signal ?? "SIGTERM" },
    });

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.errorCode).toBeNull();
    expect((result.resultJson ?? {}) as Record<string, unknown>).toHaveProperty(
      "terminalResultCleanupWarning",
      expect.any(String),
    );
  });

  it("does not reclassify exit 143 when there is no completed-result cleanup evidence", async () => {
    mockExecutionResult({ ...buildProcResult(COMPLETED_RESULT_EVENT), exitCode: 143, signal: null });

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(143);
    expect(result.errorCode).toBeNull();
    expect((result.resultJson ?? {}) as Record<string, unknown>).not.toHaveProperty("terminalResultCleanupWarning");
  });

  it("preserves a genuine provider failure even when cleanup evidence is present", async () => {
    mockExecutionResult({
      ...buildProcResult({ subtype: "success", is_error: true, api_error_status: 401, result: "Invalid bearer token" }),
      terminalResultCleanup,
    });

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("claude_auth_required");
    expect((result.resultJson ?? {}) as Record<string, unknown>).not.toHaveProperty("terminalResultCleanupWarning");
  });
});
