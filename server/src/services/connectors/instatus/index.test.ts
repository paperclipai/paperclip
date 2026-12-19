import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  INSTATUS_API_URL,
  INSTATUS_METHOD,
  INSTATUS_TOOLS,
  instatusClient,
  instatusRisk,
  isCurrentInstatusCatalogEntry,
} from "./index.js";

const SECRET = "instatus_secret_key_for_unit_tests_12345";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Instatus Track B REST connector", () => {
  it("registers in restConnectorFor with exact and trailing-slash URLs and exposes valid tool contracts", () => {
    for (const url of [INSTATUS_API_URL, `${INSTATUS_API_URL}/`]) {
      const connector = restConnectorFor({
        transport: "rest_api",
        config: { sourceTemplateKey: "instatus", connectionMethodKey: INSTATUS_METHOD, url },
      });
      expect(connector?.sourceTemplateKey).toBe("instatus");
      expect(connector?.tools).toHaveLength(8);
    }

    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "instatus", connectionMethodKey: INSTATUS_METHOD, url: "https://evil.example.com" },
    })).toBeUndefined();

    const expectedRisk: Record<string, "read" | "write"> = {
      instatus_list_pages: "read",
      instatus_list_components: "read",
      instatus_list_incidents: "read",
      instatus_get_incident: "read",
      instatus_list_maintenances: "read",
      instatus_create_incident: "write",
      instatus_add_incident_update: "write",
      instatus_update_component_status: "write",
    };
    for (const tool of INSTATUS_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(instatusRisk(tool.name)).toBe(expectedRisk[tool.name]);
      expect(isCurrentInstatusCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, instatusRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: instatusRisk(tool.name),
      })).toBe(true);
    }
    expect(instatusRisk("instatus_unknown")).toBe("destructive");
  });

  it("exercises probe and all 8 tools with exact URLs, query params, projections, and secret redaction", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = instatusClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      const method = init.method ?? "GET";
      calls.push({ url, method, auth: h.get("Authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });

      if (url.startsWith(`${INSTATUS_API_URL}/v2/pages`)) {
        return jsonResponse([{ id: "page1234", name: `Sandbox ${SECRET}`, subdomain: "paperclip-sandbox", pageType: "PUBLIC", status: "UP" }]);
      }
      if (url === `${INSTATUS_API_URL}/v1/page1234/components` && method === "GET") {
        return jsonResponse([{ id: "comp1234", name: "Website", status: "OPERATIONAL", uniqueEmail: "secret@instatus.com" }]);
      }
      if (url === `${INSTATUS_API_URL}/v1/page1234/components/comp1234` && method === "PUT") {
        return jsonResponse({ id: "comp1234", name: "Website", status: "DEGRADEDPERFORMANCE" });
      }
      if (url === `${INSTATUS_API_URL}/v1/page1234/incidents/inc1234/incident-updates` && method === "POST") {
        return jsonResponse({ id: "upd1234", message: "Monitoring fix", status: "MONITORING", notify: false });
      }
      if (url === `${INSTATUS_API_URL}/v1/page1234/incidents/inc1234` && method === "GET") {
        return jsonResponse({
          id: "inc1234",
          name: "API Latency",
          status: "INVESTIGATING",
          components: [{ id: "comp1234", name: "Website", status: "DEGRADEDPERFORMANCE", uniqueEmail: "secret@instatus.com" }],
          updates: [{ id: "upd1", message: "Looking into it", status: "INVESTIGATING" }],
        });
      }
      if (url.startsWith(`${INSTATUS_API_URL}/v1/page1234/incidents`) && method === "GET") {
        return jsonResponse([{
          id: "inc1234",
          name: "API Latency",
          status: "INVESTIGATING",
          components: [{ id: "comp1234", name: "Website", status: "DEGRADEDPERFORMANCE", uniqueEmail: "secret@instatus.com" }],
        }]);
      }
      if (url === `${INSTATUS_API_URL}/v1/page1234/incidents` && method === "POST") {
        return jsonResponse({ id: "inc5678", name: "Outage", status: "INVESTIGATING" });
      }
      if (url.startsWith(`${INSTATUS_API_URL}/v1/page1234/maintenances`)) {
        return jsonResponse([{ id: "mnt1234", name: "DB Upgrade", status: "NOTSTARTEDYET", duration: "30" }]);
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const probed = await client.probe() as { pages: Array<{ name: string }> };
    expect(probed.pages[0]?.name).not.toContain(SECRET);
    expect(probed.pages[0]?.name).toContain("[REDACTED]");

    expect(await client.invoke("instatus_list_pages", { page: 2, perPage: 10 })).toMatchObject({ pages: [{ id: "page1234" }] });
    const comps = await client.invoke("instatus_list_components", { pageId: "page1234" }) as { components: Array<Record<string, unknown>> };
    expect(comps.components[0]).toMatchObject({ id: "comp1234", status: "OPERATIONAL" });
    expect(comps.components[0]).not.toHaveProperty("uniqueEmail");

    const incList = await client.invoke("instatus_list_incidents", { pageId: "page1234", page: 1, perPage: 5 }) as { incidents: Array<{ components: Array<Record<string, unknown>> }> };
    expect(incList.incidents[0]).toMatchObject({ id: "inc1234", components: [{ id: "comp1234", name: "Website", status: "DEGRADEDPERFORMANCE" }] });
    expect(incList.incidents[0]?.components[0]).not.toHaveProperty("uniqueEmail");

    const incDetail = await client.invoke("instatus_get_incident", { pageId: "page1234", incidentId: "inc1234" }) as { components: Array<Record<string, unknown>> };
    expect(incDetail).toMatchObject({ id: "inc1234", components: [{ id: "comp1234", name: "Website", status: "DEGRADEDPERFORMANCE" }], updates: [{ id: "upd1" }] });
    expect(incDetail.components[0]).not.toHaveProperty("uniqueEmail");

    expect(await client.invoke("instatus_list_maintenances", { pageId: "page1234", page: 1, perPage: 5 })).toMatchObject({ maintenances: [{ id: "mnt1234" }] });
    expect(await client.invoke("instatus_create_incident", {
      pageId: "page1234",
      name: "Outage",
      message: "Investigating",
      status: "INVESTIGATING",
      components: ["comp1234"],
      componentStatus: "MAJOROUTAGE",
    })).toMatchObject({ id: "inc5678" });
    expect(await client.invoke("instatus_create_incident", {
      pageId: "page1234",
      name: "Resolved Notice",
      message: "Postmortem",
      status: "RESOLVED",
      components: ["comp1234"],
    })).toMatchObject({ id: "inc5678" });
    expect(await client.invoke("instatus_add_incident_update", {
      pageId: "page1234",
      incidentId: "inc1234",
      message: "Monitoring fix",
      status: "MONITORING",
    })).toMatchObject({ id: "upd1234" });
    expect(await client.invoke("instatus_update_component_status", {
      pageId: "page1234",
      componentId: "comp1234",
      status: "DEGRADEDPERFORMANCE",
    })).toMatchObject({ id: "comp1234", status: "DEGRADEDPERFORMANCE" });

    expect(calls).toHaveLength(10);
    for (const c of calls) {
      expect(c.auth).toBe(`Bearer ${SECRET}`);
    }
    expect(calls[1]?.url).toBe(`${INSTATUS_API_URL}/v2/pages?page=2&per_page=10`);
    expect(calls[3]?.url).toBe(`${INSTATUS_API_URL}/v1/page1234/incidents?page=1&per_page=5`);
    expect(calls[5]?.url).toBe(`${INSTATUS_API_URL}/v1/page1234/maintenances?page=1&per_page=5`);
    expect(calls[6]).toMatchObject({
      url: `${INSTATUS_API_URL}/v1/page1234/incidents`,
      method: "POST",
      body: { name: "Outage", message: "Investigating", status: "INVESTIGATING", notify: false, components: ["comp1234"], statuses: [{ id: "comp1234", status: "MAJOROUTAGE" }] },
    });
    expect(calls[7]).toMatchObject({
      url: `${INSTATUS_API_URL}/v1/page1234/incidents`,
      method: "POST",
      body: { name: "Resolved Notice", message: "Postmortem", status: "RESOLVED", notify: false, components: ["comp1234"] },
    });
    expect(calls[7]?.body).not.toHaveProperty("statuses");
  });

  it("rejects invalid inputs with 0 upstream calls, invalid list items, HTTP errors, unconfirmed writes, 4 MiB cap, and write timeout", async () => {
    expect(() => instatusClient({}, async () => jsonResponse([]))).toThrow(/Reconnect Instatus/);

    let upstreamCalls = 0;
    const client = instatusClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({ error: "Unauthorized" }, 401);
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["instatus_list_pages", { extra: 1 }],
      ["instatus_list_components", { pageId: "../evil" }],
      ["instatus_list_incidents", { pageId: "page1234", perPage: 999 }],
      ["instatus_get_incident", { pageId: "page1234", incidentId: "../bad" }],
      ["instatus_list_maintenances", { pageId: "page1234", extra: true }],
      ["instatus_create_incident", { pageId: "page1234", name: "x", message: "y", status: "INVESTIGATING", components: [] }],
      ["instatus_add_incident_update", { pageId: "page1234", incidentId: "inc1234", message: "", status: "RESOLVED" }],
      ["instatus_update_component_status", { pageId: "page1234", componentId: "comp1234", status: "INVALID" }],
    ];
    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({ status: 422 });
    }
    expect(upstreamCalls).toBe(0);
    await expect(client.probe()).rejects.toMatchObject({ status: 401 });

    const invalidList = instatusClient(AUTH_HEADERS, async () => jsonResponse([null], 200));
    await expect(invalidList.invoke("instatus_list_pages", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "instatus_invalid_response" },
    });

    const unconfirmedWrite = instatusClient(AUTH_HEADERS, async () => jsonResponse({ ok: true }, 200));
    await expect(unconfirmedWrite.invoke("instatus_add_incident_update", {
      pageId: "page1234",
      incidentId: "inc1234",
      message: "Fixed",
      status: "RESOLVED",
    })).rejects.toMatchObject({ status: 502, details: { code: "instatus_outcome_unknown" } });

    const oversized = instatusClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("instatus_list_pages", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "instatus_output_limit" },
    });

    const controller = new AbortController();
    const writeTimeout = instatusClient(
      AUTH_HEADERS,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          controller.abort();
        }),
      controller.signal,
    );
    await expect(writeTimeout.invoke("instatus_add_incident_update", {
      pageId: "page1234",
      incidentId: "inc1234",
      message: "Fixed",
      status: "RESOLVED",
    })).rejects.toMatchObject({ status: 504, details: { code: "instatus_outcome_unknown" } });
  });
});
