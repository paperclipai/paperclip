import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const { hasPermission } = vi.hoisted(() => ({ hasPermission: vi.fn() }));

vi.mock("../services/index.js", () => ({
  accessService: () => ({
    isInstanceAdmin: vi.fn(),
    canUser: vi.fn(),
    hasPermission,
  }),
  agentService: () => ({
    getById: vi.fn(),
  }),
  boardAuthService: () => ({
    createChallenge: vi.fn(),
    resolveBoardAccess: vi.fn(),
    assertCurrentBoardKey: vi.fn(),
    revokeBoardApiKey: vi.fn(),
  }),
  deduplicateAgentName: vi.fn(),
  logActivity: vi.fn(),
  notifyHireApproved: vi.fn(),
}));

function createDbStub() {
  const activeMemberships = [
    { principalId: "user-2", status: "active" as const, membershipRole: null },
    { principalId: "user-1", status: "active" as const, membershipRole: "owner" },
    { principalId: "user-orphaned", status: "active" as const, membershipRole: "operator" },
  ];
  const usersById = new Map([
    ["user-1", { id: "user-1", name: "Dotta", email: "dotta@example.com", image: "https://example.com/dotta.png" }],
    ["user-2", { id: "user-2", name: null, email: "alex@example.com", image: null }],
  ]);

  const isCompanyMembershipsTable = (table: unknown) =>
    !!table &&
    typeof table === "object" &&
    "membershipRole" in table &&
    "principalType" in table &&
    "principalId" in table;
  const isAuthUsersTable = (table: unknown) =>
    !!table &&
    typeof table === "object" &&
    "emailVerified" in table &&
    "createdAt" in table &&
    "updatedAt" in table;

  const queries: Array<{ table: string; joinedAuthUsers: boolean }> = [];

  const db = {
    queries,
    select(fields: Record<string, unknown>) {
      return {
        from(table: unknown) {
          if (isCompanyMembershipsTable(table)) {
            let joinedAuthUsers = false;
            const query = {
              leftJoin(joinTable: unknown) {
                if (!isAuthUsersTable(joinTable)) {
                  throw new Error("Unexpected leftJoin table");
                }
                joinedAuthUsers = true;
                return query;
              },
              where() {
                return query;
              },
              orderBy() {
                queries.push({ table: "company_memberships", joinedAuthUsers });
                return Promise.resolve(
                  activeMemberships.map((member) => {
                    const authUser = joinedAuthUsers ? usersById.get(member.principalId) ?? null : null;
                    const rowValues: Record<string, unknown> = {
                      principalId: member.principalId,
                      status: member.status,
                      membershipRole: member.membershipRole,
                      userId: authUser?.id ?? null,
                      userEmail: authUser?.email ?? null,
                      userName: authUser?.name ?? null,
                      userImage: authUser?.image ?? null,
                    };
                    return Object.fromEntries(
                      Object.keys(fields).map((key) => [key, rowValues[key]]),
                    );
                  }),
                );
              },
            };
            return query;
          }
          if (isAuthUsersTable(table)) {
            queries.push({ table: "user", joinedAuthUsers: false });
            return {
              where() {
                return Promise.resolve([...usersById.values()]);
              },
            };
          }
          throw new Error("Unexpected table");
        },
      };
    },
  };

  return db;
}

function createApp(actor: Express.Request["actor"], db = createDbStub()) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(db as never, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return app;
}

describe("GET /companies/:companyId/user-directory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns active human users for operators without manage-permissions access in a single LEFT JOIN query", async () => {
    const db = createDbStub();
    const app = createApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
    }, db);

    const res = await request(app).get("/api/companies/company-1/user-directory");

    expect(res.status).toBe(200);
    expect(db.queries).toEqual([{ table: "company_memberships", joinedAuthUsers: true }]);
    expect(res.body).toEqual({
      users: [
        {
          principalId: "user-2",
          status: "active",
          membershipRole: null,
          user: { id: "user-2", name: null, email: "alex@example.com", image: null },
        },
        {
          principalId: "user-1",
          status: "active",
          membershipRole: "owner",
          user: { id: "user-1", name: "Dotta", email: "dotta@example.com", image: "https://example.com/dotta.png" },
        },
        {
          principalId: "user-orphaned",
          status: "active",
          membershipRole: "operator",
          user: null,
        },
      ],
    });
  });

  it("lets a company agent read roles without allowing membership management", async () => {
    hasPermission.mockImplementation(async (_companyId, _principalType, _principalId, permissionKey) => permissionKey !== "users:manage_permissions");
    const app = createApp({ type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" });
    const res = await request(app).get("/api/companies/company-1/user-directory");
    expect(res.status).toBe(200);
    expect(res.body.users.map(({ principalId, status, membershipRole }: any) => ({ principalId, status, membershipRole }))).toEqual([
      { principalId: "user-2", status: "active", membershipRole: null },
      { principalId: "user-1", status: "active", membershipRole: "owner" },
      { principalId: "user-orphaned", status: "active", membershipRole: "operator" },
    ]);
    expect((await request(app).get("/api/companies/company-1/members")).status).toBe(403);
    expect((await request(app).patch("/api/companies/company-1/members/member-1").send({ membershipRole: "owner" })).status).toBe(403);
    expect(hasPermission.mock.calls).toEqual([
      ["company-1", "agent", "agent-1", "users:manage_permissions"],
      ["company-1", "agent", "agent-1", "users:manage_permissions"],
    ]);
  });

  it("rejects another company and unauthenticated callers", async () => {
    for (const actor of [
      { type: "agent", agentId: "agent-1", companyId: "company-2", source: "agent_key" } as const,
      { type: "none", source: "none" } as const,
    ]) {
      const res = await request(createApp(actor)).get("/api/companies/company-1/user-directory");
      expect(res.status).toBe(actor.type === "none" ? 401 : 403);
    }
  });
});
