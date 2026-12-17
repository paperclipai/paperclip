import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  REPLICATE_API_URL,
  REPLICATE_METHOD,
  REPLICATE_TOOLS,
  isCurrentReplicateCatalogEntry,
  isReplicateConnection,
  replicateClient,
  replicateRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("Replicate REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "replicate", connectionMethodKey: REPLICATE_METHOD, url: REPLICATE_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "replicate", connectionMethodKey: REPLICATE_METHOD, url: `${REPLICATE_API_URL}/` },
    };
    expect(isReplicateConnection(conn)).toBe(true);
    expect(isReplicateConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("replicate");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "replicate" } })).toBeUndefined();
    expect(
      isReplicateConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "replicate", connectionMethodKey: "oauth", url: REPLICATE_API_URL },
      }),
    ).toBe(false);

    expect(REPLICATE_TOOLS).toHaveLength(9);
    expect(REPLICATE_TOOLS.filter((t) => replicateRisk(t.name) === "read")).toHaveLength(7);
    expect(REPLICATE_TOOLS.filter((t) => replicateRisk(t.name) === "write").map((t) => t.name)).toEqual([
      "replicate_create_prediction",
      "replicate_cancel_prediction",
    ]);

    for (const tool of REPLICATE_TOOLS) {
      const risk = replicateRisk(tool.name);
      expect(
        isCurrentReplicateCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentReplicateCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(replicateRisk("replicate_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 9 tools with exact URLs, query params, methods, bodies, and Bearer auth", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/account")) return jsonResponse({ type: "user", username: "cryppadotta" });
      if (url.includes("/models/black-forest-labs/flux-schnell/predictions")) {
        return jsonResponse({ id: "pred_123", status: "starting" }, 201);
      }
      if (url.endsWith("/models/black-forest-labs/flux-schnell")) {
        return jsonResponse({ owner: "black-forest-labs", name: "flux-schnell", run_count: 100 });
      }
      if (url.includes("/models")) return jsonResponse({ results: [{ owner: "black-forest-labs", name: "flux-schnell" }], next: null, previous: null });
      if (url.includes("/collections")) return jsonResponse({ results: [{ slug: "generate-emoji" }], next: null, previous: null });
      if (url.endsWith("/hardware")) return jsonResponse([{ sku: "cpu", name: "CPU" }]);
      if (url.endsWith("/predictions/pred_123/cancel")) return jsonResponse({ id: "pred_123", status: "canceled" });
      if (url.endsWith("/predictions/pred_123")) return jsonResponse({ id: "pred_123", status: "succeeded" });
      if (url.includes("/predictions")) return jsonResponse({ results: [{ id: "pred_123" }], next: null, previous: null });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = replicateClient({ Authorization: "Bearer r8_secret_token" }, request);
    await expect(client.probe()).resolves.toMatchObject({ status: "ok", username: "cryppadotta" });
    await expect(client.invoke("replicate_get_account", {})).resolves.toMatchObject({ username: "cryppadotta" });
    await expect(client.invoke("replicate_list_models", { cursor: "c1" })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("replicate_get_model", { owner: "black-forest-labs", name: "flux-schnell" })).resolves.toMatchObject({ name: "flux-schnell" });
    await expect(client.invoke("replicate_list_collections", { cursor: "c2" })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("replicate_list_hardware", {})).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("replicate_list_predictions", { cursor: "c3" })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("replicate_get_prediction", { predictionId: "pred_123" })).resolves.toMatchObject({ id: "pred_123" });
    await expect(
      client.invoke("replicate_create_prediction", {
        owner: "black-forest-labs",
        name: "flux-schnell",
        input: { prompt: "a paperclip" },
        webhook: "https://example.com/hook",
        webhookEventsFilter: ["completed"],
      }),
    ).resolves.toMatchObject({ id: "pred_123" });
    await expect(client.invoke("replicate_cancel_prediction", { predictionId: "pred_123" })).resolves.toMatchObject({ id: "pred_123" });

    expect(calls).toEqual([
      { url: "https://api.replicate.com/v1/account", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/account", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/models?cursor=c1", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/models/black-forest-labs/flux-schnell", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/collections?cursor=c2", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/hardware", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/predictions?cursor=c3", method: "GET", auth: "Bearer r8_secret_token", body: null },
      { url: "https://api.replicate.com/v1/predictions/pred_123", method: "GET", auth: "Bearer r8_secret_token", body: null },
      {
        url: "https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions",
        method: "POST",
        auth: "Bearer r8_secret_token",
        body: { input: { prompt: "a paperclip" }, webhook: "https://example.com/hook", webhook_events_filter: ["completed"] },
      },
      {
        url: "https://api.replicate.com/v1/predictions/pred_123/cancel",
        method: "POST",
        auth: "Bearer r8_secret_token",
        body: {},
      },
    ]);
  });

  it("rejects missing credentials, invalid inputs, unknown keys, path traversal, and unknown tools", async () => {
    expect(() => replicateClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Replicate/i);
    const client = replicateClient({ Authorization: "Bearer r8_token" }, async () => jsonResponse({}));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["replicate_get_account", { extra: true }],
      ["replicate_list_models", { extra: true }],
      ["replicate_get_model", { owner: "../etc", name: "flux" }],
      ["replicate_get_model", { owner: "org", name: "a..b" }],
      ["replicate_get_prediction", { predictionId: "../pred" }],
      ["replicate_create_prediction", { owner: "org", name: "model", input: {}, webhook: "not-a-url" }],
      ["replicate_cancel_prediction", { predictionId: "" }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 422, details: { code: "replicate_arguments_invalid" } });
    }
    await expect(client.invoke("replicate_delete_model", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "replicate_tool_not_found" },
    });
  });

  it("handles HTTP errors, incomplete 2xx writes, redaction, 4 MiB limit, and timeouts", async () => {
    const secret = "r8_ultra_secret_999";
    const client401 = replicateClient({ Authorization: `Bearer ${secret}` }, async () => new Response("unauthorized", { status: 401 }));
    await expect(client401.invoke("replicate_get_account", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "replicate_request_failed" },
    });

    const clientRedaction = replicateClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ username: `leaked ${secret}` }),
    );
    const out = await clientRedaction.invoke("replicate_get_account", {});
    expect(JSON.stringify(out)).not.toContain(secret);

    const clientBadHardware = replicateClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ not: "array" }),
    );
    await expect(clientBadHardware.invoke("replicate_list_hardware", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "replicate_invalid_response" },
    });

    const clientIncompleteWrite = replicateClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ status: "starting" }),
    );
    await expect(
      clientIncompleteWrite.invoke("replicate_create_prediction", { owner: "org", name: "model", input: {} }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "replicate_outcome_unknown" },
    });

    const overLimit = replicateClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("replicate_get_account", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "replicate_output_limit" },
    });

    const expired = replicateClient({ Authorization: `Bearer ${secret}` }, async () => jsonResponse({}), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("replicate_get_account", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "replicate_deadline_exceeded" },
    });
  });
});
