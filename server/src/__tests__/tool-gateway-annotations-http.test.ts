import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { mcpGatewayProtocolRoutes } from "../routes/tool-gateway.js";
import { ToolGatewayHttpError } from "../services/tool-gateway.js";

describe("named MCP gateway annotations over HTTP", () => {
  function fixture(annotations: unknown[]) {
    const gateway = {
      listToolsForNamedGateway: vi.fn().mockResolvedValue(annotations.map((value, index) => ({
        name: `fixture_${index}`, displayName: `Fixture ${index}`, description: "Synthetic tool",
        parametersSchema: { type: "object", properties: {} }, providerMetadata: { annotations: value },
      }))),
      executeTool: vi.fn(),
    };
    const app = express().use(express.json()).use(mcpGatewayProtocolRoutes(gateway as any));
    const post = (method: string, params?: unknown) => request(app).post("/mcp/gateways/assigned")
      .set("Authorization", "Bearer synthetic-fixture").send({ jsonrpc: "2.0", id: 1, method, params });
    return { gateway, app, post };
  }

  it("forwards recorded read and destructive annotations without changing schema or dispatching", async () => {
    const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
    const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
    const future = { futureHint: "preserve-provider-value" };
    const f = fixture([read, destructive, future]);
    const response = await f.post("tools/list");
    expect(response.status).toBe(200);
    const tools = response.body.result.tools;
    expect(tools.slice(0, 3).map((tool: any) => tool.annotations)).toEqual([read, destructive, future]);
    expect(tools[0]).toMatchObject({ name: "fixture_0", title: "Fixture 0",
      inputSchema: { type: "object", properties: {} } });
    expect(f.gateway.executeTool).not.toHaveBeenCalled();
  });

  it.each([
    { label: "missing", value: undefined }, { label: "null", value: null },
    { label: "empty object", value: {} }, { label: "empty array", value: [] },
    { label: "array", value: ["invalid"] }, { label: "string", value: "invalid" },
    { label: "boolean", value: false }, { label: "number", value: 1 },
  ])(
    "omits missing, empty or malformed annotations ($label)", async ({ value: annotations }) => {
      const f = fixture([annotations]);
      const response = await f.post("tools/list");
      expect(response.status).toBe(200);
      expect(response.body.result.tools[0]).not.toHaveProperty("annotations");
    },
  );

  it("retains delegated authorization failures", async () => {
    const f = fixture([]);
    f.gateway.executeTool.mockRejectedValue(new ToolGatewayHttpError(403, "Fixture denial", "deny_missing_grant"));
    const response = await f.post("tools/call", { name: "fixture_0", arguments: {} });
    expect(response.status).toBe(403);
    expect(f.gateway.executeTool).toHaveBeenCalledOnce();
    expect(f.gateway.executeTool.mock.calls[0][0]).toMatchObject({
      sessionToken: "synthetic-fixture", gatewayPublicId: "assigned", tool: "fixture_0",
    });
  });

  it("retains pending approval responses", async () => {
    const f = fixture([]);
    f.gateway.executeTool.mockRejectedValue(new ToolGatewayHttpError(409, "Approval required", "approval_required",
      { approvalId: "synthetic-review" }));
    const response = await f.post("tools/call", { name: "fixture_0", arguments: {} });
    expect(response.status).toBe(409);
    expect(response.body.error.data).toMatchObject({ reasonCode: "approval_required", approvalId: "synthetic-review" });
  });

  it("rejects a missing bearer before listing", async () => {
    const f = fixture([]);
    const response = await request(f.app).post("/mcp/gateways/assigned")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(401);
    expect(f.gateway.listToolsForNamedGateway).not.toHaveBeenCalled();
  });
});
