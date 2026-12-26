import { describe, expect, it, vi } from "vitest";
import type { ToolGatewayDescriptor, ToolGatewayService } from "../tool-gateway.js";
import { createAssignedMcpTools } from "./assigned-mcp-tools.js";

function descriptor(name: string, risk: ToolGatewayDescriptor["risk"] = "read"): ToolGatewayDescriptor {
  return { name, displayName: name, description: `Use ${name}`, parametersSchema: { type: "object", properties: { query: { type: "string" } } }, pluginId: "fixture", providerType: "mcp_remote_http", risk };
}

function fixture(tools: ToolGatewayDescriptor[]) {
  const listToolsForNamedGateway = vi.fn().mockResolvedValue(tools);
  const executeTool = vi.fn().mockResolvedValue({ status: "completed", result: { content: [] } });
  const gateway = { listToolsForNamedGateway, executeTool } as unknown as ToolGatewayService;
  return { gateway, listToolsForNamedGateway, executeTool, gatewayPublicId: "gateway-fixture", bearerToken: "private-run-token-never-project" };
}

/** How assigned-tool search reauthorizes pinned candidates through the gateway. */
describe("assigned MCP search reauthorization", () => {
  const searchName = "paperclip_search_assigned_tools";

  it("names the pinned candidates' connections so the gateway can narrow catalog reads", async () => {
    const first = { ...descriptor("mcp.first:search"), connectionId: "11111111-1111-4111-8111-111111111111" };
    const second = { ...descriptor("mcp.first:list"), connectionId: first.connectionId };
    const other = { ...descriptor("mcp.second:search"), connectionId: "22222222-2222-4222-8222-222222222222" };
    const builtin = descriptor("paperclip:search_notes");
    const f = fixture([first, second, other, builtin]);
    const assigned = await createAssignedMcpTools({ ...f, delivery: "on_demand" });
    const lastListing = () => f.listToolsForNamedGateway.mock.lastCall![0] as { candidateToolNames?: string[]; candidateConnectionIds?: string[] };

    await assigned.execute({ tool: searchName, arguments: { query: "mcp.first" } });
    expect(lastListing().candidateToolNames?.sort()).toEqual([first.name, second.name].sort());
    expect(lastListing().candidateConnectionIds).toEqual([first.connectionId]);
    // A candidate without a connection disables the hint rather than hiding it.
    await assigned.execute({ tool: searchName, arguments: { query: "search" } });
    expect(lastListing().candidateToolNames).toContain(builtin.name);
    expect(lastListing().candidateConnectionIds).toBeUndefined();
  });

  it("finds an assigned tool by its exact gateway name and separator variants", async () => {
    const metaAds = "mcp.meta-ads-mcp-12345678:ads-get-ad-entities";
    const tools = [
      { ...descriptor(metaAds), displayName: "Get Ad Entities", description: "Return ad entities." },
      { ...descriptor("mcp.meta-ads-mcp-12345678:ads-get-ad-accounts"), displayName: "Get Ad Accounts", description: "Return ad accounts." },
    ];
    const assigned = await createAssignedMcpTools({ ...fixture(tools), delivery: "on_demand" });
    const namesFor = async (query: string) => ((await assigned.execute({ tool: searchName, arguments: { query } })) as {
      tools: Array<{ name: string }>;
    }).tools.map(entry => entry.name);
    for (const query of [metaAds, metaAds.toUpperCase(), "ads-get-ad-entities", "ads_get_ad_entities"]) {
      await expect(namesFor(query)).resolves.toEqual([expect.stringContaining("ads_get_ad_entities_")]);
    }
    await expect(namesFor("ads-get-ad-accounts")).resolves.toHaveLength(1);
  });

  it("reauthorizes a broad search in bounded windows instead of every match after the offset", async () => {
    const descriptors = Array.from({ length: 300 }, (_, i) => descriptor(`app.action_${String(i).padStart(3, "0")}`));
    const f = fixture(descriptors);
    const assigned = await createAssignedMcpTools({ ...f, delivery: "on_demand" });
    const candidateCounts = () => f.listToolsForNamedGateway.mock.calls.slice(1)
      .map(([input]) => (input as { candidateToolNames?: readonly string[] }).candidateToolNames?.length);

    const page = await assigned.execute({ tool: searchName, arguments: { query: "action", limit: 5 } }) as { tools: unknown[]; nextOffset: number };
    expect(page.tools).toHaveLength(5);
    expect(page.nextOffset).toBe(5);
    expect(candidateCounts()).toEqual([20]);

    // Revoke the whole first window: the search authorizes the remainder in one more listing.
    f.listToolsForNamedGateway.mockClear();
    f.listToolsForNamedGateway.mockResolvedValue(descriptors.slice(30));
    const later = await assigned.execute({ tool: searchName, arguments: { query: "action", limit: 5 } }) as { tools: Array<{ description: string }>; nextOffset: number };
    expect(later.tools).toHaveLength(5);
    expect(later.tools[0]!.description).toContain("app.action_030");
    expect(later.nextOffset).toBe(35);
    expect(f.listToolsForNamedGateway.mock.calls.map(([input]) =>
      (input as { candidateToolNames?: readonly string[] }).candidateToolNames?.length)).toEqual([20, 280]);

    // Losing every match still costs at most two listings.
    f.listToolsForNamedGateway.mockClear();
    f.listToolsForNamedGateway.mockResolvedValue([]);
    await expect(assigned.execute({ tool: searchName, arguments: { query: "action", limit: 5 } })).resolves.toEqual({ tools: [], nextOffset: null });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledTimes(2);

    // A query without matches still reauthorizes once, so a revoked token fails the search.
    f.listToolsForNamedGateway.mockClear();
    await expect(assigned.execute({ tool: searchName, arguments: { query: "no-such-tool" } })).resolves.toEqual({ tools: [], nextOffset: null });
    expect(f.listToolsForNamedGateway).toHaveBeenCalledOnce();
    f.listToolsForNamedGateway.mockRejectedValue(new Error("gateway_token_revoked"));
    await expect(assigned.execute({ tool: searchName, arguments: { query: "no-such-tool" } })).rejects.toThrow("gateway_token_revoked");
  });
});
