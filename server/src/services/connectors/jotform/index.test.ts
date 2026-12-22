import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  JOTFORM_API_URL,
  JOTFORM_METHOD,
  JOTFORM_TOOLS,
  isCurrentJotformCatalogEntry,
  isJotformConnection,
  jotformClient,
  jotformRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("Jotform REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "jotform", connectionMethodKey: JOTFORM_METHOD, url: JOTFORM_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "jotform", connectionMethodKey: JOTFORM_METHOD, url: `${JOTFORM_API_URL}/` },
    };
    expect(isJotformConnection(conn)).toBe(true);
    expect(isJotformConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("jotform");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "jotform" } })).toBeUndefined();
    expect(
      isJotformConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "jotform", connectionMethodKey: "oauth", url: JOTFORM_API_URL },
      }),
    ).toBe(false);

    expect(JOTFORM_TOOLS).toHaveLength(8);
    const readTools = JOTFORM_TOOLS.filter((t) => jotformRisk(t.name) === "read");
    const writeTools = JOTFORM_TOOLS.filter((t) => jotformRisk(t.name) === "write");
    expect(readTools).toHaveLength(7);
    expect(writeTools).toHaveLength(1);
    expect(writeTools[0]?.name).toBe("jotform_create_form_submission");

    for (const tool of JOTFORM_TOOLS) {
      const risk = jotformRisk(tool.name);
      expect(
        isCurrentJotformCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentJotformCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(jotformRisk("jotform_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 8 tools with exact URLs, query params, methods, bodies, and APIKEY header", async () => {
    const calls: Array<{
      url: string;
      method: string;
      apiKey: string | null;
      authorization: string | null;
      body: string | null;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        apiKey: headers.get("apikey"),
        authorization: headers.get("authorization"),
        body: typeof init.body === "string" ? init.body : null,
      });
      if (url.endsWith("/user")) return jsonResponse({ responseCode: 200, content: { username: "Dotta_dotta", account_type: "FREE" } });
      if (url.endsWith("/user/usage")) return jsonResponse({ responseCode: 200, content: { submissions: "0", form_count: "1" } });
      if (url.includes("/user/forms")) return jsonResponse({ responseCode: 200, content: [{ id: "263460344095154", title: "Title Me" }] });
      if (url.endsWith("/form/263460344095154")) return jsonResponse({ responseCode: 200, content: { id: "263460344095154", title: "Title Me" } });
      if (url.endsWith("/form/263460344095154/questions")) return jsonResponse({ responseCode: 200, content: { "3": { text: "Name" } } });
      if (url.includes("/form/263460344095154/submissions") && init.method === "POST") {
        return jsonResponse({ responseCode: 200, content: { submissionID: "987654321", URL: "https://api.jotform.com/submission/987654321" } });
      }
      if (url.includes("/form/263460344095154/submissions")) {
        return jsonResponse({ responseCode: 200, content: [{ id: "987654321", status: "ACTIVE" }] });
      }
      if (url.endsWith("/submission/987654321")) return jsonResponse({ responseCode: 200, content: { id: "987654321", form_id: "263460344095154" } });
      return jsonResponse({ responseCode: 404 }, 404);
    };

    const client = jotformClient({ APIKEY: "jf-secret-key-123" }, request);
    await expect(client.probe()).resolves.toMatchObject({ status: "ok", username: "Dotta_dotta" });
    await expect(client.invoke("jotform_get_user", {})).resolves.toMatchObject({ username: "Dotta_dotta" });
    await expect(client.invoke("jotform_get_usage", {})).resolves.toMatchObject({ form_count: "1" });
    await expect(client.invoke("jotform_list_forms", { offset: 5, limit: 10, orderby: "created_at" })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("jotform_get_form", { formId: "263460344095154" })).resolves.toMatchObject({ id: "263460344095154" });
    await expect(client.invoke("jotform_list_form_questions", { formId: "263460344095154" })).resolves.toMatchObject({ formId: "263460344095154" });
    await expect(client.invoke("jotform_list_form_submissions", { formId: "263460344095154", offset: 0, limit: 5, orderby: "id" })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("jotform_get_submission", { submissionId: "987654321" })).resolves.toMatchObject({ id: "987654321" });
    await expect(
      client.invoke("jotform_create_form_submission", { formId: "263460344095154", answers: { "3": "Ada", "4": "ada@example.com" } }),
    ).resolves.toMatchObject({ formId: "263460344095154", submissionID: "987654321" });

    expect(calls).toEqual([
      { url: "https://api.jotform.com/user", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/user", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/user/usage", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/user/forms?offset=5&limit=10&orderby=created_at", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/form/263460344095154", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/form/263460344095154/questions", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/form/263460344095154/submissions?offset=0&limit=5&orderby=id", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      { url: "https://api.jotform.com/submission/987654321", method: "GET", apiKey: "jf-secret-key-123", authorization: null, body: null },
      {
        url: "https://api.jotform.com/form/263460344095154/submissions",
        method: "POST",
        apiKey: "jf-secret-key-123",
        authorization: null,
        body: "submission%5B3%5D=Ada&submission%5B4%5D=ada%40example.com",
      },
    ]);
  });

  it("rejects missing credentials, invalid inputs, unknown keys, path traversal, and unknown tools", async () => {
    expect(() => jotformClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Jotform/i);
    expect(() => jotformClient({ APIKEY: "bad\r\nkey" }, async () => jsonResponse({}))).toThrow(/Reconnect Jotform/i);

    const client = jotformClient({ APIKEY: "jf-key" }, async () => jsonResponse({ content: {} }));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["jotform_get_user", { extra: true }],
      ["jotform_get_usage", { extra: true }],
      ["jotform_list_forms", { limit: 101 }],
      ["jotform_list_forms", { orderby: "invalid" }],
      ["jotform_get_form", { formId: "../123" }],
      ["jotform_get_form", { formId: "abc" }],
      ["jotform_list_form_questions", { formId: "" }],
      ["jotform_list_form_submissions", { formId: "123", limit: 0 }],
      ["jotform_get_submission", { submissionId: "../999" }],
      ["jotform_create_form_submission", { formId: "123", answers: {} }],
      ["jotform_create_form_submission", { formId: "123", answers: { "bad[key]": "x" } }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 422, details: { code: "jotform_arguments_invalid" } });
    }
    await expect(client.invoke("jotform_delete_form", { formId: "123" })).rejects.toMatchObject({
      status: 404,
      details: { code: "jotform_tool_not_found" },
    });
  });

  it("handles HTTP errors, incomplete 2xx writes, redaction, 4 MiB limit, and timeouts", async () => {
    const secret = "jf-ultra-secret-999";
    const client401 = jotformClient({ APIKEY: secret }, async () => new Response("unauthorized", { status: 401 }));
    await expect(client401.invoke("jotform_get_user", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "jotform_request_failed" },
    });

    const client404 = jotformClient({ APIKEY: secret }, async () => new Response("not found", { status: 404 }));
    await expect(client404.invoke("jotform_get_form", { formId: "123" })).rejects.toMatchObject({
      status: 404,
      details: { code: "jotform_request_failed" },
    });

    const clientRedaction = jotformClient({ APIKEY: secret }, async () =>
      jsonResponse({ responseCode: 200, content: { username: `leaked ${secret}` } }),
    );
    const out = await clientRedaction.invoke("jotform_get_user", {});
    expect(JSON.stringify(out)).not.toContain(secret);

    // Non-array 502 guard on list_forms
    const clientBadList = jotformClient({ APIKEY: secret }, async () =>
      jsonResponse({ responseCode: 200, content: { not: "an-array" } }),
    );
    await expect(clientBadList.invoke("jotform_list_forms", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "jotform_invalid_response" },
    });

    // Incomplete 2xx write returns jotform_outcome_unknown
    const clientIncompleteWrite = jotformClient({ APIKEY: secret }, async () =>
      jsonResponse({ responseCode: 200, content: {} }),
    );
    await expect(
      clientIncompleteWrite.invoke("jotform_create_form_submission", { formId: "123", answers: { "3": "Ada" } }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "jotform_outcome_unknown" },
    });

    // 4 MiB output limit on read
    const overLimit = jotformClient({ APIKEY: secret }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("jotform_get_user", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "jotform_output_limit" },
    });

    // Expired deadlineAt
    const expired = jotformClient({ APIKEY: secret }, async () => jsonResponse({ content: {} }), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("jotform_get_user", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "jotform_deadline_exceeded" },
    });

    // Pagination beyond 10,000 offset succeeds
    const seenUrls: string[] = [];
    const paged = jotformClient({ APIKEY: secret }, async (input) => {
      seenUrls.push(String(input));
      return jsonResponse({ content: [{ id: "99999", form_id: "123", status: "ACTIVE" }] });
    });
    const laterPage = await paged.invoke("jotform_list_form_submissions", { formId: "123", offset: 15_000, limit: 50 });
    expect(seenUrls[0]).toContain("offset=15000");
    expect(seenUrls[0]).toContain("limit=50");
    expect((laterPage as { count: number }).count).toBe(1);
  });
});
