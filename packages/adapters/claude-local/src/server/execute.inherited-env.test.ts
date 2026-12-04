import { afterEach, describe, expect, it, vi } from "vitest";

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

const isProbe = (args: string[]) => args.includes("--version") || args.includes("--help");

describe("claude_local inherited environment", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("runs every local Claude process with the claude inherited env profile", async () => {
    // Fixture value only.
    vi.stubEnv("DATABASE_URL", "fake-db");
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: isProbe(args)
        ? "2.1.284 (Claude Code)"
        : [
            JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
            JSON.stringify({ type: "result", session_id: "claude-session-1", subtype: "success", result: "done" }),
          ].join("\n"),
      stderr: "",
      pid: 321,
      startedAt: new Date().toISOString(),
    }));

    await execute({
      runId: "run-env-profile",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude Coder", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", env: { GATEWAY_API_KEY: "fake-gateway-key" } },
      context: {},
      onLog: vi.fn(async () => {}),
    } as never);

    const calls = runAdapterExecutionTargetProcess.mock.calls as unknown as Array<
      [string, unknown, string, string[], { env: Record<string, string>; inheritedEnvProfile?: string | null }]
    >;
    const runCall = calls.find((call) => !isProbe(call[3]));
    expect(runCall).toBeDefined();
    for (const call of calls) {
      expect(call[4].inheritedEnvProfile).toBe("claude");
      expect(call[4].env).not.toHaveProperty("DATABASE_URL");
    }
    expect(runCall![4].env.GATEWAY_API_KEY).toBe("fake-gateway-key");
  });
});
