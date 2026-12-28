import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  CHARTMOGUL_API_URL,
  CHARTMOGUL_METHOD,
  CHARTMOGUL_TOOLS,
  chartmogulClient,
  chartmogulRisk,
  isChartMogulConnection,
  isCurrentChartMogulCatalogEntry,
  type ChartMogulRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const sampleCustomer = {
  uuid: "cus_11111111-1111-1111-1111-111111111111",
  external_id: "ext-1",
  name: "Acme Corp",
  email: "billing@acme.test",
  company: "Acme Corp",
  status: "Active",
  data_source_uuid: "ds_11111111-1111-1111-1111-111111111111",
  country: "US",
  city: "Austin",
  mrr: 50000,
  arr: 600000,
  currency: "USD",
  attributes: { tags: ["enterprise"] },
};

describe("ChartMogul REST connector", () => {
  it("matches only host-pinned ChartMogul connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "chartmogul",
        connectionMethodKey: CHARTMOGUL_METHOD,
        url: CHARTMOGUL_API_URL,
      },
    };
    expect(isChartMogulConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("chartmogul");
    expect(isChartMogulConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://evil.example/v1" },
    })).toBe(false);
    expect(isChartMogulConnection({ ...valid, transport: "mcp_remote" })).toBe(false);

    expect(CHARTMOGUL_TOOLS).toHaveLength(8);
    let reads = 0;
    let writes = 0;
    for (const tool of CHARTMOGUL_TOOLS) {
      const risk = chartmogulRisk(tool.name);
      if (risk === "read") reads += 1;
      if (risk === "write") writes += 1;
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isCurrentChartMogulCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(reads).toBe(6);
    expect(writes).toBe(2);
    expect(chartmogulRisk("chartmogul_nonexistent")).toBe("destructive");
  });

  it("sends HTTP Basic auth on the wire and executes probe plus all 8 ChartMogul tools", async () => {
    const secret = "cm_secret_api_key_12345";
    const expectedBasic = `Basic ${Buffer.from(`${secret}:`).toString("base64")}`;
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];

    const request: ChartMogulRequest = async (url, init) => {
      const hdrs = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method ?? "GET", auth: hdrs.get("Authorization"), body });
      if (url.endsWith("/ping")) {
        return jsonResponse({ data: "pong!", key_type: "Read & Write" });
      }
      if (url.endsWith("/data_sources")) {
        return jsonResponse({
          data_sources: [{
            uuid: "ds_11111111-1111-1111-1111-111111111111",
            name: "Main DS",
            system: "Custom",
            status: "idle",
            created_at: "2026-01-01T00:00:00Z",
          }],
        });
      }
      if (url.includes("/customers/search?")) {
        return jsonResponse({ entries: [sampleCustomer], has_more: false, cursor: null });
      }
      if (url.includes("/attributes/tags") && init.method === "POST") {
        return jsonResponse({ tags: ["enterprise", "vip"] });
      }
      if (url.endsWith("/customers") && init.method === "POST") {
        return jsonResponse(sampleCustomer, 201);
      }
      if (url.includes("/customers/cus_")) {
        return jsonResponse(sampleCustomer);
      }
      if (url.includes("/customers")) {
        return jsonResponse({ entries: [sampleCustomer], has_more: true, cursor: "cur_next_123" });
      }
      if (url.includes("/plans")) {
        return jsonResponse({
          plans: [{
            uuid: "pl_111",
            name: "Pro Monthly",
            interval_count: 1,
            interval_unit: "month",
            external_id: "pro_m",
            data_source_uuid: "ds_11111111-1111-1111-1111-111111111111",
          }],
          has_more: false,
          cursor: null,
        });
      }
      if (url.includes("/metrics/all?")) {
        return jsonResponse({
          entries: [{
            date: "2026-12-01",
            mrr: 50000,
            arr: 600000,
            customers: 12,
            "customer-churn-rate": 1.5,
            "mrr-churn-rate": 1.2,
            ltv: 400000,
            arpa: 4166,
            asp: 4166,
          }],
        });
      }
      return jsonResponse({ message: "Not Found" }, 404);
    };

    const client = chartmogulClient({ Authorization: `Bearer ${secret}` }, request);

    expect(await client.probe()).toEqual({ ok: true, keyType: "Read & Write" });

    expect(await client.invoke("chartmogul_list_data_sources", {})).toMatchObject({
      dataSources: [{ name: "Main DS" }],
    });

    const firstPage = await client.invoke("chartmogul_list_customers", {
      dataSourceUuid: "ds_11111111-1111-1111-1111-111111111111",
      status: "Active",
      perPage: 10,
      cursor: "cur_1",
    }) as { customers: unknown[]; hasMore: boolean; cursor: string | null };
    expect(firstPage).toMatchObject({
      customers: [{ name: "Acme Corp" }],
      hasMore: true,
      cursor: "cur_next_123",
    });

    await client.invoke("chartmogul_list_customers", {
      cursor: firstPage.cursor!,
      perPage: 10,
    });

    expect(await client.invoke("chartmogul_get_customer", { uuid: sampleCustomer.uuid })).toMatchObject({
      uuid: sampleCustomer.uuid,
      mrr: 50000,
    });

    expect(await client.invoke("chartmogul_search_customers", {
      email: "billing@acme.test",
      cursor: "cur_search_1",
      perPage: 25,
    })).toMatchObject({
      customers: [{ email: "billing@acme.test" }],
    });

    expect(await client.invoke("chartmogul_list_plans", {
      dataSourceUuid: "ds_11111111-1111-1111-1111-111111111111",
      cursor: "cur_plans_1",
      perPage: 5,
    })).toMatchObject({
      plans: [{ name: "Pro Monthly" }],
    });

    expect(await client.invoke("chartmogul_get_all_metrics", {
      startDate: "2026-11-01",
      endDate: "2026-12-13",
      interval: "month",
    })).toMatchObject({
      entries: [{ date: "2026-12-01", mrr: 50000, customers: 12 }],
    });

    expect(await client.invoke("chartmogul_create_customer", {
      dataSourceUuid: "ds_11111111-1111-1111-1111-111111111111",
      externalId: "ext-1",
      name: "Acme Corp",
      email: "billing@acme.test",
      country: "US",
    })).toMatchObject({ uuid: sampleCustomer.uuid });

    expect(await client.invoke("chartmogul_add_customer_tags", {
      uuid: sampleCustomer.uuid,
      tags: ["vip"],
    })).toEqual({ uuid: sampleCustomer.uuid, tags: ["enterprise", "vip"] });

    expect(calls).toHaveLength(10);
    for (const call of calls) {
      expect(call.auth).toBe(expectedBasic);
    }
    expect(calls[2].url).toBe(
      "https://api.chartmogul.com/v1/customers?data_source_uuid=ds_11111111-1111-1111-1111-111111111111&status=Active&cursor=cur_1&per_page=10",
    );
    expect(calls[3].url).toBe("https://api.chartmogul.com/v1/customers?cursor=cur_next_123&per_page=10");
    expect(calls[4].url).toBe(`https://api.chartmogul.com/v1/customers/${sampleCustomer.uuid}`);
    expect(calls[5].url).toBe("https://api.chartmogul.com/v1/customers/search?email=billing%40acme.test&cursor=cur_search_1&per_page=25");
    expect(calls[6].url).toBe(
      "https://api.chartmogul.com/v1/plans?data_source_uuid=ds_11111111-1111-1111-1111-111111111111&cursor=cur_plans_1&per_page=5",
    );
    expect(calls[7].url).toBe("https://api.chartmogul.com/v1/metrics/all?start-date=2026-11-01&end-date=2026-12-13&interval=month");
    expect(calls[8]).toMatchObject({
      url: "https://api.chartmogul.com/v1/customers",
      method: "POST",
      body: {
        data_source_uuid: "ds_11111111-1111-1111-1111-111111111111",
        external_id: "ext-1",
        name: "Acme Corp",
        email: "billing@acme.test",
        country: "US",
      },
    });
    expect(calls[9]).toMatchObject({
      url: `https://api.chartmogul.com/v1/customers/${sampleCustomer.uuid}/attributes/tags`,
      method: "POST",
      body: { tags: ["vip"] },
    });
  });

  it("rejects invalid and unknown-key inputs across all 8 tools without sending upstream requests", async () => {
    let calls = 0;
    const request: ChartMogulRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };
    const client = chartmogulClient({ Authorization: "Bearer cm_key" }, request);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["chartmogul_list_data_sources", { extra: true }],
      ["chartmogul_list_customers", { status: "InvalidStatus" }],
      ["chartmogul_list_customers", { extra: 1 }],
      ["chartmogul_get_customer", { uuid: "../escape" }],
      ["chartmogul_get_customer", { uuid: "cus_1", extra: true }],
      ["chartmogul_search_customers", { email: "not-an-email" }],
      ["chartmogul_search_customers", { email: "a@b.co", extra: true }],
      ["chartmogul_list_plans", { perPage: 500 }],
      ["chartmogul_list_plans", { extra: true }],
      ["chartmogul_get_all_metrics", { startDate: "2026/01/01", endDate: "2026-12-01" }],
      ["chartmogul_get_all_metrics", { startDate: "2026-01-01", endDate: "2026-12-01", extra: true }],
      ["chartmogul_create_customer", { dataSourceUuid: "ds_1", name: "Acme" }],
      ["chartmogul_create_customer", { dataSourceUuid: "ds_1", externalId: "1", name: "Acme", extra: true }],
      ["chartmogul_add_customer_tags", { uuid: "cus_1", tags: [] }],
      ["chartmogul_add_customer_tags", { uuid: "cus_1", tags: ["vip"], extra: true }],
    ];

    for (const [tool, input] of badCases) {
      await expect(client.invoke(tool, input)).rejects.toMatchObject({
        status: 422,
        details: { code: "chartmogul_arguments_invalid" },
      });
    }
    await expect(client.invoke("chartmogul_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "chartmogul_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("handles malformed reads, incomplete writes, write timeouts, secret redaction, and 4 MiB cap", async () => {
    const secret = "cm_secret_redact_999";
    const basicEncoded = Buffer.from(`${secret}:`).toString("base64");

    const malformed = chartmogulClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ message: "Unavailable" }),
    );
    await expect(malformed.invoke("chartmogul_list_customers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "chartmogul_invalid_response" },
    });
    const invalidItems = chartmogulClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ entries: [null] }),
    );
    await expect(invalidItems.invoke("chartmogul_list_customers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "chartmogul_invalid_response" },
    });
    await expect(malformed.invoke("chartmogul_create_customer", {
      dataSourceUuid: "ds_1",
      externalId: "e1",
      name: "Acme",
    })).rejects.toMatchObject({
      status: 502,
      details: { code: "chartmogul_outcome_unknown" },
    });

    const echoed = chartmogulClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({
        data_sources: [{ uuid: "ds_1", name: `Leak ${secret} and ${basicEncoded}`, system: "Custom", status: "idle" }],
      }),
    );
    const clean = await echoed.invoke("chartmogul_list_data_sources", {}) as { dataSources: Array<{ name: string }> };
    expect(clean.dataSources[0].name).not.toContain(secret);
    expect(clean.dataSources[0].name).not.toContain(basicEncoded);

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "chartmogul_unauthorized"],
      [403, 403, "chartmogul_unauthorized"],
      [404, 404, "chartmogul_not_found"],
      [429, 429, "chartmogul_rate_limited"],
      [500, 502, "chartmogul_request_failed"],
    ] as const) {
      const failing = chartmogulClient(
        { Authorization: `Bearer ${secret}` },
        async () => jsonResponse({ message: `Err ${secret} ${basicEncoded}` }, status),
      );
      const err = await failing.invoke("chartmogul_list_data_sources", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(secret);
      expect(err.message).not.toContain(basicEncoded);
    }

    const huge = chartmogulClient(
      { Authorization: `Bearer ${secret}` },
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
    await expect(huge.invoke("chartmogul_list_customers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "chartmogul_output_limit" },
    });

    const controller = new AbortController();
    const writeTimeout = chartmogulClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
          controller.abort(new DOMException("timeout", "TimeoutError"));
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(writeTimeout.invoke("chartmogul_create_customer", {
      dataSourceUuid: "ds_1",
      externalId: "e1",
      name: "Acme",
    })).rejects.toMatchObject({
      status: 504,
      details: { code: "chartmogul_outcome_unknown" },
    });
  });
});
