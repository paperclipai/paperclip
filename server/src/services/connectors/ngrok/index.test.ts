import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  NGROK_TOOLS,
  isCurrentNgrokCatalogEntry,
  isNgrokConnection,
  ngrokClient,
  ngrokRisk,
} from "./index.js";

const API_KEY = `testngrok_${"k".repeat(24)}`;
const AUTH_HEADERS = { Authorization: `Bearer ${API_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ngrok REST connector", () => {
  it("registers in restConnectorFor and matches valid ngrok connections only", () => {
    const valid = {
      transport: "rest_api",
      config: { appSlug: "ngrok", connectionMethodKey: "rest-api-key" },
    };
    expect(isNgrokConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("ngrok");
    expect(isNgrokConnection({ transport: "rest_api", config: { serverUrl: "https://api.ngrok.com" } })).toBe(false);
    expect(
      isNgrokConnection({ transport: "rest_api", config: { appSlug: "ngrok", connectionMethodKey: "other" } }),
    ).toBe(false);
    expect(isNgrokConnection({ transport: "mcp_remote", config: { appSlug: "ngrok" } })).toBe(false);
  });

  it("classifies risks and validates catalog entry currency", () => {
    expect(NGROK_TOOLS).toHaveLength(11);
    expect(ngrokRisk("ngrok_list_reserved_domains")).toBe("read");
    expect(ngrokRisk("ngrok_list_endpoints")).toBe("read");
    expect(ngrokRisk("ngrok_create_ip_policy")).toBe("write");
    expect(ngrokRisk("ngrok_create_ip_policy_rule")).toBe("write");
    expect(ngrokRisk("ngrok_update_reserved_domain")).toBe("write");
    expect(
      isCurrentNgrokCatalogEntry({
        toolName: "ngrok_unknown",
        versionHash: "v1",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("rejects missing or malformed API keys", () => {
    const req = vi.fn();
    expect(() => ngrokClient({}, req)).toThrow(/missing or malformed/i);
    expect(() => ngrokClient({ Authorization: "Bearer short" }, req)).toThrow(/missing or malformed/i);
    expect(() => ngrokClient({ Authorization: "Bearer has space inside" }, req)).toThrow(/missing or malformed/i);
  });

  it("probes GET /api_keys?limit=1 with Bearer auth and ngrok-version: 2", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers }> = [];
    const req = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method ?? "GET"), headers: new Headers(init.headers) });
      return jsonResponse({
        keys: [{ id: "ak_123", owner_id: "usr_456", description: "paperclip" }],
      });
    });
    const result = await ngrokClient(AUTH_HEADERS, req).probe();
    expect(result).toEqual({
      ok: true,
      apiVersion: "2",
      ownerId: "usr_456",
      apiKeyCountSample: 1,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.ngrok.com/api_keys?limit=1");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(calls[0]!.headers.get("ngrok-version")).toBe("2");
  });

  it("invokes all 11 ngrok tools with exact URLs, methods, headers, and JSON request bodies", async () => {
    const calls: Array<{ url: string; method: string; version: string | null; body: unknown }> = [];
    const req = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: String(init.method ?? "GET"),
        version: headers.get("ngrok-version"),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes("/reserved_domains/rd_1") && init.method === "PATCH") {
        return jsonResponse({ id: "rd_1", domain: "demo.ngrok-free.dev", description: "updated" });
      }
      if (url.includes("/reserved_domains/rd_1")) {
        return jsonResponse({ id: "rd_1", domain: "demo.ngrok-free.dev" });
      }
      if (url.includes("/reserved_domains")) {
        return jsonResponse({
          reserved_domains: [{ id: "rd_1", domain: "demo.ngrok-free.dev", description: "dev" }],
          next_page_uri: null,
        });
      }
      if (url.includes("/endpoints/ep_1")) {
        return jsonResponse({ id: "ep_1", public_url: "https://demo.ngrok-free.dev" });
      }
      if (url.includes("/endpoints")) {
        return jsonResponse({
          endpoints: [{ id: "ep_1", public_url: "https://demo.ngrok-free.dev", proto: "https" }],
          next_page_uri: null,
        });
      }
      if (url.includes("/tunnels")) {
        return jsonResponse({
          tunnels: [{ id: "tn_1", public_url: "https://demo.ngrok-free.dev", proto: "https" }],
          next_page_uri: null,
        });
      }
      if (url.includes("/tunnel_sessions")) {
        return jsonResponse({
          tunnel_sessions: [{ id: "ts_1", agent_version: "3.18.0", region: "us" }],
          next_page_uri: null,
        });
      }
      if (url.includes("/ip_policy_rules")) {
        return jsonResponse({ id: "ipr_1", ip_policy_id: "ipp_1", cidr: "203.0.113.0/24", action: "allow" }, 201);
      }
      if (url.includes("/ip_policies/ipp_1")) {
        return jsonResponse({ id: "ipp_1", description: "updated policy" });
      }
      if (url.includes("/ip_policies") && init.method === "POST") {
        return jsonResponse({ id: "ipp_1", description: "office" }, 201);
      }
      if (url.includes("/ip_policies")) {
        return jsonResponse({
          ip_policies: [{ id: "ipp_1", description: "office" }],
          next_page_uri: null,
        });
      }
      return jsonResponse({});
    });

    const client = ngrokClient(AUTH_HEADERS, req);
    expect(await client.invoke("ngrok_list_reserved_domains", { limit: 10 })).toMatchObject({
      reservedDomains: [{ id: "rd_1", domain: "demo.ngrok-free.dev" }],
      nextPageUri: null,
    });
    expect(await client.invoke("ngrok_get_reserved_domain", { id: "rd_1" })).toMatchObject({ id: "rd_1" });
    expect(await client.invoke("ngrok_list_endpoints", { limit: 5, beforeId: "ep_0" })).toMatchObject({
      endpoints: [{ id: "ep_1" }],
    });
    expect(await client.invoke("ngrok_get_endpoint", { id: "ep_1" })).toMatchObject({ id: "ep_1" });
    expect(await client.invoke("ngrok_list_tunnels", {})).toMatchObject({ tunnels: [{ id: "tn_1" }] });
    expect(await client.invoke("ngrok_list_tunnel_sessions", {})).toMatchObject({
      tunnelSessions: [{ id: "ts_1" }],
    });
    expect(await client.invoke("ngrok_list_ip_policies", {})).toMatchObject({
      ipPolicies: [{ id: "ipp_1" }],
    });
    expect(await client.invoke("ngrok_create_ip_policy", { description: "office", metadata: "{\"env\":\"dev\"}" })).toMatchObject({
      id: "ipp_1",
    });
    expect(await client.invoke("ngrok_update_ip_policy", { id: "ipp_1", description: "updated policy" })).toMatchObject({
      id: "ipp_1",
    });
    expect(
      await client.invoke("ngrok_create_ip_policy_rule", {
        ipPolicyId: "ipp_1",
        cidr: "203.0.113.0/24",
        action: "allow",
        description: "corp vpn",
      }),
    ).toMatchObject({ id: "ipr_1" });
    expect(await client.invoke("ngrok_update_reserved_domain", { id: "rd_1", description: "updated" })).toMatchObject({
      id: "rd_1",
    });

    expect(calls).toEqual([
      { url: "https://api.ngrok.com/reserved_domains?limit=10", method: "GET", version: "2", body: undefined },
      { url: "https://api.ngrok.com/reserved_domains/rd_1", method: "GET", version: "2", body: undefined },
      { url: "https://api.ngrok.com/endpoints?limit=5&before_id=ep_0", method: "GET", version: "2", body: undefined },
      { url: "https://api.ngrok.com/endpoints/ep_1", method: "GET", version: "2", body: undefined },
      { url: "https://api.ngrok.com/tunnels?limit=25", method: "GET", version: "2", body: undefined },
      { url: "https://api.ngrok.com/tunnel_sessions?limit=25", method: "GET", version: "2", body: undefined },
      { url: "https://api.ngrok.com/ip_policies?limit=25", method: "GET", version: "2", body: undefined },
      {
        url: "https://api.ngrok.com/ip_policies",
        method: "POST",
        version: "2",
        body: { description: "office", metadata: "{\"env\":\"dev\"}" },
      },
      {
        url: "https://api.ngrok.com/ip_policies/ipp_1",
        method: "PATCH",
        version: "2",
        body: { description: "updated policy" },
      },
      {
        url: "https://api.ngrok.com/ip_policy_rules",
        method: "POST",
        version: "2",
        body: { ip_policy_id: "ipp_1", cidr: "203.0.113.0/24", action: "allow", description: "corp vpn" },
      },
      {
        url: "https://api.ngrok.com/reserved_domains/rd_1",
        method: "PATCH",
        version: "2",
        body: { description: "updated" },
      },
    ]);
  });

  it("redacts API key in returned values and object keys", async () => {
    const req = vi.fn().mockResolvedValue(
      jsonResponse({
        id: "rd_1",
        [`leaked_${API_KEY}`]: `echo ${API_KEY}`,
      }),
    );
    const result = await ngrokClient(AUTH_HEADERS, req).invoke("ngrok_get_reserved_domain", { id: "rd_1" });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).toContain("[REDACTED]");
  });

  it("rejects invalid inputs, path traversal, unknown tools, HTTP errors, non-array lists, >4 MiB responses, and aborts", async () => {
    const req401 = vi.fn().mockResolvedValue(jsonResponse({ msg: "Invalid API key" }, 401));
    const client = ngrokClient(AUTH_HEADERS, req401);
    await expect(client.invoke("ngrok_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("ngrok_get_reserved_domain", { id: "../etc/passwd" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("ngrok_list_tunnels", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("ngrok_list_tunnels", {})).rejects.toMatchObject({ status: 401 });

    const req429 = vi.fn().mockResolvedValue(jsonResponse({ msg: "Rate limit exceeded" }, 429));
    await expect(ngrokClient(AUTH_HEADERS, req429).invoke("ngrok_list_endpoints", {})).rejects.toMatchObject({ status: 429 });

    const reqBadList = vi.fn(async () =>
      jsonResponse({
        reserved_domains: "bad",
        endpoints: null,
        tunnels: {},
        tunnel_sessions: 123,
        ip_policies: false,
      }),
    );
    const badClient = ngrokClient(AUTH_HEADERS, reqBadList);
    await expect(badClient.invoke("ngrok_list_reserved_domains", {})).rejects.toMatchObject({ status: 502 });
    await expect(badClient.invoke("ngrok_list_endpoints", {})).rejects.toMatchObject({ status: 502 });
    await expect(badClient.invoke("ngrok_list_tunnels", {})).rejects.toMatchObject({ status: 502 });
    await expect(badClient.invoke("ngrok_list_tunnel_sessions", {})).rejects.toMatchObject({ status: 502 });
    await expect(badClient.invoke("ngrok_list_ip_policies", {})).rejects.toMatchObject({ status: 502 });

    const oversized = new Response("x".repeat(4 * 1024 * 1024 + 128), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const reqBig = vi.fn().mockResolvedValue(oversized);
    await expect(ngrokClient(AUTH_HEADERS, reqBig).invoke("ngrok_list_tunnels", {})).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("exceeded 4 MiB"),
    });

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const reqAbort = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return jsonResponse({ tunnels: [] });
    });
    await expect(
      ngrokClient(AUTH_HEADERS, reqAbort, controller.signal, Date.now() + 5_000).invoke("ngrok_list_tunnels", {}),
    ).rejects.toThrow();
  });

  it("rejects spoofed host URLs in matcher and returns ngrok_outcome_unknown when create responses lack an id", async () => {
    expect(
      isNgrokConnection({ transport: "rest_api", config: { url: "https://api.ngrok.com.example.com" } }),
    ).toBe(false);
    expect(
      isNgrokConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "ngrok", url: "https://api.ngrok.com.example.com" },
      }),
    ).toBe(false);
    expect(
      isNgrokConnection({ transport: "rest_api", config: { url: "https://api.ngrok.com" } }),
    ).toBe(false);

    const emptyClient = ngrokClient(AUTH_HEADERS, vi.fn(async () => new Response("", { status: 200 })));
    await expect(emptyClient.invoke("ngrok_create_ip_policy", { description: "test" })).rejects.toMatchObject({
      status: 504,
      details: { code: "ngrok_outcome_unknown" },
    });
    await expect(
      emptyClient.invoke("ngrok_create_ip_policy_rule", { ipPolicyId: "ipp_1", cidr: "1.2.3.4/32", action: "allow" }),
    ).rejects.toMatchObject({ status: 504, details: { code: "ngrok_outcome_unknown" } });

    const incompleteClient = ngrokClient(AUTH_HEADERS, vi.fn(async () => jsonResponse({})));
    await expect(incompleteClient.invoke("ngrok_create_ip_policy", { description: "test" })).rejects.toMatchObject({
      status: 504,
      details: { code: "ngrok_outcome_unknown" },
    });
    await expect(
      incompleteClient.invoke("ngrok_create_ip_policy_rule", { ipPolicyId: "ipp_1", cidr: "1.2.3.4/32", action: "allow" }),
    ).rejects.toMatchObject({ status: 504, details: { code: "ngrok_outcome_unknown" } });
  });
});
