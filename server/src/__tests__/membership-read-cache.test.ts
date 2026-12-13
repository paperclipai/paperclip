import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  authUsers,
  companyMemberships,
  instanceUserRoles,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  clearMembershipReadCacheForDb,
  invalidateInstanceAdminReadCache,
  invalidateMembershipReadCache,
  invalidatePermissionGrantReadCache,
  isDatabaseTransaction,
  readCachedActiveMembership,
  readCachedCloudTenantMembershipsWithStaleAdmin,
  readCachedInstanceAdmin,
  readCachedPermissionGrant,
  withScopedMembershipCacheInvalidation,
} from "../services/membership-read-cache.js";
import { accessService } from "../services/access.js";
import { authorizationService, readInstanceAdmin } from "../services/authorization.js";
import {
  cloudActorHeaderSourceFromHeaders,
  resolveCloudTenantActor,
} from "../middleware/auth.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describe("membership read cache unit invariants", () => {
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS;
  });

  it("isolates cache entries across distinct db instances", async () => {
    const dbA = { name: "a" };
    const dbB = { name: "b" };
    let loadsA = 0;
    let loadsB = 0;

    const key = { companyId: "co-1", principalType: "user" as const, principalId: "user-1" };
    const firstA = await readCachedActiveMembership(dbA, key, async () => ({ id: "a", count: ++loadsA }));
    const secondA = await readCachedActiveMembership(dbA, key, async () => ({ id: "a", count: ++loadsA }));
    const firstB = await readCachedActiveMembership(dbB, key, async () => ({ id: "b", count: ++loadsB }));

    expect(firstA).toEqual({ id: "a", count: 1 });
    expect(secondA).toEqual({ id: "a", count: 1 });
    expect(firstB).toEqual({ id: "b", count: 1 });
    expect(loadsA).toBe(1);
    expect(loadsB).toBe(1);

    invalidateMembershipReadCache(dbA, key);
    const thirdA = await readCachedActiveMembership(dbA, key, async () => ({ id: "a", count: ++loadsA }));
    const secondB = await readCachedActiveMembership(dbB, key, async () => ({ id: "b", count: ++loadsB }));
    expect(thirdA).toEqual({ id: "a", count: 2 });
    expect(secondB).toEqual({ id: "b", count: 1 });
  });

  it("bypasses cache for database transactions", async () => {
    const tx = { rollback: () => {} };
    expect(isDatabaseTransaction(tx)).toBe(true);
    let loads = 0;
    const key = { companyId: "co-1", principalType: "user" as const, principalId: "user-1" };
    expect(await readCachedActiveMembership(tx, key, async () => ++loads)).toBe(1);
    expect(await readCachedActiveMembership(tx, key, async () => ++loads)).toBe(2);
  });

  it("prevents an in-flight read started before invalidation from repopulating stale data", async () => {
    const db = {};
    const key = { companyId: "co-1", principalType: "user" as const, principalId: "user-1" };
    let resolveSlow!: (value: string) => void;
    const slowRead = readCachedActiveMembership(
      db,
      key,
      () => new Promise<string>((resolve) => { resolveSlow = resolve; }),
    );

    invalidateMembershipReadCache(db, key);
    resolveSlow("stale-active");
    expect(await slowRead).toBe("stale-active");

    let freshLoads = 0;
    const next = await readCachedActiveMembership(db, key, async () => {
      freshLoads += 1;
      return "fresh-suspended";
    });
    expect(next).toBe("fresh-suspended");
    expect(freshLoads).toBe(1);
  });

  it("never caches rejected reads and expires entries after TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = {};
    const key = {
      companyId: "co-1",
      principalType: "user" as const,
      principalId: "user-1",
      permissionKey: "tasks:assign" as const,
    };

    let attempts = 0;
    await expect(
      readCachedPermissionGrant(db, key, async () => {
        attempts += 1;
        throw new Error("db error");
      }),
    ).rejects.toThrow("db error");

    const ok = await readCachedPermissionGrant(db, key, async () => ({ attempt: ++attempts }));
    expect(ok).toEqual({ attempt: 2 });
    expect(await readCachedPermissionGrant(db, key, async () => ({ attempt: ++attempts }))).toEqual({ attempt: 2 });

    vi.setSystemTime(Date.now() + 5_001);
    expect(await readCachedPermissionGrant(db, key, async () => ({ attempt: ++attempts }))).toEqual({ attempt: 3 });
  });

  it("isolates entries by companyId, principalType, principalId, and permissionKey", async () => {
    const db = {};
    const g1 = await readCachedPermissionGrant(
      db,
      { companyId: "co-1", principalType: "user", principalId: "p-1", permissionKey: "tasks:assign" },
      async () => "grant-co1-user",
    );
    const g2 = await readCachedPermissionGrant(
      db,
      { companyId: "co-2", principalType: "user", principalId: "p-1", permissionKey: "tasks:assign" },
      async () => "grant-co2-user",
    );
    const g3 = await readCachedPermissionGrant(
      db,
      { companyId: "co-1", principalType: "agent", principalId: "p-1", permissionKey: "tasks:assign" },
      async () => "grant-co1-agent",
    );
    expect([g1, g2, g3]).toEqual(["grant-co1-user", "grant-co2-user", "grant-co1-agent"]);

    invalidatePermissionGrantReadCache(db, { companyId: "co-1", principalType: "user", principalId: "p-1" });
    let reloads = 0;
    expect(
      await readCachedPermissionGrant(
        db,
        { companyId: "co-1", principalType: "user", principalId: "p-1", permissionKey: "tasks:assign" },
        async () => `reloaded-${++reloads}`,
      ),
    ).toBe("reloaded-1");
    expect(
      await readCachedPermissionGrant(
        db,
        { companyId: "co-2", principalType: "user", principalId: "p-1", permissionKey: "tasks:assign" },
        async () => `reloaded-${++reloads}`,
      ),
    ).toBe("grant-co2-user");
    expect(reloads).toBe(1);
  });

  it("supports disabling cache via PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS=0", async () => {
    process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS = "0";
    const db = {};
    let loads = 0;
    expect(await readCachedInstanceAdmin(db, "u-1", async () => (++loads, true))).toBe(true);
    expect(await readCachedInstanceAdmin(db, "u-1", async () => (++loads, true))).toBe(true);
    expect(loads).toBe(2);
    invalidateInstanceAdminReadCache(db, "u-1");
  });

  it("invalidates touched buckets even when a transaction rejects after touching auth tables", async () => {
    const db = {
      async transaction(callback: (tx: unknown) => Promise<unknown>) {
        const tx = {
          delete: () => ({ where: async () => undefined }),
          rollback: () => {},
        };
        await callback(tx);
        throw new Error("connection lost after commit");
      },
    };
    const key = {
      companyId: "co-1",
      principalType: "user" as const,
      principalId: "user-1",
      permissionKey: "tasks:assign" as const,
    };
    let loads = 0;
    expect(await readCachedPermissionGrant(db, key, async () => ({ v: ++loads }))).toEqual({ v: 1 });
    expect(await readCachedPermissionGrant(db, key, async () => ({ v: ++loads }))).toEqual({ v: 1 });

    await expect(
      db.transaction(async (tx) => {
        (tx as { delete: (table: unknown) => unknown }).delete(principalPermissionGrants);
      }),
    ).rejects.toThrow("connection lost after commit");

    expect(await readCachedPermissionGrant(db, key, async () => ({ v: ++loads }))).toEqual({ v: 2 });
  });

  it("keeps scoped membership writes from evicting other users' cached reads", async () => {
    const db = {
      async transaction(callback: (tx: unknown) => Promise<unknown>) {
        const tx = {
          insert: () => ({ values: async () => undefined }),
          rollback: () => {},
        };
        return callback(tx);
      },
    };
    let loadsA = 0;
    let loadsB = 0;
    expect(await readCachedCloudTenantMembershipsWithStaleAdmin(db, "user-a", async () => [`a-${++loadsA}`])).toEqual(["a-1"]);
    expect(await readCachedCloudTenantMembershipsWithStaleAdmin(db, "user-b", async () => [`b-${++loadsB}`])).toEqual(["b-1"]);

    await withScopedMembershipCacheInvalidation(
      db,
      { companyId: "co-1", principalType: "user", principalId: "user-a" },
      () => db.transaction(async (tx) => {
        (tx as { insert: (table: unknown) => unknown }).insert(companyMemberships);
      }),
    );

    expect(await readCachedCloudTenantMembershipsWithStaleAdmin(db, "user-a", async () => [`a-${++loadsA}`])).toEqual(["a-2"]);
    expect(await readCachedCloudTenantMembershipsWithStaleAdmin(db, "user-b", async () => [`b-${++loadsB}`])).toEqual(["b-1"]);
    expect(loadsA).toBe(2);
    expect(loadsB).toBe(1);
  });
});

describeEmbeddedPostgres("membership read cache integration", () => {
  const ctx = useEmbeddedPostgres("membership-read-cache-");

  afterEach(() => {
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
  });

  it("eliminates repeat SQL queries and immediately invalidates on suspend, role change, grant revoke, and admin demote", async () => {
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    const meter = meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/membership_cache`);
    try {
      const seeded = await seedCompanyWithBoardAccess(ctx.db, "CacheTest");
      const secondUserId = `member-${Date.now()}`;
      const now = new Date();
      await ctx.db.insert(authUsers).values([
        { id: seeded.userId, name: "Owner", email: `${seeded.userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
        { id: secondUserId, name: "Operator", email: `${secondUserId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      ]);
      const access = accessService(ctx.db);
      const authz = authorizationService(ctx.db);

      const member = await access.ensureMembership(seeded.companyId, "user", secondUserId, "operator", "active");
      await access.setPrincipalPermission(seeded.companyId, "user", secondUserId, "tasks:assign", true, seeded.userId);
      clearMembershipReadCacheForDb(ctx.db);

      meter.startLog();
      const firstDecision = await authz.decidePrincipalGrant({
        companyId: seeded.companyId,
        principalType: "user",
        principalId: secondUserId,
        permissionKey: "tasks:assign",
        action: "tasks:assign",
      });
      const coldLog = meter.stopLog();
      expect(firstDecision.allowed).toBe(true);
      expect(coldLog.filter((e) => /from "company_memberships"/.test(e.sql))).toHaveLength(1);
      expect(coldLog.filter((e) => /from "principal_permission_grants"/.test(e.sql))).toHaveLength(1);

      meter.startLog();
      for (let i = 0; i < 20; i += 1) {
        const hit = await authz.decidePrincipalGrant({
          companyId: seeded.companyId,
          principalType: "user",
          principalId: secondUserId,
          permissionKey: "tasks:assign",
          action: "tasks:assign",
        });
        expect(hit.allowed).toBe(true);
      }
      const warmLog = meter.stopLog();
      expect(warmLog.filter((e) => /from "company_memberships"/.test(e.sql))).toHaveLength(0);
      expect(warmLog.filter((e) => /from "principal_permission_grants"/.test(e.sql))).toHaveLength(0);

      await access.setPrincipalPermission(seeded.companyId, "user", secondUserId, "tasks:assign", false, seeded.userId);
      const afterGrantRevoke = await authz.decidePrincipalGrant({
        companyId: seeded.companyId,
        principalType: "user",
        principalId: secondUserId,
        permissionKey: "tasks:assign",
        action: "tasks:assign",
      });
      expect(afterGrantRevoke.allowed).toBe(false);
      expect(afterGrantRevoke.reason).toBe("deny_missing_grant");

      await access.setPrincipalPermission(seeded.companyId, "user", secondUserId, "tasks:assign", true, seeded.userId);
      expect(
        (await authz.decidePrincipalGrant({
          companyId: seeded.companyId,
          principalType: "user",
          principalId: secondUserId,
          permissionKey: "tasks:assign",
          action: "tasks:assign",
        })).allowed,
      ).toBe(true);

      await access.updateMember(seeded.companyId, member.id, { status: "suspended" });
      const afterSuspend = await authz.decidePrincipalGrant({
        companyId: seeded.companyId,
        principalType: "user",
        principalId: secondUserId,
        permissionKey: "tasks:assign",
        action: "tasks:assign",
      });
      expect(afterSuspend.allowed).toBe(false);
      expect(afterSuspend.reason).toBe("deny_missing_membership");

      await access.updateMember(seeded.companyId, member.id, { status: "active", membershipRole: "viewer" });
      const membershipAfterRoleChange = await access.getMembership(seeded.companyId, "user", secondUserId);
      expect(membershipAfterRoleChange?.membershipRole).toBe("viewer");

      await access.promoteInstanceAdmin(secondUserId);
      expect(await readInstanceAdmin(ctx.db, secondUserId)).toBe(true);
      await access.demoteInstanceAdmin(secondUserId);
      expect(await readInstanceAdmin(ctx.db, secondUserId)).toBe(false);

      await ctx.db.transaction(async (tx) => {
        await tx.update(companyMemberships)
          .set({ status: "suspended" })
          .where(and(eq(companyMemberships.companyId, seeded.companyId), eq(companyMemberships.principalId, secondUserId)));
        const insideTx = await authorizationService(tx).decidePrincipalGrant({
          companyId: seeded.companyId,
          principalType: "user",
          principalId: secondUserId,
          permissionKey: "tasks:assign",
          action: "tasks:assign",
        });
        expect(insideTx.allowed).toBe(false);
      });
      const afterTxCommit = await authz.decidePrincipalGrant({
        companyId: seeded.companyId,
        principalType: "user",
        principalId: secondUserId,
        permissionKey: "tasks:assign",
        action: "tasks:assign",
      });
      expect(afterTxCommit.allowed).toBe(false);
    } finally {
      meter.uninstall();
    }
  }, 60_000);

  it("caches loadCloudTenantMembershipsWithStaleAdmin across repeated requests and invalidates on grant/role change", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "test-cloud-token";
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    const meter = meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/cloud_cache`);
    try {
      const headers = cloudActorHeaderSourceFromHeaders({
        "x-paperclip-cloud-tenant-token": "test-cloud-token",
        "x-paperclip-cloud-user-id": "cloud-user-cache-1",
        "x-paperclip-cloud-user-email": "cloud-cache-1@example.test",
        "x-paperclip-cloud-stack-id": "paperclip-stack-cache-test",
        "x-paperclip-cloud-stack-role": "owner",
      });

      const first = await resolveCloudTenantActor(ctx.db, headers);
      expect(first?.type).toBe("board");
      const second = await resolveCloudTenantActor(ctx.db, headers);
      expect(second?.type).toBe("board");

      meter.startLog();
      for (let i = 0; i < 15; i += 1) {
        const actor = await resolveCloudTenantActor(ctx.db, headers);
        expect(actor?.type).toBe("board");
      }
      const warmLog = meter.stopLog();
      expect(warmLog.filter((e) => /from "company_memberships"/.test(e.sql))).toHaveLength(0);

      await ctx.db.insert(instanceUserRoles).values({
        userId: "cloud-user-cache-1",
        role: "instance_admin",
      });
      await resolveCloudTenantActor(ctx.db, headers);
      const remainingAdmin = await ctx.db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, "cloud-user-cache-1"), eq(instanceUserRoles.role, "instance_admin")));
      expect(remainingAdmin).toHaveLength(0);

      await ctx.db
        .delete(principalPermissionGrants)
        .where(eq(principalPermissionGrants.principalId, "cloud-user-cache-1"));
      await resolveCloudTenantActor(ctx.db, headers);
      const repairedGrants = await ctx.db
        .select({ permissionKey: principalPermissionGrants.permissionKey })
        .from(principalPermissionGrants)
        .where(eq(principalPermissionGrants.principalId, "cloud-user-cache-1"));
      expect(repairedGrants.length).toBeGreaterThan(0);
    } finally {
      meter.uninstall();
    }
  }, 60_000);
});
