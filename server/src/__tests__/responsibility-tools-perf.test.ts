import { describe, expect, it } from "vitest";
import { callResponsibilityTool } from "../services/responsibility-tools.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const AREA = "22222222-2222-4222-8222-222222222222";
const RESPONSIBILITY = "33333333-3333-4333-8333-333333333333";
const CREATED_RESP = "88888888-8888-4888-8888-888888888888";
const ROUTINE = "44444444-4444-4444-8444-444444444444";
const TASK_A = "55555555-5555-4555-8555-555555555551";
const TASK_B = "55555555-5555-4555-8555-555555555552";
const DB_A = "66666666-6666-4666-8666-666666666661";
const ISSUE = "77777777-7777-4777-8777-777777777777";
const AGENT = "88888888-0000-4000-8000-000000000000";
const base = { apiUrl: "http://paperclip.test/api", token: "agent-token", companyId: COMPANY, issueId: ISSUE, agentId: AGENT, companyPrefix: "ACM" };

function makeResponsibility(overrides: Record<string, unknown> = {}) {
  return {
    id: RESPONSIBILITY, companyId: COMPANY, ownerUserId: "owner", areaId: AREA, title: "Fundraising",
    description: null, standard: null, metricKind: "volume", metricName: null, metricUnit: null,
    metricTarget: null, metricLow: null, metricHigh: null, metricDirection: null, metricCurrent: null,
    metricUpdatedAt: null, runByAgentId: null, status: "active", source: "manual", evidence: null,
    healthOverride: null, healthNote: null, sortOrder: 0, proposedByAgentId: null, confirmedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
    rollup: {
      health: "not_measured", computedHealth: "not_measured", healthOverridden: false, metric: null,
      statusSentence: "", workSummary: [], projects: 0, routines: 0, routineAgentIds: [], openTasks: 0,
      blockedTasks: 0, agentTasks: 0, userTasks: 0, doneTasks: 0, nextDueAt: null, overdueProjects: [],
    },
    ...overrides,
  };
}

function makeOverview(responsibilities: Array<Record<string, unknown>> = []) {
  return {
    ownerUserId: "owner", areas: [], responsibilities, proposed: [],
    totals: { byHealth: {}, openTasks: 0, agentTasks: 0, userTasks: 0, blockedTasks: 0, projects: 0, lateProjects: 0 },
    loose: { projectCount: 0, openTaskCount: 0, routineCount: 0, projects: [], tasks: [], routines: [] },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("responsibility tools performance and concurrency", () => {
  it("resolves distinct items in one concurrent wave and preserves input order", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<Response>>>();
    let inFlight = 0;
    let peakInFlight = 0;
    let fileBody: unknown;

    const fetcher = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("http://paperclip.test/api", "");
      const method = init?.method ?? "GET";
      if (method === "GET") {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const gate = deferred<Response>();
        gates.set(path, gate);
        if (gates.size === 3) {
          gates.get(`/companies/${COMPANY}/record-databases/crm%2Fleads`)!.resolve(jsonResponse({ id: DB_A }));
          gates.get("/issues/ACM-2")!.resolve(jsonResponse({ id: TASK_B }));
          gates.get("/issues/ACM-1")!.resolve(jsonResponse({ id: TASK_A }));
        }
        try { return await gate.promise; } finally { inFlight -= 1; }
      }
      if (method === "POST" && path === `/responsibilities/${RESPONSIBILITY}/file`) {
        fileBody = JSON.parse(String(init?.body));
        return jsonResponse({ filed: [{ link: { id: "l1" }, created: true }, { link: { id: "l2" }, created: true }, { link: { id: "l3" }, created: true }, { link: { id: "l4" }, created: true }], unfiled: [] });
      }
      throw new Error(`unexpected ${method} ${path}`);
    }) as typeof fetch;

    const result = await callResponsibilityTool({
      ...base,
      name: "file_under_responsibility",
      arguments: {
        responsibilityId: RESPONSIBILITY,
        items: [{ kind: "task", id: "ACM-1" }, { kind: "routine", id: ROUTINE }, { kind: "task", id: "ACM-2" }, { kind: "record_database", id: "crm/leads" }],
      },
    }, fetcher);

    expect(peakInFlight).toBe(3);
    expect(fileBody).toEqual({
      items: [{ kind: "task", id: TASK_A }, { kind: "routine", id: ROUTINE }, { kind: "task", id: TASK_B }, { kind: "record_database", id: DB_A }],
    });
    expect(result).toMatchObject({ responsibilityId: RESPONSIBILITY, filed: 4, alreadyFiled: 0 });
  });

  it("deduplicates repeated (kind, id) lookups in resolveItems while preserving order and error parity", async () => {
    const getCounts = new Map<string, number>();
    let unfileBody: unknown;

    const fetcher = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("http://paperclip.test/api", "");
      const method = init?.method ?? "GET";
      if (method === "GET") {
        getCounts.set(path, (getCounts.get(path) ?? 0) + 1);
        if (path === "/issues/ACM-1") return jsonResponse({ id: TASK_A });
        if (path === `/companies/${COMPANY}/record-databases/crm%2Fleads`) return jsonResponse({ id: DB_A });
        if (path === "/issues/ACM-404") return jsonResponse({ error: "Issue not found" }, 404);
      }
      if (method === "POST" && path === `/responsibilities/${RESPONSIBILITY}/unfile`) {
        unfileBody = JSON.parse(String(init?.body));
        return jsonResponse({ unfiled: [{ id: "u1" }, { id: "u2" }] });
      }
      throw new Error(`unexpected ${method} ${path}`);
    }) as typeof fetch;

    const res = await callResponsibilityTool({
      ...base,
      name: "remove_from_responsibility",
      arguments: {
        responsibilityId: RESPONSIBILITY,
        items: [{ kind: "task", id: "ACM-1" }, { kind: "record_database", id: "crm/leads" }, { kind: "task", id: "ACM-1" }, { kind: "record_database", id: "crm/leads" }],
      },
    }, fetcher);

    expect(getCounts.get("/issues/ACM-1")).toBe(1);
    expect(getCounts.get(`/companies/${COMPANY}/record-databases/crm%2Fleads`)).toBe(1);
    expect(unfileBody).toEqual({
      items: [{ kind: "task", id: TASK_A }, { kind: "record_database", id: DB_A }, { kind: "task", id: TASK_A }, { kind: "record_database", id: DB_A }],
    });
    expect(res).toMatchObject({ responsibilityId: RESPONSIBILITY, unfiled: 2, notFiledThere: 2 });

    await expect(callResponsibilityTool({
      ...base,
      name: "file_under_responsibility",
      arguments: { responsibilityId: RESPONSIBILITY, items: [{ kind: "task", id: "ACM-404" }, { kind: "task", id: "ACM-404" }] },
    }, fetcher)).rejects.toMatchObject({ status: 404, message: "Issue not found" });
    expect(getCounts.get("/issues/ACM-404")).toBe(1);

    const beforeInvalid = getCounts.size;
    await expect(callResponsibilityTool({
      ...base,
      name: "file_under_responsibility",
      arguments: { responsibilityId: RESPONSIBILITY, items: [{ kind: "task", id: "ACM-999" }, { kind: "project", id: "not-a-uuid" }] },
    }, fetcher)).rejects.toMatchObject({ status: 422, message: "A project id must be a UUID" });
    expect(getCounts.size).toBe(beforeInvalid);
  });

  it("overlaps overview and deduplicated item resolution in Wave 1 before sequenced file then standards writes", async () => {
    for (const mode of ["created", "reused"] as const) {
      const targetId = mode === "created" ? CREATED_RESP : RESPONSIBILITY;
      const readGates = new Map<string, ReturnType<typeof deferred<Response>>>();
      const getCounts = new Map<string, number>();
      const writeOrder: string[] = [];
      let readInFlight = 0;
      let peakReadInFlight = 0;
      let fileBody: unknown;

      const fetcher = (async (url: string | URL, init?: RequestInit) => {
        const path = String(url).replace("http://paperclip.test/api", "");
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getCounts.set(path, (getCounts.get(path) ?? 0) + 1);
          readInFlight += 1;
          peakReadInFlight = Math.max(peakReadInFlight, readInFlight);
          const gate = deferred<Response>();
          readGates.set(path, gate);
          if (readGates.size === 3) {
            readGates.get(`/companies/${COMPANY}/responsibilities?includeLetGo=false`)!.resolve(
              jsonResponse(makeOverview(mode === "reused" ? [makeResponsibility()] : [])),
            );
            readGates.get("/issues/ACM-1")!.resolve(jsonResponse({ id: TASK_A }));
            readGates.get(`/companies/${COMPANY}/record-databases/crm%2Fleads`)!.resolve(jsonResponse({ id: DB_A }));
          }
          try { return await gate.promise; } finally { readInFlight -= 1; }
        }
        if (method === "POST" && path === `/companies/${COMPANY}/responsibilities`) {
          return jsonResponse(makeResponsibility({ id: CREATED_RESP, title: "Hiring" }), 200, { "x-paperclip-dashboard-version": "v-create" });
        }
        if (method === "POST" && path === `/responsibilities/${targetId}/file`) {
          writeOrder.push("file:start");
          fileBody = JSON.parse(String(init?.body));
          await Promise.resolve();
          writeOrder.push("file:end");
          return jsonResponse({ filed: [{ link: { id: "l1" }, created: true }, { link: { id: "l2" }, created: true }, { link: { id: "l3" }, created: true }], unfiled: [] }, 200, { "x-paperclip-dashboard-version": "v-file" });
        }
        if (method === "PUT" && path === `/responsibilities/${targetId}/standards`) {
          writeOrder.push("standards:start");
          writeOrder.push("standards:end");
          return jsonResponse({ revisionNumber: 3 });
        }
        throw new Error(`unexpected ${method} ${path}`);
      }) as typeof fetch;

      const result = await callResponsibilityTool({
        ...base,
        name: "create_responsibility",
        arguments: {
          title: mode === "created" ? "Hiring" : "Fundraising",
          fileItems: [{ kind: "task", id: "ACM-1" }, { kind: "record_database", id: "crm/leads" }, { kind: "task", id: "ACM-1" }],
          standardsMarkdown: "# Bar\nRespond within 24h",
        },
      }, fetcher);

      expect(peakReadInFlight).toBe(3);
      expect(getCounts.get("/issues/ACM-1")).toBe(1);
      expect(fileBody).toEqual({
        items: [{ kind: "task", id: TASK_A }, { kind: "record_database", id: DB_A }, { kind: "task", id: TASK_A }],
      });
      expect(writeOrder).toEqual(["file:start", "file:end", "standards:start", "standards:end"]);
      expect(result).toMatchObject(mode === "created"
        ? { created: true, filedItems: 3, standardsRevisionNumber: 3, dashboardVersionId: "v-file" }
        : { created: false, filedItems: 3, dashboardVersionId: "v-file" });
    }
  });

  it("aborts before any mutating write when resolveItems fails and never sends PUT /standards if POST /file fails", async () => {
    const mutations: string[] = [];
    const invalidFetcher = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("http://paperclip.test/api", "");
      const method = init?.method ?? "GET";
      if (method !== "GET") mutations.push(`${method} ${path}`);
      if (method === "GET" && path === `/companies/${COMPANY}/responsibilities?includeLetGo=false`) return jsonResponse(makeOverview());
      if (method === "GET" && path === "/issues/ACM-404") return jsonResponse({ error: "Issue not found" }, 404);
      throw new Error(`unexpected ${method} ${path}`);
    }) as typeof fetch;

    await expect(callResponsibilityTool({
      ...base,
      name: "create_responsibility",
      arguments: { title: "Hiring", fileItems: [{ kind: "project", id: "not-a-uuid" }], standardsMarkdown: "# Bar" },
    }, invalidFetcher)).rejects.toMatchObject({ status: 422, message: "A project id must be a UUID" });

    await expect(callResponsibilityTool({
      ...base,
      name: "create_responsibility",
      arguments: { title: "Hiring", fileItems: [{ kind: "task", id: "ACM-404" }], standardsMarkdown: "# Bar" },
    }, invalidFetcher)).rejects.toMatchObject({ status: 404, message: "Issue not found" });
    expect(mutations).toEqual([]);

    for (const mode of ["created", "reused"] as const) {
      const targetId = mode === "created" ? CREATED_RESP : RESPONSIBILITY;
      const calls: string[] = [];
      const failFileFetcher = (async (url: string | URL, init?: RequestInit) => {
        const path = String(url).replace("http://paperclip.test/api", "");
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (method === "GET" && path === `/companies/${COMPANY}/responsibilities?includeLetGo=false`) {
          return jsonResponse(makeOverview(mode === "reused" ? [makeResponsibility()] : []));
        }
        if (method === "POST" && path === `/companies/${COMPANY}/responsibilities`) return jsonResponse(makeResponsibility({ id: CREATED_RESP, title: "Hiring" }));
        if (method === "POST" && path === `/responsibilities/${targetId}/file`) return jsonResponse({ error: "Filing conflict" }, 409);
        if (method === "PUT" && path === `/responsibilities/${targetId}/standards`) return jsonResponse({ revisionNumber: 1 });
        throw new Error(`unexpected ${method} ${path}`);
      }) as typeof fetch;

      await expect(callResponsibilityTool({
        ...base,
        name: "create_responsibility",
        arguments: { title: mode === "created" ? "Hiring" : "Fundraising", fileItems: [{ kind: "routine", id: ROUTINE }], standardsMarkdown: "# Bar" },
      }, failFileFetcher)).rejects.toMatchObject({ status: 409, message: "Filing conflict" });
      expect(calls).not.toContain(`PUT /responsibilities/${targetId}/standards`);
    }

    const failStandardsFetcher = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("http://paperclip.test/api", "");
      const method = init?.method ?? "GET";
      if (method === "GET" && path === `/companies/${COMPANY}/responsibilities?includeLetGo=false`) return jsonResponse(makeOverview());
      if (method === "POST" && path === `/companies/${COMPANY}/responsibilities`) return jsonResponse(makeResponsibility({ id: CREATED_RESP, title: "Hiring" }));
      if (method === "POST" && path === `/responsibilities/${CREATED_RESP}/file`) return jsonResponse({ filed: [{ link: { id: "l1" }, created: true }], unfiled: [] });
      if (method === "PUT" && path === `/responsibilities/${CREATED_RESP}/standards`) return jsonResponse({ error: "Standards rejected" }, 422);
      throw new Error(`unexpected ${method} ${path}`);
    }) as typeof fetch;

    await expect(callResponsibilityTool({
      ...base,
      name: "create_responsibility",
      arguments: { title: "Hiring", fileItems: [{ kind: "routine", id: ROUTINE }], standardsMarkdown: "# Bar" },
    }, failStandardsFetcher)).rejects.toMatchObject({ status: 422, message: "Standards rejected" });
  });
});
