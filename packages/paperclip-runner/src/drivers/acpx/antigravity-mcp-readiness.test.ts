import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import {
  evaluateAntigravityMcpStates,
  parseAntigravityHttpPort,
  waitForAntigravityMcpReadiness,
  type AntigravityMcpReadinessResult,
} from "./antigravity-mcp-readiness.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server => new Promise<void>(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
    ),
  );
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "paperclip-antigravity-mcp-readiness-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      body += chunk;
    });
    req.on("end", () => {
      handler(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port };
}

function cliLogWithPorts(httpsPort: number, httpPort: number): string {
  return [
    `I0415 12:34:56.789012 12345 server.go:1347] Language server listening on random port at ${httpsPort} for HTTPS (gRPC)`,
    `I0415 12:34:56.790123 12345 server.go:1355] Language server listening on random port at ${httpPort} for HTTP`,
    "",
  ].join("\n");
}

async function writeDaemonCsrfFile(stateDirectory: string, httpPort: number, csrfToken: string): Promise<string> {
  const daemonDir = join(stateDirectory, "antigravity-cli", "daemon");
  await mkdir(daemonDir, { recursive: true, mode: 0o700 });
  const filePath = join(daemonDir, `cli_${httpPort}.json`);
  await writeFile(
    filePath,
    JSON.stringify({
      csrfToken,
      httpPort,
      httpsPort: httpPort - 1,
      lsVersion: "1.6.2",
      pid: process.pid,
      subclientType: "acp",
    }),
    { mode: 0o600 },
  );
  return filePath;
}

async function makeFakeAgyRuntimeFixture(config: {
  httpPort?: number;
  httpsPort?: number;
  csrfToken?: string;
  exitAfterPromptWindowMs?: number;
  writeLogOnSession?: boolean;
} = {}) {
  const root = await makeTempDir("paperclip-antigravity-mcp-runtime-");
  const cwd = join(root, "workspace");
  const stateDirectory = join(root, "state");
  const antigravityStateDirectory = join(root, "agy-state");
  await mkdir(cwd, { recursive: true });
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(antigravityStateDirectory, { recursive: true });
  const rpcLogFile = join(root, "rpc-log.jsonl");
  const peer = join(root, "fake-agy-mcp.cjs");

  await writeFile(
    peer,
    `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const cfg = JSON.parse(process.argv[2]);
const rpcLogFile = process.argv[3];
const write = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const log = msg => fs.appendFileSync(rpcLogFile, JSON.stringify({ ...msg, at: Date.now() }) + '\\n');
let currentModel = 'gemini-4-argon';
let currentLevel = 'medium';
const configOptions = () => [
  { id: 'model', category: 'model', currentValue: currentModel },
  { id: 'thought_level', category: 'thought_level', currentValue: currentLevel },
  { id: 'mode', category: 'mode', currentValue: 'default' },
];
const writeServerMetadata = () => {
  if (!cfg.writeLogOnSession || !cfg.httpPort) return;
  const httpsPort = cfg.httpsPort || (cfg.httpPort - 1);
  fs.writeFileSync(
    path.join(cfg.antigravityStateDirectory, 'cli.log'),
    [
      'I0415 12:34:56.789012 12345 server.go:1347] Language server listening on random port at ' + httpsPort + ' for HTTPS (gRPC)',
      'I0415 12:34:56.790123 12345 server.go:1355] Language server listening on random port at ' + cfg.httpPort + ' for HTTP',
      '',
    ].join('\\n'),
  );
  if (cfg.csrfToken) {
    const daemonDir = path.join(cfg.antigravityStateDirectory, 'antigravity-cli', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, 'cli_' + cfg.httpPort + '.json'),
      JSON.stringify({ csrfToken: cfg.csrfToken, httpPort: cfg.httpPort, httpsPort }),
    );
  }
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} },
        agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
      },
    });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    writeServerMetadata();
    if (cfg.exitAfterPromptWindowMs) {
      setTimeout(() => process.exit(9), cfg.exitAfterPromptWindowMs);
    }
    write({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: method === 'session/resume' ? params.sessionId : 'sess-mcp-1',
        models: {
          currentModelId: currentModel + '-' + currentLevel,
          availableModels: [{ modelId: currentModel + '-' + currentLevel }],
        },
        configOptions: configOptions(),
      },
    });
    return;
  }
  if (method === 'session/prompt') {
    const text = Array.isArray(params.prompt) ? params.prompt.map(part => part.text || '').join('') : '';
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + text } },
      },
    });
    write({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    });
    return;
  }
  if (method === 'session/cancel') {
    return;
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`,
  );

  const openOptions = (overrides: Partial<AcpxRuntimePortOpenOptions> = {}): AcpxRuntimePortOpenOptions => ({
    profile: {
      ...QUALIFIED_ACPX_PROFILES.antigravity,
      reportedModelId: "gemini-4-argon-medium",
      qualificationModel: "gemini-4-argon-medium",
    },
    cwd,
    stateDirectory,
    antigravityStateDirectory,
    providerSessionKey: "sess-mcp-key-1",
    permissionMode: "approve-all",
    permissionPolicy: { defaultAction: "approve" },
    credentialFenceFds: null,
    activateCredentialFenceOwner: null,
    launchEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "tok-123", runnerOwned: true }],
    paperclipTools: ["get_task_context"],
    systemInstructions: "Follow Paperclip instructions.",
    command: {
      spawn: (_args, opts) =>
        spawn(
          process.execPath,
          [
            peer,
            JSON.stringify({
              antigravityStateDirectory,
              httpPort: config.httpPort,
              httpsPort: config.httpsPort,
              csrfToken: config.csrfToken,
              exitAfterPromptWindowMs: config.exitAfterPromptWindowMs,
              writeLogOnSession: config.writeLogOnSession ?? true,
            }),
            rpcLogFile,
          ],
          { cwd: opts?.cwd, env: opts?.env, stdio: "pipe", detached: true },
        ),
      close: async () => undefined,
    } as AcpxRuntimePortOpenOptions["command"],
    retainFailedAdmissionCleanup: () => undefined,
    ...overrides,
  });

  const readRpcLog = async (): Promise<Array<Record<string, unknown>>> =>
    (await readFile(rpcLogFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>);

  return { root, cwd, stateDirectory, antigravityStateDirectory, rpcLogFile, openOptions, readRpcLog };
}

describe("parseAntigravityHttpPort", () => {
  it("anchors strictly on for HTTP$ and ignores HTTPS (gRPC) lines", () => {
    const httpsOnly = "I0415 12:34:56.789012 12345 server.go:1347] Language server listening on random port at 54321 for HTTPS (gRPC)\n";
    expect(parseAntigravityHttpPort(httpsOnly)).toBeNull();

    const both = [
      "I0415 12:34:56.789012 12345 server.go:1347] Language server listening on random port at 54321 for HTTPS (gRPC)",
      "I0415 12:34:56.790123 12345 server.go:1355] Language server listening on random port at 54322 for HTTP",
    ].join("\n");
    expect(parseAntigravityHttpPort(both)).toBe(54322);

    const reversed = [
      "I0415 12:34:56.790123 12345 server.go:1355] Language server listening on fixed port at 44100 for HTTP\r",
      "I0415 12:34:56.791123 12345 server.go:1347] Language server listening on fixed port at 44101 for HTTPS (gRPC)\r",
    ].join("\n");
    expect(parseAntigravityHttpPort(reversed)).toBe(44100);
  });

  it("picks the last valid HTTP port and rejects out-of-range or non-anchored lines", () => {
    const multi = [
      "server.go:1355] Language server listening on random port at 50001 for HTTP",
      "server.go:1355] Language server listening on random port at 50002 for HTTP (trailing)",
      "server.go:1355] Language server listening on random port at 70000 for HTTP",
      "server.go:1355] Language server listening on random port at 50009 for HTTP",
    ].join("\n");
    expect(parseAntigravityHttpPort(multi)).toBe(50009);
  });
});

describe("evaluateAntigravityMcpStates", () => {
  it("marks expected servers ready while ignoring unrelated pending servers", () => {
    const result = evaluateAntigravityMcpStates(
      {
        isLoading: true,
        states: [
          { spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" },
          { spec: { serverName: "unrelated-global" }, status: "MCP_SERVER_STATUS_PENDING" },
        ],
      },
      ["paperclip"],
    );
    expect(result).toEqual({
      settled: true,
      outcome: "ready",
      readyServers: ["paperclip"],
      failedServers: [],
      pendingServers: [],
    });
  });

  it("stays pending until all expected servers reach a terminal status and settles degraded on errors", () => {
    const pending = evaluateAntigravityMcpStates(
      {
        isLoading: false,
        states: [
          { spec: { server_name: "paperclip" }, status: 1 },
        ],
      },
      ["paperclip", "extra"],
    );
    expect(pending).toEqual({
      settled: false,
      outcome: "pending",
      readyServers: [],
      failedServers: [],
      pendingServers: ["paperclip", "extra"],
    });

    const degraded = evaluateAntigravityMcpStates(
      {
        states: [
          { spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" },
          { spec: { serverName: "extra" }, status: "MCP_SERVER_STATUS_ERROR", error: "boom" },
        ],
      },
      ["paperclip", "extra"],
    );
    expect(degraded).toEqual({
      settled: true,
      outcome: "degraded",
      readyServers: ["paperclip"],
      failedServers: ["extra"],
      pendingServers: [],
    });
  });
});

describe("waitForAntigravityMcpReadiness", () => {
  it("succeeds immediately without CSRF (1.5.19 behavior) and never touches the HTTPS port", async () => {
    const stateDir = await makeTempDir();
    let httpsRequests = 0;
    const httpsServer = await startLocalServer((_req, res) => {
      httpsRequests += 1;
      res.writeHead(400);
      res.end("Client sent an HTTP request to an HTTPS server");
    });

    const received: Array<{ url?: string; method?: string; headers: IncomingMessage["headers"]; body: string }> = [];
    const httpServer = await startLocalServer((req, res, body) => {
      received.push({ url: req.url, method: req.method, headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" }],
        isLoading: false,
      }));
    });

    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(httpsServer.port, httpServer.port));

    const result = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 1_000,
    });

    expect(result).toEqual({
      outcome: "ready",
      httpPort: httpServer.port,
      usedCsrfToken: false,
      attempts: 1,
      readyServers: ["paperclip"],
      failedServers: [],
      pendingServers: [],
    });
    expect(httpsRequests).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]?.method).toBe("POST");
    expect(received[0]?.url).toBe("/exa.language_server_pb.LanguageServerService/GetMcpServerStates");
    expect(received[0]?.headers["content-type"]).toBe("application/json");
    expect(received[0]?.headers["connect-protocol-version"]).toBe("1");
    expect(received[0]?.headers["x-codeium-csrf-token"]).toBeUndefined();
    expect(received[0]?.body).toBe("{}");
  });

  it("attaches x-codeium-csrf-token from daemon/cli_<port>.json (1.6.2 behavior)", async () => {
    const stateDir = await makeTempDir();
    const expectedToken = "csrf-secret-162";
    const httpServer = await startLocalServer((req, res) => {
      if (req.headers["x-codeium-csrf-token"] !== expectedToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "unauthenticated" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" }],
      }));
    });

    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(httpServer.port - 1, httpServer.port));
    await writeDaemonCsrfFile(stateDir, httpServer.port, expectedToken);

    const result = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 1_000,
    });

    expect(result).toEqual({
      outcome: "ready",
      httpPort: httpServer.port,
      usedCsrfToken: true,
      attempts: 1,
      readyServers: ["paperclip"],
      failedServers: [],
      pendingServers: [],
    });
  });

  it("retries after 401 when daemon/cli_<port>.json appears shortly after cli.log", async () => {
    const stateDir = await makeTempDir();
    const expectedToken = "csrf-delayed-162";
    let calls = 0;
    const httpServer = await startLocalServer((req, res) => {
      calls += 1;
      if (req.headers["x-codeium-csrf-token"] !== expectedToken) {
        void writeDaemonCsrfFile(stateDir, httpServer.port, expectedToken);
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "unauthenticated" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" }],
      }));
    });

    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(httpServer.port - 1, httpServer.port));

    const result = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 1_000,
      initialPollMs: 15,
      maxPollMs: 30,
    });

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(result.outcome).toBe("ready");
    expect(result.usedCsrfToken).toBe(true);
    expect(result.readyServers).toEqual(["paperclip"]);
  });

  it("polls slow-connecting servers from pending to ready within budget", async () => {
    const stateDir = await makeTempDir();
    let callCount = 0;
    const httpServer = await startLocalServer((_req, res) => {
      callCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (callCount < 3) {
        res.end(JSON.stringify({
          states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_PENDING" }],
          isLoading: true,
        }));
        return;
      }
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" }],
        isLoading: false,
      }));
    });

    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(httpServer.port - 1, httpServer.port));

    const result = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 1_000,
      initialPollMs: 10,
      maxPollMs: 25,
    });

    expect(result.outcome).toBe("ready");
    expect(result.attempts).toBe(3);
    expect(result.readyServers).toEqual(["paperclip"]);
  });

  it("fails soft immediately on server error status and within budget on timeout or missing log", async () => {
    const missingDir = await makeTempDir();
    const missingResult = await waitForAntigravityMcpReadiness({
      stateDirectory: missingDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 5_000,
    });
    expect(missingResult.outcome).toBe("unavailable");
    expect(missingResult.reason).toBe("log_missing");
    expect(missingResult.attempts).toBe(0);

    const errorDir = await makeTempDir();
    const errorServer = await startLocalServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_ERROR", error: "failed" }],
      }));
    });
    await writeFile(join(errorDir, "cli.log"), cliLogWithPorts(errorServer.port - 1, errorServer.port));
    const errorResult = await waitForAntigravityMcpReadiness({
      stateDirectory: errorDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 2_000,
    });
    expect(errorResult.outcome).toBe("degraded");
    expect(errorResult.attempts).toBe(1);
    expect(errorResult.failedServers).toEqual(["paperclip"]);

    const timeoutDir = await makeTempDir();
    const stuckServer = await startLocalServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_PENDING" }],
      }));
    });
    await writeFile(join(timeoutDir, "cli.log"), cliLogWithPorts(stuckServer.port - 1, stuckServer.port));
    const startedAt = Date.now();
    const timeoutResult = await waitForAntigravityMcpReadiness({
      stateDirectory: timeoutDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 80,
      initialPollMs: 15,
      maxPollMs: 30,
    });
    expect(timeoutResult.outcome).toBe("timeout");
    expect(timeoutResult.pendingServers).toEqual(["paperclip"]);
    expect(Date.now() - startedAt).toBeLessThan(800);
  });

  it("cancels immediately when AbortSignal fires during an in-flight request", async () => {
    const stateDir = await makeTempDir();
    let requestSeen!: () => void;
    const sawRequest = new Promise<void>(resolve => {
      requestSeen = resolve;
    });
    const hangingServer = await startLocalServer((_req, _res) => {
      requestSeen();
    });
    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(hangingServer.port - 1, hangingServer.port));

    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    await sawRequest;
    controller.abort();
    const result = await pending;
    expect(result.outcome).toBe("aborted");
    expect(Date.now() - startedAt).toBeLessThan(800);
  });

  it("rejects symlinks on cli.log, daemon/cli_<port>.json, daemon directory, and stateDirectory", async () => {
    const outsideDir = await makeTempDir("paperclip-antigravity-outside-");
    let httpRequests = 0;
    const httpServer = await startLocalServer((_req, res) => {
      httpRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" }] }));
    });
    const outsideLog = join(outsideDir, "outside.log");
    await writeFile(outsideLog, cliLogWithPorts(httpServer.port - 1, httpServer.port));
    const outsideCsrf = join(outsideDir, `cli_${httpServer.port}.json`);
    await writeFile(outsideCsrf, JSON.stringify({ csrfToken: "stolen-token", httpPort: httpServer.port }));

    const logSymlinkState = await makeTempDir();
    await symlink(outsideLog, join(logSymlinkState, "cli.log"));
    const logSymlinkRes = await waitForAntigravityMcpReadiness({
      stateDirectory: logSymlinkState,
      expectedServerNames: ["paperclip"],
      timeoutMs: 500,
    });
    expect(logSymlinkRes.outcome).toBe("rejected");
    expect(logSymlinkRes.reason).toContain("log_");

    const csrfFileSymlinkState = await makeTempDir();
    await writeFile(join(csrfFileSymlinkState, "cli.log"), cliLogWithPorts(httpServer.port - 1, httpServer.port));
    await mkdir(join(csrfFileSymlinkState, "antigravity-cli", "daemon"), { recursive: true });
    await symlink(outsideCsrf, join(csrfFileSymlinkState, "antigravity-cli", "daemon", `cli_${httpServer.port}.json`));
    const csrfFileRes = await waitForAntigravityMcpReadiness({
      stateDirectory: csrfFileSymlinkState,
      expectedServerNames: ["paperclip"],
      timeoutMs: 500,
    });
    expect(csrfFileRes.outcome).toBe("rejected");
    expect(csrfFileRes.reason).toContain("csrf_");

    const daemonDirSymlinkState = await makeTempDir();
    await writeFile(join(daemonDirSymlinkState, "cli.log"), cliLogWithPorts(httpServer.port - 1, httpServer.port));
    await mkdir(join(daemonDirSymlinkState, "antigravity-cli"), { recursive: true });
    await symlink(outsideDir, join(daemonDirSymlinkState, "antigravity-cli", "daemon"));
    const daemonDirRes = await waitForAntigravityMcpReadiness({
      stateDirectory: daemonDirSymlinkState,
      expectedServerNames: ["paperclip"],
      timeoutMs: 500,
    });
    expect(daemonDirRes.outcome).toBe("rejected");
    expect(daemonDirRes.reason).toContain("csrf_");

    const rootSymlinkParent = await makeTempDir();
    const realState = join(rootSymlinkParent, "real-state");
    await mkdir(realState, { recursive: true });
    await writeFile(join(realState, "cli.log"), cliLogWithPorts(httpServer.port - 1, httpServer.port));
    const symlinkedState = join(rootSymlinkParent, "linked-state");
    await symlink(realState, symlinkedState);
    const rootSymlinkRes = await waitForAntigravityMcpReadiness({
      stateDirectory: symlinkedState,
      expectedServerNames: ["paperclip"],
      timeoutMs: 500,
    });
    expect(rootSymlinkRes.outcome).toBe("rejected");
    expect(httpRequests).toBe(0);
  });

  it("cancels chunked responses without Content-Length as soon as streamed bytes exceed the limit", async () => {
    const stateDir = await makeTempDir();
    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(43210, 43211));
    const chunkSize = 256 * 1024;
    const totalChunks = 10;
    const streams: Array<{ pulledChunks: number; cancelled: boolean }> = [];

    const result = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 80,
      initialPollMs: 100,
      maxPollMs: 100,
      fetchImpl: async () => {
        const tracker = { pulledChunks: 0, cancelled: false };
        streams.push(tracker);
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (tracker.pulledChunks >= totalChunks) {
                controller.close();
                return;
              }
              tracker.pulledChunks += 1;
              controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
            },
            cancel() {
              tracker.cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    expect(result.outcome).toBe("timeout");
    expect(result.reason).toBe("response_too_large");
    expect(streams.length).toBeGreaterThanOrEqual(1);
    for (const stream of streams) {
      expect(stream.cancelled).toBe(true);
      expect(stream.pulledChunks).toBe(5);
    }
  });

  it("rejects multi-byte UTF-8 responses whose UTF-16 length is below the byte limit", async () => {
    const stateDir = await makeTempDir();
    await writeFile(join(stateDir, "cli.log"), cliLogWithPorts(43212, 43213));
    const payload = JSON.stringify({ note: "€".repeat(400_000) });
    expect(payload.length).toBeLessThan(1024 * 1024);
    expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(1024 * 1024);

    const streamedResult = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 80,
      initialPollMs: 100,
      maxPollMs: 100,
      fetchImpl: async () =>
        new Response(Buffer.from(payload, "utf8"), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(streamedResult.outcome).toBe("timeout");
    expect(streamedResult.reason).toBe("response_too_large");

    const fallbackResult = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 80,
      initialPollMs: 100,
      maxPollMs: 100,
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Type": "application/json" }),
          body: null,
          text: async () => payload,
        }) as unknown as Response,
    });
    expect(fallbackResult.outcome).toBe("timeout");
    expect(fallbackResult.reason).toBe("response_too_large");

    const invalidUtf8Result = await waitForAntigravityMcpReadiness({
      stateDirectory: stateDir,
      expectedServerNames: ["paperclip"],
      timeoutMs: 80,
      initialPollMs: 100,
      maxPollMs: 100,
      fetchImpl: async () =>
        new Response(new Uint8Array([0xff, 0xfe]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(invalidUtf8Result.outcome).toBe("timeout");
    expect(invalidUtf8Result.reason).toBe("invalid_json");
  });
});

describe("openAntigravityAcpRuntime eagerMcpServers and pre-prompt readiness", () => {
  it("sends _meta.antigravity.eagerMcpServers for runner-owned servers on session/new and session/resume and omits when none", async () => {
    const fx = await makeFakeAgyRuntimeFixture({ writeLogOnSession: false });
    const runtime1 = await openAntigravityAcpRuntime(
      fx.openOptions({
        mcpServers: [
          { name: "external-stdio", command: "node", args: ["server.js"], env: {}, runnerOwned: false },
          { name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "tok-123", runnerOwned: true },
        ],
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    const identity = await runtime1.identity();
    await runtime1.close({ reason: "test" });

    const runtime2 = await openAntigravityAcpRuntime(
      fx.openOptions({
        resumeIdentity: identity,
        mcpServers: [
          { name: "external-stdio", command: "node", args: ["server.js"], env: {}, runnerOwned: false },
          { name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "tok-123", runnerOwned: true },
        ],
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    await runtime2.close({ reason: "test" });

    const log = await fx.readRpcLog();
    const sessionNew = log.find(entry => entry.method === "session/new") as { params?: { _meta?: unknown } } | undefined;
    const sessionResume = log.find(entry => entry.method === "session/resume") as { params?: { _meta?: unknown } } | undefined;
    expect(sessionNew?.params?._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "Follow Paperclip instructions." },
        eagerMcpServers: ["paperclip"],
      },
    });
    expect(sessionResume?.params?._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "Follow Paperclip instructions." },
        eagerMcpServers: ["paperclip"],
      },
    });

    const fxNoRunner = await makeFakeAgyRuntimeFixture({ writeLogOnSession: false });
    const runtime3 = await openAntigravityAcpRuntime(
      fxNoRunner.openOptions({
        mcpServers: [{ name: "external-stdio", command: "node", args: ["server.js"], env: {}, runnerOwned: false }],
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    await runtime3.close({ reason: "test" });

    const logNoRunner = await fxNoRunner.readRpcLog();
    const newNoRunner = logNoRunner.find(entry => entry.method === "session/new") as { params?: { _meta?: unknown } } | undefined;
    expect(newNoRunner?.params?._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "Follow Paperclip instructions." },
      },
    });
  });

  it("waits for GetMcpServerStates with CSRF before the first session/prompt and skips re-polling on turn 2", async () => {
    const csrfToken = "csrf-turn-order-162";
    let readyAt = 0;
    let pollCount = 0;
    const httpServer = await startLocalServer((req, res) => {
      if (req.headers["x-codeium-csrf-token"] !== csrfToken) {
        res.writeHead(401);
        res.end();
        return;
      }
      pollCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (pollCount < 2) {
        res.end(JSON.stringify({
          states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_PENDING" }],
        }));
        return;
      }
      readyAt = Date.now();
      res.end(JSON.stringify({
        states: [{ spec: { serverName: "paperclip" }, status: "MCP_SERVER_STATUS_READY" }],
      }));
    });

    const fx = await makeFakeAgyRuntimeFixture({ httpPort: httpServer.port, csrfToken });
    const observedReadiness: AntigravityMcpReadinessResult[] = [];
    const runtime = await openAntigravityAcpRuntime(fx.openOptions(), {
      awaitProviderOwnership: async () => undefined,
      mcpReadinessTimeoutMs: 1_000,
      mcpReadinessInitialPollMs: 15,
      mcpReadinessMaxPollMs: 30,
      onMcpReadiness: result => observedReadiness.push(result),
    });

    try {
      const turn1 = runtime.startTurn({ requestId: "req-1", text: "first turn" });
      expect((await turn1.result).status).toBe("completed");

      const turn2 = runtime.startTurn({ requestId: "req-2", text: "second turn" });
      expect((await turn2.result).status).toBe("completed");

      expect(observedReadiness).toHaveLength(1);
      expect(observedReadiness[0]?.outcome).toBe("ready");
      expect(observedReadiness[0]?.usedCsrfToken).toBe(true);
      expect(observedReadiness[0]?.attempts).toBe(2);
      expect(pollCount).toBe(2);

      const log = await fx.readRpcLog();
      const firstPrompt = log.find(entry => entry.method === "session/prompt") as { at?: number } | undefined;
      expect(firstPrompt?.at).toBeGreaterThanOrEqual(readyAt);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("fails soft on Connect-RPC timeout so the turn still executes and completes", async () => {
    const httpServer = await startLocalServer((_req, res) => {
      res.writeHead(503);
      res.end("starting");
    });
    const fx = await makeFakeAgyRuntimeFixture({ httpPort: httpServer.port });
    const observedReadiness: AntigravityMcpReadinessResult[] = [];
    const runtime = await openAntigravityAcpRuntime(fx.openOptions(), {
      awaitProviderOwnership: async () => undefined,
      mcpReadinessTimeoutMs: 60,
      mcpReadinessInitialPollMs: 15,
      mcpReadinessMaxPollMs: 25,
      onMcpReadiness: result => observedReadiness.push(result),
    });

    try {
      const turn = runtime.startTurn({ requestId: "req-timeout", text: "still runs" });
      const res = await turn.result;
      expect(res.status).toBe("completed");
      expect(observedReadiness).toHaveLength(1);
      expect(observedReadiness[0]?.outcome).toBe("timeout");
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("aborts pre-prompt readiness immediately on turn cancellation or connection loss without sending session/prompt", async () => {
    let cancelRequestSeen!: () => void;
    const sawCancelRequest = new Promise<void>(resolve => {
      cancelRequestSeen = resolve;
    });
    const hangingServer = await startLocalServer((_req, _res) => {
      cancelRequestSeen();
    });

    const cancelFx = await makeFakeAgyRuntimeFixture({ httpPort: hangingServer.port });
    const cancelRuntime = await openAntigravityAcpRuntime(cancelFx.openOptions(), {
      awaitProviderOwnership: async () => undefined,
      mcpReadinessTimeoutMs: 5_000,
    });
    try {
      const startedAt = Date.now();
      const turn = cancelRuntime.startTurn({ requestId: "req-cancel", text: "do not send" });
      await sawCancelRequest;
      await turn.cancel();
      const res = await turn.result;
      expect(res.status).toBe("cancelled");
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      const log = await cancelFx.readRpcLog();
      expect(log.some(entry => entry.method === "session/prompt")).toBe(false);
    } finally {
      await cancelRuntime.close({ reason: "test" });
    }

    const lostServer = await startLocalServer((_req, _res) => undefined);
    const lostFx = await makeFakeAgyRuntimeFixture({
      httpPort: lostServer.port,
      exitAfterPromptWindowMs: 50,
    });
    const lostRuntime = await openAntigravityAcpRuntime(lostFx.openOptions(), {
      awaitProviderOwnership: async () => undefined,
      mcpReadinessTimeoutMs: 5_000,
    });
    try {
      const startedAt = Date.now();
      const turn = lostRuntime.startTurn({ requestId: "req-lost", text: "process dies" });
      const res = await turn.result;
      expect(res.status).toBe("failed");
      if (res.status === "failed") {
        expect(res.error.code).toBe("ACPX_PROVIDER_PROCESS_LOST");
        expect(res.error.retryable).toBe(true);
      }
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      const log = await lostFx.readRpcLog();
      expect(log.some(entry => entry.method === "session/prompt")).toBe(false);
    } finally {
      await lostRuntime.close({ reason: "test" });
    }
  });
});
