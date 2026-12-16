import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  UPTIMEROBOT_API_URL,
  UPTIMEROBOT_METHOD,
  UPTIMEROBOT_TOOLS,
  isCurrentUptimerobotCatalogEntry,
  isUptimerobotConnection,
  uptimerobotClient,
  uptimerobotRisk,
  type UptimerobotRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer u4027517-testkey999" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("UptimeRobot REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "uptimerobot", connectionMethodKey: UPTIMEROBOT_METHOD, url: UPTIMEROBOT_API_URL },
    };
    expect(isUptimerobotConnection(conn)).toBe(true);
    expect(isUptimerobotConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isUptimerobotConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "uptimerobot",
          connectionMethodKey: UPTIMEROBOT_METHOD,
          url: "https://evil.example/v2",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("uptimerobot");
    expect(registered?.tools).toHaveLength(7);
    expect(UPTIMEROBOT_TOOLS.map((t) => t.name)).toEqual([
      "uptimerobot_get_account_details",
      "uptimerobot_list_monitors",
      "uptimerobot_list_alert_contacts",
      "uptimerobot_list_status_pages",
      "uptimerobot_create_monitor",
      "uptimerobot_edit_monitor",
      "uptimerobot_delete_monitor",
    ]);
    const expectedRisks: Record<string, "read" | "write" | "destructive"> = {
      uptimerobot_get_account_details: "read",
      uptimerobot_list_monitors: "read",
      uptimerobot_list_alert_contacts: "read",
      uptimerobot_list_status_pages: "read",
      uptimerobot_create_monitor: "write",
      uptimerobot_edit_monitor: "write",
      uptimerobot_delete_monitor: "destructive",
    };
    for (const tool of UPTIMEROBOT_TOOLS) {
      const riskLevel = expectedRisks[tool.name]!;
      expect(uptimerobotRisk(tool.name)).toBe(riskLevel);
      expect(
        isCurrentUptimerobotCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(uptimerobotRisk("uptimerobot_unknown")).toBe("write");
    expect(
      isCurrentUptimerobotCatalogEntry({
        toolName: "uptimerobot_get_account_details",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 7 tools with exact POST URLs, body api_key, no Authorization header, and decoded JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: Record<string, unknown> }> = [];
    const mockReq: UptimerobotRequest = async (url, init) => {
      const h = new Headers(init.headers);
      const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      captured.push({ url, method: init.method ?? "GET", auth: h.get("authorization"), body });

      if (url.endsWith("/getAccountDetails")) {
        return jsonResponse({
          stat: "ok",
          account: { user_id: 4027517, email: "dotta@paperclip.ing", monitor_limit: 50, up_monitors: 1, total_monitors_count: 1 },
        });
      }
      if (url.endsWith("/getMonitors")) {
        return jsonResponse({
          stat: "ok",
          pagination: { offset: 0, limit: 5, total: 1 },
          monitors: [{ id: 805009837, friendly_name: "example.com", url: "https://example.com", status: 2, http_password: "secret" }],
        });
      }
      if (url.endsWith("/getAlertContacts")) {
        return jsonResponse({ stat: "ok", total: 1, alert_contacts: [{ id: "9149081", type: 2, status: 1 }] });
      }
      if (url.endsWith("/getPSPs")) {
        return jsonResponse({ stat: "ok", pagination: { offset: 0, limit: 50, total: 0 }, psps: [] });
      }
      if (url.endsWith("/newMonitor")) {
        return jsonResponse({ stat: "ok", monitor: { id: 805009999, status: 1 } });
      }
      if (url.endsWith("/editMonitor")) {
        return jsonResponse({ stat: "ok", monitor: { id: 805009837 } });
      }
      if (url.endsWith("/deleteMonitor")) {
        return jsonResponse({ stat: "ok", monitor: { id: 805009999 } });
      }
      return jsonResponse({ stat: "fail", error: { message: "unexpected" } }, 404);
    };

    const client = uptimerobotClient(HEADERS, mockReq);

    expect(await client.probe()).toMatchObject({ ok: true, account: { userId: 4027517, upMonitors: 1 } });
    expect(await client.invoke("uptimerobot_get_account_details", {})).toMatchObject({ ok: true });
    const listRes = (await client.invoke("uptimerobot_list_monitors", {
      monitorIds: [805009837],
      statuses: [2],
      limit: 5,
      offset: 0,
    })) as { count: number; monitors: Array<Record<string, unknown>> };
    expect(listRes.count).toBe(1);
    expect(listRes.monitors[0]).not.toHaveProperty("http_password");
    expect(await client.invoke("uptimerobot_list_alert_contacts", { limit: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("uptimerobot_list_status_pages", { limit: 10 })).toMatchObject({ count: 0 });
    expect(
      await client.invoke("uptimerobot_create_monitor", {
        friendlyName: "API Health",
        url: "https://example.com/health",
        type: 1,
        interval: 300,
      }),
    ).toEqual({ monitor: { id: 805009999, status: 1 } });
    expect(await client.invoke("uptimerobot_edit_monitor", { id: 805009837, status: 0 })).toEqual({
      monitor: { id: 805009837 },
    });
    expect(await client.invoke("uptimerobot_delete_monitor", { id: 805009999 })).toEqual({
      monitor: { id: 805009999 },
    });

    expect(captured).toHaveLength(8);
    for (const req of captured) {
      expect(req.method).toBe("POST");
      expect(req.auth).toBeNull();
      expect(req.body.api_key).toBe("u4027517-testkey999");
      expect(req.body.format).toBe("json");
    }
    expect(captured[0]!.url).toBe(`${UPTIMEROBOT_API_URL}/getAccountDetails`);
    expect(captured[2]).toMatchObject({
      url: `${UPTIMEROBOT_API_URL}/getMonitors`,
      body: { monitors: "805009837", statuses: "2", limit: 5, offset: 0 },
    });
    expect(captured[5]).toMatchObject({
      url: `${UPTIMEROBOT_API_URL}/newMonitor`,
      body: { friendly_name: "API Health", url: "https://example.com/health", type: 1, interval: 300 },
    });
    expect(captured[6]).toMatchObject({
      url: `${UPTIMEROBOT_API_URL}/editMonitor`,
      body: { id: 805009837, status: 0 },
    });
    expect(captured[7]).toMatchObject({
      url: `${UPTIMEROBOT_API_URL}/deleteMonitor`,
      body: { id: 805009999 },
    });
  });

  it("rejects missing credentials and invalid arguments with zero upstream requests", async () => {
    let calls = 0;
    const noop: UptimerobotRequest = async () => {
      calls += 1;
      return jsonResponse({ stat: "ok" });
    };

    expect(() => uptimerobotClient({}, noop)).toThrow(/Reconnect UptimeRobot/);
    expect(() => uptimerobotClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect UptimeRobot/);

    const client = uptimerobotClient(HEADERS, noop);
    await expect(client.invoke("uptimerobot_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(
      client.invoke("uptimerobot_create_monitor", { friendlyName: "Bad", url: "ftp://example.com" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("uptimerobot_create_monitor", { friendlyName: "Bad Type", url: "https://example.com", type: 2 }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("uptimerobot_edit_monitor", { id: 805009837 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("uptimerobot_delete_monitor", { id: -5 })).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, stat fail envelopes, redaction, incomplete 2xx writes, 4 MiB limit, and mid-flight abort", async () => {
    const badKey = uptimerobotClient(HEADERS, async () =>
      jsonResponse({ stat: "fail", error: { type: "invalid_parameter", message: "api_key not found: u4027517-testkey999" } }),
    );
    await expect(badKey.probe()).rejects.toMatchObject({ status: 401, details: { code: "uptimerobot_unauthorized" } });

    const rateLimited = uptimerobotClient(HEADERS, async () => jsonResponse({ stat: "fail" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429, details: { code: "uptimerobot_rate_limited" } });

    const leaky = uptimerobotClient(HEADERS, async () =>
      jsonResponse({
        stat: "ok",
        monitors: [{ id: 1, friendly_name: "echo u4027517-testkey999 here", url: "https://example.com" }],
      }),
    );
    const sanitized = await leaky.invoke("uptimerobot_list_monitors", {});
    expect(JSON.stringify(sanitized)).not.toContain("u4027517-testkey999");

    for (const badWrite of [
      () => jsonResponse(null, 200),
      () => jsonResponse([], 200),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ stat: "ok", monitor: {} }, 200),
    ]) {
      const client = uptimerobotClient(HEADERS, async () => badWrite());
      await expect(
        client.invoke("uptimerobot_create_monitor", { friendlyName: "Test", url: "https://example.com" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "uptimerobot_outcome_unknown" } });
    }

    const oversized = uptimerobotClient(
      HEADERS,
      async () =>
        new Response("x".repeat(4 * 1024 * 1024 + 64), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "uptimerobot_output_limit" },
    });

    const ac = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const midFlight = uptimerobotClient(
      HEADERS,
      async (_url, init) => {
        dispatched = true;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          });
          setTimeout(() => ac.abort(), 5);
        });
      },
      ac.signal,
    );
    await expect(midFlight.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "uptimerobot_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
