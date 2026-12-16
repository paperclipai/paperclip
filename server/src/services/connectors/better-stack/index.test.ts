import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  BETTER_STACK_API_URL,
  BETTER_STACK_METHOD,
  BETTER_STACK_TOOLS,
  betterStackClient,
  betterStackRisk,
  isBetterStackConnection,
  isCurrentBetterStackCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("Better Stack REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "better-stack", connectionMethodKey: BETTER_STACK_METHOD, url: BETTER_STACK_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "better-stack", connectionMethodKey: BETTER_STACK_METHOD, url: `${BETTER_STACK_API_URL}/` },
    };
    expect(isBetterStackConnection(conn)).toBe(true);
    expect(isBetterStackConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("better-stack");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "better-stack" } })).toBeUndefined();
    expect(
      isBetterStackConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "better-stack", connectionMethodKey: "oauth", url: BETTER_STACK_API_URL },
      }),
    ).toBe(false);

    expect(BETTER_STACK_TOOLS).toHaveLength(8);
    expect(BETTER_STACK_TOOLS.filter((t) => betterStackRisk(t.name) === "read")).toHaveLength(6);
    expect(BETTER_STACK_TOOLS.filter((t) => betterStackRisk(t.name) === "write").map((t) => t.name)).toEqual([
      "better_stack_acknowledge_incident",
      "better_stack_resolve_incident",
    ]);

    for (const tool of BETTER_STACK_TOOLS) {
      const risk = betterStackRisk(tool.name);
      expect(
        isCurrentBetterStackCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentBetterStackCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(betterStackRisk("better_stack_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 8 tools with exact URLs, query params, methods, bodies, and Bearer auth", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.includes("/monitors/5412093/sla")) return jsonResponse({ data: { id: "5412093", type: "monitor_sla", attributes: { availability: 100 } } });
      if (url.endsWith("/monitors/5412093")) return jsonResponse({ data: { id: "5412093", type: "monitor", attributes: { status: "up" } } });
      if (url.includes("/monitors?")) return jsonResponse({ data: [{ id: "5412093", type: "monitor" }], pagination: { first: null } });
      if (url.endsWith("/incidents/1067285204/acknowledge")) return jsonResponse({ data: { id: "1067285204", type: "incident" } });
      if (url.endsWith("/incidents/1067285204/resolve")) return jsonResponse({ data: { id: "1067285204", type: "incident" } });
      if (url.endsWith("/incidents/1067285204")) return jsonResponse({ data: { id: "1067285204", type: "incident" } });
      if (url.includes("/incidents?")) return jsonResponse({ data: [{ id: "1067285204", type: "incident" }] });
      if (url.includes("/status-pages?")) return jsonResponse({ data: [{ id: "99", type: "status_page" }] });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = betterStackClient({ Authorization: "Bearer bs-secret-token" }, request);
    await expect(client.probe()).resolves.toEqual({ status: "ok", monitorSampleCount: 1 });
    await expect(
      client.invoke("better_stack_list_monitors", { url: "paperclip.ing", pronounceableName: "paperclip", page: 2, perPage: 10 }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("better_stack_get_monitor", { monitorId: "5412093" })).resolves.toMatchObject({ id: "5412093" });
    await expect(
      client.invoke("better_stack_get_monitor_sla", { monitorId: "5412093", from: "2026-12-01", to: "2026-12-13" }),
    ).resolves.toMatchObject({ id: "5412093" });
    await expect(
      client.invoke("better_stack_list_incidents", { from: "2026-12-01", resolved: false, acknowledged: true, page: 1, perPage: 5 }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("better_stack_get_incident", { incidentId: "1067285204" })).resolves.toMatchObject({ id: "1067285204" });
    await expect(client.invoke("better_stack_list_status_pages", { page: 1, perPage: 20 })).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("better_stack_acknowledge_incident", { incidentId: "1067285204", acknowledgedBy: "oncall@example.com" }),
    ).resolves.toMatchObject({ id: "1067285204" });
    await expect(
      client.invoke("better_stack_resolve_incident", { incidentId: "1067285204", resolvedBy: "oncall@example.com" }),
    ).resolves.toMatchObject({ id: "1067285204" });

    expect(calls).toEqual([
      { url: "https://uptime.betterstack.com/api/v2/monitors?page=1&per_page=1", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/monitors?url=paperclip.ing&pronounceable_name=paperclip&page=2&per_page=10", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/monitors/5412093", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/monitors/5412093/sla?from=2026-12-01&to=2026-12-13", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/incidents?from=2026-12-01&acknowledged=true&resolved=false&page=1&per_page=5", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/incidents/1067285204", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/status-pages?page=1&per_page=20", method: "GET", auth: "Bearer bs-secret-token", body: null },
      { url: "https://uptime.betterstack.com/api/v2/incidents/1067285204/acknowledge", method: "POST", auth: "Bearer bs-secret-token", body: { acknowledged_by: "oncall@example.com" } },
      { url: "https://uptime.betterstack.com/api/v2/incidents/1067285204/resolve", method: "POST", auth: "Bearer bs-secret-token", body: { resolved_by: "oncall@example.com" } },
    ]);
  });

  it("rejects missing credentials, invalid inputs, unknown keys, path traversal, and unknown tools", async () => {
    expect(() => betterStackClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Better Stack/i);
    const client = betterStackClient({ Authorization: "Bearer bs-token" }, async () => jsonResponse({ data: [] }));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["better_stack_list_monitors", { extra: true }],
      ["better_stack_list_monitors", { perPage: 300 }],
      ["better_stack_get_monitor", { monitorId: "../5412093" }],
      ["better_stack_get_monitor_sla", { monitorId: "5412093", from: "not-a-date" }],
      ["better_stack_get_monitor_sla", { monitorId: "5412093", from: "2026-99-99" }],
      ["better_stack_get_monitor_sla", { monitorId: "5412093", from: "2026-02-30" }],
      ["better_stack_get_monitor_sla", { monitorId: "5412093", to: "2026-12-13T99:99:99Z" }],
      ["better_stack_list_incidents", { to: "yesterday" }],
      ["better_stack_list_incidents", { from: "2026-12-13T24:00:00Z" }],
      ["better_stack_list_incidents", { from: "2026-12-13T12:00:00+25:00" }],
      ["better_stack_get_incident", { incidentId: "abc" }],
      ["better_stack_list_status_pages", { page: 0 }],
      ["better_stack_acknowledge_incident", { incidentId: "../123" }],
      ["better_stack_resolve_incident", { incidentId: "" }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 422, details: { code: "better_stack_arguments_invalid" } });
    }
    await expect(client.invoke("better_stack_delete_monitor", { monitorId: "1" })).rejects.toMatchObject({
      status: 404,
      details: { code: "better_stack_tool_not_found" },
    });
  });

  it("handles HTTP errors, incomplete 2xx writes, redaction, 4 MiB limit, and timeouts", async () => {
    const secret = "bs-ultra-secret-888";
    const client401 = betterStackClient({ Authorization: `Bearer ${secret}` }, async () => new Response("unauthorized", { status: 401 }));
    await expect(client401.invoke("better_stack_list_monitors", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "better_stack_request_failed" },
    });

    const clientRedaction = betterStackClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: { id: "1", attributes: { note: `leaked ${secret}` } } }),
    );
    const out = await clientRedaction.invoke("better_stack_get_monitor", { monitorId: "1" });
    expect(JSON.stringify(out)).not.toContain(secret);

    const clientBadList = betterStackClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: { not: "array" } }),
    );
    await expect(clientBadList.invoke("better_stack_list_monitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "better_stack_invalid_response" },
    });

    const clientIncompleteWrite = betterStackClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: {} }),
    );
    await expect(
      clientIncompleteWrite.invoke("better_stack_acknowledge_incident", { incidentId: "1067285204" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "better_stack_outcome_unknown" },
    });

    const overLimit = betterStackClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("better_stack_list_monitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "better_stack_output_limit" },
    });

    const expired = betterStackClient({ Authorization: `Bearer ${secret}` }, async () => jsonResponse({ data: [] }), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("better_stack_list_monitors", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "better_stack_deadline_exceeded" },
    });
  });
});
