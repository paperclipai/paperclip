import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  authUsers,
  companyMemberships,
  instanceUserRoles,
  principalPermissionGrants,
} from "@paperclipai/db";
import { accessRoutes } from "../routes/access.js";

function createBarrier(expectedCount: number) {
  let arrived = 0;
  let maxConcurrent = 0;
  let inFlight = 0;
  const waiters: Array<() => void> = [];

  return {
    get maxConcurrent() {
      return maxConcurrent;
    },
    async enter<T>(value: T): Promise<T> {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      arrived += 1;
      if (arrived >= expectedCount) {
        for (const release of waiters.splice(0)) release();
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Expected ${expectedCount} concurrent queries, but only ${arrived} arrived`,
              ),
            );
          }, 150);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      inFlight -= 1;
      return value;
    },
  };
}

interface QueryMeta {
  table: unknown;
  fields: Record<string, unknown> | undefined;
  hasOrderBy: boolean;
  hasLimit: boolean;
}

function createFakeDb(resolver: (meta: QueryMeta) => Promise<unknown[]>) {
  const calls: QueryMeta[] = [];
  const select = vi.fn((fields?: Record<string, unknown>) => {
    let table: unknown = null;
    let hasOrderBy = false;
    let hasLimit = false;
    const chain: Record<string, unknown> = {
      from(t: unknown) {
        table = t;
        return chain;
      },
      leftJoin() {
        return chain;
      },
      innerJoin() {
        return chain;
      },
      where() {
        return chain;
      },
      orderBy() {
        hasOrderBy = true;
        return chain;
      },
      limit() {
        hasLimit = true;
        return chain;
      },
      then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        const meta: QueryMeta = { table, fields, hasOrderBy, hasLimit };
        calls.push(meta);
        return resolver(meta).then(onFulfilled, onRejected);
      },
    };
    return chain;
  });
  return {
    db: { select } as any,
    calls,
    countFor(target: unknown, predicate?: (meta: QueryMeta) => boolean) {
      return calls.filter((c) => c.table === target && (!predicate || predicate(c))).length;
    },
  };
}

function createApp(db: any, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

describe("GET /companies/:companyId/members query reduction and concurrency", () => {
  it("avoids re-querying company_memberships for actor role and overlaps instance_user_roles with authUsers hydration", async () => {
    const companyId = randomUUID();
    const actorUserId = "user-owner";
    const operatorUserId = "user-operator";
    const instanceAdminUserId = "user-inst-admin";
    const now = new Date("2026-01-01T00:00:00.000Z");

    const ownerMembership = {
      id: randomUUID(),
      companyId,
      principalType: "user",
      principalId: actorUserId,
      status: "active",
      membershipRole: "owner",
      createdAt: now,
      updatedAt: now,
    };
    const operatorMembership = {
      id: randomUUID(),
      companyId,
      principalType: "user",
      principalId: operatorUserId,
      status: "active",
      membershipRole: "operator",
      createdAt: now,
      updatedAt: now,
    };
    const instanceAdminMembership = {
      id: randomUUID(),
      companyId,
      principalType: "user",
      principalId: instanceAdminUserId,
      status: "active",
      membershipRole: "operator",
      createdAt: now,
      updatedAt: now,
    };

    const memberHydrationBarrier = createBarrier(2);

    const fake = createFakeDb(async (meta) => {
      if (meta.table === instanceUserRoles) {
        if (meta.fields && "userId" in meta.fields) {
          return memberHydrationBarrier.enter([{ userId: instanceAdminUserId }]);
        }
        return [];
      }
      if (meta.table === companyMemberships) {
        if (meta.hasOrderBy) {
          return [ownerMembership, operatorMembership, instanceAdminMembership];
        }
        return [ownerMembership];
      }
      if (meta.table === authUsers) {
        return memberHydrationBarrier.enter([
          { id: actorUserId, name: "Owner", email: "owner@example.test", image: null },
          { id: operatorUserId, name: "Operator", email: "op@example.test", image: null },
          { id: instanceAdminUserId, name: "Inst Admin", email: "inst@example.test", image: null },
        ]);
      }
      if (meta.table === principalPermissionGrants) {
        return [
          {
            id: randomUUID(),
            companyId,
            principalType: "user",
            principalId: actorUserId,
            permissionKey: "users:manage_permissions",
            scope: null,
            grantedByUserId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: randomUUID(),
            companyId,
            principalType: "user",
            principalId: actorUserId,
            permissionKey: "users:invite",
            scope: null,
            grantedByUserId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: randomUUID(),
            companyId,
            principalType: "user",
            principalId: actorUserId,
            permissionKey: "joins:approve",
            scope: null,
            grantedByUserId: null,
            createdAt: now,
            updatedAt: now,
          },
        ];
      }
      return [];
    });

    const app = createApp(fake.db, {
      type: "board",
      userId: actorUserId,
      source: "session",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      isInstanceAdmin: false,
    });

    const res = await request(app).get(`/api/companies/${companyId}/members`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(memberHydrationBarrier.maxConcurrent).toBe(2);
    expect(fake.countFor(companyMemberships, (m) => m.hasOrderBy)).toBe(1);
    expect(fake.countFor(companyMemberships, (m) => !m.hasOrderBy)).toBeLessThanOrEqual(4);
    expect(fake.countFor(instanceUserRoles, (m) => Boolean(m.fields && "userId" in m.fields))).toBe(1);
    expect(res.body.access).toEqual({
      currentUserRole: "owner",
      canManageMembers: true,
      canInviteUsers: true,
      canApproveJoinRequests: true,
    });

    const byPrincipal = new Map<string, any>(
      res.body.members.map((m: any) => [m.principalId, m]),
    );
    expect(byPrincipal.get(actorUserId)?.removal).toEqual({
      canArchive: false,
      reason: "You cannot remove yourself.",
    });
    expect(byPrincipal.get(operatorUserId)?.removal).toEqual({
      canArchive: true,
      reason: null,
    });
    expect(byPrincipal.get(instanceAdminUserId)?.removal).toEqual({
      canArchive: false,
      reason: "Instance admins cannot be removed from company access.",
    });
  });

  it("denies access with 403 when caller lacks users:manage_permissions", async () => {
    const companyId = randomUUID();
    const fake = createFakeDb(async () => []);
    const app = createApp(fake.db, {
      type: "board",
      userId: "user-viewer",
      source: "session",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "viewer", status: "active" }],
      isInstanceAdmin: false,
    });

    const res = await request(app).get(`/api/companies/${companyId}/members`);

    expect(res.status).toBe(403);
    expect(fake.countFor(authUsers)).toBe(0);
  });
});
