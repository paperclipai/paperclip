import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { ZEP_METHOD, ZEP_TOOLS, isZepConnection, zepClient, zepRisk } from "./index.js";

const SECRET = "z_test_secret_api_key_999";
const AUTH = { Authorization: `Api-Key ${SECRET}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Zep reviewed REST connector", () => {
  it("registers in REST_CONNECTORS and matches only zep rest_api rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "zep", connectionMethodKey: ZEP_METHOD, url: "https://api.getzep.com/api/v2" },
    };
    expect(isZepConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("zep");
    expect(
      isZepConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "zep", connectionMethodKey: ZEP_METHOD, url: "https://evil.example/api/v2" },
      }),
    ).toBe(false);
    expect(
      isZepConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "zep", connectionMethodKey: "mcp-oauth" },
      }),
    ).toBe(false);
    expect(ZEP_TOOLS.map((t) => t.name)).toEqual([
      "zep_list_users",
      "zep_get_user",
      "zep_list_graphs",
      "zep_list_threads",
      "zep_search_graph",
      "zep_add_graph_data",
    ]);
    expect(zepRisk("zep_search_graph")).toBe("read");
    expect(zepRisk("zep_add_graph_data")).toBe("write");
  });

  it("probes users-ordered with Api-Key auth and redacts leaked secret material", async () => {
    const req = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.getzep.com/api/v2/users-ordered?pageSize=1");
      expect(init.method).toBe("GET");
      expect((init.headers as Record<string, string>).Authorization).toBe(`Api-Key ${SECRET}`);
      return jsonResponse({
        users: [{ uuid: "u-1", user_id: "alice", email: `leaked-${SECRET}@example.com` }],
        total_count: 1,
      });
    });

    const out = (await zepClient(AUTH, req).probe()) as Record<string, unknown>;
    expect(out.totalUsers).toBe(1);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("invokes all 6 tools with exact URLs, methods, and bodies", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const req = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, body: typeof init.body === "string" ? init.body : undefined });
      if (url.includes("/users-ordered")) return jsonResponse({ users: [{ uuid: "u1", user_id: "u-1" }], total_count: 1, row_count: 1 });
      if (url.includes("/users/user%201")) return jsonResponse({ uuid: "u1", user_id: "user 1", first_name: "Alice" });
      if (url.includes("/graph/list-all")) return jsonResponse({ graphs: [{ uuid: "g1", graph_id: "shared-1" }], total_count: 1, row_count: 1 });
      if (url.includes("/threads")) return jsonResponse({ threads: [{ uuid: "t1", thread_id: "th-1" }], total_count: 1, response_count: 1 });
      if (url.includes("/graph/search")) return jsonResponse({ edges: [{ uuid: "e1", fact: "Alice works at Paperclip" }] });
      if (url.endsWith("/graph")) return jsonResponse({ uuid: "ep1", content: "hello", source: "text" });
      return jsonResponse({}, 404);
    });

    const client = zepClient(AUTH, req);
    await client.invoke("zep_list_users", { pageNumber: 2, pageSize: 10 });
    await client.invoke("zep_get_user", { userId: "user 1" });
    await client.invoke("zep_list_graphs", { pageNumber: 1, pageSize: 5 });
    await client.invoke("zep_list_threads", { pageNumber: 1, pageSize: 5 });
    const searchOut = await client.invoke("zep_search_graph", { userId: "u-1", query: "Paperclip", scope: "edges", limit: 3 });
    const addOut = await client.invoke("zep_add_graph_data", { userId: "u-1", type: "text", data: "hello" });

    expect(calls).toEqual([
      { url: "https://api.getzep.com/api/v2/users-ordered?pageNumber=2&pageSize=10", method: "GET", body: undefined },
      { url: "https://api.getzep.com/api/v2/users/user%201", method: "GET", body: undefined },
      { url: "https://api.getzep.com/api/v2/graph/list-all?pageNumber=1&pageSize=5", method: "GET", body: undefined },
      { url: "https://api.getzep.com/api/v2/threads?pageNumber=1&pageSize=5", method: "GET", body: undefined },
      {
        url: "https://api.getzep.com/api/v2/graph/search",
        method: "POST",
        body: JSON.stringify({ query: "Paperclip", limit: 3, user_id: "u-1", scope: "edges" }),
      },
      {
        url: "https://api.getzep.com/api/v2/graph",
        method: "POST",
        body: JSON.stringify({ data: "hello", type: "text", user_id: "u-1" }),
      },
    ]);
    expect((searchOut as { edges: unknown[] }).edges).toHaveLength(1);
    expect((addOut as { uuid: string }).uuid).toBe("ep1");
  });

  it("classifies POST /graph/search as read-only on 500 vs POST /graph as outcome_unknown on 500", async () => {
    const req = vi.fn(async () => new Response("boom", { status: 500 }));
    const client = zepClient(AUTH, req);

    await expect(client.invoke("zep_search_graph", { userId: "u-1", query: "q" })).rejects.toMatchObject({
      status: 502,
      details: { code: "zep_request_failed" },
    });
    await expect(client.invoke("zep_add_graph_data", { userId: "u-1", type: "text", data: "x" })).rejects.toMatchObject({
      status: 502,
      details: { code: "zep_outcome_unknown" },
    });
  });

  it("rejects missing/wrong auth, unknown keys, invalid inputs, non-array payloads, oversized responses, and aborted signals", async () => {
    expect(() => zepClient({ Authorization: "Bearer wrong" }, vi.fn())).toThrow(HttpError);

    const badPayloadReq = vi.fn(async () => jsonResponse({ users: "not-an-array" }));
    await expect(zepClient(AUTH, badPayloadReq).invoke("zep_list_users", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "zep_invalid_response" },
    });

    const hugeReq = vi.fn(async () => new Response("x", { status: 200, headers: { "content-length": String(5 * 1024 * 1024) } }));
    await expect(zepClient(AUTH, hugeReq).invoke("zep_list_users", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "zep_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    await expect(zepClient(AUTH, vi.fn(), controller.signal).invoke("zep_list_users", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "zep_deadline_exceeded" },
    });

    // In-flight write cancellation reports zep_outcome_unknown (inspect before retry)
    const inFlightController = new AbortController();
    const inFlightReq = vi.fn(async () => {
      inFlightController.abort();
      return new Promise<Response>(() => {});
    });
    await expect(
      zepClient(AUTH, inFlightReq, inFlightController.signal).invoke("zep_add_graph_data", {
        userId: "u-1",
        type: "text",
        data: "hello",
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "zep_outcome_unknown" },
    });

    const client = zepClient(AUTH, vi.fn());
    await expect(client.invoke("zep_list_users", { extra: 1 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zep_get_user", { userId: "../etc/passwd" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zep_list_graphs", { pageSize: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zep_list_threads", { unknown: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zep_search_graph", { query: "hi" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zep_search_graph", { query: "hi", userId: "a", graphId: "b" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zep_add_graph_data", { data: "hi", type: "text" })).rejects.toMatchObject({ status: 422 });
  });
});
