import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  SURVICATE_API_URL,
  SURVICATE_METHOD,
  SURVICATE_TOOLS,
  isCurrentSurvicateCatalogEntry,
  isSurvicateConnection,
  survicateClient,
  survicateRisk,
  type SurvicateRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer survicate_secret_key_777" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Survicate REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "survicate", connectionMethodKey: SURVICATE_METHOD, url: SURVICATE_API_URL },
    };
    expect(isSurvicateConnection(conn)).toBe(true);
    expect(
      isSurvicateConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "survicate", connectionMethodKey: SURVICATE_METHOD, url: `${SURVICATE_API_URL}/` },
      }),
    ).toBe(true);
    expect(isSurvicateConnection({ transport: "remote_mcp", config: conn.config })).toBe(false);
    expect(
      isSurvicateConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "survicate", connectionMethodKey: SURVICATE_METHOD, url: "https://evil.example/v2" },
      }),
    ).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("survicate");
    expect(registered?.tools).toHaveLength(6);
    expect(SURVICATE_TOOLS.map((t) => t.name)).toEqual([
      "survicate_list_surveys",
      "survicate_get_survey",
      "survicate_list_survey_questions",
      "survicate_list_survey_responses",
      "survicate_get_respondent_attributes",
      "survicate_list_respondent_responses",
    ]);

    for (const tool of SURVICATE_TOOLS) {
      expect(survicateRisk(tool.name)).toBe("read");
      expect(registered?.risk(tool.name)).toBe("read");
      expect(
        isCurrentSurvicateCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
    expect(survicateRisk("survicate_unknown")).toBe("write");
    expect(
      isCurrentSurvicateCatalogEntry({
        toolName: "survicate_list_surveys",
        versionHash: "wrong",
        schemaHash: null,
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("probes and invokes all 6 tools with Basic auth, exact URLs, and two-page nextUrl pagination", async () => {
    const captured: Array<{ url: string; method: string; auth: string | null }> = [];
    const mockReq: SurvicateRequest = async (url, init) => {
      const h = new Headers(init.headers);
      captured.push({ url, method: init.method ?? "GET", auth: h.get("authorization") });

      if (url.includes("/surveys/1e817a7f8b0bae95/questions")) {
        return jsonResponse({ data: [{ id: 1, content: "How satisfied are you?" }], pagination_data: { has_more: false, next_url: null } });
      }
      if (url.includes("/surveys/1e817a7f8b0bae95/responses") && url.includes("page=2")) {
        return jsonResponse({ data: [{ uuid: "resp-2" }], pagination_data: { has_more: false, next_url: null } });
      }
      if (url.includes("/surveys/1e817a7f8b0bae95/responses")) {
        return jsonResponse({
          data: [{ uuid: "resp-1" }],
          pagination_data: {
            has_more: true,
            next_url: `${SURVICATE_API_URL}/surveys/1e817a7f8b0bae95/responses?page=2&items_per_page=10`,
          },
        });
      }
      if (url.endsWith("/surveys/1e817a7f8b0bae95")) {
        return jsonResponse({ id: "1e817a7f8b0bae95", name: "New survey", type: "PageSurvey", enabled: true });
      }
      if (url.includes("/surveys")) {
        return jsonResponse({
          data: [{ id: "1e817a7f8b0bae95", name: "New survey" }],
          pagination_data: { has_more: false, next_url: null },
        });
      }
      if (url.endsWith("/respondents/resp-uuid-1/attributes")) {
        return jsonResponse({ data: [{ name: "plan", value: "free" }] });
      }
      if (url.includes("/respondents/resp-uuid-1/responses")) {
        return jsonResponse({ data: [{ uuid: "resp-1" }], pagination_data: { has_more: false, next_url: null } });
      }
      return jsonResponse({ message: "not found" }, 404);
    };

    const client = survicateClient(HEADERS, mockReq);

    expect(await client.probe()).toEqual({ ok: true, surveySampleCount: 1, hasMore: false });
    expect(await client.invoke("survicate_list_surveys", { itemsPerPage: 10 })).toMatchObject({
      count: 1,
      hasMore: false,
    });
    expect(await client.invoke("survicate_get_survey", { surveyId: "1e817a7f8b0bae95" })).toMatchObject({
      survey: { id: "1e817a7f8b0bae95", name: "New survey" },
    });
    expect(
      await client.invoke("survicate_list_survey_questions", { surveyId: "1e817a7f8b0bae95", itemsPerPage: 10 }),
    ).toMatchObject({ count: 1, hasMore: false });
    const page1 = (await client.invoke("survicate_list_survey_responses", {
      surveyId: "1e817a7f8b0bae95",
      start: "2026-01-01",
      end: "2026-12-31",
      itemsPerPage: 10,
    })) as { count: number; hasMore: boolean; nextUrl?: string };
    expect(page1).toMatchObject({
      count: 1,
      hasMore: true,
      nextUrl: `${SURVICATE_API_URL}/surveys/1e817a7f8b0bae95/responses?page=2&items_per_page=10`,
    });
    expect(
      await client.invoke("survicate_list_survey_responses", {
        surveyId: "1e817a7f8b0bae95",
        nextUrl: page1.nextUrl,
      }),
    ).toMatchObject({ count: 1, hasMore: false });
    expect(
      await client.invoke("survicate_get_respondent_attributes", { respondentUuid: "resp-uuid-1" }),
    ).toMatchObject({ attributes: { data: [{ name: "plan", value: "free" }] } });
    expect(
      await client.invoke("survicate_list_respondent_responses", { respondentUuid: "resp-uuid-1", itemsPerPage: 5 }),
    ).toMatchObject({ count: 1, hasMore: false });

    expect(captured).toHaveLength(8);
    for (const req of captured) {
      expect(req.method).toBe("GET");
      expect(req.auth).toBe("Basic survicate_secret_key_777");
    }
    expect(captured[0]!.url).toBe(`${SURVICATE_API_URL}/surveys?items_per_page=1`);
    expect(captured[4]!.url).toBe(
      `${SURVICATE_API_URL}/surveys/1e817a7f8b0bae95/responses?start=2026-01-01&end=2026-12-31&items_per_page=10`,
    );
    expect(captured[5]!.url).toBe(`${SURVICATE_API_URL}/surveys/1e817a7f8b0bae95/responses?page=2&items_per_page=10`);
  });

  it("rejects missing credentials and invalid IDs, dates, or off-host/wrong-path nextUrl with zero upstream calls", async () => {
    let calls = 0;
    const noop: SurvicateRequest = async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    };

    expect(() => survicateClient({}, noop)).toThrow(/Reconnect Survicate/);
    expect(() => survicateClient({ Authorization: "Bearer   " }, noop)).toThrow(/Reconnect Survicate/);

    const client = survicateClient(HEADERS, noop);
    await expect(client.invoke("survicate_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("survicate_get_survey", { surveyId: ".." })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("survicate_get_survey", { surveyId: "a/b" })).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("survicate_list_survey_responses", { surveyId: "s1", start: "2026-02-30" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("survicate_list_surveys", { nextUrl: "https://evil.example/v2/surveys?page=2" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      client.invoke("survicate_list_surveys", { nextUrl: `${SURVICATE_API_URL}/surveys/other/responses?page=2` }),
    ).rejects.toMatchObject({ status: 422 });
    expect(calls).toBe(0);
  });

  it("handles HTTP errors, redaction, bad envelopes, off-host next_url suppression, 4 MiB limit, and mid-flight abort", async () => {
    const unauthorized = survicateClient(HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(unauthorized.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimited = survicateClient(HEADERS, async () => jsonResponse({ message: "Too Many Requests" }, 429));
    await expect(rateLimited.probe()).rejects.toMatchObject({ status: 429 });

    const leaky = survicateClient(HEADERS, async () =>
      jsonResponse({
        data: [{ id: "s1", name: "Leaked survicate_secret_key_777" }],
        pagination_data: { has_more: true, next_url: "https://evil.example/v2/surveys?page=2" },
      }),
    );
    const sanitized = (await leaky.invoke("survicate_list_surveys", {})) as {
      surveys: Array<{ name: string }>;
      hasMore: boolean;
      nextUrl?: string;
    };
    expect(sanitized.surveys[0]!.name).not.toContain("survicate_secret_key_777");
    expect(sanitized.hasMore).toBe(false);
    expect(sanitized.nextUrl).toBeUndefined();

    const crossEndpoint = survicateClient(HEADERS, async () =>
      jsonResponse({
        data: [{ id: "s1", name: "Survey 1" }],
        pagination_data: {
          has_more: true,
          next_url: `${SURVICATE_API_URL}/surveys/s1/responses?page=2`,
        },
      }),
    );
    const crossResult = (await crossEndpoint.invoke("survicate_list_surveys", {})) as {
      hasMore: boolean;
      nextUrl?: string;
    };
    expect(crossResult.hasMore).toBe(false);
    expect(crossResult.nextUrl).toBeUndefined();

    const badList = survicateClient(HEADERS, async () => jsonResponse({ data: "not-array" }));
    await expect(badList.invoke("survicate_list_surveys", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "survicate_bad_response" },
    });

    const huge = survicateClient(HEADERS, async () =>
      new Response(JSON.stringify({ data: [{ blob: "a".repeat(4 * 1024 * 1024 + 64) }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(huge.invoke("survicate_list_surveys", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "survicate_output_limit" },
    });

    const controller = new AbortController();
    const aborting = survicateClient(
      HEADERS,
      async (_url, init) => {
        controller.abort();
        if (init.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return jsonResponse({ data: [] });
      },
      controller.signal,
    );
    await expect(aborting.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "survicate_deadline_exceeded" },
    });
  });
});
