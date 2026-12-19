import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { preparePiRuntimeConfig } from "./runtime-config.js";

const execFileAsync = promisify(execFile);

async function isPiResolvable(): Promise<boolean> {
  try {
    await execFileAsync("pi", ["--version"], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

const piAvailable = await isPiResolvable();

type RecordedRequest = { authorization: string | null; method: string | null };

function startCompatMcpServer(): Promise<{
  port: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ authorization: req.headers.authorization ?? null, method: null });
      let message: any = {};
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400).end();
        return;
      }
      requests[requests.length - 1].method = message.method ?? null;
      if (typeof message.id !== "number") {
        res.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "compat-gateway", version: "1.0.0" },
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "compat_echo",
                    description: "Echoes its input.",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              }
            : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        requests,
        close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
      });
    });
  });
}

describe.skipIf(!piAvailable)("pi reads the generated mcp.json with expanded Authorization headers", () => {
  const closeFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(closeFns.map((close) => close()));
  });

  it("exposes the mounted runtime MCP server to pi and sends the expanded bearer token", { timeout: 90_000 }, async () => {
    const gateway = await startCompatMcpServer();
    closeFns.push(gateway.close);

    const prepared = await preparePiRuntimeConfig({
      env: { PI_TEST_EXISTING_GUARD: "1" },
      mcpServers: [
        {
          name: "Compat Gateway",
          url: `http://127.0.0.1:${gateway.port}/mcp`,
          token: "compat-token-123",
          connectionId: "conn-compat-1",
        },
      ],
    });
    const agentConfigDir = prepared.env.PI_CODING_AGENT_DIR ?? "";
    expect(agentConfigDir).toBeTruthy();

    let stdout = "";
    let exitError: unknown = null;
    try {
      const result = await execFileAsync(
        "pi",
        ["mcp", "list", "--json"],
        {
          timeout: 60_000,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentConfigDir,
            PAPERCLIP_RUNTIME_MCP_TOKEN_1: "compat-token-123",
          },
        },
      );
      stdout = result.stdout;
    } catch (err) {
      exitError = err;
    } finally {
      await prepared.cleanup();
    }

    const toolRequests = gateway.requests.filter((request) => request.method === "tools/list");
    expect(toolRequests.length).toBeGreaterThan(0);
    for (const request of toolRequests) {
      expect(request.authorization).toBe("Bearer compat-token-123");
    }
    expect(exitError, `pi mcp list failed: ${stdout}`).toBeNull();
    expect(stdout).toContain("compat_echo");
  });
});
