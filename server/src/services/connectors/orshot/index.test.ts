import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  isCurrentOrshotCatalogEntry,
  isOrshotConnection,
  ORSHOT_TOOLS,
  orshotClient,
  orshotRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Orshot REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const connection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "orshot",
        connectionMethodKey: "rest-api-key",
        url: "https://api.orshot.com/v1",
      },
    };
    expect(isOrshotConnection(connection)).toBe(true);
    expect(restConnectorFor(connection)?.sourceTemplateKey).toBe("orshot");
    expect(
      isOrshotConnection({
        ...connection,
        config: { ...connection.config, url: "https://evil.example.com/v1" },
      }),
    ).toBe(false);
    expect(ORSHOT_TOOLS).toHaveLength(6);
    for (const tool of ORSHOT_TOOLS) {
      const riskLevel = orshotRisk(tool.name);
      expect(["read", "write"]).toContain(riskLevel);
      expect(tool.inputSchema.type).toBe("object");
      expect(
        isCurrentOrshotCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentOrshotCatalogEntry({
        toolName: "orshot_unknown",
        versionHash: "bad",
        schemaHash: "bad",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("dispatches probe and all 6 tools with exact URLs, query params, methods, bodies, and Bearer auth", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      body: unknown;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/me")) {
        return jsonResponse({
          data: {
            user_id: "7435573a-f42b-4417-9035-08e34808722b",
            workspaces: [{ id: 54588, name: "Paperclip Sandbox" }],
            plan: { title: "Free", render_credits: { limit: 100, remaining: 100 } },
          },
        });
      }
      if (url.includes("/brand-assets/colors/get")) return jsonResponse({ data: [{ id: 7147, value: "#1F6FEB" }] });
      if (url.includes("/brand-assets/images/get")) return jsonResponse({ data: [] });
      if (url.includes("/studio/templates")) return jsonResponse({ data: [{ id: "tpl_1", name: "OG Card" }] });
      if (url.includes("/brand-assets/colors/create")) return jsonResponse({ data: { id: 7148, value: "#10B981" } }, 201);
      if (url.includes("/studio/render")) return jsonResponse({ data: { content: "https://cdn.orshot.com/r/1.png", format: "png" } });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = orshotClient({ Authorization: "Bearer os_secret_key_123" }, request);

    await expect(client.probe()).resolves.toEqual({
      status: "ok",
      userId: "7435573a-f42b-4417-9035-08e34808722b",
      workspaceName: "Paperclip Sandbox",
    });
    await expect(client.invoke("orshot_get_account", {})).resolves.toMatchObject({
      plan: { title: "Free" },
    });
    await expect(client.invoke("orshot_list_brand_colors", { tag: "paperclip-test" })).resolves.toMatchObject({
      count: 1,
    });
    await expect(client.invoke("orshot_list_brand_images", {})).resolves.toMatchObject({ count: 0 });
    await expect(client.invoke("orshot_list_studio_templates", {})).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("orshot_create_brand_color", { value: "#10B981", tags: ["brand"] }),
    ).resolves.toMatchObject({ id: 7148, value: "#10B981" });
    await expect(
      client.invoke("orshot_render_studio_template", {
        templateId: "tpl_1",
        format: "png",
        responseType: "url",
        modifications: { title: "Hello" },
      }),
    ).resolves.toMatchObject({ content: "https://cdn.orshot.com/r/1.png" });

    expect(calls).toHaveLength(7);
    for (const call of calls) {
      expect(call.authorization).toBe("Bearer os_secret_key_123");
    }
    expect(calls[2].url).toBe("https://api.orshot.com/v1/brand-assets/colors/get?tag=paperclip-test");
    expect(calls[5].method).toBe("POST");
    expect(calls[5].body).toEqual({ value: "#10B981", type: "hex", tags: ["brand"] });
    expect(calls[6].method).toBe("POST");
    expect(calls[6].body).toEqual({
      templateId: "tpl_1",
      response: { type: "url", format: "png" },
      modifications: { title: "Hello" },
    });
  });

  it("rejects missing credentials, invalid inputs, unknown keys, and unknown tools", async () => {
    expect(() => orshotClient({})).toThrow(/missing/i);

    const client = orshotClient({ Authorization: "Bearer os_secret_key_123" }, async () =>
      jsonResponse({ data: [] }),
    );

    await expect(client.invoke("orshot_get_account", { extra: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("orshot_create_brand_color", { value: "not-hex" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("orshot_list_brand_colors", { tag: "../bad" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("orshot_render_studio_template", { templateId: "../bad" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("orshot_nonexistent", {})).rejects.toMatchObject({ status: 404 });
  });

  it("handles HTTP errors, malformed lists, incomplete 2xx writes, redaction, 4 MiB limit, and mid-flight cancellation", async () => {
    const secret = "os_super_secret_88";

    const unauth = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response(`denied ${secret}`, { status: 401 }),
    );
    await expect(unauth.probe()).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 401 && !String(err.message).includes(secret);
    });

    const leakInResponse = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: { user_id: `echo ${secret}` } }),
    );
    const out = await leakInResponse.invoke("orshot_get_account", {});
    expect(JSON.stringify(out)).not.toContain(secret);

    const badList = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: "not-an-array" }),
    );
    await expect(badList.invoke("orshot_list_brand_colors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "orshot_invalid_response" },
    });

    const incompleteColor = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: {} }),
    );
    await expect(
      incompleteColor.invoke("orshot_create_brand_color", { value: "#1F6FEB" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "orshot_outcome_unknown" },
    });

    const incompleteRender = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ data: {} }),
    );
    await expect(
      incompleteRender.invoke("orshot_render_studio_template", { templateId: "tpl_1" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "orshot_outcome_unknown" },
    });

    const writeServerError = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("upstream error", { status: 500 }),
    );
    await expect(
      writeServerError.invoke("orshot_render_studio_template", { templateId: "tpl_1" }),
    ).rejects.toSatisfy((err: { status?: number; message?: string; details?: { code?: string } }) => {
      return (
        err.status === 502 &&
        err.details?.code === "orshot_outcome_unknown" &&
        /before retrying/i.test(String(err.message))
      );
    });

    const writeTimeout = orshotClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
      undefined,
      Date.now() + 20,
    );
    await expect(
      writeTimeout.invoke("orshot_render_studio_template", { templateId: "tpl_1" }),
    ).rejects.toSatisfy((err: { status?: number; message?: string; details?: { code?: string } }) => {
      return (
        err.status === 504 &&
        err.details?.code === "orshot_outcome_unknown" &&
        /before retrying/i.test(String(err.message))
      );
    });

    const overLimit = orshotClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("orshot_get_account", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "orshot_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inFlight = orshotClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) => {
        dispatched = true;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          controller.abort();
        });
      },
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(inFlight.invoke("orshot_get_account", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "orshot_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
