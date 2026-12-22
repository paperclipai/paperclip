import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  ZEPLIN_API_URL,
  ZEPLIN_METHOD,
  zeplinClient,
  zeplinRisk,
  isCurrentZeplinCatalogEntry,
  type ZeplinRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer zeplin-pat-secret-xyz" };
const PROJECT_ID = "6b1e3141be653f894262b153";
const SCREEN_ID = "6b1e3141be653f894262b257";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Zeplin REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const connector = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "zeplin",
        connectionMethodKey: ZEPLIN_METHOD,
        url: ZEPLIN_API_URL,
      },
    });
    expect(connector).toBeDefined();
    expect(connector!.sourceTemplateKey).toBe("zeplin");
    expect(connector!.tools).toHaveLength(8);
    expect(connector!.risk("zeplin_list_projects")).toBe("read");
    expect(connector!.risk("zeplin_create_screen_note")).toBe("write");
    expect(zeplinRisk("unknown_tool")).toBe("destructive");
    expect(isCurrentZeplinCatalogEntry({ toolName: "zeplin_list_projects", versionHash: "stale", schemaHash: null, riskLevel: "read" })).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, Bearer auth, and decoded JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
    const request: ZeplinRequest = async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      captured.push({ url, method: String(init.method), auth: headers.Authorization, body });
      if (url.endsWith("/users/me")) {
        return jsonResponse({ id: "6b1e30e178245df413bf6fde", username: "dotta", email: "dotta@user.zeplin.io" });
      }
      if (url.endsWith(`/projects/${PROJECT_ID}`)) {
        return jsonResponse({ id: PROJECT_ID, name: "Snack Overflow App", platform: "ios" });
      }
      if (url.endsWith(`/projects/${PROJECT_ID}/screens/${SCREEN_ID}`)) {
        return jsonResponse({ id: SCREEN_ID, name: "Market -v Full", tags: ["Approved Copy"] });
      }
      if (url.endsWith(`/projects/${PROJECT_ID}/screens/${SCREEN_ID}/notes`) && init.method === "POST") {
        return jsonResponse({ id: "6b1e3141be653f894262b999", content: "Check padding" }, 201);
      }
      return jsonResponse([{ id: PROJECT_ID, name: "Snack Overflow App" }]);
    };

    const client = zeplinClient(HEADERS, request);

    const probed = await client.probe();
    expect(probed).toEqual({ id: "6b1e30e178245df413bf6fde", username: "dotta", email: "dotta@user.zeplin.io" });

    await client.invoke("zeplin_get_current_user", {});
    await client.invoke("zeplin_list_projects", { status: "active", limit: 10, offset: 0 });
    await client.invoke("zeplin_get_project", { projectId: PROJECT_ID });
    await client.invoke("zeplin_list_screens", { projectId: PROJECT_ID, sort: "section", limit: 20, offset: 5 });
    await client.invoke("zeplin_get_screen", { projectId: PROJECT_ID, screenId: SCREEN_ID });
    await client.invoke("zeplin_list_components", { projectId: PROJECT_ID, limit: 15, offset: 0 });
    await client.invoke("zeplin_list_styleguides", { status: "active", limit: 10, offset: 0 });
    await client.invoke("zeplin_create_screen_note", {
      projectId: PROJECT_ID,
      screenId: SCREEN_ID,
      content: "Check padding",
      position: { x: 0.5, y: 0.25 },
      color: "blue",
    });

    expect(captured).toHaveLength(9);
    for (const call of captured) {
      expect(call.auth).toBe("Bearer zeplin-pat-secret-xyz");
    }
    expect(captured[0]).toMatchObject({ url: `${ZEPLIN_API_URL}/users/me`, method: "GET" });
    expect(captured[1]).toMatchObject({ url: `${ZEPLIN_API_URL}/users/me`, method: "GET" });
    expect(captured[2]).toMatchObject({ url: `${ZEPLIN_API_URL}/projects?status=active&limit=10&offset=0`, method: "GET" });
    expect(captured[3]).toMatchObject({ url: `${ZEPLIN_API_URL}/projects/${PROJECT_ID}`, method: "GET" });
    expect(captured[4]).toMatchObject({ url: `${ZEPLIN_API_URL}/projects/${PROJECT_ID}/screens?sort=section&limit=20&offset=5`, method: "GET" });
    expect(captured[5]).toMatchObject({ url: `${ZEPLIN_API_URL}/projects/${PROJECT_ID}/screens/${SCREEN_ID}`, method: "GET" });
    expect(captured[6]).toMatchObject({ url: `${ZEPLIN_API_URL}/projects/${PROJECT_ID}/components?limit=15&offset=0`, method: "GET" });
    expect(captured[7]).toMatchObject({ url: `${ZEPLIN_API_URL}/styleguides?status=active&limit=10&offset=0`, method: "GET" });
    expect(captured[8]).toMatchObject({
      url: `${ZEPLIN_API_URL}/projects/${PROJECT_ID}/screens/${SCREEN_ID}/notes`,
      method: "POST",
      body: { content: "Check padding", position: { x: 0.5, y: 0.25 }, color: "blue" },
    });
  });

  it("rejects missing credentials, invalid IDs, and invalid tool arguments", async () => {
    const noop: ZeplinRequest = async () => jsonResponse([]);
    expect(() => zeplinClient({}, noop)).toThrow(/Reconnect Zeplin/);

    const client = zeplinClient(HEADERS, noop);
    await expect(client.invoke("zeplin_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("zeplin_get_project", { projectId: "../users/me" })).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("zeplin_create_screen_note", {
        projectId: PROJECT_ID,
        screenId: SCREEN_ID,
        content: "Out of bounds",
        position: { x: 2.0, y: 0.5 },
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("handles HTTP errors, non-array lists, incomplete 2xx writes, 4 MiB limit, and deadline exceeded", async () => {
    const unauth = zeplinClient(HEADERS, async () => jsonResponse({ error: "unauthorized" }, 401));
    await expect(unauth.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = zeplinClient(HEADERS, async () => jsonResponse({ error: "rate limit" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const nonArray = zeplinClient(HEADERS, async () => jsonResponse({ not: "array" }, 200));
    await expect(nonArray.invoke("zeplin_list_projects", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "zeplin_invalid_response" },
    });

    const incompleteWrite = zeplinClient(HEADERS, async () => jsonResponse({}, 201));
    await expect(
      incompleteWrite.invoke("zeplin_create_screen_note", {
        projectId: PROJECT_ID,
        screenId: SCREEN_ID,
        content: "Check",
        position: { x: 0.1, y: 0.2 },
      }),
    ).rejects.toMatchObject({ status: 502, details: { code: "zeplin_outcome_unknown" } });

    const emptyWrite204 = zeplinClient(HEADERS, async () => new Response(null, { status: 204 }));
    await expect(
      emptyWrite204.invoke("zeplin_create_screen_note", {
        projectId: PROJECT_ID,
        screenId: SCREEN_ID,
        content: "Check",
        position: { x: 0.1, y: 0.2 },
      }),
    ).rejects.toMatchObject({ status: 502, details: { code: "zeplin_outcome_unknown" } });

    const oversized = zeplinClient(
      HEADERS,
      async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({ status: 502, details: { code: "zeplin_output_limit" } });

    const expired = zeplinClient(
      HEADERS,
      async () => jsonResponse({ id: "6b1e30e178245df413bf6fde" }),
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expired.probe()).rejects.toMatchObject({ status: 504, details: { code: "zeplin_deadline_exceeded" } });
  });
});
