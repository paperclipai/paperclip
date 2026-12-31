import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  isCurrentSecEdgarCatalogEntry,
  isSecEdgarConnection,
  SEC_EDGAR_API_URL,
  SEC_EDGAR_METHOD,
  SEC_EDGAR_TOOLS,
  secEdgarClient,
  secEdgarRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    transport: "rest_api",
    config: {
      sourceTemplateKey: "sec-edgar",
      connectionMethodKey: SEC_EDGAR_METHOD,
      url: SEC_EDGAR_API_URL,
      ...overrides,
    },
  };
}

describe("sec-edgar REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    const entry = REST_CONNECTORS.find((c) => c.sourceTemplateKey === "sec-edgar");
    expect(entry).toBeDefined();
    expect(restConnectorFor(makeConnection())).toBe(entry);
    expect(restConnectorFor(makeConnection({ url: `${SEC_EDGAR_API_URL}/` }))).toBe(entry);
    expect(isSecEdgarConnection(makeConnection({ url: "https://evil.example.com" }))).toBe(false);

    expect(SEC_EDGAR_TOOLS).toHaveLength(5);
    expect(SEC_EDGAR_TOOLS.every((t) => secEdgarRisk(t.name) === "read")).toBe(true);
    expect(secEdgarRisk("sec_edgar_unknown")).toBe("destructive");

    for (const tool of SEC_EDGAR_TOOLS) {
      const riskLevel = secEdgarRisk(tool.name);
      expect(
        isCurrentSecEdgarCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("sends SEC-compliant User-Agent without Authorization and executes probe plus all 5 read tools across official SEC origins", async () => {
    const calls: string[] = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push(url);
      const headers = new Headers(init.headers);
      expect(headers.get("User-Agent")).toBe("Paperclip/1.0 (sec-ops@paperclip.ing)");
      expect(headers.get("Authorization")).toBeNull();
      const parsed = new URL(url);

      if (parsed.origin === "https://www.sec.gov" && parsed.pathname === "/files/company_tickers.json") {
        return jsonResponse({
          "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
          "1": { cik_str: 789019, ticker: "MSFT", title: "MICROSOFT CORP" },
        });
      }
      if (parsed.origin === "https://data.sec.gov" && parsed.pathname === "/submissions/CIK0000320193.json") {
        return jsonResponse({
          cik: "0000320193",
          name: "Apple Inc.",
          entityType: "operating",
          sic: "3571",
          sicDescription: "Electronic Computers",
          tickers: ["AAPL"],
          exchanges: ["Nasdaq"],
          filings: {
            recent: {
              accessionNumber: ["0000320193-25-000001", "0000320193-25-000002"],
              form: ["10-K", "8-K"],
              filingDate: ["2025-11-01", "2025-10-15"],
              reportDate: ["2025-09-27", "2025-10-15"],
              primaryDocument: ["aapl-20250927.htm", "aapl-8k.htm"],
              primaryDocDescription: ["10-K", "8-K"],
            },
          },
        });
      }
      if (parsed.origin === "https://data.sec.gov" && parsed.pathname === "/api/xbrl/companyconcept/CIK0000320193/us-gaap/Assets.json") {
        return jsonResponse({
          cik: 320193,
          entityName: "Apple Inc.",
          taxonomy: "us-gaap",
          tag: "Assets",
          label: "Assets",
          units: {
            USD: [
              { end: "2024-09-28", val: 364980000000, accn: "0000320193-24-000123", fy: 2024, fp: "FY", form: "10-K", filed: "2024-11-01" },
              { end: "2025-09-27", val: 380000000000, accn: "0000320193-25-000001", fy: 2025, fp: "FY", form: "10-K", filed: "2025-11-01" },
            ],
          },
        });
      }
      if (parsed.origin === "https://data.sec.gov" && parsed.pathname === "/api/xbrl/companyconcept/CIK0000320193/us-gaap/EarningsPerShareBasic.json") {
        return jsonResponse({
          cik: 320193,
          entityName: "Apple Inc.",
          taxonomy: "us-gaap",
          tag: "EarningsPerShareBasic",
          label: "Earnings Per Share, Basic",
          units: {
            "USD/shares": [
              { start: "2023-10-01", end: "2024-09-28", val: 6.11, accn: "0000320193-24-000123", fy: 2024, fp: "FY", form: "10-K", filed: "2024-11-01" },
              { start: "2024-06-30", end: "2024-09-28", val: 0.97, accn: "0000320193-24-000123", fy: 2024, fp: "FY", form: "10-K", filed: "2024-11-01" },
            ],
          },
        });
      }
      if (parsed.origin === "https://data.sec.gov" && parsed.pathname === "/api/xbrl/frames/us-gaap/Assets/USD/CY2024Q4I.json") {
        return jsonResponse({
          taxonomy: "us-gaap",
          tag: "Assets",
          uom: "USD",
          ccp: "CY2024Q4I",
          label: "Assets",
          pts: 6287,
          data: [{ cik: 320193, entityName: "Apple Inc.", accn: "0000320193-24-000123", loc: "US-CA", start: "2024-01-01", end: "2024-09-28", val: 364980000000 }],
        });
      }
      if (parsed.origin === "https://efts.sec.gov" && parsed.pathname === "/LATEST/search-index") {
        expect(parsed.searchParams.get("q")).toBe("Apple");
        expect(parsed.searchParams.get("forms")).toBe("10-K");
        expect(parsed.searchParams.get("startdt")).toBe("2024-01-01");
        expect(parsed.searchParams.get("enddt")).toBe("2025-12-31");
        return jsonResponse({
          hits: {
            total: { value: 42 },
            hits: [
              {
                _id: "0000320193-25-000001:aapl.htm",
                _source: {
                  form: "10-K",
                  file_date: "2025-11-01",
                  period_ending: "2025-09-27",
                  adsh: "0000320193-25-000001",
                  display_names: ["Apple Inc. (AAPL) (CIK 0000320193)"],
                  ciks: ["0000320193"],
                  file_description: "10-K",
                },
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const client = secEdgarClient({}, request, "sec-ops@paperclip.ing");
    const probe = (await client.probe()) as { ok: boolean; sampleEntity: string };
    expect(probe).toEqual({ ok: true, sampleEntity: "Apple Inc." });

    const tickerRes = (await client.invoke("sec_edgar_lookup_ticker", { query: "AAPL" })) as {
      count: number;
      matches: Array<{ cik: string; ticker: string }>;
    };
    expect(tickerRes.count).toBe(1);
    expect(tickerRes.matches[0]).toEqual({ cik: "0000320193", ticker: "AAPL", title: "Apple Inc." });

    const subsRes = (await client.invoke("sec_edgar_get_company_submissions", {
      cik: "320193",
      form: "10-K",
    })) as { name: string; recentFilings: Array<{ form: string; edgarUrl: string }> };
    expect(subsRes.name).toBe("Apple Inc.");
    expect(subsRes.recentFilings).toHaveLength(1);
    expect(subsRes.recentFilings[0]?.form).toBe("10-K");
    expect(subsRes.recentFilings[0]?.edgarUrl).toContain("https://www.sec.gov/Archives/edgar/data/320193/");

    const conceptRes = (await client.invoke("sec_edgar_get_company_concept", {
      cik: "320193",
      taxonomy: "us-gaap",
      tag: "Assets",
      unit: "USD",
    })) as { units: { USD: Array<{ end: string; val: number }> } };
    expect(conceptRes.units.USD[0]?.end).toBe("2025-09-27");
    expect(conceptRes.units.USD[0]?.val).toBe(380000000000);

    const epsRes = (await client.invoke("sec_edgar_get_company_concept", {
      cik: "320193",
      taxonomy: "us-gaap",
      tag: "EarningsPerShareBasic",
      unit: "USD/shares",
    })) as { units: { "USD/shares": Array<{ start: string | null; end: string; val: number }> } };
    expect(epsRes.units["USD/shares"]).toHaveLength(2);
    expect(epsRes.units["USD/shares"].map((f) => [f.start, f.end, f.val])).toEqual([
      ["2024-06-30", "2024-09-28", 0.97],
      ["2023-10-01", "2024-09-28", 6.11],
    ]);

    const frameRes = (await client.invoke("sec_edgar_get_xbrl_frame", {
      taxonomy: "us-gaap",
      tag: "Assets",
      unit: "USD",
      period: "CY2024Q4I",
    })) as { totalPoints: number; entries: Array<{ cik: string; start: string | null }> };
    expect(frameRes.totalPoints).toBe(6287);
    expect(frameRes.entries[0]?.cik).toBe("0000320193");
    expect(frameRes.entries[0]?.start).toBe("2024-01-01");

    const searchRes = (await client.invoke("sec_edgar_search_filings", {
      query: "Apple",
      forms: ["10-K"],
      startDate: "2024-01-01",
      endDate: "2025-12-31",
    })) as { total: number; hits: Array<{ form: string }> };
    expect(searchRes.total).toBe(42);
    expect(searchRes.hits[0]?.form).toBe("10-K");
    expect(calls).toHaveLength(7);
  });

  it("rejects invalid contact email, invalid inputs, and unknown keys for all 5 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => secEdgarClient({}, request, "not-an-email")).toThrow(/contact email/i);
    const client = secEdgarClient({}, request);
    await expect(client.invoke("sec_edgar_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["sec_edgar_lookup_ticker", { query: "" }],
      ["sec_edgar_lookup_ticker", { query: "AAPL", unexpected: true }],
      ["sec_edgar_get_company_submissions", { cik: "../bad" }],
      ["sec_edgar_get_company_submissions", { cik: "320193", unexpected: true }],
      ["sec_edgar_get_company_concept", { cik: "320193", taxonomy: "us-gaap", tag: "../bad" }],
      ["sec_edgar_get_company_concept", { cik: "320193", taxonomy: "us-gaap", tag: "Assets", unexpected: true }],
      ["sec_edgar_get_xbrl_frame", { taxonomy: "us-gaap", tag: "Assets", unit: "USD/shares", period: "CY2024Q4I" }],
      ["sec_edgar_get_xbrl_frame", { taxonomy: "us-gaap", tag: "Assets", unit: "USD", period: "BAD" }],
      ["sec_edgar_get_xbrl_frame", { taxonomy: "us-gaap", tag: "Assets", unit: "USD", period: "CY2024Q4I", unexpected: true }],
      ["sec_edgar_search_filings", { query: "Apple", startDate: "2026-02-30" }],
      ["sec_edgar_search_filings", { query: "Apple", startDate: "2025-12-31", endDate: "2024-01-01" }],
      ["sec_edgar_search_filings", { query: "Apple", unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP 403/404/429, malformed payloads, 4 MiB output_limit, and active mid-flight abort", async () => {
    const err403 = secEdgarClient({}, async () => jsonResponse({ error: "Forbidden" }, 403));
    await expect(err403.probe()).rejects.toMatchObject({ status: 403 });

    const err404 = secEdgarClient({}, async () => jsonResponse({ error: "Not Found" }, 404));
    await expect(err404.invoke("sec_edgar_get_company_submissions", { cik: "9999999999" })).rejects.toMatchObject({ status: 404 });

    const err429 = secEdgarClient({}, async () => jsonResponse({ error: "Rate limited" }, 429));
    await expect(err429.invoke("sec_edgar_lookup_ticker", { query: "AAPL" })).rejects.toMatchObject({ status: 429 });

    const badFrame = secEdgarClient({}, async () => jsonResponse({ data: "not-an-array" }));
    await expect(
      badFrame.invoke("sec_edgar_get_xbrl_frame", { taxonomy: "us-gaap", tag: "Assets", unit: "USD", period: "CY2024Q4I" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "sec_edgar_invalid_response" } });

    const oversized = secEdgarClient({}, async () =>
      jsonResponse({ name: "Apple Inc.", pad: "x".repeat(4 * 1024 * 1024 + 64) }),
    );
    await expect(oversized.invoke("sec_edgar_get_company_submissions", { cik: "320193" })).rejects.toMatchObject({
      status: 502,
      details: { code: "sec_edgar_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const abortable = secEdgarClient(
      {},
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      undefined,
      controller.signal,
    );
    const pending = abortable.invoke("sec_edgar_get_company_submissions", { cik: "320193" });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "sec_edgar_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
