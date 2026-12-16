import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  ROLLBAR_API_URL,
  ROLLBAR_METHOD,
  ROLLBAR_TOOLS,
  isCurrentRollbarCatalogEntry,
  rollbarClient,
  rollbarRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Rollbar reviewed REST connector", () => {
  const headers = { "X-Rollbar-Access-Token": "rollbar_test_secret_token_888888" };

  it("registers in REST_CONNECTORS, matches pinned connections, and validates all 7 tool contracts", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "rollbar",
          connectionMethodKey: ROLLBAR_METHOD,
          url: ROLLBAR_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("rollbar");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "rollbar",
          connectionMethodKey: ROLLBAR_METHOD,
          url: "https://evil.example.com/api/1",
        },
      }),
    ).toBeUndefined();

    expect(ROLLBAR_TOOLS).toHaveLength(7);
    expect(ROLLBAR_TOOLS.filter((t) => rollbarRisk(t.name) === "read")).toHaveLength(6);
    expect(ROLLBAR_TOOLS.filter((t) => rollbarRisk(t.name) === "write")).toHaveLength(1);
    expect(rollbarRisk("rollbar_unknown")).toBe("destructive");

    for (const tool of ROLLBAR_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = rollbarRisk(tool.name);
      expect(
        isCurrentRollbarCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes /items?limit=1 with X-Rollbar-Access-Token and redacts leaked tokens in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; token: string | null; auth: string | null }> = [];
    const client = rollbarClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({
        url,
        method: init.method,
        token: h.get("x-rollbar-access-token"),
        auth: h.get("authorization"),
      });
      return jsonResponse({
        err: 0,
        result: {
          items: [
            {
              id: "1821587271",
              project_slug: "paperclip-sandbox",
              title: "echo rollbar_test_secret_token_888888",
            },
          ],
        },
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, sampleCount: 1, projectSlug: "paperclip-sandbox" });
    expect(JSON.stringify(probeRes)).not.toContain("rollbar_test_secret_token_888888");
    expect(seen).toEqual([
      {
        url: `${ROLLBAR_API_URL}/items?limit=1`,
        method: "GET",
        token: "rollbar_test_secret_token_888888",
        auth: null,
      },
    ]);

    const listRes = await client.invoke("rollbar_list_items", { limit: 1 });
    expect(JSON.stringify(listRes)).not.toContain("rollbar_test_secret_token_888888");
  });

  it("invokes all 7 tools with exact URLs, methods, query params, decoded JSON bodies, and write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = rollbarClient(headers, async (url, init) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: typeof init.body === "string" ? init.body : null });
      if (url.includes("/items?")) return jsonResponse({ err: 0, result: { page: 1, items: [{ id: "1821587271" }] } });
      if (url.includes("/item/1821587271/instances")) {
        return jsonResponse({ err: 0, result: { page: 1, instances: [{ id: 473196004987 }] } });
      }
      if (url.includes("/item/1821587271") && method === "GET") {
        return jsonResponse({ err: 0, result: { id: 1821587271, status: "active" } });
      }
      if (url.includes("/item/1821587271") && method === "PATCH") {
        return jsonResponse({ err: 0, result: { id: 1821587271, status: "resolved" } });
      }
      if (url.includes("/instance/473196004987")) {
        return jsonResponse({ err: 0, result: { id: 473196004987, item_id: 1821587271 } });
      }
      if (url.includes("/deploys")) return jsonResponse({ err: 0, result: { page: 1, deploys: [] } });
      if (url.includes("/environments")) {
        return jsonResponse({ err: 0, result: { page: 1, environments: [{ environment: "production" }] } });
      }
      return jsonResponse({ err: 0, result: {} });
    });

    await client.invoke("rollbar_list_items", {
      status: "active",
      level: "error",
      environment: "production",
      query: "Paperclip",
      page: 1,
      limit: 5,
    });
    await client.invoke("rollbar_get_item", { itemId: "1821587271" });
    await client.invoke("rollbar_list_item_instances", { itemId: "1821587271", page: 1 });
    await client.invoke("rollbar_get_instance", { instanceId: "473196004987" });
    await client.invoke("rollbar_list_deploys", { page: 1 });
    await client.invoke("rollbar_list_environments", { page: 1 });
    const updated = (await client.invoke("rollbar_update_item", {
      itemId: "1821587271",
      status: "resolved",
      resolvedInVersion: "abc123",
    })) as { item: { id: number; status: string } };
    expect(updated.item).toMatchObject({ id: 1821587271, status: "resolved" });

    expect(calls).toEqual([
      {
        url: `${ROLLBAR_API_URL}/items?status=active&level=error&environment=production&q=Paperclip&page=1&limit=5`,
        method: "GET",
        body: null,
      },
      { url: `${ROLLBAR_API_URL}/item/1821587271`, method: "GET", body: null },
      { url: `${ROLLBAR_API_URL}/item/1821587271/instances?page=1`, method: "GET", body: null },
      { url: `${ROLLBAR_API_URL}/instance/473196004987`, method: "GET", body: null },
      { url: `${ROLLBAR_API_URL}/deploys?page=1`, method: "GET", body: null },
      { url: `${ROLLBAR_API_URL}/environments?page=1`, method: "GET", body: null },
      {
        url: `${ROLLBAR_API_URL}/item/1821587271`,
        method: "PATCH",
        body: JSON.stringify({ status: "resolved", resolved_in_version: "abc123" }),
      },
    ]);
  });

  it("returns rollbar_outcome_unknown for unconfirmed 2xx writes, supports AbortSignal, and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({ err: 0, result: {} }),
      () => jsonResponse({ err: 1, message: "failed" }),
      () => jsonResponse({ err: 0, result: { id: "not-numeric" } }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badClient = rollbarClient(headers, async () => resp());
      await expect(
        badClient.invoke("rollbar_update_item", { itemId: "1821587271", status: "muted" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "rollbar_outcome_unknown" } });
    }

    const controller = new AbortController();
    const abortClient = rollbarClient(
      headers,
      async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("rollbar_list_environments", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });

    const client = rollbarClient(headers, async () => jsonResponse({ err: 0, result: { items: [] } }));
    await expect(client.invoke("rollbar_update_item", { itemId: "1821587271" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("rollbar_get_item", { itemId: "../123" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("rollbar_list_environments", { extra: 1 })).rejects.toMatchObject({
      status: 400,
    });
  });
});
