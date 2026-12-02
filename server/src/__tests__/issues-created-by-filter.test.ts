import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { agents, issueInboxArchives, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { describeEmbeddedPostgres, resetCompanyIssueFixtures, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("issue list createdByUserId filter", () => {
  const ctx = useEmbeddedPostgres("paperclip-created-by-filter-", {
    resetEach: async (db) => {
      await db.delete(issueInboxArchives);
      await db.delete(issues);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
    },
  });

  async function seed() {
    const seeded = await seedCompanyWithBoardAccess(ctx.db, "Created by filter");
    const other = await seedCompanyWithBoardAccess(ctx.db, "Other company");
    const { companyId, userId } = seeded;
    const [agent] = await ctx.db.insert(agents).values({ companyId, name: "Worker", role: "engineer", adapterType: "process" }).returning();
    const at = (day: number) => new Date(Date.UTC(2026, 10, day));
    const mine = {
      todo: randomUUID(), done: randomUUID(), cancelled: randomUUID(), archived: randomUUID(), routine: randomUUID(),
    };
    await ctx.db.insert(issues).values([
      { id: mine.todo, companyId, title: "Mine todo", status: "todo", createdByUserId: userId, assigneeAgentId: agent!.id, createdAt: at(5) },
      { id: mine.done, companyId, title: "Mine done", status: "done", createdByUserId: userId, createdAt: at(1) },
      { id: mine.cancelled, companyId, title: "Mine cancelled", status: "cancelled", createdByUserId: userId, createdAt: at(3) },
      { id: mine.archived, companyId, title: "Mine archived", status: "in_review", createdByUserId: userId, createdAt: at(4) },
      { id: mine.routine, companyId, title: "Mine manual routine run", status: "todo", createdByUserId: userId, originKind: "routine_execution", createdAt: at(2) },
      { companyId, title: "Someone else's", status: "todo", createdByUserId: "other-user", assigneeUserId: userId, createdAt: at(6) },
      { companyId, title: "Agent-created", status: "todo", createdByAgentId: agent!.id, assigneeUserId: userId, createdAt: at(7) },
      { companyId, title: "No creator", status: "done", createdAt: at(8) },
      { companyId: other.companyId, title: "Other company, same user id", status: "todo", createdByUserId: userId, createdAt: at(9) },
    ]);
    await ctx.db.insert(issueInboxArchives).values({ companyId, issueId: mine.archived, userId });
    return { ...seeded, mine };
  }

  it("returns exactly the issues the board user created, in every status and including inbox-archived ones", async () => {
    const { companyId, userId, actor, mine } = await seed();
    const app = routeApp(ctx.db, actor, issueRoutes);
    const path = `/api/companies/${companyId}/issues`;
    const expected = Object.values(mine).sort();
    for (const view of ["", "&view=compact", "&view=index", "&view=rows"]) {
      for (const who of ["me", userId]) {
        const res = await request(app).get(`${path}?createdByUserId=${encodeURIComponent(who)}&includeRoutineExecutions=true${view}`).expect(200);
        expect(res.body.map((issue: { id: string }) => issue.id).sort()).toEqual(expected);
      }
    }
    const other = await request(app).get(`${path}?createdByUserId=other-user`).expect(200);
    expect(other.body.map((issue: { title: string }) => issue.title)).toEqual(["Someone else's"]);
    const unfiltered = await request(app).get(`${path}?includeRoutineExecutions=true`).expect(200);
    expect(unfiltered.body).toHaveLength(8);
  });

  it("sorts newest first and composes with the status filter", async () => {
    const { companyId, actor, mine } = await seed();
    const app = routeApp(ctx.db, actor, issueRoutes);
    const path = `/api/companies/${companyId}/issues`;
    const newest = await request(app).get(`${path}?createdByUserId=me&includeRoutineExecutions=true&sortField=created&sortDir=desc&view=index`).expect(200);
    expect(newest.body.map((issue: { id: string }) => issue.id)).toEqual([mine.todo, mine.archived, mine.cancelled, mine.routine, mine.done]);
    const closed = await request(app).get(`${path}?createdByUserId=me&status=done,cancelled`).expect(200);
    expect(closed.body.map((issue: { id: string }) => issue.id).sort()).toEqual([mine.done, mine.cancelled].sort());
  });

  it("filters the service list and count the same way", async () => {
    const { companyId, userId, mine } = await seed();
    const svc = issueService(ctx.db);
    const listed = await svc.list(companyId, { createdByUserId: userId, includeRoutineExecutions: true });
    expect(listed.map((issue) => issue.id).sort()).toEqual(Object.values(mine).sort());
    expect(await svc.count(companyId, { createdByUserId: userId, includeRoutineExecutions: true })).toBe(5);
    expect(await svc.count(companyId, { createdByUserId: userId, status: "todo", includeRoutineExecutions: true })).toBe(2);
  });
});
