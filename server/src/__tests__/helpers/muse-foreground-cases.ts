import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  activityLog, agents, agentWakeupRequests as wakes, approvals, assets, budgetPolicies, budgetRunAttempts,
  companies, companyMemberships, costEvents, externalAgentHolds, heartbeatRuns, issueApprovals, issueAttachments,
  issueComments, issueRelations, issues, mcpOauthGrants, museAgentBindings as bindings, principalPermissionGrants, projects, type Db,
} from "@paperclipai/db";
import { MUSE_RESOURCE_PATH, MUSE_TASK_ACCESS_CLIENT_VERSION, musePickupSchema, type MusePickupInput } from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { issueRoutes } from "../../routes/issues.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { musePickupEligibility, requestMusePickup } from "../../modules/external-agents/index.js";
import { museBoardRoutes } from "../../routes/muse.js";
import { evaluateAgentInvokabilityFromDb } from "../../services/agent-invokability.js";
import { boardAuthService } from "../../services/board-auth.js";
import { budgetService } from "../../services/budgets.js";
import { canStartNewExternalBotWork } from "../../services/heartbeat/external-bot-admission.js";
import { createHeartbeatQueue } from "../../services/heartbeat/queue.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { issueTreeControlService } from "../../services/issue-tree-control.js";
import { issueService } from "../../services/issues.js";
import { invalidatePermissionGrantReadCache } from "../../services/membership-read-cache.js";
import { ensureHumanRoleDefaultGrants } from "../../services/principal-access-compatibility.js";
import { createHeartbeatQueueTestDependencies } from "./heartbeat-queue.js";

type ReadyOAuth = {
  db: Db;
  operatorId: string;
  company: { id: string };
  agent: { id: string };
  binding: typeof bindings.$inferSelect;
};
type Dispatch = NonNullable<Parameters<typeof requestMusePickup>[4]>["resumeQueuedRunsForAgent"];

export function createMuseTestQueue(db: Db) {
  const deps = createHeartbeatQueueTestDependencies(db);
  deps.getAgent.mockImplementation(async id => (await db.select().from(agents).where(eq(agents.id, id)))[0] ?? null);
  deps.instanceSettings.getExperimental.mockImplementation(() => instanceSettingsService(db).getExperimental());
  deps.getAgentInvokability.mockImplementation(agent => evaluateAgentInvokabilityFromDb(db, agent));
  deps.canStartNewExternalBotWork.mockImplementation((agent, id) => canStartNewExternalBotWork(db, agent, id));
  const queue = createHeartbeatQueue(db, {
    ...deps, budgets: budgetService(db), treeControlSvc: issueTreeControlService(db), issuesSvc: issueService(db),
  });
  const resume: Dispatch = (_companyId, agentId, selected) =>
    queue.startNextQueuedRunForAgent(agentId, false, false, undefined, selected);
  return { queue, resume, execute: deps.executeRun, cancel: deps.cancelRunInternal };
}

export function registerMusePickupCases(oauth: () => Promise<ReadyOAuth>, origin: string) {
  const resource = origin + MUSE_RESOURCE_PATH;

  async function setup(gapMs: number) {
    const { db, operatorId, agent, company, binding } = await oauth();
    const companyId = company.id, agentId = agent.id;
    const scope = { companyId, agentId, operatorId, source: "session" as const };
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: operatorId, membershipRole: "owner", grantedByUserId: operatorId });
    await db.update(companies).set({ defaultResponsibleUserId: operatorId }).where(eq(companies.id, companyId));
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
    const contact = new Date(Date.now() - gapMs);
    await db.update(bindings).set({ clientVersion: MUSE_TASK_ACCESS_CLIENT_VERSION, receiverContactAt: contact })
      .where(eq(bindings.id, binding.id));
    return { db, companyId, agentId, operatorId, scope, binding, contact, ...createMuseTestQueue(db) };
  }

  async function fixture() {
    const { db, companyId, agentId, operatorId, scope, binding, contact, queue, resume, execute, cancel } = await setup(341_000);
    const [project] = await db.insert(projects).values({ companyId, name: "Pickup project" }).returning();
    const [task] = await db.insert(issues).values({
      companyId, projectId: project.id, assigneeAgentId: agentId, responsibleUserId: operatorId,
      createdByUserId: operatorId, title: "Selected task", status: "todo",
    }).returning();
    const issueId = task.id;
    const run = await queue.enqueueWakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId, mutation: "create" }, contextSnapshot: { issueId, source: "issue.create" },
      requestedByActorType: "user", requestedByActorId: operatorId,
    });
    if (!run?.wakeupRequestId) throw new Error("Expected a queued assignment wake");
    const runId = run.id, wakeId = run.wakeupRequestId;
    const target = { issueId, runId };
    const eligibility = () => musePickupEligibility(db, scope, resource, target);
    const pick = async () => {
      const { selection } = await eligibility();
      if (!selection) throw new Error("Expected a verified overdue Muse assignment to be eligible");
      return { ...selection, confirm: true as const };
    };
    const input = await pick();
    const submit = (body = input, dispatch: Dispatch = resume) =>
      requestMusePickup(db, scope, resource, body, { resumeQueuedRunsForAgent: dispatch });
    const receipts = () => db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.runId, runId), eq(activityLog.action, "muse.run_pickup"),
    ));
    const assertParked = async () => {
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId)))
        .toMatchObject([{ id: runId, status: "queued", startedAt: null, wakeupRequestId: wakeId }]);
      expect(await receipts()).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
    };
    await assertParked();
    return { db, companyId, agentId, operatorId, binding, project, issueId, runId, wakeId, eligibility, pick, input,
      submit, resume, execute, receipts, assertParked, contact, target };
  }

  type Fixture = Pick<Awaited<ReturnType<typeof fixture>>, "db" | "companyId" | "issueId" | "operatorId" | "binding">;

  async function changeAccess(f: Fixture, change: "approval" | "owner" | "role" | "configuration permission" | "grant") {
    const { db, companyId, issueId, operatorId, binding } = f;
    if (change === "approval") {
      const [approval] = await db.insert(approvals).values({ companyId, type: "approve_plan", status: "pending", payload: {} }).returning();
      await db.insert(issueApprovals).values({ companyId, issueId, approvalId: approval.id });
    } else if (change === "owner") {
      await db.update(issues).set({ createdByUserId: null }).where(eq(issues.id, issueId));
    } else if (change === "role") {
      await db.update(companyMemberships).set({ membershipRole: "member" }).where(and(
        eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, operatorId),
      ));
    } else if (change === "configuration permission") {
      await db.delete(principalPermissionGrants).where(and(
        eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "user"),
        eq(principalPermissionGrants.principalId, operatorId), eq(principalPermissionGrants.permissionKey, "agents:configure"),
      ));
      invalidatePermissionGrantReadCache(db, { companyId, principalType: "user", principalId: operatorId });
    } else {
      await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, binding.grantId!));
    }
  }

  async function insertHold(db: Db, companyId: string, agentId: string, workerUnknown: boolean) {
    const boundary = { bindingId: randomUUID(), generation: 1, assignmentId: randomUUID(), runId: randomUUID(),
      turnId: randomUUID(), assignmentRevision: 1, stopNonce: randomUUID(), operationBoundary: null };
    await db.insert(externalAgentHolds).values({
      companyId, agentId, provider: "muse", assignmentId: boundary.assignmentId, bindingId: boundary.bindingId,
      bindingGeneration: 1, runId: boundary.runId, stopBoundary: boundary,
      workerUnknown, nativeEffectsUnknown: !workerUnknown,
    });
  }

  async function chatFixture({ rawTrace = false, body = "What was the last decision?" } = {}) {
    const context = await setup(25 * 60_000);
    const { db, operatorId, companyId, agentId, scope, resume } = context;
    if (rawTrace) {
      await db.update(agents).set({ runtimeConfig: { debug: { providerTrace: "raw" } } }).where(eq(agents.id, agentId));
    }
    const sessionId = randomUUID();
    const access = await boardAuthService(db).resolveBoardAccess(operatorId);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: operatorId, companyIds: access.companyIds, memberships: access.memberships,
        source: "session", sessionId, isInstanceAdmin: false };
      next();
    });
    app.use(issueRoutes(db, createStorageService(createLocalDiskStorageProvider(tmpdir()))));
    app.use(museBoardRoutes(db, origin));
    app.use(errorHandler);
    const chat = await request(app).post(`/companies/${companyId}/chats/${agentId}`).send({}).expect(200);
    const issueId: string = chat.body.id;
    const message = await request(app).post(`/issues/${issueId}/comments`).send({ body, clientRequestId: randomUUID() }).expect(201);
    const commentId: string = message.body.id;
    const run = await vi.waitFor(async () => {
      const [row] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId)));
      expect(row?.status).toBe("queued");
      return row!;
    }, { timeout: 4_000 });
    const runId = run.id, wakeId = run.wakeupRequestId!;
    const path = `/companies/${companyId}/agents/${agentId}/muse-binding/pickup`;
    const eligibility = () => request(app).get(path).query({ issueId, runId });
    const { body: preview } = await eligibility().expect("Cache-Control", "no-store").expect(200);
    expect(preview.chatMessage).toBe(body);
    const input = musePickupSchema.parse({ ...preview.selection, confirm: true });
    if (!("kind" in input)) throw new Error("Expected a chat selection");
    expect(input.expectedChat.commentId).toBe(commentId);
    const submit = (selection: MusePickupInput = input, dispatch: Dispatch = resume) =>
      requestMusePickup(db, scope, resource, selection, { resumeQueuedRunsForAgent: dispatch });
    const receipts = () => db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.runId, runId), eq(activityLog.action, "muse.run_pickup"),
    ));
    const attempts = () => db.select().from(budgetRunAttempts).where(eq(budgetRunAttempts.companyId, companyId));
    return { ...context, issueId, runId, wakeId, commentId, input, submit, receipts, attempts, eligibility };
  }

  describe("supervised Muse chat pickup", () => {
    it("offers a single original direct message once and binds retries to the confirmed text and current access", async () => {
      const f = await chatFixture();
      const { db, companyId, runId, input } = f;
      const changed = { ...input, expectedChat: { commentId: f.commentId, digest: "0".repeat(64) } };
      const { kind, expectedChat, ...task } = input;
      expect(musePickupSchema.safeParse({ ...task, kind }).success).toBe(false);
      expect(musePickupSchema.safeParse({ ...task, expectedChat }).success).toBe(false);
      await expect(f.submit(task)).rejects.toMatchObject({ status: 409 });
      await expect(f.submit(changed)).rejects.toMatchObject({ status: 409 });
      await f.queue.startNextQueuedRunForAgent(f.agentId);
      expect(f.execute).not.toHaveBeenCalled();
      await db.insert(budgetPolicies).values({
        companyId, scopeType: "company", scopeId: companyId, metric: "attempted_runs", windowKind: "rolling_72h",
        amount: 1, hardStopEnabled: true,
      });
      const receipt = { runId, status: "submitted" };
      await expect(Promise.all([f.submit(), f.submit()])).resolves.toEqual([receipt, receipt]);
      expect(f.execute).toHaveBeenCalledExactlyOnceWith(runId);
      await expect(f.submit(changed)).rejects.toMatchObject({ status: 409 });
      expect(await f.receipts()).toMatchObject([{ actorId: f.operatorId, entityId: runId }]);
      expect(await f.attempts()).toMatchObject([{ heartbeatRunId: runId, outcome: "admitted" }]);
      expect(await db.select().from(wakes).where(eq(wakes.companyId, companyId)))
        .toMatchObject([{ id: f.wakeId, status: "claimed", runId }]);
      expect(await db.select().from(bindings).where(eq(bindings.id, f.binding.id)))
        .toMatchObject([{ receiverContactAt: f.contact }]);
      await changeAccess(f, "grant");
      await expect(f.submit()).rejects.toMatchObject({ status: expect.toBeOneOf([403, 409]) });
      expect(f.execute).toHaveBeenCalledTimes(1);
    });

    it("offers an ordinary path at the start of a message while refusing a reset", async () => {
      const f = await chatFixture({ body: "/etc/hosts has the wrong entry" });
      await expect(f.submit(f.input, async (...args) => {
        await f.db.update(issueComments).set({ body: "  /new\n" }).where(eq(issueComments.id, f.commentId));
        return f.resume(...args);
      })).rejects.toMatchObject({ status: 409 });
      await f.eligibility().expect(200, { selection: null });
      expect(f.execute).not.toHaveBeenCalled();
    });

    it("accepts the queue's configured raw trace without admitting a different delivery mode", async () => {
      const f = await chatFixture({ rawTrace: true });
      const { db, runId, agentId } = f;
      const [stored] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(stored.contextSnapshot).toMatchObject({ debug: { providerTrace: "raw" },
        providerTraceRequestedBy: `agent:${agentId}:debug-setting`, providerTraceRequestSource: "agent_debug_setting" });
      for (const extra of [{ freshSession: true }, { resumeFromRunId: randomUUID() }, { wakeCommentIds: [f.commentId, randomUUID()] },
        { providerTraceRequestedBy: "another agent" }, { interactionResolution: { id: randomUUID() } }]) {
        await db.update(heartbeatRuns).set({ contextSnapshot: { ...stored.contextSnapshot, ...extra } }).where(eq(heartbeatRuns.id, runId));
        await f.eligibility().expect(200, { selection: null });
      }
      await db.update(heartbeatRuns).set({ contextSnapshot: stored.contextSnapshot }).where(eq(heartbeatRuns.id, runId));
      await expect(f.submit(f.input, async (...args) => {
        await db.update(agents).set({ runtimeConfig: {} }).where(eq(agents.id, agentId));
        return f.resume(...args);
      })).rejects.toMatchObject({ status: 409 });
      expect(f.execute).not.toHaveBeenCalled();
      await db.update(agents).set({ runtimeConfig: { debug: { providerTrace: "raw" } } }).where(eq(agents.id, agentId));
      await expect(f.submit()).resolves.toEqual({ runId, status: "submitted" });
      expect(f.execute).toHaveBeenCalledExactlyOnceWith(runId);
    });

    it.each(["approval", "role", "grant", "configuration permission", "v10", "Stop", "startup fence", "uncertain worker", "edited", "changed text", "other author",
      "attachment", "reset", "earlier pending reset", "new session", "not plain text", "other chat", "retry", "coalesced", "different wake", "another run", "daily cap", "budget"] as const)(
      "keeps a stale chat confirmation parked without spending an attempt (%s)", async change => {
        const f = await chatFixture();
        const { db, companyId, agentId, issueId, commentId, runId, wakeId, binding, operatorId } = f;
        const dispatch: Dispatch = vi.fn(async (...args: Parameters<Dispatch>) => {
          if (change === "approval" || change === "role" || change === "grant" || change === "configuration permission") await changeAccess(f, change);
          if (change === "v10") await db.update(bindings).set({ clientVersion: "10" }).where(eq(bindings.id, binding.id));
          if (change === "Stop") await db.update(heartbeatRuns).set({ resultJson: { operatorInterrupted: true } }).where(eq(heartbeatRuns.id, runId));
          if (change === "startup fence") await db.update(heartbeatRuns).set({ resultJson: { startupCancellation: { state: "requested" } } }).where(eq(heartbeatRuns.id, runId));
          if (change === "retry") await db.update(heartbeatRuns).set({ runnerProfileJson: { externalChatRetry: {} } }).where(eq(heartbeatRuns.id, runId));
          if (change === "uncertain worker") await insertHold(db, companyId, agentId, true);
          if (change === "edited") await db.update(issueComments).set({ updatedAt: new Date() }).where(eq(issueComments.id, commentId));
          if (change === "changed text") await db.update(issueComments).set({ body: "Different" }).where(eq(issueComments.id, commentId));
          if (change === "other author") await db.update(issueComments).set({ authorUserId: randomUUID() }).where(eq(issueComments.id, commentId));
          if (change === "other chat") await db.update(issues).set({ conversationUserId: randomUUID() }).where(eq(issues.id, issueId));
          if (change === "not plain text") await db.update(issueComments).set({ kvLabels: { note: "not text" } }).where(eq(issueComments.id, commentId));
          if (change === "earlier pending reset") {
            const [comment] = await db.select().from(issueComments).where(eq(issueComments.id, commentId));
            const before = new Date(comment.createdAt.getTime() - 1);
            await db.insert(issueComments).values({ companyId, issueId, authorType: "user", authorUserId: operatorId,
              body: "/new", createdAt: before, updatedAt: before });
          }
          if (change === "attachment") {
            const [asset] = await db.insert(assets).values({ companyId, provider: "local", objectKey: randomUUID(),
              contentType: "text/plain", byteSize: 2, sha256: "0".repeat(64) }).returning();
            await db.insert(issueAttachments).values({ companyId, assetId: asset.id, issueId, issueCommentId: commentId });
          }
          if (change === "reset") await db.insert(issueComments).values({ companyId, issueId, authorType: "user", authorUserId: operatorId, body: "/new" });
          if (change === "new session") await db.update(issues).set({ conversationSessionGeneration: 1 }).where(eq(issues.id, issueId));
          if (change === "coalesced") await db.update(wakes).set({ coalescedCount: 1 }).where(eq(wakes.id, wakeId));
          if (change === "different wake") await db.insert(wakes).values({ companyId, agentId, runId, source: "on_demand",
            reason: "issue_commented", status: "coalesced", payload: { issueId, commentId: randomUUID() } });
          if (change === "another run") await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued", invocationSource: "assignment" });
          if (change === "daily cap") await db.update(agents).set({ runtimeConfig: { heartbeat: { maxDailyRuns: 0 } } }).where(eq(agents.id, agentId));
          if (change === "budget") {
            await db.insert(budgetPolicies).values({ companyId, scopeType: "company", scopeId: companyId, windowKind: "lifetime", amount: 1 });
            await db.insert(costEvents).values({ companyId, agentId, issueId, provider: "test", model: "test", costCents: 5, occurredAt: new Date() });
          }
          return f.resume(...args);
        });
        await expect(f.submit(f.input, dispatch)).rejects.toMatchObject({ status: expect.toBeOneOf([403, 409]) });
        expect(dispatch).toHaveBeenCalledTimes(1);
        if (change === "configuration permission") await f.eligibility().expect(403);
        else if (change !== "changed text") await f.eligibility().expect(200, { selection: null });
        expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId))).toMatchObject([{ status: "queued", startedAt: null }]);
        expect(await db.select().from(wakes).where(eq(wakes.id, wakeId))).toMatchObject([{ status: "queued", claimedAt: null }]);
        expect(await f.receipts()).toHaveLength(0);
        expect(await f.attempts()).toHaveLength(0);
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.cancel).not.toHaveBeenCalled();
      },
    );
  });

  describe("supervised Muse pickup", () => {
    it("exposes the exact selection only to the binding owner over a board or tenant session", async () => {
      const { db, companyId, agentId, operatorId, target, input, assertParked } = await fixture();
      const access = await boardAuthService(db).resolveBoardAccess(operatorId);
      const path = `/companies/${companyId}/agents/${agentId}/muse-binding/pickup`;
      const app = express();
      app.use(express.json());
      const actor: Express.Request["actor"] = {
        type: "board", userId: operatorId, companyIds: access.companyIds, memberships: access.memberships,
        source: "session", sessionId: randomUUID(), isInstanceAdmin: false,
      };
      let override: Partial<typeof actor> = {};
      app.use((req, _res, next) => { req.actor = { ...actor, ...override }; next(); });
      app.use(museBoardRoutes(db, origin));
      app.use(errorHandler);
      const { confirm, ...selection } = input;
      expect(confirm).toBe(true);
      for (const source of ["session", "cloud_tenant"] as const) {
        override = { source };
        const response = await request(app).get(path).query(target).expect(200);
        expect(response.body).toEqual({ selection, taskTitle: "Selected task", taskIdentifier: null });
        await request(app).post(path).send({ ...selection, confirm: false }).expect(400);
      }
      for (const denied of [
        { source: "board_key" }, { source: "local_implicit" }, { source: "cloud_tenant", supportSession: true },
        { type: "agent", agentId, companyId, source: "agent_key" }, { companyIds: [] },
        { memberships: [{ companyId, membershipRole: "viewer", status: "active" }] },
      ] satisfies Array<Partial<typeof actor>>) {
        override = denied;
        await request(app).get(path).query(target).expect(403);
        await request(app).post(path).send(input).expect(403);
      }
      override = {};
      await request(app).get(path).query({ ...target, runId: randomUUID() }).expect(200, { selection: null });
      await assertParked();
    });

    it.each(["client", "missing grant", "other resource", "unverified", "contact recovered", "budget", "Stop requested",
      "prior Stop", "prior effects", "extra wake", "claimed wake", "finished wake", "run owner", "context owner",
      "retry", "daily cap", "blocker", "assigned after creation"] as const)(
      "does not offer a stale or ineligible selection (%s)", async change => {
        const f = await fixture();
        const { companyId, agentId, db, binding, runId, issueId, wakeId } = f;
        if (change === "client") await db.update(bindings).set({ clientVersion: "10" }).where(eq(bindings.id, binding.id));
        if (change === "assigned after creation") {
          await db.update(heartbeatRuns).set({ contextSnapshot: sql`${heartbeatRuns.contextSnapshot} || '{"source":"issue.update"}'::jsonb` })
            .where(eq(heartbeatRuns.id, runId));
          await db.update(wakes).set({ payload: sql`${wakes.payload} || '{"mutation":"update"}'::jsonb` }).where(eq(wakes.id, wakeId));
        }
        if (change === "missing grant") await db.update(bindings).set({ grantId: null }).where(eq(bindings.id, binding.id));
        if (change === "other resource") {
          await db.update(mcpOauthGrants).set({ resource: origin + "/api/mcp" }).where(eq(mcpOauthGrants.id, binding.grantId!));
        }
        if (change === "unverified") {
          await db.update(bindings).set({ verifiedReplyAt: null }).where(eq(bindings.id, binding.id));
        }
        if (change === "Stop requested") {
          await db.update(heartbeatRuns).set({ resultJson: { operatorInterrupted: true } }).where(eq(heartbeatRuns.id, runId));
        }
        if (change === "contact recovered") {
          await db.update(bindings).set({ receiverContactAt: new Date() }).where(eq(bindings.id, binding.id));
        }
        if (change === "budget") {
          await db.insert(budgetPolicies).values({ companyId, scopeType: "project", scopeId: f.project.id,
            windowKind: "lifetime", amount: 1 });
          await db.insert(costEvents).values({ companyId, agentId, projectId: f.project.id, issueId,
            provider: "test", model: "test", costCents: 5, occurredAt: new Date() });
        }
        if (change === "prior Stop" || change === "prior effects") await insertHold(db, companyId, agentId, change === "prior Stop");
        if (change === "extra wake") {
          await db.insert(wakes).values({ companyId, agentId, runId, source: "assignment",
            reason: "issue_commented", status: "coalesced", payload: { issueId, commentId: randomUUID() } });
        }
        if (change === "claimed wake") await db.update(wakes).set({ claimedAt: new Date() }).where(eq(wakes.id, wakeId));
        if (change === "finished wake") await db.update(wakes).set({ finishedAt: new Date() }).where(eq(wakes.id, wakeId));
        if (change === "run owner") await db.update(heartbeatRuns).set({ responsibleUserId: randomUUID() }).where(eq(heartbeatRuns.id, runId));
        if (change === "daily cap") await db.update(agents).set({ runtimeConfig: { heartbeat: { maxDailyRuns: 0 } } }).where(eq(agents.id, agentId));
        if (change === "blocker") {
          const [blocker] = await db.insert(issues).values({ companyId, title: "Blocked by this task", status: "todo" }).returning();
          await db.insert(issueRelations).values({ companyId, type: "blocks", issueId: blocker.id, relatedIssueId: issueId });
        }
        if (change === "context owner" || change === "retry") {
          const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          const field = change === "retry" ? "retryOfRunId" : "responsibleUserId";
          await db.update(heartbeatRuns).set({ contextSnapshot: { ...row.contextSnapshot, [field]: randomUUID() } })
            .where(eq(heartbeatRuns.id, runId));
        }
        await expect(f.eligibility()).resolves.toEqual({ selection: null });
        await expect(f.submit()).rejects.toMatchObject({ status: expect.toBeOneOf([403, 409]) });
        await f.assertParked();
      },
    );

    it("reconciles concurrent tenant and board confirmations against one claim", async () => {
      const f = await fixture();
      const tenant = { companyId: f.companyId, agentId: f.agentId, operatorId: f.operatorId, source: "cloud_tenant" as const };
      const receipt = { runId: f.runId, status: "submitted" };
      await expect(Promise.all([
        requestMusePickup(f.db, tenant, resource, f.input, { resumeQueuedRunsForAgent: f.resume }),
        f.submit(),
      ])).resolves.toEqual([receipt, receipt]);
      expect(await f.receipts()).toHaveLength(1);
      expect(f.execute).toHaveBeenCalledExactlyOnceWith(f.runId);
    });

    it("requires a fresh confirmation when a verified binding generation changes", async () => {
      const f = await fixture();
      const generation = f.binding.generation + 1;
      await f.db.update(bindings).set({ generation }).where(eq(bindings.id, f.binding.id));
      await expect(f.submit()).rejects.toMatchObject({ status: 409 });
      expect((await f.pick()).generation).toBe(generation);
      await f.assertParked();
    });

    it.each(["approval", "owner", "role", "configuration permission", "grant"] as const)(
      "rechecks a changed %s in the ordinary locked queue claim", async change => {
        const f = await fixture();
        let dispatches = 0;
        await expect(f.submit(f.input, async (...args) => {
          dispatches++;
          await changeAccess(f, change);
          return f.resume(...args);
        })).rejects.toMatchObject({ status: expect.toBeOneOf([403, 409]) });
        expect(dispatches).toBe(1);
        await f.assertParked();
      },
    );

    it("charges a cap of one only for a fresh confirmed task, leaving a stale claim retryable", async () => {
      const f = await fixture();
      const { db, companyId, issueId, runId } = f;
      await db.insert(budgetPolicies).values({
        companyId, scopeType: "company", scopeId: companyId, metric: "attempted_runs", windowKind: "rolling_72h",
        amount: 1, hardStopEnabled: true,
      });
      const attempts = () => db.select().from(budgetRunAttempts).where(eq(budgetRunAttempts.companyId, companyId));
      await expect(f.submit(f.input, async (...args) => {
        const updatedAt = new Date(Date.parse(f.input.expectedIssueUpdatedAt) + 1);
        await db.update(issues).set({ title: "Revised task", updatedAt }).where(eq(issues.id, issueId));
        return f.resume(...args);
      })).rejects.toMatchObject({ status: 409 });
      await f.assertParked();
      expect(await attempts()).toHaveLength(0);
      const revised = await f.pick();
      expect(revised.expectedIssueUpdatedAt).not.toBe(f.input.expectedIssueUpdatedAt);
      await expect(f.submit(revised)).resolves.toEqual({ runId, status: "submitted" });
      expect(await attempts()).toMatchObject([{ heartbeatRunId: runId, outcome: "admitted" }]);
      expect(f.execute).toHaveBeenCalledExactlyOnceWith(runId);
    });

    it("drops uncommitted intent on restart and reconciles a lost claim reply without re-execution", async () => {
      const f = await fixture();
      const { db, input, runId, agentId, binding } = f;
      await expect(f.submit(input, async () => { throw new Error("Interrupted before claim"); }))
        .rejects.toThrow("Interrupted before claim");
      const restarted = createMuseTestQueue(db);
      await restarted.queue.startNextQueuedRunForAgent(agentId);
      await f.assertParked();
      expect(restarted.execute).not.toHaveBeenCalled();
      await expect(f.submit(input, async (...args) => {
        await restarted.resume(...args);
        throw new Error("Interrupted after commit");
      })).rejects.toThrow("Interrupted after commit");
      expect(restarted.execute).toHaveBeenCalledExactlyOnceWith(runId);
      const replay = createMuseTestQueue(db);
      await expect(f.submit(input, replay.resume)).resolves.toEqual({ runId, status: "submitted" });
      await expect(f.submit({ ...input, expectedRevision: input.expectedRevision + 1 }, replay.resume))
        .rejects.toMatchObject({ status: 409 });
      expect(await f.receipts()).toMatchObject([{ actorId: f.operatorId, entityId: runId }]);
      expect(await db.select().from(wakes).where(eq(wakes.companyId, f.companyId)))
        .toMatchObject([{ id: f.wakeId, status: "claimed", runId }]);
      expect(await db.select().from(bindings).where(eq(bindings.id, binding.id)))
        .toMatchObject([{ receiverContactAt: f.contact }]);
      await changeAccess(f, "role");
      await expect(f.submit(input, replay.resume)).rejects.toMatchObject({ status: expect.toBeOneOf([403, 409]) });
      expect(replay.execute).not.toHaveBeenCalled();
    });
  });
}
