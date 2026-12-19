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

type RunOpts = {
  timeoutSec: number;
  onSpawn: (meta: { pid: number; processGroupId: number | null; startedAt: string }) => Promise<void>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const RESULT_LINE = JSON.stringify({ type: "result", session_id: "s1", subtype: "success", result: "ok", is_error: false });

function procResult(overrides: Partial<RunProcessResult> = {}): RunProcessResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: RESULT_LINE,
    stderr: "",
    pid: 0,
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

function buildContext(config: Record<string, unknown>) {
  return {
    runId: "run-idle",
    agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli", ...config },
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

function fakeChild(behavior: (opts: RunOpts) => Promise<RunProcessResult>) {
  const seen: RunOpts[] = [];
  runAdapterExecutionTargetProcess.mockImplementation(
    async (_runId: string, _target: unknown, _command: string, args: string[], opts: RunOpts) => {
      if (args.includes("--version")) return procResult({ stdout: "2.1.284 (Claude Code)" });
      seen.push(opts);
      await opts.onSpawn({ pid: 0, processGroupId: null, startedAt: new Date().toISOString() });
      return behavior(opts);
    },
  );
  return seen;
}

describe("claude-local execute idle timeout", () => {
  beforeEach(() => {
    runAdapterExecutionTargetProcess.mockReset();
  });

  it("ends an idle run with a clear code and message, not as a wall-clock timeout", async () => {
    fakeChild(async (opts) => {
      await opts.onLog("stdout", `${JSON.stringify({ type: "system", subtype: "init", session_id: "s1" })}\n`);
      await sleep(400);
      return procResult({ exitCode: null, signal: "SIGTERM", stdout: "" });
    });
    const result = await execute(buildContext({ outputInactivityTimeoutMs: 100, timeoutSec: 600 }) as never);
    expect(result.errorCode).toBe("claude_output_inactivity_monitor");
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toMatch(/^monitor: no claude activity \(output or process\) for \d+m \d+s$/);
    expect((result.resultJson as { outputInactivityMonitor: { timeoutMs: number } }).outputInactivityMonitor.timeoutMs).toBe(100);
  });

  it("periodic output keeps the run alive", async () => {
    fakeChild(async (opts) => {
      for (let i = 0; i < 6; i += 1) {
        await sleep(50);
        await opts.onLog("stdout", `${JSON.stringify({ type: "assistant", n: i })}\n`);
      }
      return procResult();
    });
    const result = await execute(buildContext({ outputInactivityTimeoutMs: 200, timeoutSec: 600 }) as never);
    expect(result.errorCode).not.toBe("claude_output_inactivity_monitor");
    expect(result.exitCode).toBe(0);
  });

  it("timeoutSec 0 still passes an absolute 5400s ceiling to the process", async () => {
    const seen = fakeChild(async () => procResult());
    await execute(buildContext({ timeoutSec: 0 }) as never);
    expect(seen[0]?.timeoutSec).toBe(5400);
  });

  it("a positive timeoutSec is kept as the absolute ceiling alongside the idle monitor", async () => {
    const seen = fakeChild(async () => procResult());
    await execute(buildContext({ timeoutSec: 120, outputInactivityTimeoutMs: 1000 }) as never);
    expect(seen[0]?.timeoutSec).toBe(120);
  });

  it("outputInactivityTimeoutMs=null disables only the idle monitor; the ceiling stays", async () => {
    const seen = fakeChild(async () => {
      await sleep(150);
      return procResult();
    });
    const result = await execute(buildContext({ timeoutSec: 0, outputInactivityTimeoutMs: null }) as never);
    expect(result.errorCode).not.toBe("claude_output_inactivity_monitor");
    expect(seen[0]?.timeoutSec).toBe(5400);
  });
});
