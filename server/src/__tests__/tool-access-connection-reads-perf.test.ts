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
  principalPermissionGrants,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { toolAccessRoutes } from "../routes/tool-access.js";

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
    createdByUserId: "user-admin",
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
    id: "grant-org-1",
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
    createdByUserId: "user-admin",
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
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    errorHandler(err, req, res, next);
  });
  return app;
}

const adminActor: Express.Request["actor"] = {
  type: "board",
  userId: "user-admin",
  userName: "Admin User",
  userEmail: "admin@example.com",
  isInstanceAdmin: true,
  source: "local_implicit",
};

const memberActor: Express.Request["actor"] = {
  type: "board",
  userId: "user-member",
  userName: "Member User",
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

const viewerActor: Express.Request["actor"] = {
  type: "board",
  userId: "user-viewer",
  userName: "Viewer User",
  userEmail: "viewer@example.com",
  isInstanceAdmin: false,
  source: "session",
  companyIds: ["company-1"],
  memberships: [
    {
      companyId: "company-1",
      status: "active",
      membershipRole: "viewer",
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

describe("tool-connections read endpoints deduplication and auth parity", () => {
  it("GET /installs skips duplicate route getConnectionRow and fails closed for outsiders", async () => {
    const row = makeConnectionRow();
    const installRow = {
      id: "install-1",
      companyId: "company-1",
      connectionId: row.id,
      targetType: "company",
      targetId: "company-1",
      createdByUserId: "user-admin",
      createdByAgentId: null,
      createdAt: now,
      updatedAt: now,
    };
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [toolConnectionInstalls, () => [installRow]],
    ]);
    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const res = await request(app).get(`/api/tool-connections/${row.id}/installs`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.connectionId).toBe(row.id);
    expect(res.body.installs).toHaveLength(1);
    expect(queriedTables.filter((table) => table === toolConnections)).toHaveLength(2);

    queriedTables.length = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/installs`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(toolConnectionInstalls);
  });

  it("GET /profile-configuration skips duplicate route getConnectionRow and fails closed for outsiders", async () => {
    const row = makeConnectionRow();
    const tableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [toolProfiles, () => [
        {
          id: "profile-1",
          companyId: "company-1",
          profileKey: `app:${row.id}`,
          name: "GitHub",
          description: null,
          status: "active",
          defaultAction: "deny",
          newToolsReviewedAt: now,
          metadata: {},
          createdAt: now,
          updatedAt: now,
        },
      ]],
      [toolProfileEntries, () => []],
      [toolProfileBindings, () => []],
    ]);
    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const res = await request(app).get(`/api/tool-connections/${row.id}/profile-configuration`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.profiles).toHaveLength(1);
    expect(queriedTables.filter((table) => table === toolConnections)).toHaveLength(2);

    queriedTables.length = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/profile-configuration`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(toolProfiles);
  });

  it("GET /catalog overlaps route connection lookup with catalog query and fails closed for outsiders", async () => {
    const row = makeConnectionRow();
    const routeConnectionGate = deferred<Array<typeof toolConnections.$inferSelect>>();
    let connectionQueries = 0;
    let routeConnectionResolved = false;
    let catalogQueriedWhileRouteConnectionPending = false;

    const tableRows = new Map<unknown, () => Promise<unknown[]> | unknown[]>([
      [toolConnections, () => {
        connectionQueries += 1;
        if (connectionQueries <= 2) return [row];
        return routeConnectionGate.promise;
      }],
      [toolCatalogEntries, () => {
        if (!routeConnectionResolved) catalogQueriedWhileRouteConnectionPending = true;
        return [makeCatalogRow()];
      }],
    ]);
    const { db, queriedTables } = makeMockDb(tableRows);
    const app = mountApp(db, adminActor);

    const responsePromise = request(app).get(`/api/tool-connections/${row.id}/catalog`).then((res) => res);
    await vi.waitFor(() => {
      expect(connectionQueries).toBe(3);
      expect(queriedTables).toContain(toolCatalogEntries);
    });
    expect(catalogQueriedWhileRouteConnectionPending).toBe(true);

    routeConnectionResolved = true;
    routeConnectionGate.resolve([row]);
    const res = await responsePromise;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.catalog).toHaveLength(1);

    queriedTables.length = 0;
    connectionQueries = 0;
    const outsiderApp = mountApp(db, outsiderActor);
    const denied = await request(outsiderApp).get(`/api/tool-connections/${row.id}/catalog`);
    expect(denied.status).toBe(404);
    expect(queriedTables).not.toContain(toolCatalogEntries);
  });

  it("GET /grants overlaps grants with route connection lookup and preserves parity across admin, member, viewer, and outsider", async () => {
    const row = makeConnectionRow();
    const grantsFixture = [
      makeGrantRow({ id: "grant-org", kind: "organization", subjectUserId: null, createdByUserId: "user-admin" }),
      makeGrantRow({ id: "grant-member", kind: "user", subjectUserId: "user-member", createdByUserId: "user-member", isDefault: false }),
      makeGrantRow({ id: "grant-coworker", kind: "user", subjectUserId: "user-coworker", createdByUserId: "user-coworker", isDefault: false }),
    ];

    const routeConnectionGate = deferred<Array<typeof toolConnections.$inferSelect>>();
    let connectionQueries = 0;
    let routeConnectionResolved = false;
    let grantsQueriedWhileRouteConnectionPending = false;

    const overlapTableRows = new Map<unknown, () => Promise<unknown[]> | unknown[]>([
      [toolConnections, () => {
        connectionQueries += 1;
        if (connectionQueries <= 2) return [row];
        if (connectionQueries === 3) return routeConnectionGate.promise;
        return [row];
      }],
      [connectionGrants, () => {
        if (!routeConnectionResolved) grantsQueriedWhileRouteConnectionPending = true;
        return grantsFixture;
      }],
      [connectionGrantMembers, () => []],
      [connectionGrantDelegations, () => []],
      [agents, () => [{ id: "33333333-3333-4333-8333-333333333333" }]],
      [companyMemberships, () => [{ userId: "user-admin", name: "Admin User", email: "admin@example.com" }]],
      [authUsers, () => []],
      [toolConnectionInstalls, () => []],
    ]);
    const overlapMock = makeMockDb(overlapTableRows);
    const adminApp = mountApp(overlapMock.db, adminActor);
    const adminResPromise = request(adminApp).get(`/api/tool-connections/${row.id}/grants`).then((res) => res);
    await vi.waitFor(() => {
      expect(connectionQueries).toBeGreaterThanOrEqual(3);
      expect(overlapMock.queriedTables).toContain(connectionGrants);
    });
    expect(grantsQueriedWhileRouteConnectionPending).toBe(true);
    routeConnectionResolved = true;
    routeConnectionGate.resolve([row]);

    const adminRes = await adminResPromise;
    expect(adminRes.status, JSON.stringify(adminRes.body)).toBe(200);
    expect(adminRes.body.connection).toEqual({ id: row.id, uid: row.uid });
    expect(adminRes.body.grants).toHaveLength(3);
    expect(adminRes.body.capabilities.canConfigure).toBe(true);
    expect(adminRes.body.capabilities.canViewOtherPersonalIdentities).toBe(true);
    expect(adminRes.body.members).toHaveLength(1);

    const memberTableRows = new Map<unknown, () => unknown[]>([
      [toolConnections, () => [row]],
      [connectionGrants, () => grantsFixture],
      [connectionGrantMembers, () => []],
      [connectionGrantDelegations, () => []],
      [agents, () => []],
      [companyMemberships, () => [{ id: "mem-1", companyId: "company-1", principalType: "user", principalId: "user-member", status: "active", membershipRole: "member" }]],
      [principalPermissionGrants, () => []],
      [authUsers, () => []],
      [toolConnectionInstalls, () => []],
    ]);
    const memberMock = makeMockDb(memberTableRows);
    const memberRes = await request(mountApp(memberMock.db, memberActor)).get(`/api/tool-connections/${row.id}/grants`);
    expect(memberRes.status, JSON.stringify(memberRes.body)).toBe(200);
    expect(memberRes.body.grants.map((g: { id: string }) => g.id)).toEqual(["grant-org", "grant-member"]);
    expect(memberRes.body.capabilities.canViewOtherPersonalIdentities).toBe(false);
    expect(memberRes.body.members).toEqual([]);
    const ownGrant = memberRes.body.grants.find((g: { id: string }) => g.id === "grant-member");
    const orgGrant = memberRes.body.grants.find((g: { id: string }) => g.id === "grant-org");
    expect(ownGrant.capabilities).toEqual({ canRevoke: true, canEditAudience: false });
    expect(orgGrant.capabilities).toEqual({ canRevoke: false, canEditAudience: false });
    expect(memberMock.queriedTables.filter((table) => table === principalPermissionGrants)).toHaveLength(2);

    const viewerMock = makeMockDb(memberTableRows);
    const viewerRes = await request(mountApp(viewerMock.db, viewerActor)).get(`/api/tool-connections/${row.id}/grants`);
    expect(viewerRes.status, JSON.stringify(viewerRes.body)).toBe(200);
    expect(viewerRes.body.grants.map((g: { id: string }) => g.id)).toEqual(["grant-org"]);
    expect(viewerRes.body.capabilities.canConnectAsCurrentUser).toBe(false);
    expect(viewerRes.body.capabilities.canManageAgentInstalls).toBe(false);
    expect(viewerRes.body.grants[0].capabilities).toEqual({ canRevoke: false, canEditAudience: false });

    const outsiderMock = makeMockDb(memberTableRows);
    const outsiderRes = await request(mountApp(outsiderMock.db, outsiderActor)).get(`/api/tool-connections/${row.id}/grants`);
    expect(outsiderRes.status).toBe(404);
    expect(outsiderMock.queriedTables).not.toContain(connectionGrants);
  });

  it("GET /grants bounds peak in-flight DB queries to at most 4 including inner grant member and delegation reads", async () => {
    const row = makeConnectionRow();
    const grantsFixture = [makeGrantRow()];
    let inFlight = 0;
    let peakInFlight = 0;

    const tracked = <T,>(load: () => T): Promise<T> => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise<T>((resolve) => {
        setTimeout(() => {
          inFlight -= 1;
          resolve(load());
        }, 5);
      });
    };

    const tableRows = new Map<unknown, () => Promise<unknown[]> | unknown[]>([
      [toolConnections, () => tracked(() => [row])],
      [connectionGrants, () => tracked(() => grantsFixture)],
      [connectionGrantMembers, () => tracked(() => [])],
      [connectionGrantDelegations, () => tracked(() => [])],
      [agents, () => tracked(() => [{ id: "33333333-3333-4333-8333-333333333333" }])],
      [companyMemberships, () => tracked(() => [{ userId: "user-admin", name: "Admin User", email: "admin@example.com" }])],
      [authUsers, () => tracked(() => [])],
      [toolConnectionInstalls, () => tracked(() => [])],
    ]);

    const { db, queriedTables } = makeMockDb(tableRows);
    const res = await request(mountApp(db, adminActor)).get(`/api/tool-connections/${row.id}/grants`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(queriedTables).toContain(connectionGrantMembers);
    expect(queriedTables).toContain(connectionGrantDelegations);
    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
  });
});
