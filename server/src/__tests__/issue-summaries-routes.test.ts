import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@paperclipai/db/schema/index";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, approvals, chatConversations, chatEndpoints, chatMessageLinks, companyMemberships, heartbeatRuns, issueApprovals, issueComments, issueInboxArchives, issueReadStates, issueRelations, issues, issueThreadInteractions, routineRuns, routines, toolApplications, toolConnections,
} from "@paperclipai/db";
import { ISSUE_SUMMARIES_MAX_IDS } from "@paperclipai/shared";
import { issueRoutes } from "../routes/issues.js";
import { listIssueNavigationState } from "../services/issue-summaries.js";
import * as issueServices from "../services/issues.js";
import { errorHandler } from "../middleware/index.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { recentSubtaskParents } from "../realtime/recent-subtask-parents.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres, type BoardActor } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("bounded issue summaries", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-summaries-");
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce"; });
  afterAll(() => {
    if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy;
  });

  async function fixture() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Summaries");
    const rows = await ctx.db.insert(issues).values([
      { companyId: company.companyId, title: "First", description: "Do not serialize this".repeat(100), status: "todo" },
      { companyId: company.companyId, title: "Second", status: "done" },
    ]).returning();
    return { ...company, actor: { ...company.actor, source: "session" as const }, rows };
  }
  function app(actor: BoardActor | Express.Request["actor"]) {
    const result = express();
    result.use(express.json());
    result.use((req, _res, next) => { req.actor = actor as Express.Request["actor"]; next(); });
    result.use("/api", issueRoutes(ctx.db, {} as never));
    result.use(errorHandler);
    return result;
  }
  const url = (companyId: string) => `/api/companies/${companyId}/issues/summaries`;

  it("reports personal participation and archive state for navigation", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const names = ["manual", "routine", "github", "agent", "read", "comment", "edit", "assigned", "addressed", "other-request", "archived", "archived-by-other", "cancelled"];
    const rows = await ctx.db.insert(issues).values(names.map(title => ({
      companyId: f.companyId, title,
      originKind: title === "routine" ? "routine_execution" : title === "github" ? "chat_channel" : "manual",
      createdByUserId: ["manual", "routine", "github", "archived", "archived-by-other", "cancelled"].includes(title) ? user : null,
      status: title === "cancelled" ? "cancelled" : "todo",
      responsibleUserId: user,
      assigneeUserId: title === "assigned" ? user : null,
    }))).returning();
    const id = (name: string) => rows.find(row => row.title === name)!.id;
    await ctx.db.insert(issueComments).values([
      { companyId: f.companyId, issueId: id("comment"), authorUserId: user, body: "Please do this." },
      { companyId: f.companyId, issueId: id("github"), authorUserId: user, metadata: { version: 1, sections: [], sourceChannel: "github" }, body: "Imported review" },
    ]);
    await ctx.db.insert(activityLog).values([
      { companyId: f.companyId, entityType: "issue", entityId: id("read"), actorType: "user", actorId: user, action: "issue.read_marked" },
      { companyId: f.companyId, entityType: "issue", entityId: id("edit"), actorType: "user", actorId: user, action: "issue.updated" },
      { companyId: f.companyId, entityType: "issue", entityId: id("agent"), actorType: "agent", actorId: "worker", action: "issue.updated", responsibleUserId: user },
    ]);
    await ctx.db.insert(issueInboxArchives).values([
      { companyId: f.companyId, issueId: id("archived"), userId: user },
      { companyId: f.companyId, issueId: id("archived-by-other"), userId: "other" },
    ]);
    await ctx.db.insert(issueThreadInteractions).values(["addressed", "other-request"].map(title => ({
      companyId: f.companyId, issueId: id(title), kind: "request_confirmation", status: "pending",
      addresseeUserId: title === "addressed" ? user : "other", effectiveResolverPolicy: "human_only" as const,
      payload: { version: 1 as const, prompt: "Confirm." },
    })));
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: rows.map(row => row.id).join(","), navigation: "true" }).expect(200);
    expect(res.body.filter((row: { isParticipantForMe: boolean }) => row.isParticipantForMe).map((row: { title: string }) => row.title).sort())
      .toEqual(["addressed", "archived", "archived-by-other", "assigned", "cancelled", "comment", "edit", "manual"]);
    expect(res.body.filter((row: { isArchivedForMe: boolean }) => row.isArchivedForMe).map((row: { title: string }) => row.title)).toEqual(["archived"]);
    expect(res.body).toContainEqual(expect.objectContaining({ id: id("cancelled"), status: "cancelled", isArchivedForMe: false }));
    const general = await request(app(f.actor)).get(url(f.companyId)).query({ ids: [id("archived"), id("cancelled")].join(",") }).expect(200);
    expect(general.body.map((row: { title: string }) => row.title)).toEqual(["archived", "cancelled"]);
    expect(general.body[0]).not.toHaveProperty("isArchivedForMe");
    expect(res.body.every((row: { isParticipantForMe: unknown }) => typeof row.isParticipantForMe === "boolean")).toBe(true);
  });

  it("admits a task from the viewer's own manual routine run to Recents without Mine participation", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const [routine] = await ctx.db.insert(routines).values({ companyId: f.companyId, title: "Daily scan" }).returning();
    const runs = await ctx.db.insert(routineRuns).values(["manual", "manual", "schedule"].map(source => ({
      companyId: f.companyId, routineId: routine!.id, source,
    }))).returning();
    const names = ["mine", "someone-else", "scheduled", "manual-task"];
    const rows = await ctx.db.insert(issues).values(names.map((title, index) => ({
      companyId: f.companyId, title,
      originKind: title === "manual-task" ? "manual" : "routine_execution",
      originRunId: title === "manual-task" ? null : runs[Math.min(index, 2)]!.id,
      createdByUserId: title === "someone-else" ? "other-user" : title === "scheduled" ? null : user,
      responsibleUserId: user,
    }))).returning();
    // A run links the task it created, as the routine service records it.
    for (const row of rows.filter(row => row.originRunId)) {
      await ctx.db.update(routineRuns).set({ linkedIssueId: row.id }).where(eq(routineRuns.id, row.originRunId!));
    }
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: rows.map(row => row.id).join(","), navigation: "true" }).expect(200);
    const byTitle = new Map(res.body.map((row: { title: string }) => [row.title, row]));
    // Mine keeps routine work out, including runs the person starts manually.
    expect(byTitle.get("mine")).toMatchObject({ isParticipantForMe: false, isRecentEligibleForMe: true });
    expect(byTitle.get("someone-else")).toMatchObject({ isParticipantForMe: false, isRecentEligibleForMe: false });
    expect(byTitle.get("scheduled")).toMatchObject({ isParticipantForMe: false, isRecentEligibleForMe: false });
    expect(byTitle.get("manual-task")).toMatchObject({ isParticipantForMe: true, isRecentEligibleForMe: true });
  });

  it("admits a routine task the viewer opened to Recents without Mine participation", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const rows = await ctx.db.insert(issues).values(["opened", "opened-by-other", "never-opened"].map(title => ({
      companyId: f.companyId, title, originKind: "routine_execution", responsibleUserId: user,
    }))).returning();
    const id = (name: string) => rows.find(row => row.title === name)!.id;
    await ctx.db.insert(issueReadStates).values([
      { companyId: f.companyId, issueId: id("opened"), userId: user },
      { companyId: f.companyId, issueId: id("opened-by-other"), userId: "other-user" },
    ]);
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: rows.map(row => row.id).join(","), navigation: "true" }).expect(200);
    const byTitle = new Map(res.body.map((row: { title: string }) => [row.title, row]));
    expect(byTitle.get("opened")).toMatchObject({ isParticipantForMe: false, isRecentEligibleForMe: true });
    expect(byTitle.get("opened-by-other")).toMatchObject({ isParticipantForMe: false, isRecentEligibleForMe: false });
    expect(byTitle.get("never-opened")).toMatchObject({ isParticipantForMe: false, isRecentEligibleForMe: false });
  });

  it("matches the inbox unread predicate across participation, request, withdrawal and read histories", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const names = ["created", "read", "untouched", "assigned", "human-comment", "derived-comment", "activity",
      "read-only-activity", "pending", "not-creator", "withdrawn", "withdrawn-read", "deleted-comment", "self-after-external"];
    const day = (n: number) => new Date(`2026-01-0${n}`);
    const rows = await ctx.db.insert(issues).values(names.map(title => ({
      companyId: f.companyId, parentId: f.rows[0]!.id, title, createdAt: day(1), updatedAt: day(1),
      createdByUserId: ["created", "read", "withdrawn", "withdrawn-read", "deleted-comment", "self-after-external"].includes(title) ? user : "other",
      assigneeUserId: title === "assigned" ? user : null,
    }))).returning();
    const byName = new Map(rows.map(row => [row.title, row]));
    const id = (name: string) => byName.get(name)!.id;
    const noExternal = new Set(["pending", "not-creator", "withdrawn", "withdrawn-read"]);
    await ctx.db.insert(issueComments).values(rows.filter(row => !noExternal.has(row.title)).map(row => ({
      companyId: f.companyId, issueId: row.id, authorUserId: "other", body: "External", createdAt: day(3),
      deletedAt: row.title === "deleted-comment" ? day(4) : null,
    })));
    await ctx.db.insert(issueComments).values(["human-comment", "derived-comment", "self-after-external"].map<typeof issueComments.$inferInsert>(name => ({
      companyId: f.companyId, issueId: id(name), authorUserId: user, body: "Mine",
      createdAt: day(name === "self-after-external" ? 4 : 2),
      metadata: name === "derived-comment" ? { version: 1, sections: [], sourceChannel: "slack" } : null,
    })));
    await ctx.db.insert(issueReadStates).values(["read", "withdrawn-read"].map(name => ({
      companyId: f.companyId, issueId: id(name), userId: user, lastReadAt: day(4),
    })));
    await ctx.db.insert(activityLog).values(["activity", "read-only-activity", "withdrawn", "withdrawn-read"].map(name => ({
      companyId: f.companyId, entityType: "issue", entityId: id(name), actorType: "user",
      actorId: name.startsWith("withdrawn") ? "other" : user,
      action: name.startsWith("withdrawn") ? "issue.thread_interaction_withdrawn" : name === "activity" ? "issue.updated" : "issue.read_marked",
      createdAt: day(3), details: name.startsWith("withdrawn") ? { handledForUserId: user, receipt: { outcome: "withdrawn", issueId: id(name) } } : null,
    })));
    await ctx.db.insert(issueThreadInteractions).values(["pending", "not-creator"].map<typeof issueThreadInteractions.$inferInsert>(name => ({
      companyId: f.companyId, issueId: id(name), kind: "request_confirmation", payload: { version: 1, prompt: "Confirm this task." },
      addresseeUserId: user, createdByUserId: user, createdAt: day(3),
      effectiveResolverPolicy: name === "not-creator" ? "not_creator" as const : "anyone" as const,
    })));
    const oracle = await ctx.db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, f.companyId), inArray(issues.id, rows.map(row => row.id)),
      issueServices.unreadForUserCondition(f.companyId, user),
    ));
    const expected = new Set(oracle.map(row => row.id));
    expect(rows.filter(row => expected.has(row.id)).map(row => row.title).sort()).toEqual([
      "activity", "assigned", "created", "human-comment", "pending", "withdrawn",
    ]);
    const res = await request(app(f.actor)).get(url(f.companyId)).query({
      ids: [f.rows[0]!.id, ...rows.map(row => row.id)].join(","), navigation: "true",
    }).expect(200);
    expect(res.body[0]).toMatchObject({ subtaskCount: rows.length, unreadSubtaskCount: expected.size });
    for (const row of res.body.slice(1)) expect(row.isUnreadForMe, byName.get(row.title)?.title).toBe(expected.has(row.id));
  });

  it("authorizes both reparenting hints and excludes hidden, private and foreign parents", async () => {
    const f = await fixture();
    const foreign = await fixture();
    const privateId = randomUUID();
    await ctx.db.insert(issues).values({ id: privateId, companyId: f.companyId, title: "Secret", visibility: "private", createdByUserId: "other" });
    const [child] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Child", parentId: privateId }).returning();
    const payload = { entityType: "issue", entityId: child!.id, details: { _previous: { parentId: f.rows[0]!.id } } };
    const queries: string[] = [];
    const observedDb = drizzle(ctx.db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof ctx.db;
    const reads = new Map<string, Promise<unknown>>();
    for (let delivery = 0; delivery < 2; delivery++) {
      expect(await recentSubtaskParents(observedDb, f.actor, f.companyId, payload, reads)).toEqual({ recentSubtaskParentIds: [f.rows[0]!.id] });
    }
    expect(queries.filter(query => query.startsWith('select "parent_id" from "issues"'))).toHaveLength(1);
    await ctx.db.update(issues).set({ parentId: f.rows[1]!.id }).where(eq(issues.id, child!.id));
    expect(new Set((await recentSubtaskParents(ctx.db, f.actor, f.companyId, payload)).recentSubtaskParentIds)).toEqual(new Set(f.rows.map(row => row.id)));
    await ctx.db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, f.rows[0]!.id));
    expect(await recentSubtaskParents(ctx.db, f.actor, f.companyId, {
      ...payload, details: { parentId: foreign.rows[0]!.id, _previous: { parentId: f.rows[0]!.id } },
    })).toEqual({ recentSubtaskParentIds: [f.rows[1]!.id] });
  });

  it("publishes a parent event when an uncached child is deleted", async () => {
    const f = await fixture();
    const parentId = f.rows[0]!.id;
    const [child] = await ctx.db.insert(issues).values({ companyId: f.companyId, parentId, title: "Uncached child" }).returning();
    const events: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(f.companyId, event => { if (event.type === "activity.logged") events.push(event.payload); });
    try {
      await request(app(f.actor)).delete(`/api/issues/${child!.id}`).expect(200);
      const deleted = events.find(event => event.action === "issue.deleted")!;
      expect(deleted.details).toMatchObject({ parentId });
      expect(await recentSubtaskParents(ctx.db, f.actor, f.companyId, deleted)).toEqual({ recentSubtaskParentIds: [parentId] });
      // The deleted task no longer passes live read authorization. Its
      // independently authorized parent still receives a content-free update.
      expect(events).toContainEqual(expect.objectContaining({ action: "issue.child_deleted", entityType: "issue", entityId: parentId }));
      const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: parentId, navigation: "true" }).expect(200);
      expect(res.body[0]).toMatchObject({ subtaskCount: 0, unreadSubtaskCount: 0 });
    } finally { unsubscribe(); }
  });

  it("counts only readable subtasks and preserves each person's unread state beyond ten children", async () => {
    const f = await fixture();
    const parent = f.rows[0]!;
    const children = await ctx.db.insert(issues).values(Array.from({ length: 14 }, (_, index) => ({
      companyId: f.companyId, parentId: parent.id, title: `Child ${index}`, createdByUserId: f.actor.userId,
      createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
    }))).returning();
    await ctx.db.insert(issueComments).values(children.map(child => ({
      companyId: f.companyId, issueId: child.id, authorUserId: "another-user", body: "New message", createdAt: new Date("2026-01-02"),
    })));
    await ctx.db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, children[0]!.id));
    await ctx.db.update(issues).set({ visibility: "private", privacyRootIssueId: children[1]!.id, responsibleUserId: "another-user", createdByUserId: "another-user" }).where(eq(issues.id, children[1]!.id));
    const read = () => request(app(f.actor)).get(url(f.companyId)).query({ ids: `${parent.id},${children[13]!.id}`, navigation: "true" }).expect(200);
    const first = (await read()).body;
    expect(first[0]).toMatchObject({ parentId: null, isUnreadForMe: false, subtaskCount: 12, unreadSubtaskCount: 12 });
    expect(first[1]).toMatchObject({ parentId: parent.id, isUnreadForMe: true, subtaskCount: 0 });
    // Opening a parent records only its own read receipt.
    await ctx.db.insert(issueReadStates).values({ companyId: f.companyId, issueId: parent.id, userId: f.actor.userId!, lastReadAt: new Date("2026-01-03") });
    expect((await read()).body[0].unreadSubtaskCount).toBe(12);
    await ctx.db.insert(issueReadStates).values({ companyId: f.companyId, issueId: children[13]!.id, userId: f.actor.userId!, lastReadAt: new Date("2026-01-03") });
    const last = (await read()).body;
    expect(last[0].unreadSubtaskCount).toBe(11);
    expect(last[1].isUnreadForMe).toBe(false);
    const [untouched] = await ctx.db.insert(issues).values({ companyId: f.companyId, parentId: parent.id, title: "Untouched child" }).returning();
    const childrenRead = await request(app(f.actor)).get(`/api/companies/${f.companyId}/issues`).query({
      parentId: parent.id, view: "rows", limit: 100, includeReadState: "true",
    }).expect(200);
    expect(childrenRead.body).toHaveLength(13);
    expect(childrenRead.body.find((row: { id: string }) => row.id === children[13]!.id)?.isUnreadForMe).toBe(false);
    expect(childrenRead.body.find((row: { id: string }) => row.id === children[12]!.id)?.isUnreadForMe).toBe(true);
    expect(childrenRead.body.find((row: { id: string }) => row.id === untouched!.id)?.isUnreadForMe).toBe(false);
    const indexRead = await request(app(f.actor)).get(`/api/companies/${f.companyId}/issues`).query({
      view: "index", limit: 200, includeReadState: "true",
    }).expect(200);
    expect(indexRead.body.find((row: { id: string }) => row.id === children[13]!.id)?.isUnreadForMe).toBe(false);
    expect(indexRead.body.find((row: { id: string }) => row.id === children[12]!.id)?.isUnreadForMe).toBe(true);
    expect(indexRead.body.find((row: { id: string }) => row.id === untouched!.id)?.isUnreadForMe).toBe(false);
    const attentionRead = await request(app(f.actor)).get(`/api/companies/${f.companyId}/issues`).query({
      ids: [children[12]!.id, children[13]!.id].join(","), view: "index", limit: 100, includeReadState: "true",
    }).expect(200);
    expect(attentionRead.body.find((row: { id: string }) => row.id === children[13]!.id)?.isUnreadForMe).toBe(false);
    expect(attentionRead.body.find((row: { id: string }) => row.id === children[12]!.id)?.isUnreadForMe).toBe(true);
    const otherViewer = { ...f.actor, userId: "untouched-viewer" };
    await ctx.db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: otherViewer.userId, status: "active", membershipRole: "owner" });
    await ensureHumanRoleDefaultGrants(ctx.db, { companyId: f.companyId, principalId: otherViewer.userId, membershipRole: "owner", grantedByUserId: null });
    expect((await request(app(otherViewer)).get(url(f.companyId)).query({ ids: parent.id, navigation: "true" }).expect(200)).body[0].unreadSubtaskCount).toBe(0);
  });

  it("returns only summaries in requested order without full-detail reads", async () => {
    const f = await fixture();
    const original = issueServices.issueService;
    const forbiddenRead = vi.fn(() => { throw new Error("Full detail read invoked"); });
    const spy = vi.spyOn(issueServices, "issueService").mockImplementation((...args) => ({
      ...original(...args), getById: forbiddenRead, list: forbiddenRead,
    }));
    try {
      const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: ` ${f.rows[1]!.id.toUpperCase()},${f.rows[0]!.id},${f.rows[1]!.id} ` }).expect(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.body.map((row: { id: string }) => row.id)).toEqual([f.rows[1]!.id, f.rows[0]!.id]);
      expect(Object.keys(res.body[0]).sort()).toEqual([
        "companyId", "displayStatus", "externalConversationState", "id", "identifier", "status", "title", "updatedAt",
      ]);
      expect(res.body[0].externalConversationState).toBeNull();
      expect(forbiddenRead).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it.each(["", "?ids=", "?ids=nope", "?ids=,", "?ids[]=nope", "?ids[x]=nope",
    `?ids=${randomUUID()}&ids[]=nope`, `?ids=${randomUUID()}&ids[x]=nope`,
    `?ids=${randomUUID()}&ids=${randomUUID()}`, `?ids=${Array.from({ length: ISSUE_SUMMARIES_MAX_IDS + 1 }, () => randomUUID()).join(",")}`,
  ])("rejects invalid query %s", async (query) => {
    const f = await fixture();
    await request(app(f.actor)).get(url(f.companyId) + query).expect(400);
  });

  it("accepts exactly the maximum number of IDs", async () => {
    const f = await fixture();
    const ids = [f.rows[0]!.id, f.rows[1]!.id,
      ...Array.from({ length: ISSUE_SUMMARIES_MAX_IDS - 2 }, () => randomUUID())];
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: ids.join(",") }).expect(200);
    expect(res.body.map((row: { id: string }) => row.id)).toEqual([f.rows[0]!.id, f.rows[1]!.id]);
  });

  it("omits hidden, private, foreign and missing IDs without revealing them", async () => {
    const f = await fixture();
    const foreign = await fixture();
    const hidden = f.rows[1]!;
    await ctx.db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, hidden.id));
    const privateId = randomUUID();
    await ctx.db.insert(issues).values({ id: privateId, companyId: f.companyId, title: "Private", visibility: "private", privacyRootIssueId: privateId, responsibleUserId: "someone-else", createdByUserId: "someone-else" });
    const ids = [f.rows[0]!.id, hidden.id, privateId, foreign.rows[0]!.id, randomUUID()];
    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: ids.join(",") }).expect(200);
    expect(res.body.map((row: { id: string }) => row.id)).toEqual([f.rows[0]!.id]);
    const empty = await request(app(f.actor)).get(url(f.companyId)).query({ ids: ids.slice(1).join(",") }).expect(200);
    expect(empty.body).toEqual([]);
    await request(app(f.actor)).get(url(foreign.companyId)).query({ ids: foreign.rows[0]!.id }).expect(403);
  });

  it("permits ordinary same-company agents and rejects task-bridge keys", async () => {
    const f = await fixture();
    const [agent] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Reader", role: "engineer", adapterType: "process" }).returning();
    const actor: Express.Request["actor"] = { type: "agent", agentId: agent!.id, companyId: f.companyId, source: "agent_key" };
    const res = await request(app(actor)).get(url(f.companyId)).query({ ids: f.rows[0]!.id }).expect(200);
    expect(res.body).toHaveLength(1);
    await request(app(actor)).get(`/api/companies/${f.companyId}/issues`).query({ view: "rows", includeReadState: "true" }).expect(403);
    await request(app({ ...actor, keyScope: { kind: "task_bridge", issueId: f.rows[0]!.id } } as Express.Request["actor"]))
      .get(url(f.companyId)).query({ ids: f.rows[0]!.id }).expect(403);
  });

  it("projects conversation readiness changes without advancing the task version", async () => {
    const f = await fixture();
    const [agent] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Chat", role: "general", adapterType: "process" }).returning();
    const issue = f.rows[0]!;
    await ctx.db.update(issues).set({ status: "in_review", assigneeAgentId: agent!.id, parentId: f.rows[1]!.id }).where(eq(issues.id, issue.id));
    const [application] = await ctx.db.insert(toolApplications).values({ companyId: f.companyId, name: "Slack", type: "chat" }).returning();
    const connectionId = randomUUID();
    await ctx.db.insert(toolConnections).values({ id: connectionId, companyId: f.companyId, applicationId: application!.id, uid: connectionId, name: "Slack", transport: "chat_sdk", connectionPurpose: "channel" });
    const endpointId = randomUUID();
    await ctx.db.insert(chatEndpoints).values({ id: endpointId, companyId: f.companyId, connectionId, provider: "slack", publicId: endpointId, assignedAgentId: agent!.id, status: "active" });
    const [conversation] = await ctx.db.insert(chatConversations).values({ companyId: f.companyId, endpointId, issueId: issue.id, externalConversationId: "channel", externalThreadId: issue.id, externalLabel: "#summary-test", state: "waiting" }).returning();
    const read = () => request(app(f.actor)).get(url(f.companyId)).query({ ids: issue.id }).expect(200);
    const waiting = (await read()).body[0];
    expect(waiting.externalConversationState).toBe("waiting");
    const children = await request(app(f.actor)).get(`/api/companies/${f.companyId}/issues`).query({
      parentId: f.rows[1]!.id, view: "rows", includeRoutineExecutions: "true", includeReadState: "true",
    }).expect(200);
    expect(children.body.map((row: { id: string }) => row.id)).toEqual([issue.id]);
    expect(children.body[0].reviewAttention?.state).toBe("none");
    const count = await request(app(f.actor)).get(url(f.companyId)).query({ ids: f.rows[1]!.id, navigation: "true" }).expect(200);
    expect(count.body[0].subtaskCount).toBe(children.body.length);
    expect((await issueServices.issueService(ctx.db).getById(issue.id))?.externalConversationState).toBe("waiting");
    await ctx.db.update(chatConversations).set({ state: "active" }).where(eq(chatConversations.id, conversation!.id));
    const active = (await read()).body[0];
    expect(active.externalConversationState).toBe("active");
    expect(active.updatedAt).toBe(waiting.updatedAt);
    const activeRows = await request(app(f.actor)).get(`/api/companies/${f.companyId}/issues`).query({
      parentId: f.rows[1]!.id, view: "rows", includeRoutineExecutions: "true", includeReadState: "true",
    }).expect(200);
    expect(activeRows.body[0].reviewAttention?.state).toBe("stalled");
  });

  it("projects the covered-blocker state so every task view picks the same queued glyph (BUG-07)", async () => {
    const f = await fixture();
    const [agent] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Builder", role: "engineer", adapterType: "process" }).returning();
    const [parent] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Parent", status: "blocked" }).returning();
    const [child] = await ctx.db.insert(issues).values({
      companyId: f.companyId, title: "Running child", identifier: "SUM-9", status: "todo", parentId: parent!.id, assigneeAgentId: agent!.id,
    }).returning();
    await ctx.db.insert(issueRelations).values({ companyId: f.companyId, issueId: child!.id, relatedIssueId: parent!.id, type: "blocks" });
    const runId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: agent!.id, status: "running", contextSnapshot: { issueId: child!.id } });
    await ctx.db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, child!.id));

    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: `${parent!.id},${f.rows[0]!.id}` }).expect(200);
    expect(res.body[0].blockerAttention).toMatchObject({ state: "covered", reason: "active_child", sampleBlockerIdentifier: "SUM-9" });
    // Only what the glyph needs: no blocker titles or IDs.
    expect(Object.keys(res.body[0].blockerAttention).sort()).toEqual([
      "attentionBlockerCount", "coveredBlockerCount", "reason", "sampleBlockerIdentifier",
      "sampleStalledBlockerIdentifier", "stalledBlockerCount", "state", "unresolvedBlockerCount",
    ]);
    expect(JSON.stringify(res.body)).not.toContain("Running child");
    expect(JSON.stringify(res.body)).not.toContain(child!.id);
    // Unblocked tasks keep the bounded summary shape.
    expect(res.body[1]).not.toHaveProperty("blockerAttention");
  });

  it("does not disclose a private blocker through a readable blocked task's summary", async () => {
    const f = await fixture();
    const [parent] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Public parent", status: "blocked" }).returning();
    const privateId = randomUUID();
    await ctx.db.insert(issues).values({
      id: privateId, companyId: f.companyId, title: "Secret blocker title", status: "todo", visibility: "private",
      privacyRootIssueId: privateId, responsibleUserId: "someone-else", createdByUserId: "someone-else",
    });
    await ctx.db.insert(issueRelations).values({ companyId: f.companyId, issueId: privateId, relatedIssueId: parent!.id, type: "blocks" });

    const res = await request(app(f.actor)).get(url(f.companyId)).query({ ids: parent!.id }).expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].blockerAttention?.state).toBeDefined();
    expect(JSON.stringify(res.body)).not.toContain("Secret blocker title");
    expect(JSON.stringify(res.body)).not.toContain(privateId);
    expect(res.body[0].blockerAttention).not.toHaveProperty("terminalBlocker");
  });

  it("matches mineParticipationIssueIds and unreadForUserCondition across exclusions, chat links, pending edges, and approval withdrawal receipts", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const day = (n: number) => new Date(`2026-01-${String(n).padStart(2, "0")}T00:00:00.000Z`);
    const [agent] = await ctx.db.insert(agents).values({
      companyId: f.companyId, name: "Helper", role: "engineer", adapterType: "process",
    }).returning();
    const [application] = await ctx.db.insert(toolApplications).values({
      companyId: f.companyId, name: "Slack", type: "chat",
    }).returning();
    const connectionId = randomUUID();
    await ctx.db.insert(toolConnections).values({
      id: connectionId, companyId: f.companyId, applicationId: application!.id,
      uid: connectionId, name: "Slack", transport: "chat_sdk", connectionPurpose: "channel",
    });
    const endpointId = randomUUID();
    await ctx.db.insert(chatEndpoints).values({
      id: endpointId, companyId: f.companyId, connectionId, provider: "slack",
      publicId: endpointId, assignedAgentId: agent!.id, status: "active",
    });

    const parentId = f.rows[0]!.id;
    const names = [
      "direct-created",
      "assigned",
      "activity-qualifying",
      "activity-cleanup-excluded",
      "activity-repair-excluded",
      "activity-routine-touch-excluded",
      "direct-comment",
      "chat-inbound-comment",
      "derived-agent-comment",
      "pending-active",
      "pending-done",
      "pending-read",
      "withdrawn-approval",
      "withdrawn-non-participant",
      "approved-receipt",
      "unreadable-private-child",
    ] as const;

    const rows = await ctx.db.insert(issues).values(names.map((title) => {
      const id = randomUUID();
      const isPrivate = title === "unreadable-private-child";
      return {
        id,
        companyId: f.companyId,
        parentId,
        title,
        status: title === "pending-done" ? "done" : "todo",
        visibility: isPrivate ? "private" : "open",
        privacyRootIssueId: isPrivate ? id : null,
        createdByUserId: ["direct-created", "pending-read", "withdrawn-approval", "approved-receipt"].includes(title) ? user : "other",
        responsibleUserId: isPrivate ? "other" : user,
        assigneeUserId: title === "assigned" ? user : null,
        createdAt: day(1),
        updatedAt: day(1),
      };
    })).returning();
    const byName = new Map(rows.map((row) => [row.title, row]));
    const id = (name: (typeof names)[number]) => byName.get(name)!.id;

    // External comments after creation on comment-driven cases so unread reflects participation.
    const externalCommentTargets: Array<(typeof names)[number]> = [
      "direct-created", "assigned", "activity-qualifying", "activity-cleanup-excluded",
      "activity-repair-excluded", "activity-routine-touch-excluded", "direct-comment",
      "chat-inbound-comment", "derived-agent-comment", "unreadable-private-child",
    ];
    await ctx.db.insert(issueComments).values(externalCommentTargets.map((name) => ({
      companyId: f.companyId, issueId: id(name), authorUserId: "other", body: "External update", createdAt: day(3),
    })));

    // Viewer comments: one direct, one linked to an inbound chat message, one derived-agent attributed.
    const [directComment, chatComment] = await ctx.db.insert(issueComments).values([
      { companyId: f.companyId, issueId: id("direct-comment"), authorUserId: user, body: "Direct human", createdAt: day(2) },
      { companyId: f.companyId, issueId: id("chat-inbound-comment"), authorUserId: user, body: "Inbound Slack", createdAt: day(2) },
      { companyId: f.companyId, issueId: id("derived-agent-comment"), authorUserId: user, derivedAuthorAgentId: agent!.id, body: "Derived agent", createdAt: day(2) },
    ]).returning();
    expect(directComment).toBeDefined();
    const [conversation] = await ctx.db.insert(chatConversations).values({
      companyId: f.companyId, endpointId, issueId: id("chat-inbound-comment"),
      externalConversationId: "chan-1", externalThreadId: id("chat-inbound-comment"), externalLabel: "#eng", state: "active",
    }).returning();
    await ctx.db.insert(chatMessageLinks).values({
      companyId: f.companyId, endpointId, conversationId: conversation!.id,
      commentId: chatComment!.id, providerMessageId: "msg-1", direction: "inbound",
    });

    await ctx.db.insert(activityLog).values([
      { companyId: f.companyId, entityType: "issue", entityId: id("activity-qualifying"), actorType: "user", actorId: user, action: "issue.updated", createdAt: day(2) },
      {
        companyId: f.companyId, entityType: "issue", entityId: id("activity-cleanup-excluded"), actorType: "user", actorId: user,
        action: "issue.recovery_action_resolved", details: { source: "source_revalidation", trigger: "read_projection" }, createdAt: day(2),
      },
      {
        companyId: f.companyId, entityType: "issue", entityId: id("activity-repair-excluded"), actorType: "user", actorId: user,
        action: "issue.updated", details: { source: "needs_you_responsibility_repair" }, createdAt: day(2),
      },
      {
        companyId: f.companyId, entityType: "issue", entityId: id("activity-routine-touch-excluded"), actorType: "user", actorId: user,
        action: "issue.inbox_touched", details: { source: "manual_routine_run" }, createdAt: day(2),
      },
      // Approval-entity withdrawal receipt (entityId is approval id, not issue id).
      {
        companyId: f.companyId, entityType: "approval", entityId: randomUUID(), actorType: "user", actorId: "other",
        action: "approval.cancelled", createdAt: day(4),
        details: { handledForUserId: user, receipt: { outcome: "withdrawn", issueId: id("withdrawn-approval") } },
      },
      {
        companyId: f.companyId, entityType: "issue", entityId: id("withdrawn-non-participant"), actorType: "user", actorId: "other",
        action: "issue.thread_interaction_withdrawn", createdAt: day(4),
        details: { handledForUserId: user, receipt: { outcome: "withdrawn", issueId: id("withdrawn-non-participant") } },
      },
      {
        companyId: f.companyId, entityType: "issue", entityId: id("approved-receipt"), actorType: "user", actorId: "other",
        action: "attention.closed", createdAt: day(4),
        details: { handledForUserId: user, receipt: { outcome: "approved", issueId: id("approved-receipt") } },
      },
    ]);

    await ctx.db.insert(issueThreadInteractions).values(["pending-active", "pending-done", "pending-read"].map((name) => ({
      companyId: f.companyId, issueId: id(name as (typeof names)[number]), kind: "request_confirmation", status: "pending",
      addresseeUserId: user, createdByUserId: "other", effectiveResolverPolicy: "anyone" as const,
      payload: { version: 1 as const, prompt: "Confirm" }, createdAt: day(3),
    })));

    await ctx.db.insert(issueReadStates).values([
      { companyId: f.companyId, issueId: id("pending-read"), userId: user, lastReadAt: day(4) },
      { companyId: f.companyId, issueId: id("withdrawn-approval"), userId: user, lastReadAt: day(2) },
      { companyId: f.companyId, issueId: id("approved-receipt"), userId: user, lastReadAt: day(2) },
    ]);

    const readableChildren = rows.filter((row) => row.title !== "unreadable-private-child");
    const participationSubquery = issueServices.mineParticipationIssueIds(ctx.db, f.companyId, user);
    const participantOracle = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(and(
        eq(issues.companyId, f.companyId),
        inArray(issues.id, readableChildren.map((row) => row.id)),
        inArray(issues.id, ctx.db.select({ id: participationSubquery.id }).from(participationSubquery)),
      ));
    const expectedParticipants = new Set(participantOracle.map((row) => row.id));

    const unreadOracle = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(and(
        eq(issues.companyId, f.companyId),
        inArray(issues.id, readableChildren.map((row) => row.id)),
        issueServices.unreadForUserCondition(f.companyId, user),
      ));
    const expectedUnread = new Set(unreadOracle.map((row) => row.id));

    expect(readableChildren.filter((row) => expectedParticipants.has(row.id)).map((row) => row.title).sort()).toEqual([
      "activity-qualifying", "approved-receipt", "assigned", "direct-comment",
      "direct-created", "pending-active", "pending-read", "withdrawn-approval",
    ]);
    expect(readableChildren.filter((row) => expectedUnread.has(row.id)).map((row) => row.title).sort()).toEqual([
      "activity-qualifying", "assigned", "direct-comment", "direct-created", "pending-active", "withdrawn-approval",
    ]);

    const res = await request(app(f.actor)).get(url(f.companyId)).query({
      ids: [parentId, ...rows.map((row) => row.id)].join(","),
      navigation: "true",
    }).expect(200);

    // Unreadable private child must be omitted from both results and parent subtask counts.
    expect(res.body.map((row: { id: string }) => row.id)).not.toContain(id("unreadable-private-child"));
    expect(res.body[0]).toMatchObject({
      id: parentId,
      subtaskCount: readableChildren.length,
      unreadSubtaskCount: expectedUnread.size,
    });
    for (const row of res.body.slice(1) as Array<{ id: string; title: string; isParticipantForMe: boolean; isUnreadForMe: boolean }>) {
      expect(row.isParticipantForMe, `participant:${row.title}`).toBe(expectedParticipants.has(row.id));
      expect(row.isUnreadForMe, `unread:${row.title}`).toBe(expectedUnread.has(row.id));
    }
  });

  it("reuses visible IDs and lightweight read-authz queries when resolving blocked-task sample identifiers", async () => {
    const f = await fixture();
    const [blockedByVisible, visibleBlocker, blockedByUnrequested, unrequestedBlocker, blockedByPrivate] = await ctx.db
      .insert(issues)
      .values([
        { companyId: f.companyId, title: "Blocked by visible", status: "blocked" },
        { companyId: f.companyId, title: "Visible blocker", identifier: "VIS-1", status: "todo" },
        { companyId: f.companyId, title: "Blocked by unrequested", status: "blocked" },
        { companyId: f.companyId, title: "Unrequested blocker", identifier: "UNR-2", status: "todo" },
        { companyId: f.companyId, title: "Blocked by private", status: "blocked" },
      ])
      .returning();
    const privateBlockerId = randomUUID();
    await ctx.db.insert(issues).values({
      id: privateBlockerId, companyId: f.companyId, title: "Private blocker", identifier: "SEC-3",
      status: "todo", visibility: "private", privacyRootIssueId: privateBlockerId,
      createdByUserId: "someone-else", responsibleUserId: "someone-else",
    });
    await ctx.db.insert(issueRelations).values([
      { companyId: f.companyId, issueId: visibleBlocker!.id, relatedIssueId: blockedByVisible!.id, type: "blocks" },
      { companyId: f.companyId, issueId: unrequestedBlocker!.id, relatedIssueId: blockedByUnrequested!.id, type: "blocks" },
      { companyId: f.companyId, issueId: privateBlockerId, relatedIssueId: blockedByPrivate!.id, type: "blocks" },
    ]);

    const queries: string[] = [];
    const observedDb = drizzle(ctx.db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof ctx.db;
    const observedApp = express();
    observedApp.use(express.json());
    observedApp.use((req, _res, next) => { req.actor = f.actor as Express.Request["actor"]; next(); });
    observedApp.use("/api", issueRoutes(observedDb, {} as never));
    observedApp.use(errorHandler);

    // 1. Sampled blocker already in visible IDs: no second summary or display-status query.
    queries.length = 0;
    const onlyVisibleRes = await request(observedApp)
      .get(url(f.companyId))
      .query({ ids: `${blockedByVisible!.id},${visibleBlocker!.id}` })
      .expect(200);
    expect(onlyVisibleRes.body[0].blockerAttention).toMatchObject({ sampleBlockerIdentifier: "VIS-1" });
    expect(onlyVisibleRes.body[0]).not.toHaveProperty("executionRunId");
    expect(queries.filter((q) => q.includes("chat_conversations"))).toHaveLength(1);
    // Blocked summary rows already carry node fields, so blocker attention does not re-query issues for blocked roots.
    expect(
      queries.filter((q) => q.startsWith('select "id", "company_id", "parent_id", "identifier", "title", "status", "execution_run_id"')),
    ).toHaveLength(0);
    const plainTiming = onlyVisibleRes.headers["server-timing"] ?? "";
    expect(plainTiming).toMatch(/paperclip_summaries;dur=\d+\.\d/);
    expect(plainTiming).toMatch(/summaries_access;dur=\d+\.\d/);
    expect(plainTiming).toMatch(/summaries_summaries;dur=\d+\.\d/);
    expect(plainTiming).toMatch(/summaries_blocker_attention;dur=\d+\.\d/);

    const navTimingRes = await request(observedApp)
      .get(url(f.companyId))
      .query({ ids: `${blockedByVisible!.id},${visibleBlocker!.id}`, navigation: "true" })
      .expect(200);
    expect(navTimingRes.headers["server-timing"] ?? "").toMatch(/summaries_navigation;dur=\d+\.\d/);

    // 2. Mix of visible, unrequested-readable, and private blockers: still only ONE display-status summary query.
    queries.length = 0;
    const mixedRes = await request(observedApp)
      .get(url(f.companyId))
      .query({ ids: `${blockedByVisible!.id},${visibleBlocker!.id},${blockedByUnrequested!.id},${blockedByPrivate!.id}` })
      .expect(200);
    const byId = new Map<string, { blockerAttention?: { sampleBlockerIdentifier: string | null } }>(
      mixedRes.body.map((row: { id: string }) => [row.id, row]),
    );
    expect(byId.get(blockedByVisible!.id)?.blockerAttention?.sampleBlockerIdentifier).toBe("VIS-1");
    expect(byId.get(blockedByUnrequested!.id)?.blockerAttention?.sampleBlockerIdentifier).toBe("UNR-2");
    expect(byId.get(blockedByPrivate!.id)?.blockerAttention?.sampleBlockerIdentifier).toBeNull();
    expect(JSON.stringify(mixedRes.body)).not.toContain("SEC-3");
    // Only the initial listIssueSummaries query computes displayStatus/externalConversationState.
    expect(queries.filter((q) => q.includes("chat_conversations"))).toHaveLength(1);
  });

  it("uses activity_log_company_handled_for_created_idx in navigation flags under force_generic_plan", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const [task] = await ctx.db.insert(issues).values({
      companyId: f.companyId,
      title: "Withdrawn receipt navigation task",
      status: "todo",
      createdByUserId: user,
      responsibleUserId: user,
    }).returning();
    await ctx.db.insert(issueReadStates).values({
      companyId: f.companyId,
      issueId: task!.id,
      userId: user,
      lastReadAt: new Date(Date.now() - 3600_000),
    });
    await ctx.db.execute(sql`
      insert into ${activityLog} (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select ${f.companyId}::uuid, 'user', 'other', 'issue.updated', 'issue', ${task!.id}, '{"status":"todo"}'::jsonb,
        now() - (n * interval '1 second')
      from generate_series(1, 1500) n
    `);
    await ctx.db.insert(activityLog).values({
      companyId: f.companyId,
      actorType: "user",
      actorId: "other",
      action: "issue.thread_interaction_withdrawn",
      entityType: "issue",
      entityId: task!.id,
      details: { handledForUserId: user, receipt: { outcome: "withdrawn", issueId: task!.id } },
    });
    await ctx.db.execute(sql`analyze ${activityLog}`);

    let capturedSql: SQL | null = null;
    const executeSpy = vi.spyOn(ctx.db, "execute").mockImplementation((async (query: unknown) => {
      capturedSql = query as SQL;
      return [] as never;
    }) as unknown as typeof ctx.db.execute);
    try {
      await listIssueNavigationState(ctx.db, f.companyId, [task!.id], sql`true`, user);
    } finally {
      executeSpy.mockRestore();
    }

    expect(capturedSql).not.toBeNull();
    const dialect = new PgDialect();
    const { sql: queryText, params } = dialect.sqlToQuery(capturedSql!);
    const formattedParams = params.map((param) => {
      if (typeof param === "number") return String(param);
      if (typeof param === "boolean") return param ? "true" : "false";
      if (param instanceof Date) return `'${param.toISOString()}'`;
      if (Array.isArray(param)) return `'{${param.map((p) => `"${String(p).replaceAll('"', '\\"').replaceAll("'", "''")}"`).join(",")}}'`;
      if (typeof param === "string") return `'${param.replaceAll("'", "''")}'`;
      throw new Error(`Unsupported param type: ${typeof param}`);
    }).join(", ");

    const plan = await ctx.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
      await tx.execute(sql.raw(`PREPARE q_nav_flags_generic AS ${queryText}`));
      const rows = await tx.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE q_nav_flags_generic(${formattedParams})`));
      await tx.execute(sql.raw("DEALLOCATE q_nav_flags_generic"));
      return rows.map((row) => String(Object.values(row)[0])).join("\n");
    });

    expect(plan).toContain("activity_log_company_handled_for_created_idx");
  });

  it("does not scan historical withdrawal receipts when a participant task has never been read", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const [neverReadTask, readTask, withdrawnNeverReadTask] = await ctx.db.insert(issues).values([
      { companyId: f.companyId, title: "Never read task", status: "todo", createdByUserId: user, responsibleUserId: user },
      { companyId: f.companyId, title: "Read task", status: "todo", createdByUserId: user, responsibleUserId: user },
      { companyId: f.companyId, title: "Withdrawn never read", status: "todo", createdByUserId: user, responsibleUserId: user },
    ]).returning();
    await ctx.db.insert(issueReadStates).values({
      companyId: f.companyId,
      issueId: readTask!.id,
      userId: user,
      lastReadAt: new Date(Date.now() - 3600_000),
    });
    // 600 historical withdrawal receipts for unrelated tasks 30..630 hours ago.
    await ctx.db.execute(sql`
      insert into ${activityLog} (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      select ${f.companyId}::uuid, 'user', 'other', 'issue.thread_interaction_withdrawn', 'issue', gen_random_uuid()::text,
        jsonb_build_object(
          'handledForUserId', ${user}::text,
          'receipt', jsonb_build_object('outcome', 'withdrawn', 'issueId', gen_random_uuid()::text)
        ),
        now() - ((n + 30) * interval '1 hour')
      from generate_series(1, 600) n
    `);
    // One fresh withdrawal receipt on the unread task created after the task itself.
    await ctx.db.insert(activityLog).values({
      companyId: f.companyId,
      actorType: "user",
      actorId: "other",
      action: "issue.thread_interaction_withdrawn",
      entityType: "issue",
      entityId: withdrawnNeverReadTask!.id,
      details: { handledForUserId: user, receipt: { outcome: "withdrawn", issueId: withdrawnNeverReadTask!.id } },
      createdAt: new Date(Date.now() + 5_000),
    });
    await ctx.db.execute(sql`analyze ${activityLog}`);

    // Parity check: neverReadTask and readTask are not unread; withdrawnNeverReadTask IS unread.
    const nav = await listIssueNavigationState(
      ctx.db,
      f.companyId,
      [neverReadTask!.id, readTask!.id, withdrawnNeverReadTask!.id],
      sql`true`,
      user,
    );
    expect(nav.get(neverReadTask!.id)?.isUnreadForMe).toBe(false);
    expect(nav.get(readTask!.id)?.isUnreadForMe).toBe(false);
    expect(nav.get(withdrawnNeverReadTask!.id)?.isUnreadForMe).toBe(true);

    // Plan check on [neverReadTask, readTask] (no fresh withdrawal receipt):
    // must still use activity_log_company_handled_for_created_idx AND must NOT scan the 600 old receipts.
    let capturedSql: SQL | null = null;
    const executeSpy = vi.spyOn(ctx.db, "execute").mockImplementation((async (query: unknown) => {
      capturedSql = query as SQL;
      return [] as never;
    }) as unknown as typeof ctx.db.execute);
    try {
      await listIssueNavigationState(ctx.db, f.companyId, [neverReadTask!.id, readTask!.id], sql`true`, user);
    } finally {
      executeSpy.mockRestore();
    }
    const dialect = new PgDialect();
    const { sql: queryText, params } = dialect.sqlToQuery(capturedSql!);
    const formattedParams = params.map((param) => {
      if (typeof param === "number") return String(param);
      if (typeof param === "boolean") return param ? "true" : "false";
      if (param instanceof Date) return `'${param.toISOString()}'`;
      if (Array.isArray(param)) return `'{${param.map((p) => `"${String(p).replaceAll('"', '\\"').replaceAll("'", "''")}"`).join(",")}}'`;
      if (typeof param === "string") return `'${param.replaceAll("'", "''")}'`;
      throw new Error(`Unsupported param type: ${typeof param}`);
    }).join(", ");

    const planJson = await ctx.db.transaction(async (tx) => {
      await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
      await tx.execute(sql.raw(`PREPARE q_nav_never_read AS ${queryText}`));
      const rows = await tx.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE q_nav_never_read(${formattedParams})`));
      await tx.execute(sql.raw("DEALLOCATE q_nav_never_read"));
      const raw = Object.values(rows[0] ?? {})[0];
      return (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ Plan: Record<string, unknown> }>;
    });

    type ExplainNode = {
      "Index Name"?: string;
      "Index Cond"?: string;
      "Actual Rows"?: number;
      "Actual Loops"?: number;
      "Rows Removed by Filter"?: number;
      "Rows Removed by Index Recheck"?: number;
      Plans?: ExplainNode[];
    };
    const findIndexScanNodes = (node: ExplainNode): ExplainNode[] => {
      const matches = node["Index Name"] === "activity_log_company_handled_for_created_idx" ? [node] : [];
      for (const child of node.Plans ?? []) {
        matches.push(...findIndexScanNodes(child));
      }
      return matches;
    };
    const scanNodes = findIndexScanNodes(planJson[0]!.Plan as ExplainNode);
    expect(scanNodes.length, JSON.stringify(planJson, null, 2)).toBeGreaterThan(0);
    for (const scanNode of scanNodes) {
      expect(scanNode["Index Cond"] ?? "", JSON.stringify(scanNode)).toMatch(/created_at\s*>/);
      const loops = scanNode["Actual Loops"] ?? 1;
      const totalReturned = (scanNode["Actual Rows"] ?? 0) * loops;
      const totalFiltered = ((scanNode["Rows Removed by Filter"] ?? 0) + (scanNode["Rows Removed by Index Recheck"] ?? 0)) * loops;
      expect(totalReturned, JSON.stringify(scanNode)).toBeLessThan(10);
      expect(totalFiltered, JSON.stringify(scanNode)).toBeLessThan(10);
    }
  });

  it("short-circuits plain blocked tasks in summaries while preserving exact blocker-attention parity across relations, children, approvals, interactions, and active runs/wakes", async () => {
    const f = await fixture();
    const user = f.actor.userId!;
    const [agent] = await ctx.db.insert(agents).values({
      companyId: f.companyId, name: "Worker", role: "engineer", adapterType: "process",
    }).returning();

    const [
      plainBlocked,
      activeRunBlocked,
      activeWakeBlocked,
      staleWakeBlocked,
      relationBlocked,
      todoBlocker,
      interactionChildBlocked,
      approvalChildBlocked,
      doneRelationBlocked,
      doneBlocker,
    ] = await ctx.db.insert(issues).values([
      { companyId: f.companyId, title: "Plain blocked", status: "blocked" },
      { companyId: f.companyId, title: "Active run blocked", status: "blocked", assigneeAgentId: agent!.id },
      { companyId: f.companyId, title: "Active wake blocked", status: "blocked", assigneeAgentId: agent!.id },
      { companyId: f.companyId, title: "Stale wake blocked", status: "blocked", assigneeAgentId: agent!.id },
      { companyId: f.companyId, title: "Relation blocked", status: "blocked" },
      { companyId: f.companyId, title: "Todo blocker", identifier: "BLK-1", status: "todo" },
      { companyId: f.companyId, title: "Interaction child blocked", status: "blocked" },
      { companyId: f.companyId, title: "Approval child blocked", status: "blocked" },
      { companyId: f.companyId, title: "Done relation blocked", status: "blocked" },
      { companyId: f.companyId, title: "Done blocker", identifier: "BLK-2", status: "done" },
    ]).returning();

    const [interactionChild, approvalChild] = await ctx.db.insert(issues).values([
      { companyId: f.companyId, title: "Interaction child", identifier: "CHD-1", status: "todo", parentId: interactionChildBlocked!.id, assigneeAgentId: agent!.id },
      { companyId: f.companyId, title: "Approval child", identifier: "CHD-2", status: "todo", parentId: approvalChildBlocked!.id },
    ]).returning();

    const runningRunId = randomUUID();
    const failedRunId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values([
      { id: runningRunId, companyId: f.companyId, agentId: agent!.id, status: "running", contextSnapshot: { issueId: activeRunBlocked!.id } },
      { id: failedRunId, companyId: f.companyId, agentId: agent!.id, status: "failed", contextSnapshot: { issueId: staleWakeBlocked!.id } },
    ]);
    await ctx.db.update(issues).set({ executionRunId: runningRunId }).where(eq(issues.id, activeRunBlocked!.id));
    await ctx.db.insert(agentWakeupRequests).values([
      { companyId: f.companyId, agentId: agent!.id, source: "assignment", status: "queued", payload: { issueId: activeWakeBlocked!.id } },
      { companyId: f.companyId, agentId: agent!.id, source: "assignment", status: "deferred_issue_execution", runId: failedRunId, payload: { issueId: staleWakeBlocked!.id } },
    ]);
    await ctx.db.insert(issueRelations).values([
      { companyId: f.companyId, issueId: todoBlocker!.id, relatedIssueId: relationBlocked!.id, type: "blocks" },
      { companyId: f.companyId, issueId: doneBlocker!.id, relatedIssueId: doneRelationBlocked!.id, type: "blocks" },
    ]);
    await ctx.db.insert(issueThreadInteractions).values({
      companyId: f.companyId, issueId: interactionChild!.id, kind: "request_confirmation", status: "pending",
      addresseeUserId: user, effectiveResolverPolicy: "human_only", continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Confirm child" },
    });
    const [approval] = await ctx.db.insert(approvals).values({
      companyId: f.companyId, type: "hire_agent", status: "pending", payload: { name: "New" },
    }).returning();
    await ctx.db.insert(issueApprovals).values({
      companyId: f.companyId, issueId: approvalChild!.id, approvalId: approval!.id,
    });

    const allBlocked = [
      plainBlocked!, { ...activeRunBlocked!, executionRunId: runningRunId }, activeWakeBlocked!, staleWakeBlocked!,
      relationBlocked!, interactionChildBlocked!, approvalChildBlocked!, doneRelationBlocked!,
    ];

    // 1. Exact parity against full canonical listBlockerAttention traversal (preloaded: {} bypasses the fast-path probe).
    const oracle = await issueServices.issueService(ctx.db).listBlockerAttention(
      f.companyId,
      allBlocked,
      undefined,
      { preloaded: {} },
    );
    const res = await request(app(f.actor))
      .get(url(f.companyId))
      .query({ ids: allBlocked.map((r) => r.id).join(",") })
      .expect(200);
    for (const row of res.body as Array<{ id: string; title: string; blockerAttention: Record<string, unknown> }>) {
      const expected = oracle.get(row.id)!;
      expect(row.blockerAttention, row.title).toEqual({
        state: expected.state,
        reason: expected.reason,
        unresolvedBlockerCount: expected.unresolvedBlockerCount,
        coveredBlockerCount: expected.coveredBlockerCount,
        stalledBlockerCount: expected.stalledBlockerCount,
        attentionBlockerCount: expected.attentionBlockerCount,
        sampleBlockerIdentifier: expected.sampleBlockerIdentifier,
        sampleStalledBlockerIdentifier: expected.sampleStalledBlockerIdentifier,
      });
    }

    // 2. Short-circuit: plain blocked batch (no unresolved relations or open children) resolves in 1 blocker probe query without BFS/evidence fanout.
    const queries: string[] = [];
    const observedDb = drizzle(ctx.db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } }) as typeof ctx.db;
    const observedApp = express();
    observedApp.use(express.json());
    observedApp.use((req, _res, next) => { req.actor = f.actor as Express.Request["actor"]; next(); });
    observedApp.use("/api", issueRoutes(observedDb, {} as never));
    observedApp.use(errorHandler);

    const plainIds = [plainBlocked!.id, activeRunBlocked!.id, activeWakeBlocked!.id, staleWakeBlocked!.id, doneRelationBlocked!.id];
    const plainRes = await request(observedApp)
      .get(url(f.companyId))
      .query({ ids: plainIds.join(",") })
      .expect(200);
    const blockerQueries = queries.filter((q) => !q.includes("chat_conversations"));
    expect(blockerQueries.filter((q) => q.includes("blocked_roots"))).toHaveLength(1);
    expect(blockerQueries.filter((q) => q.includes("issue_relations"))).toHaveLength(1);
    expect(blockerQueries.some((q) => q.includes("issue_thread_interactions"))).toBe(false);
    expect(blockerQueries.some((q) => q.includes("issue_approvals"))).toBe(false);
    expect(blockerQueries.some((q) => q.includes("issue_recovery_actions"))).toBe(false);
    const byId = new Map<string, { blockerAttention: { state: string; reason: string | null } }>(
      plainRes.body.map((r: { id: string }) => [r.id, r]),
    );
    expect(byId.get(plainBlocked!.id)?.blockerAttention).toMatchObject({ state: "needs_attention", reason: "attention_required" });
    expect(byId.get(activeRunBlocked!.id)?.blockerAttention).toMatchObject({ state: "covered", reason: null });
    expect(byId.get(activeWakeBlocked!.id)?.blockerAttention).toMatchObject({ state: "covered", reason: null });
    expect(byId.get(staleWakeBlocked!.id)?.blockerAttention).toMatchObject({ state: "needs_attention", reason: "attention_required" });
    expect(byId.get(doneRelationBlocked!.id)?.blockerAttention).toMatchObject({ state: "needs_attention", reason: "attention_required" });
  });
});
