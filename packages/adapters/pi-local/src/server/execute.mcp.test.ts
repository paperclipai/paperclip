import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type SpawnOptions = { env: Record<string, string> };
type PiSpawn = { args: string[]; env: Record<string, string>; mcpJson: string | null; mcpMode: number | null };

const state = vi.hoisted(() => ({
  piVersion: "1.4.0",
  spawns: [] as PiSpawn[],
}));

const { runChildProcess, ensureCommandResolvable, resolveCommandForLogs } = vi.hoisted(() => ({
  runChildProcess: vi.fn(),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "pi"),
}));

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

vi.mock("./models.js", async () => {
  const actual = await vi.importActual<typeof import("./models.js")>("./models.js");
  return {
    ...actual,
    ensurePiModelConfiguredAndAvailable: vi.fn(async () => [
      { id: "openai/gpt-5.4-mini", label: "openai/gpt-5.4-mini" },
    ]),
  };
});

import { execute } from "./execute.js";

const TURN_END = JSON.stringify({
  type: "turn_end",
  message: {
    role: "assistant",
    content: "done",
    usage: { input: 10, output: 20, cacheRead: 0, cost: { total: 0.01 } },
  },
  toolResults: [],
});

function processResult(stdout: string) {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  };
}

runChildProcess.mockImplementation(async (_runId: string, _command: string, args: string[], opts: SpawnOptions) => {
  if (args[0] === "--version") return processResult(`${state.piVersion}\n`);
  const agentDir = opts.env.PI_CODING_AGENT_DIR;
  const mcpPath = agentDir ? path.join(agentDir, "mcp.json") : null;
  const mcpJson = mcpPath ? await readFile(mcpPath, "utf8").catch(() => null) : null;
  const mcpMode = mcpPath && mcpJson !== null ? (await stat(mcpPath)).mode & 0o777 : null;
  state.spawns.push({ args, env: opts.env, mcpJson, mcpMode });
  return processResult(TURN_END);
});

const MCP_SERVERS = [
  {
    name: "Cloudflare Docs",
    url: "http://127.0.0.1:4310/api/mcp/gateway/conn-1",
    token: "run-token-1",
    connectionId: "conn-1-abcdef",
  },
];

describe("pi local execution with run-scoped MCP servers", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    state.spawns = [];
    state.piVersion = "1.4.0";
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function runPi(servers: typeof MCP_SERVERS) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-pi-mcp-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const agentDir = path.join(rootDir, "pi-agent");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    const metaNotes: string[] = [];

    await execute({
      runId: "run-mcp",
      agent: { id: "agent-1", companyId: "company-1", name: "Pi Builder", adapterType: "pi_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: "pi",
        model: "openai/gpt-5.4-mini",
        cwd: workspaceDir,
        env: { PI_CODING_AGENT_DIR: agentDir },
      },
      context: {},
      runtimeMcp: { getServers: () => servers },
      onLog: async () => {},
      onMeta: async (meta: { commandNotes?: string[] }) => {
        metaNotes.push(...(meta.commandNotes ?? []));
      },
    } as unknown as Parameters<typeof execute>[0]);

    const piRun = state.spawns.find((spawn) => spawn.args.includes("--mode"));
    expect(piRun).toBeDefined();
    return { piRun: piRun!, agentDir, metaNotes };
  }

  function toolsArg(args: string[]) {
    return args[args.indexOf("--tools") + 1];
  }

  it("writes the servers to mcp.json in the Pi agent dir and enables codemode", async () => {
    const { piRun, agentDir, metaNotes } = await runPi(MCP_SERVERS);

    expect(runChildProcess.mock.calls.some((call) => (call[2] as string[])[0] === "--version")).toBe(true);
    expect(piRun.env.PI_CODING_AGENT_DIR).toBeTruthy();
    expect(piRun.env.PI_CODING_AGENT_DIR).not.toBe(agentDir);
    expect(piRun.mcpJson).not.toBeNull();
    expect(piRun.mcpMode).toBe(0o600);
    expect(JSON.parse(piRun.mcpJson!)).toEqual({
      mcpServers: {
        "cloudflare-docs": expect.objectContaining({
          url: "http://127.0.0.1:4310/api/mcp/gateway/conn-1",
          headers: { Authorization: "Bearer run-token-1" },
        }),
      },
    });
    expect(toolsArg(piRun.args).split(",")).toContain("codemode");
    expect(metaNotes.join("\n")).toContain("Injected Paperclip MCP server(s) into Pi mcp.json: cloudflare-docs");
  });

  it("delivers no servers and adds a note when Pi is older than 0.99", async () => {
    state.piVersion = "0.74.0";
    const { piRun, agentDir, metaNotes } = await runPi(MCP_SERVERS);

    expect(piRun.env.PI_CODING_AGENT_DIR).toBe(agentDir);
    expect(piRun.mcpJson).toBeNull();
    expect(toolsArg(piRun.args).split(",")).not.toContain("codemode");
    expect(metaNotes.join("\n")).toContain("Pi 0.74.0 has no MCP support");
  });

  it("leaves the Pi agent dir and tools unchanged when the run has no MCP servers", async () => {
    const { piRun, agentDir } = await runPi([]);

    expect(runChildProcess.mock.calls.some((call) => (call[2] as string[])[0] === "--version")).toBe(false);
    expect(piRun.env.PI_CODING_AGENT_DIR).toBe(agentDir);
    expect(piRun.mcpJson).toBeNull();
    expect(toolsArg(piRun.args)).toBe("read,bash,edit,write,grep,find,ls");
  });
});
