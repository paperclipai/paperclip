import { createHash } from "node:crypto";
import type { AuditReaderDelegation } from "../routes/approved-audit-reader-grants.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, approvals, authUsers, companies, companyMemberships, createDb,
  principalPermissionGrants, heartbeatRuns, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { approvedAuditReaderGrantRoutes } from "../routes/approved-audit-reader-grants.js";
import { errorHandler } from "../middleware/error-handler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import * as activityLogging from "../services/activity-log.js";
import * as cache from "../services/membership-read-cache.js";

describe("Approved foreign audit-reader administration", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("approved-audit-reader-");
    db = createDb(database.connectionString); }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });
  async function seed() {
    const home = randomUUID(), targets = [randomUUID(), randomUUID()], reader = randomUUID(), installer = randomUUID(),
      user = randomUUID(), approval = randomUUID(), run = randomUUID();
    for (const companyId of [home, ...targets]) await db.insert(companies).values({ id: companyId,
      name: "Audit delegation", issuePrefix: `D${companyId.slice(0, 6)}` });
    await db.insert(authUsers).values({ id: user, name: "Approver", email: `${user}@example.com`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values([reader, installer].map(agentId => ({ id: agentId, companyId: home, name: "Staff", adapterType: "process", status: "idle" })));
    await db.insert(companyMemberships).values([
      ...[home, ...targets].map(companyId => ({ companyId, principalType: "user", principalId: user, membershipRole: "owner", status: "active" })),
      ...[reader, installer].map(principalId => ({ companyId: home, principalType: "agent", principalId, membershipRole: "member", status: "active" })),
    ]);
    await db.insert(principalPermissionGrants).values([
      ...[home, ...targets].map(companyId => ({ companyId, principalType: "user", principalId: user, permissionKey: "users:manage_permissions" })),
      { companyId: home, principalType: "agent", principalId: installer, permissionKey: "users:manage_permissions" },
      { companyId: targets[0]!, principalType: "agent", principalId: reader, permissionKey: "tasks:assign", scope: { keep: true } },
    ]);
    const proposal = `Allow installer ${installer} to administer only audit:view_agent_actions for reader ${reader} with null scope in ${targets.join(', ')} without changing memberships.`;
    const delegation: AuditReaderDelegation = { approvalId: approval, approvalCompanyId: home,
      proposalSha256: createHash('sha256').update(proposal).digest('hex'),
      installerAgentId: installer, readerAgentId: reader, targetCompanyIds: targets,
      permissionKey: "audit:view_agent_actions", scope: null };
    await db.insert(approvals).values({ id: approval, companyId: home, type: "request_board_approval", status: "approved",
      decidedByUserId: user, decidedAt: new Date(), payload: { proposal } });
    await db.insert(heartbeatRuns).values({ id: run, companyId: home, agentId: installer, invocationSource: "on_demand", status: "running" });
    const actor: express.Request['actor'] = { type: "agent", source: "agent_key", companyId: home, agentId: installer, runId: run };
    return { home, targets, reader, installer, user, approval, run, actor, delegation };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  function app(actor: express.Request['actor'], policy?: AuditReaderDelegation) {
    const api = express(); api.use(express.json()); api.use((req, _res, next) => { req.actor = actor; next(); });
    api.use(approvedAuditReaderGrantRoutes(db, policy ? [policy] : [])); api.use(errorHandler); return api;
  }
  const path = (f: Fixture, companyId = f.targets[0]!) => `/approvals/${f.approval}/audit-reader-grants/${companyId}`;
  const memberships = () => db.select().from(companyMemberships).orderBy(companyMemberships.id);
  const grants = () => db.select().from(principalPermissionGrants).orderBy(principalPermissionGrants.id);
  const tuple = (f: Fixture, target = f.targets[0]!) => and(eq(principalPermissionGrants.companyId, target),
    eq(principalPermissionGrants.principalId, f.reader), eq(principalPermissionGrants.permissionKey, 'audit:view_agent_actions'));

  it("inspects, applies and reverses each approved target with actual installer/run attribution and no other effects", async () => {
    const f = await seed(), api = app(f.actor, f.delegation), beforeMembers = await memberships(), beforeGrants = await grants();
    const invalidation = vi.spyOn(cache, 'invalidatePermissionGrantReadCache');
    try {
      for (const companyId of f.targets) {
        expect((await request(api).get(path(f, companyId))).body).toEqual({ approvalId: f.approval,
          agentId: f.reader, companyId, permissionKey: 'audit:view_agent_actions', enabled: false, scope: null });
        expect((await request(api).patch(path(f, companyId)).send({ enabled: true })).status).toBe(200);
        expect((await request(api).get(path(f, companyId))).body.enabled).toBe(true);
        const rows = await db.select().from(principalPermissionGrants).where(tuple(f, companyId));
        expect(rows).toHaveLength(1); expect(rows[0]?.scope).toBe(null);
        expect((await request(api).patch(path(f, companyId)).send({ enabled: false })).status).toBe(200);
        expect((await request(api).get(path(f, companyId))).body.enabled).toBe(false);
      }
      expect(await memberships()).toEqual(beforeMembers); expect(await grants()).toEqual(beforeGrants);
      const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, f.reader));
      expect(audit).toHaveLength(10);
      expect(audit.every(row => row.actorType === 'agent' && row.actorId === f.installer && row.agentId === f.installer && row.runId === f.run &&
        f.targets.includes(row.companyId) && row.details?.approvalId === f.approval)).toBe(true);
      expect(invalidation).toHaveBeenCalledTimes(4);
    } finally { invalidation.mockRestore(); }
  });

  it("denies a different principal, a home-company effect, an unrelated target and restricted credentials", async () => {
    const f = await seed(), foreign = await seed(), before = await grants(), members = await memberships();
    for (const actor of [{ ...f.actor, agentId: f.reader }, foreign.actor,
      { ...f.actor, keyScope: { kind: 'skill_test' } }, { ...f.actor, keyScope: { kind: 'task_bridge' } },
      { type: 'board', source: 'session', userId: f.user, companyIds: [f.home, ...f.targets] }] as express.Request['actor'][]) {
      for (const method of ['get', 'patch'] as const) {
        const response = await request(app(actor, f.delegation))[method](path(f)).send(method === 'patch' ? { enabled: true } : undefined);
        expect([403, 404]).toContain(response.status);
      }
    }
    for (const company of [f.home, foreign.home]) expect((await request(app(f.actor, f.delegation)).patch(path(f, company)).send({ enabled: true })).status).toBe(403);
    expect(await grants()).toEqual(before); expect(await memberships()).toEqual(members);
  });

  it("rejects all caller-supplied reader, permission, scope, company or approval overrides", async () => {
    const f = await seed(), api = app(f.actor, f.delegation);
    for (const extra of [{ readerAgentId: randomUUID() }, { permissionKey: 'users:manage_permissions' }, { scope: {} },
      { companyId: f.home }, { approvalId: randomUUID() }]) {
      expect((await request(api).patch(path(f)).send({ enabled: true, ...extra })).status).toBe(400);
    }
    expect((await request(api).get(path(f)+'?companyId='+f.home)).status).toBe(400);
    expect((await request(api).patch(path(f)).send({ enabled: 'true' })).status).toBe(400);
  });

  it("requires the exact current approved delegation and prevents self administration", async () => {
    const f = await seed(), api = app(f.actor, f.delegation);
    for (const status of ['pending', 'rejected', 'cancelled']) {
      await db.update(approvals).set({ status }).where(eq(approvals.id, f.approval));
      expect((await request(api).patch(path(f)).send({ enabled: true })).status).toBe(403);
    }
    for (const payload of [{}, { proposal: 'Different proposed effect' }, { proposal: { text: 'not a string' } }]) {
      await db.update(approvals).set({ status: 'approved', payload }).where(eq(approvals.id, f.approval));
      expect((await request(api).patch(path(f)).send({ enabled: true })).status).toBe(403);
    }
    await db.update(approvals).set({ status: 'approved' }).where(eq(approvals.id, f.approval));
    const self = { ...f.delegation, readerAgentId: f.installer };
    expect((await request(app(f.actor, self)).patch(path(f)).send({ enabled: true })).status).toBe(403);
    expect((await request(app(f.actor)).patch(path(f)).send({ enabled: true })).status).toBe(403);
  });

  it("retains installer home authority and current responsible-user intersection", async () => {
    const f = await seed();
    await db.delete(principalPermissionGrants).where(and(eq(principalPermissionGrants.principalId, f.installer), eq(principalPermissionGrants.permissionKey, 'users:manage_permissions')));
    expect((await request(app(f.actor, f.delegation)).patch(path(f)).send({ enabled: true })).status).toBe(403);
    await db.insert(principalPermissionGrants).values({ companyId: f.home, principalType: 'agent', principalId: f.installer, permissionKey: 'users:manage_permissions' });
    const otherUser = randomUUID();
    expect((await request(app({ ...f.actor, onBehalfOfUserId: otherUser }, f.delegation)).patch(path(f)).send({ enabled: true })).status).toBe(403);
    await db.update(companyMemberships).set({ status: 'suspended' }).where(and(eq(companyMemberships.companyId, f.targets[0]!), eq(companyMemberships.principalId, f.user)));
    expect((await request(app({ ...f.actor, onBehalfOfUserId: f.user }, f.delegation)).patch(path(f)).send({ enabled: true })).status).toBe(403);
  });

  it("refuses scoped rows without widening or deleting them", async () => {
    const f = await seed(), api = app(f.actor, f.delegation);
    await db.insert(principalPermissionGrants).values({ companyId: f.targets[0]!, principalType: 'agent', principalId: f.reader,
      permissionKey: 'audit:view_agent_actions', scope: { taskIds: [randomUUID()] } });
    const before = await grants();
    expect((await request(api).get(path(f))).status).toBe(409);
    for (const enabled of [true, false]) expect((await request(api).patch(path(f)).send({ enabled })).status).toBe(409);
    expect(await grants()).toEqual(before);
  });

  it("refuses unavailable installer/reader and inactive home membership without restoring membership", async () => {
    const f = await seed(), api = app(f.actor, f.delegation);
    for (const agentId of [f.installer, f.reader]) {
      await db.update(agents).set({ status: 'terminated' }).where(eq(agents.id, agentId));
      expect((await request(api).patch(path(f)).send({ enabled: true })).status).toBe(403);
      await db.update(agents).set({ status: 'idle' }).where(eq(agents.id, agentId));
    }
    await db.update(companyMemberships).set({ status: 'suspended' }).where(and(eq(companyMemberships.companyId, f.home), eq(companyMemberships.principalId, f.installer)));
    expect((await request(api).get(path(f))).status).toBe(403);
    await db.update(companyMemberships).set({ status: 'active' }).where(and(eq(companyMemberships.companyId, f.home), eq(companyMemberships.principalId, f.installer)));
    await db.update(companyMemberships).set({ status: 'suspended' }).where(and(eq(companyMemberships.companyId, f.home), eq(companyMemberships.principalId, f.reader)));
    expect((await request(api).patch(path(f)).send({ enabled: true })).status).toBe(409);
  });

  it("serializes duplicate enables and preserves the existing row on an idempotent apply", async () => {
    const f = await seed(), api = app(f.actor, f.delegation);
    const responses = await Promise.all([request(api).patch(path(f)).send({ enabled: true }), request(api).patch(path(f)).send({ enabled: true })]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    const before = await db.select().from(principalPermissionGrants).where(tuple(f)); expect(before).toHaveLength(1);
    expect((await request(api).patch(path(f)).send({ enabled: true })).status).toBe(200);
    expect(await db.select().from(principalPermissionGrants).where(tuple(f))).toEqual(before);
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, f.reader));
    expect(audit.filter(row => row.action === 'agent.permission_grant_updated')).toHaveLength(1);
    expect(audit.filter(row => row.action === 'agent.permission_grant_unchanged')).toHaveLength(2);
    expect(audit.filter(row => row.action === 'agent.permission_grant_unchanged').every(row =>
      row.details?.outcome === 'unchanged' && JSON.stringify(row.details?.changedFieldNames) === '[]')).toBe(true);
  });

  it("rolls back apply and reversal when the attributable audit record cannot be saved", async () => {
    const f = await seed(), api = app(f.actor, f.delegation);
    const fail = async (enabled: boolean) => {
      const failure = vi.spyOn(activityLogging, 'logActivity').mockRejectedValueOnce(new Error('Synthetic audit failure'));
      try { expect((await request(api).patch(path(f)).send({ enabled })).status).toBe(500); } finally { failure.mockRestore(); }
    };
    await fail(true); expect(await db.select().from(principalPermissionGrants).where(tuple(f))).toEqual([]);
    expect((await request(api).patch(path(f)).send({ enabled: true })).status).toBe(200);
    const before = await db.select().from(principalPermissionGrants).where(tuple(f)); await fail(false);
    expect(await db.select().from(principalPermissionGrants).where(tuple(f))).toEqual(before);
  });
});
