import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb,
  principalPermissionGrants, heartbeatRuns, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { agentCommentaryRoutes } from "../routes/agent-commentary.js";
import { errorHandler } from "../middleware/error-handler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import * as activityLogging from "../services/activity-log.js";
import * as membershipCache from "../services/membership-read-cache.js";

describe("Home-company agent permission grants", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-permission-grants-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Permission grants", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.com`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reader", adapterType: "process", status: "idle" });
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

  it("rolls back the grant if its audit record cannot be saved", async () => {
    const f = await seed();
    const failure = vi.spyOn(activityLogging, "logActivity").mockRejectedValueOnce(new Error("Audit storage unavailable"));
    try {
      expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(500);
      expect(await grants(f)).toEqual([]);
    } finally { failure.mockRestore(); }
  });

  async function administrator(f: Fixture) {
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Role administrator", adapterType: "process", status: "idle" });
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "agent", principalId: agentId,
      membershipRole: "member", status: "active" });
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent", principalId: agentId,
      permissionKey: "users:manage_permissions", scope: null });
    return { type: "agent" as const, source: "agent_key" as const, companyId: f.companyId, agentId, keyScope: { kind: "standard" as const } };
  }

  it("lets the home role administrator apply the QA delta, read it back and revoke it with actual agent attribution", async () => {
    const f = await seed(), baseActor = await administrator(f), runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: baseActor.agentId, status: "running" });
    const actor = { ...baseActor, source: "agent_jwt" as const, runId }, api = app(actor);
    const delta = { permissionKey: "tools:manage_connections", enabled: true };
    const read = `${path(f)}/${delta.permissionKey}`;
    const before = await db.select().from(companyMemberships).where(eq(companyMemberships.companyId, f.companyId));
    expect((await request(api).get(read)).body).toEqual({ agentId: f.agentId, companyId: f.companyId, ...delta, enabled: false, scope: null });
    expect((await request(api).patch(path(f)).send(delta)).status).toBe(200);
    expect((await request(api).get(read)).body).toEqual({ agentId: f.agentId, companyId: f.companyId, ...delta, scope: null });
    expect((await request(api).patch(path(f)).send({ ...delta, enabled: false })).status).toBe(200);
    expect((await request(api).get(read)).body.enabled).toBe(false);
    expect(await grants(f)).toEqual([]);
    expect(await db.select().from(companyMemberships).where(eq(companyMemberships.companyId, f.companyId))).toEqual(before);
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, f.agentId));
    expect(audit).toHaveLength(2);
    expect(audit.every(row => row.actorType === "agent" && row.actorId === actor.agentId && row.agentId === actor.agentId && row.runId === runId)).toBe(true);
  });

  it("rejects foreign effect parameters for both agents and target-authorized Board sessions", async () => {
    const f = await seed(), actor = await administrator(f);
    const targets = [await seed(), await seed()];
    for (const target of targets) {
      await db.insert(companyMemberships).values({ companyId: target.companyId, principalType: "user", principalId: f.userId,
        membershipRole: "member", status: "active" });
      await db.insert(principalPermissionGrants).values({ companyId: target.companyId, principalType: "user", principalId: f.userId,
        permissionKey: "users:manage_permissions", scope: null });
    }
    const board = app({ type: "board", source: "session", userId: f.userId,
      companyIds: [f.companyId, ...targets.map(target => target.companyId)] });
    const before = await db.select().from(principalPermissionGrants);
    const membershipsBefore = await db.select().from(companyMemberships);
    for (const target of targets) {
      const delta = { companyId: target.companyId, permissionKey: "audit:view_agent_actions", enabled: true };
      for (const api of [app(actor), board]) {
        expect((await request(api).patch(path(f)).send(delta)).status).toBe(400);
        expect((await request(api).get(`${path(f)}/${delta.permissionKey}?companyId=${target.companyId}`)).status).toBe(400);
      }
    }
    expect(await db.select().from(principalPermissionGrants)).toEqual(before);
    expect(await db.select().from(companyMemberships)).toEqual(membershipsBefore);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, f.agentId))).toEqual([]);
  });

  it.each(["skill_test", "task_bridge"] as const)("denies %s credentials for reads, additions and revocations without any mutation", async kind => {
    const f = await seed(), actor = await administrator(f);
    const keyScope = kind === "skill_test" ? { kind, issueId: randomUUID() } : { kind, parentIssueId: randomUUID() };
    const api = app({ ...actor, keyScope, keyId: randomUUID() });
    // The actor has full management authority and the recipient has an existing grant.
    // A refusal must therefore come from credential restriction, not missing grants.
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent", principalId: f.agentId,
      permissionKey: grant.permissionKey, scope: null });
    const before = await db.select().from(principalPermissionGrants);
    const membershipsBefore = await db.select().from(companyMemberships);
    const read = await request(api).get(`${path(f)}/${grant.permissionKey}`);
    expect(read.status).toBe(403);
    expect(read.body.error).toContain("scoped credentials");
    for (const enabled of [true, false]) {
      const write = await request(api).patch(path(f)).send({ ...grant, enabled });
      expect(write.status).toBe(403);
      expect(write.body.error).toContain("scoped credentials");
    }
    expect(await db.select().from(principalPermissionGrants)).toEqual(before);
    expect(await db.select().from(companyMemberships)).toEqual(membershipsBefore);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, f.agentId))).toEqual([]);
  });

  it("invalidates the exact upstream cache tuple after commit and leaves it unchanged on audit rollback", async () => {
    const f = await seed(), actor = await administrator(f), api = app(actor);
    const tuple = { companyId: f.companyId, principalType: "agent" as const, principalId: f.agentId };
    const read = () => membershipCache.readCachedPrincipalGrants(db, tuple, () => grants(f));
    const invalidation = vi.spyOn(membershipCache, "invalidatePermissionGrantReadCache");
    try {
      expect(await read()).toEqual([]);
      expect((await request(api).patch(path(f)).send(grant)).status).toBe(200);
      expect(invalidation).toHaveBeenCalledExactlyOnceWith(db, tuple);
      expect(await read()).toEqual([expect.objectContaining({ permissionKey: grant.permissionKey })]);
      invalidation.mockClear();
      const failure = vi.spyOn(activityLogging, "logActivity").mockRejectedValueOnce(new Error("Audit storage unavailable"));
      try {
        expect((await request(api).patch(path(f)).send({ ...grant, enabled: false })).status).toBe(500);
        expect(invalidation).not.toHaveBeenCalled();
        expect(await read()).toEqual([expect.objectContaining({ permissionKey: grant.permissionKey })]);
      } finally { failure.mockRestore(); }
      expect((await request(api).patch(path(f)).send({ ...grant, enabled: false })).status).toBe(200);
      expect(invalidation).toHaveBeenCalledExactlyOnceWith(db, tuple);
      expect(await read()).toEqual([]);
    } finally { invalidation.mockRestore(); }
  });

  it("preserves responsible-user intersection, target permission checks and scoped grant contents", async () => {
    const f = await seed(), actor = await administrator(f), foreign = await seed();
    expect((await request(app(actor)).patch(`/agents/${actor.agentId}/permission-grants`).send(grant)).status).toBe(403);
    expect((await request(app(actor)).patch(`/agents/${f.userId}/permission-grants`).send(grant)).status).toBe(404);
    const delegated = app({ ...actor, onBehalfOfUserId: foreign.userId, onBehalfOfMemberships: [] });
    expect((await request(delegated).patch(path(f)).send(grant)).status).toBe(403);
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent", principalId: f.agentId,
      permissionKey: grant.permissionKey, scope: { issueId: randomUUID() } });
    const before = await grants(f);
    for (const enabled of [true, false]) expect((await request(app(actor)).patch(path(f)).send({ ...grant, enabled })).status).toBe(409);
    expect(await grants(f)).toEqual(before);
  });

  it("denies self administration for canonical UUID representations", async () => {
    const f = await seed(), actor = await administrator(f), api = app(actor);
    const before = await db.select().from(principalPermissionGrants);
    const membershipsBefore = await db.select().from(companyMemberships);
    for (const id of [actor.agentId.toLowerCase(), actor.agentId.toUpperCase()]) {
      expect((await request(api).get(`/agents/${id}/permission-grants/${grant.permissionKey}`)).status).toBe(403);
      for (const enabled of [true, false]) {
        expect((await request(api).patch(`/agents/${id}/permission-grants`).send({ ...grant, enabled })).status).toBe(403);
      }
    }
    expect(await db.select().from(principalPermissionGrants)).toEqual(before);
    expect(await db.select().from(companyMemberships)).toEqual(membershipsBefore);
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, actor.agentId))).toEqual([]);
  });

  it("denies a role administrator after its management grant is revoked", async () => {
    const f = await seed(), actor = await administrator(f), api = app(actor);
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, actor.agentId));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(403);
    expect((await request(api).get(`${path(f)}/${grant.permissionKey}`)).status).toBe(403);
    expect(await grants(f)).toEqual([]);
  });
});
