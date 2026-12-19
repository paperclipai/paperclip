import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { agents, authUsers, chatConversations, chatEndpoints, companies, companyMemberships, heartbeatRuns, issueComments, issueInboxArchives, issueLabels, issues, labels, toolApplications, toolConnections } from "@paperclipai/db";
import { INBOX_MINE_ISSUE_STATUS_FILTER, type CompactIssue, type InboxMineSnapshot } from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import * as issueServices from "../services/issues.js";
import * as heartbeatServices from "../services/heartbeat.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

const googleRunIds = vi.hoisted(() => new Set<string>());
vi.mock("../services/tool-access/connections/google-content-retention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/tool-access/connections/google-content-retention.js")>();
  return { ...actual, runsThatUsedGoogleWorkspace: async (_db: unknown, _companyId: string, ids: string[]) => new Set(ids.filter((id) => googleRunIds.has(id))) };
});

describeEmbeddedPostgres("Mine inbox snapshot routes", () => {
  const ctx = useEmbeddedPostgres("inbox-mine-routes-");

  async function seed(name: string) {
    const fixture = await seedCompanyWithBoardAccess(ctx.db, name);
    await ctx.db.insert(authUsers).values({
      id: fixture.userId, name, email: `${fixture.userId}@example.test`,
      emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
    });
    return fixture;
  }

  function appFor(userId: string | null, options: Parameters<typeof issueRoutes>[2] = {}, actor?: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    if (actor) app.use((req, _res, next) => { req.actor = actor; next(); });
    else app.use(actorMiddleware(ctx.db, {
      deploymentMode: "authenticated",
      resolveSession: async () => userId ? {
        session: { id: `session-${userId}`, userId },
        user: { id: userId, name: "Inbox viewer", email: `${userId}@example.test` },
      } : null,
    }));
    app.use("/api", issueRoutes(ctx.db, {} as never, options));
    app.use("/api", agentRoutes(ctx.db));
    app.use(errorHandler);
    return app;
  }

  async function addAgent(companyId: string) {
    const [agent] = await ctx.db.insert(agents).values({
      companyId, name: `Inbox agent ${randomUUID()}`, adapterType: "process", status: "active",
    }).returning();
    return agent!;
  }

  async function addTask(companyId: string, userId: string, values: Partial<typeof issues.$inferInsert> = {}) {
    const [task] = await ctx.db.insert(issues).values({
      companyId, title: "Inbox task", status: "todo", createdByUserId: userId, ...values,
    }).returning();
    return task!;
  }

  const sortedContext = (rows: CompactIssue[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));

  it("returns the legacy authorized index, archived parent captions and canonical rich failure state in one snapshot", async () => {
    const f = await seed("Snapshot equivalence");
    const app = appFor(f.userId);
    const otherUser = `other-${randomUUID()}`;
    const [failedAgent, resolvedAgent, supersededAgent, otherUserAgent] = await Promise.all([
      addAgent(f.companyId), addAgent(f.companyId), addAgent(f.companyId), addAgent(f.companyId),
    ]);
    const indexedParent = await addTask(f.companyId, f.userId, { title: "Indexed parent" });
    const archivedParent = await addTask(f.companyId, f.userId, { title: "Archived parent", status: "done" });
    const failedTask = await addTask(f.companyId, f.userId, { title: "Failed task", status: "blocked", assigneeAgentId: failedAgent.id });
    const resolvedTask = await addTask(f.companyId, f.userId, { title: "Resolved task", status: "done", assigneeAgentId: resolvedAgent.id });
    const supersededTask = await addTask(f.companyId, f.userId, { title: "Superseded failure", assigneeAgentId: supersededAgent.id });
    const otherUserTask = await addTask(f.companyId, otherUser, { title: "Other user failure", status: "blocked", assigneeAgentId: otherUserAgent.id });
    await ctx.db.insert(issueInboxArchives).values({ companyId: f.companyId, issueId: archivedParent.id, userId: f.userId });
    await addTask(f.companyId, f.userId, { parentId: indexedParent.id });
    await addTask(f.companyId, f.userId, { parentId: archivedParent.id });
    await ctx.db.insert(heartbeatRuns).values([
      { companyId: f.companyId, agentId: failedAgent.id, issueId: failedTask.id, status: "failed", responsibleUserId: f.userId, contextSnapshot: { issueId: failedTask.id }, createdAt: new Date("2026-11-01T00:00:01Z") },
      { companyId: f.companyId, agentId: resolvedAgent.id, issueId: resolvedTask.id, status: "failed", responsibleUserId: f.userId, contextSnapshot: { issueId: resolvedTask.id }, createdAt: new Date("2026-11-01T00:00:02Z") },
      { companyId: f.companyId, agentId: supersededAgent.id, issueId: supersededTask.id, status: "failed", responsibleUserId: f.userId, contextSnapshot: { issueId: supersededTask.id }, createdAt: new Date("2026-11-01T00:00:03Z") },
      { companyId: f.companyId, agentId: supersededAgent.id, issueId: supersededTask.id, status: "succeeded", responsibleUserId: f.userId, contextSnapshot: { issueId: supersededTask.id }, createdAt: new Date("2026-11-01T00:00:04Z") },
      { companyId: f.companyId, agentId: otherUserAgent.id, issueId: otherUserTask.id, status: "failed", responsibleUserId: otherUser, contextSnapshot: { issueId: otherUserTask.id }, createdAt: new Date("2026-11-01T00:00:05Z") },
    ]);

    const snapshotResponse = await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200);
    const snapshot = snapshotResponse.body as InboxMineSnapshot;
    const index = await request(app).get(`/api/companies/${f.companyId}/issues`).query({
      touchedByUserId: "me", inboxArchivedByUserId: "me", status: INBOX_MINE_ISSUE_STATUS_FILTER,
      view: "index", sortField: "updated", sortDir: "desc", limit: 100,
      includeRoutineExecutions: true, includeLiveDescendantSummary: true,
    }).expect(200);
    const failures = await request(app).get(`/api/companies/${f.companyId}/heartbeat-runs`)
      .query({ summary: true, latestFailuresOnly: true, limit: 200 }).expect(200);
    const parent = await request(app).get(`/api/companies/${f.companyId}/issues`)
      .query({ view: "index", ids: archivedParent.id, includeRoutineExecutions: true, limit: 100 }).expect(200);
    const failureIds = [failedTask.id, otherUserTask.id, resolvedTask.id].sort();
    const rich = await request(app).get(`/api/companies/${f.companyId}/issues`)
      .query({ view: "rows", ids: failureIds.join(","), includeRoutineExecutions: true, limit: 100 }).expect(200);

    expect(snapshot.companyId).toBe(f.companyId);
    expect(snapshot.userId).toBe(f.userId);
    expect(snapshot.issues).toEqual(index.body);
    expect(snapshot.failureRuns).toEqual(failures.body.filter((run: { agentId: string }) => run.agentId === failedAgent.id));
    expect(sortedContext(snapshot.contextIssues)).toEqual(sortedContext([...parent.body, ...rich.body.filter((row: { id: string }) => row.id !== otherUserTask.id)]));
    expect(snapshot.failureIssueIds).toEqual([failedTask.id, resolvedTask.id].sort());
    expect(snapshot.contextIssues).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: indexedParent.id })]));
    expect(snapshot.contextIssues.find(row => row.id === archivedParent.id)).toMatchObject({ title: "Archived parent", listProjection: "index" });
    expect(snapshot.contextIssues.find(row => row.id === failedTask.id)?.interruption).toMatchObject({ state: "failed", canRetry: true });
    expect(snapshot.contextIssues.find(row => row.id === resolvedTask.id)?.interruption).toMatchObject({ state: "resolved", canRetry: false });
    expect(snapshot.failureRuns.map(run => run.agentId)).not.toContain(supersededAgent.id);
    expect(snapshot.failureRuns.map(run => run.agentId)).not.toContain(resolvedAgent.id);
    expect(snapshot.failureRuns.map(run => run.agentId)).not.toContain(otherUserAgent.id);
    expect(snapshotResponse.headers["cache-control"]).toBe("private, no-store");
    const timingPhases = new Map((snapshotResponse.headers["server-timing"] ?? "").split(", ").map((entry: string) => {
      const match = /^([a-z_]+);dur=(\d+\.\d)$/.exec(entry);
      expect(match, entry).not.toBeNull();
      return [match![1]!, Number(match![2])] as const;
    }));
    for (const phase of [
      "paperclip_inbox", "inbox_access", "inbox_issues", "inbox_parents", "inbox_failures", "inbox_failure_context",
      "inbox_issues_candidates", "inbox_issues_query", "inbox_issues_labels", "inbox_issues_user_stats", "inbox_issues_read_stats",
      "inbox_issues_last_activity", "inbox_issues_archives", "inbox_issues_live_descendants",
    ]) expect(timingPhases.get(phase), phase).toBeGreaterThanOrEqual(0);
    // Attribution: list sub-phases run inside inbox_issues, and every phase inside the request.
    expect(timingPhases.get("inbox_issues")!).toBeGreaterThanOrEqual(timingPhases.get("inbox_issues_candidates")! + timingPhases.get("inbox_issues_query")! - 0.2);
    expect(timingPhases.get("paperclip_inbox")!).toBeGreaterThanOrEqual(timingPhases.get("inbox_issues")! - 0.1);
    expect(snapshot).not.toHaveProperty("failureError");
    expect(snapshot).not.toHaveProperty("contextError");
  });

  it("keeps private and missing task runs locked and excludes another company's data", async () => {
    const f = await seed("Snapshot privacy");
    const foreign = await seed("Foreign snapshot");
    const privateUser = `private-${randomUUID()}`;
    const agent = await addAgent(f.companyId), missingAgent = await addAgent(f.companyId), otherUserAgent = await addAgent(f.companyId);
    const privateId = randomUUID(), missingId = randomUUID();
    const publicTask = await addTask(f.companyId, f.userId, { title: "Visible task" });
    await addTask(f.companyId, privateUser, {
      id: privateId, title: "PRIVATE_TASK_TITLE", visibility: "private", privacyRootIssueId: privateId,
      responsibleUserId: privateUser, assigneeAgentId: agent.id,
    });
    await addTask(foreign.companyId, f.userId, { title: "FOREIGN_TASK_TITLE" });
    const privateRunId = randomUUID(), missingRunId = randomUUID(), otherUserRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      { id: privateRunId, companyId: f.companyId, agentId: agent.id, issueId: privateId, status: "failed", responsibleUserId: f.userId, contextSnapshot: { issueId: privateId, secret: "PRIVATE_RUN_CONTEXT" }, error: "PRIVATE_RUN_ERROR" },
      { id: missingRunId, companyId: f.companyId, agentId: missingAgent.id, status: "failed", responsibleUserId: f.userId, contextSnapshot: { issueId: missingId, secret: "MISSING_RUN_CONTEXT" } },
      { id: otherUserRunId, companyId: f.companyId, agentId: otherUserAgent.id, status: "failed", responsibleUserId: privateUser, contextSnapshot: { issueId: privateId, secret: "OTHER_USER_RUN_CONTEXT" } },
    ]);
    const app = appFor(f.userId);
    const snapshot = (await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200)).body as InboxMineSnapshot;
    expect(snapshot.issues.map(row => row.id)).toEqual([publicTask.id]);
    expect(snapshot.contextIssues).toEqual([]);
    expect(snapshot.failureIssueIds).toEqual([]);
    expect(snapshot.failureRuns).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: privateRunId, redacted: true }),
      expect.objectContaining({ id: missingRunId, redacted: true }),
    ]));
    expect(snapshot.failureRuns.map(run => run.id)).not.toContain(otherUserRunId);
    const serialized = JSON.stringify(snapshot);
    for (const secret of [privateId, missingId, "PRIVATE_TASK_TITLE", "FOREIGN_TASK_TITLE", "PRIVATE_RUN_CONTEXT", "PRIVATE_RUN_ERROR", "MISSING_RUN_CONTEXT", "OTHER_USER_RUN_CONTEXT"]) {
      expect(serialized).not.toContain(secret);
    }
    const legacy = await request(app).get(`/api/companies/${f.companyId}/heartbeat-runs`)
      .query({ summary: true, latestFailuresOnly: true, limit: 200 }).expect(200);
    expect(snapshot.failureRuns).toEqual(legacy.body.filter((run: { id: string }) => run.id !== otherUserRunId));
  });

  it("hides a failed Google run's content from a support session, even while the owner reads the same inbox", async () => {
    const f = await seed("Support inbox");
    const agent = await addAgent(f.companyId);
    const task = await addTask(f.companyId, f.userId, { status: "blocked", assigneeAgentId: agent.id });
    const [run] = await ctx.db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: agent.id, issueId: task.id, status: "failed",
      responsibleUserId: f.userId, contextSnapshot: { issueId: task.id }, error: "Reply to the bank failed" }).returning();
    googleRunIds.add(run!.id);
    const owner = { ...f.actor, source: "cloud_tenant" } as Express.Request["actor"];
    const app = express();
    app.use((req, _res, next) => { req.actor = req.header("x-support") ? { ...owner, supportSession: true } : owner; next(); });
    app.use("/api", issueRoutes(ctx.db, {} as never));
    app.use(errorHandler);
    const read = (support: boolean) => {
      const pending = request(app).get(`/api/companies/${f.companyId}/inbox/mine`);
      return support ? pending.set("x-support", "1") : pending;
    };
    try {
      const [full, shown] = await Promise.all([read(false), read(true)]);
      expect(JSON.stringify(full.body.failureRuns)).toContain("Reply to the bank");
      expect(shown.body.failureRuns).toEqual([expect.objectContaining({ id: run!.id, redacted: true })]);
      expect(JSON.stringify(shown.body.failureRuns)).not.toContain("Reply to the bank");
    } finally { googleRunIds.clear(); }
  });

  it("limits an agent's Mine read to tasks the agent may open", async () => {
    const f = await seed("Agent Mine privacy");
    const owner = `owner-${randomUUID()}`;
    const agent = await addAgent(f.companyId);
    const privateId = randomUUID();
    const visible = await addTask(f.companyId, owner, { title: "OPEN_OWNER_TASK" });
    await addTask(f.companyId, owner, {
      id: privateId, identifier: "AMP-77", title: "PRIVATE_OWNER_TITLE", description: "PRIVATE_OWNER_DESCRIPTION",
      visibility: "private", privacyRootIssueId: privateId, responsibleUserId: owner,
    });
    const app = appFor(null, {}, { type: "agent", agentId: agent.id, companyId: f.companyId, source: "agent_key" });

    await request(app).get(`/api/issues/${privateId}`).expect(404);
    const res = await request(app).get("/api/agents/me/inbox/mine").query({ userId: owner }).expect(200);

    expect((res.body as Array<{ id: string }>).map(row => row.id)).toEqual([visible.id]);
    for (const leaked of [privateId, "AMP-77", "PRIVATE_OWNER_TITLE", "PRIVATE_OWNER_DESCRIPTION"]) {
      expect(JSON.stringify(res.body)).not.toContain(leaked);
    }
  });

  it("keeps an agent's assigned private task in its queue only when its responsible user may open it", async () => {
    const f = await seed("Agent queue privacy");
    const other = `other-${randomUUID()}`;
    const agent = await addAgent(f.companyId);
    const ownId = randomUUID(), otherId = randomUUID();
    await addTask(f.companyId, f.userId, {
      id: ownId, title: "OWN_PRIVATE_TASK", visibility: "private", privacyRootIssueId: ownId,
      responsibleUserId: f.userId, assigneeAgentId: agent.id,
    });
    await addTask(f.companyId, other, {
      id: otherId, title: "OTHER_PRIVATE_TASK", visibility: "private", privacyRootIssueId: otherId,
      responsibleUserId: other, assigneeAgentId: agent.id,
    });
    const app = appFor(null, {}, {
      type: "agent", agentId: agent.id, companyId: f.companyId, source: "agent_key", onBehalfOfUserId: f.userId,
    });

    const queue = await request(app).get("/api/agents/me/inbox-lite").expect(200);
    expect((queue.body as Array<{ id: string }>).map(row => row.id)).toEqual([ownId]);
    const mine = await request(app).get("/api/agents/me/inbox/mine").query({ userId: f.userId }).expect(200);
    expect((mine.body as Array<{ id: string }>).map(row => row.id)).toEqual([ownId]);
    expect(JSON.stringify([queue.body, mine.body])).not.toContain("OTHER_PRIVATE_TASK");
  });

  it("owns the 100-task and 200-run bounds and rejects caller filters or unauthorized identities", async () => {
    const f = await seed("Snapshot bounds");
    const ids = Array.from({ length: 105 }, () => randomUUID());
    await ctx.db.insert(issues).values(ids.map((id, index) => ({
      id, companyId: f.companyId, title: `Bounded task ${index}`, status: "todo", createdByUserId: f.userId,
      createdAt: new Date("2026-10-01T00:00:00Z"),
      updatedAt: new Date(Date.UTC(2026, 10, 1, 0, index)),
    })));
    const runAgents = await ctx.db.insert(agents).values(Array.from({ length: 205 }, (_, index) => ({
      companyId: f.companyId, name: `Bounded run agent ${index}`, adapterType: "process",
    }))).returning();
    await ctx.db.insert(heartbeatRuns).values(runAgents.map((agent, index) => ({
      companyId: f.companyId, agentId: agent.id, status: "failed", responsibleUserId: f.userId,
      createdAt: new Date(Date.UTC(2026, 10, 1, 0, index)),
    })));
    const app = appFor(f.userId);
    const snapshot = (await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200)).body as InboxMineSnapshot;
    expect(snapshot.issues.map(row => row.id)).toEqual([...ids].reverse().slice(0, 100));
    expect(snapshot.failureRuns).toHaveLength(200);
    expect(snapshot.failureRuns.map(run => run.agentId)).not.toContain(runAgents[0]!.id);
    for (const query of [{ limit: 1000 }, { ids: ids[0] }, { userId: "other-user" }, { view: "rows" }]) {
      await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).query(query).expect(400);
    }
    await request(appFor(null)).get(`/api/companies/${f.companyId}/inbox/mine`).expect(403);
    await request(appFor(null, {}, { type: "agent", agentId: runAgents[0]!.id, companyId: f.companyId, source: "agent_key" }))
      .get(`/api/companies/${f.companyId}/inbox/mine`).expect(403);
    await request(appFor(null, {}, { ...f.actor, userId: undefined } as Express.Request["actor"]))
      .get(`/api/companies/${f.companyId}/inbox/mine`).expect(401);
    await ctx.db.update(companyMemberships).set({ status: "archived" }).where(eq(companyMemberships.principalId, f.userId));
    await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(403);
  });

  it("starts a fresh snapshot after archive while an older snapshot is still loading failure context", async () => {
    const f = await seed("Snapshot mutation freshness");
    const task = await addTask(f.companyId, f.userId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let releaseAdmission!: () => void;
    const admissionGate = new Promise<void>(resolve => { releaseAdmission = resolve; });
    let holdNewComputes = false;
    const primaryRead = vi.fn();
    const heldFailureRead = vi.fn();
    const issueFactory = issueServices.issueService;
    const issueSpy = vi.spyOn(issueServices, "issueService").mockImplementation((...args) => {
      const service = issueFactory(...args);
      return { ...service, list: async (...listArgs) => {
        const rows = await service.list(...listArgs);
        if (listArgs[0] === f.companyId && listArgs[1]?.touchedByUserId === f.userId) primaryRead();
        return rows;
      } };
    });
    const heartbeatFactory = heartbeatServices.heartbeatService;
    let firstFailureRead = true;
    const heartbeatSpy = vi.spyOn(heartbeatServices, "heartbeatService").mockImplementation((...args) => {
      const service = heartbeatFactory(...args);
      return { ...service, list: async (...listArgs) => {
        const runs = await service.list(...listArgs);
        if (listArgs[0] === f.companyId && firstFailureRead) {
          firstFailureRead = false;
          heldFailureRead();
          await gate;
        }
        return runs;
      } };
    });
    const started = vi.fn(async () => { if (holdNewComputes) await admissionGate; });
    const pending: Array<Promise<request.Response>> = [];
    try {
      const app = appFor(f.userId, { issueListDiagnostics: { onComputeStart: started } });
      const path = `/api/companies/${f.companyId}/inbox/mine`;
      const original = request(app).get(path).then(response => response);
      pending.push(original);
      await vi.waitFor(() => {
        expect(primaryRead).toHaveBeenCalledTimes(1);
        expect(heldFailureRead).toHaveBeenCalledTimes(1);
      }, { timeout: 5000 });
      await request(app).post(`/api/issues/${task.id}/inbox-archive`).send({}).expect(200);
      const fresh = request(app).get(path).then(response => response);
      pending.push(fresh);
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(2), { timeout: 2000 });
      const afterArchive = await fresh;
      expect(afterArchive.status).toBe(200);
      expect(afterArchive.headers["x-paperclip-request-cache"]).toBe("miss");
      expect(afterArchive.body.issues).toEqual([]);
      // Retiring reuse does not retire the old compute's admission. It still
      // occupies one of the same eight slots until its failure read settles.
      holdNewComputes = true;
      for (let offset = 0; offset < 7; offset += 1) {
        pending.push(request(app).get(`/api/companies/${f.companyId}/issues`)
          .query({ view: "index", offset }).then(response => response));
      }
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(9), { timeout: 5000 });
      await request(app).get(`/api/companies/${f.companyId}/issues`).query({ view: "index", offset: 99 }).expect(429);
      expect(started).toHaveBeenCalledTimes(9);
      release();
      const beforeArchive = await original;
      expect(beforeArchive.body.issues.map((row: CompactIssue) => row.id)).toEqual([task.id]);
      pending.push(request(app).get(`/api/companies/${f.companyId}/issues`)
        .query({ view: "index", offset: 100 }).then(response => response));
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(10), { timeout: 5000 });
      releaseAdmission();
      expect((await Promise.all(pending)).every(response => response.status === 200)).toBe(true);
    } finally {
      release();
      releaseAdmission();
      await Promise.allSettled(pending);
      issueSpy.mockRestore();
      heartbeatSpy.mockRestore();
    }
  });

  it.each([false, true])("retains admission until aborted snapshot work settles (coalesced reader: %s)", async withCoalescedReader => {
    const f = await seed("Snapshot admission");
    await addTask(f.companyId, f.userId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = vi.fn(async () => gate);
    const app = appFor(f.userId, { issueListDiagnostics: { onComputeStart: started } });
    const requests: Array<Promise<{ status: number }>> = [];
    const snapshotPath = `/api/companies/${f.companyId}/inbox/mine`;
    const original = request(app).get(snapshotPath);
    // Retain a rejection handler before aborting the socket.
    const aborted = original.then(() => undefined, () => undefined);
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1), { timeout: 5000 });
      const coalesced = withCoalescedReader ? request(app).get(snapshotPath).then(response => response) : undefined;
      if (coalesced) requests.push(coalesced);
      for (let offset = 0; offset < 7; offset += 1) {
        requests.push(request(app).get(`/api/companies/${f.companyId}/issues`)
          .query({ view: "index", offset }).then(response => response));
      }
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(8), { timeout: 5000 });
      original.abort();
      await aborted;
      const denied = await request(app).get(`/api/companies/${f.companyId}/issues`).query({ view: "index", offset: 99 }).expect(429);
      expect(denied.headers["retry-after"]).toBe("1");
      expect(started).toHaveBeenCalledTimes(8);
      release();
      const responses = await Promise.all(requests);
      expect(responses.every(response => response.status === 200)).toBe(true);
      if (coalesced) {
        const shared = await coalesced as { headers: Record<string, string> };
        expect(shared.headers["x-paperclip-request-cache"]).toBe("coalesced");
        // The coalesced reader reports the shared read's phases, not only its own access check.
        expect(shared.headers["server-timing"]).toMatch(/inbox_issues;dur=/);
        expect(shared.headers["server-timing"]).toMatch(/inbox_issues_query;dur=/);
      }
      // The aborted snapshot can outlive the seven ordinary reads. A coalesced
      // response waits for that compute to settle before we require a fresh one.
      const settled = await request(app).get(snapshotPath).expect(200);
      const fresh = settled.headers["x-paperclip-request-cache"] === "coalesced"
        ? await request(app).get(snapshotPath).expect(200)
        : settled;
      expect(fresh.headers["x-paperclip-request-cache"]).toBe("miss");
      expect(started).toHaveBeenCalledTimes(9);
    } finally {
      release();
      await aborted;
      await Promise.allSettled(requests);
    }
  });

  it("serves the Mine snapshot by case-insensitive company prefix with strict company access enforcement", async () => {
    const f = await seed("Prefix snapshot");
    const foreign = await seed("Foreign prefix snapshot");
    const [companyRow] = await ctx.db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, f.companyId));
    const [foreignRow] = await ctx.db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, foreign.companyId));
    await addTask(f.companyId, f.userId, { title: "Prefix task" });

    const app = appFor(f.userId);
    const byId = await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200);
    const byPrefix = await request(app)
      .get(`/api/companies/by-prefix/${companyRow!.issuePrefix.toLowerCase()}/inbox/mine`)
      .expect(200);
    expect(byPrefix.body).toEqual(byId.body);
    expect(byPrefix.body.companyId).toBe(f.companyId);
    expect(byPrefix.headers["cache-control"]).toBe("private, no-store");

    // Rejects unexpected query parameters just like the ID route.
    await request(app)
      .get(`/api/companies/by-prefix/${companyRow!.issuePrefix}/inbox/mine?limit=10`)
      .expect(400);

    // Unknown or inaccessible company prefixes both return 404 (no prefix enumeration).
    await request(app).get("/api/companies/by-prefix/NO_SUCH_PREFIX/inbox/mine").expect(404);
    await request(app).get(`/api/companies/by-prefix/${foreignRow!.issuePrefix}/inbox/mine`).expect(404);

    // Unauthenticated callers are rejected with 401.
    const anonApp = appFor(null);
    await request(anonApp).get(`/api/companies/by-prefix/${companyRow!.issuePrefix}/inbox/mine`).expect(401);
  });

  it("keeps Mine snapshot SQL count bounded without redundant eligible joins and preserves external conversation state", async () => {
    const f = await seed("Snapshot fast path");
    const app = appFor(f.userId);
    const agent = await addAgent(f.companyId);
    const [label] = await ctx.db.insert(labels).values({
      companyId: f.companyId,
      name: "urgent",
      color: "#ef4444",
    }).returning();
    const archivedParent = await addTask(f.companyId, f.userId, { title: "Archived parent fast path", status: "done" });
    await ctx.db.insert(issueInboxArchives).values({
      companyId: f.companyId,
      issueId: archivedParent.id,
      userId: f.userId,
    });
    const childTask = await addTask(f.companyId, f.userId, {
      title: "Child task fast path",
      parentId: archivedParent.id,
      assigneeAgentId: agent.id,
    });
    await ctx.db.insert(issueLabels).values([
      { companyId: f.companyId, issueId: childTask.id, labelId: label!.id },
      { companyId: f.companyId, issueId: archivedParent.id, labelId: label!.id },
    ]);
    await ctx.db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: archivedParent.id,
      authorUserId: f.userId,
      body: "Parent comment",
    });

    await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200);

    const captured = await captureClientQueries(ctx.db, async () =>
      request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200),
    );
    const snapshot = captured.result.body as InboxMineSnapshot;
    expect(snapshot.issues.map((row) => row.id)).toEqual([childTask.id]);
    expect(snapshot.issues[0]?.labels?.map((row) => row.id)).toEqual([label!.id]);
    expect(snapshot.issues[0]?.externalConversationState).toBeNull();
    expect(snapshot.contextIssues.map((row) => row.id)).toEqual([archivedParent.id]);
    expect(snapshot.contextIssues[0]?.labels?.map((row) => row.id)).toEqual([label!.id]);
    expect(snapshot.contextIssues[0]?.lastActivityAt).toBeTruthy();

    expect(captured.queries.length).toBeLessThanOrEqual(11);
    const candidateQuery = captured.queries.find((q) => q.query.includes("direct_issue_participants"));
    expect(candidateQuery).toBeDefined();
    expect(candidateQuery!.query).not.toContain("LEFT JOIN eligible _pe");
    expect(candidateQuery!.query).not.toContain("comment_candidate_rows");
    expect(candidateQuery!.query).toContain("recent_company_comments_scan");
    const liveDescQuery = captured.queries.find((q) => q.query.includes("live_ancestors"));
    expect(liveDescQuery).toBeDefined();
    expect(liveDescQuery!.query).toContain("unnest(");
    expect(captured.queries.some((q) => q.query.includes("chat_publications"))).toBe(false);

    const slackWaitingTask = await addTask(f.companyId, f.userId, {
      title: "Slack waiting task",
      status: "in_review",
      assigneeAgentId: agent.id,
    });
    const spekoEndpointId = randomUUID();
    const spekoTask = await addTask(f.companyId, f.userId, {
      title: "Speko active task",
      assigneeAgentId: agent.id,
      originId: spekoEndpointId,
    });
    const [appRow] = await ctx.db.insert(toolApplications).values({
      companyId: f.companyId,
      name: "Chat",
      type: "chat",
    }).returning();
    const slackConnId = randomUUID();
    const spekoConnId = randomUUID();
    await ctx.db.insert(toolConnections).values([
      {
        id: slackConnId,
        companyId: f.companyId,
        applicationId: appRow!.id,
        uid: slackConnId,
        name: "Slack",
        transport: "chat_sdk",
        connectionPurpose: "channel",
      },
      {
        id: spekoConnId,
        companyId: f.companyId,
        applicationId: appRow!.id,
        uid: spekoConnId,
        name: "Speko",
        transport: "chat_sdk",
        connectionPurpose: "channel",
      },
    ]);
    const slackEndpointId = randomUUID();
    await ctx.db.insert(chatEndpoints).values([
      {
        id: slackEndpointId,
        companyId: f.companyId,
        connectionId: slackConnId,
        provider: "slack",
        publicId: slackEndpointId,
        assignedAgentId: agent.id,
        status: "active",
      },
      {
        id: spekoEndpointId,
        companyId: f.companyId,
        connectionId: spekoConnId,
        provider: "speko",
        publicId: spekoEndpointId,
        assignedAgentId: agent.id,
        status: "active",
      },
    ]);
    await ctx.db.insert(chatConversations).values([
      {
        companyId: f.companyId,
        endpointId: slackEndpointId,
        externalConversationId: "C123",
        externalThreadId: "1700000000.000100",
        externalLabel: "#inbox-active",
        issueId: childTask.id,
        state: "active",
      },
      {
        companyId: f.companyId,
        endpointId: slackEndpointId,
        externalConversationId: "C123",
        externalThreadId: "1700000000.000200",
        externalLabel: "#inbox-waiting",
        issueId: slackWaitingTask.id,
        state: "waiting",
      },
      {
        companyId: f.companyId,
        endpointId: spekoEndpointId,
        externalConversationId: "SP123",
        externalThreadId: "sp-thread-1",
        externalLabel: "Speko call",
        issueId: spekoTask.id,
        state: "active",
      },
    ]);

    const withConversations = await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200);
    const fullDirect = await request(app).get(`/api/companies/${f.companyId}/issues`).query({
      touchedByUserId: "me", inboxArchivedByUserId: "me", status: INBOX_MINE_ISSUE_STATUS_FILTER,
      sortField: "updated", sortDir: "desc", limit: 100,
      includeRoutineExecutions: true, includeLiveDescendantSummary: true,
    }).expect(200);
    const directStateById = new Map(
      (fullDirect.body as Array<{ id: string; externalConversationState: string | null }>)
        .map((row) => [row.id, row.externalConversationState]),
    );
    const snapshotStateById = new Map(
      (withConversations.body.issues as CompactIssue[])
        .map((row) => [row.id, row.externalConversationState]),
    );
    expect(snapshotStateById).toEqual(directStateById);
    expect(snapshotStateById.get(childTask.id)).toBe("active");
    expect(snapshotStateById.get(slackWaitingTask.id)).toBe("waiting");
    expect(snapshotStateById.get(spekoTask.id)).toBe("active");
  });

  it("preserves read and comment stats when view=index ids contain uppercase UUIDs", async () => {
    const f = await seed("Uppercase ids read state");
    const app = appFor(f.userId);
    const agent = await addAgent(f.companyId);
    const task = await addTask(f.companyId, f.userId, {
      title: "Unread uppercase lookup",
      createdAt: new Date("2026-11-01T00:00:00Z"),
      updatedAt: new Date("2026-11-01T00:00:00Z"),
    });
    await ctx.db.insert(issueComments).values([
      {
        companyId: f.companyId,
        issueId: task.id,
        authorUserId: f.userId,
        body: "User note",
        createdAt: new Date("2026-11-01T00:00:01Z"),
      },
      {
        companyId: f.companyId,
        issueId: task.id,
        authorAgentId: agent.id,
        body: "Agent reply",
        createdAt: new Date("2026-11-01T00:00:05Z"),
      },
    ]);

    const lowerRes = await request(app).get(`/api/companies/${f.companyId}/issues`).query({
      view: "index",
      ids: task.id,
      includeReadState: true,
    }).expect(200);
    const upperRes = await request(app).get(`/api/companies/${f.companyId}/issues`).query({
      view: "index",
      ids: task.id.toUpperCase(),
      includeReadState: true,
    }).expect(200);

    expect(upperRes.body).toEqual(lowerRes.body);
    expect(upperRes.body[0]).toMatchObject({
      id: task.id,
      isUnreadForMe: true,
    });
    expect(upperRes.body[0]?.myLastTouchAt).toBeTruthy();
    expect(upperRes.body[0]?.lastExternalCommentAt).toBeTruthy();
  });

  it("avoids redundant heartbeat_runs redaction re-queries, unreadable failure_context loads, 21-subplan chat_publications on failure rows, and context_snapshot detoasting for modern live descendants", async () => {
    const f = await seed("Snapshot failure and live descendant fast path");
    const app = appFor(f.userId);
    const privateUser = `private-owner-${randomUUID()}`;
    const [visibleFailedAgent, privateFailedAgent, missingFailedAgent, liveChildAgent] = await Promise.all([
      addAgent(f.companyId),
      addAgent(f.companyId),
      addAgent(f.companyId),
      addAgent(f.companyId),
    ]);

    const parentTask = await addTask(f.companyId, f.userId, { title: "Parent with native live child" });
    const nativeLiveChild = await addTask(f.companyId, otherUserIdForLiveChild(f.userId), {
      title: "Queued native child without contextSnapshot issueId",
      parentId: parentTask.id,
      assigneeAgentId: liveChildAgent.id,
    });
    const visibleFailedTask = await addTask(f.companyId, otherUserIdForLiveChild(f.userId), {
      title: "Visible failed task outside primary touched list",
      status: "blocked",
      assigneeAgentId: visibleFailedAgent.id,
    });
    const privateTaskId = randomUUID();
    const missingTaskId = randomUUID();
    await addTask(f.companyId, privateUser, {
      id: privateTaskId,
      title: "Private failed task",
      visibility: "private",
      privacyRootIssueId: privateTaskId,
      responsibleUserId: privateUser,
      assigneeAgentId: privateFailedAgent.id,
    });

    await ctx.db.insert(heartbeatRuns).values([
      {
        companyId: f.companyId,
        agentId: visibleFailedAgent.id,
        issueId: visibleFailedTask.id,
        nativeIssueId: visibleFailedTask.id,
        status: "failed",
        responsibleUserId: f.userId,
        contextSnapshot: { issueId: visibleFailedTask.id },
        error: "Visible failure",
      },
      {
        companyId: f.companyId,
        agentId: privateFailedAgent.id,
        issueId: privateTaskId,
        nativeIssueId: privateTaskId,
        status: "failed",
        responsibleUserId: privateUser,
        contextSnapshot: { issueId: privateTaskId },
        error: "Private failure",
      },
      {
        companyId: f.companyId,
        agentId: missingFailedAgent.id,
        status: "failed",
        contextSnapshot: { issueId: missingTaskId },
        error: "Missing failure",
      },
      {
        companyId: f.companyId,
        agentId: liveChildAgent.id,
        issueId: nativeLiveChild.id,
        nativeIssueId: nativeLiveChild.id,
        status: "queued",
        contextSnapshot: {},
      },
    ]);

    function otherUserIdForLiveChild(viewerId: string) {
      return `other-${viewerId}`;
    }

    // Warm one request first so lazy one-time checks (such as pg_input_is_valid version probe) settle.
    await request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200);

    const captured = await captureClientQueries(ctx.db, async () =>
      request(app).get(`/api/companies/${f.companyId}/inbox/mine`).expect(200),
    );
    const snapshot = captured.result.body as InboxMineSnapshot;

    expect(snapshot.issues.map((row) => row.id)).toEqual([parentTask.id]);
    expect(snapshot.issues[0]?.liveDescendantCount).toBe(1);
    expect(snapshot.issues[0]?.runningDescendantCount).toBe(0);
    expect(snapshot.failureIssueIds).toEqual([visibleFailedTask.id]);
    expect(snapshot.contextIssues.map((row) => row.id)).toEqual([visibleFailedTask.id]);
    expect(snapshot.contextIssues[0]?.interruption).toMatchObject({ state: "failed" });

    // 1. Preloaded secret redactions from heartbeat.list eliminate the standalone
    //    `SELECT ... paperclipSecretRedactions ... FROM heartbeat_runs WHERE id IN (...)` query.
    const standaloneHeartbeatRedactionQueries = captured.queries.filter(
      (q) =>
        q.query.includes("paperclipSecretRedactions") &&
        !q.query.includes("latest_failures") &&
        !q.query.includes("run_usage") &&
        !q.query.includes("requested_interruption_issues"),
    );
    expect(standaloneHeartbeatRedactionQueries).toEqual([]);

    // 2. Unreadable/missing failed-run task IDs must be filtered out before
    //    launching `failure_context` ("rows") queries; `missingTaskId` never
    //    even hits the SQL pushdown `issues` read decision check (only `privateTaskId`
    //    and `visibleFailedTask.id` are checked once in `getHeartbeatRunReadDecisions`).
    const issueRowQueriesWithMissingId = captured.queries.filter((q) =>
      JSON.stringify(q.params).includes(missingTaskId),
    );
    expect(issueRowQueriesWithMissingId).toEqual([]);
    const contextEnrichmentQueriesWithPrivateId = captured.queries.filter(
      (q) =>
        JSON.stringify(q.params).includes(privateTaskId) &&
        (q.query.includes("issue_labels") ||
          q.query.includes("issue_comments") ||
          q.query.includes("issue_inbox_archives")),
    );
    expect(contextEnrichmentQueriesWithPrivateId).toEqual([]);

    // 3. `failure_context` ("rows") uses the fast `hasExternalConversation` EXISTS check,
    //    so `chat_publications` (from the 21-subplan `externalConversationStateSql()`) is never planned.
    expect(captured.queries.some((q) => q.query.includes("chat_publications"))).toBe(false);

    // 4. `liveDescendantCountMapForIssues` prefers scalar `COALESCE(native_issue_id, issue_id, ...)`
    //    before falling back to `context_snapshot ->> 'issueId'`.
    const liveDescQuery = captured.queries.find((q) => q.query.includes("live_ancestors"));
    expect(liveDescQuery).toBeDefined();
    expect(liveDescQuery!.query).toMatch(/COALESCE\(\s*native_issue_id,\s*issue_id,/i);
  });
});
