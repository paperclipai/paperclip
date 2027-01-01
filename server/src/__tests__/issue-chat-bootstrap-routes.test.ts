import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  assets,
  authUsers,
  chatTaskHandoffs,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueDocuments,
  issues,
  issueCommentReactions, issueThreadInteractions,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { activityRoutes } from "../routes/activity.js";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/index.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { activityService } from "../services/activity.js";
import { recordAntigravitySwarmRequest } from "../services/antigravity-swarm.js";
import { createChatBootstrapConcurrencyLimiter } from "../services/issue-chat-bootstrap.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres, type BoardActor } from "./helpers/route-test-harness.js";

// Lets one test mark an interaction as a Google Workspace tool review; every
// other test sees the real lookup.
const googleReviewIds = vi.hoisted(() => new Set<string>());
const googleRunIds = vi.hoisted(() => new Set<string>());
vi.mock("../services/tool-access/connections/google-content-retention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/tool-access/connections/google-content-retention.js")>();
  return {
    ...actual,
    runsThatUsedGoogleWorkspace: async (...args: Parameters<typeof actual.runsThatUsedGoogleWorkspace>) => {
      const found = await actual.runsThatUsedGoogleWorkspace(...args);
      for (const id of args[2]) if (googleRunIds.has(id)) found.add(id);
      return found;
    },
    interactionsCarryingGoogleWorkspaceAction: async (...args: Parameters<typeof actual.interactionsCarryingGoogleWorkspaceAction>) => {
      const found = await actual.interactionsCarryingGoogleWorkspaceAction(...args);
      for (const id of args[2]) if (googleReviewIds.has(id)) found.add(id);
      return found;
    },
  };
});

describeEmbeddedPostgres("task chat bootstrap", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-chat-bootstrap-");
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce"; });
  afterAll(() => {
    if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy;
  });
  // Run decorations (output silence) are relative to now; hold the clock so the
  // single endpoints and the bootstrap see the same instant.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-09T12:00:00.000Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  function app(actor: BoardActor | Express.Request["actor"]) {
    const result = express();
    result.use(express.json());
    result.use((req, _res, next) => { req.actor = actor as Express.Request["actor"]; next(); });
    result.use("/api", issueRoutes(ctx.db, {} as never));
    result.use("/api", activityRoutes(ctx.db));
    result.use("/api", agentRoutes(ctx.db));
    result.use(errorHandler);
    return result;
  }
  const url = (companyId: string) => `/api/companies/${companyId}/issues/chat-bootstrap`;

  let issueCounter = 0;
  /** A task with comments, their input facts, other activity, a running run, an interaction and an attachment. */
  async function seedTask(companyId: string, options: { conversation?: boolean; description?: string | null; userId: string }) {
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: `Agent ${randomUUID().slice(0, 6)}`, role: "engineer", adapterType: "process" }).returning();
    const issueId = randomUUID();
    const runId = randomUUID();
    const number = ++issueCounter;
    const [company] = await ctx.db.execute<{ issue_prefix: string }>(
      `select issue_prefix from companies where id = '${companyId}'` as never,
    ) as unknown as Array<{ issue_prefix: string }>;
    const identifier = `${company!.issue_prefix}-${number}`;
    await ctx.db.insert(issues).values({
      id: issueId, companyId, identifier, issueNumber: number, title: `Task ${number}`,
      description: options.description === undefined ? "Do the thing" : options.description,
      status: "in_progress", assigneeAgentId: agent!.id,
      ...(options.conversation ? { conversationAgentId: agent!.id, conversationUserId: options.userId, conversationState: "waiting" } : {}),
    });
    await ctx.db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: agent!.id, issueId, status: "running", runtimeMode: "native",
      contextSnapshot: { issueId }, startedAt: new Date("2026-11-09T11:59:00.000Z"),
    });
    await ctx.db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const comments = Array.from({ length: 7 }, (_, i) => ({
      id: randomUUID(), companyId, issueId,
      ...(i % 3 === 0
        ? { authorType: "user" as const, authorUserId: options.userId }
        : { authorType: "agent" as const, authorAgentId: agent!.id, createdByRunId: runId }),
      body: `Message ${i}`, createdAt: new Date(Date.UTC(2026, 10, 9, 10, i)),
    }));
    await ctx.db.insert(issueComments).values(comments);
    await ctx.db.insert(activityLog).values([
      ...comments.map((comment) => ({
        companyId, actorType: "user", actorId: options.userId, action: "issue.comment_added",
        entityType: "issue", entityId: issueId, details: { commentId: comment.id }, createdAt: comment.createdAt,
      })),
      { companyId, actorType: "user", actorId: options.userId, action: "issue.updated", entityType: "issue", entityId: issueId, details: { status: "in_progress" } },
    ]);
    await ctx.db.insert(issueThreadInteractions).values({
      companyId, issueId, kind: "ask_user_questions", status: "pending", effectiveResolverPolicy: "human_only",
      sourceRunId: runId,
      payload: { version: 1, questions: [{ id: "q1", prompt: "Ship it?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }] },
    });
    const [asset] = await ctx.db.insert(assets).values({
      companyId, provider: "local_disk", objectKey: `assets/${randomUUID()}`, contentType: "text/plain", byteSize: 5, sha256: "abc", originalFilename: "notes.txt",
    }).returning();
    await ctx.db.insert(issueAttachments).values({ companyId, issueId, assetId: asset!.id, issueCommentId: comments[0]!.id });
    return { issueId, identifier, runId, agentId: agent!.id, commentIds: comments.map((comment) => comment.id) };
  }

  /** The payloads the chat reads today, one request each. */
  async function singleEndpoints(server: express.Express, ref: string) {
    const get = async (path: string) => {
      const res = await request(server).get(path);
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
      return res.body;
    };
    const recentComments = await get(`/api/issues/${ref}/recent-comments`);
    const commentIds = (recentComments.comments as Array<{ id: string }>).map((comment) => comment.id).sort();
    return {
      issue: await get(`/api/issues/${ref}?view=core`),
      recentComments,
      commentInputFacts: await get(`/api/issues/${ref}/activity?view=comment-inputs&commentIds=${commentIds.join(",")}`),
      recentActivity: await get(`/api/issues/${ref}/activity?view=recent`),
      recentRuns: await get(`/api/issues/${ref}/runs?view=recent`),
      interactions: await get(`/api/issues/${ref}/interactions`),
      attachments: await get(`/api/issues/${ref}/attachments`),
      liveRuns: await get(`/api/issues/${ref}/live-runs`),
      activeRun: await get(`/api/issues/${ref}/active-run`),
    };
  }

  it("leaves Google Workspace tool reviews out for a Paperclip support session only", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Bootstrap support");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const [interaction] = await ctx.db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, task.issueId));
    googleReviewIds.add(interaction!.id);
    try {
      const support = app({ ...f.actor, source: "cloud_tenant", supportSession: true } as Express.Request["actor"]);
      const owner = app({ ...f.actor, source: "cloud_tenant" } as Express.Request["actor"]);
      for (const [server, expected] of [[support, 0], [owner, 1]] as const) {
        const batch = await request(server).get(url(f.companyId)).query({ ids: task.issueId });
        expect(batch.status, JSON.stringify(batch.body)).toBe(200);
        expect(batch.body.items[0].interactions).toHaveLength(expected);
        const single = await request(server).get(`/api/issues/${task.issueId}/chat-bootstrap`);
        expect(single.body.interactions).toHaveLength(expected);
        const list = await request(server).get(`/api/issues/${task.issueId}/interactions`);
        expect(list.body).toHaveLength(expected);
      }
    } finally {
      googleReviewIds.clear();
    }
  });

  it("leaves the content of a Google Workspace run out for a Paperclip support session only", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Bootstrap runs");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const other = await seedTask(f.companyId, { userId: f.userId });
    await ctx.db.update(heartbeatRuns).set({ nextAction: "Reply to the bank" }).where(eq(heartbeatRuns.id, task.runId));
    await ctx.db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: task.agentId, agentId: task.agentId, runId: task.runId,
      action: "tool_gateway.call_allowed", entityType: "issue", entityId: task.issueId, details: { argumentsSummary: "Reply to the bank" } });
    googleRunIds.add(task.runId);
    try {
      const support = app({ ...f.actor, source: "cloud_tenant", supportSession: true } as Express.Request["actor"]);
      const owner = app({ ...f.actor, source: "cloud_tenant" } as Express.Request["actor"]);
      for (const [server, hidden] of [[support, true], [owner, false]] as const) {
        const single = await request(server).get(`/api/issues/${task.issueId}/chat-bootstrap`).expect(200);
        // Two tasks use the batched reads.
        const batch = await request(server).get(url(f.companyId)).query({ ids: `${task.issueId},${other.issueId}` }).expect(200);
        for (const body of [single.body, batch.body.items[0]]) for (const field of ["recentRuns", "liveRuns", "activeRun", "recentActivity"]) {
          const text = JSON.stringify(body[field]);
          expect(text, field).toContain(task.runId);
          expect(text.includes("Reply to the bank"), field).toBe(!hidden);
        }
      }
    } finally {
      googleRunIds.clear();
    }
  });

  it("serves each field exactly as its single endpoint does, for an ordinary task and a conversation", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Bootstrap");
    const ordinary = await seedTask(f.companyId, { userId: f.userId, description: null });
    const conversation = await seedTask(f.companyId, { userId: f.userId, conversation: true });
    const server = app(f.actor);

    const res = await request(server).get(url(f.companyId)).query({ ids: `${ordinary.issueId},${conversation.issueId}` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body.items.map((item: { ref: string }) => item.ref)).toEqual([ordinary.issueId, conversation.issueId]);

    for (const [index, task] of [ordinary, conversation].entries()) {
      const item = res.body.items[index];
      const expected = await singleEndpoints(server, task.issueId);
      expect(Object.keys(item).sort()).toEqual(["ref", ...Object.keys(expected)].sort());
      for (const [field, value] of Object.entries(expected)) expect(item[field], field).toEqual(value);
      // The fixture exercises every field, so equality is not vacuous.
      expect(item.recentComments.comments.length).toBeGreaterThan(0);
      expect(item.commentInputFacts.length).toBe(item.recentComments.comments.length);
      expect(item.recentActivity.length).toBeGreaterThan(item.commentInputFacts.length);
      expect(item.recentRuns.map((run: { runId: string }) => run.runId)).toEqual([task.runId]);
      expect(item.interactions).toHaveLength(1);
      expect(item.attachments).toEqual([expect.objectContaining({ contentPath: expect.stringMatching(/^\/api\/attachments\//) })]);
      expect(item.liveRuns.map((run: { id: string }) => run.id)).toEqual([task.runId]);
      expect(item.activeRun).toMatchObject({ id: task.runId, agentId: task.agentId });
    }
    // The two branches of recent comments differ: a conversation keeps a contiguous window.
    expect(res.body.items[1].recentComments.comments).toHaveLength(7);
    expect(res.body.items[1].recentComments.oldestCommentId).toBeDefined();
    expect(res.body.items[0].recentComments).not.toHaveProperty("oldestCommentId");
  });

  it("marks a recorded /swarm request on every path that returns comments to the thread", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Swarm marker");
    const server = app(f.actor);
    for (const conversation of [false, true]) {
      const task = await seedTask(f.companyId, { userId: f.userId, conversation });
      const requested = task.commentIds[6]!;
      await recordAntigravitySwarmRequest(ctx.db, { companyId: f.companyId, issueId: task.issueId, commentId: requested, userId: f.userId });
      const marks = (comments: Array<{ id: string; nativeCommand?: string }>) =>
        comments.filter((comment) => comment.nativeCommand === "swarm").map((comment) => comment.id);

      const list = await request(server).get(`/api/issues/${task.issueId}/comments`).expect(200);
      expect(marks(list.body), "comments").toEqual([requested]);
      const one = await request(server).get(`/api/issues/${task.issueId}/comments/${requested}`).expect(200);
      expect(one.body.nativeCommand, "comment").toBe("swarm");
      const recent = await request(server).get(`/api/issues/${task.issueId}/recent-comments`).expect(200);
      expect(marks(recent.body.comments), "recent-comments").toEqual([requested]);
      const single = await request(server).get(`/api/issues/${task.issueId}/chat-bootstrap`).expect(200);
      expect(marks(single.body.recentComments.comments), "chat-bootstrap").toEqual([requested]);
      const batch = await request(server).get(url(f.companyId)).query({ ids: task.issueId }).expect(200);
      expect(marks(batch.body.items[0].recentComments.comments), "batch chat-bootstrap").toEqual([requested]);
    }
  });

  it("carries the reactions of a message in every read that opens a chat", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Reactions");
    const task = await seedTask(f.companyId, { userId: f.userId, conversation: true });
    const commentId = task.commentIds[0]!;
    await ctx.db.insert(issueCommentReactions).values({ companyId: f.companyId, issueId: task.issueId, commentId, emoji: "👀", userId: f.userId });
    const emojis = (comments: Array<{ id: string; reactions?: Array<{ emoji: string }> }>) =>
      comments.flatMap((comment) => (comment.reactions ?? []).map(({ emoji }) => `${comment.id} ${emoji}`));
    const server = app(f.actor);
    const get = async (path: string) => (await request(server).get(`/api/issues/${task.issueId}/${path}`).expect(200)).body;
    expect(emojis(await get("comments"))).toEqual([`${commentId} 👀`]);
    expect(emojis((await get("recent-comments")).comments)).toEqual([`${commentId} 👀`]);
    expect(emojis((await get("chat-bootstrap")).recentComments.comments)).toEqual([`${commentId} 👀`]);
  });

  it("follows request order with mixed UUIDs and identifiers, and reads a task named twice once per ref", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Order");
    const a = await seedTask(f.companyId, { userId: f.userId });
    const b = await seedTask(f.companyId, { userId: f.userId });
    const ids = [b.identifier.toLowerCase(), a.issueId.toUpperCase(), b.issueId, ` ${b.identifier} `];
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: ids.join(",") }).expect(200);
    // Normalized and deduplicated by the contract; the same task under two refs is returned for each ref.
    expect(res.body.items.map((item: { ref: string; issue: { id: string } }) => [item.ref, item.issue.id])).toEqual([
      [b.identifier, b.issueId], [a.issueId, a.issueId], [b.issueId, b.issueId],
    ]);
    expect(res.body.items[0].issue).toEqual(res.body.items[2].issue);
  });

  it("omits foreign, private, missing and unknown tasks and never discloses their data", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Visible");
    const foreign = await seedCompanyWithBoardAccess(ctx.db, "Foreign");
    const visible = await seedTask(f.companyId, { userId: f.userId });
    const foreignTask = await seedTask(foreign.companyId, { userId: foreign.userId });
    const privateTask = await seedTask(f.companyId, { userId: "someone-else" });
    await ctx.db.update(issues).set({
      visibility: "private", privacyRootIssueId: privateTask.issueId, responsibleUserId: "someone-else", createdByUserId: "someone-else",
    }).where(eq(issues.id, privateTask.issueId));

    const ids = [privateTask.issueId, foreignTask.issueId, foreignTask.identifier, visible.issueId, randomUUID(), "NOPE-999"];
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: ids.join(",") }).expect(200);
    expect(res.body.items.map((item: { ref: string }) => item.ref)).toEqual([visible.issueId]);
    const body = JSON.stringify(res.body);
    for (const hidden of [privateTask, foreignTask]) {
      expect(body).not.toContain(hidden.issueId);
      expect(body).not.toContain(hidden.runId);
      for (const commentId of hidden.commentIds) expect(body).not.toContain(commentId);
    }
    // A private task is denied by the read policy on its single endpoint too.
    await request(app(f.actor)).get(`/api/issues/${privateTask.issueId}/recent-comments`).expect(404);
    // Another company's bootstrap is out of reach.
    await request(app(f.actor)).get(url(foreign.companyId)).query({ ids: foreignTask.issueId }).expect(403);
  });

  it("serves one task by UUID or identifier as exactly the batch item, never as a 304", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Single");
    const ordinary = await seedTask(f.companyId, { userId: f.userId });
    const conversation = await seedTask(f.companyId, { userId: f.userId, conversation: true });
    const server = app(f.actor);
    for (const task of [ordinary, conversation]) {
      const batch = await request(server).get(url(f.companyId)).query({ ids: `${task.issueId},${task.identifier}` }).expect(200);
      const byUuid = await request(server).get(`/api/issues/${task.issueId.toUpperCase()}/chat-bootstrap`).expect(200);
      expect(byUuid.headers["cache-control"]).toBe("private, no-store");
      // Not the issue-detail ETag middleware (which would set `must-revalidate`); a fetch without validators is a 200.
      expect(byUuid.body).toEqual(batch.body.items[0]);
      expect(byUuid.body.ref).toBe(task.issueId);
      const byIdentifier = await request(server).get(`/api/issues/${task.identifier.toLowerCase()}/chat-bootstrap`).expect(200);
      expect(byIdentifier.body).toEqual(batch.body.items[1]);
      expect(byIdentifier.body.ref).toBe(task.identifier);
      // And each field is the single endpoint's payload.
      const expected = await singleEndpoints(server, task.issueId);
      for (const [field, value] of Object.entries(expected)) expect(byUuid.body[field], field).toEqual(value);
    }
  });

  it("returns 404 for a missing, private or other-company task through the single-task route", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Single404");
    const foreign = await seedCompanyWithBoardAccess(ctx.db, "Single404 foreign");
    const foreignTask = await seedTask(foreign.companyId, { userId: foreign.userId });
    const privateTask = await seedTask(f.companyId, { userId: "someone-else" });
    await ctx.db.update(issues).set({
      visibility: "private", privacyRootIssueId: privateTask.issueId, responsibleUserId: "someone-else", createdByUserId: "someone-else",
    }).where(eq(issues.id, privateTask.issueId));
    const server = app(f.actor);
    for (const ref of [privateTask.issueId, privateTask.identifier, foreignTask.issueId, foreignTask.identifier, randomUUID(), "NOPE-999", "not a ref"]) {
      const res = await request(server).get(`/api/issues/${encodeURIComponent(ref)}/chat-bootstrap`);
      expect(res.status, ref).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain("Task ");
    }
  });

  it.each([
    "", "?ids=", "?ids=,", "?ids=nope", "?ids=not-a-uuid-or-identifier!", "?ids[]=x", "?ids[x]=x",
    `?ids=${randomUUID()}&extra=1`, `?ids=${randomUUID()}&ids=${randomUUID()}`,
    `?ids=${Array.from({ length: 11 }, () => randomUUID()).join(",")}`,
  ])("rejects invalid query %s", async (query) => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Invalid");
    await request(app(f.actor)).get(url(f.companyId) + query).expect(400);
  });

  it("rejects task-bridge keys and serves ordinary same-company agents", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Bridge");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const actor: Express.Request["actor"] = { type: "agent", agentId: task.agentId, companyId: f.companyId, source: "agent_key" };
    const res = await request(app(actor)).get(url(f.companyId)).query({ ids: task.issueId }).expect(200);
    expect(res.body.items).toHaveLength(1);
    await request(app({ ...actor, keyScope: { kind: "task_bridge", issueId: task.issueId } } as Express.Request["actor"]))
      .get(url(f.companyId)).query({ ids: task.issueId }).expect(403);
  });

  it("is read-only and bounds the database work for ten tasks", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Cost");
    const tasks = [];
    for (let i = 0; i < 10; i++) tasks.push(await seedTask(f.companyId, { userId: f.userId, conversation: i % 2 === 0 }));
    const server = app(f.actor);
    const activityBefore = await ctx.db.select({ id: activityLog.id }).from(activityLog).where(eq(activityLog.companyId, f.companyId));
    const commentsBefore = await ctx.db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.companyId, f.companyId));

    const statements: string[] = [];
    const client = ctx.db.$client as unknown as { options: { debug?: unknown } };
    const previousDebug = client.options.debug;
    client.options.debug = (_connection: number, query: string) => { statements.push(query); };
    const started = performance.now();
    let res;
    try {
      res = await request(server).get(url(f.companyId)).query({ ids: tasks.map((task) => task.issueId).join(",") });
    } finally {
      client.options.debug = previousDebug;
    }
    const elapsedMs = performance.now() - started;
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(10);
    // Reported for the PR; the bound guards against an accidental N+1 inside a task.
    process.stdout.write(`${JSON.stringify({ chatBootstrap: { tasks: 10, statements: statements.length, perTask: statements.length / 10, elapsedMs: Math.round(elapsedMs) } })}\n`);
    if (process.env.CHAT_BOOTSTRAP_DUMP) {
      const counts = new Map<string, number>();
      for (const statement of statements) {
        const key = statement.replace(/\s+/g, " ").slice(0, 140);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      process.stdout.write(`${JSON.stringify([...counts].sort((a, b) => b[1] - a[1]), null, 1)}\n`);
    }
    const statementShapeCounts = new Map<string, number>();
    for (const statement of statements) {
      const key = statement.replace(/\s+/g, " ").slice(0, 140);
      statementShapeCounts.set(key, (statementShapeCounts.get(key) ?? 0) + 1);
    }
    expect(statements.length / 10).toBeLessThanOrEqual(3);
    expect(Math.max(...statementShapeCounts.values())).toBeLessThanOrEqual(2);
    expect(statements.filter((statement) => /\bfrom "issue_comments"/i.test(statement)).length).toBeLessThanOrEqual(2);
    expect(statements.filter((statement) => /\bfrom "instance_settings"/i.test(statement)).length).toBeLessThanOrEqual(1);
    expect(statements.some((statement) => /\bcost_events\b/i.test(statement))).toBe(false);
    expect(statements.some((statement) => /^\s*(insert|update|delete)\b/i.test(statement))).toBe(false);

    expect(await ctx.db.select({ id: activityLog.id }).from(activityLog).where(eq(activityLog.companyId, f.companyId))).toHaveLength(activityBefore.length);
    expect(await ctx.db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.companyId, f.companyId))).toHaveLength(commentsBefore.length);
  });

  it("does not start the run liveness backfill for finished runs", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Backfill");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const [run] = await ctx.db.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(eq(heartbeatRuns.issueId, task.issueId));
    // A finished run without a liveness state is what `/runs` backfills in the background.
    const finishedRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({
      id: finishedRunId, companyId: f.companyId, agentId: run!.agentId, issueId: task.issueId, status: "succeeded", runtimeMode: "native",
      contextSnapshot: { issueId: task.issueId }, startedAt: new Date("2026-11-09T11:00:00.000Z"), finishedAt: new Date("2026-11-09T11:05:00.000Z"),
    });
    const server = app(f.actor);

    expect((await request(server).get(url(f.companyId)).query({ ids: task.issueId })).status).toBe(200);
    expect((await request(server).get(`/api/issues/${task.issueId}/chat-bootstrap`)).status).toBe(200);
    // `view=recent` on `/runs` also skips background liveness backfill writes.
    expect((await request(server).get(`/api/issues/${task.issueId}/runs`).query({ view: "recent" })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const [after] = await ctx.db.select({ livenessState: heartbeatRuns.livenessState }).from(heartbeatRuns).where(eq(heartbeatRuns.id, finishedRunId));
    expect(after!.livenessState).toBeNull();

    // Control: the full `/runs` read still schedules the backfill.
    expect((await request(server).get(`/api/issues/${task.issueId}/runs`)).status).toBe(200);
    await expect.poll(async () => {
      const [row] = await ctx.db.select({ livenessState: heartbeatRuns.livenessState }).from(heartbeatRuns).where(eq(heartbeatRuns.id, finishedRunId));
      return row!.livenessState;
    }, { timeout: 5_000 }).not.toBeNull();
  });

  it("resolves identifier-based GET /issues/:identifier once without re-reading issues", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "IdentifierMemo");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const server = app(f.actor);

    const byUuid = await request(server).get(`/api/issues/${task.issueId}`).expect(200);

    const statements: string[] = [];
    const client = ctx.db.$client as unknown as { options: { debug?: unknown } };
    const previousDebug = client.options.debug;
    client.options.debug = (_connection: number, query: string) => { statements.push(query); };
    let byIdentifier;
    try {
      byIdentifier = await request(server).get(`/api/issues/${task.identifier}`).expect(200);
    } finally {
      client.options.debug = previousDebug;
    }

    expect(byIdentifier.body).toEqual(byUuid.body);
    // `router.param("id")` seeds the per-request issue memo under the resolved
    // UUID, so the route handler does not query `issues` by id a second time.
    const primaryIssueLookups = statements.filter((statement) =>
      /^select\s+"id",\s+"company_id",\s+"conversation_agent_id"/i.test(statement.trim()) &&
      /from\s+"issues"\s+where\s+"issues"\."(id|identifier)"\s*=/i.test(statement),
    );
    expect(primaryIssueLookups).toHaveLength(1);
    expect(primaryIssueLookups[0]).toMatch(/"issues"\."identifier"\s*=/i);
  });

  it("returns exact bounded recent-comment slices for ordinary and conversation tasks", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "RecentWindowOracle");
    const server = app(f.actor);
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId: f.companyId, name: "Oracle Agent", role: "engineer", adapterType: "process" })
      .returning();

    // Ordinary task with empty description: should return first human instruction,
    // latest human comment, and 4 newest comments deduplicated, with hasMore = true.
    const ordinaryId = randomUUID();
    await ctx.db.insert(issues).values({
      id: ordinaryId,
      companyId: f.companyId,
      issueNumber: 901,
      identifier: "ORA-901",
      title: "Ordinary oracle",
      description: null,
      status: "in_progress",
      assigneeAgentId: agent!.id,
      responsibleUserId: f.userId,
      createdByUserId: f.userId,
    });
    const ordinarySpec = [
      { body: "first-user", user: true },
      { body: "old-agent-1", user: false },
      { body: "latest-user", user: true },
      { body: "old-agent-2", user: false },
      { body: "recent-4", user: false },
      { body: "recent-3", user: false },
      { body: "recent-2", user: false },
      { body: "recent-1", user: false },
    ];
    const ordinaryCommentIds: string[] = [];
    for (let i = 0; i < ordinarySpec.length; i++) {
      const id = randomUUID();
      ordinaryCommentIds.push(id);
      await ctx.db.insert(issueComments).values({
        id,
        companyId: f.companyId,
        issueId: ordinaryId,
        authorType: ordinarySpec[i]!.user ? "user" : "agent",
        authorUserId: ordinarySpec[i]!.user ? f.userId : null,
        authorAgentId: ordinarySpec[i]!.user ? null : agent!.id,
        body: ordinarySpec[i]!.body,
        createdAt: new Date(Date.parse("2026-11-09T10:00:00.000Z") + i * 60_000),
      });
    }

    const ordinaryRes = await request(server).get(`/api/issues/${ordinaryId}/recent-comments`).expect(200);
    expect(ordinaryRes.body.hasMore).toBe(true);
    expect(ordinaryRes.body.latestCommentId).toBe(ordinaryCommentIds[7]);
    expect(ordinaryRes.body.comments.map((c: { body: string }) => c.body)).toEqual([
      "first-user",
      "latest-user",
      "recent-1",
      "recent-2",
      "recent-3",
      "recent-4",
    ]);

    // Conversation task with 22 comments: should return the 20 newest in desc order with hasMore = true.
    const conversationId = randomUUID();
    await ctx.db.insert(issues).values({
      id: conversationId,
      companyId: f.companyId,
      issueNumber: 902,
      identifier: "ORA-902",
      title: "Conversation oracle",
      description: "Chat",
      status: "in_progress",
      assigneeAgentId: agent!.id,
      conversationAgentId: agent!.id,
      conversationUserId: f.userId,
      conversationState: "waiting",
      responsibleUserId: f.userId,
      createdByUserId: f.userId,
    });
    const convCommentIds: string[] = [];
    for (let i = 0; i < 22; i++) {
      const id = randomUUID();
      convCommentIds.push(id);
      await ctx.db.insert(issueComments).values({
        id,
        companyId: f.companyId,
        issueId: conversationId,
        authorType: i % 2 === 0 ? "user" : "agent",
        authorUserId: i % 2 === 0 ? f.userId : null,
        authorAgentId: i % 2 === 0 ? null : agent!.id,
        body: i === 0 ? "/new" : `conv-${i}`,
        conversationSessionGeneration: i === 0 ? 1 : null,
        createdAt: new Date(Date.parse("2026-11-09T10:00:00.000Z") + i * 60_000),
      });
    }

    await ctx.db.update(issues).set({ conversationBoundaryCommentId: convCommentIds[0], conversationSessionGeneration: 1 })
      .where(eq(issues.id, conversationId));
    const convRes = await request(server).get(`/api/issues/${conversationId}/recent-comments`).expect(200);
    expect(convRes.body.conversationBoundaryCommentId).toBe(convCommentIds[0]);
    const single = await request(server).get(`/api/issues/${conversationId}/chat-bootstrap`).expect(200);
    const batch = await request(server).get(url(f.companyId)).query({ ids: [ordinaryId, conversationId].join(",") }).expect(200);
    expect(single.body.recentComments).toEqual(convRes.body);
    expect(batch.body.items[1].recentComments).toEqual(convRes.body);
    expect(convRes.body.hasMore).toBe(true);
    expect(convRes.body.comments).toHaveLength(20);
    expect(convRes.body.latestCommentId).toBe(convCommentIds[21]);
    expect(convRes.body.oldestCommentId).toBe(convCommentIds[2]);
    expect(convRes.body.comments[0].body).toBe("conv-21");
    expect(convRes.body.comments[19].body).toBe("conv-2");

    const second = randomUUID();
    await ctx.db.insert(issueComments).values(Array.from({ length: 60 }, (_, i) => ({
      id: i === 59 ? second : randomUUID(), companyId: f.companyId, issueId: conversationId,
      authorType: "user" as const, authorUserId: f.userId, body: i === 59 ? "/new" : "Queued",
      conversationSessionGeneration: i === 59 ? 2 : null,
      createdAt: new Date(Date.parse("2026-11-09T11:00:00.000Z") + i * 1000),
    })));
    const prior = await request(server).get(`/api/issues/${conversationId}/comments`)
      .query({ view: "session_starts", order: "desc", after: second, limit: 1 }).expect(200);
    expect(prior.body.map((row: { id: string }) => row.id)).toEqual([convCommentIds[0]]);
    const other = await request(server).get(`/api/issues/${ordinaryId}/comments`)
      .query({ view: "session_starts", after: second }).expect(200);
    expect(other.body).toEqual([]);
  });

  it("includes project.created and company.skill_created sourceIssueId rows in bounded activity UNION ALL", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "ActivityUnion");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const projectActivityId = randomUUID();
    const skillActivityId = randomUUID();
    await ctx.db.insert(activityLog).values([
      {
        id: projectActivityId,
        companyId: f.companyId,
        actorType: "user",
        actorId: f.userId,
        action: "project.created",
        entityType: "project",
        entityId: randomUUID(),
        details: { sourceIssueId: task.issueId },
        createdAt: new Date("2099-01-01T00:01:00.000Z"),
      },
      {
        id: skillActivityId,
        companyId: f.companyId,
        actorType: "user",
        actorId: f.userId,
        action: "company.skill_created",
        entityType: "company_skill",
        entityId: randomUUID(),
        details: { sourceIssueId: task.issueId },
        createdAt: new Date("2099-01-01T00:02:00.000Z"),
      },
    ]);

    const server = app(f.actor);
    const bounded = await request(server).get(`/api/issues/${task.issueId}/activity`).query({ limit: 10 }).expect(200);
    const bootstrap = await request(server).get(`/api/issues/${task.issueId}/chat-bootstrap`).expect(200);
    const boundedIds = bounded.body.map((row: { id: string }) => row.id);
    expect(boundedIds.slice(0, 2)).toEqual([skillActivityId, projectActivityId]);
    expect(bootstrap.body.recentActivity.map((row: { id: string }) => row.id)).toEqual(boundedIds);
  });

  it("matches /active-run on presenceForIssue fallback branches (queued without executionRunId and legacy null issueId)", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "PresenceFallback");
    const server = app(f.actor);

    // Case A: in_progress issue with executionRunId = null and a queued run for assignee.
    const [agentA] = await ctx.db
      .insert(agents)
      .values({ companyId: f.companyId, name: "Fallback Agent A", role: "engineer", adapterType: "process" })
      .returning();
    const issueA = randomUUID();
    const queuedRunId = randomUUID();
    await ctx.db.insert(issues).values({
      id: issueA,
      companyId: f.companyId,
      issueNumber: 910,
      identifier: "FBK-910",
      title: "Queued without executionRunId",
      description: "Test",
      status: "in_progress",
      assigneeAgentId: agentA!.id,
      executionRunId: null,
      responsibleUserId: f.userId,
      createdByUserId: f.userId,
    });
    await ctx.db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId: f.companyId,
      agentId: agentA!.id,
      issueId: issueA,
      status: "queued",
      runtimeMode: "native",
      contextSnapshot: { issueId: issueA },
      createdAt: new Date("2026-11-09T11:55:00.000Z"),
    });
    const activeA = await request(server).get(`/api/issues/${issueA}/active-run`).expect(200);
    const bootstrapA = await request(server).get(`/api/issues/${issueA}/chat-bootstrap`).expect(200);
    expect(bootstrapA.body.activeRun).toEqual(activeA.body);

    // Case B: in_progress issue with executionRunId pointing to a legacy running run whose issue_id is null.
    const [agentB] = await ctx.db
      .insert(agents)
      .values({ companyId: f.companyId, name: "Fallback Agent B", role: "engineer", adapterType: "process" })
      .returning();
    const issueB = randomUUID();
    const legacyRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({
      id: legacyRunId,
      companyId: f.companyId,
      agentId: agentB!.id,
      issueId: null,
      status: "running",
      runtimeMode: "native",
      contextSnapshot: { issueId: issueB },
      startedAt: new Date("2026-11-09T11:56:00.000Z"),
    });
    await ctx.db.insert(issues).values({
      id: issueB,
      companyId: f.companyId,
      issueNumber: 911,
      identifier: "FBK-911",
      title: "Legacy run without issue_id column",
      description: "Test",
      status: "in_progress",
      assigneeAgentId: agentB!.id,
      executionRunId: legacyRunId,
      responsibleUserId: f.userId,
      createdByUserId: f.userId,
    });
    const activeB = await request(server).get(`/api/issues/${issueB}/active-run`).expect(200);
    const bootstrapB = await request(server).get(`/api/issues/${issueB}/chat-bootstrap`).expect(200);
    expect(bootstrapB.body.activeRun).toEqual(activeB.body);
  });

  it("returns the non-deleted comment count only on requested core and full reads", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "CommentCount");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const server = app(f.actor);
    const path = `/api/issues/${task.identifier}`;
    const read = async (query: Record<string, string>) => (await request(server).get(path).query(query).expect(200)).body;
    const views: Record<string, string>[] = [{}, { view: "core" }];
    for (const query of views) {
      expect(await read(query)).not.toHaveProperty("commentCount");
      expect((await read({ ...query, includeCommentCount: "true" })).commentCount).toBe(task.commentIds.length);
    }
    await ctx.db.update(issueComments).set({ deletedAt: new Date() }).where(eq(issueComments.issueId, task.issueId));
    expect((await read({ includeCommentCount: "true" })).commentCount).toBe(0);
  });

  it("names the answered question as the input of a live answer run on every live-run read", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "AnswerRun");
    const task = await seedTask(f.companyId, { userId: f.userId });
    const interactionId = randomUUID();
    const wakeCommentId = task.commentIds[0]!;
    await ctx.db.update(heartbeatRuns).set({
      contextSnapshot: { issueId: task.issueId, wakeReason: "issue_commented", interactionId, commentId: wakeCommentId, wakeCommentId },
    }).where(eq(heartbeatRuns.id, task.runId));
    const server = app(f.actor);
    const read = async (path: string) => (await request(server).get(path).expect(200)).body;
    const single = await read(`/api/issues/${task.issueId}/chat-bootstrap`);
    const batch = await read(`/api/companies/${f.companyId}/issues/chat-bootstrap?ids=${task.identifier}`);
    const runs = [
      single.activeRun, single.liveRuns[0], batch.items[0].activeRun, batch.items[0].liveRuns[0],
      await read(`/api/issues/${task.issueId}/active-run`),
      (await read(`/api/issues/${task.issueId}/live-runs`))[0],
    ];
    for (const run of runs) {
      expect(run).toMatchObject({ id: task.runId, contextWakeCommentId: wakeCommentId, triggeringChatInputId: interactionId });
    }
  });

  it("scopes work-product, document, attachment, and run exhaustion queries by company_id and batches shared chat-bootstrap tables", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "ScopedReads");
    const foreign = await seedCompanyWithBoardAccess(ctx.db, "ForeignScoped");
    const tasks = [
      await seedTask(f.companyId, { userId: f.userId }),
      await seedTask(f.companyId, { userId: f.userId }),
      await seedTask(f.companyId, { userId: f.userId }),
    ];
    const foreignTask = await seedTask(foreign.companyId, { userId: foreign.userId });
    const server = app(f.actor);

    const recordStatements = async <T>(work: () => Promise<T>) => {
      const statements: string[] = [];
      const client = ctx.db.$client as unknown as { options: { debug?: ((conn: number, query: string) => void) | boolean } };
      const previousDebug = client.options.debug;
      client.options.debug = (_conn, query) => { statements.push(query); };
      try {
        return { result: await work(), statements };
      } finally {
        client.options.debug = previousDebug;
      }
    };

    // 1. Single-issue endpoints must scope issue_work_products, issue_documents, issue_attachments,
    //    and heartbeat_run_events (retry exhaustion) by company_id so composite indexes are used.
    //    Non-failed runs skip the exhaustion query completely; a failed run triggers the company-scoped lookup.
    const singleHealthy = await recordStatements(async () => {
      await request(server).get(`/api/issues/${tasks[0]!.identifier}?view=core`).expect(200);
      await request(server).get(`/api/issues/${tasks[0]!.identifier}/work-products`).expect(200);
      await request(server).get(`/api/issues/${tasks[0]!.identifier}/attachments`).expect(200);
      await request(server).get(`/api/issues/${tasks[0]!.identifier}/runs?view=recent`).expect(200);
    });
    const workProductReads = singleHealthy.statements.filter((s) => /from "issue_work_products"/i.test(s));
    const documentReads = singleHealthy.statements.filter((s) => /from "issue_documents"/i.test(s));
    const attachmentReads = singleHealthy.statements.filter((s) => /from "issue_attachments"/i.test(s));
    const healthyExhaustionReads = singleHealthy.statements.filter((s) => /from "heartbeat_run_events"/i.test(s) && /Bounded retry exhausted/i.test(s));
    expect(workProductReads.length).toBeGreaterThan(0);
    expect(workProductReads.every((s) => /"issue_work_products"\."company_id"\s*=/i.test(s))).toBe(true);
    expect(documentReads.length).toBeGreaterThan(0);
    expect(documentReads.every((s) => /"issue_documents"\."company_id"\s*=/i.test(s))).toBe(true);
    expect(attachmentReads.length).toBeGreaterThan(0);
    expect(attachmentReads.every((s) => /"issue_attachments"\."company_id"\s*=/i.test(s))).toBe(true);
    expect(healthyExhaustionReads).toHaveLength(0);

    await ctx.db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: f.companyId,
      agentId: tasks[1]!.agentId,
      issueId: tasks[1]!.issueId,
      status: "failed",
      runtimeMode: "native",
      contextSnapshot: { issueId: tasks[1]!.issueId },
      createdAt: new Date("2026-11-09T11:58:00.000Z"),
      finishedAt: new Date("2026-11-09T11:58:30.000Z"),
    });
    const singleFailed = await recordStatements(async () => {
      await request(server).get(`/api/issues/${tasks[1]!.identifier}/runs?view=recent`).expect(200);
    });
    const exhaustionReads = singleFailed.statements.filter((s) => /from "heartbeat_run_events"/i.test(s) && /Bounded retry exhausted/i.test(s));
    expect(exhaustionReads.length).toBeGreaterThan(0);
    expect(exhaustionReads.every((s) => /"heartbeat_run_events"\."company_id"\s*=/i.test(s))).toBe(true);

    // 2. `/live-runs` and `/active-run` use the lightweight 5-column lookup by UUID and identifier
    //    (no issue_labels or watchdog queries) and preserve 404 / cross-company access semantics.
    const liveByUuid = await recordStatements(() => request(server).get(`/api/issues/${tasks[0]!.issueId}/live-runs`).expect(200));
    const liveByIdentifier = await recordStatements(() => request(server).get(`/api/issues/${tasks[0]!.identifier}/live-runs`).expect(200));
    expect(liveByIdentifier.result.body).toEqual(liveByUuid.result.body);
    expect(liveByUuid.statements.some((s) => /from "issue_labels"/i.test(s))).toBe(false);
    expect(liveByIdentifier.statements.some((s) => /from "issue_labels"/i.test(s))).toBe(false);

    const activeByUuid = await recordStatements(() => request(server).get(`/api/issues/${tasks[0]!.issueId}/active-run`).expect(200));
    const activeByIdentifier = await recordStatements(() => request(server).get(`/api/issues/${tasks[0]!.identifier}/active-run`).expect(200));
    expect(activeByIdentifier.result.body).toEqual(activeByUuid.result.body);
    expect(activeByUuid.statements.some((s) => /from "issue_labels"/i.test(s))).toBe(false);
    expect(activeByIdentifier.statements.some((s) => /from "issue_labels"/i.test(s))).toBe(false);

    await request(server).get(`/api/issues/${randomUUID()}/live-runs`).expect(404);
    await request(server).get(`/api/issues/${randomUUID()}/active-run`).expect(404);
    await request(server).get(`/api/issues/${foreignTask.issueId}/live-runs`).expect(404);
    await request(server).get(`/api/issues/${foreignTask.identifier}/active-run`).expect(404);

    // Personal dashboard conversations must stay 404 to non-owners on `/live-runs` and `/active-run`.
    const personalConversationId = randomUUID();
    const personalIdentifier = `PERS-${++issueCounter}`;
    await ctx.db.insert(issues).values({
      id: personalConversationId,
      companyId: f.companyId,
      identifier: personalIdentifier,
      issueNumber: issueCounter,
      title: "Private dashboard conversation",
      status: "in_progress",
      originKind: "responsibility_dashboard",
      originId: `other-user-${randomUUID()}`,
      responsibleUserId: `other-user-${randomUUID()}`,
    });
    await request(server).get(`/api/issues/${personalConversationId}/live-runs`).expect(404);
    await request(server).get(`/api/issues/${personalIdentifier}/active-run`).expect(404);

    // 3. Batch chat-bootstrap resolves mixed UUID + identifier refs in one issues query and batches
    //    documents, work products, attachments, and interactions into one query per table.
    const refs = [tasks[0]!.issueId, tasks[1]!.identifier, tasks[2]!.issueId, tasks[0]!.identifier, foreignTask.issueId, randomUUID()];
    const batch = await recordStatements(() =>
      request(server).get(url(f.companyId)).query({ ids: refs.join(",") }).expect(200),
    );
    expect((batch.result.body.items as Array<{ ref: string }>).map((item) => item.ref)).toEqual([
      tasks[0]!.issueId,
      tasks[1]!.identifier,
      tasks[2]!.issueId,
      tasks[0]!.identifier,
    ]);
    expect(batch.statements.filter((s) => /from "issue_documents"/i.test(s))).toHaveLength(1);
    expect(batch.statements.filter((s) => /from "issue_work_products"/i.test(s))).toHaveLength(1);
    expect(batch.statements.filter((s) => /from "issue_attachments"/i.test(s))).toHaveLength(1);
    expect(batch.statements.filter((s) => /from "issue_thread_interactions".*order by/i.test(s))).toHaveLength(1);
    for (const item of batch.result.body.items as Array<{ ref: string }>) {
      expect(item).toEqual({ ref: item.ref, ...(await singleEndpoints(server, item.ref)) });
    }
  });

  it("batches redaction, activity, swarm markers, input facts, and recent runs across 10 tasks with exact single-endpoint parity, and skips comment queries when tasks have zero comments", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "BatchedBootstrap10");
    const server = app(f.actor);
    const redactions = createRunSecretRedactionRegistry(ctx.db);
    const reviewerId = `reviewer-${randomUUID()}`;
    await ctx.db.insert(authUsers).values({
      id: reviewerId, name: "Jordan Lee", email: `${reviewerId}@example.test`,
      createdAt: new Date("2026-11-01T00:00:00.000Z"), updatedAt: new Date("2026-11-01T00:00:00.000Z"),
    });
    const envId = randomUUID();
    await ctx.db.insert(environments).values({
      id: envId, name: `Sandbox ${envId.slice(0, 6)}`, driver: "sandbox", status: "active", config: { provider: "fake" },
    });

    const recordStatements = async <T>(work: () => Promise<T>) => {
      const statements: string[] = [];
      const client = ctx.db.$client as unknown as { options: { debug?: ((conn: number, query: string) => void) | boolean } };
      const previousDebug = client.options.debug;
      client.options.debug = (_conn, query) => { statements.push(query); };
      try {
        return { result: await work(), statements };
      } finally {
        client.options.debug = previousDebug;
      }
    };

    const tasks: Array<{ issueId: string; identifier: string; agentId: string; runId: string; commentIds: string[] }> = [];
    for (let i = 0; i < 10; i++) {
      if (i < 8) {
        tasks.push(await seedTask(f.companyId, { userId: f.userId, conversation: i % 2 === 1, description: i === 0 ? null : `Description ${i}` }));
      } else {
        const [agent] = await ctx.db.insert(agents).values({
          companyId: f.companyId, name: `Quiet Agent ${i}`, role: "engineer", adapterType: "process",
        }).returning();
        const issueId = randomUUID(), number = ++issueCounter, identifier = `QUIET-${number}`;
        await ctx.db.insert(issues).values({
          id: issueId, companyId: f.companyId, identifier, issueNumber: number, title: `Zero-comment task ${number}`,
          description: "No comments yet", status: "todo", assigneeAgentId: agent!.id, responsibleUserId: f.userId, createdByUserId: f.userId,
        });
        tasks.push({ issueId, identifier, agentId: agent!.id, runId: "", commentIds: [] });
      }
    }

    const oldSecretA = `hist-secret-a-${randomUUID()}`, legacySecretB = `legacy-secret-b-${randomUUID()}`;
    const oldRunA = randomUUID(), legacyRunB = randomUUID(), withheldRunC = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      {
        id: oldRunA, companyId: f.companyId, agentId: tasks[0]!.agentId, issueId: tasks[0]!.issueId,
        status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId: tasks[0]!.issueId },
        createdAt: new Date("2026-10-01T00:00:00.000Z"), finishedAt: new Date("2026-10-01T00:05:00.000Z"),
      },
      {
        id: legacyRunB, companyId: f.companyId, agentId: tasks[1]!.agentId, issueId: null,
        status: "succeeded", runtimeMode: "legacy", contextSnapshot: { paperclipIssue: { id: tasks[1]!.issueId } },
        createdAt: new Date("2026-10-02T00:00:00.000Z"), finishedAt: new Date("2026-10-02T00:05:00.000Z"),
      },
      {
        id: withheldRunC, companyId: f.companyId, agentId: tasks[2]!.agentId, issueId: tasks[2]!.issueId,
        status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId: tasks[2]!.issueId },
        resultJson: {
          nativeResult: {
            schema: "paperclip.run_result.v1",
            reportedWorkDisposition: "completed",
            summary: "Projected historical summary from native result",
          },
        },
        createdAt: new Date("2026-10-03T00:00:00.000Z"), finishedAt: new Date("2026-10-03T00:05:00.000Z"),
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        id: randomUUID(), companyId: f.companyId, agentId: tasks[0]!.agentId, issueId: tasks[0]!.issueId,
        status: "succeeded" as const, runtimeMode: "native" as const,
        contextSnapshot: idx === 0 ? { issueId: tasks[0]!.issueId, paperclipSecretRedactions: [] } : { issueId: tasks[0]!.issueId },
        createdAt: new Date(Date.UTC(2026, 10, 1, 0, idx)), finishedAt: new Date(Date.UTC(2026, 10, 1, 0, idx, 30)),
      })),
    ]);
    await redactions.register(f.companyId, oldRunA, oldSecretA);
    await redactions.register(f.companyId, legacyRunB, legacySecretB);
    await ctx.db.insert(issueComments).values([
      {
        id: randomUUID(), companyId: f.companyId, issueId: tasks[0]!.issueId, authorType: "agent",
        authorAgentId: tasks[0]!.agentId, body: `Output leaked ${oldSecretA} in recent comment`, createdAt: new Date("2026-11-09T11:30:00.000Z"),
      },
      {
        id: randomUUID(), companyId: f.companyId, issueId: tasks[0]!.issueId, authorType: "user",
        authorUserId: f.userId, body: "Deleted draft with secret",
        deletedAt: new Date("2026-11-09T11:30:30.000Z"), deletedByType: "user", deletedByUserId: f.userId,
        createdAt: new Date("2026-11-09T11:30:20.000Z"),
      },
      {
        id: randomUUID(), companyId: f.companyId, issueId: tasks[1]!.issueId, authorType: "agent",
        authorAgentId: tasks[1]!.agentId, body: `Legacy leaked ${legacySecretB} in conversation`, createdAt: new Date("2026-11-09T11:31:00.000Z"),
      },
      {
        id: randomUUID(), companyId: f.companyId, issueId: tasks[2]!.issueId, authorType: "agent",
        authorAgentId: tasks[2]!.agentId, createdByRunId: withheldRunC,
        body: "Run completed. Agent did not post a summary comment this run (transcript withheld — see run log).",
        createdAt: new Date("2026-11-09T11:32:00.000Z"),
      },
      {
        id: randomUUID(), companyId: f.companyId, issueId: tasks[3]!.issueId,
        authorUserId: "local-board", authorAgentId: null, createdByRunId: tasks[3]!.runId,
        body: "Legacy board-sentinel comment from run",
        createdAt: new Date("2026-11-09T11:33:00.000Z"),
      },
    ]);

    await recordAntigravitySwarmRequest(ctx.db, {
      companyId: f.companyId, issueId: tasks[2]!.issueId, commentId: tasks[2]!.commentIds[6]!, userId: f.userId,
    });
    await ctx.db.insert(activityLog).values([
      {
        companyId: f.companyId, actorType: "agent", actorId: tasks[2]!.agentId, action: "project.created",
        entityType: "project", entityId: randomUUID(), details: { sourceIssueId: tasks[2]!.issueId }, createdAt: new Date("2026-11-09T11:40:00.000Z"),
      },
      {
        companyId: f.companyId, actorType: "user", actorId: reviewerId, action: "company.skill_created",
        entityType: "company_skill", entityId: randomUUID(), details: { sourceIssueId: tasks[3]!.issueId }, createdAt: new Date("2026-11-09T11:41:00.000Z"),
      },
      {
        companyId: f.companyId, actorType: "user", actorId: reviewerId, action: "issue.queued_comment_steered",
        entityType: "issue", entityId: tasks[3]!.issueId, details: { commentId: tasks[3]!.commentIds[6]! }, createdAt: new Date("2026-11-09T11:42:00.000Z"),
      },
    ]);

    const [retryWake] = await ctx.db.insert(agentWakeupRequests).values({
      companyId: f.companyId, agentId: tasks[4]!.agentId, source: "on_demand", triggerDetail: "manual",
      reason: "retry_failed_run", requestedByActorType: "user", requestedByActorId: reviewerId,
      status: "completed", payload: { issueId: tasks[4]!.issueId },
    }).returning();

    for (let i = 2; i < 8; i++) {
      const finishedRunId = randomUUID();
      if (i === 4) {
        const docId = randomUUID(), revId = randomUUID();
        await ctx.db.insert(documents).values({
          id: docId, companyId: f.companyId, title: "Plan", format: "markdown", latestBody: "# Plan", latestRevisionNumber: 1,
        });
        await ctx.db.insert(heartbeatRuns).values({
          id: finishedRunId, companyId: f.companyId, agentId: tasks[i]!.agentId, issueId: tasks[i]!.issueId,
          status: "failed", runtimeMode: "native", invocationSource: "on_demand", retryOfRunId: tasks[i]!.runId,
          wakeupRequestId: retryWake!.id, errorCode: "workspace_restore_failed",
          resultJson: { workspaceRestoreFailure: "git_checkout_failed", workspaceRestorePath: "/workspace/repo" },
          contextSnapshot: { issueId: tasks[i]!.issueId }, startedAt: new Date("2026-11-09T11:50:00.000Z"),
          finishedAt: new Date("2026-11-09T11:52:00.000Z"), createdAt: new Date("2026-11-09T11:58:00.000Z"),
        });
        await ctx.db.insert(documentRevisions).values({
          id: revId, companyId: f.companyId, documentId: docId, revisionNumber: 1, body: "# Plan", createdByRunId: finishedRunId,
        });
        await ctx.db.update(documents).set({ latestRevisionId: revId }).where(eq(documents.id, docId));
        await ctx.db.insert(issueDocuments).values({ companyId: f.companyId, issueId: tasks[i]!.issueId, documentId: docId, key: "plan" });
      } else {
        await ctx.db.insert(heartbeatRuns).values({
          id: finishedRunId, companyId: f.companyId, agentId: tasks[i]!.agentId, issueId: tasks[i]!.issueId,
          status: "failed", runtimeMode: "native", contextSnapshot: { issueId: tasks[i]!.issueId },
          startedAt: new Date("2026-11-09T11:50:00.000Z"), finishedAt: new Date("2026-11-09T11:52:00.000Z"),
          createdAt: new Date("2026-11-09T11:58:00.000Z"),
        });
      }
      await ctx.db.insert(heartbeatRunEvents).values({
        companyId: f.companyId, runId: finishedRunId, agentId: tasks[i]!.agentId, seq: 1,
        eventType: "lifecycle", message: `Bounded retry exhausted on task ${i}`,
      });
      await ctx.db.insert(environmentLeases).values({
        companyId: f.companyId, environmentId: envId, issueId: tasks[i]!.issueId, heartbeatRunId: finishedRunId,
        provider: "fake", providerLeaseId: `lease-${i}`, status: "released", leasePolicy: "ephemeral",
        metadata: { remoteCwd: `/workspace/task-${i}` },
      });
    }

    const batch10 = await recordStatements(() =>
      request(server).get(url(f.companyId)).query({ ids: tasks.map((t) => t.issueId).join(",") }).expect(200),
    );
    expect(batch10.result.body.items).toHaveLength(10);

    const serialized = JSON.stringify(batch10.result.body);
    expect(serialized).not.toContain(oldSecretA);
    expect(serialized).not.toContain(legacySecretB);
    expect(batch10.result.body.items[0].recentComments.comments.some((c: { body: string }) => c.body.includes(REDACTED_EVENT_VALUE))).toBe(true);
    expect(batch10.result.body.items[1].recentComments.comments.some((c: { body: string }) => c.body.includes(REDACTED_EVENT_VALUE))).toBe(true);

    for (const [index, task] of tasks.entries()) {
      const item = batch10.result.body.items[index];
      const singleBootstrap = await request(server).get(`/api/issues/${task.issueId}/chat-bootstrap`).expect(200);
      expect(item, `single bootstrap parity task ${index}`).toEqual(singleBootstrap.body);
      const expected = await singleEndpoints(server, task.issueId);
      expect(item, `individual endpoints parity task ${index}`).toEqual({ ref: task.issueId, ...expected });
    }

    expect(batch10.statements.filter((s) => /^select\b[\s\S]*\bfrom "issue_comments"/i.test(s)).length).toBeLessThanOrEqual(2);
    expect(batch10.statements.filter((s) => /\bfrom "instance_settings"/i.test(s)).length).toBeLessThanOrEqual(1);
    expect(batch10.statements.filter((s) => /paperclipSecretRedactions/i.test(s))).toHaveLength(1);
    expect(batch10.statements.filter((s) => /antigravity\.swarm|swarm_requested/i.test(s) || (/from "activity_log"/i.test(s) && /"actor_id",\s*"details"\s*->>\s*'commentId'/i.test(s)))).toHaveLength(1);
    expect(batch10.statements.filter((s) => /issue\.queued_comment_steered/i.test(s) || /select distinct on.*commentId/i.test(s))).toHaveLength(1);
    expect(batch10.statements.filter((s) => /project\.created/i.test(s))).toHaveLength(1);
    expect(batch10.statements.filter((s) => /Bounded retry exhausted/i.test(s))).toHaveLength(1);
    expect(batch10.statements.filter((s) => /from "environment_leases"/i.test(s))).toHaveLength(1);
    expect(batch10.statements.filter((s) => /from "native_run_finalizations"/i.test(s)).length).toBeLessThanOrEqual(2);

    const zeroCommentBatch = await recordStatements(() =>
      request(server).get(url(f.companyId)).query({ ids: `${tasks[8]!.issueId},${tasks[9]!.issueId}` }).expect(200),
    );
    expect(zeroCommentBatch.result.body.items).toHaveLength(2);
    expect(zeroCommentBatch.statements.filter((s) => /paperclipSecretRedactions/i.test(s))).toHaveLength(0);
    expect(zeroCommentBatch.statements.filter((s) => /details"\s*->>\s*'commentId'/i.test(s))).toHaveLength(0);
  });

  it("preserves exact top-2 matched runs across duplicate activity_log run_ids and direct+activity runs", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Bounded matched runs");
    const taskA = await seedTask(f.companyId, { userId: f.userId });
    const taskB = await seedTask(f.companyId, { userId: f.userId });

    // Task A: remove direct run link and attach 2 activity-only runs where the newest
    // run logged 110 duplicate activity_log rows (exceeding the 100-row fast window)
    // before the second-newest run.
    await ctx.db.update(issues).set({ executionRunId: null }).where(eq(issues.id, taskA.issueId));
    await ctx.db.update(heartbeatRuns).set({ issueId: null, createdAt: new Date("2026-11-09T10:00:00.000Z") }).where(eq(heartbeatRuns.id, taskA.runId));
    const runOlder = randomUUID();
    const runMid = randomUUID();
    const runNewest = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      { id: runOlder, companyId: f.companyId, agentId: taskA.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T10:30:00.000Z") },
      { id: runMid, companyId: f.companyId, agentId: taskA.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T11:00:00.000Z") },
      { id: runNewest, companyId: f.companyId, agentId: taskA.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T11:30:00.000Z") },
    ]);
    await ctx.db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "agent", actorId: taskA.agentId, agentId: taskA.agentId, runId: runOlder, action: "issue.updated", entityType: "issue", entityId: taskA.issueId, createdAt: new Date("2026-11-09T10:31:00.000Z") },
      ...Array.from({ length: 10 }, (_, idx) => ({
        companyId: f.companyId, actorType: "agent", actorId: taskA.agentId, agentId: taskA.agentId, runId: runMid,
        action: "issue.updated", entityType: "issue", entityId: taskA.issueId, createdAt: new Date(Date.UTC(2026, 10, 9, 11, 1, idx)),
      })),
      ...Array.from({ length: 110 }, (_, idx) => ({
        companyId: f.companyId, actorType: "agent", actorId: taskA.agentId, agentId: taskA.agentId, runId: runNewest,
        action: "issue.updated", entityType: "issue", entityId: taskA.issueId, createdAt: new Date(Date.UTC(2026, 10, 9, 11, 31, Math.floor(idx / 2), (idx % 2) * 500)),
      })),
    ]);

    // Task B: 2 direct runs plus an older activity-only run (must NOT displace top 2)
    // and a newer activity-only run (MUST displace the older direct run).
    await ctx.db.update(heartbeatRuns).set({ createdAt: new Date("2026-11-09T11:10:00.000Z") }).where(eq(heartbeatRuns.id, taskB.runId));
    const direct2 = randomUUID();
    const oldAct = randomUUID();
    const newerAct = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      { id: direct2, companyId: f.companyId, agentId: taskB.agentId, issueId: taskB.issueId, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T11:20:00.000Z") },
      { id: oldAct, companyId: f.companyId, agentId: taskB.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T09:00:00.000Z") },
      { id: newerAct, companyId: f.companyId, agentId: taskB.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T11:45:00.000Z") },
    ]);
    await ctx.db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "agent", actorId: taskB.agentId, agentId: taskB.agentId, runId: oldAct, action: "issue.updated", entityType: "issue", entityId: taskB.issueId, createdAt: new Date("2026-11-09T09:05:00.000Z") },
      { companyId: f.companyId, actorType: "agent", actorId: taskB.agentId, agentId: taskB.agentId, runId: newerAct, action: "issue.updated", entityType: "issue", entityId: taskB.issueId, createdAt: new Date("2026-11-09T11:46:00.000Z") },
    ]);

    const svc = activityService(ctx.db);
    const byIssue = await svc.runsForIssues(f.companyId, [taskA.issueId, taskB.issueId], f.userId, 2, { skipLivenessBackfill: true });
    expect(byIssue.get(taskA.issueId)?.map((r) => r.runId)).toEqual([runNewest, runMid]);
    expect(byIssue.get(taskB.issueId)?.map((r) => r.runId)).toEqual([newerAct, direct2]);

    const singleA = await svc.runsForIssue(f.companyId, taskA.issueId, f.userId, 2, undefined, { skipLivenessBackfill: true });
    const singleB = await svc.runsForIssue(f.companyId, taskB.issueId, f.userId, 2, undefined, { skipLivenessBackfill: true });
    expect(singleA.map((r) => r.runId)).toEqual([runNewest, runMid]);
    expect(singleB.map((r) => r.runId)).toEqual([newerAct, direct2]);

    // Task C: three activity-only runs where two older runs (09:00 and 09:30) each log
    // 50 rows at 11:00-11:01 (filling the 100-row fast window with 2 distinct runs),
    // while a newer run (10:00) logged 1 row at 10:59. Exact ordering by hr.created_at
    // must still return [runC, runB].
    const taskC = await seedTask(f.companyId, { userId: f.userId });
    await ctx.db.update(issues).set({ executionRunId: null }).where(eq(issues.id, taskC.issueId));
    await ctx.db.update(heartbeatRuns).set({ issueId: null, createdAt: new Date("2026-11-09T08:00:00.000Z") }).where(eq(heartbeatRuns.id, taskC.runId));
    const runC_A = randomUUID();
    const runC_B = randomUUID();
    const runC_C = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      { id: runC_A, companyId: f.companyId, agentId: taskC.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T09:00:00.000Z") },
      { id: runC_B, companyId: f.companyId, agentId: taskC.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T09:30:00.000Z") },
      { id: runC_C, companyId: f.companyId, agentId: taskC.agentId, issueId: null, status: "succeeded", runtimeMode: "native", createdAt: new Date("2026-11-09T10:00:00.000Z") },
    ]);
    await ctx.db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "agent", actorId: taskC.agentId, agentId: taskC.agentId, runId: runC_C, action: "issue.updated", entityType: "issue", entityId: taskC.issueId, createdAt: new Date("2026-11-09T10:59:00.000Z") },
      ...Array.from({ length: 50 }, (_, idx) => ({
        companyId: f.companyId, actorType: "agent", actorId: taskC.agentId, agentId: taskC.agentId, runId: runC_A,
        action: "issue.updated", entityType: "issue", entityId: taskC.issueId, createdAt: new Date(Date.UTC(2026, 10, 9, 11, 0, idx)),
      })),
      ...Array.from({ length: 50 }, (_, idx) => ({
        companyId: f.companyId, actorType: "agent", actorId: taskC.agentId, agentId: taskC.agentId, runId: runC_B,
        action: "issue.updated", entityType: "issue", entityId: taskC.issueId, createdAt: new Date(Date.UTC(2026, 10, 9, 11, 1, idx)),
      })),
    ]);
    const byIssueC = await svc.runsForIssues(f.companyId, [taskC.issueId], f.userId, 2, { skipLivenessBackfill: true });
    expect(byIssueC.get(taskC.issueId)?.map((r) => r.runId)).toEqual([runC_C, runC_B]);
  });

  it("serves /pending-questions with narrow conversation lookup, fail-closed auth, and zero non-question attention lanes", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Pending questions slim");
    const conversation = await seedTask(f.companyId, { userId: f.userId, conversation: true });
    const handoffTask = await seedTask(f.companyId, { userId: f.userId, conversation: false });
    await ctx.db.insert(chatTaskHandoffs).values({
      companyId: f.companyId,
      conversationId: conversation.issueId,
      taskId: handoffTask.issueId,
      agentId: conversation.agentId,
      sessionGeneration: 0,
    });

    const ownerServer = app(f.actor);
    const otherUserServer = app({ ...f.actor, userId: "other-user" });
    const agentServer = app({ type: "agent", agentId: conversation.agentId, companyId: f.companyId, runId: conversation.runId });

    // Fail-closed auth & validation checks.
    await request(agentServer).get(`/api/issues/${conversation.issueId}/pending-questions`).expect(403);
    await request(otherUserServer).get(`/api/issues/${conversation.issueId}/pending-questions`).expect(404);
    await request(ownerServer).get(`/api/issues/${handoffTask.issueId}/pending-questions`).expect(404);
    await request(ownerServer).get(`/api/issues/${conversation.issueId}/pending-questions?unexpected=1`).expect(400);

    const recordStatements = async <T>(work: () => Promise<T>) => {
      const statements: string[] = [];
      const client = ctx.db.$client as unknown as { options: { debug?: ((conn: number, query: string) => void) | boolean } };
      const previousDebug = client.options.debug;
      client.options.debug = (_conn, query) => { statements.push(query); };
      try {
        return { result: await work(), statements };
      } finally {
        client.options.debug = previousDebug;
      }
    };

    const observed = await recordStatements(() =>
      request(ownerServer).get(`/api/issues/${conversation.issueId}/pending-questions`).expect(200),
    );
    expect(observed.result.body).toHaveLength(1);
    expect(observed.result.body[0]).toMatchObject({
      sourceKind: "issue_thread_interaction",
      subject: expect.objectContaining({
        metadata: expect.objectContaining({ issueId: handoffTask.issueId, kind: "ask_user_questions" }),
      }),
    });
    // Narrow conversation lookup never loads issue_labels or TOASTed description,
    // and taskQuestions never queries unrelated attention lanes (approvals, join_requests, budget_incidents).
    const initialConversationLookup = observed.statements.find((s) => /\bfrom "issues"/i.test(s));
    expect(initialConversationLookup).toBeDefined();
    expect(initialConversationLookup).not.toMatch(/"description"/i);
    expect(observed.statements.filter((s) => /\bfrom "issue_labels"/i.test(s))).toHaveLength(0);
    expect(observed.statements.filter((s) => /\bfrom "approvals"/i.test(s))).toHaveLength(0);
    expect(observed.statements.filter((s) => /\bfrom "join_requests"/i.test(s))).toHaveLength(0);
    expect(observed.statements.filter((s) => /\bfrom "budget_incidents"/i.test(s))).toHaveLength(0);

    // Identifier-based request resolves narrowly once and reuses the memoized context.
    const byIdentifier = await recordStatements(() =>
      request(ownerServer).get(`/api/issues/${conversation.identifier}/pending-questions`).expect(200),
    );
    expect(byIdentifier.result.body).toHaveLength(1);
    const identifierLookups = byIdentifier.statements.filter((s) => /\bfrom "issues"\s+where\s+"issues"\."(?:identifier|id)"\s*=/i.test(s));
    expect(identifierLookups).toHaveLength(1);
    expect(identifierLookups[0]).not.toMatch(/"description"/i);
    expect(byIdentifier.statements.filter((s) => /\bfrom "issue_labels"/i.test(s))).toHaveLength(0);
  });

  it("serves GET /api/companies/by-prefix/:companyPrefix/chats/:agentRef/bootstrap with redaction, parity, and auth/company isolation", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Chat Prefix Bootstrap");
    const foreign = await seedCompanyWithBoardAccess(ctx.db, "Foreign Prefix Bootstrap");
    const [companyRow] = await ctx.db.execute<{ issue_prefix: string }>(
      `select issue_prefix from companies where id = '${f.companyId}'` as never,
    ) as unknown as Array<{ issue_prefix: string }>;
    const [foreignRow] = await ctx.db.execute<{ issue_prefix: string }>(
      `select issue_prefix from companies where id = '${foreign.companyId}'` as never,
    ) as unknown as Array<{ issue_prefix: string }>;

    const [codie] = await ctx.db
      .insert(agents)
      .values({
        companyId: f.companyId,
        name: "Codie",
        role: "engineer",
        adapterType: "process",
        adapterConfig: { env: { SUPER_SECRET_TOKEN: "top-secret-value" } },
        runtimeConfig: { privateNote: "hidden-runtime" },
      })
      .returning();
    const [draftAgent] = await ctx.db
      .insert(agents)
      .values({
        companyId: f.companyId,
        name: "DraftBot",
        role: "engineer",
        adapterType: "process",
      })
      .returning();

    const conversationId = randomUUID();
    const convNumber = ++issueCounter;
    const convIdentifier = `${companyRow!.issue_prefix}-${convNumber}`;
    await ctx.db.insert(issues).values({
      id: conversationId,
      companyId: f.companyId,
      identifier: convIdentifier,
      issueNumber: convNumber,
      title: "Chat with Codie",
      status: "in_review",
      assigneeAgentId: codie!.id,
      conversationAgentId: codie!.id,
      conversationUserId: f.userId,
      conversationState: "waiting",
    });

    const ownerServer = app(f.actor);
    const res = await request(ownerServer)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix.toLowerCase()}/chats/codie/bootstrap`)
      .expect(200);

    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body.companyId).toBe(f.companyId);
    expect(res.body.userId).toBe(f.userId);
    expect(res.body.agentRef).toBe("codie");
    expect(res.body.agent).toMatchObject({
      id: codie!.id,
      companyId: f.companyId,
      name: "Codie",
      adapterConfig: {},
      runtimeConfig: {},
    });
    expect(JSON.stringify(res.body)).not.toContain("top-secret-value");
    expect(JSON.stringify(res.body)).not.toContain("hidden-runtime");
    expect(res.body.chat).toMatchObject({
      id: conversationId,
      companyId: f.companyId,
      conversationAgentId: codie!.id,
      conversationUserId: f.userId,
    });
    const singleBootstrap = await request(ownerServer)
      .get(`/api/issues/${conversationId}/chat-bootstrap`)
      .expect(200);
    expect(res.body.bootstrap).toEqual(singleBootstrap.body);

    // Agent with no existing conversation returns chat: null and bootstrap: null.
    const draftRes = await request(ownerServer)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/draftbot/bootstrap`)
      .expect(200);
    expect(draftRes.body.agent).toMatchObject({ id: draftAgent!.id, name: "DraftBot" });
    expect(draftRes.body.chat).toBeNull();
    expect(draftRes.body.bootstrap).toBeNull();

    // Query params rejected with 400.
    await request(ownerServer)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/codie/bootstrap?extra=1`)
      .expect(400);

    // Unknown or inaccessible company prefix fails closed with 404.
    await request(ownerServer)
      .get("/api/companies/by-prefix/NO_SUCH/chats/codie/bootstrap")
      .expect(404);
    await request(ownerServer)
      .get(`/api/companies/by-prefix/${foreignRow!.issue_prefix}/chats/codie/bootstrap`)
      .expect(404);

    // Unknown agent returns 404.
    await request(ownerServer)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/no-such-agent/bootstrap`)
      .expect(404);

    // Unauthenticated requests are rejected with 401.
    const anonServer = app({ type: "none" });
    await request(anonServer)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/codie/bootstrap`)
      .expect(401);

    // Channel/action-scoped board API keys are rejected with 403 via assertCompanyAccess.
    const scopedKeyServer = app({
      ...f.actor,
      source: "board_key",
      keyScopes: { channels: ["channel-1"], actions: ["read"] },
    });
    await request(scopedKeyServer)
      .get(`/api/companies/by-prefix/${companyRow!.issue_prefix}/chats/codie/bootstrap`)
      .expect(403);
  });

  it("emits compact Server-Timing and endpoint-gated foldable OTel spans on batch GET /companies/:companyId/issues/chat-bootstrap", async () => {
    const f = await seedCompanyWithBoardAccess(ctx.db, "Bootstrap batch timing");
    const first = await seedTask(f.companyId, { userId: f.userId });
    const second = await seedTask(f.companyId, { userId: f.userId, conversation: true });
    const server = app(f.actor);

    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);

    try {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
      const noOtelRes = await request(server)
        .get(`${url(f.companyId)}?ids=${first.issueId},${second.identifier},${randomUUID()}`)
        .expect(200);
      expect(noOtelRes.body.items).toHaveLength(2);
      const noOtelHeader = String(noOtelRes.headers["server-timing"] ?? "");
      expect(noOtelHeader).toMatch(/^paperclip_chat_boot;dur=\d+\.\d+, /);
      expect(noOtelHeader).toContain("cb_resolve;dur=");
      expect(noOtelHeader).toContain("cb_filter;dur=");
      expect(noOtelHeader).toContain("cb_batch;dur=");
      expect(noOtelHeader).not.toContain(f.companyId);
      expect(noOtelHeader).not.toContain(first.issueId);
      expect(exporter.getFinishedSpans()).toHaveLength(0);

      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector.internal:4318");
      const rootTracer = trace.getTracer("http.server.test");
      await rootTracer.startActiveSpan("GET /api/companies/:companyId/issues/chat-bootstrap", async (httpSpan) => {
        const tracedRes = await request(server)
          .get(`${url(f.companyId)}?ids=${first.issueId},${second.identifier},${randomUUID()}`)
          .expect(200);
        expect(tracedRes.body.items).toHaveLength(2);
        httpSpan.end();
      });

      const spans = exporter.getFinishedSpans();
      const byName = new Map(spans.map((span) => [span.name, span]));
      const httpSpan = byName.get("GET /api/companies/:companyId/issues/chat-bootstrap")!;
      const rootSpan = byName.get("chat_bootstrap.read")!;
      const resolveSpan = byName.get("chat_bootstrap.resolve")!;
      const filterSpan = byName.get("chat_bootstrap.filter")!;
      const batchSpan = byName.get("chat_bootstrap.batch")!;

      expect(rootSpan.instrumentationScope.name).toBe("paperclip.chat-bootstrap");
      expect(rootSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
      expect(resolveSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
      expect(filterSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
      expect(batchSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
      expect(rootSpan.attributes).toEqual({
        "chat_bootstrap.kind": "batch_issues",
        "chat_bootstrap.requested_count": 3,
        "chat_bootstrap.item_count": 2,
      });
    } finally {
      vi.unstubAllEnvs();
      trace.disable();
      context.disable();
      manager.disable();
      await provider.shutdown();
    }
  });
});

describe("createChatBootstrapConcurrencyLimiter", () => {
  it("rejects queued and subsequent callers on async failure or synchronous throw without hanging", async () => {
    const boom = new Error("first-failed");
    const limit = createChatBootstrapConcurrencyLimiter(2);
    let thirdStarted = false;
    const settled = await Promise.allSettled([
      limit(() => Promise.reject(boom)),
      limit(() => new Promise((resolve) => setTimeout(() => resolve("second"), 5))),
      limit(async () => { thirdStarted = true; return "third"; }),
    ]);
    expect(thirdStarted).toBe(false);
    expect(settled).toEqual([
      { status: "rejected", reason: boom }, { status: "fulfilled", value: "second" }, { status: "rejected", reason: boom },
    ]);
    await expect(limit(async () => "after-abort")).rejects.toBe(boom);
    const syncErr = new Error("sync-throw");
    const syncLimit = createChatBootstrapConcurrencyLimiter(1);
    expect(await Promise.allSettled([syncLimit(() => { throw syncErr; }), syncLimit(async () => "never-runs")])).toEqual([
      { status: "rejected", reason: syncErr }, { status: "rejected", reason: syncErr },
    ]);
  });
});
