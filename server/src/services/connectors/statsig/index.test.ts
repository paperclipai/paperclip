import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  STATSIG_API_URL,
  STATSIG_METHOD,
  statsigClient,
  statsigRisk,
  isCurrentStatsigCatalogEntry,
  type StatsigRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer console-secret-key-xyz" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Statsig Console REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const connector = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "statsig",
        connectionMethodKey: STATSIG_METHOD,
        url: STATSIG_API_URL,
      },
    });
    expect(connector).toBeDefined();
    expect(connector!.sourceTemplateKey).toBe("statsig");
    expect(connector!.tools).toHaveLength(8);
    expect(connector!.risk("statsig_list_gates")).toBe("read");
    expect(connector!.risk("statsig_create_gate")).toBe("write");
    expect(connector!.risk("statsig_update_gate")).toBe("write");
    expect(statsigRisk("unknown_tool")).toBe("destructive");
    expect(isCurrentStatsigCatalogEntry({ toolName: "statsig_list_gates", versionHash: "stale", schemaHash: null, riskLevel: "read" })).toBe(false);
  });

  it("probes and invokes all 8 tools with exact URLs, STATSIG-API-KEY header, and decoded JSON bodies", async () => {
    const captured: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    const request: StatsigRequest = async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      captured.push({ url, method: String(init.method), headers, body });
      if (url.includes("/gates/paperclip_test_gate")) {
        return jsonResponse({ data: { id: "paperclip_test_gate", name: "paperclip_test_gate", isEnabled: true } });
      }
      if (url.includes("/experiments/exp_1")) {
        return jsonResponse({ data: { id: "exp_1", name: "Checkout Test", status: "active" } });
      }
      if (init.method === "POST" && url.endsWith("/gates")) {
        return jsonResponse({ data: { id: "new_gate", name: "new_gate", isEnabled: false } });
      }
      return jsonResponse({
        data: [{ id: "paperclip_test_gate", name: "paperclip_test_gate", isEnabled: true }],
        pagination: { itemsPerPage: 10, pageNumber: 1, totalItems: 1 },
      });
    };

    const client = statsigClient(HEADERS, request);

    const probed = await client.probe();
    expect(probed).toMatchObject({ ok: true, gateCountSample: 1 });

    await client.invoke("statsig_list_gates", { limit: 10, page: 2 });
    await client.invoke("statsig_get_gate", { id: "paperclip_test_gate" });
    await client.invoke("statsig_list_experiments", { limit: 25, page: 1 });
    await client.invoke("statsig_get_experiment", { id: "exp_1" });
    await client.invoke("statsig_list_dynamic_configs", { limit: 15, page: 1 });
    await client.invoke("statsig_list_segments", { limit: 20, page: 1 });
    await client.invoke("statsig_create_gate", {
      name: "new_gate",
      description: "Created by test",
      idType: "userID",
      isEnabled: false,
      tags: ["qa"],
    });
    await client.invoke("statsig_update_gate", {
      id: "paperclip_test_gate",
      isEnabled: true,
      description: "Updated desc",
    });

    expect(captured).toHaveLength(9);
    for (const call of captured) {
      expect(call.headers["STATSIG-API-KEY"]).toBe("console-secret-key-xyz");
      expect(call.headers.Authorization).toBeUndefined();
    }
    expect(captured[0]).toMatchObject({ url: `${STATSIG_API_URL}/gates?limit=1`, method: "GET" });
    expect(captured[1]).toMatchObject({ url: `${STATSIG_API_URL}/gates?limit=10&page=2`, method: "GET" });
    expect(captured[2]).toMatchObject({ url: `${STATSIG_API_URL}/gates/paperclip_test_gate`, method: "GET" });
    expect(captured[3]).toMatchObject({ url: `${STATSIG_API_URL}/experiments?limit=25&page=1`, method: "GET" });
    expect(captured[4]).toMatchObject({ url: `${STATSIG_API_URL}/experiments/exp_1`, method: "GET" });
    expect(captured[5]).toMatchObject({ url: `${STATSIG_API_URL}/dynamic_configs?limit=15&page=1`, method: "GET" });
    expect(captured[6]).toMatchObject({ url: `${STATSIG_API_URL}/segments?limit=20&page=1`, method: "GET" });
    expect(captured[7]).toMatchObject({
      url: `${STATSIG_API_URL}/gates`,
      method: "POST",
      body: { name: "new_gate", description: "Created by test", idType: "userID", isEnabled: false, tags: ["qa"] },
    });
    expect(captured[8]).toMatchObject({
      url: `${STATSIG_API_URL}/gates/paperclip_test_gate`,
      method: "PATCH",
      body: { isEnabled: true, description: "Updated desc" },
    });
  });

  it("rejects missing credentials, path traversal IDs, and invalid tool arguments", async () => {
    let calls = 0;
    const noop: StatsigRequest = async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    };
    expect(() => statsigClient({}, noop)).toThrow(/Reconnect Statsig/);

    const client = statsigClient(HEADERS, noop);
    await expect(client.invoke("statsig_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("statsig_get_gate", { id: "../experiments" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("statsig_get_gate", { id: "." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("statsig_get_gate", { id: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("statsig_get_experiment", { id: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("statsig_update_gate", { id: ".", isEnabled: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("statsig_update_gate", { id: "paperclip_test_gate" })).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, non-array lists, incomplete 2xx writes, 4 MiB limit, and deadline exceeded", async () => {
    const unauth = statsigClient(HEADERS, async () => jsonResponse({ error: "bad key" }, 401));
    await expect(unauth.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = statsigClient(HEADERS, async () => jsonResponse({ error: "slow" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const nonArray = statsigClient(HEADERS, async () => jsonResponse({ data: { not: "array" } }, 200));
    await expect(nonArray.probe()).rejects.toMatchObject({ status: 502, details: { code: "statsig_invalid_response" } });

    const incompleteWrite = statsigClient(HEADERS, async () => jsonResponse({ message: "ok", data: {} }, 200));
    await expect(incompleteWrite.invoke("statsig_create_gate", { name: "g1" })).rejects.toMatchObject({
      status: 502,
      details: { code: "statsig_outcome_unknown" },
    });

    const emptyWrite204 = statsigClient(HEADERS, async () => new Response(null, { status: 204 }));
    await expect(
      emptyWrite204.invoke("statsig_update_gate", { id: "paperclip_test_gate", isEnabled: false }),
    ).rejects.toMatchObject({ status: 502, details: { code: "statsig_outcome_unknown" } });

    const oversized = statsigClient(
      HEADERS,
      async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({ status: 502, details: { code: "statsig_output_limit" } });

    const expired = statsigClient(
      HEADERS,
      async () => jsonResponse({ data: [] }),
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expired.probe()).rejects.toMatchObject({ status: 504, details: { code: "statsig_deadline_exceeded" } });
  });
});
