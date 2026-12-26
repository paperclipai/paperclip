import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  REBRANDLY_API_URL,
  REBRANDLY_METHOD,
  REBRANDLY_TOOLS,
  isCurrentRebrandlyCatalogEntry,
  rebrandlyClient,
  rebrandlyRisk,
} from "./index.js";

const SECRET = "rebrandly_secret_key_for_unit_tests_12345";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Rebrandly Track B REST connector", () => {
  it("registers in restConnectorFor with exact and trailing-slash URLs and exposes valid tool contracts", () => {
    for (const url of [REBRANDLY_API_URL, `${REBRANDLY_API_URL}/`]) {
      const connector = restConnectorFor({
        transport: "rest_api",
        config: { sourceTemplateKey: "rebrandly", connectionMethodKey: REBRANDLY_METHOD, url },
      });
      expect(connector?.sourceTemplateKey).toBe("rebrandly");
      expect(connector?.tools).toHaveLength(8);
    }

    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "rebrandly", connectionMethodKey: REBRANDLY_METHOD, url: "https://evil.example.com" },
    })).toBeUndefined();

    const expectedRisk: Record<string, "read" | "write"> = {
      rebrandly_get_account: "read",
      rebrandly_list_links: "read",
      rebrandly_get_link: "read",
      rebrandly_count_links: "read",
      rebrandly_list_domains: "read",
      rebrandly_list_workspaces: "read",
      rebrandly_create_link: "write",
      rebrandly_update_link: "write",
    };

    for (const tool of REBRANDLY_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(rebrandlyRisk(tool.name)).toBe(expectedRisk[tool.name]);
      expect(isCurrentRebrandlyCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, rebrandlyRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: rebrandlyRisk(tool.name),
      })).toBe(true);
    }
    expect(rebrandlyRisk("rebrandly_unknown")).toBe("destructive");
  });

  it("rewrites Authorization Bearer to apikey on the wire and exercises probe + all 8 tools", async () => {
    const calls: Array<{ url: string; method: string; apikey: string | null; auth: string | null; body: unknown }> = [];
    const client = rebrandlyClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      const method = init.method ?? "GET";
      calls.push({
        url,
        method,
        apikey: h.get("apikey"),
        auth: h.get("Authorization"),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === `${REBRANDLY_API_URL}/account`) {
        return jsonResponse({ id: "acc1234", username: "dotta@paperclip.ing", email: "dotta@paperclip.ing", fullName: `Dotta ${SECRET}`, subscription: { id: "s1", category: "free", status: "active" } });
      }
      if (url.startsWith(`${REBRANDLY_API_URL}/links/count`)) {
        return jsonResponse({ count: 1 });
      }
      if (url === `${REBRANDLY_API_URL}/links/link1234` && method === "GET") {
        return jsonResponse({ id: "link1234", title: "Demo", slashtag: "demo", destination: "https://example.com", shortUrl: "rebrand.ly/demo", clicks: 3, domain: { id: "dom1234", fullName: "rebrand.ly" } });
      }
      if (url === `${REBRANDLY_API_URL}/links/link1234` && method === "POST") {
        return jsonResponse({ id: "link1234", title: "Updated", slashtag: "demo", destination: "https://example.com/v2", shortUrl: "rebrand.ly/demo", favourite: true });
      }
      if (url.startsWith(`${REBRANDLY_API_URL}/links`) && method === "GET") {
        return jsonResponse([{ id: "link1234", title: "Demo", slashtag: "demo", destination: "https://example.com", shortUrl: "rebrand.ly/demo" }]);
      }
      if (url === `${REBRANDLY_API_URL}/links` && method === "POST") {
        return jsonResponse({ id: "link5678", title: "New", slashtag: "new1", destination: "https://example.com/new", shortUrl: "rebrand.ly/new1" });
      }
      if (url.startsWith(`${REBRANDLY_API_URL}/domains`)) {
        return jsonResponse([{ id: "dom1234", fullName: "rebrand.ly", topLevelDomain: "ly", type: "SYSTEM", active: true }]);
      }
      if (url.startsWith(`${REBRANDLY_API_URL}/workspaces`)) {
        return jsonResponse([{ id: "ws1234", name: "Main Workspace", links: 1, domains: 1, teammates: 1 }]);
      }
      return jsonResponse({ message: "not found" }, 404);
    });

    const probed = await client.probe() as { fullName: string };
    expect(probed.fullName).not.toContain(SECRET);
    expect(probed.fullName).toContain("[REDACTED]");

    expect(await client.invoke("rebrandly_get_account", {})).toMatchObject({ id: "acc1234" });
    expect(await client.invoke("rebrandly_list_links", { domainFullName: "rebrand.ly", limit: 5 })).toMatchObject({ links: [{ id: "link1234" }] });
    expect(await client.invoke("rebrandly_get_link", { linkId: "link1234" })).toMatchObject({ id: "link1234", clicks: 3 });
    expect(await client.invoke("rebrandly_count_links", { favourite: false })).toEqual({ count: 1 });
    expect(await client.invoke("rebrandly_list_domains", { active: true, limit: 5 })).toMatchObject({ domains: [{ fullName: "rebrand.ly" }] });
    expect(await client.invoke("rebrandly_list_workspaces", { limit: 5 })).toMatchObject({ workspaces: [{ name: "Main Workspace" }] });
    expect(await client.invoke("rebrandly_create_link", { destination: "https://example.com/new", slashtag: "new1", title: "New" })).toMatchObject({ id: "link5678", shortUrl: "rebrand.ly/new1" });
    expect(await client.invoke("rebrandly_update_link", { linkId: "link1234", title: "Updated", favourite: true })).toMatchObject({ id: "link1234", title: "Updated" });

    expect(calls).toHaveLength(9);
    for (const c of calls) {
      expect(c.apikey).toBe(SECRET);
      expect(c.auth).toBeNull();
    }
    expect(calls[2]?.url).toBe(`${REBRANDLY_API_URL}/links?domain.fullName=rebrand.ly&limit=5`);
    expect(calls[7]).toMatchObject({
      url: `${REBRANDLY_API_URL}/links`,
      method: "POST",
      body: { destination: "https://example.com/new", title: "New", slashtag: "new1" },
    });
    expect(calls[8]).toMatchObject({
      url: `${REBRANDLY_API_URL}/links/link1234`,
      method: "POST",
      body: { title: "Updated", favourite: true },
    });
  });

  it("rejects invalid inputs with 0 upstream calls, HTTP errors, unconfirmed 2xx writes, 4 MiB responses, and write timeout", async () => {
    expect(() => rebrandlyClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Rebrandly/);

    let upstreamCalls = 0;
    const client = rebrandlyClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({ message: "Unauthorized" }, 401);
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["rebrandly_get_account", { extra: 1 }],
      ["rebrandly_list_links", { limit: 99 }],
      ["rebrandly_get_link", { linkId: "../evil" }],
      ["rebrandly_count_links", { extra: true }],
      ["rebrandly_list_domains", { limit: 0 }],
      ["rebrandly_list_workspaces", { extra: 1 }],
      ["rebrandly_create_link", { destination: "javascript:alert(1)" }],
      ["rebrandly_update_link", { linkId: "link1234" }],
    ];
    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({ status: 422 });
    }
    expect(upstreamCalls).toBe(0);
    await expect(client.probe()).rejects.toMatchObject({ status: 401 });

    const unconfirmedWrite = rebrandlyClient(AUTH_HEADERS, async () => jsonResponse({ ok: true }, 200));
    await expect(unconfirmedWrite.invoke("rebrandly_create_link", { destination: "https://example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "rebrandly_outcome_unknown" },
    });

    const oversized = rebrandlyClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("rebrandly_list_links", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "rebrandly_output_limit" },
    });

    const controller = new AbortController();
    const writeTimeout = rebrandlyClient(
      AUTH_HEADERS,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          controller.abort();
        }),
      controller.signal,
    );
    await expect(writeTimeout.invoke("rebrandly_create_link", { destination: "https://example.com" })).rejects.toMatchObject({
      status: 504,
      details: { code: "rebrandly_outcome_unknown" },
    });
  });
});
