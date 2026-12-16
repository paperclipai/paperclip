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

  it("invokes all 12 Datadog tools with exact URLs, HTTP methods, and JSON request bodies", async () => {
    const calls: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
    const req = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        headers,
      });
      if (url.startsWith("https://api.datadoghq.eu/api/v1/validate")) return jsonResponse({ valid: true });
      if (url === "https://api.datadoghq.eu/api/v1/dashboard/5n3-dtq-zqi") return jsonResponse({ id: "5n3-dtq-zqi", title: "Paperclip Test Dashboard", widgets: [] });
      if (url.startsWith("https://api.datadoghq.eu/api/v1/dashboard?")) return jsonResponse({ dashboards: [{ id: "5n3-dtq-zqi", title: "Paperclip Test Dashboard", layout_type: "ordered" }] });
      if (url === "https://api.datadoghq.eu/api/v1/monitor/42/mute") return jsonResponse({ id: 42, name: "CPU high", options: { silenced: { "env:staging": 1700007200 } } });
      if (url === "https://api.datadoghq.eu/api/v1/monitor/42") return jsonResponse({ id: 42, name: "CPU high", overall_state: "OK" });
      if (url === "https://api.datadoghq.eu/api/v1/monitor" && init.method === "POST") return jsonResponse({ id: 99, name: "New Monitor", type: "metric alert" });
      if (url.startsWith("https://api.datadoghq.eu/api/v1/monitor?")) return jsonResponse([{ id: 42, name: "CPU high", overall_state: "OK" }]);
      if (url.startsWith("https://api.datadoghq.eu/api/v1/query?")) return jsonResponse({ status: "ok", query: "avg:system.cpu.user{*}", series: [] });
      if (url === "https://api.datadoghq.eu/api/v1/events" && init.method === "POST") return jsonResponse({ status: "ok", event: { id: 101, title: "Deploy" } });
      if (url.startsWith("https://api.datadoghq.eu/api/v1/events?")) return jsonResponse({ events: [{ id: 100, title: "Boot" }] });
      if (url === "https://api.datadoghq.eu/api/v2/logs/events/search") return jsonResponse({ data: [{ id: "log-1", attributes: { message: "hello" } }], meta: { status: "done" } });
      if (url.startsWith("https://api.datadoghq.eu/api/v1/hosts?")) return jsonResponse({ host_list: [{ name: "web-1" }], total_returned: 1, total_matching: 1 });
      return jsonResponse({}, 404);
    });

    const client = datadogClient(AUTH_HEADERS, req, "datadoghq.eu");
    expect(await client.invoke("datadog_validate", {})).toEqual({ valid: true, site: "https://api.datadoghq.eu" });
    expect(await client.invoke("datadog_list_dashboards", { count: 10, filterShared: false })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_get_dashboard", { dashboardId: "5n3-dtq-zqi" })).toMatchObject({ id: "5n3-dtq-zqi" });
    expect(await client.invoke("datadog_list_monitors", { name: "CPU", pageSize: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_get_monitor", { monitorId: 42 })).toMatchObject({ id: 42 });
    expect(await client.invoke("datadog_create_monitor", { name: "New Monitor", type: "metric alert", query: "avg(last_5m):avg:system.cpu.user{*} > 90", priority: 2 })).toMatchObject({ id: 99 });
    expect(await client.invoke("datadog_mute_monitor", { monitorId: 42, scope: "env:staging", end: 1700007200 })).toMatchObject({ id: 42 });
    expect(await client.invoke("datadog_query_metrics", { query: "avg:system.cpu.user{*}", from: 1700000000, to: 1700003600 })).toMatchObject({ status: "ok" });
    expect(await client.invoke("datadog_list_events", { start: 1700000000, end: 1700003600, priority: "normal" })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_create_event", { title: "Deploy", text: "v1.0 deployed", alertType: "success", tags: ["env:prod"] })).toMatchObject({ status: "ok" });
    expect(await client.invoke("datadog_search_logs", { query: "status:error", from: "now-15m", to: "now", limit: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("datadog_list_hosts", { filter: "web", count: 5 })).toMatchObject({ total_returned: 1 });

    expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://api.datadoghq.eu/api/v1/validate", method: "GET", body: undefined },
      { url: "https://api.datadoghq.eu/api/v1/dashboard?count=10&start=0&filter_shared=false", method: "GET", body: undefined },
      { url: "https://api.datadoghq.eu/api/v1/dashboard/5n3-dtq-zqi", method: "GET", body: undefined },
      { url: "https://api.datadoghq.eu/api/v1/monitor?page=0&page_size=10&name=CPU", method: "GET", body: undefined },
      { url: "https://api.datadoghq.eu/api/v1/monitor/42", method: "GET", body: undefined },
      {
        url: "https://api.datadoghq.eu/api/v1/monitor",
        method: "POST",
        body: { name: "New Monitor", type: "metric alert", query: "avg(last_5m):avg:system.cpu.user{*} > 90", priority: 2 },
      },
      {
        url: "https://api.datadoghq.eu/api/v1/monitor/42/mute",
        method: "POST",
        body: { scope: "env:staging", end: 1700007200 },
      },
      { url: "https://api.datadoghq.eu/api/v1/query?query=avg%3Asystem.cpu.user%7B*%7D&from=1700000000&to=1700003600", method: "GET", body: undefined },
      { url: "https://api.datadoghq.eu/api/v1/events?start=1700000000&end=1700003600&priority=normal", method: "GET", body: undefined },
      {
        url: "https://api.datadoghq.eu/api/v1/events",
        method: "POST",
        body: { title: "Deploy", text: "v1.0 deployed", alert_type: "success", priority: "normal", tags: ["env:prod"] },
      },
      {
        url: "https://api.datadoghq.eu/api/v2/logs/events/search",
        method: "POST",
        body: { filter: { query: "status:error", from: "now-15m", to: "now" }, sort: "-timestamp", page: { limit: 10 } },
      },
      { url: "https://api.datadoghq.eu/api/v1/hosts?count=5&start=0&filter=web", method: "GET", body: undefined },
    ]);
    for (const call of calls) {
      expect(call.headers["x-paperclip-datadog-read-post"]).toBeUndefined();
      expect(call.headers["DD-API-KEY"]).toBe(API_KEY);
      expect(call.headers["DD-APPLICATION-KEY"]).toBe(APP_KEY);
    }
  });

  it("redacts individual apiKey and appKey values in returned values and object keys", async () => {
    const req = vi.fn().mockResolvedValue(jsonResponse({
      data: [
        {
          id: "log-1",
          [`key_${API_KEY}`]: `leaked api=${API_KEY}`,
          attributes: { message: `leaked app=${APP_KEY} and both=${API_KEY}:${APP_KEY}` },
        },
      ],
      meta: { status: "done" },
    }));
    const client = datadogClient(AUTH_HEADERS, req);
    const result = await client.invoke("datadog_search_logs", { query: "*" });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toContain(APP_KEY);
    expect(serialized).toContain("[REDACTED]");
  });

  it("preserves 4 MiB output-limit error on read-only POST datadog_search_logs", async () => {
    const oversized = new Response("x".repeat(4 * 1024 * 1024 + 128), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const reqBig = vi.fn().mockResolvedValue(oversized);
    await expect(datadogClient(AUTH_HEADERS, reqBig).invoke("datadog_search_logs", { query: "*" })).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("exceeded 4 MiB"),
    });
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
