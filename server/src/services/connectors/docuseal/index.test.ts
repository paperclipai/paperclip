import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  DOCUSEAL_API_URL,
  DOCUSEAL_METHOD,
  DOCUSEAL_TOOLS,
  docusealClient,
  docusealRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("DocuSeal reviewed REST connector", () => {
  const headers = { "X-Auth-Token": "ds_test_secret_token_456789" };

  it("registers in REST_CONNECTORS and matches only pinned docuseal rest_api connections", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "docuseal",
          connectionMethodKey: DOCUSEAL_METHOD,
          url: DOCUSEAL_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("docuseal");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "docuseal",
          connectionMethodKey: DOCUSEAL_METHOD,
          url: "https://evil.example.com",
        },
      }),
    ).toBeUndefined();

    expect(DOCUSEAL_TOOLS).toHaveLength(8);
    expect(DOCUSEAL_TOOLS.filter((t) => docusealRisk(t.name) === "read")).toHaveLength(6);
    expect(DOCUSEAL_TOOLS.filter((t) => docusealRisk(t.name) === "write")).toHaveLength(2);
  });

  it("probes /templates with X-Auth-Token header and redacts leaked secrets", async () => {
    const seen: Array<{ url: string; method?: string; token: string | null; auth: string | null }> = [];
    const client = docusealClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({
        url,
        method: init.method,
        token: h.get("x-auth-token"),
        auth: h.get("authorization"),
      });
      return jsonResponse({ data: [{ id: 1, name: "Sample" }], pagination: { count: 1 } });
    });

    const probeRes = await client.probe();
    expect(probeRes).toEqual({ ok: true, templateSampleCount: 1 });
    expect(seen).toEqual([
      {
        url: `${DOCUSEAL_API_URL}/templates?limit=1`,
        method: "GET",
        token: "ds_test_secret_token_456789",
        auth: null,
      },
    ]);

    const leakClient = docusealClient(headers, async () =>
      jsonResponse({ id: 1, note: "echo ds_test_secret_token_456789" }),
    );
    const leakRes = await leakClient.invoke("docuseal_get_template", { templateId: 1 });
    expect(JSON.stringify(leakRes)).not.toContain("ds_test_secret_token_456789");
  });

  it("invokes all 8 tools with exact URLs, methods, query params, and JSON bodies", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = docusealClient(headers, async (url, init) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: typeof init.body === "string" ? init.body : null,
      });
      if (init.method === "POST" && url.endsWith("/submissions")) {
        return jsonResponse([{ id: 99, submission_id: 42, status: "sent" }], 201);
      }
      if (url.includes("/templates?") || url.includes("/submissions?") || url.includes("/submitters?")) {
        return jsonResponse({ data: [{ id: 1 }], pagination: { count: 1 } });
      }
      return jsonResponse({ id: 1, archived_at: "2026-12-13T00:00:00Z" });
    });

    await client.invoke("docuseal_list_templates", { q: "Sample", limit: 10 });
    await client.invoke("docuseal_get_template", { templateId: 7480839 });
    await client.invoke("docuseal_list_submissions", { templateId: 7480839, status: "pending", limit: 5 });
    await client.invoke("docuseal_get_submission", { submissionId: 42 });
    await client.invoke("docuseal_list_submitters", { submissionId: 42, limit: 5 });
    await client.invoke("docuseal_get_submitter", { submitterId: 99 });
    const createdArr = (await client.invoke("docuseal_create_submission", {
      templateId: 7480839,
      sendEmail: false,
      order: "preserved",
      submitters: [{ email: "alice@example.com", role: "First Submitter", name: "Alice" }],
    })) as { submitters: Array<Record<string, unknown>>; count: number };
    expect(createdArr).toEqual({
      submitters: [{ id: 99, submission_id: 42, status: "sent" }],
      count: 1,
    });
    const archived = (await client.invoke("docuseal_archive_submission", {
      submissionId: 42,
    })) as Record<string, unknown>;
    expect(archived).toMatchObject({ id: 1, archived_at: "2026-12-13T00:00:00Z" });

    // Also verify object-shaped 2xx create_submission response
    const objClient = docusealClient(headers, async () =>
      jsonResponse({ id: 42, status: "pending", submitters: [{ id: 99 }] }, 201),
    );
    const createdObj = (await objClient.invoke("docuseal_create_submission", {
      templateId: 7480839,
      submitters: [{ email: "alice@example.com" }],
    })) as Record<string, unknown>;
    expect(createdObj).toMatchObject({ id: 42, status: "pending" });

    expect(calls).toEqual([
      { url: `${DOCUSEAL_API_URL}/templates?q=Sample&limit=10`, method: "GET", body: null },
      { url: `${DOCUSEAL_API_URL}/templates/7480839`, method: "GET", body: null },
      {
        url: `${DOCUSEAL_API_URL}/submissions?template_id=7480839&status=pending&limit=5`,
        method: "GET",
        body: null,
      },
      { url: `${DOCUSEAL_API_URL}/submissions/42`, method: "GET", body: null },
      { url: `${DOCUSEAL_API_URL}/submitters?submission_id=42&limit=5`, method: "GET", body: null },
      { url: `${DOCUSEAL_API_URL}/submitters/99`, method: "GET", body: null },
      {
        url: `${DOCUSEAL_API_URL}/submissions`,
        method: "POST",
        body: JSON.stringify({
          template_id: 7480839,
          submitters: [{ email: "alice@example.com", role: "First Submitter", name: "Alice" }],
          send_email: false,
          order: "preserved",
        }),
      },
      { url: `${DOCUSEAL_API_URL}/submissions/42`, method: "DELETE", body: null },
    ]);
  });

  it("returns docuseal_outcome_unknown on empty/null/missing-id 2xx create_submission and rejects invalid inputs & non-array data", async () => {
    for (const resp of [
      () => jsonResponse([]),
      () => jsonResponse([{ status: "sent" }]),
      () => jsonResponse([{ id: "not-a-number" }]),
      () => jsonResponse({ status: "pending" }),
      () => jsonResponse({ id: "not-a-number" }),
      () => jsonResponse(null),
      () => new Response("", { status: 200 }),
    ]) {
      const badWrite = docusealClient(headers, async () => resp());
      await expect(
        badWrite.invoke("docuseal_create_submission", {
          templateId: 1,
          submitters: [{ email: "a@example.com" }],
        }),
      ).rejects.toMatchObject({ status: 502, details: { code: "docuseal_outcome_unknown" } });
    }

    const nonArray = docusealClient(headers, async () => jsonResponse({ data: "not-array" }));
    await expect(nonArray.invoke("docuseal_list_templates", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "docuseal_invalid_response" },
    });

    await expect(nonArray.invoke("docuseal_get_template", { templateId: 0 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      nonArray.invoke("docuseal_list_templates", { unknownField: true }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
