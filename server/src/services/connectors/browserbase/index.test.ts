import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  BROWSERBASE_API_URL,
  BROWSERBASE_METHOD,
  BROWSERBASE_TOOLS,
  browserbaseClient,
  browserbaseRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Browserbase reviewed REST connector", () => {
  const headers = { "X-BB-API-Key": "bb_live_test_secret_token_987654" };

  it("registers in REST_CONNECTORS and matches only pinned browserbase rest_api connections", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "browserbase",
          connectionMethodKey: BROWSERBASE_METHOD,
          url: BROWSERBASE_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("browserbase");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "browserbase",
          connectionMethodKey: BROWSERBASE_METHOD,
          url: "https://evil.example.com/v1",
        },
      }),
    ).toBeUndefined();

    expect(
      restConnectorFor({
        transport: "mcp_remote",
        config: {
          sourceTemplateKey: "browserbase",
          connectionMethodKey: BROWSERBASE_METHOD,
          url: BROWSERBASE_API_URL,
        },
      }),
    ).toBeUndefined();

    expect(BROWSERBASE_TOOLS).toHaveLength(9);
    expect(BROWSERBASE_TOOLS.filter((t) => browserbaseRisk(t.name) === "read")).toHaveLength(7);
    expect(BROWSERBASE_TOOLS.filter((t) => browserbaseRisk(t.name) === "write")).toHaveLength(2);
  });

  it("probes /projects with X-BB-API-Key header and redacts leaked secrets", async () => {
    const seen: Array<{ url: string; method?: string; apiKey: string | null; auth: string | null }> = [];
    const client = browserbaseClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({
        url,
        method: init.method,
        apiKey: h.get("x-bb-api-key"),
        auth: h.get("authorization"),
      });
      return jsonResponse([{ id: "proj_1", name: "Production project" }]);
    });

    const probeRes = await client.probe();
    expect(probeRes).toEqual({ ok: true, projectCount: 1 });
    expect(seen).toEqual([
      {
        url: `${BROWSERBASE_API_URL}/projects`,
        method: "GET",
        apiKey: "bb_live_test_secret_token_987654",
        auth: null,
      },
    ]);

    const leakClient = browserbaseClient(headers, async () =>
      jsonResponse({
        id: "proj_1",
        note: "echo bb_live_test_secret_token_987654",
        apiKey: "should-be-redacted",
      }),
    );
    const leakRes = await leakClient.invoke("browserbase_get_project", { projectId: "proj_1" });
    expect(JSON.stringify(leakRes)).not.toContain("bb_live_test_secret_token_987654");
  });

  it("invokes all 9 tools with exact URLs, methods, query params, and JSON bodies", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = browserbaseClient(headers, async (url, init) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? init.body : null,
      });
      if (url.endsWith("/projects") || url.includes("/sessions?") || url.endsWith("/logs")) {
        return jsonResponse([{ id: "item_1" }]);
      }
      if (url.endsWith("/sessions") && init.method === "POST") {
        return jsonResponse({ id: "sess_123", status: "RUNNING" }, 201);
      }
      return jsonResponse({ id: "obj_1", ok: true });
    });

    await client.invoke("browserbase_list_projects", {});
    await client.invoke("browserbase_get_project", { projectId: "proj_1" });
    await client.invoke("browserbase_get_project_usage", { projectId: "proj_1" });
    await client.invoke("browserbase_list_sessions", { status: "RUNNING", q: "tag:qa" });
    await client.invoke("browserbase_get_session", { sessionId: "sess_1" });
    await client.invoke("browserbase_get_session_logs", { sessionId: "sess_1" });
    await client.invoke("browserbase_get_session_debug", { sessionId: "sess_1" });
    await client.invoke("browserbase_create_session", {
      projectId: "proj_1",
      keepAlive: true,
      timeout: 300,
      region: "us-west-2",
    });
    await client.invoke("browserbase_update_session", {
      sessionId: "sess_1",
      projectId: "proj_1",
      status: "REQUEST_RELEASE",
    });

    expect(calls).toEqual([
      { url: `${BROWSERBASE_API_URL}/projects`, method: "GET", body: null },
      { url: `${BROWSERBASE_API_URL}/projects/proj_1`, method: "GET", body: null },
      { url: `${BROWSERBASE_API_URL}/projects/proj_1/usage`, method: "GET", body: null },
      { url: `${BROWSERBASE_API_URL}/sessions?status=RUNNING&q=tag%3Aqa`, method: "GET", body: null },
      { url: `${BROWSERBASE_API_URL}/sessions/sess_1`, method: "GET", body: null },
      { url: `${BROWSERBASE_API_URL}/sessions/sess_1/logs`, method: "GET", body: null },
      { url: `${BROWSERBASE_API_URL}/sessions/sess_1/debug`, method: "GET", body: null },
      {
        url: `${BROWSERBASE_API_URL}/sessions`,
        method: "POST",
        body: JSON.stringify({
          projectId: "proj_1",
          keepAlive: true,
          timeout: 300,
          region: "us-west-2",
        }),
      },
      {
        url: `${BROWSERBASE_API_URL}/sessions/sess_1`,
        method: "POST",
        body: JSON.stringify({ projectId: "proj_1", status: "REQUEST_RELEASE" }),
      },
    ]);
  });

  it("returns browserbase_outcome_unknown when create_session lacks id (including null/array/empty 2xx) and rejects invalid inputs & non-array responses", async () => {
    for (const resp of [
      () => jsonResponse({ status: "RUNNING" }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badWriteClient = browserbaseClient(headers, async () => resp());
      await expect(
        badWriteClient.invoke("browserbase_create_session", { projectId: "proj_1" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "browserbase_outcome_unknown" } });
    }

    const nonArrayClient = browserbaseClient(headers, async () =>
      jsonResponse({ unexpected: true }),
    );
    await expect(nonArrayClient.invoke("browserbase_list_projects", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "browserbase_invalid_response" },
    });

    await expect(
      nonArrayClient.invoke("browserbase_get_project", { projectId: "../etc/passwd" }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      nonArrayClient.invoke("browserbase_get_project", { projectId: "." }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      nonArrayClient.invoke("browserbase_list_projects", { unexpectedKey: true }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
