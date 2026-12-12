import { describe, expect, it } from "vitest";
import { runnerApiCatalog } from "../services/native-runtime/runner-api-catalog.js";
import { callRecordTool, isRecordTool, RECORD_TOOL_NAMES } from "../services/record-tools.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const DB_ID = "22222222-2222-4222-8222-222222222222";
const COL_STATUS_ID = "33333333-3333-4333-8333-333333333333";
const COL_KIND_ID = "44444444-4444-4444-8444-444444444444";
const RECORD_ID = "55555555-5555-4555-8555-555555555555";
const ISSUE_ID = "77777777-7777-4777-8777-777777777777";
const RUN_ID = "88888888-8888-4888-8888-888888888888";
const ASSET_ID = "99999999-9999-4999-8999-999999999999";

function dbDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: DB_ID,
    companyId: COMPANY,
    path: "marketing/campaigns",
    name: "Campaigns",
    singularName: "Campaign",
    description: "Feature launch campaigns",
    instructions: "Write Messaging Brief in page body.",
    icon: null,
    accessMode: "company_open",
    schemaVersion: 1,
    recordCount: 1,
    naturalKeyColumnIds: [],
    useTitleInNaturalKey: true,
    columns: [
      { id: COL_STATUS_ID, companyId: COMPANY, databaseId: DB_ID, key: "status", name: "Status", kind: "status", config: {}, required: false, position: 0 },
      { id: COL_KIND_ID, companyId: COMPANY, databaseId: DB_ID, key: "tier", name: "Tier", kind: "select", config: {}, required: false, position: 1 },
    ],
    views: [],
    effectivePermissions: { canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
    derivedJsonSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" },
    archivedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function recDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: RECORD_ID,
    companyId: COMPANY,
    databaseId: DB_ID,
    databasePath: "marketing/campaigns",
    recordKey: "slack-in-paperclip",
    title: "Slack in Paperclip",
    properties: { status: "briefing", tier: "tier_2" },
    body: "# Messaging Brief",
    generation: 2,
    externalRef: null,
    linkedIssues: [],
    attachments: [],
    archivedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function fakeApi(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ method: string; path: string; auth: string | null; runId: string | null; body?: unknown; formData?: FormData }> = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const path = href.replace("http://paperclip.test/api", "");
    const isForm = init?.body instanceof FormData;
    calls.push({
      method,
      path,
      auth: headers.get("authorization"),
      runId: headers.get("x-paperclip-run-id"),
      ...(isForm ? { formData: init.body as FormData } : init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    const route = routes[`${method} ${path}`] ?? routes[path];
    if (!route) throw new Error(`unexpected request ${method} ${path}`);
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetcher };
}

const base = {
  apiUrl: "http://paperclip.test/api",
  token: "agent-token",
  companyId: COMPANY,
  issueId: ISSUE_ID,
  runId: RUN_ID,
  companyPrefix: "ACME",
};

describe("record tools", () => {
  it("registers all 9 dedicated record tools in runnerApiCatalog dedicatedTools", () => {
    for (const name of RECORD_TOOL_NAMES) {
      expect(isRecordTool(name)).toBe(true);
    }
    const catalog = runnerApiCatalog();
    const recordOps = catalog.filter(
      (op) => op.path.includes("/record-databases") || /\/records(\/|$)/.test(op.path),
    );
    expect(recordOps.length).toBeGreaterThanOrEqual(20);
    for (const op of recordOps) {
      expect(op.dedicatedTools.length, `${op.method} ${op.path}`).toBeGreaterThan(0);
    }
  });

  it("lists databases with folder tree and omits derivedJsonSchema by default on get_record_database", async () => {
    const api = fakeApi({
      [`GET /companies/${COMPANY}/record-databases?prefix=marketing`]: {
        body: {
          folders: [{ path: "marketing", name: "marketing", parentPath: null, depth: 1, directDatabaseCount: 1, databaseCount: 1, recordCount: 1, children: [] }],
          databases: [{ id: DB_ID, path: "marketing/campaigns", name: "Campaigns" }],
        },
      },
      [`GET /companies/${COMPANY}/record-databases/marketing%2Fcampaigns`]: { body: dbDetail() },
    });

    const listed = (await callRecordTool(
      { ...base, name: "list_record_databases", arguments: { prefix: "marketing" } },
      api.fetcher,
    )) as Record<string, any>;
    expect(listed.href).toBe("/ACME/records");
    expect(listed.databases[0].href).toBe("/ACME/records/marketing/campaigns");
    expect(api.calls[0]?.runId).toBe(RUN_ID);

    const compact = (await callRecordTool(
      { ...base, name: "get_record_database", arguments: { database: "marketing/campaigns" } },
      api.fetcher,
    )) as Record<string, any>;
    expect(compact.href).toBe("/ACME/records/marketing/campaigns");
    expect(compact).not.toHaveProperty("derivedJsonSchema");

    const withSchema = (await callRecordTool(
      { ...base, name: "get_record_database", arguments: { database: "marketing/campaigns", includeJsonSchema: true } },
      api.fetcher,
    )) as Record<string, any>;
    expect(withSchema).toHaveProperty("derivedJsonSchema");
  });

  it("creates a restricted database with humanized default name and applies explicit permission grants", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases`]: {
        status: 201,
        body: dbDetail({ path: "hiring/candidates", name: "Candidates", accessMode: "restricted" }),
      },
      [`PUT /companies/${COMPANY}/record-databases/${DB_ID}/permissions`]: {
        body: {
          accessMode: "restricted",
          permissions: [{ principalType: "user", principalId: "user-1", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true }],
        },
      },
      [`GET /companies/${COMPANY}/record-databases/${DB_ID}`]: {
        body: dbDetail({ path: "hiring/candidates", name: "Candidates", accessMode: "restricted" }),
      },
    });

    const created = (await callRecordTool(
      {
        ...base,
        name: "create_record_database",
        arguments: {
          path: "hiring/candidates",
          accessMode: "restricted",
          permissions: [{ principalType: "user", principalId: "user-1", canManageSchema: true }],
        },
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(api.calls[0]?.body).toMatchObject({ path: "hiring/candidates", name: "Candidates", accessMode: "restricted" });
    expect(api.calls[1]?.body).toMatchObject({
      accessMode: "restricted",
      permissions: [{ principalType: "user", principalId: "user-1", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true }],
    });
    expect(created.href).toBe("/ACME/records/hiring/candidates");
  });

  it("updates database columns, resolves column keys to UUIDs on views, and supports folder rename", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/columns`]: {
        status: 201,
        body: { column: { id: "col-new", key: "slug", kind: "text" }, database: dbDetail() },
      },
      [`POST /companies/${COMPANY}/record-databases/${DB_ID}/views`]: {
        status: 201,
        body: { id: "view-1", name: "Campaign Board", layout: "board" },
      },
      [`GET /companies/${COMPANY}/record-databases/${DB_ID}`]: { body: dbDetail() },
      [`POST /companies/${COMPANY}/record-databases/folders/rename`]: {
        body: { fromPrefix: "aeo", toPrefix: "growth", movedCount: 3 },
      },
    });

    await callRecordTool(
      {
        ...base,
        name: "update_record_database",
        arguments: {
          database: "marketing/campaigns",
          columns: [{ key: "slug", name: "Slug", kind: "text" }],
          views: [
            {
              name: "Campaign Board",
              layout: "board",
              groupByColumnId: "status",
              visibleColumnIds: ["tier"],
              settings: { colorColumns: true },
            },
          ],
        },
      },
      api.fetcher,
    );

    expect(api.calls[1]?.body).toMatchObject({
      name: "Campaign Board",
      layout: "board",
      groupByColumnId: COL_STATUS_ID,
      visibleColumnIds: [COL_KIND_ID],
    });

    const renamed = (await callRecordTool(
      { ...base, name: "update_record_database", arguments: { renameFolder: { fromPrefix: "aeo", toPrefix: "growth" } } },
      api.fetcher,
    )) as Record<string, any>;
    expect(renamed.movedCount).toBe(3);
  });

  it("queries database records and lists active-task linked records when database is omitted", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/records/query`]: {
        body: {
          database: { id: DB_ID, path: "marketing/campaigns", name: "Campaigns" },
          records: [recDetail()],
          nextCursor: null,
        },
      },
      [`GET /issues/${ISSUE_ID}/records`]: {
        body: {
          records: [
            {
              relationship: "work",
              note: null,
              database: { id: DB_ID, path: "marketing/campaigns", name: "Campaigns" },
              record: { id: RECORD_ID, recordKey: "slack-in-paperclip", title: "Slack in Paperclip" },
            },
          ],
        },
      },
    });

    const queried = (await callRecordTool(
      {
        ...base,
        name: "query_records",
        arguments: { database: "marketing/campaigns", filters: [{ field: "status", operator: "eq", value: "briefing" }] },
      },
      api.fetcher,
    )) as Record<string, any>;
    expect(queried.records[0].href).toBe(`/ACME/records/item/${RECORD_ID}`);

    const forTask = (await callRecordTool(
      { ...base, name: "query_records", arguments: {} },
      api.fetcher,
    )) as Record<string, any>;
    expect(forTask.taskId).toBe(ISSUE_ID);
    expect(forTask.records[0].href).toBe(`/ACME/records/item/${RECORD_ID}`);
  });

  it("upserts records with task links and threads expectedGeneration across update_record mutations", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/records/upsert`]: {
        status: 201,
        body: { created: true, matchedBy: null, record: recDetail({ generation: 1 }) },
      },
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/issues`]: {
        body: recDetail({ generation: 1, linkedIssues: [{ issueId: "ACME-142", relationship: "work" }] }),
      },
      [`GET /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/records/slack-in-paperclip`]: {
        body: recDetail({ generation: 2 }),
      },
      [`PATCH /companies/${COMPANY}/records/${RECORD_ID}`]: {
        body: recDetail({ generation: 3, properties: { status: "active" } }),
      },
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/relations`]: {
        body: recDetail({ generation: 4 }),
      },
    });

    const upserted = (await callRecordTool(
      {
        ...base,
        name: "upsert_record",
        arguments: {
          database: "marketing/campaigns",
          recordKey: "slack-in-paperclip",
          title: "Slack in Paperclip",
          properties: { status: "briefing" },
          tasks: [{ issueId: "ACME-142", relationship: "work" }],
        },
      },
      api.fetcher,
    )) as Record<string, any>;
    expect(upserted.created).toBe(true);
    expect(upserted.record.href).toBe(`/ACME/records/item/${RECORD_ID}`);

    const updated = (await callRecordTool(
      {
        ...base,
        name: "update_record",
        arguments: {
          database: "marketing/campaigns",
          record: "slack-in-paperclip",
          properties: { status: "active" },
          relations: [{ column: "assets", add: ["slack-hero-clip"] }],
          expectedGeneration: 2,
        },
      },
      api.fetcher,
    )) as Record<string, any>;
    expect(api.calls[3]?.body).toMatchObject({ properties: { status: "active" }, expectedGeneration: 2 });
    expect(api.calls[4]?.body).toMatchObject({ column: "assets", targetRecords: ["slack-hero-clip"], expectedGeneration: 3 });
    expect(updated.generation).toBe(4);
  });

  it("uploads workspace media via attach_record_file and infers video/mp4 MIME type", async () => {
    const api = fakeApi({
      [`GET /companies/${COMPANY}/record-databases/marketing%2Fassets/records/hero-clip`]: {
        body: recDetail({ databasePath: "marketing/assets", recordKey: "hero-clip" }),
      },
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/attachments`]: {
        status: 201,
        body: {
          attachment: { assetId: ASSET_ID, filename: "demo.mp4", contentType: "video/mp4", contentPath: `/api/assets/${ASSET_ID}/content` },
          record: recDetail({ databasePath: "marketing/assets", recordKey: "hero-clip", generation: 3 }),
        },
      },
    });

    const res = (await callRecordTool(
      {
        ...base,
        name: "attach_record_file",
        arguments: { database: "marketing/assets", record: "hero-clip", path: "clips/demo.mp4", column: "file", expectedGeneration: 2 },
        readFile: async () => ({
          bytes: Buffer.from("mp4-bytes"),
          filename: "demo.mp4",
          contentType: "application/octet-stream",
        }),
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(res.attachment.assetId).toBe(ASSET_ID);
    const form = api.calls[1]?.formData;
    expect(form?.get("column")).toBe("file");
    expect(form?.get("expectedGeneration")).toBe("2");
    const uploadedFile = form?.get("file") as File;
    expect(uploadedFile.name).toBe("demo.mp4");
    expect(uploadedFile.type).toBe("video/mp4");

    await expect(
      callRecordTool(
        {
          ...base,
          name: "attach_record_file",
          arguments: { record: RECORD_ID, path: "a.png", artifactId: ASSET_ID },
          readFile: async () => ({ bytes: Buffer.from("x"), filename: "a.png", contentType: "image/png" }),
        },
        api.fetcher,
      ),
    ).rejects.toThrow(/Specify exactly one of path/);
  });
});
