import { describe, expect, it, vi } from "vitest";
import { MCP_APPS_CLIENT_CAPABILITY, MCP_APPS_EXTENSION_ID, MCP_SKILLS_CLIENT_CAPABILITY } from "@paperclipai/shared";
import {
  initializeMcpHttpSession,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  mcpClientCapabilities,
  mcpHttpRequestInit,
} from "./mcp-http.js";

const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

describe("mcpClientCapabilities and declareMcpApps", () => {
  it("declares MCP Apps by default and omits it when declareMcpApps is false", () => {
    expect(mcpClientCapabilities(MCP_MODERN_PROTOCOL_VERSION)).toEqual({
      elicitation: { url: {} },
      extensions: { ...MCP_APPS_CLIENT_CAPABILITY, ...MCP_SKILLS_CLIENT_CAPABILITY },
    });
    expect(mcpClientCapabilities(MCP_MODERN_PROTOCOL_VERSION, { declareMcpApps: false })).toEqual({
      elicitation: { url: {} },
      extensions: { ...MCP_SKILLS_CLIENT_CAPABILITY },
    });
    expect(mcpClientCapabilities(MCP_PROTOCOL_VERSION)).toEqual({
      extensions: MCP_APPS_CLIENT_CAPABILITY,
    });
    expect(mcpClientCapabilities(MCP_PROTOCOL_VERSION, { declareMcpApps: false })).toEqual({});
    expect(mcpClientCapabilities(MCP_PROTOCOL_VERSION, { elicitationForm: true, declareMcpApps: false })).toEqual({
      elicitation: { form: {}, url: {} },
    });
  });

  it("threads declareMcpApps through stateless request envelopes and legacy initialize handshakes", async () => {
    const headers = { "MCP-Protocol-Version": MCP_MODERN_PROTOCOL_VERSION };
    const readInit = mcpHttpRequestInit(headers, { id: 1, method: "tools/call", params: { name: "list_pull_requests", arguments: {} } }, { declareMcpApps: true });
    const writeInit = mcpHttpRequestInit(headers, { id: 2, method: "tools/call", params: { name: "create_pull_request", arguments: {} } }, { declareMcpApps: false });
    expect(JSON.parse(readInit.body).params._meta[META_CAPABILITIES].extensions).toHaveProperty(MCP_APPS_EXTENSION_ID);
    expect(JSON.parse(writeInit.body).params._meta[META_CAPABILITIES].extensions).not.toHaveProperty(MCP_APPS_EXTENSION_ID);

    const initializeCaps: Array<Record<string, unknown>> = [];
    const send = vi.fn(async (init: RequestInit) => {
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === "server/discover") return new Response(null, { status: 404 });
      if (rpc.method === "initialize") {
        initializeCaps.push(rpc.params.capabilities);
        return Response.json(
          { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } } },
          { headers: { "Mcp-Session-Id": `s-${initializeCaps.length}` } },
        );
      }
      return new Response(null, { status: 202 });
    });

    await initializeMcpHttpSession({ requestId: "read", send, declareMcpApps: true });
    await initializeMcpHttpSession({ requestId: "write", send, declareMcpApps: false });
    expect(initializeCaps[0]).toEqual({ extensions: MCP_APPS_CLIENT_CAPABILITY });
    expect(initializeCaps[1]).toEqual({});
  });
});
