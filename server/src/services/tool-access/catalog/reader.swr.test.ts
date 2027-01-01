import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  companyMemberships,
  connectionGrantDelegations,
  connectionGrantMembers,
  connectionGrants,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import { errorHandler } from "../../../middleware/index.js";
import { toolAccessRoutes } from "../../../routes/tool-access.js";
import { createToolCatalogReader } from "./reader.js";
import { createConnectionInstalls } from "../connections/installs.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../../task-admission.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockDb(tableRows: Map<unknown, () => Promise<unknown[]> | unknown[]>) {
  const queriedTables: unknown[] = [];
  const joinedTables: unknown[] = [];
  const selectedFields: Array<{ table: unknown; fields: Record<string, unknown> | undefined }> = [];
  const db = {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        queriedTables.push(table);
        selectedFields.push({ table, fields });
        const execute = async () => {
          const handler = tableRows.get(table);
          if (!handler) {
            return [];
          }
          const rows = await handler();
          if (!fields) {
            return rows;
          }
          const keys = Object.keys(fields);
          return rows.map((row) => {
            if (!row || typeof row !== "object") return row;
            const projected: Record<string, unknown> = {};
            for (const key of keys) {
              if (key in (row as Record<string, unknown>)) {
                projected[key] = (row as Record<string, unknown>)[key];
              }
            }
            return projected;
          });
        };
        const builder: Record<string, unknown> = {
          leftJoin: (joinedTable: unknown) => {
            joinedTables.push(joinedTable);
            return builder;
          },
          innerJoin: (joinedTable: unknown) => {
            joinedTables.push(joinedTable);
            return builder;
          },
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => execute().then(onFulfilled, onRejected),
        };
        return builder;
      },
    }),
  } as unknown as Db;
  return { db, queriedTables, joinedTables, selectedFields };
}

const now = new Date("2026-04-10T12:00:00.000Z");
const staleRefreshAt = new Date(now.getTime() - 20 * 60 * 1000);

function makeConnectionRow(
  overrides: Partial<typeof toolConnections.$inferSelect> = {},
): typeof toolConnections.$inferSelect {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    applicationId: "22222222-2222-4222-8222-222222222222",
    name: "Remote MCP App",
    uid: "remote-mcp-app",
    transport: "mcp_remote",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    healthMessage: null,
    lastHealthCheckAt: now,
    lastCatalogRefreshAt: staleRefreshAt,
    config: { url: "https://mcp.example.test/mcp" },
    transportConfig: { url: "https://mcp.example.test/mcp" },
    credentialSecretRefs: {},
    credentialPolicy: "organization",
    connectionPurpose: "tool",
    createdByUserId: "user-1",
    createdByAgentId: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as typeof toolConnections.$inferSelect;
}

function makeCatalogRow(
  overrides: Partial<typeof toolCatalogEntries.$inferSelect> = {},
): typeof toolCatalogEntries.$inferSelect {
  return {
    id: "cat-1",
    companyId: "company-1",
    applicationId: "22222222-2222-4222-8222-222222222222",
    connectionId: "11111111-1111-4111-8111-111111111111",
    toolName: "list_items",
    title: "List items",
    description: "Lists items",
    inputSchema: { type: "object", properties: {} },
    annotations: {},
    riskLevel: "read",
    status: "active",
    versionHash: "hash-1",
    firstSeenAt: now,
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as typeof toolCatalogEntries.$inferSelect;
}

function makeGrantRow(
  overrides: Partial<typeof connectionGrants.$inferSelect> = {},
): typeof connectionGrants.$inferSelect {
  return {
    id: "grant-1",
    companyId: "company-1",
    connectionId: "11111111-1111-4111-8111-111111111111",
    kind: "organization",
    status: "active",
    isDefault: true,
    subjectUserId: null,
    subjectAgentId: null,
    accountLabel: "Acme Org",
    credentialSecretRefs: {},
    providerTenant: null,
    oauthScopes: [],
    tokenExpiresAt: null,
    lastError: null,
    lastErrorAt: null,
    createdByUserId: "user-1",
    createdByAgentId: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as typeof connectionGrants.$inferSelect;
}

function makeInstallRow(
  overrides: Partial<typeof toolConnectionInstalls.$inferSelect> = {},
): typeof toolConnectionInstalls.$inferSelect {
  return {
    id: "install-1",
    companyId: "company-1",
    connectionId: "11111111-1111-4111-8111-111111111111",
    targetType: "company",
    targetId: "company-1",
    createdByAgentId: null,
    createdByUserId: "user-1",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as typeof toolConnectionInstalls.$inferSelect;
}

function mountApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", toolAccessRoutes(db, {}));
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === "object" && !("status" in err)) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    errorHandler(err, req, res, next);
  });
  return app;
}

const adminActor: Express.Request["actor"] = {
  type: "board",
  userId: "user-1",
  userName: "Admin User",
  userEmail: "admin@example.com",
  isInstanceAdmin: true,
  source: "local_implicit",
};

const nonManagerMemberActor: Express.Request["actor"] = {
  type: "board",
  userId: "member-1",
  userName: "Regular Member",
  userEmail: "member@example.com",
  isInstanceAdmin: false,
  source: "session",
  companyIds: ["company-1"],
  memberships: [
    {
      companyId: "company-1",
      status: "active",
      membershipRole: "member",
    },
  ],
};

const outsiderActor: Express.Request["actor"] = {
  type: "board",
  userId: "outsider-1",
  userName: "Outsider",
  userEmail: "outsider@example.com",
  isInstanceAdmin: false,
  source: "session",
  companyIds: ["company-other"],
  memberships: [
    {
      companyId: "company-other",
      status: "active",
      membershipRole: "admin",
    },
  ],
};

describe("tool-access catalog SWR, lightweight installs, and parallel grants audience", () => {
  it("returns warm mcp_remote catalog rows immediately under SWR while running a single-flight background refresh and recovering from background errors", async () => {
    const row = makeConnectionRow();
    let dbRows = [makeCatalogRow({ toolName: "cached_tool" })];
    const firstRefresh = deferred<void>();
    const secondRefresh = deferred<void>();
    const refreshCatalog = vi
      .fn()
      .mockImplementationOnce(() => firstRefresh.promise)
      .mockImplementationOnce(async () => {
        await secondRefresh.promise;
        dbRows = [makeCatalogRow({ toolName: "refreshed_tool" })];
        row.lastCatalogRefreshAt = now;
      });

    const tableRows = new Map<unknown, () => unknown[]>([
      [toolCatalogEntries, () => dbRows],
    ]);
    const { db } = makeMockDb(tableRows);
    const reader = createToolCatalogReader(
      db,
      { catalogCacheTtlMs: 15 * 60 * 1000 },
      () => now,
      vi.fn(async () => row),
      refreshCatalog as never,
      (entry) => ({ id: entry.id, toolName: entry.toolName }) as never,
    );

    const idleBefore = idleWorkSnapshot().active;

    // First SWR read resolves immediately without waiting for firstRefresh,
    // and registers the background refresh as active idle-tracked work.
    const firstResult = await reader.listCatalog(row.id, row.companyId, undefined, row, {
      staleWhileRevalidate: true,
    });
    expect(firstResult.map((e) => e.toolName)).toEqual(["cached_tool"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(idleWorkSnapshot().active).toBe(idleBefore + 1);

    // Concurrent second SWR read shares the single-flight background refresh and active token.
    const secondResult = await reader.listCatalog(row.id, row.companyId, undefined, row, {
      staleWhileRevalidate: true,
    });
    expect(secondResult.map((e) => e.toolName)).toEqual(["cached_tool"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(idleWorkSnapshot().active).toBe(idleBefore + 1);

    // Background failure must not crash, leak active work, or poison catalogRefreshFlights.
    firstRefresh.reject(new Error("remote MCP 503"));
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(idleBefore);
    });

    // While idle task drain is active, warm SWR serves cached rows without starting new background work.
    startTaskDrain({ purpose: "idle", ttlMs: 30_000 });
    try {
      const drainedResult = await reader.listCatalog(row.id, row.companyId, undefined, row, {
        staleWhileRevalidate: true,
      });
      expect(drainedResult.map((e) => e.toolName)).toEqual(["cached_tool"]);
      expect(refreshCatalog).toHaveBeenCalledTimes(1);
      expect(idleWorkSnapshot().active).toBe(idleBefore);
    } finally {
      stopTaskDrain();
    }

    // After the failed flight settles and drain ends, a subsequent SWR read triggers a fresh background refresh.
    const thirdResult = await reader.listCatalog(row.id, row.companyId, undefined, row, {
      staleWhileRevalidate: true,
    });
    expect(thirdResult.map((e) => e.toolName)).toEqual(["cached_tool"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
    expect(idleWorkSnapshot().active).toBe(idleBefore + 1);

    secondRefresh.resolve();
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(idleBefore);
    });

    // Subsequent read observes the refreshed catalog rows without starting another refresh.
    const fourthResult = await reader.listCatalog(row.id, row.companyId, undefined, row, {
      staleWhileRevalidate: true,
    });
    expect(fourthResult.map((e) => e.toolName)).toEqual(["refreshed_tool"]);
    expect(refreshCatalog).toHaveBeenCalledTimes(2);
  });

  it("awaits refreshCatalog synchronously on cold start (rows.length === 0) even with SWR enabled and propagates errors", async () => {
    const row = makeConnectionRow();
    let dbRows: Array<typeof toolCatalogEntries.$inferSelect> = [];
    const coldRefresh = deferred<void>();
    const refreshCatalog = vi.fn(async () => {
      await coldRefresh.promise;
      dbRows = [makeCatalogRow({ toolName: "cold_discovered_tool" })];
    });

    const tableRows = new Map<unknown, () => unknown[]>([
      [toolCatalogEntries, () => dbRows],
      [connectionGrants, () => [makeGrantRow()]],
    ]);
    const { db } = makeMockDb(tableRows);
    const reader = createToolCatalogReader(
      db,
      { catalogCacheTtlMs: 15 * 60 * 1000 },
      () => now,
      vi.fn(async () => row),
      refreshCatalog as never,
      (entry) => ({ id: entry.id, toolName: entry.toolName }) as never,
    );

    let settled = false;
    const pending = reader
      .listCatalog(row.id, row.companyId, undefined, row, { staleWhileRevalidate: true })
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() => {
      expect(refreshCatalog).toHaveBeenCalledTimes(1);
    });
    expect(settled).toBe(false);

    coldRefresh.resolve();
    const entries = await pending;
    expect(entries.map((e) => e.toolName)).toEqual(["cold_discovered_tool"]);

    // Cold start failure must throw rather than returning [].
    dbRows = [];
    const failingReader = createToolCatalogReader(
      db,
      { catalogCacheTtlMs: 15 * 60 * 1000 },
      () => now,
      vi.fn(async () => row),
      vi.fn(async () => {
        throw new Error("remote MCP unreachable");
      }) as never,
      (entry) => ({ id: entry.id, toolName: entry.toolName }) as never,
    );
    await expect(
      failingReader.listCatalog(row.id, row.companyId, undefined, row, {
        staleWhileRevalidate: true,
      }),
    ).rejects.toThrow("remote MCP unreachable");
  });

  it("listConnectionInstalls skips getConnectionRow when an already-loaded connection row is passed", async () => {
    const row = makeConnectionRow();
    const getConnectionRow = vi.fn(async () => row);
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolConnectionInstalls, () => [makeInstallRow()]],
    ]);
    const { db } = makeMockDb(tableRows);
    const installsSvc = createConnectionInstalls(db, {
      now: () => now,
      getConnectionRow,
      assertOptionalAgent: vi.fn(async () => {}),
    });

    const withPreloaded = await installsSvc.listConnectionInstalls(row.id, row.companyId, row);
    expect(withPreloaded).toHaveLength(1);
    expect(getConnectionRow).not.toHaveBeenCalled();

    const withoutPreloaded = await installsSvc.listConnectionInstalls(row.id, row.companyId);
    expect(withoutPreloaded).toHaveLength(1);
    expect(getConnectionRow).toHaveBeenCalledTimes(1);

    await installsSvc.listConnectionInstalls(row.id, "other-company", row);
    expect(getConnectionRow).toHaveBeenCalledTimes(2);
    expect(getConnectionRow).toHaveBeenLastCalledWith(row.id, "other-company");
  });

  it("GET /tool-connections/:connectionId/installs uses lightweight read without connection hydration and fails closed for outsiders", async () => {
    const row = makeConnectionRow({ transport: "rest_api", lastCatalogRefreshAt: now });
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [toolConnectionInstalls, () => [makeInstallRow()]],
      [connectionGrants, () => {
        throw new Error("GET /installs must not hydrate connectionGrants");
      }],
    ]);
    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const res = await request(app).get(`/api/tool-connections/${row.id}/installs`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.connectionId).toBe(row.id);
    expect(res.body.installs).toHaveLength(1);
    expect(res.body.installs[0]).toMatchObject({
      targetType: "company",
      targetId: "company-1",
    });
    expect(queriedTables).not.toContain(connectionGrants);

    queriedTables.length = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/installs`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(toolConnectionInstalls);
  });

  it("GET /tool-connections/:connectionId/grants fetches audience members in parallel with grants and redacts them for non-managers", async () => {
    const row = makeConnectionRow({ transport: "rest_api", lastCatalogRefreshAt: now });
    const grantsGate = deferred<Array<typeof connectionGrants.$inferSelect>>();
    let membersQueriedWhileGrantsPending = false;
    let grantsResolved = false;

    const tableRows = new Map<unknown, () => Promise<unknown[]> | unknown[]>([
      [toolConnections, () => [row]],
      [connectionGrants, () => grantsGate.promise],
      [connectionGrantMembers, () => []],
      [connectionGrantDelegations, () => []],
      [agents, () => [{ id: "agent-1" }]],
      [companyMemberships, () => {
        if (!grantsResolved) membersQueriedWhileGrantsPending = true;
        return [{ userId: "user-1", name: "Admin User", email: "admin@example.com", image: "/api/assets/admin/content" }];
      }],
      [authUsers, () => []],
      [toolConnectionInstalls, () => []],
    ]);

    const { db, queriedTables, selectedFields } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const responsePromise = request(app).get(`/api/tool-connections/${row.id}/grants`).then((res) => res);
    await vi.waitFor(() => {
      expect(queriedTables).toContain(connectionGrants);
      expect(queriedTables).toContain(companyMemberships);
    });
    expect(membersQueriedWhileGrantsPending).toBe(true);

    grantsResolved = true;
    grantsGate.resolve([makeGrantRow()]);

    const res = await responsePromise;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.capabilities.canConfigure).toBe(true);
    expect(selectedFields.find((entry) => entry.table === companyMemberships)?.fields?.image).toBe(authUsers.image);
    expect(res.body.members).toEqual([
      { userId: "user-1", name: "Admin User", email: "admin@example.com", image: "/api/assets/admin/content" },
    ]);

    // Non-manager company member must skip listConnectionAudienceMembers (which joins authUsers) and receive empty members array.
    const memberTableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [connectionGrants, () => [makeGrantRow()]],
      [connectionGrantMembers, () => []],
      [connectionGrantDelegations, () => []],
      [agents, () => [{ id: "agent-1" }]],
      [companyMemberships, () => [{
        id: "mem-1",
        companyId: "company-1",
        principalType: "user",
        principalId: "member-1",
        status: "active",
        membershipRole: "member",
      }]],
      [authUsers, () => []],
      [toolConnectionInstalls, () => []],
    ]);
    const { db: memberDb, joinedTables: memberJoinedTables } = makeMockDb(memberTableRows);
    const memberApp = mountApp(memberDb, nonManagerMemberActor);
    const memberRes = await request(memberApp).get(`/api/tool-connections/${row.id}/grants`);
    expect(memberRes.status, JSON.stringify(memberRes.body)).toBe(200);
    expect(memberRes.body.capabilities.canConfigure).toBe(false);
    expect(memberRes.body.members).toEqual([]);
    expect(memberJoinedTables).not.toContain(authUsers);
  });
});
