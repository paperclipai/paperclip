import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, approvals, companies, createDb, heartbeatRuns, issueApprovals, issueRecoveryActions, issueRelations, issueThreadInteractions, issues } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { assertNativeBlockedWait, hasNativeBlockedWait, releaseResolvedBlockedDependency, issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";
import { requiresNativeBlockedWait } from "../services/routable-blocked.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

it("enables the policy only for exact configured company IDs", () => {
  vi.stubEnv("PAPERCLIP_BLOCKED_REQUIRES_NATIVE_WAIT_COMPANY_IDS", " company-a,company-b ");
  expect(requiresNativeBlockedWait("company-a")).toBe(true);
  expect(requiresNativeBlockedWait("company-b")).toBe(true);
  expect(requiresNativeBlockedWait("company")).toBe(false);
  expect(requiresNativeBlockedWait("other-company")).toBe(false);
  vi.unstubAllEnvs();
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("blocked native wait route and service", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-native-blocked-wait-");
    db = createDb(temporary.connectionString, { maxConnections: 4 });
  });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });
  afterEach(() => vi.unstubAllEnvs());

  async function fixture(status = "todo") {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Native blocked wait", issuePrefix: `B${companyId.slice(0, 6)}` });
    const [owner] = await db.insert(agents).values({ companyId, name: "Owner", role: "engineer", adapterType: "process", status: "paused" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Owner work", status, assigneeAgentId: owner!.id }).returning();
    vi.stubEnv("PAPERCLIP_BLOCKED_REQUIRES_NATIVE_WAIT_COMPANY_IDS", companyId);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", companyIds: [companyId], isInstanceAdmin: true, source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return { companyId, issue: issue!, owner: owner!, app };
  }

  it.each(["todo", "blocked"])("refuses PATCH from %s with a self-owned descriptor", async (status) => {
    const { app, issue, owner } = await fixture(status);
    const response = await request(app).patch(`/api/issues/${issue.id}`).send({ status: "blocked", unblockDescriptor: { owner: { agentId: owner.id }, action: "Continue own work" } });
    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toMatch(/blocked_requires_native_wait.*todo.*blocker.*in_review/);
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved!.status).toBe(status);
  });

  it("refuses unrelated edits that retain blocked without a wait target", async () => {
    const { issue } = await fixture("blocked");
    await expect(issueService(db).update(issue.id, { title: "Still parked" })).rejects.toMatchObject({ status: 422, details: { code: "blocked_requires_native_wait" } });
  });

  it("allows an unresolved blocker and refuses removal of the last blocker", async () => {
    const { issue, companyId } = await fixture();
    const [blocker] = await db.insert(issues).values({ companyId, title: "Required output", status: "todo" }).returning();
    const saved = await issueService(db).update(issue.id, { status: "blocked", blockedByIssueIds: [blocker!.id] });
    expect(saved!.status).toBe("blocked");
    expect(await hasNativeBlockedWait(db, companyId, issue.id)).toBe(true);
    await expect(issueService(db).update(issue.id, { blockedByIssueIds: [] })).rejects.toMatchObject({ status: 422 });
    expect(await hasNativeBlockedWait(db, companyId, issue.id)).toBe(true);
    const resumed = await issueService(db).update(issue.id, { status: "todo", blockedByIssueIds: [] });
    expect(resumed!.status).toBe("todo");
  });

  it("rejects done and foreign blockers", async () => {
    const { issue, companyId } = await fixture();
    const [done] = await db.insert(issues).values({ companyId, title: "Finished", status: "done" }).returning();
    await expect(assertNativeBlockedWait(db, companyId, issue.id, "blocked", [done!.id])).rejects.toMatchObject({ status: 422 });
    const other = await fixture();
    vi.stubEnv("PAPERCLIP_BLOCKED_REQUIRES_NATIVE_WAIT_COMPANY_IDS", companyId);
    await expect(assertNativeBlockedWait(db, companyId, issue.id, "blocked", [other.issue.id])).rejects.toMatchObject({ status: 422 });
  });

  it("allows only a linked pending approval", async () => {
    const { issue, companyId } = await fixture();
    const [approval] = await db.insert(approvals).values({ companyId, type: "budget", status: "pending", payload: {} }).returning();
    expect(await hasNativeBlockedWait(db, companyId, issue.id)).toBe(false);
    await db.insert(issueApprovals).values({ companyId, issueId: issue.id, approvalId: approval!.id });
    expect((await issueService(db).update(issue.id, { status: "blocked" }))!.status).toBe("blocked");
    await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, approval!.id));
    await expect(issueService(db).update(issue.id, { status: "blocked" })).rejects.toMatchObject({ status: 422 });
    expect((await issueService(db).update(issue.id, { status: "todo" }))!.status).toBe("todo");
  });


  it("returns exhausted owner repair to todo without an active board wait", async () => {
    const { issue, companyId, owner } = await fixture();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issue.id, kind: "deliberate_wait_without_target", status: "active",
      ownerType: "agent", ownerAgentId: owner.id, cause: "deliberate_wait_without_target",
      fingerprint: "unchanged-owner-work", evidence: {}, nextAction: "Repair disposition",
      wakePolicy: { type: "bounded_owner_disposition_repair", attempt: 5 }, attemptCount: 5, maxAttempts: 5,
    }).returning();
    await db.insert(heartbeatRuns).values({ companyId, agentId: owner.id, scopeKind: "issue", status: "succeeded",
      contextSnapshot: { issueId: issue.id, recoveryActionId: action!.id } });
    const enqueueWakeup = vi.fn().mockResolvedValue(null);
    await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId });
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved!.status).toBe("todo");
    expect(saved!.assigneeAgentId).toBe(owner.id);
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    expect(actions.some((row) => row.status === "active" || row.status === "escalated")).toBe(false);
    const resolved = actions.find((row) => row.resolutionNote === "owner_work_returned_to_todo");
    expect(resolved!.status).toBe("resolved");
    expect(resolved!.attemptCount).toBe(5);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });


  async function dependencyFixture() {
    const f = await fixture("blocked");
    const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Only blocker", status: "todo" }).returning();
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker!.id, relatedIssueId: f.issue.id, type: "blocks" });
    return { ...f, blocker: blocker! };
  }

  it("persists todo when the last blocker closes and the owner is off", async () => {
    const f = await dependencyFixture();
    const response = await request(f.app).patch(`/api/issues/${f.blocker.id}`).send({ status: "done" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(saved!.status).toBe("todo");
    expect(saved!.assigneeAgentId).toBe(f.owner.id);
    expect((await db.select().from(agents).where(eq(agents.id, f.owner.id)))[0]!.status).toBe("paused");
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.owner.id))).toHaveLength(0);
  });

  it("persists ready status in recovery when enqueue returns null", async () => {
    const f = await dependencyFixture();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blocker.id));
    const enqueueWakeup = vi.fn().mockResolvedValue(null);
    await recoveryService(db, { enqueueWakeup }).reconcileResolvedDependencyWakeBackstop({ companyId: f.companyId });
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0]!.status).toBe("todo");
  });

  it("keeps a remaining blocker and a linked pending approval blocked", async () => {
    const f = await dependencyFixture();
    expect(await releaseResolvedBlockedDependency(db, f.companyId, f.issue.id)).toBe(false);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blocker.id));
    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "budget", status: "pending", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issue.id, approvalId: approval!.id });
    expect(await releaseResolvedBlockedDependency(db, f.companyId, f.issue.id)).toBe(false);
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0]!.status).toBe("blocked");
    await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, approval!.id));
    expect(await releaseResolvedBlockedDependency(db, f.companyId, f.issue.id)).toBe(true);
    expect(await releaseResolvedBlockedDependency(db, f.companyId, f.issue.id)).toBe(false);
  });

  it("does not treat a pending question as a blocker", async () => {
    const { issue, companyId } = await fixture();
    await db.insert(issueThreadInteractions).values({ companyId, issueId: issue.id,
      kind: "ask_user_questions", status: "pending", payload: { questions: [] } as any });
    await expect(issueService(db).update(issue.id, { status: "blocked" })).rejects.toMatchObject({ status: 422 });
  });

  it("refuses creation of a blocked issue without a native wait", async () => {
    const { companyId, owner } = await fixture();
    await expect(issueService(db).create(companyId, { title: "Do not park", status: "blocked",
      assigneeAgentId: owner.id, unblockDescriptor: { owner: { agentId: owner.id }, action: "Own work" } }))
      .rejects.toMatchObject({ status: 422, details: { code: "blocked_requires_native_wait" } });
  });

  it("preserves existing behavior for an unconfigured company", async () => {
    const { issue } = await fixture();
    vi.stubEnv("PAPERCLIP_BLOCKED_REQUIRES_NATIVE_WAIT_COMPANY_IDS", "");
    expect((await issueService(db).update(issue.id, { status: "blocked" }))!.status).toBe("blocked");
  });
});
