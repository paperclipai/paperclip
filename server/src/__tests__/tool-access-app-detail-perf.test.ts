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
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { createConnectionGrants } from "../services/tool-access/connections/grants.js";
import { createToolCatalogReader } from "../services/tool-access/catalog/reader.js";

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
  const db = {
    select: () => ({
      from: (table: unknown) => {
        queriedTables.push(table);
        const execute = () => {
          const handler = tableRows.get(table);
          if (!handler) {
            return Promise.resolve([]);
          }
          return Promise.resolve(handler());
        };
        const builder: Record<string, unknown> = {
          leftJoin: () => builder,
          innerJoin: () => builder,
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
  return { db, queriedTables };
}

const now = new Date("2026-04-10T12:00:00.000Z");

function makeConnectionRow(
  overrides: Partial<typeof toolConnections.$inferSelect> = {},
): typeof toolConnections.$inferSelect {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    applicationId: "22222222-2222-4222-8222-222222222222",
    name: "GitHub Workspace",
    uid: "github-workspace",
    transport: "rest_api",
    authKind: "oauth",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    healthMessage: null,
    lastHealthCheckAt: now,
    lastCatalogRefreshAt: now,
    config: {},
    transportConfig: {},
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

function makeCatalogRow(
  overrides: Partial<typeof toolCatalogEntries.$inferSelect> = {},
): typeof toolCatalogEntries.$inferSelect {
  return {
    id: "cat-1",
    companyId: "company-1",
    applicationId: "22222222-2222-4222-8222-222222222222",
    connectionId: "11111111-1111-4111-8111-111111111111",
    toolName: "list_repos",
    title: "List repositories",
    description: "Lists repositories",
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
      // Surface unexpected mock-db errors in test assertions.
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

describe("tool-access app detail endpoints performance and authz parity", () => {
  it("listConnectionGrants skips getConnectionRow when an already-loaded connection row is passed and falls back when omitted", async () => {
    const row = makeConnectionRow();
    const getConnectionRow = vi.fn(async () => row);
    const tableRows = new Map<unknown, () => unknown[]>([
      [connectionGrants, () => [makeGrantRow()]],
      [connectionGrantMembers, () => []],
      [connectionGrantDelegations, () => []],
    ]);
    const { db } = makeMockDb(tableRows);
    const grantsSvc = createConnectionGrants(db, {
      getConnectionRow,
      assertSecretRefs: vi.fn() as never,
      vercelConnect: null,
      currentCloudConnector: () => null,
      secrets: { remove: vi.fn() } as never,
    });

    const withPreloaded = await grantsSvc.listConnectionGrants(row.id, row.companyId, row);
    expect(withPreloaded.connection).toEqual({ id: row.id, uid: row.uid });
    expect(withPreloaded.grants).toHaveLength(1);
    expect(getConnectionRow).not.toHaveBeenCalled();

    const withoutPreloaded = await grantsSvc.listConnectionGrants(row.id, row.companyId);
    expect(withoutPreloaded.connection).toEqual({ id: row.id, uid: row.uid });
    expect(getConnectionRow).toHaveBeenCalledTimes(1);

    // Mismatched companyId or connectionId must never bypass getConnectionRow scoping.
    await grantsSvc.listConnectionGrants(row.id, "other-company", row);
    expect(getConnectionRow).toHaveBeenCalledTimes(2);
    expect(getConnectionRow).toHaveBeenLastCalledWith(row.id, "other-company");
  });

  it("listCatalog skips getConnectionRow when an already-loaded connection row is passed and falls back when omitted", async () => {
    const row = makeConnectionRow();
    const getConnectionRow = vi.fn(async () => row);
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolCatalogEntries, () => [makeCatalogRow()]],
    ]);
    const { db } = makeMockDb(tableRows);
    const reader = createToolCatalogReader(
      db,
      {},
      () => now,
      getConnectionRow,
      vi.fn() as never,
      (entry) => ({
        id: entry.id,
        toolName: entry.toolName,
      }) as never,
    );

    const withPreloaded = await reader.listCatalog(row.id, row.companyId, undefined, row);
    expect(withPreloaded).toHaveLength(1);
    expect(getConnectionRow).not.toHaveBeenCalled();

    const withoutPreloaded = await reader.listCatalog(row.id, row.companyId);
    expect(withoutPreloaded).toHaveLength(1);
    expect(getConnectionRow).toHaveBeenCalledTimes(1);

    // Mismatched companyId or connectionId must never bypass getConnectionRow scoping.
    await reader.listCatalog(row.id, "other-company", undefined, row);
    expect(getConnectionRow).toHaveBeenCalledTimes(2);
    expect(getConnectionRow).toHaveBeenLastCalledWith(row.id, "other-company");
  });

  it("GET /grants loads toolConnections once, skips getConnection annotations, parallelizes grants and capabilities, and fails closed for outsiders", async () => {
    const row = makeConnectionRow();
    const grantsGate = deferred<Array<typeof connectionGrants.$inferSelect>>();
    let agentsQueriedWhileGrantsPending = false;
    let grantsResolved = false;

    const tableRows = new Map<unknown, () => Promise<unknown[]> | unknown[]>([
      [toolConnections, () => [row]],
      [connectionGrants, () => grantsGate.promise],
      [connectionGrantMembers, () => []],
      [connectionGrantDelegations, () => []],
      [agents, () => {
        if (!grantsResolved) agentsQueriedWhileGrantsPending = true;
        return [{ id: "agent-1" }];
      }],
      [companyMemberships, () => [{ userId: "user-1", name: "Admin User", email: "admin@example.com" }]],
      [authUsers, () => []],
      [toolConnectionInstalls, () => []],
    ]);

    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const responsePromise = request(app).get(`/api/tool-connections/${row.id}/grants`).then((res) => res);
    await vi.waitFor(() => {
      expect(queriedTables).toContain(connectionGrants);
      expect(queriedTables).toContain(agents);
    });
    expect(agentsQueriedWhileGrantsPending).toBe(true);

    grantsResolved = true;
    grantsGate.resolve([makeGrantRow()]);

    const res = await responsePromise;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.connection).toEqual({ id: row.id, uid: row.uid });
    expect(res.body.grants).toHaveLength(1);
    expect(res.body.capabilities.canConfigure).toBe(true);
    expect(res.body.members).toHaveLength(1);
    // connectionGrants is queried exactly once (by listConnectionGrants, never by svc.getConnection annotations).
    expect(queriedTables.filter((table) => table === connectionGrants)).toHaveLength(1);
    // Outsider fails closed before querying grants, agents, or members
    queriedTables.length = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/grants`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(connectionGrants);
    expect(queriedTables).not.toContain(agents);
    expect(queriedTables).not.toContain(companyMemberships);
  });

  it("GET /catalog loads toolConnections once without getConnection annotations and fails closed for outsiders", async () => {
    const row = makeConnectionRow();
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [toolCatalogEntries, () => [makeCatalogRow()]],
      [toolConnectionInstalls, () => {
        throw new Error("GET /catalog must not query toolConnectionInstalls");
      }],
      [connectionGrants, () => {
        throw new Error("GET /catalog must not query connectionGrants");
      }],
    ]);

    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const res = await request(app).get(`/api/tool-connections/${row.id}/catalog`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.catalog).toHaveLength(1);
    expect(res.body.catalog[0].toolName).toBe("list_repos");
    // Middleware + single route getConnectionRow (never re-queried by listCatalog).
    expect(queriedTables.filter((table) => table === toolConnections)).toHaveLength(3);
    expect(queriedTables).not.toContain(toolConnectionInstalls);
    expect(queriedTables).not.toContain(connectionGrants);

    queriedTables.length = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/catalog`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(toolCatalogEntries);
  });

  it("GET /profile-configuration loads toolConnections once without getConnection annotations and fails closed for outsiders", async () => {
    const row = makeConnectionRow();
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [toolProfiles, () => [
        {
          id: "profile-1",
          companyId: "company-1",
          profileKey: "default",
          name: "Default",
          description: null,
          status: "active",
          defaultAction: "allow",
          newToolsReviewedAt: now,
          metadata: {},
          createdAt: now,
          updatedAt: now,
        },
      ]],
      [toolProfileEntries, () => []],
      [toolProfileBindings, () => []],
      [toolCatalogEntries, () => [makeCatalogRow()]],
      [agents, () => []],
      [toolConnectionInstalls, () => {
        throw new Error("GET /profile-configuration must not query toolConnectionInstalls");
      }],
      [connectionGrants, () => {
        throw new Error("GET /profile-configuration must not query connectionGrants");
      }],
    ]);

    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const res = await request(app).get(`/api/tool-connections/${row.id}/profile-configuration`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.profiles).toHaveLength(1);
    expect(queriedTables.filter((table) => table === toolConnections)).toHaveLength(3);
    expect(queriedTables).not.toContain(toolConnectionInstalls);
    expect(queriedTables).not.toContain(connectionGrants);

    queriedTables.length = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/profile-configuration`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(toolProfiles);
  });
});
