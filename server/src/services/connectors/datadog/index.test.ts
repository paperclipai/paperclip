import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  DATADOG_API_URL,
  DATADOG_METHOD,
  DATADOG_TOOLS,
  datadogClient,
  datadogRisk,
  isCurrentDatadogCatalogEntry,
  isDatadogConnection,
} from "./index.js";

const API_KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
const APP_KEY = "f1e2d3c4b5a6f1e2d3c4b5a6f1e2d3c4b5a6f1e2";
const AUTH_HEADERS = { Authorization: `Bearer ${API_KEY}:${APP_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Datadog REST connector", () => {
  it("registers in restConnectorFor and matches valid Datadog connections only", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "datadog",
        connectionMethodKey: DATADOG_METHOD,
        url: DATADOG_API_URL,
      },
    };
    expect(isDatadogConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("datadog");
    expect(isDatadogConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "datadog", connectionMethodKey: DATADOG_METHOD, url: "https://api.datadoghq.eu" },
    })).toBe(true);
    expect(isDatadogConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "datadog", connectionMethodKey: DATADOG_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isDatadogConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "datadog", connectionMethodKey: DATADOG_METHOD, url: DATADOG_API_URL },
    })).toBe(false);
  });

  it("classifies risks and validates catalog entry currency", () => {
    expect(DATADOG_TOOLS).toHaveLength(12);
    expect(datadogRisk("datadog_validate")).toBe("read");
    expect(datadogRisk("datadog_list_dashboards")).toBe("read");
    expect(datadogRisk("datadog_get_dashboard")).toBe("read");
    expect(datadogRisk("datadog_list_monitors")).toBe("read");
    expect(datadogRisk("datadog_get_monitor")).toBe("read");
    expect(datadogRisk("datadog_query_metrics")).toBe("read");
    expect(datadogRisk("datadog_list_events")).toBe("read");
    expect(datadogRisk("datadog_search_logs")).toBe("read");
    expect(datadogRisk("datadog_list_hosts")).toBe("read");
    expect(datadogRisk("datadog_create_monitor")).toBe("write");
    expect(datadogRisk("datadog_mute_monitor")).toBe("write");
    expect(datadogRisk("datadog_create_event")).toBe("write");
    expect(datadogRisk("unknown_tool")).toBe("destructive");
    expect(isCurrentDatadogCatalogEntry({
      toolName: "datadog_validate",
      versionHash: "wrong",
      schemaHash: "wrong",
      riskLevel: "read",
    })).toBe(false);
  });

  it("rejects malformed credentials and unsupported sites", () => {
    const req = vi.fn();
    expect(() => datadogClient({}, req)).toThrow();
    expect(() => datadogClient({ Authorization: "Bearer onlyapikeywithoutcolon" }, req)).toThrow(/<DD_API_KEY>:<DD_APPLICATION_KEY>/);
    expect(() => datadogClient({ Authorization: "Bearer a:b:c" }, req)).toThrow(/<DD_API_KEY>:<DD_APPLICATION_KEY>/);
    expect(() => datadogClient({ Authorization: "Bearer short:short" }, req)).toThrow(/valid alphanumeric/);
    expect(() => datadogClient(AUTH_HEADERS, req, "evil.example.com")).toThrow(/Unsupported Datadog site/);
  });

  it("probes /api/v1/validate with DD-API-KEY and DD-APPLICATION-KEY headers and strips Authorization", async () => {
    const req = vi.fn().mockResolvedValue(jsonResponse({ valid: true }));
    const client = datadogClient(AUTH_HEADERS, req);
    const result = await client.probe();
    expect(result).toEqual({ valid: true, site: "https://api.datadoghq.com" });
    expect(req).toHaveBeenCalledTimes(1);
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe("https://api.datadoghq.com/api/v1/validate");
    const hdrs = init.headers as Record<string, string>;
    expect(hdrs["DD-API-KEY"]).toBe(API_KEY);
    expect(hdrs["DD-APPLICATION-KEY"]).toBe(APP_KEY);
    expect(hdrs.Authorization).toBeUndefined();
  });

  it("invokes all 12 Datadog tools against exact URLs and methods", async () => {
    const req = vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("/api/v1/validate")) return jsonResponse({ valid: true });
      if (url.includes("/api/v1/dashboard/5n3-dtq-zqi")) return jsonResponse({ id: "5n3-dtq-zqi", title: "Paperclip Test Dashboard", widgets: [] });
      if (url.includes("/api/v1/dashboard")) return jsonResponse({ dashboards: [{ id: "5n3-dtq-zqi", title: "Paperclip Test Dashboard", layout_type: "ordered" }] });
      if (url.includes("/api/v1/monitor/42/mute")) return jsonResponse({ id: 42, name: "CPU high", options: { silenced: { "*": null } } });
      if (url.includes("/api/v1/monitor/42")) return jsonResponse({ id: 42, name: "CPU high", overall_state: "OK" });
      if (url.includes("/api/v1/monitor") && init.method === "POST") return jsonResponse({ id: 99, name: "New Monitor", type: "metric alert" });
      if (url.includes("/api/v1/monitor")) return jsonResponse([{ id: 42, name: "CPU high", overall_state: "OK" }]);
      if (url.includes("/api/v1/query")) return jsonResponse({ status: "ok", query: "avg:system.cpu.user{*}", series: [] });
      if (url.includes("/api/v1/events") && init.method === "POST") return jsonResponse({ status: "ok", event: { id: 101, title: "Deploy" } });
      if (url.includes("/api/v1/events")) return jsonResponse({ events: [{ id: 100, title: "Boot" }] });
      if (url.includes("/api/v2/logs/events/search")) return jsonResponse({ data: [{ id: "log-1", attributes: { message: "hello" } }], meta: { status: "done" } });
      if (url.includes("/api/v1/hosts")) return jsonResponse({ host_list: [{ name: "web-1" }], total_returned: 1, total_matching: 1 });
      return jsonResponse({}, 404);
    });

    const client = datadogClient(AUTH_HEADERS, req, "datadoghq.eu");
    expect(await client.invoke("datadog_validate", {})).toEqual({ valid: true, site: "https://api.datadoghq.eu" });
    expect(await client.invoke("datadog_list_dashboards", { count: 10, filterShared: false })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_get_dashboard", { dashboardId: "5n3-dtq-zqi" })).toMatchObject({ id: "5n3-dtq-zqi" });
    expect(await client.invoke("datadog_list_monitors", { name: "CPU", pageSize: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_get_monitor", { monitorId: 42 })).toMatchObject({ id: 42 });
    expect(await client.invoke("datadog_create_monitor", { name: "New Monitor", type: "metric alert", query: "avg(last_5m):avg:system.cpu.user{*} > 90" })).toMatchObject({ id: 99 });
    expect(await client.invoke("datadog_mute_monitor", { monitorId: 42, scope: "env:staging" })).toMatchObject({ id: 42 });
    expect(await client.invoke("datadog_query_metrics", { query: "avg:system.cpu.user{*}", from: 1700000000, to: 1700003600 })).toMatchObject({ status: "ok" });
    expect(await client.invoke("datadog_list_events", { start: 1700000000, end: 1700003600, priority: "normal" })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_create_event", { title: "Deploy", text: "v1.0 deployed", alertType: "success", tags: ["env:prod"] })).toMatchObject({ status: "ok" });
    expect(await client.invoke("datadog_search_logs", { query: "status:error", from: "now-15m", to: "now", limit: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_list_hosts", { filter: "web", count: 5 })).toMatchObject({ total_returned: 1 });
    expect(req.mock.calls.every(([url]) => String(url).startsWith("https://api.datadoghq.eu/"))).toBe(true);
  });

  it("rejects invalid arguments, path traversal, unknown tools, HTTP errors, and >4 MiB responses", async () => {
    const req = vi.fn().mockResolvedValue(jsonResponse({ errors: ["Unauthorized"] }, 401));
    const client = datadogClient(AUTH_HEADERS, req);
    await expect(client.invoke("datadog_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("datadog_get_dashboard", { dashboardId: "../etc/passwd" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("datadog_validate", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("datadog_validate", {})).rejects.toMatchObject({ status: 401 });

    const req429 = vi.fn().mockResolvedValue(jsonResponse({ errors: ["Too many requests"] }, 429));
    await expect(datadogClient(AUTH_HEADERS, req429).invoke("datadog_list_dashboards", {})).rejects.toMatchObject({ status: 429 });

    const oversized = new Response("x".repeat(4 * 1024 * 1024 + 128), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const reqBig = vi.fn().mockResolvedValue(oversized);
    await expect(datadogClient(AUTH_HEADERS, reqBig).invoke("datadog_list_dashboards", {})).rejects.toMatchObject({ status: 502 });
  });
});
