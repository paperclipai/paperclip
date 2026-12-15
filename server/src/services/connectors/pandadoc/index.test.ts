import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  PANDADOC_API_URL,
  PANDADOC_METHOD,
  PANDADOC_TOOLS,
  isCurrentPandadocCatalogEntry,
  isPandadocConnection,
  pandadocClient,
  pandadocRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("PandaDoc REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "pandadoc", connectionMethodKey: PANDADOC_METHOD, url: PANDADOC_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "pandadoc", connectionMethodKey: PANDADOC_METHOD, url: `${PANDADOC_API_URL}/` },
    };
    expect(isPandadocConnection(conn)).toBe(true);
    expect(isPandadocConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("pandadoc");
    expect(restConnectorFor({ transport: "mcp", config: { sourceTemplateKey: "pandadoc" } })).toBeUndefined();
    expect(
      isPandadocConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "pandadoc", connectionMethodKey: "oauth", url: PANDADOC_API_URL },
      }),
    ).toBe(false);

    expect(PANDADOC_TOOLS).toHaveLength(9);
    expect(PANDADOC_TOOLS.filter((t) => pandadocRisk(t.name) === "read")).toHaveLength(6);
    expect(PANDADOC_TOOLS.filter((t) => pandadocRisk(t.name) === "write").map((t) => t.name)).toEqual([
      "pandadoc_create_document_from_template",
      "pandadoc_send_document",
      "pandadoc_create_contact",
    ]);

    for (const tool of PANDADOC_TOOLS) {
      const risk = pandadocRisk(tool.name);
      expect(
        isCurrentPandadocCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentPandadocCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(pandadocRisk("pandadoc_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 9 tools with exact URLs, query params, methods, bodies, and API-Key auth", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.includes("/templates?")) return jsonResponse({ results: [{ id: "tpl_1", name: "NDA" }] });
      if (url.includes("/documents/folders")) return jsonResponse({ results: [{ uuid: "fld_1", name: "Sales" }] });
      if (url.endsWith("/documents/tAtCf8LT8Eay4jVqSRgn79/details")) return jsonResponse({ id: "tAtCf8LT8Eay4jVqSRgn79", ref_number: "REF-1" });
      if (url.endsWith("/documents/tAtCf8LT8Eay4jVqSRgn79/send")) return jsonResponse({ id: "tAtCf8LT8Eay4jVqSRgn79", status: "document.sent" });
      if (url.endsWith("/documents/tAtCf8LT8Eay4jVqSRgn79")) return jsonResponse({ id: "tAtCf8LT8Eay4jVqSRgn79", status: "document.draft" });
      if (url.includes("/documents") && init.method === "POST") return jsonResponse({ id: "doc_new", status: "document.uploaded" }, 201);
      if (url.includes("/documents?")) return jsonResponse({ results: [{ id: "tAtCf8LT8Eay4jVqSRgn79" }] });
      if (url.includes("/contacts") && init.method === "POST") return jsonResponse({ id: "ct_1", email: "ada@example.com" }, 201);
      if (url.includes("/contacts?")) return jsonResponse({ results: [{ id: "ct_1", email: "ada@example.com" }] });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = pandadocClient({ Authorization: "API-Key pd_secret_key_123" }, request);
    await expect(client.probe()).resolves.toEqual({ status: "ok", templateSampleCount: 1 });
    await expect(
      client.invoke("pandadoc_list_documents", { q: "Paperclip", status: 0, count: 10, page: 2 }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("pandadoc_get_document", { documentId: "tAtCf8LT8Eay4jVqSRgn79" })).resolves.toMatchObject({
      id: "tAtCf8LT8Eay4jVqSRgn79",
    });
    await expect(
      client.invoke("pandadoc_get_document_details", { documentId: "tAtCf8LT8Eay4jVqSRgn79" }),
    ).resolves.toMatchObject({ ref_number: "REF-1" });
    await expect(client.invoke("pandadoc_list_templates", { q: "NDA", count: 5, page: 1 })).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("pandadoc_list_contacts", { email: "ada@example.com", count: 5, page: 1 }),
    ).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("pandadoc_list_folders", { count: 10, page: 1 })).resolves.toMatchObject({ count: 1 });
    await expect(
      client.invoke("pandadoc_create_document_from_template", {
        name: "Acme NDA",
        templateUuid: "tpl_1",
        recipients: [{ email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", role: "Signer" }],
        tokens: [{ name: "Client.Name", value: "Acme" }],
        tags: ["nda"],
      }),
    ).resolves.toMatchObject({ id: "doc_new" });
    await expect(
      client.invoke("pandadoc_send_document", {
        documentId: "tAtCf8LT8Eay4jVqSRgn79",
        subject: "Please sign",
        message: "Thanks!",
        silent: true,
      }),
    ).resolves.toMatchObject({ id: "tAtCf8LT8Eay4jVqSRgn79", status: "document.sent" });
    await expect(
      client.invoke("pandadoc_create_contact", {
        email: "ada@example.com",
        firstName: "Ada",
        lastName: "Lovelace",
        company: "Analytical Engines",
        jobTitle: "Engineer",
      }),
    ).resolves.toMatchObject({ id: "ct_1" });

    expect(calls).toEqual([
      { url: "https://api.pandadoc.com/public/v1/templates?count=1", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      { url: "https://api.pandadoc.com/public/v1/documents?q=Paperclip&status=0&count=10&page=2", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      { url: "https://api.pandadoc.com/public/v1/documents/tAtCf8LT8Eay4jVqSRgn79", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      { url: "https://api.pandadoc.com/public/v1/documents/tAtCf8LT8Eay4jVqSRgn79/details", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      { url: "https://api.pandadoc.com/public/v1/templates?q=NDA&count=5&page=1", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      { url: "https://api.pandadoc.com/public/v1/contacts?email=ada%40example.com&count=5&page=1", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      { url: "https://api.pandadoc.com/public/v1/documents/folders?count=10&page=1", method: "GET", auth: "API-Key pd_secret_key_123", body: null },
      {
        url: "https://api.pandadoc.com/public/v1/documents",
        method: "POST",
        auth: "API-Key pd_secret_key_123",
        body: {
          name: "Acme NDA",
          template_uuid: "tpl_1",
          recipients: [{ email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", role: "Signer" }],
          tokens: [{ name: "Client.Name", value: "Acme" }],
          tags: ["nda"],
        },
      },
      {
        url: "https://api.pandadoc.com/public/v1/documents/tAtCf8LT8Eay4jVqSRgn79/send",
        method: "POST",
        auth: "API-Key pd_secret_key_123",
        body: { subject: "Please sign", message: "Thanks!", silent: true },
      },
      {
        url: "https://api.pandadoc.com/public/v1/contacts",
        method: "POST",
        auth: "API-Key pd_secret_key_123",
        body: {
          email: "ada@example.com",
          first_name: "Ada",
          last_name: "Lovelace",
          company: "Analytical Engines",
          job_title: "Engineer",
        },
      },
    ]);
  });

  it("rejects missing credentials, invalid inputs, unknown keys, path traversal, and unknown tools", async () => {
    expect(() => pandadocClient({}, async () => jsonResponse({}))).toThrow(/Reconnect PandaDoc/i);
    expect(() => pandadocClient({ Authorization: "Bearer wrong" }, async () => jsonResponse({}))).toThrow(/Reconnect PandaDoc/i);

    const client = pandadocClient({ Authorization: "API-Key pd_key" }, async () => jsonResponse({}));
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["pandadoc_list_documents", { extra: true }],
      ["pandadoc_list_documents", { count: 200 }],
      ["pandadoc_get_document", { documentId: "../etc" }],
      ["pandadoc_get_document_details", { documentId: "a/b" }],
      ["pandadoc_list_contacts", { email: "not-an-email" }],
      ["pandadoc_create_document_from_template", { name: "X", templateUuid: "t1", recipients: [] }],
      ["pandadoc_send_document", { documentId: "" }],
      ["pandadoc_create_contact", { email: "bad" }],
    ];
    for (const [tool, args] of invalidCases) {
      await expect(client.invoke(tool, args)).rejects.toMatchObject({ status: 422, details: { code: "pandadoc_arguments_invalid" } });
    }
    await expect(client.invoke("pandadoc_delete_document", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "pandadoc_tool_not_found" },
    });
  });

  it("handles HTTP errors, incomplete 2xx writes, redaction, 4 MiB limit, and timeouts", async () => {
    const secret = "pd_ultra_secret_999";
    const client401 = pandadocClient({ Authorization: `API-Key ${secret}` }, async () => new Response("unauthorized", { status: 401 }));
    await expect(client401.invoke("pandadoc_list_documents", {})).rejects.toMatchObject({
      status: 401,
      details: { code: "pandadoc_request_failed" },
    });

    const clientRedaction = pandadocClient({ Authorization: `API-Key ${secret}` }, async () =>
      jsonResponse({ id: "doc1", note: `leaked ${secret}` }),
    );
    const out = await clientRedaction.invoke("pandadoc_get_document", { documentId: "doc1" });
    expect(JSON.stringify(out)).not.toContain(secret);

    const clientBadList = pandadocClient({ Authorization: `API-Key ${secret}` }, async () =>
      jsonResponse({ results: { not: "array" } }),
    );
    await expect(clientBadList.invoke("pandadoc_list_documents", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "pandadoc_invalid_response" },
    });

    const clientIncompleteWrite = pandadocClient({ Authorization: `API-Key ${secret}` }, async () =>
      jsonResponse({ status: "document.uploaded" }),
    );
    await expect(
      clientIncompleteWrite.invoke("pandadoc_create_contact", { email: "ada@example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "pandadoc_outcome_unknown" },
    });

    const overLimit = pandadocClient({ Authorization: `API-Key ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("pandadoc_list_documents", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "pandadoc_output_limit" },
    });

    const expired = pandadocClient({ Authorization: `API-Key ${secret}` }, async () => jsonResponse({}), new AbortController().signal, Date.now() - 10);
    await expect(expired.invoke("pandadoc_list_documents", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "pandadoc_deadline_exceeded" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inFlight = pandadocClient(
      { Authorization: `API-Key ${secret}` },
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
    await expect(inFlight.invoke("pandadoc_list_documents", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "pandadoc_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
