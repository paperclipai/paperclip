import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { runnerApiCatalog } from "../services/native-runtime/runner-api-catalog.js";
import { callRecordTool, isRecordTool, RECORD_TOOL_NAMES } from "../services/record-tools.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const DB_ID = "22222222-2222-4222-8222-222222222222";
const COL_STATUS_ID = "33333333-3333-4333-8333-333333333333";
const COL_KIND_ID = "44444444-4444-4444-8444-444444444444";
const COL_SLUG_ID = "45454545-4545-4545-8545-454545454545";
const RECORD_ID = "55555555-5555-4555-8555-555555555555";
const AGENT_ID = "66666666-6666-4666-8666-666666666666";
const ISSUE_ID = "77777777-7777-4777-8777-777777777777";
const RUN_ID = "88888888-8888-4888-8888-888888888888";
const ASSET_ID = "99999999-9999-4999-8999-999999999999";
const VIEW_TABLE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIEW_BOARD_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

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
    createdByAgentId: AGENT_ID,
    columns: [
      { id: COL_STATUS_ID, companyId: COMPANY, databaseId: DB_ID, key: "status", name: "Status", kind: "status", config: {}, required: false, position: 0 },
      { id: COL_KIND_ID, companyId: COMPANY, databaseId: DB_ID, key: "tier", name: "Tier", kind: "select", config: {}, required: false, position: 1 },
    ],
    views: [
      { id: VIEW_TABLE_ID, name: "All Records", layout: "table", isDefault: true },
      { id: VIEW_BOARD_ID, name: "By Status", layout: "board", isDefault: false },
    ],
    permissions: [],
    effectivePermissions: { read: true, create: true, update: true, delete: true, manage_schema: true },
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
  agentId: AGENT_ID,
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
      const isApiOnlyRecordOp =
        (op.method === "POST" && /\/record-databases\/\{[^}]+\}\/records$/.test(op.path)) ||
        (op.method === "POST" && /\/record-databases\/\{[^}]+\}\/export$/.test(op.path)) ||
        /\/record-databases\/folders\/permissions$/.test(op.path) ||
        (op.method === "POST" && /\/records\/batch-hydrate$/.test(op.path)) ||
        (op.method === "POST" && /\/records\/\{[^}]+\}\/promote$/.test(op.path)) ||
        /\/records\/\{[^}]+\}\/(?:history|document\/revisions(?:\/\{[^}]+\}(?:\/restore)?)?|document\/annotations(?:\/.+)?)$/.test(
          op.path,
        );
      if (isApiOnlyRecordOp) {
        expect(op.dedicatedTools, `${op.method} ${op.path}`).toEqual([]);
      } else {
        expect(op.dedicatedTools.length, `${op.method} ${op.path}`).toBeGreaterThan(0);
      }
    }
  });

  it("lists databases with prefix and search filters and omits derivedJsonSchema by default on get_record_database", async () => {
    const api = fakeApi({
      [`GET /companies/${COMPANY}/record-databases?prefix=marketing&search=camp`]: {
        body: {
          folders: [{ path: "marketing", name: "marketing", parentPath: null, depth: 1, directDatabaseCount: 1, databaseCount: 1, recordCount: 1, children: [] }],
          databases: [{ id: DB_ID, path: "marketing/campaigns", name: "Campaigns" }],
        },
      },
      [`GET /companies/${COMPANY}/record-databases/marketing%2Fcampaigns`]: { body: dbDetail() },
    });

    const listed = (await callRecordTool(
      { ...base, name: "list_record_databases", arguments: { prefix: "marketing", search: "camp" } },
      api.fetcher,
    )) as Record<string, any>;
    expect(listed.href).toBe("/ACME/databases");
    expect(listed.databases[0].href).toBe("/ACME/databases/marketing/campaigns");
    expect(api.calls[0]?.runId).toBe(RUN_ID);

    const compact = (await callRecordTool(
      { ...base, name: "get_record_database", arguments: { database: "marketing/campaigns" } },
      api.fetcher,
    )) as Record<string, any>;
    expect(compact.href).toBe("/ACME/databases/marketing/campaigns");
    expect(compact).not.toHaveProperty("derivedJsonSchema");

    const withSchema = (await callRecordTool(
      { ...base, name: "get_record_database", arguments: { database: "marketing/campaigns", includeJsonSchema: true } },
      api.fetcher,
    )) as Record<string, any>;
    expect(withSchema).toHaveProperty("derivedJsonSchema");
  });

  it("defaults accessMode to restricted when permissions are passed on create and preserves calling agent setup access", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases`]: {
        status: 201,
        body: dbDetail({ path: "hiring/candidates", name: "Candidates", accessMode: "restricted" }),
      },
      [`PUT /companies/${COMPANY}/record-databases/${DB_ID}/permissions`]: {
        body: {
          databaseId: DB_ID,
          accessMode: "restricted",
          permissions: [
            { principalType: "user", principalId: "user-1", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
            { principalType: "agent", principalId: AGENT_ID, canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
          ],
          effectivePermissions: { read: true, create: true, update: true, delete: true, manage_schema: true },
        },
      },
    });

    const created = (await callRecordTool(
      {
        ...base,
        name: "create_record_database",
        arguments: {
          path: "hiring/candidates",
          permissions: [{ principalType: "user", principalId: "user-1", canManageSchema: true }],
        },
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(api.calls).toHaveLength(2);
    expect(api.calls[0]?.body).toMatchObject({ path: "hiring/candidates", name: "Candidates", accessMode: "restricted" });
    expect(api.calls[1]?.body).toMatchObject({
      accessMode: "restricted",
      permissions: [
        { principalType: "user", principalId: "user-1", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
        { principalType: "agent", principalId: AGENT_ID, canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
      ],
    });
    expect(created.accessMode).toBe("restricted");
    expect(created.href).toBe("/ACME/databases/hiring/candidates");

    await expect(
      callRecordTool(
        {
          ...base,
          name: "create_record_database",
          arguments: {
            path: "hiring/open-candidates",
            accessMode: "company_open",
            permissions: [{ principalType: "user", principalId: "user-1" }],
          },
        },
        api.fetcher,
      ),
    ).rejects.toThrow(/Set accessMode to "restricted"/);
  });

  it("orders combined update_record_database edits (columns -> naturalKeyColumns -> views -> permissions -> archive) and refreshes deleted views", async () => {
    const dbWithSlug = dbDetail({
      columns: [
        ...dbDetail().columns,
        { id: COL_SLUG_ID, companyId: COMPANY, databaseId: DB_ID, key: "slug", name: "Slug", kind: "text", config: {}, required: false, position: 2 },
      ],
    });
    const dbAfterViewDelete = {
      ...dbWithSlug,
      naturalKeyColumnIds: [COL_SLUG_ID],
      views: [{ id: VIEW_TABLE_ID, name: "All Records", layout: "table", isDefault: true }],
    };

    const api = fakeApi({
      [`GET /companies/${COMPANY}/record-databases/marketing%2Fcampaigns?includeArchivedColumns=true`]: {
        body: dbDetail(),
      },
      [`POST /companies/${COMPANY}/record-databases/${DB_ID}/columns`]: {
        status: 201,
        body: { column: { id: COL_SLUG_ID, key: "slug", kind: "text" }, database: dbWithSlug },
      },
      [`PATCH /companies/${COMPANY}/record-databases/${DB_ID}/columns/slug`]: {
        body: { column: { id: COL_SLUG_ID, key: "slug", kind: "text", required: true }, database: dbWithSlug },
      },
      [`PATCH /companies/${COMPANY}/record-databases/${DB_ID}`]: {
        body: { ...dbAfterViewDelete, archivedAt: "2026-12-02T00:00:00.000Z" },
      },
      [`DELETE /companies/${COMPANY}/record-databases/${DB_ID}/views/${VIEW_BOARD_ID}`]: {
        body: { ok: true },
      },
      [`GET /companies/${COMPANY}/record-databases/${DB_ID}`]: {
        body: dbAfterViewDelete,
      },
      [`POST /companies/${COMPANY}/record-databases/${DB_ID}/views`]: {
        status: 201,
        body: { id: "view-custom", name: "Campaign Board", layout: "board" },
      },
      [`PUT /companies/${COMPANY}/record-databases/${DB_ID}/permissions`]: {
        body: {
          databaseId: DB_ID,
          accessMode: "restricted",
          permissions: [
            { principalType: "user", principalId: "user-1", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
            { principalType: "agent", principalId: AGENT_ID, canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
          ],
          effectivePermissions: { read: true, create: true, update: true, delete: true, manage_schema: true },
        },
      },
      [`POST /companies/${COMPANY}/record-databases/folders/rename`]: {
        body: { fromPrefix: "aeo", toPrefix: "growth", movedCount: 3 },
      },
    });

    const updated = (await callRecordTool(
      {
        ...base,
        name: "update_record_database",
        arguments: {
          database: "marketing/campaigns",
          columns: [
            { key: "slug", name: "Slug", kind: "text" },
            { column: "slug", required: true },
          ],
          naturalKeyColumns: ["slug"],
          deleteViewIds: [VIEW_BOARD_ID],
          views: [
            {
              name: "Campaign Board",
              layout: "board",
              groupByColumnId: "status",
              visibleColumnIds: ["tier", "slug"],
              settings: { colorColumns: true },
            },
          ],
          accessMode: "restricted",
          permissions: [{ principalType: "user", principalId: "user-1", canManageSchema: true }],
          archived: true,
        },
      },
      api.fetcher,
    )) as Record<string, any>;

    const methodsAndPaths = api.calls.map((c) => `${c.method} ${c.path}`);
    expect(methodsAndPaths).toEqual([
      `GET /companies/${COMPANY}/record-databases/marketing%2Fcampaigns?includeArchivedColumns=true`,
      `POST /companies/${COMPANY}/record-databases/${DB_ID}/columns`,
      `PATCH /companies/${COMPANY}/record-databases/${DB_ID}/columns/slug`,
      `PATCH /companies/${COMPANY}/record-databases/${DB_ID}`,
      `DELETE /companies/${COMPANY}/record-databases/${DB_ID}/views/${VIEW_BOARD_ID}`,
      `GET /companies/${COMPANY}/record-databases/${DB_ID}`,
      `POST /companies/${COMPANY}/record-databases/${DB_ID}/views`,
      `GET /companies/${COMPANY}/record-databases/${DB_ID}`,
      `PUT /companies/${COMPANY}/record-databases/${DB_ID}/permissions`,
      `PATCH /companies/${COMPANY}/record-databases/${DB_ID}`,
    ]);
    expect(api.calls[3]?.body).toEqual({ naturalKeyColumns: ["slug"] });
    expect(api.calls[6]?.body).toMatchObject({
      name: "Campaign Board",
      layout: "board",
      groupByColumnId: COL_STATUS_ID,
      visibleColumnIds: [COL_KIND_ID, COL_SLUG_ID],
    });
    expect(api.calls[9]?.body).toEqual({ archived: true });
    expect(updated.views).toEqual([{ id: VIEW_TABLE_ID, name: "All Records", layout: "table", isDefault: true }]);

    // Rejects create-only column fields when updating an existing column before sending any HTTP mutation
    const strictCheckApi = fakeApi({});
    await expect(
      callRecordTool(
        {
          ...base,
          name: "update_record_database",
          arguments: {
            database: "marketing/campaigns",
            columns: [{ column: "status", name: "Stage", kind: "status" }],
          },
        },
        strictCheckApi.fetcher,
      ),
    ).rejects.toThrow(/create-only field\(s\): kind/);
    expect(strictCheckApi.calls).toHaveLength(0);

    // Rejects explicit column-key collisions upfront while allowing auto-suffixed keys (e.g. status_2) when key is omitted
    const collisionApi = fakeApi({
      [`GET /companies/${COMPANY}/record-databases/marketing%2Fcampaigns?includeArchivedColumns=true`]: {
        body: dbDetail(),
      },
      [`POST /companies/${COMPANY}/record-databases/${DB_ID}/columns`]: {
        status: 201,
        body: { column: { id: "col-status-2", key: "status_2", kind: "text" }, database: dbDetail() },
      },
      [`PATCH /companies/${COMPANY}/record-databases/${DB_ID}`]: {
        body: dbDetail(),
      },
    });
    await expect(
      callRecordTool(
        {
          ...base,
          name: "update_record_database",
          arguments: {
            database: "marketing/campaigns",
            columns: [{ key: "status", name: "Duplicate Status", kind: "text" }],
          },
        },
        collisionApi.fetcher,
      ),
    ).rejects.toThrow(/Column key "status" already exists/);
    expect(collisionApi.calls).toHaveLength(1);

    await callRecordTool(
      {
        ...base,
        name: "update_record_database",
        arguments: {
          database: "marketing/campaigns",
          columns: [{ name: "Status", kind: "text" }],
          naturalKeyColumns: ["status_2"],
        },
      },
      collisionApi.fetcher,
    );
    expect(collisionApi.calls).toHaveLength(4);

    const renamed = (await callRecordTool(
      { ...base, name: "update_record_database", arguments: { renameFolder: { fromPrefix: "aeo", toPrefix: "growth" } } },
      api.fetcher,
    )) as Record<string, any>;
    expect(renamed.movedCount).toBe(3);
  });

  it("supports handing off access on an already-restricted database without performing a failing trailing GET", async () => {
    const restrictedDb = dbDetail({
      accessMode: "restricted",
      permissions: [
        { principalType: "agent", principalId: AGENT_ID, canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
      ],
    });
    const api = fakeApi({
      [`GET /companies/${COMPANY}/record-databases/${DB_ID}?includeArchivedColumns=true`]: {
        body: restrictedDb,
      },
      [`PUT /companies/${COMPANY}/record-databases/${DB_ID}/permissions`]: {
        body: {
          databaseId: DB_ID,
          accessMode: "restricted",
          permissions: [
            { principalType: "user", principalId: "user-owner", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
          ],
          effectivePermissions: { read: false, create: false, update: false, delete: false, manage_schema: false },
        },
      },
    });

    const handedOff = (await callRecordTool(
      {
        ...base,
        name: "update_record_database",
        arguments: {
          database: DB_ID,
          permissions: [{ principalType: "user", principalId: "user-owner", canManageSchema: true }],
        },
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(api.calls).toHaveLength(2);
    expect(handedOff.effectivePermissions.read).toBe(false);
    expect(handedOff.permissions).toHaveLength(1);

    // Rejects archiving when replacing grants with non-matching roles ("user"/"admin") before mutating permissions
    await expect(
      callRecordTool(
        {
          ...base,
          agentRole: "engineer",
          name: "update_record_database",
          arguments: {
            database: DB_ID,
            permissions: [{ principalType: "role", principalId: "user", canManageSchema: true }],
            archived: true,
          },
        },
        api.fetcher,
      ),
    ).rejects.toThrow(/revoke the calling agent's manage_schema/);
    expect(api.calls).toHaveLength(3);

    // Allows archiving when a matching role grant ("agent" or agentRole) retains manage_schema
    const roleArchiveApi = fakeApi({
      [`GET /companies/${COMPANY}/record-databases/${DB_ID}?includeArchivedColumns=true`]: {
        body: restrictedDb,
      },
      [`PUT /companies/${COMPANY}/record-databases/${DB_ID}/permissions`]: {
        body: {
          databaseId: DB_ID,
          accessMode: "restricted",
          permissions: [
            { principalType: "role", principalId: "engineer", canRead: true, canCreate: true, canUpdate: true, canDelete: true, canManageSchema: true },
          ],
          effectivePermissions: { read: true, create: true, update: true, delete: true, manage_schema: true },
        },
      },
      [`PATCH /companies/${COMPANY}/record-databases/${DB_ID}`]: {
        body: { ...restrictedDb, archivedAt: "2026-12-02T00:00:00.000Z" },
      },
    });
    const roleArchived = (await callRecordTool(
      {
        ...base,
        agentRole: "engineer",
        name: "update_record_database",
        arguments: {
          database: DB_ID,
          permissions: [{ principalType: "role", principalId: "engineer", canManageSchema: true }],
          archived: true,
        },
      },
      roleArchiveApi.fetcher,
    )) as Record<string, any>;
    expect(roleArchived.archivedAt).toBe("2026-12-02T00:00:00.000Z");
  });

  it("queries database records and lists active-task linked records when database is omitted", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/records/query`]: {
        body: {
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
    expect(queried.records[0].href).toBe(`/ACME/databases/item/${RECORD_ID}`);

    const forTask = (await callRecordTool(
      { ...base, name: "query_records", arguments: {} },
      api.fetcher,
    )) as Record<string, any>;
    expect(forTask.taskId).toBe(ISSUE_ID);
    expect(forTask.records[0].href).toBe(`/ACME/databases/item/${RECORD_ID}`);
  });

  it("upserts records and threads expectedGeneration across update_record relations, task unlink, and removeAttachments", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/records/upsert`]: {
        status: 201,
        body: { created: true, record: recDetail({ generation: 1 }) },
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
      [`DELETE /companies/${COMPANY}/records/${RECORD_ID}/issues/ACME-142`]: {
        body: recDetail({ generation: 4, linkedIssues: [] }),
      },
      [`DELETE /companies/${COMPANY}/records/${RECORD_ID}/attachments/${ASSET_ID}?column=file&expectedGeneration=4`]: {
        body: recDetail({ generation: 5, attachments: [] }),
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
    expect(upserted.record.href).toBe(`/ACME/databases/item/${RECORD_ID}`);

    const updated = (await callRecordTool(
      {
        ...base,
        name: "update_record",
        arguments: {
          database: "marketing/campaigns",
          record: "slack-in-paperclip",
          properties: { status: "active" },
          relations: [{ column: "assets", add: ["slack-hero-clip"] }],
          tasks: [{ issueId: "ACME-142", unlink: true }],
          removeAttachments: [{ assetId: ASSET_ID, column: "file" }],
          expectedGeneration: 2,
        },
      },
      api.fetcher,
    )) as Record<string, any>;
    // Relation deltas ride in the field PATCH as relation patch objects: one
    // request and one transaction instead of a request per delta.
    expect(api.calls[3]?.body).toEqual({
      properties: { status: "active", assets: { add: ["slack-hero-clip"] } },
      expectedGeneration: 2,
    });
    expect(api.calls.some((call) => call.path.endsWith("/relations"))).toBe(false);
    expect(api.calls[4]?.method).toBe("DELETE");
    expect(api.calls[4]?.path).toBe(`/companies/${COMPANY}/records/${RECORD_ID}/issues/ACME-142`);
    // The unlink bumped the generation to 4; the attachment removal must use it.
    expect(api.calls[5]?.path).toBe(`/companies/${COMPANY}/records/${RECORD_ID}/attachments/${ASSET_ID}?column=file&expectedGeneration=4`);
    expect(api.calls).toHaveLength(6);
    expect(updated.generation).toBe(5);
  });

  it("links plain upsert_record tasks inside the upsert request and keeps relationship links as separate requests", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/record-databases/marketing%2Fcampaigns/records/upsert`]: {
        body: { created: false, record: recDetail({ generation: 3 }) },
      },
    });
    const result = (await callRecordTool(
      {
        ...base,
        name: "upsert_record",
        arguments: {
          database: "marketing/campaigns",
          recordKey: "slack-in-paperclip",
          title: "Slack in Paperclip",
          tasks: [{ issueId: "ACME-142" }, { issueId: ISSUE_ID }],
        },
      },
      api.fetcher,
    )) as Record<string, any>;
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.body).toEqual({
      recordKey: "slack-in-paperclip",
      title: "Slack in Paperclip",
      issueIds: ["ACME-142", ISSUE_ID],
    });
    expect(result.record.generation).toBe(3);
  });

  it("folds relation adds into the PATCH, keeps removals on the relation endpoint, and keeps everything sequential when folding could change the outcome", async () => {
    const api = fakeApi({
      [`PATCH /companies/${COMPANY}/records/${RECORD_ID}`]: { body: recDetail({ generation: 3 }) },
      [`DELETE /companies/${COMPANY}/records/${RECORD_ID}/relations`]: { body: recDetail({ generation: 4 }) },
    });
    // Adds ride in the PATCH (mixed-case key normalized); the removal runs after
    // it on the relation endpoint, so add-then-remove of one record still ends
    // unlinked and requirements watching the unlinked target are re-evaluated.
    await callRecordTool(
      {
        ...base,
        name: "update_record",
        arguments: {
          record: RECORD_ID,
          properties: { status: "active" },
          relations: [{ column: "Assets", add: ["Hero"], remove: ["hero"] }],
          expectedGeneration: 2,
        },
      },
      api.fetcher,
    );
    expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `PATCH /companies/${COMPANY}/records/${RECORD_ID}`,
      `DELETE /companies/${COMPANY}/records/${RECORD_ID}/relations`,
    ]);
    expect(api.calls[0]?.body).toEqual({
      properties: { status: "active", assets: { add: ["Hero"] } },
      expectedGeneration: 2,
    });
    expect(api.calls[1]?.body).toEqual({ column: "Assets", targetRecords: ["hero"], expectedGeneration: 3 });

    // The relation column is also named in properties.
    const second = fakeApi({
      [`PATCH /companies/${COMPANY}/records/${RECORD_ID}`]: { body: recDetail({ generation: 3 }) },
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/relations`]: { body: recDetail({ generation: 4 }) },
    });
    await callRecordTool(
      {
        ...base,
        name: "update_record",
        arguments: {
          record: RECORD_ID,
          properties: { Assets: [] },
          relations: [{ column: "assets", add: ["hero"] }],
        },
      },
      second.fetcher,
    );
    expect(second.calls.map((call) => call.method)).toEqual(["PATCH", "POST"]);
    expect(second.calls[0]?.body).toEqual({ properties: { Assets: [] } });
  });

  it("uploads workspace paths and artifactId copies via attach_record_file and propagates 403/409 HttpErrors", async () => {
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
      [`GET /companies/${COMPANY}/record-databases/hiring%2Fcandidates`]: {
        status: 403,
        body: { error: "Permission denied", code: "record_database_permission_denied" },
      },
      [`PATCH /companies/${COMPANY}/records/${RECORD_ID}`]: {
        status: 409,
        body: { error: "record_generation_conflict", code: "record_generation_conflict" },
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

    let requestedArtifactId: string | undefined;
    await callRecordTool(
      {
        ...base,
        name: "attach_record_file",
        arguments: { record: RECORD_ID, artifactId: ASSET_ID },
        readFile: async (file) => {
          requestedArtifactId = file.artifactId;
          return { bytes: Buffer.from("pdf-bytes"), filename: "brief.pdf", contentType: "application/pdf" };
        },
      },
      api.fetcher,
    );
    expect(requestedArtifactId).toBe(ASSET_ID);

    await expect(
      callRecordTool({ ...base, name: "get_record_database", arguments: { database: "hiring/candidates" } }, api.fetcher),
    ).rejects.toMatchObject({ status: 403, details: { code: "record_database_permission_denied" } } satisfies Partial<HttpError>);

    await expect(
      callRecordTool(
        { ...base, name: "update_record", arguments: { record: RECORD_ID, title: "Stale", expectedGeneration: 1 } },
        api.fetcher,
      ),
    ).rejects.toMatchObject({ status: 409, details: { code: "record_generation_conflict" } } satisfies Partial<HttpError>);
  });

  it("streams disk-backed files via openFile on attach_record_file and cleans up on both success and failure", async () => {
    const { mkdtemp, writeFile, rm, stat } = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");

    const api = fakeApi({
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/attachments`]: {
        status: 201,
        body: {
          attachment: { assetId: ASSET_ID, filename: "walkthrough.mp4", contentType: "video/mp4", contentPath: `/api/assets/${ASSET_ID}/content` },
          record: recDetail({ databasePath: "marketing/assets", recordKey: "hero-clip", generation: 4 }),
        },
      },
    });

    const tempDir = await mkdtemp(path.join(os.tmpdir(), "record-tools-stream-test-"));
    const tempFile = path.join(tempDir, "walkthrough.mp4");
    await writeFile(tempFile, Buffer.from("streamed-video-payload"));
    let cleaned = false;

    const res = (await callRecordTool(
      {
        ...base,
        name: "attach_record_file",
        arguments: { record: RECORD_ID, path: "clips/walkthrough.mp4", column: "file" },
        openFile: async () => ({
          filePath: tempFile,
          filename: "walkthrough.mp4",
          contentType: "application/octet-stream",
          cleanup: async () => {
            cleaned = true;
            await rm(tempDir, { recursive: true, force: true });
          },
        }),
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(res.attachment.assetId).toBe(ASSET_ID);
    expect(cleaned).toBe(true);
    await expect(stat(tempDir)).rejects.toThrow();
    const uploadedFile = api.calls[0]?.formData?.get("file") as File;
    expect(uploadedFile.name).toBe("walkthrough.mp4");
    expect(uploadedFile.type).toBe("video/mp4");

    const failApi = fakeApi({
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/attachments`]: {
        status: 422,
        body: { error: "File is larger than the 1 GB limit", code: "record_attachment_too_large" },
      },
    });
    const failDir = await mkdtemp(path.join(os.tmpdir(), "record-tools-stream-fail-"));
    const failFile = path.join(failDir, "huge.mp4");
    await writeFile(failFile, Buffer.from("payload"));
    let failCleaned = false;

    await expect(
      callRecordTool(
        {
          ...base,
          name: "attach_record_file",
          arguments: { record: RECORD_ID, path: "huge.mp4" },
          openFile: async () => ({
            filePath: failFile,
            filename: "huge.mp4",
            contentType: "video/mp4",
            cleanup: async () => {
              failCleaned = true;
              await rm(failDir, { recursive: true, force: true });
            },
          }),
        },
        failApi.fetcher,
      ),
    ).rejects.toMatchObject({ status: 422, details: { code: "record_attachment_too_large" } } satisfies Partial<HttpError>);
    expect(failCleaned).toBe(true);
  });

  it("attach_record_file sends per-file metadata JSON and update_record supports updateAttachments", async () => {
    const api = fakeApi({
      [`POST /companies/${COMPANY}/records/${RECORD_ID}/attachments`]: {
        status: 201,
        body: {
          attachment: {
            id: "44444444-4444-4444-8444-444444444444",
            assetId: ASSET_ID,
            columnId: "55555555-5555-4555-8555-555555555555",
            filename: "voiceover.wav",
            contentType: "audio/wav",
            byteSize: 12,
            mediaKind: "audio",
            contentPath: `/api/assets/${ASSET_ID}/content`,
            metadata: { role: "voiceover", label: "Launch VO" },
            createdAt: "2026-04-01T00:00:00.000Z",
          },
          record: recDetail({ databasePath: "marketing/assets", recordKey: "launch-video", generation: 2 }),
        },
      },
      [`PATCH /companies/${COMPANY}/records/${RECORD_ID}/attachments/44444444-4444-4444-8444-444444444444`]: {
        status: 200,
        body: {
          attachment: {
            id: "44444444-4444-4444-8444-444444444444",
            assetId: ASSET_ID,
            columnId: "55555555-5555-4555-8555-555555555555",
            filename: "voiceover.wav",
            contentType: "audio/wav",
            byteSize: 12,
            mediaKind: "audio",
            contentPath: `/api/assets/${ASSET_ID}/content`,
            metadata: { role: "voiceover", label: "Launch VO", notes: "Mastered take 2" },
            createdAt: "2026-04-01T00:00:00.000Z",
          },
          record: recDetail({ databasePath: "marketing/assets", recordKey: "launch-video", generation: 3 }),
        },
      },
    });

    const uploadRes = (await callRecordTool(
      {
        ...base,
        name: "attach_record_file",
        arguments: {
          record: RECORD_ID,
          path: "voiceover.wav",
          column: "source_files",
          metadata: { role: "voiceover", label: "Launch VO" },
          expectedGeneration: 1,
        },
        readFile: async () => ({
          filename: "voiceover.wav",
          contentType: "audio/wav",
          bytes: Buffer.from("RIFFDATA1234"),
        }),
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(uploadRes.attachment.metadata).toEqual({ role: "voiceover", label: "Launch VO" });
    expect(JSON.parse(String(api.calls[0]?.formData?.get("metadata")))).toEqual({
      role: "voiceover",
      label: "Launch VO",
    });

    const updateRes = (await callRecordTool(
      {
        ...base,
        name: "update_record",
        arguments: {
          record: RECORD_ID,
          updateAttachments: [
            {
              attachmentId: "44444444-4444-4444-8444-444444444444",
              column: "source_files",
              metadata: { notes: "Mastered take 2" },
              merge: true,
            },
          ],
          expectedGeneration: 2,
        },
      },
      api.fetcher,
    )) as Record<string, any>;

    expect(updateRes.generation).toBe(3);
    expect(api.calls[1]?.method).toBe("PATCH");
    expect(api.calls[1]?.body).toEqual({
      metadata: { notes: "Mastered take 2" },
      merge: true,
      column: "source_files",
      expectedGeneration: 2,
    });
  });
});
