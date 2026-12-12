import { describe, expect, it } from "vitest";
import {
  HUBSPOT_API_URL,
  HUBSPOT_METHOD,
  HUBSPOT_TOOLS,
  hubspotClient,
  hubspotRisk,
  isCurrentHubspotCatalogEntry,
  isHubspotConnection,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "pat-na1-test-secret-token";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("hubspot REST connector", () => {
  it("matches only hubspot rest_api connections on the canonical base URL", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "hubspot", connectionMethodKey: HUBSPOT_METHOD, url: HUBSPOT_API_URL },
    };
    expect(isHubspotConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("hubspot");
    expect(isHubspotConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "hubspot", connectionMethodKey: HUBSPOT_METHOD, url: "https://evil.example" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes", () => {
    const tool = HUBSPOT_TOOLS[0]!;
    expect(isCurrentHubspotCatalogEntry({
      toolName: tool.name,
      versionHash: descriptorHash(tool, hubspotRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: hubspotRisk(tool.name),
    })).toBe(true);
    expect(isCurrentHubspotCatalogEntry({
      toolName: tool.name,
      versionHash: "stale",
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: hubspotRisk(tool.name),
    })).toBe(false);
  });

  it("rejects missing bearer token", () => {
    expect(() => hubspotClient({}, async () => jsonResponse({}))).toThrow(/Reconnect HubSpot/);
  });

  it("executes all 10 HubSpot CRM tools with verified request payloads, null clearing, and token redaction", async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const client = hubspotClient(AUTH_HEADERS, async (url, init) => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/account-info/v3/details")) {
        return jsonResponse({ portalId: 248353035, accountType: "STANDARD", uiDomain: `app.hubspot.com ${VALID_TOKEN}` });
      }
      if (url.includes("/crm/v3/objects/contacts/search") && method === "POST") {
        return jsonResponse({ total: 1, results: [{ id: "101", properties: { email: "ada@example.com" } }] });
      }
      if (url.includes("/crm/v3/objects/contacts/102") && method === "PATCH") {
        return jsonResponse({ id: "102", properties: body?.properties });
      }
      if (url.includes("/crm/v3/objects/contacts") && method === "GET") {
        return jsonResponse({ results: [{ id: "101", properties: { email: "ada@example.com" } }], paging: { next: { after: "102" } } });
      }
      if (url.includes("/crm/v3/objects/contacts") && method === "POST") {
        return jsonResponse({ id: "102", properties: body?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/companies") && method === "GET") {
        return jsonResponse({ results: [{ id: "201", properties: { name: "Acme" } }] });
      }
      if (url.includes("/crm/v3/objects/companies") && method === "POST") {
        return jsonResponse({ id: "202", properties: body?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/deals") && method === "GET") {
        return jsonResponse({ results: [{ id: "301", properties: { dealname: "Enterprise" } }] });
      }
      if (url.includes("/crm/v3/objects/deals") && method === "POST") {
        return jsonResponse({ id: "302", properties: body?.properties }, 201);
      }
      if (url.includes("/crm/v3/objects/notes") && method === "POST") {
        return jsonResponse({ id: "501", properties: body?.properties }, 201);
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as Record<string, unknown>;
    expect(probe.portalId).toBe(248353035);
    expect(String(probe.uiDomain)).not.toContain(VALID_TOKEN);

    expect((await client.invoke("hubspot_get_account_info", {}) as { portalId: number }).portalId).toBe(248353035);
    expect((await client.invoke("hubspot_list_contacts", { limit: 10 }) as { nextAfter: string | null }).nextAfter).toBe("102");
    expect((await client.invoke("hubspot_search_contacts", { query: "ada" }) as { total: number }).total).toBe(1);
    expect((await client.invoke("hubspot_create_contact", { email: "grace@example.com", firstname: "Grace" }) as { id: string }).id).toBe("102");

    await client.invoke("hubspot_update_contact", { contactId: "102", firstname: "Grace", properties: { phone: null } });
    const patchCall = calls.find(c => c.method === "PATCH" && c.url.includes("/contacts/102"));
    expect(patchCall?.body).toEqual({ properties: { phone: "", firstname: "Grace" } });

    expect((await client.invoke("hubspot_list_companies", {}) as { companies: unknown[] }).companies).toHaveLength(1);
    expect((await client.invoke("hubspot_create_company", { name: "Paperclip", domain: "paperclip.ing" }) as { id: string }).id).toBe("202");
    expect((await client.invoke("hubspot_list_deals", {}) as { deals: unknown[] }).deals).toHaveLength(1);
    expect((await client.invoke("hubspot_create_deal", { dealname: "Pilot", amount: 5000 }) as { id: string }).id).toBe("302");

    const note = await client.invoke("hubspot_create_note", { body: "Follow up", contactId: "102", companyId: "202", dealId: "302" }) as { id: string };
    expect(note.id).toBe("501");
    const noteCall = calls.find(c => c.url.includes("/notes"));
    expect(noteCall?.body?.associations).toHaveLength(3);

    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.hubapi.com/account-info/v3/details",
      "GET https://api.hubapi.com/account-info/v3/details",
      "GET https://api.hubapi.com/crm/v3/objects/contacts?limit=10&properties=email%2Cfirstname%2Clastname%2Ccompany%2Cphone%2Cjobtitle",
      "POST https://api.hubapi.com/crm/v3/objects/contacts/search",
      "POST https://api.hubapi.com/crm/v3/objects/contacts",
      "PATCH https://api.hubapi.com/crm/v3/objects/contacts/102",
      "GET https://api.hubapi.com/crm/v3/objects/companies?limit=20&properties=name%2Cdomain%2Cindustry%2Ccity%2Cphone",
      "POST https://api.hubapi.com/crm/v3/objects/companies",
      "GET https://api.hubapi.com/crm/v3/objects/deals?limit=20&properties=dealname%2Cdealstage%2Cpipeline%2Camount%2Cclosedate",
      "POST https://api.hubapi.com/crm/v3/objects/deals",
      "POST https://api.hubapi.com/crm/v3/objects/notes",
    ]);

    expect(HUBSPOT_TOOLS.map(t => [t.name, hubspotRisk(t.name)])).toEqual([
      ["hubspot_get_account_info", "read"],
      ["hubspot_list_contacts", "read"],
      ["hubspot_search_contacts", "read"],
      ["hubspot_create_contact", "write"],
      ["hubspot_update_contact", "write"],
      ["hubspot_list_companies", "read"],
      ["hubspot_create_company", "write"],
      ["hubspot_list_deals", "read"],
      ["hubspot_create_deal", "write"],
      ["hubspot_create_note", "write"],
    ]);
  });

  it("rejects empty contact writes, invalid arguments, HTTP errors, and exceeded deadlines", async () => {
    const client = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("hubspot_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("hubspot_create_contact", {})).rejects.toThrow(/at least one contact property/);
    await expect(client.invoke("hubspot_update_contact", { contactId: "101" })).rejects.toThrow(/at least one contact property/);
    await expect(client.invoke("hubspot_update_contact", { contactId: "not-numeric", firstname: "Ada" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_search_contacts", { query: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_company", { name: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_deal", { dealname: "" })).rejects.toThrow(/Invalid HubSpot/);
    await expect(client.invoke("hubspot_create_note", { body: "" })).rejects.toThrow(/Invalid HubSpot/);

    const rateLimited = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}, 429));
    await expect(rateLimited.invoke("hubspot_list_contacts", {})).rejects.toThrow(/rate limited/i);

    const denied = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}, 403));
    await expect(denied.probe()).rejects.toThrow(/denied access/i);

    const conflict = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}, 409));
    await expect(conflict.invoke("hubspot_create_contact", { email: "dup@example.com" })).rejects.toThrow(/already exists/i);

    const timedOut = hubspotClient(AUTH_HEADERS, async () => jsonResponse({}), AbortSignal.abort(), Date.now() - 1);
    await expect(timedOut.probe()).rejects.toThrow(/timed out/i);

    const oversized = hubspotClient(
      AUTH_HEADERS,
      async () => new Response("x".repeat(4 * 1024 * 1024 + 16), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("hubspot_list_contacts", {})).rejects.toThrow(/exceeded 4 MiB/i);
  });
});
