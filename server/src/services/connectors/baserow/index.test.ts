import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  BASEROW_API_URL,
  BASEROW_METHOD,
  BASEROW_TOOLS,
  baserowClient,
  baserowRisk,
  isBaserowConnection,
  isCurrentBaserowCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_TOKEN = "br_live_secret_token_9876543210";

describe("Baserow REST connector", () => {
  it("matches only host-pinned Baserow connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "baserow",
        connectionMethodKey: BASEROW_METHOD,
        url: BASEROW_API_URL,
      },
    };
    expect(isBaserowConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("baserow");
    expect(isBaserowConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "baserow", connectionMethodKey: BASEROW_METHOD, url: "https://evil.example.com" },
    })).toBe(false);
    expect(isBaserowConnection({
      transport: "mcp_remote",
      config: { sourceTemplateKey: "baserow", connectionMethodKey: BASEROW_METHOD, url: BASEROW_API_URL },
    })).toBe(false);

    expect(BASEROW_TOOLS.map((tool) => tool.name)).toEqual([
      "baserow_list_fields",
      "baserow_list_rows",
      "baserow_get_row",
      "baserow_create_row",
      "baserow_update_row",
      "baserow_delete_row",
    ]);

    for (const tool of BASEROW_TOOLS) {
      const risk = baserowRisk(tool.name);
      expect(isCurrentBaserowCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(baserowRisk("baserow_unknown")).toBe("destructive");
  });

  it("sends Token authorization header and executes probe plus all 6 read and write tools", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = baserowClient({ Authorization: `Token ${TEST_TOKEN}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      const parsedBody = typeof init.body === "string" && init.body ? JSON.parse(init.body) : null;
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: parsedBody,
      });

      if (url === `${BASEROW_API_URL}/api/database/tokens/check/`) {
        return jsonResponse({ token: "OK" });
      }
      if (url === `${BASEROW_API_URL}/api/database/fields/table/42/`) {
        return jsonResponse([
          {
            id: 101,
            name: "Name",
            type: "text",
            primary: true,
            read_only: false,
            description: "Primary title",
          },
          {
            id: 102,
            name: "Status",
            type: "single_select",
            primary: false,
            read_only: false,
            description: null,
            select_options: [{ id: 1, value: "Open", color: "blue" }],
          },
        ]);
      }
      if (url.startsWith(`${BASEROW_API_URL}/api/database/rows/table/42/?`)) {
        if ((init.method ?? "GET") === "POST") {
          return jsonResponse({ id: 9, order: "9.0", Name: "New Row", Status: "Open" }, 200);
        }
        return jsonResponse({
          count: 1,
          next: null,
          previous: null,
          results: [{ id: 7, order: "1.0", Name: "Alpha", Status: "Open" }],
        });
      }
      if (url === `${BASEROW_API_URL}/api/database/rows/table/42/7/?user_field_names=true`) {
        if ((init.method ?? "GET") === "PATCH") {
          return jsonResponse({ id: 7, order: "1.0", Name: "Alpha Updated" });
        }
        return jsonResponse({ id: 7, order: "1.0", Name: "Alpha" });
      }
      if (url === `${BASEROW_API_URL}/api/database/rows/table/42/7/` && init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${init.method ?? "GET"} ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, token: "OK" });

    const fields = await client.invoke("baserow_list_fields", { tableId: 42 });
    expect(fields).toEqual({
      tableId: 42,
      fields: [
        { id: 101, name: "Name", type: "text", primary: true, readOnly: false, description: "Primary title" },
        {
          id: 102,
          name: "Status",
          type: "single_select",
          primary: false,
          readOnly: false,
          description: null,
          selectOptions: [{ id: 1, value: "Open", color: "blue" }],
        },
      ],
    });

    const defaultRows = await client.invoke("baserow_list_rows", { tableId: 42 });
    expect(defaultRows).toEqual({
      tableId: 42,
      count: 1,
      next: null,
      previous: null,
      results: [{ id: 7, order: "1.0", Name: "Alpha", Status: "Open" }],
    });

    await client.invoke("baserow_list_rows", {
      tableId: 42,
      page: 2,
      size: 5,
      search: "Alpha",
      orderBy: "-Due date (UTC),客户",
    });

    expect(await client.invoke("baserow_get_row", { tableId: 42, rowId: 7 })).toEqual({
      id: 7,
      order: "1.0",
      Name: "Alpha",
    });

    expect(await client.invoke("baserow_create_row", {
      tableId: 42,
      fields: { Name: "New Row", Status: "Open" },
    })).toEqual({ id: 9, order: "9.0", Name: "New Row", Status: "Open" });

    expect(await client.invoke("baserow_update_row", {
      tableId: 42,
      rowId: 7,
      fields: { Name: "Alpha Updated" },
    })).toEqual({ id: 7, order: "1.0", Name: "Alpha Updated" });

    expect(await client.invoke("baserow_delete_row", { tableId: 42, rowId: 7 })).toEqual({
      deleted: true,
      tableId: 42,
      rowId: 7,
    });

    expect(calls.every((call) => call.auth === `Token ${TEST_TOKEN}`)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${BASEROW_API_URL}/api/database/tokens/check/`,
      `GET ${BASEROW_API_URL}/api/database/fields/table/42/`,
      `GET ${BASEROW_API_URL}/api/database/rows/table/42/?user_field_names=true&page=1&size=20`,
      `GET ${BASEROW_API_URL}/api/database/rows/table/42/?user_field_names=true&page=2&size=5&search=Alpha&order_by=-Due+date+%28UTC%29%2C%E5%AE%A2%E6%88%B7`,
      `GET ${BASEROW_API_URL}/api/database/rows/table/42/7/?user_field_names=true`,
      `POST ${BASEROW_API_URL}/api/database/rows/table/42/?user_field_names=true`,
      `PATCH ${BASEROW_API_URL}/api/database/rows/table/42/7/?user_field_names=true`,
      `DELETE ${BASEROW_API_URL}/api/database/rows/table/42/7/`,
    ]);
    expect(calls[5]?.body).toEqual({ Name: "New Row", Status: "Open" });
    expect(calls[6]?.body).toEqual({ Name: "Alpha Updated" });
  });

  it("rejects invalid and unknown-key inputs across all 6 tools without sending upstream requests", async () => {
    let calls = 0;
    const client = baserowClient({ Authorization: `Bearer ${TEST_TOKEN}` }, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["baserow_list_fields", { tableId: 0 }],
      ["baserow_list_fields", { tableId: 42, extra: true }],
      ["baserow_list_rows", { tableId: -1 }],
      ["baserow_list_rows", { tableId: 42, size: 201 }],
      ["baserow_list_rows", { tableId: 42, orderBy: "Name, -" }],
      ["baserow_list_rows", { tableId: 42, orderBy: "Name\nInjected" }],
      ["baserow_list_rows", { tableId: 42, extra: "nope" }],
      ["baserow_get_row", { tableId: 42, rowId: 0 }],
      ["baserow_get_row", { tableId: 42, rowId: 1, extra: true }],
      ["baserow_create_row", { tableId: 42, fields: {} }],
      ["baserow_create_row", { tableId: 42, fields: { Name: "ok" }, extra: true }],
      ["baserow_update_row", { tableId: 42, rowId: 0, fields: { Name: "ok" } }],
      ["baserow_update_row", { tableId: 42, rowId: 1, fields: {} }],
      ["baserow_update_row", { tableId: 42, rowId: 1, fields: { Name: "ok" }, extra: true }],
      ["baserow_delete_row", { tableId: 42, rowId: -5 }],
      ["baserow_delete_row", { tableId: 42, rowId: 1, extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "baserow_arguments_invalid" },
      });
    }

    await expect(client.invoke("baserow_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "baserow_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed lists, redacts tokens on HTTP errors, enforces 4 MiB cap, and distinguishes pre-aborted vs in-flight write timeouts", async () => {
    const badList = baserowClient({ Authorization: `Token ${TEST_TOKEN}` }, async () =>
      jsonResponse({ count: 1, next: null, previous: null, results: [null] }),
    );
    await expect(badList.invoke("baserow_list_rows", { tableId: 42 })).rejects.toMatchObject({
      status: 502,
      details: { code: "baserow_invalid_response" },
    });

    const badFields = baserowClient({ Authorization: `Token ${TEST_TOKEN}` }, async () =>
      jsonResponse([{ id: "not-a-number" }]),
    );
    await expect(badFields.invoke("baserow_list_fields", { tableId: 42 })).rejects.toMatchObject({
      status: 502,
      details: { code: "baserow_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "baserow_unauthorized"],
      [403, 403, "baserow_forbidden"],
      [404, 404, "baserow_not_found"],
      [400, 422, "baserow_arguments_invalid"],
      [422, 422, "baserow_arguments_invalid"],
      [429, 429, "baserow_rate_limited"],
      [500, 502, "baserow_request_failed"],
    ] as const) {
      const failing = baserowClient({ Authorization: `Token ${TEST_TOKEN}` }, async () =>
        jsonResponse({ detail: `Rejected Token ${TEST_TOKEN} in request` }, status),
      );
      const err = await failing.invoke("baserow_get_row", { tableId: 42, rowId: 1 }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_TOKEN);
      expect(err.message).not.toContain("br_live_");
    }

    const huge = baserowClient(
      { Authorization: `Token ${TEST_TOKEN}` },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 64));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(huge.invoke("baserow_list_rows", { tableId: 42 })).rejects.toMatchObject({
      status: 502,
      details: { code: "baserow_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    let preAbortedCalls = 0;
    const preAbortedClient = baserowClient(
      { Authorization: `Token ${TEST_TOKEN}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse({ id: 1 });
      },
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(preAbortedClient.invoke("baserow_create_row", {
      tableId: 42,
      fields: { Name: "Never sent" },
    })).rejects.toMatchObject({
      status: 504,
      details: { code: "baserow_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const writeAbort = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slowWrite = baserowClient(
      { Authorization: `Token ${TEST_TOKEN}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      writeAbort.signal,
      Date.now() + 5_000,
    );
    const pendingWrite = slowWrite.invoke("baserow_create_row", {
      tableId: 42,
      fields: { Name: "In flight" },
    });
    await dispatchedPromise;
    writeAbort.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "baserow_outcome_unknown" },
    });
    expect(signalAborted).toBe(true);
  });
});
