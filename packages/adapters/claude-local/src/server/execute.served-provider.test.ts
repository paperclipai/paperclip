import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

const { runAdapterExecutionTargetProcess, engine, acpExecutor } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
  engine: { current: "cli" as "cli" | "acp" },
  acpExecutor: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => acpExecutor,
  resolveClaudeExecutionEngineForRun: async () => ({ engine: engine.current, explicit: true }),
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

function mockCliRun(model: string) {
  const stdout = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s-1", model }),
    JSON.stringify({
      type: "result", session_id: "s-1", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.01,
      usage: { input_tokens: 10, output_tokens: 2 },
      modelUsage: { [model]: { inputTokens: 10, outputTokens: 2, costUSD: 0.01 } },
    }),
  ].join("\n");
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => ({
    exitCode: 0, signal: null, timedOut: false, stderr: "", pid: 1, startedAt: new Date().toISOString(),
    stdout: args.includes("--version") ? "2.1.284 (Claude Code)" : stdout,
  }));
}

function context(model: string, onUsage = vi.fn(async () => {})) {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Coder", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: engine.current, model },
    context: {},
    onLog: vi.fn(async () => {}),
    onUsage,
  } as unknown as AdapterExecutionContext;
}

describe("claude_local provider for the model that served the run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    engine.current = "cli";
  });

  it("records provider and biller unknown when the session ran no Claude model", async () => {
    mockCliRun("gpt-6.2-sol");
    const cli = await execute(context("gpt-6.2-sol"));
    expect(cli).toMatchObject({ model: "gpt-6.2-sol", provider: "unknown", biller: "unknown" });

    engine.current = "acp";
    acpExecutor.mockImplementation(async (ctx: AdapterExecutionContext) => {
      await ctx.onUsage?.({ provider: "anthropic", biller: "anthropic", model: "gpt-6.2-sol", complete: true });
      return { exitCode: 0, signal: null, timedOut: false, provider: "anthropic", biller: "anthropic", model: "gpt-6.2-sol" };
    });
    const onUsage = vi.fn(async () => {});
    const acp = await execute(context("gpt-6.2-sol", onUsage));
    expect(acp).toMatchObject({ provider: "unknown", biller: "unknown" });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: "unknown", biller: "unknown" }));
  });

  it.each(["claude-sonnet-4-5-20250929", "opus", "us.anthropic.claude-opus-4-6-v1"])(
    "keeps Anthropic for the Claude model %s",
    async (model) => {
      mockCliRun(model);
      const result = await execute(context(model));
      expect(result).toMatchObject({ provider: "anthropic", biller: "anthropic" });
    },
  );
});
