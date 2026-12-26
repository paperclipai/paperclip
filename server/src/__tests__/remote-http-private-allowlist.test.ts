import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createToolRemoteHttp } from "../services/tool-access/remote-http.js";

const openServers: Server[] = [];

async function startServer(): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as AddressInfo).port, hits };
}

function publicRemoteHttp(lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>) {
  return createToolRemoteHttp({
    deploymentMode: "authenticated",
    deploymentExposure: "public",
    remoteHttpEndpointLookup: lookup,
  });
}

describe("private MCP allowlist through the remote HTTP consumer", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(openServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  it("reaches a listed private hostname and port in a public deployment", async () => {
    const { port, hits } = await startServer();
    vi.stubEnv("PAPERCLIP_PRIVATE_MCP_ALLOWED_HOSTS", `memory.test:${port}`);
    const remoteHttp = publicRemoteHttp(async () => [{ address: "127.0.0.1", family: 4 }]);

    await expect(remoteHttp.assertRemoteEndpointAllowed({ url: `http://memory.test:${port}/mcp` }))
      .resolves.toBe(`http://memory.test:${port}/mcp`);
    const response = await remoteHttp.fetchRemoteHttpUrl(`http://memory.test:${port}/mcp`);

    expect(response.status).toBe(200);
    expect(hits).toEqual(["/mcp"]);
  });

  it("rejects an unlisted port on a listed private host", async () => {
    const { port, hits } = await startServer();
    vi.stubEnv("PAPERCLIP_PRIVATE_MCP_ALLOWED_HOSTS", `127.0.0.1:${port + 1}`);
    const remoteHttp = publicRemoteHttp();

    await expect(remoteHttp.assertRemoteEndpointAllowed({ url: `http://127.0.0.1:${port}/mcp` }))
      .rejects.toMatchObject({ status: 400 });
    await expect(remoteHttp.fetchRemoteHttpUrl(`http://127.0.0.1:${port}/mcp`))
      .rejects.toMatchObject({ status: 400 });
    expect(hits).toEqual([]);
  });

  it("rejects an unlisted private host", async () => {
    const { port, hits } = await startServer();
    vi.stubEnv("PAPERCLIP_PRIVATE_MCP_ALLOWED_HOSTS", `memory.test:${port}`);
    const remoteHttp = publicRemoteHttp(async () => [{ address: "127.0.0.1", family: 4 }]);

    await expect(remoteHttp.fetchRemoteHttpUrl(`http://other.test:${port}/mcp`))
      .rejects.toMatchObject({ status: 400 });
    expect(hits).toEqual([]);
  });

  it("keeps private endpoints blocked when the variable is unset", async () => {
    const { port, hits } = await startServer();
    vi.stubEnv("PAPERCLIP_PRIVATE_MCP_ALLOWED_HOSTS", "");
    const remoteHttp = publicRemoteHttp();

    await expect(remoteHttp.assertRemoteEndpointAllowed({ url: `http://127.0.0.1:${port}/mcp` }))
      .rejects.toMatchObject({ status: 400 });
    await expect(remoteHttp.fetchRemoteHttpUrl(`http://127.0.0.1:${port}/mcp`))
      .rejects.toMatchObject({ status: 400 });
    expect(hits).toEqual([]);
  });
});
