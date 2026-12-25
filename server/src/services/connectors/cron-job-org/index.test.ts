import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  CRON_JOB_ORG_API_URL,
  CRON_JOB_ORG_METHOD,
  CRON_JOB_ORG_TOOLS,
  cronJobOrgClient,
  cronJobOrgRisk,
  isCronJobOrgConnection,
  isCurrentCronJobOrgCatalogEntry,
} from "./index.js";

const TEST_SECRET = "cjo_secret_api_key_445566";
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_SECRET}` };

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
      sourceTemplateKey: "cron-job-org",
      connectionMethodKey: CRON_JOB_ORG_METHOD,
      url: CRON_JOB_ORG_API_URL,
      ...overrides,
    },
  };
}

describe("cron-job-org REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    const entry = REST_CONNECTORS.find((c) => c.sourceTemplateKey === "cron-job-org");
    expect(entry).toBeDefined();
    expect(restConnectorFor(makeConnection())).toBe(entry);
    expect(restConnectorFor(makeConnection({ url: `${CRON_JOB_ORG_API_URL}/` }))).toBe(entry);
    expect(isCronJobOrgConnection(makeConnection({ url: "https://evil.example.com" }))).toBe(false);

    expect(CRON_JOB_ORG_TOOLS).toHaveLength(6);
    expect(CRON_JOB_ORG_TOOLS.filter((t) => cronJobOrgRisk(t.name) === "read")).toHaveLength(3);
    expect(CRON_JOB_ORG_TOOLS.filter((t) => cronJobOrgRisk(t.name) === "write")).toHaveLength(2);
    expect(CRON_JOB_ORG_TOOLS.filter((t) => cronJobOrgRisk(t.name) === "destructive")).toHaveLength(1);
    expect(cronJobOrgRisk("cron_job_org_unknown")).toBe("destructive");

    for (const tool of CRON_JOB_ORG_TOOLS) {
      const riskLevel = cronJobOrgRisk(tool.name);
      expect(
        isCurrentCronJobOrgCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes jobs, redacts secrets, omits HTTP Basic credentials and extended headers, and executes all 6 tools", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? init.body : null;
      calls.push({ url, method, body });
      const parsed = new URL(url);
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TEST_SECRET}`);

      if (method === "GET" && parsed.pathname === "/jobs") {
        return jsonResponse({
          someFailed: false,
          jobs: [
            {
              jobId: 9071689,
              title: `Paperclip Test Job ${TEST_SECRET}`,
              url: "https://alice:shortpass@example.com/hook",
              enabled: false,
              lastStatus: 0,
            },
          ],
        });
      }
      if (method === "GET" && parsed.pathname === "/jobs/9071689") {
        return jsonResponse({
          jobDetails: {
            jobId: 9071689,
            title: "Paperclip Test Job",
            url: "https://alice:shortpass@example.com/hook",
            enabled: false,
            auth: { enable: true, user: "secret_user", password: "SUPER_SECRET_PASSWORD" },
            extendedData: { headers: ["Authorization: Bearer TOP_SECRET_JOB_HDR"], body: "secret_body" },
            notification: { onFailure: true },
          },
        });
      }
      if (method === "GET" && parsed.pathname === "/jobs/9071689/history") {
        return jsonResponse({
          history: [{ identifier: "h1", jobId: 9071689, status: 1, httpStatus: 200, duration: 120 }],
          predictions: [1797172200],
        });
      }
      if (method === "PUT" && parsed.pathname === "/jobs") {
        expect(JSON.parse(body ?? "{}")).toEqual({
          job: { url: "https://paperclip.ing/health", title: "Health Ping", enabled: false },
        });
        return jsonResponse({ jobId: 9071690 });
      }
      if (method === "PATCH" && parsed.pathname === "/jobs/9071690") {
        expect(JSON.parse(body ?? "{}")).toEqual({
          job: { enabled: true, requestTimeout: 15 },
        });
        return jsonResponse({});
      }
      if (method === "DELETE" && parsed.pathname === "/jobs/9071690") {
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const client = cronJobOrgClient(AUTH_HEADERS, request);
    const probe = (await client.probe()) as { ok: boolean; jobCount: number };
    expect(probe).toEqual({ ok: true, jobCount: 1, someFailed: false });

    const list = (await client.invoke("cron_job_org_list_jobs", {})) as { jobs: Array<{ title: string; url: string }> };
    expect(list.jobs[0]?.title).not.toContain(TEST_SECRET);
    expect(list.jobs[0]?.url).toBe("https://example.com/hook");
    expect(JSON.stringify(list)).not.toContain("shortpass");
    expect(JSON.stringify(list)).not.toContain("alice");

    const detail = (await client.invoke("cron_job_org_get_job", { jobId: 9071689 })) as {
      jobDetails: { url: string };
    };
    expect(detail.jobDetails.url).toBe("https://example.com/hook");
    expect(JSON.stringify(detail)).not.toContain("shortpass");
    expect(JSON.stringify(detail)).not.toContain("alice");
    expect(JSON.stringify(detail)).not.toContain("SUPER_SECRET_PASSWORD");
    expect(JSON.stringify(detail)).not.toContain("TOP_SECRET_JOB_HDR");
    expect(JSON.stringify(detail)).not.toContain("secret_user");

    const history = (await client.invoke("cron_job_org_get_job_history", { jobId: 9071689 })) as {
      history: Array<{ httpStatus: number }>;
      predictions: number[];
    };
    expect(history.history[0]?.httpStatus).toBe(200);
    expect(history.predictions).toEqual([1797172200]);

    const created = (await client.invoke("cron_job_org_create_job", {
      url: "https://paperclip.ing/health",
      title: "Health Ping",
    })) as { jobId: number };
    expect(created.jobId).toBe(9071690);

    const updated = (await client.invoke("cron_job_org_update_job", {
      jobId: 9071690,
      enabled: true,
      requestTimeout: 15,
    })) as { updated: boolean };
    expect(updated.updated).toBe(true);

    const deleted = (await client.invoke("cron_job_org_delete_job", { jobId: 9071690 })) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);
    expect(calls).toHaveLength(7);
  });

  it("rejects missing credentials, invalid inputs, and unknown keys for all 6 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => cronJobOrgClient({}, request)).toThrow(/Reconnect cron-job\.org/);
    const client = cronJobOrgClient(AUTH_HEADERS, request);
    await expect(client.invoke("cron_job_org_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["cron_job_org_list_jobs", { unexpected: true }],
      ["cron_job_org_get_job", { jobId: 0 }],
      ["cron_job_org_get_job", { jobId: 9071689, unexpected: true }],
      ["cron_job_org_get_job_history", { jobId: -1 }],
      ["cron_job_org_get_job_history", { jobId: 9071689, unexpected: true }],
      ["cron_job_org_create_job", { url: "javascript:alert(1)" }],
      ["cron_job_org_create_job", { url: "https://example.com", unexpected: true }],
      ["cron_job_org_update_job", { jobId: 9071689 }],
      ["cron_job_org_update_job", { jobId: 9071689, enabled: true, unexpected: true }],
      ["cron_job_org_delete_job", { jobId: 0 }],
      ["cron_job_org_delete_job", { jobId: 9071689, unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP 401/429, malformed lists, write outcome_unknown on 504/unconfirmed 2xx, 4 MiB output_limit, and active mid-flight abort", async () => {
    const err401 = cronJobOrgClient(AUTH_HEADERS, async () => jsonResponse({ error: `Unauthorized ${TEST_SECRET}` }, 401));
    await expect(err401.probe()).rejects.toMatchObject({ status: 401 });

    const err429 = cronJobOrgClient(AUTH_HEADERS, async () => jsonResponse({ error: "Rate limited" }, 429));
    await expect(err429.invoke("cron_job_org_list_jobs", {})).rejects.toMatchObject({ status: 429 });

    const badList = cronJobOrgClient(AUTH_HEADERS, async () => jsonResponse({ jobs: [null] }));
    await expect(badList.invoke("cron_job_org_list_jobs", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "cron_job_org_invalid_response" },
    });

    const missingId = cronJobOrgClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(
      missingId.invoke("cron_job_org_create_job", { url: "https://example.com" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "cron_job_org_outcome_unknown" } });

    const writeAbort = new AbortController();
    let writeDispatched = false;
    let markWriteDispatched!: () => void;
    const writeDispatchedPromise = new Promise<void>((resolve) => {
      markWriteDispatched = resolve;
    });
    const timeoutWrite = cronJobOrgClient(
      AUTH_HEADERS,
      async (_url, init) => {
        writeDispatched = true;
        markWriteDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Timeout");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      writeAbort.signal,
    );
    const pendingWrite = timeoutWrite.invoke("cron_job_org_create_job", { url: "https://example.com" });
    await writeDispatchedPromise;
    writeAbort.abort();
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "cron_job_org_outcome_unknown" },
    });
    expect(writeDispatched).toBe(true);

    const oversized = cronJobOrgClient(AUTH_HEADERS, async () =>
      jsonResponse({ jobs: [{ jobId: 1, title: "x".repeat(4 * 1024 * 1024 + 64) }] }),
    );
    await expect(oversized.invoke("cron_job_org_list_jobs", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "cron_job_org_output_limit" },
    });

    const readAbort = new AbortController();
    let readDispatched = false;
    let markReadDispatched!: () => void;
    const readDispatchedPromise = new Promise<void>((resolve) => {
      markReadDispatched = resolve;
    });
    const abortable = cronJobOrgClient(
      AUTH_HEADERS,
      async (_url, init) => {
        readDispatched = true;
        markReadDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      readAbort.signal,
    );
    const pendingRead = abortable.invoke("cron_job_org_list_jobs", {});
    await readDispatchedPromise;
    readAbort.abort();
    await expect(pendingRead).rejects.toMatchObject({
      status: 504,
      details: { code: "cron_job_org_deadline_exceeded" },
    });
    expect(readDispatched).toBe(true);
  });
});
