import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  WISTIA_API_URL,
  WISTIA_METHOD,
  WISTIA_TOOLS,
  isCurrentWistiaCatalogEntry,
  isWistiaConnection,
  wistiaClient,
  wistiaRisk,
  type WistiaRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer wistia_secret_token_789" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Wistia REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "wistia", connectionMethodKey: WISTIA_METHOD, url: WISTIA_API_URL },
    };
    expect(isWistiaConnection(conn)).toBe(true);
    expect(isWistiaConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isWistiaConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "wistia", connectionMethodKey: WISTIA_METHOD, url: "https://evil.example/v1" },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("wistia");
    expect(registered?.tools).toHaveLength(8);
    expect(WISTIA_TOOLS.map((t) => t.name)).toEqual([
      "wistia_get_account",
      "wistia_list_projects",
      "wistia_get_project",
      "wistia_list_medias",
      "wistia_get_media",
      "wistia_get_account_stats",
      "wistia_create_project",
      "wistia_update_media",
    ]);
    const expectedRisks: Record<string, "read" | "write"> = {
      wistia_get_account: "read",
      wistia_list_projects: "read",
      wistia_get_project: "read",
      wistia_list_medias: "read",
      wistia_get_media: "read",
      wistia_get_account_stats: "read",
      wistia_create_project: "write",
      wistia_update_media: "write",
    };
    for (const tool of WISTIA_TOOLS) {
      const riskLevel = expectedRisks[tool.name];
      expect(riskLevel).toBeDefined();
      expect(wistiaRisk(tool.name)).toBe(riskLevel);
      expect(registered?.risk(tool.name)).toBe(riskLevel);
      expect(
        isCurrentWistiaCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(wistiaRisk("wistia_unknown")).toBe("write");
    expect(
      isCurrentWistiaCatalogEntry({
        toolName: "wistia_get_account",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, Bearer auth, and decoded JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const mockReq: WistiaRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({
        url,
        method: init.method ?? "GET",
        auth: h.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url.endsWith("/stats/account.json")) {
        return jsonResponse({ load_count: 10, play_count: 5, hours_watched: 1.5 });
      }
      if (url.endsWith("/account.json")) {
        return jsonResponse({ id: 2441783, name: "paperclip-2", url: "https://paperclip-2.wistia.com", projectCount: 3 });
      }
      if (url.endsWith("/projects/mk5dl9ia7t.json")) {
        return jsonResponse({ id: 11168666, hashedId: "mk5dl9ia7t", name: "Dotta's first folder", medias: [] });
      }
      if (url.endsWith("/medias/klwltaylxd.json") && init.method === "PUT") {
        return jsonResponse({ id: 156703213, hashed_id: "klwltaylxd", name: "Updated Title", description: "New desc" });
      }
      if (url.endsWith("/medias/klwltaylxd.json")) {
        return jsonResponse({ id: 156703213, hashed_id: "klwltaylxd", name: "Lumber Party", status: "ready" });
      }
      if (url.includes("/projects.json") && init.method === "POST") {
        return jsonResponse({ id: 11168699, hashedId: "proj99abc1", name: "QA Folder", public: false }, 201);
      }
      if (url.includes("/projects.json")) {
        return jsonResponse([{ id: 11168666, hashedId: "mk5dl9ia7t", name: "Dotta's first folder" }]);
      }
      if (url.includes("/medias.json")) {
        return jsonResponse([{ id: 156703213, hashed_id: "klwltaylxd", name: "Lumber Party", status: "ready" }]);
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = wistiaClient(HEADERS, mockReq);

    expect(await client.probe()).toMatchObject({ ok: true, account: { id: 2441783, name: "paperclip-2" } });
    expect(await client.invoke("wistia_get_account", {})).toMatchObject({ ok: true });
    expect(await client.invoke("wistia_list_projects", { sortBy: "name", sortDirection: 1, page: 1, perPage: 10 })).toMatchObject({ count: 1 });
    expect(await client.invoke("wistia_get_project", { projectId: "mk5dl9ia7t" })).toMatchObject({ project: { hashedId: "mk5dl9ia7t" } });
    expect(await client.invoke("wistia_list_medias", { projectId: "mk5dl9ia7t", type: "Video", perPage: 5 })).toMatchObject({ count: 1 });
    expect(await client.invoke("wistia_get_media", { hashedId: "klwltaylxd" })).toMatchObject({ media: { hashed_id: "klwltaylxd" } });
    expect(await client.invoke("wistia_get_account_stats", {})).toMatchObject({ stats: { play_count: 5 } });
    expect(await client.invoke("wistia_create_project", { name: "QA Folder", public: false })).toMatchObject({ project: { hashedId: "proj99abc1" } });
    expect(await client.invoke("wistia_update_media", { hashedId: "klwltaylxd", name: "Updated Title", description: "New desc" })).toMatchObject({
      media: { hashed_id: "klwltaylxd", name: "Updated Title" },
    });

    expect(captured).toHaveLength(9);
    for (const req of captured) {
      expect(req.auth).toBe("Bearer wistia_secret_token_789");
    }
    expect(captured[0]).toMatchObject({ url: `${WISTIA_API_URL}/account.json`, method: "GET" });
    expect(captured[2]).toMatchObject({
      url: `${WISTIA_API_URL}/projects.json?sort_by=name&sort_direction=1&page=1&per_page=10`,
      method: "GET",
    });
    expect(captured[3]).toMatchObject({ url: `${WISTIA_API_URL}/projects/mk5dl9ia7t.json`, method: "GET" });
    expect(captured[4]).toMatchObject({
      url: `${WISTIA_API_URL}/medias.json?project_id=mk5dl9ia7t&type=Video&per_page=5`,
      method: "GET",
    });
    expect(captured[5]).toMatchObject({ url: `${WISTIA_API_URL}/medias/klwltaylxd.json`, method: "GET" });
    expect(captured[6]).toMatchObject({ url: `${WISTIA_API_URL}/stats/account.json`, method: "GET" });
    expect(captured[7]).toMatchObject({
      url: `${WISTIA_API_URL}/projects.json`,
      method: "POST",
      body: { name: "QA Folder", public: false },
    });
    expect(captured[8]).toMatchObject({
      url: `${WISTIA_API_URL}/medias/klwltaylxd.json`,
      method: "PUT",
      body: { name: "Updated Title", description: "New desc" },
    });
  });

  it("rejects missing credentials and invalid IDs/arguments with zero upstream calls", async () => {
    let calls = 0;
    const noop: WistiaRequest = async () => {
      calls += 1;
      return jsonResponse([]);
    };

    expect(() => wistiaClient({}, noop)).toThrow(/Reconnect Wistia/);
    expect(() => wistiaClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Wistia/);

    const client = wistiaClient(HEADERS, noop);
    await expect(client.invoke("wistia_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("wistia_get_project", { projectId: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("wistia_get_media", { hashedId: "../account" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("wistia_update_media", { hashedId: "klwltaylxd" })).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, rate limits, redaction, non-array lists, incomplete 2xx writes, 4 MiB limit, and deadline exceeded", async () => {
    const unauth = wistiaClient(HEADERS, async () => jsonResponse({ error: "unauthorized" }, 401));
    await expect(unauth.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = wistiaClient(HEADERS, async () => jsonResponse({ error: "rate limit" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({
      status: 429,
      details: { code: "wistia_rate_limited" },
    });

    const nonArray = wistiaClient(HEADERS, async () => jsonResponse({ not: "array" }, 200));
    await expect(nonArray.invoke("wistia_list_medias", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "wistia_invalid_response" },
    });

    const leaky = wistiaClient(HEADERS, async () =>
      jsonResponse({ id: 1, hashed_id: "klwltaylxd", description: "echo wistia_secret_token_789 here" }),
    );
    const sanitized = await leaky.invoke("wistia_get_media", { hashedId: "klwltaylxd" });
    expect(JSON.stringify(sanitized)).not.toContain("wistia_secret_token_789");

    for (const badWrite of [
      () => jsonResponse(null, 200),
      () => jsonResponse([], 200),
      () => new Response(null, { status: 204 }),
      () => jsonResponse({ id: 1 }, 201),
    ]) {
      const client = wistiaClient(HEADERS, async () => badWrite());
      await expect(client.invoke("wistia_create_project", { name: "QA" })).rejects.toMatchObject({
        status: 502,
        details: { code: "wistia_outcome_unknown" },
      });
    }

    const oversized = wistiaClient(
      HEADERS,
      async () =>
        new Response("x".repeat(4 * 1024 * 1024 + 64), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "wistia_output_limit" },
    });

    const expired = wistiaClient(
      HEADERS,
      async () => jsonResponse({ id: 1 }),
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expired.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "wistia_deadline_exceeded" },
    });
  });
});
