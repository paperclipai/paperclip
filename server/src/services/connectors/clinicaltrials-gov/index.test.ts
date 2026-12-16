import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  CLINICALTRIALS_GOV_METHOD,
  CLINICALTRIALS_GOV_TOOLS,
  clinicalTrialsGovClient,
  clinicalTrialsGovRisk,
  isClinicalTrialsGovConnection,
  isCurrentClinicalTrialsGovCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ClinicalTrials.gov REST connector", () => {
  it("registers in restConnectorFor, checks methodKey, and validates risk + catalog currency", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "clinicaltrials-gov", connectionMethodKey: CLINICALTRIALS_GOV_METHOD },
    };
    expect(isClinicalTrialsGovConnection(conn)).toBe(true);
    expect(isClinicalTrialsGovConnection({ transport: "rest_api", config: { sourceTemplateKey: "clinicaltrials-gov" } })).toBe(true);
    expect(
      isClinicalTrialsGovConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "clinicaltrials-gov", connectionMethodKey: "mcp-oauth" },
      }),
    ).toBe(false);
    expect(
      isClinicalTrialsGovConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "clinicaltrials-gov", connectionMethodKey: CLINICALTRIALS_GOV_METHOD },
      }),
    ).toBe(false);

    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("clinicaltrials-gov");
    expect(CLINICALTRIALS_GOV_TOOLS).toHaveLength(6);

    for (const tool of CLINICALTRIALS_GOV_TOOLS) {
      expect(clinicalTrialsGovRisk(tool.name)).toBe("read");
      const versionHash = descriptorHash(tool, "read");
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentClinicalTrialsGovCatalogEntry({
          toolName: tool.name,
          versionHash,
          schemaHash,
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentClinicalTrialsGovCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: "read",
        }),
      ).toBe(false);
    }
    expect(clinicalTrialsGovRisk("unknown_tool")).toBe("write");
  });

  it("invokes all 6 tools with exact URLs, zero Authorization header, and preserves public text", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string> }> = [];

    const request = vi.fn(async (url: string, init: RequestInit) => {
      const hdrs = (init.headers ?? {}) as Record<string, string>;
      seen.push({ url, method: init.method ?? "GET", headers: hdrs });

      if (url === "https://clinicaltrials.gov/api/v2/version") {
        return jsonResponse({ apiVersion: "2.0.5", dataTimestamp: "2026-12-11T10:00:07" });
      }
      if (url.startsWith("https://clinicaltrials.gov/api/v2/studies?")) {
        return jsonResponse({
          totalCount: 2332,
          nextPageToken: "tok-next",
          studies: [
            {
              hasResults: true,
              protocolSection: {
                identificationModule: { nctId: "NCT02710448", briefTitle: "Public Health Diabetes Trial" },
                statusModule: {
                  overallStatus: "RECRUITING",
                  startDateStruct: { date: "2024-01-01" },
                  primaryCompletionDateStruct: { date: "2027-06-01" },
                },
                designModule: { studyType: "INTERVENTIONAL", phases: ["PHASE2"], enrollmentInfo: { count: 120 } },
                conditionsModule: { conditions: ["Diabetes"] },
                armsInterventionsModule: { interventions: [{ type: "DRUG", name: "Metformin" }] },
                sponsorCollaboratorsModule: { leadSponsor: { name: "NIH Clinical Center" } },
                contactsLocationsModule: { locations: [{ city: "Bethesda" }] },
              },
            },
          ],
        });
      }
      if (url === "https://clinicaltrials.gov/api/v2/studies/NCT02710448") {
        return jsonResponse({
          hasResults: true,
          protocolSection: {
            identificationModule: {
              nctId: "NCT02710448",
              briefTitle: "May Metformin be Used in Renal Failure?",
              organization: { fullName: "CHU Amiens" },
            },
            statusModule: { overallStatus: "COMPLETED" },
            descriptionModule: { briefSummary: "Public trial summary." },
            conditionsModule: { conditions: ["Type II Diabetes"], keywords: ["Metformin"] },
            designModule: { studyType: "INTERVENTIONAL", phases: ["PHASE2"] },
            armsInterventionsModule: { armGroups: [{ label: "Arm A" }], interventions: [{ name: "Metformin" }] },
            eligibilityModule: { sex: "ALL", minimumAge: "18 Years" },
            outcomesModule: { primaryOutcomes: [{ measure: "Lactate levels" }], secondaryOutcomes: [] },
            sponsorCollaboratorsModule: { leadSponsor: { name: "CHU Amiens" }, collaborators: [] },
            contactsLocationsModule: { locations: [{ city: "Amiens" }] },
          },
          resultsSection: {
            participantFlowModule: { preAssignmentDetails: "100 screened" },
            baselineCharacteristicsModule: { populationDescription: "Adults" },
            outcomeMeasuresModule: { outcomeMeasures: [{ title: "Primary" }] },
            adverseEventsModule: { frequencyThreshold: "5" },
          },
        });
      }
      if (url === "https://clinicaltrials.gov/api/v2/stats/size") {
        return jsonResponse({
          totalStudies: 615845,
          averageSizeBytes: 17337,
          percentiles: { "50%": 9900 },
          largestStudies: [{ id: "NCT02723955", sizeBytes: 3596689 }],
        });
      }
      if (url.startsWith("https://clinicaltrials.gov/api/v2/stats/field/values")) {
        return jsonResponse([
          {
            field: "protocolSection.statusModule.overallStatus",
            piece: "OverallStatus",
            type: "ENUM",
            missingStudiesCount: 0,
            uniqueValuesCount: 14,
            topValues: [{ value: "COMPLETED", studiesCount: 337923 }],
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = clinicalTrialsGovClient({}, request);
    await expect(client.probe()).resolves.toEqual({ apiVersion: "2.0.5", dataTimestamp: "2026-12-11T10:00:07" });

    const searched = await client.invoke("clinicaltrials_search_studies", {
      condition: "diabetes",
      intervention: "metformin",
      overallStatus: ["RECRUITING"],
      pageSize: 5,
      countTotal: true,
    });
    const study = await client.invoke("clinicaltrials_get_study", { nctId: "nct02710448" });
    const results = await client.invoke("clinicaltrials_get_study_results", { nctId: "NCT02710448" });
    const version = await client.invoke("clinicaltrials_get_version", {});
    const size = await client.invoke("clinicaltrials_get_stats_size", {});
    const fieldValues = await client.invoke("clinicaltrials_get_field_values", {
      fields: ["OverallStatus"],
      types: ["ENUM"],
    });

    expect(searched).toMatchObject({
      totalCount: 2332,
      nextPageToken: "tok-next",
      studies: [
        expect.objectContaining({
          nctId: "NCT02710448",
          briefTitle: "Public Health Diabetes Trial",
          overallStatus: "RECRUITING",
          locationsCount: 1,
          hasResults: true,
          url: "https://clinicaltrials.gov/study/NCT02710448",
        }),
      ],
    });
    expect(study).toMatchObject({
      nctId: "NCT02710448",
      briefSummary: "Public trial summary.",
      overallStatus: "COMPLETED",
      hasResults: true,
    });
    expect(results).toMatchObject({
      nctId: "NCT02710448",
      hasResults: true,
      participantFlow: { preAssignmentDetails: "100 screened" },
    });
    expect(version).toEqual({ apiVersion: "2.0.5", dataTimestamp: "2026-12-11T10:00:07" });
    expect(size).toMatchObject({ totalStudies: 615845, averageSizeBytes: 17337 });
    expect(fieldValues).toMatchObject({
      fields: [expect.objectContaining({ piece: "OverallStatus", uniqueValuesCount: 14 })],
    });

    for (const call of seen) {
      expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    }

    expect(seen.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: "https://clinicaltrials.gov/api/v2/version", method: "GET" },
      {
        url: "https://clinicaltrials.gov/api/v2/studies?query.cond=diabetes&query.intr=metformin&filter.overallStatus=RECRUITING&pageSize=5&countTotal=true",
        method: "GET",
      },
      { url: "https://clinicaltrials.gov/api/v2/studies/NCT02710448", method: "GET" },
      { url: "https://clinicaltrials.gov/api/v2/studies/NCT02710448", method: "GET" },
      { url: "https://clinicaltrials.gov/api/v2/version", method: "GET" },
      { url: "https://clinicaltrials.gov/api/v2/stats/size", method: "GET" },
      { url: "https://clinicaltrials.gov/api/v2/stats/field/values?fields=OverallStatus&types=ENUM", method: "GET" },
    ]);
  });

  it("rejects invalid inputs and unknown keys for all 6 tools, invalid payloads, HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    const client = clinicalTrialsGovClient({}, vi.fn(async () => jsonResponse({})));

    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["clinicaltrials_search_studies", { pageSize: 0 }, { condition: "cancer", extra: true }],
      ["clinicaltrials_get_study", { nctId: "../bad" }, { nctId: "NCT02710448", extra: true }],
      ["clinicaltrials_get_study_results", { nctId: "NCT123" }, { nctId: "NCT02710448", extra: true }],
      ["clinicaltrials_get_version", { extra: true }, { extra: 1 }],
      ["clinicaltrials_get_stats_size", { extra: true }, { extra: 1 }],
      ["clinicaltrials_get_field_values", { fields: [] }, { fields: ["OverallStatus"], extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(CLINICALTRIALS_GOV_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("clinicaltrials_search_studies", { overallStatus: ["INVALID"] })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("clinicaltrials_unknown", {})).rejects.toMatchObject({ status: 404 });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = clinicalTrialsGovClient({}, vi.fn(async () => jsonResponse({ apiVersion: "2.0.5" })), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });

    const badStudiesClient = clinicalTrialsGovClient({}, vi.fn(async () => jsonResponse({ studies: "oops" })));
    await expect(badStudiesClient.invoke("clinicaltrials_search_studies", {})).rejects.toMatchObject({ status: 502 });

    const badFieldsClient = clinicalTrialsGovClient({}, vi.fn(async () => jsonResponse({ notAnArray: true })));
    await expect(badFieldsClient.invoke("clinicaltrials_get_field_values", { fields: ["OverallStatus"] })).rejects.toMatchObject({ status: 502 });

    const notFoundClient = clinicalTrialsGovClient({}, vi.fn(async () => new Response("Not Found", { status: 404 })));
    await expect(notFoundClient.invoke("clinicaltrials_get_study", { nctId: "NCT99999999" })).rejects.toMatchObject({ status: 404 });

    const rateLimitedClient = clinicalTrialsGovClient({}, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = clinicalTrialsGovClient(
      {},
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("clinicaltrials_search_studies", { condition: "diabetes" })).rejects.toThrow(/4 MiB/);
  });
});
