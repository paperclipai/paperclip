import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  CHECKLY_TOOLS,
  checklyClient,
  checklyRisk,
  isChecklyConnection,
  isCurrentChecklyCatalogEntry,
} from "./index.js";

const ACCOUNT_ID = "d30be4b0-553b-4bd2-bc73-44e572e4f37b";
const CHECK_ID = "d11622ca-2a5a-4195-a33e-1edd5eae1740";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Checkly REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const connection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "checkly",
        connectionMethodKey: "rest-api-key",
        url: "https://api.checklyhq.com/v1",
        methodConfig: { accountId: ACCOUNT_ID },
      },
    };
    expect(isChecklyConnection(connection)).toBe(true);
    expect(restConnectorFor(connection)?.sourceTemplateKey).toBe("checkly");
    expect(
      isChecklyConnection({
        ...connection,
        config: { ...connection.config, url: "https://evil.example.com/v1" },
      }),
    ).toBe(false);
    expect(CHECKLY_TOOLS).toHaveLength(8);
    for (const tool of CHECKLY_TOOLS) {
      const riskLevel = checklyRisk(tool.name);
      expect(["read", "write"]).toContain(riskLevel);
      expect(
        isCurrentChecklyCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentChecklyCatalogEntry({
        toolName: "checkly_unknown",
        versionHash: "bad",
        schemaHash: "bad",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("dispatches probe and all 8 tools with exact URLs, methods, bodies, Bearer auth, and X-Checkly-Account header", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      accountHeader: string | null;
      body: unknown;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
        accountHeader: headers.get("x-checkly-account"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.includes(`/check-results/${CHECK_ID}`)) return jsonResponse([{ id: "res-1", hasFailures: false }]);
      if (url.includes("/checks/api") && init.method === "POST") return jsonResponse({ id: CHECK_ID, name: "New API Check" }, 201);
      if (url.includes(`/checks/${CHECK_ID}`) && init.method === "PUT") return jsonResponse({ id: CHECK_ID, muted: true });
      if (url.includes(`/checks/${CHECK_ID}`)) return jsonResponse({ id: CHECK_ID, name: "Paperclip Test Check", checkType: "API" });
      if (url.includes("/checks")) return jsonResponse([{ id: CHECK_ID, name: "Paperclip Test Check" }]);
      if (url.includes("/check-groups")) return jsonResponse([{ id: 1, name: "Core" }]);
      if (url.includes("/alert-channels")) return jsonResponse([{ id: 541400, type: "EMAIL" }]);
      if (url.includes("/dashboards")) return jsonResponse([{ dashboardId: "dash-1" }]);
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = checklyClient({ Authorization: "Bearer cu_secret_token_123" }, request, ACCOUNT_ID);

    await expect(client.probe()).resolves.toEqual({ status: "ok", accountId: ACCOUNT_ID, sampleCheckCount: 1 });
    await expect(client.invoke("checkly_list_checks", { limit: 10, page: 1 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("checkly_get_check", { checkId: CHECK_ID })).resolves.toMatchObject({ id: CHECK_ID });
    await expect(
      client.invoke("checkly_list_check_results", { checkId: CHECK_ID, limit: 5, hasFailures: false }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("checkly_list_check_groups", { limit: 5 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("checkly_list_alert_channels", { limit: 5 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("checkly_list_dashboards", { limit: 5 })).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("checkly_create_api_check", {
        name: "New API Check",
        url: "https://example.com/health",
        method: "GET",
        frequency: 10,
        locations: ["eu-west-1"],
        tags: ["smoke"],
      }),
    ).resolves.toMatchObject({ id: CHECK_ID });
    await expect(
      client.invoke("checkly_update_check", { checkId: CHECK_ID, muted: true }),
    ).resolves.toMatchObject({ id: CHECK_ID, muted: true });

    expect(calls).toHaveLength(9);
    for (const call of calls) {
      expect(call.authorization).toBe("Bearer cu_secret_token_123");
      expect(call.accountHeader).toBe(ACCOUNT_ID);
    }
    expect(calls[1].url).toBe("https://api.checklyhq.com/v1/checks?limit=10&page=1");
    expect(calls[3].url).toBe(`https://api.checklyhq.com/v1/check-results/${CHECK_ID}?limit=5&hasFailures=false`);
    expect(calls[7].method).toBe("POST");
    expect(calls[7].body).toMatchObject({
      name: "New API Check",
      checkType: "API",
      frequency: 10,
      locations: ["eu-west-1"],
      request: { method: "GET", url: "https://example.com/health" },
      tags: ["smoke"],
    });
    expect(calls[8].method).toBe("PUT");
    expect(calls[8].body).toEqual({ muted: true });
  });

  it("rejects missing credentials, invalid accountId, invalid inputs, path traversal, empty updates, and unknown tools", async () => {
    expect(() => checklyClient({}, fetch, ACCOUNT_ID)).toThrow(/missing/i);
    expect(() => checklyClient({ Authorization: "Bearer cu_key" }, fetch, "not-a-uuid")).toThrow(/Account ID/i);

    const client = checklyClient({ Authorization: "Bearer cu_key" }, async () => jsonResponse([]), ACCOUNT_ID);

    await expect(client.invoke("checkly_list_checks", { extra: true })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("checkly_get_check", { checkId: "../etc/passwd" })).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("checkly_create_api_check", { name: "Bad", url: "ftp://example.com" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("checkly_update_check", { checkId: CHECK_ID })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("checkly_nonexistent", {})).rejects.toMatchObject({ status: 404 });
  });

  it("handles HTTP errors, malformed lists, incomplete 2xx writes, redaction, 4 MiB limit, and mid-flight cancellation", async () => {
    const secret = "cu_super_secret_99";

    const unauth = checklyClient(
      { Authorization: `Bearer ${secret}` },
      async () => new Response(`denied ${secret}`, { status: 401 }),
      ACCOUNT_ID,
    );
    await expect(unauth.probe()).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 401 && !String(err.message).includes(secret);
    });

    const leakInResponse = checklyClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ id: CHECK_ID, name: `echo ${secret}` }),
      ACCOUNT_ID,
    );
    const out = await leakInResponse.invoke("checkly_get_check", { checkId: CHECK_ID });
    expect(JSON.stringify(out)).not.toContain(secret);

    const badList = checklyClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ not: "array" }),
      ACCOUNT_ID,
    );
    await expect(badList.invoke("checkly_list_checks", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "checkly_invalid_response" },
    });

    const incompleteWrite = checklyClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ name: "Missing ID" }),
      ACCOUNT_ID,
    );
    await expect(
      incompleteWrite.invoke("checkly_create_api_check", { name: "Test", url: "https://example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "checkly_outcome_unknown" },
    });

    const overLimit = checklyClient(
      { Authorization: `Bearer ${secret}` },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
      ACCOUNT_ID,
    );
    await expect(overLimit.invoke("checkly_list_checks", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "checkly_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inFlight = checklyClient(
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
      ACCOUNT_ID,
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(inFlight.invoke("checkly_list_checks", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "checkly_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
