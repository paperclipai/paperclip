import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  SURVEY_MONKEY_API_URL,
  SURVEY_MONKEY_METHOD,
  SURVEY_MONKEY_TOOLS,
  isCurrentSurveyMonkeyCatalogEntry,
  surveyMonkeyClient,
  surveyMonkeyRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("SurveyMonkey reviewed REST connector", () => {
  const headers = { Authorization: "Bearer sm_test_secret_token_444444" };

  it("registers in REST_CONNECTORS, matches pinned connections, and validates all 8 tool contracts", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "survey-monkey",
          connectionMethodKey: SURVEY_MONKEY_METHOD,
          url: SURVEY_MONKEY_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("survey-monkey");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "survey-monkey",
          connectionMethodKey: SURVEY_MONKEY_METHOD,
          url: "https://evil.example.com/v3",
        },
      }),
    ).toBeUndefined();

    expect(SURVEY_MONKEY_TOOLS).toHaveLength(8);
    expect(SURVEY_MONKEY_TOOLS.filter((t) => surveyMonkeyRisk(t.name) === "read")).toHaveLength(6);
    expect(SURVEY_MONKEY_TOOLS.filter((t) => surveyMonkeyRisk(t.name) === "write")).toHaveLength(2);
    expect(surveyMonkeyRisk("surveymonkey_unknown")).toBe("destructive");

    for (const tool of SURVEY_MONKEY_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = surveyMonkeyRisk(tool.name);
      expect(
        isCurrentSurveyMonkeyCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes /users/me with Bearer auth and redacts leaked tokens in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
    const client = surveyMonkeyClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, method: init.method, auth: h.get("authorization") });
      return jsonResponse({
        id: "532467268",
        username: "echo sm_test_secret_token_444444",
        account_type: "basic",
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true, userId: "532467268", accountType: "basic" });
    expect(JSON.stringify(probeRes)).not.toContain("sm_test_secret_token_444444");
    expect(seen).toEqual([
      {
        url: `${SURVEY_MONKEY_API_URL}/users/me`,
        method: "GET",
        auth: "Bearer sm_test_secret_token_444444",
      },
    ]);

    const userRes = await client.invoke("surveymonkey_get_current_user", {});
    expect(JSON.stringify(userRes)).not.toContain("sm_test_secret_token_444444");
  });

  it("invokes all 8 tools with exact URLs, methods, query params, decoded JSON bodies, and write results", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const client = surveyMonkeyClient(headers, async (url, init) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: typeof init.body === "string" ? init.body : null });
      if (url.endsWith("/users/me")) return jsonResponse({ id: "532467268", account_type: "basic" });
      if (url.includes("/surveys/100/details")) return jsonResponse({ id: "100", title: "NPS", pages: [] });
      if (url.includes("/surveys/100/collectors") && method === "GET") {
        return jsonResponse({ data: [{ id: "200" }], page: 1, per_page: 5, total: 1, links: {} });
      }
      if (url.includes("/surveys/100/collectors") && method === "POST") {
        return jsonResponse({ id: "201", type: "weblink", name: "Web" });
      }
      if (url.includes("/surveys/100/responses")) {
        return jsonResponse({ data: [{ id: "300" }], page: 1, per_page: 5, total: 1, links: {} });
      }
      if (url.endsWith("/surveys/100")) return jsonResponse({ id: "100", title: "NPS" });
      if (url.includes("/surveys?") && method === "GET") {
        return jsonResponse({
          data: [{ id: "100", title: "NPS" }],
          page: 1,
          per_page: 5,
          total: 2,
          links: { next: "https://api.surveymonkey.com/v3/surveys?page=2&per_page=5" },
        });
      }
      if (url.endsWith("/surveys") && method === "POST") {
        return jsonResponse({ id: "101", title: "Q1 Feedback" });
      }
      return jsonResponse({});
    });

    await client.invoke("surveymonkey_get_current_user", {});
    const listed = (await client.invoke("surveymonkey_list_surveys", {
      page: 1,
      perPage: 5,
      title: "NPS",
      sortBy: "date_modified",
      sortOrder: "DESC",
    })) as { count: number; hasNext: boolean };
    expect(listed).toMatchObject({ count: 1, hasNext: true });

    await client.invoke("surveymonkey_get_survey", { surveyId: "100" });
    await client.invoke("surveymonkey_get_survey_details", { surveyId: "100" });
    await client.invoke("surveymonkey_list_collectors", { surveyId: "100", page: 1, perPage: 5 });
    await client.invoke("surveymonkey_list_responses", {
      surveyId: "100",
      status: "completed",
      page: 1,
      perPage: 5,
    });
    const createdSurvey = (await client.invoke("surveymonkey_create_survey", {
      title: "Q1 Feedback",
      language: "en",
    })) as { id: string };
    expect(createdSurvey.id).toBe("101");

    const createdCollector = (await client.invoke("surveymonkey_create_collector", {
      surveyId: "100",
      type: "weblink",
      name: "Web",
    })) as { id: string };
    expect(createdCollector.id).toBe("201");

    expect(calls).toEqual([
      { url: `${SURVEY_MONKEY_API_URL}/users/me`, method: "GET", body: null },
      {
        url: `${SURVEY_MONKEY_API_URL}/surveys?page=1&per_page=5&title=NPS&sort_by=date_modified&sort_order=DESC`,
        method: "GET",
        body: null,
      },
      { url: `${SURVEY_MONKEY_API_URL}/surveys/100`, method: "GET", body: null },
      { url: `${SURVEY_MONKEY_API_URL}/surveys/100/details`, method: "GET", body: null },
      { url: `${SURVEY_MONKEY_API_URL}/surveys/100/collectors?page=1&per_page=5`, method: "GET", body: null },
      {
        url: `${SURVEY_MONKEY_API_URL}/surveys/100/responses?status=completed&page=1&per_page=5`,
        method: "GET",
        body: null,
      },
      {
        url: `${SURVEY_MONKEY_API_URL}/surveys`,
        method: "POST",
        body: JSON.stringify({ title: "Q1 Feedback", language: "en" }),
      },
      {
        url: `${SURVEY_MONKEY_API_URL}/surveys/100/collectors`,
        method: "POST",
        body: JSON.stringify({ type: "weblink", name: "Web" }),
      },
    ]);
  });

  it("returns surveymonkey_outcome_unknown for unconfirmed 2xx writes, supports AbortSignal, and rejects invalid inputs", async () => {
    for (const resp of [
      () => jsonResponse({}),
      () => jsonResponse({ id: "not-numeric" }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => new Response("", { status: 200 }),
    ]) {
      const badClient = surveyMonkeyClient(headers, async () => resp());
      await expect(
        badClient.invoke("surveymonkey_create_survey", { title: "Test" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "surveymonkey_outcome_unknown" } });

      await expect(
        badClient.invoke("surveymonkey_create_collector", { surveyId: "100", type: "weblink" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "surveymonkey_outcome_unknown" } });
    }

    const controller = new AbortController();
    const abortClient = surveyMonkeyClient(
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
    const pending = abortClient.invoke("surveymonkey_list_surveys", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });

    const client = surveyMonkeyClient(headers, async () => jsonResponse({ data: [] }));
    await expect(client.invoke("surveymonkey_get_survey", { surveyId: "../100" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(client.invoke("surveymonkey_get_current_user", { extra: 1 })).rejects.toMatchObject({
      status: 400,
    });
  });
});
