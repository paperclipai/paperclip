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

// Tool output the agent itself printed. It carries the literal phrase the
// model-not-found detector scans for, but the provider never returned it.
const POISONED_TOOL_OUTPUT =
  'execute.ts:1199: : failed && isClaudeModelNotFoundError({ ... ? "model_not_found"';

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
      name: "Claude Coder",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli" },
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

describe("claude_local failure classification precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { api_error_status: 400, terminal_reason: "prompt_too_long", api_error_type: "invalid_request_error" },
    { api_error_status: 413, terminal_reason: "image_error", api_error_type: "request_too_large" },
  ])("recognizes a synthetic Claude CLI rejection as unread: %j", async (failure) => {
    const proc = buildProcResult({
      subtype: "success", is_error: true, num_turns: 1, ...failure,
      result: failure.api_error_status === 400 ? "Prompt is too long · the request is ~201000 tokens (limit 200000). A single-exchange conversation cannot be compacted." : "Reduce the attached files",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    const lines = proc.stdout.split("\n");
    lines.splice(1, 0, JSON.stringify({
      type: "assistant", is_api_error_message: true, error: "invalid_request",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Reduce the attached files" }] },
    }));
    mockExecutionResult({ ...proc, stdout: lines.join("\n") });
    const ctx = buildContext();
    ctx.runtime.sessionId = "11111111-1111-4111-8111-111111111111" as never;
    const result = await execute(ctx as never);
    expect(result).toMatchObject({ errorCode: "provider_input_too_large", inputRejectedBeforeWork: true });
    expect(result.clearSession).toBe(false);
    expect(runAdapterExecutionTargetProcess.mock.calls.filter(call => call[3].includes("--print"))).toHaveLength(1);
  });

  it.each([
    { result: "Request too large" },
    { errors: ["request_too_large"] },
    { result: 'API Error: 413 {"error":{"type":"request_too_large","message":"Too many bytes"}}' },
    { api_error_status: 413 },
  ])("reports oversized Claude input before any work: %j", async (failure) => {
    mockExecutionResult(buildProcResult({
      subtype: "error_during_execution", is_error: true, usage: { input_tokens: 0, output_tokens: 0 }, ...failure,
    }));
    const result = await execute(buildContext() as never);
    expect(result).toMatchObject({
      errorCode: "provider_input_too_large", errorFamily: "configuration", inputRejectedBeforeWork: true,
    });
    expect(result.executionRecovery).toBeUndefined();
    expect(result.retryNotBefore).toBeFalsy();
  });

  it.each([
    { extra: "previous output", usage: { input_tokens: 0, output_tokens: 0 } },
    { extra: "", usage: { input_tokens: 20, output_tokens: 1 } },
    { extra: "", usage: undefined },
  ])("blocks oversized Claude input without replaying uncertain work: %j", async ({ extra, usage }) => {
    mockExecutionResult(buildProcResult({ is_error: true, result: "Request too large", usage }, extra));
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("provider_input_too_large");
    expect(result.inputRejectedBeforeWork).toBeUndefined();
  });

  it.each([
    { subtype: "error", result: "Internal error" },
    { subtype: "error", result: "Tool returned HTTP 413" },
    { subtype: "error_max_turns", result: "Prompt is too long" },
  ])("ignores quoted input limits and other Claude failures: %j", async (failure) => {
    mockExecutionResult(buildProcResult({ is_error: true, ...failure }, "Prompt is too long"));
    const result = await execute(buildContext() as never);
    expect(result.errorCode).not.toBe("provider_input_too_large");
    expect(result.inputRejectedBeforeWork).toBeUndefined();
  });

  it("keeps max_turns_exhausted when stdout mentions model_not_found", async () => {
    mockExecutionResult(
      buildProcResult({ is_error: true, subtype: "error_max_turns" }, POISONED_TOOL_OUTPUT),
    );

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("max_turns_exhausted");
  });

  it("still reports model_not_found when the provider returns it", async () => {
    mockExecutionResult(
      buildProcResult({ is_error: true, subtype: "error", result: "API Error: 404 model not found" }),
    );

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("model_not_found");
  });

  it.each([
    "The page says login required for guests.",
    "Login test: authentication failed, the bearer token is invalid as expected.",
  ])("keeps a max-turns stop when its summary quotes auth prose: %s", async (summary) => {
    mockExecutionResult(buildProcResult({ subtype: "error_max_turns", is_error: true, result: summary }));
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("max_turns_exhausted");
    expect(result.resultJson).toMatchObject({ stopReason: "max_turns_exhausted", result: summary });
    expect(result.clearSession).toBe(true);
  });

  it.each([
    { api_error_status: 401 },
    { error: "authentication_failed" },
    { errors: ["Invalid bearer token"] },
  ])("keeps genuine provider auth evidence ahead of a max-turns stop: %j", async (evidence) => {
    mockExecutionResult(buildProcResult({ subtype: "error_max_turns", is_error: true, ...evidence }));
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("claude_auth_required");
  });

  it("keeps a plain CLI login diagnostic ahead of a max-turns stop", async () => {
    mockExecutionResult({
      ...buildProcResult({ subtype: "error_max_turns", is_error: true }),
      stderr: "Invalid API key · Please run /login",
    });
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("claude_auth_required");
  });

  const cleanup: NonNullable<RunProcessResult["terminalResultCleanup"]> = {
    kind: "terminal_result_cleanup",
    stopped: true,
    stopReason: "unmanaged_background_task_stopped",
    reason: "unmanaged background task stopped; no durable live path",
    terminalResultSeen: true,
    signal: "SIGTERM",
    forceKilled: false,
  };

  it.each([
    { exitCode: 143, signal: null, forceKilled: false },
    { exitCode: null, signal: "SIGTERM", forceKilled: false },
    { exitCode: null, signal: "SIGKILL", forceKilled: true },
  ] as const)("does not turn transcript auth prose into an auth error during cleanup: %j", async (stop) => {
    const terminalResultCleanup = { ...cleanup, signal: stop.signal ?? "SIGTERM", forceKilled: stop.forceKilled };
    mockExecutionResult({
      ...buildProcResult({ subtype: "success", is_error: false, result: "Snapshot refresh is still running." },
        "PhoneAuth rejects (unauthorized, reason identity_mismatch) an unexpected OTP identity."),
      exitCode: stop.exitCode,
      signal: stop.signal,
      terminalResultCleanup,
    });

    const result = await execute(buildContext() as never);

    expect(result).toMatchObject({
      exitCode: stop.exitCode,
      signal: stop.signal,
      errorCode: null,
      resultJson: { unmanagedBackgroundTask: terminalResultCleanup },
    });
    expect(result.resultJson).not.toHaveProperty("stopReason", cleanup.stopReason);
  });

  it("does not infer cleanup from exit 143 without cleanup evidence", async () => {
    mockExecutionResult({ ...buildProcResult({ subtype: "success", is_error: false }), exitCode: 143 });
    const result = await execute(buildContext() as never);
    expect(result.exitCode).toBe(143);
    expect(result.errorCode).toBeNull();
    expect(result.resultJson).not.toHaveProperty("stopReason");
  });

  it("preserves genuine provider authentication failure over background cleanup", async () => {
    mockExecutionResult({
      ...buildProcResult({ subtype: "success", is_error: true, api_error_status: 401, result: "Invalid bearer token" }),
      terminalResultCleanup: cleanup,
    });
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("claude_auth_required");
    expect(result.resultJson).not.toHaveProperty("stopReason", cleanup.stopReason);
  });

  it("does not replace an unclassified provider failure with cleanup", async () => {
    mockExecutionResult({
      ...buildProcResult({ subtype: "error", is_error: true, result: "Unknown provider failure" }),
      terminalResultCleanup: cleanup,
    });
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBeNull();
    expect(result.errorMessage).toContain("Unknown provider failure");
    expect(result.resultJson).not.toHaveProperty("stopReason", cleanup.stopReason);
  });

  it.each([
    "Prompt is too long",
    "API Error: 400 input is too long for requested model",
    "Compacting failed: Conversation too long",
  ])("clears the session and reports context_window_exhausted on %s", async (providerError) => {
    mockExecutionResult(
      buildProcResult({ subtype: "error", is_error: true, result: providerError }),
    );
    const result = await execute(buildContext() as never);
    expect(result.errorCode).toBe("context_window_exhausted");
    expect(result.clearSession).toBe(true);
    expect(result.resultJson).toMatchObject({ stopReason: "context_window_exhausted" });
  });

  it.each([
    { result: "Prompt is too long" },
    { result: "prompt is too long: 202000 tokens > 200000 maximum", terminal_reason: "prompt_too_long" },
    { errors: ["API Error: 400 prompt is too long: 202000 tokens > 200000 maximum"] },
    { result: 'API Error: 400 {"error":{"type":"invalid_request_error","message":"prompt is too long: 20 tokens > 10 maximum"}}' },
  ])("retries once in a fresh session when a resumed CLI session exhausts context before tool work: %j", async failure => {
    let call = 0;
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      if (args.includes("--version")) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)", stderr: "", pid: 1, startedAt: new Date().toISOString() };
      }
      call += 1;
      if (call === 1) {
        return buildProcResult({ subtype: "error", is_error: true, ...failure });
      }
      return {
        ...buildProcResult({ subtype: "success", is_error: false, session_id: "claude-session-fresh", result: "Recovered in fresh session." }),
        exitCode: 0,
      };
    });

    const ctx = buildContext();
    ctx.runtime.sessionId = "11111111-1111-4111-8111-111111111111" as never;
    const result = await execute(ctx as never);

    expect(call).toBe(2);
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe("claude-session-fresh");
  });

  it("does not replay a resumed CLI session that exhausted context after tool work already ran", async () => {
    let call = 0;
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => {
      if (args.includes("--version")) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)", stderr: "", pid: 1, startedAt: new Date().toISOString() };
      }
      call += 1;
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
          JSON.stringify({ type: "assistant", session_id: "claude-session-1", message: { content: [{ type: "tool_use", id: "tu-1", name: "Figma", input: {} }] } }),
          JSON.stringify({ type: "result", session_id: "claude-session-1", subtype: "error", is_error: true, result: "Prompt is too long" }),
        ].join("\n"),
        stderr: "",
        pid: 321,
        startedAt: new Date().toISOString(),
      };
    });

    const ctx = buildContext();
    ctx.runtime.sessionId = "11111111-1111-4111-8111-111111111111" as never;
    const result = await execute(ctx as never);

    expect(call).toBe(1);
    expect(result.errorCode).toBe("context_window_exhausted");
    expect(result.clearSession).toBe(true);
  });

  it("refuses CLI replay when live stdout streamed tool_use that was later evicted from truncated proc.stdout", async () => {
    let call = 0;
    runAdapterExecutionTargetProcess.mockImplementation(
      async (_runId: string, _target: unknown, _command: string, args: string[], opts?: { onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) => {
        if (args.includes("--version")) {
          return { exitCode: 0, signal: null, timedOut: false, stdout: "2.1.284 (Claude Code)", stderr: "", pid: 1, startedAt: new Date().toISOString() };
        }
        call += 1;
        await opts?.onLog?.(
          "stdout",
          `${JSON.stringify({ type: "assistant", session_id: "11111111-1111-4111-8111-111111111111", message: { content: [{ type: "tool_use", id: "tu-evicted", name: "Figma", input: {} }] } })}\n`,
        );
        // Returned proc.stdout only has the final tail (tool_use evicted by 4 MiB cap)
        return buildProcResult({ subtype: "error", is_error: true, result: "Prompt is too long" });
      },
    );

    const ctx = buildContext();
    ctx.runtime.sessionId = "11111111-1111-4111-8111-111111111111" as never;
    const result = await execute(ctx as never);

    expect(call).toBe(1);
    expect(result.errorCode).toBe("context_window_exhausted");
    expect(result.clearSession).toBe(true);
  });
});
