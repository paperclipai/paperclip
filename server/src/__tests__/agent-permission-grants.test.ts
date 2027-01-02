import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb,
  principalPermissionGrants, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { completeAgentHireApproval } from "../services/agent-hiring.js";
import { agentCommentaryRoutes } from "../routes/agent-commentary.js";
import { errorHandler } from "../middleware/error-handler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import * as activityLogging from "../services/activity-log.js";

describe("Board agent permission grants", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-permission-grants-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed(role = "general", status = "idle") {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Permission grants", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.com`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reader", role, adapterType: "process", status });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user",
      principalId: userId, permissionKey: "users:manage_permissions" });
    return { companyId, agentId, userId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  function app(actor: express.Request["actor"]) {
    const api = express();
    api.use(express.json());
    api.use((req, _res, next) => { req.actor = actor; next(); });
    api.use(agentPermissionGrantRoutes(db));
    api.use(agentCommentaryRoutes(db));
    api.use(errorHandler);
    return api;
  }
  function owner(f: Fixture) {
    return app({ type: "board", source: "session", userId: f.userId, companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }] });
  }
  const path = (f: Fixture) => `/agents/${f.agentId}/permission-grants`;
  const grant = { permissionKey: "commentary:view", enabled: true };
  const grants = (f: Fixture) => db.select().from(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, f.companyId), eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, f.agentId),
  ));

  it("grants and revokes commentary reads while preserving other grants and recording the operator", async () => {
    const f = await seed();
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent",
      principalId: f.agentId, permissionKey: "tasks:assign", scope: { keep: true } });
    const reader = app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId });
    const commentary = `/companies/${f.companyId}/agent-commentary`;
    expect((await request(reader).get(commentary)).status).toBe(403);
    const response = await request(owner(f)).patch(path(f)).send(grant);
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual({ agentId: f.agentId, companyId: f.companyId, ...grant });
    expect((await request(reader).get(commentary)).status).toBe(200);
    expect(await grants(f)).toEqual(expect.arrayContaining([
      expect.objectContaining({ permissionKey: "tasks:assign", scope: { keep: true } }),
      expect.objectContaining({ permissionKey: "commentary:view", scope: null, grantedByUserId: f.userId }),
    ]));
    expect((await request(owner(f)).patch(path(f)).send({ ...grant, enabled: false })).status).toBe(200);
    expect((await request(reader).get(commentary)).status).toBe(403);
    expect(await grants(f)).toEqual([expect.objectContaining({ permissionKey: "tasks:assign", scope: { keep: true } })]);
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.agentId),
      eq(activityLog.action, "agent.permission_grant_updated")));
    expect(audit).toHaveLength(2);
    expect(audit.map(row => row.details)).toEqual(expect.arrayContaining([grant, { ...grant, enabled: false }]));
    expect(audit.every(row => row.actorId === f.userId && row.companyId === f.companyId)).toBe(true);
  });

  it("keeps board-revoked root CEO default grants revoked across startup reconcile", async () => {
    const f = await seed("ceo"), api = owner(f);
    await db.insert(principalPermissionGrants).values(["agents:configure", "skills:create"].map(permissionKey => ({
      companyId: f.companyId, principalType: "agent", principalId: f.agentId, permissionKey,
    })));
    const keys = async () => (await grants(f)).map(row => row.permissionKey).sort();
    expect((await request(api).patch(path(f)).send({ permissionKey: "agents:configure", enabled: false })).status).toBe(200);
    await builtInAgentService(db).ensureCompanyDefaultAgentGrants(f.companyId);
    expect(await keys()).toEqual(["skills:create"]);
    expect((await request(api).patch(path(f)).send({ permissionKey: "skills:create", enabled: false })).status).toBe(200);
    await builtInAgentService(db).ensureCompanyDefaultAgentGrants(f.companyId);
    expect(await keys()).toEqual([]);
    expect((await request(api).patch(path(f)).send({ permissionKey: "agents:configure", enabled: true })).status).toBe(200);
    await db.delete(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.principalId, f.agentId),
      eq(principalPermissionGrants.permissionKey, "agents:configure"),
    ));
    await builtInAgentService(db).ensureCompanyDefaultAgentGrants(f.companyId);
    expect(await keys()).toEqual(["agents:configure"]);
  });

  it("keeps grants revoked while pending out of hire approval activation grants", async () => {
    const f = await seed("ceo", "pending_approval"), api = owner(f);
    for (const permissionKey of ["agents:configure", "skills:create"]) {
      expect((await request(api).patch(path(f)).send({ permissionKey, enabled: false })).status).toBe(200);
    }
    const [pending] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    await db.transaction(async (tx) => {
      await completeAgentHireApproval(tx as never,
        { ...pending, status: "idle" } as never, pending as never);
    });
    const keys = (await grants(f)).map(row => row.permissionKey);
    expect(keys).not.toContain("agents:configure");
    expect(keys).not.toContain("skills:create");
    expect(keys).toContain("agents:read");
  });

  it("denies agent self-grants, foreign-company owners, and users without permission-management authority", async () => {
    const f = await seed(), foreign = await seed();
    const self = app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId });
    expect((await request(self).patch(path(f)).send(grant)).status).toBe(403);
    expect((await request(app({ type: "none", source: "none" })).patch(path(f)).send(grant)).status).toBe(401);
    expect((await request(owner(foreign)).patch(path(f)).send(grant)).status).toBe(404);
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.userId)));
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, f.userId));
    expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(403);
    expect(await grants(f)).toEqual([]);
  });

  it("rejects invalid grants and inactive agents or memberships without reactivating them", async () => {
    const f = await seed(), api = owner(f);
    expect((await request(api).patch(path(f)).send({ ...grant, permissionKey: "invalid" })).status).toBe(400);
    expect((await request(api).patch(path(f)).send({ ...grant, scope: { companyId: "foreign" } })).status).toBe(400);
    await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, f.agentId));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.agentId)));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
    expect(await grants(f)).toEqual([]);
    await db.delete(companyMemberships).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.agentId)));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
  });

  it("serializes concurrent additions of the same grant", async () => {
    const f = await seed(), api = owner(f);
    const responses = await Promise.all([request(api).patch(path(f)).send(grant), request(api).patch(path(f)).send(grant)]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(await grants(f)).toHaveLength(1);
  });

  it("does not deadlock with a concurrent company runtime invalidation", async () => {
    const f = await seed();
    const lowest = `00000000-${randomUUID().slice(9)}`, peer = randomUUID();
    await db.insert(agents).values([
      { id: lowest, companyId: f.companyId, name: "Lowest", adapterType: "process", status: "idle" },
      { id: peer, companyId: f.companyId, name: "Peer", adapterType: "process", status: "idle" },
    ]);
    let holderReady!: (pid: number) => void, releaseHolder!: () => void;
    const ready = new Promise<number>(resolve => { holderReady = resolve; });
    const released = new Promise<void>(resolve => { releaseHolder = resolve; });
    const holder = db.$client.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`paperclip_agent_runtime:${lowest}`}, 0))`;
      const [{ pid }] = await tx<{ pid: number }[]>`select pg_backend_pid()::int as pid`;
      holderReady(pid);
      await released;
      await tx`insert into company_memberships (company_id, principal_type, principal_id, status, membership_role)
        values (${f.companyId}, 'agent', ${peer}, 'active', 'member')`;
    });
    const holderPid = await Promise.race([ready, holder.then(() => -1)]);
    expect(holderPid).toBeGreaterThan(0);
    const waitingOnHolder = async () => (await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_locks
      where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())
        and ${holderPid}::int = any(pg_blocking_pids(pid))`))[0]!.n > 0;
    const response = request(owner(f)).patch(path(f))
      .send({ permissionKey: "tasks:manage_active_checkouts", enabled: true }).then(result => result);
    let settled: [PromiseSettledResult<unknown>, PromiseSettledResult<request.Response>];
    try {
      const deadline = Date.now() + 10_000;
      while (!await waitingOnHolder()) {
        if (Date.now() > deadline) throw new Error("grant request never waited on the runtime advisory lock");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally {
      releaseHolder();
      settled = await Promise.allSettled([holder, response]);
    }
    const [holderResult, responseResult] = settled;
    expect(holderResult.status === "rejected" ? String(holderResult.reason) : "ok").toBe("ok");
    const result = responseResult.status === "fulfilled" ? responseResult.value : undefined;
    expect(result?.status, result?.text).toBe(200);
    expect(await grants(f)).toEqual([expect.objectContaining({ permissionKey: "tasks:manage_active_checkouts" })]);
  }, 30_000);

  it("rolls back the grant if its audit record cannot be saved", async () => {
    const f = await seed();
    const failure = vi.spyOn(activityLogging, "logActivity").mockRejectedValueOnce(new Error("Audit storage unavailable"));
    try {
      expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(500);
      expect(await grants(f)).toEqual([]);
    } finally { failure.mockRestore(); }
  });
});
