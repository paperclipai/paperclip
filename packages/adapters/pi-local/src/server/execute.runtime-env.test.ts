import { describe, expect, it, vi } from "vitest";

const { spawnedProcess, ensureCommandResolvable, resolveCommandForLogs } = vi.hoisted(() => ({
  spawnedProcess: vi.fn(async (
    _runId: unknown,
    _target: unknown,
    _command: unknown,
    _args: unknown,
    options: { env: Record<string, string> },
  ) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    pid: 1,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "pi"),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    runAdapterExecutionTargetProcess: spawnedProcess,
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetCommandResolvable: ensureCommandResolvable,
    resolveAdapterExecutionTargetCommandForLogs: resolveCommandForLogs,
  };
});

vi.mock("./models.js", async () => {
  const actual = await vi.importActual<typeof import("./models.js")>("./models.js");
  return {
    ...actual,
    ensurePiModelConfiguredAndAvailable: vi.fn(async () => undefined),
  };
});

import { execute } from "./execute.js";

describe("pi-local adapter: runtime MCP server tokens reach the spawned process", () => {
  it("passes the prepared runtime env, including per-server MCP token vars and PI_CODING_AGENT_DIR, to the spawned process", async () => {
    const result = await execute({
      runId: "run-runtime-mcp-env",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Pi Builder",
        adapterType: "pi_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "pi",
        model: "deepseek/deepseek-chat",
        cwd: "/tmp",
        timeoutSec: 30,
        graceSec: 5,
      },
      runtimeMcp: {
        getServers: () => [
          {
            name: "Native Growth d7f32a99",
            url: "https://paperclip.example/mcp/gateways/gw-1",
            token: "gateway-token-1",
            connectionId: "conn-1",
          },
        ],
      },
      context: {
        issueId: "issue-1",
        wakeReason: "manual",
        paperclipWake: null,
      },
      onLog: async () => undefined,
      onMeta: async () => undefined,
      onSpawn: async () => undefined,
    } as unknown as Parameters<typeof execute>[0]);

    expect(spawnedProcess).toHaveBeenCalledTimes(1);
    const spawnOptions = spawnedProcess.mock.calls[0][4];
    expect(spawnOptions.env.PAPERCLIP_RUNTIME_MCP_TOKEN_1).toBe("gateway-token-1");
    expect(spawnOptions.env.PI_CODING_AGENT_DIR).toBeTruthy();
    expect(spawnOptions.env.PI_CODING_AGENT_DIR).not.toBe("");
  });
});
