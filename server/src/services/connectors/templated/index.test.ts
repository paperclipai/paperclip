import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  TEMPLATED_API_URL,
  TEMPLATED_METHOD,
  TEMPLATED_TOOLS,
  isCurrentTemplatedCatalogEntry,
  templatedClient,
  templatedRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Templated reviewed REST connector", () => {
  const headers = { Authorization: "Bearer templated_test_secret_key_666666" };

  it("registers in REST_CONNECTORS, matches pinned connections, and validates all 8 tool contracts", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "templated",
          connectionMethodKey: TEMPLATED_METHOD,
          url: TEMPLATED_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("templated");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "templated",
          connectionMethodKey: TEMPLATED_METHOD,
          url: "https://evil.example.com/v1",
        },
      }),
    ).toBeUndefined();

    expect(TEMPLATED_TOOLS).toHaveLength(8);
    expect(TEMPLATED_TOOLS.filter((t) => templatedRisk(t.name) === "read")).toHaveLength(6);
    expect(TEMPLATED_TOOLS.filter((t) => templatedRisk(t.name) === "write")).toHaveLength(1);
    expect(TEMPLATED_TOOLS.filter((t) => templatedRisk(t.name) === "destructive")).toHaveLength(1);
    expect(templatedRisk("templated_unknown")).toBe("destructive");

    for (const tool of TEMPLATED_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = templatedRisk(tool.name);
      expect(
        isCurrentTemplatedCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes /account with Bearer auth and redacts leaked API keys in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = templatedClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse({
        email: "dotta@paperclip.ing",
        teamId: "team-123",
        teamName: "echo templated_test_secret_key_666666",
        plan: "Free",
        apiUsage: 0,
        apiQuota: 50,
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, teamId: "team-123", plan: "Free", apiUsage: 0, apiQuota: 50 });
    expect(JSON.stringify(probeRes)).not.toContain("templated_test_secret_key_666666");
    expect(seen).toEqual([
      {
        url: `${TEMPLATED_API_URL}/account`,
        method: "GET",
        auth: "Bearer templated_test_secret_key_666666",
      },
    ]);

    const accountRes = await client.invoke("templated_get_account", {});
    expect(JSON.stringify(accountRes)).not.toContain("templated_test_secret_key_666666");
  });

  it("invokes all 8 tools with exact URLs, methods, query params, decoded JSON bodies, and write/delete results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = templatedClient(headers, async (url, init) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: typeof init.body === "string" ? init.body : null });
      if (url.endsWith("/account")) return jsonResponse({ plan: "Free", apiUsage: 0, apiQuota: 50 });
      if (url.includes("/templates?")) return jsonResponse([{ id: "tpl_1", name: "Banner" }]);
      if (url.includes("/template/tpl_1/layers")) return jsonResponse([{ name: "title", type: "text" }]);
      if (url.includes("/template/tpl_1") && method === "GET") return jsonResponse({ id: "tpl_1", name: "Banner" });
      if (url.includes("/template/tpl_1") && method === "DELETE") return new Response(null, { status: 204 });
      if (url.includes("/renders")) return jsonResponse([{ id: "rnd_1" }]);
      if (url.includes("/folders")) return jsonResponse([{ id: "fld_1", name: "Marketing" }]);
      if (url.endsWith("/render") && method === "POST") return jsonResponse({ id: "rnd_2", render_url: "https://cdn.templated.io/r.png" });
      return jsonResponse({});
    });

    await client.invoke("templated_get_account", {});
    await client.invoke("templated_list_templates", { query: "banner", page: 1, limit: 10, includeLayers: true });
    await client.invoke("templated_get_template", { templateId: "tpl_1" });
    await client.invoke("templated_list_template_layers", { templateId: "tpl_1", includeLockedLayers: true });
    await client.invoke("templated_list_renders", { page: 1, limit: 5 });
    await client.invoke("templated_list_folders", { page: 1, limit: 5 });
    const rendered = (await client.invoke("templated_create_render", {
      templateId: "tpl_1",
      layers: { title: { text: "Hello", color: "#FFFFFF" } },
      format: "png",
    })) as { id: string };
    expect(rendered.id).toBe("rnd_2");

    const deleted = (await client.invoke("templated_delete_template", { templateId: "tpl_1" })) as {
      deleted: boolean;
    };
    expect(deleted).toMatchObject({ deleted: true, templateId: "tpl_1" });

    expect(calls).toEqual([
      { url: `${TEMPLATED_API_URL}/account`, method: "GET", body: null },
      { url: `${TEMPLATED_API_URL}/templates?query=banner&page=1&limit=10&includeLayers=true`, method: "GET", body: null },
      { url: `${TEMPLATED_API_URL}/template/tpl_1`, method: "GET", body: null },
      { url: `${TEMPLATED_API_URL}/template/tpl_1/layers?includeLockedLayers=true`, method: "GET", body: null },
      { url: `${TEMPLATED_API_URL}/renders?page=1&limit=5`, method: "GET", body: null },
      { url: `${TEMPLATED_API_URL}/folders?page=1&limit=5`, method: "GET", body: null },
      {
        url: `${TEMPLATED_API_URL}/render`,
        method: "POST",
        body: JSON.stringify({
          template: "tpl_1",
          layers: { title: { text: "Hello", color: "#FFFFFF" } },
          format: "png",
        }),
      },
      { url: `${TEMPLATED_API_URL}/template/tpl_1`, method: "DELETE", body: null },
    ]);
  });

  it("returns templated_outcome_unknown for unconfirmed 2xx writes/deletes, supports AbortSignal, and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({}),
      () => jsonResponse({ id: "../bad" }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badClient = templatedClient(headers, async () => resp());
      await expect(
        badClient.invoke("templated_create_render", {
          templateId: "tpl_1",
          layers: { title: { text: "Hi" } },
        }),
      ).rejects.toMatchObject({ status: 502, details: { code: "templated_outcome_unknown" } });

      await expect(
        badClient.invoke("templated_delete_template", { templateId: "tpl_1" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "templated_outcome_unknown" } });
    }

    for (const conflict of [
      { deleted: false, id: "tpl_1" },
      { id: "tpl_1" },
      { deleted: true, id: "tpl_other" },
    ]) {
      const conflictClient = templatedClient(headers, async () => jsonResponse(conflict));
      await expect(
        conflictClient.invoke("templated_delete_template", { templateId: "tpl_1" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "templated_outcome_unknown" } });
    }

    const controller = new AbortController();
    const abortClient = templatedClient(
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
    const pending = abortClient.invoke("templated_list_folders", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });

    const client = templatedClient(headers, async () => jsonResponse([]));
    await expect(client.invoke("templated_get_template", { templateId: "../secret" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("templated_get_account", { extra: true })).rejects.toMatchObject({
      status: 400,
    });
  });
});
