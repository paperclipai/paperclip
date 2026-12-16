import { describe, expect, it } from "vitest";
import {
  GRAFANA_METHOD,
  GRAFANA_TOOLS,
  grafanaClient,
  grafanaRisk,
  isCurrentGrafanaCatalogEntry,
  isGrafanaConnection,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "glsa_test_secret_service_account_token";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };
const STACK_URL = "https://savvykayak3108.grafana.net/api";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("grafana REST connector", () => {
  it("matches only grafana rest_api connections on *.grafana.net/api", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "grafana", connectionMethodKey: GRAFANA_METHOD, url: STACK_URL },
    };
    expect(isGrafanaConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("grafana");
    expect(isGrafanaConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "grafana", connectionMethodKey: GRAFANA_METHOD, url: "https://evil.example/api" },
    })).toBe(false);
    expect(isGrafanaConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "grafana", connectionMethodKey: GRAFANA_METHOD, url: "http://169.254.169.254/api" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes and risk levels for all 10 tools", () => {
    expect(GRAFANA_TOOLS).toHaveLength(10);
    for (const tool of GRAFANA_TOOLS) {
      expect(isCurrentGrafanaCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, grafanaRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: grafanaRisk(tool.name),
      })).toBe(true);
    }
    expect(grafanaRisk("grafana_list_folders")).toBe("read");
    expect(grafanaRisk("grafana_create_folder")).toBe("write");
    expect(grafanaRisk("grafana_unknown")).toBe("destructive");
  });

  it("executes probe and all 10 Grafana tools with exact URLs, Bearer auth, secret stripping, and redaction", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: unknown }> = [];
    const client = grafanaClient(AUTH_HEADERS, async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, auth: headers.Authorization, body });

      if (url.startsWith(`${STACK_URL}/folders`) && method === "GET") {
        return jsonResponse([{ id: 1, uid: "sharedwithme", title: `Shared ${VALID_TOKEN}` }]);
      }
      if (url.startsWith(`${STACK_URL}/search`)) {
        return jsonResponse([{ uid: "dash-1", title: "Overview", type: "dash-db" }]);
      }
      if (url === `${STACK_URL}/dashboards/uid/dash-1`) {
        return jsonResponse({ dashboard: { uid: "dash-1", title: "Overview" }, meta: { folderUid: "sharedwithme" } });
      }
      if (url === `${STACK_URL}/datasources`) {
        return jsonResponse([{
          id: 1,
          uid: "prom-1",
          name: "Prometheus",
          type: "prometheus",
          secureJsonFields: { basicAuthPassword: true },
          password: "must-not-leak-password",
        }]);
      }
      if (url.startsWith(`${STACK_URL}/annotations`) && method === "GET") {
        return jsonResponse([{ id: 10, text: "Deploy v1" }]);
      }
      if (url === `${STACK_URL}/v1/provisioning/alert-rules`) {
        return jsonResponse([{ uid: "rule-1", title: "High CPU" }]);
      }
      if (url === `${STACK_URL}/alertmanager/grafana/api/v2/alerts`) {
        return jsonResponse([{ labels: { alertname: "DiskFull" }, status: { state: "active" } }]);
      }
      if (url === `${STACK_URL}/folders` && method === "POST") {
        return jsonResponse({ id: 2, uid: "qa-folder", title: (body as Record<string, unknown>).title });
      }
      if (url === `${STACK_URL}/annotations` && method === "POST") {
        return jsonResponse({ id: 11, message: "Annotation added" });
      }
      if (url === `${STACK_URL}/dashboards/db` && method === "POST") {
        return jsonResponse({ uid: "dash-2", status: "success" });
      }
      return jsonResponse({}, 404);
    }, STACK_URL);

    const probe = await client.probe() as { folderCount: number; folders: Array<Record<string, unknown>> };
    expect(probe.folderCount).toBe(1);
    expect(String(probe.folders[0]?.title)).not.toContain(VALID_TOKEN);
    expect(calls[0]?.auth).toBe(`Bearer ${VALID_TOKEN}`);

    expect((await client.invoke("grafana_list_folders", { limit: 20, page: 1 }) as { folders: unknown[] }).folders).toHaveLength(1);
    expect((await client.invoke("grafana_search", { query: "Overview", type: "dash-db", tag: ["prod"], limit: 10 }) as { items: unknown[] }).items).toHaveLength(1);
    expect((await client.invoke("grafana_get_dashboard", { uid: "dash-1" }) as { dashboard: { uid: string } }).dashboard.uid).toBe("dash-1");
    const ds = await client.invoke("grafana_list_datasources", {}) as { datasources: Array<Record<string, unknown>> };
    expect(ds.datasources).toHaveLength(1);
    expect(ds.datasources[0]?.password).toBeUndefined();
    expect(ds.datasources[0]?.secureJsonFields).toBeUndefined();

    expect((await client.invoke("grafana_list_annotations", { dashboardUID: "dash-1", tags: ["deploy"], limit: 5 }) as { annotations: unknown[] }).annotations).toHaveLength(1);
    expect((await client.invoke("grafana_list_alert_rules", {}) as { rules: unknown[] }).rules).toHaveLength(1);
    expect((await client.invoke("grafana_list_firing_alerts", {}) as { alerts: unknown[] }).alerts).toHaveLength(1);
    expect((await client.invoke("grafana_create_folder", {
      title: "Paperclip QA",
      uid: "qa-folder",
      parentUid: "sharedwithme",
    }) as { uid: string }).uid).toBe("qa-folder");
    expect((await client.invoke("grafana_create_annotation", {
      text: "Release 1.2",
      dashboardUID: "dash-1",
      panelId: 2,
      time: 1700000000000,
      timeEnd: 1700000060000,
      tags: ["release"],
    }) as { id: number }).id).toBe(11);
    expect((await client.invoke("grafana_save_dashboard", {
      dashboard: { title: "QA Board" },
      folderUid: "qa-folder",
      message: "Initial QA dashboard",
      overwrite: true,
    }) as { uid: string }).uid).toBe("dash-2");

    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      `GET ${STACK_URL}/folders`,
      `GET ${STACK_URL}/folders?limit=20&page=1`,
      `GET ${STACK_URL}/search?query=Overview&type=dash-db&limit=10&tag=prod`,
      `GET ${STACK_URL}/dashboards/uid/dash-1`,
      `GET ${STACK_URL}/datasources`,
      `GET ${STACK_URL}/annotations?dashboardUID=dash-1&limit=5&tags=deploy`,
      `GET ${STACK_URL}/v1/provisioning/alert-rules`,
      `GET ${STACK_URL}/alertmanager/grafana/api/v2/alerts`,
      `POST ${STACK_URL}/folders`,
      `POST ${STACK_URL}/annotations`,
      `POST ${STACK_URL}/dashboards/db`,
    ]);
    expect(calls[8]?.body).toEqual({
      title: "Paperclip QA",
      uid: "qa-folder",
      parentUid: "sharedwithme",
    });
    expect(calls[9]?.body).toEqual({
      text: "Release 1.2",
      dashboardUID: "dash-1",
      panelId: 2,
      time: 1700000000000,
      timeEnd: 1700000060000,
      tags: ["release"],
    });
    expect(calls[10]?.body).toEqual({
      dashboard: { title: "QA Board" },
      folderUid: "qa-folder",
      message: "Initial QA dashboard",
      overwrite: true,
    });
  });

  it("rejects non-array JSON responses on list actions with grafana_invalid_response", async () => {
    const badClient = grafanaClient(AUTH_HEADERS, async () => jsonResponse({ unexpected: true }), STACK_URL);
    for (const toolName of [
      "grafana_list_folders",
      "grafana_search",
      "grafana_list_datasources",
      "grafana_list_annotations",
      "grafana_list_alert_rules",
      "grafana_list_firing_alerts",
    ]) {
      await expect(badClient.invoke(toolName, {})).rejects.toMatchObject({
        status: 502,
        details: { code: "grafana_invalid_response" },
      });
    }
  });

  it("rejects invalid stack URL, missing token, invalid arguments, HTTP errors, and >4 MiB responses", async () => {
    expect(() => grafanaClient(AUTH_HEADERS, async () => jsonResponse([]), "https://evil.example/api")).toThrow(/must match/);
    expect(() => grafanaClient({}, async () => jsonResponse([]), STACK_URL)).toThrow(/Reconnect Grafana/);

    const client = grafanaClient(AUTH_HEADERS, async () => jsonResponse([]), STACK_URL);
    await expect(client.invoke("grafana_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("grafana_get_dashboard", { uid: "../etc/passwd" })).rejects.toThrow(/Invalid Grafana/);
    await expect(client.invoke("grafana_list_folders", { extra: true })).rejects.toThrow(/Invalid Grafana/);

    const err403 = grafanaClient(AUTH_HEADERS, async () => jsonResponse({ message: "Access denied" }, 403), STACK_URL);
    await expect(err403.invoke("grafana_list_datasources", {})).rejects.toThrow(/Grafana denied access/);

    const err429 = grafanaClient(AUTH_HEADERS, async () => jsonResponse({ message: "rate limited" }, 429), STACK_URL);
    await expect(err429.invoke("grafana_list_folders", {})).rejects.toThrow(/rate limited/);

    const huge = grafanaClient(AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 64), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }), STACK_URL);
    await expect(huge.invoke("grafana_list_folders", {})).rejects.toThrow(/exceeded 4 MiB/);
  });
});
