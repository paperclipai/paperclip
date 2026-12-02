import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, heartbeatRuns, issueComments, issues, linearProjectLinks, projects } from "@paperclipai/db";
import { runFailureTicketService } from "../services/run-failure-tickets.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("run failure tickets", () => {
  const ctx = useEmbeddedPostgres("run-failure-tickets-");

  async function seed() {
    const { companyId } = await seedCompanyWithBoardAccess(ctx.db, "Run tickets");
    const agentId = randomUUID();
    await ctx.db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer" });
    const start = new Date();
    const syncProject = vi.fn(async () => {});
    const service = () => runFailureTicketService(ctx.db, {
      publicBaseUrl: "https://paperclip.example",
      syncProject,
    });
    return {
      companyId, agentId, syncProject, service,
      poll: (seconds: number) => service().poll(new Date(start.getTime() + seconds * 1000)),
      async run(seconds: number, overrides: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
        const [run] = await ctx.db.insert(heartbeatRuns).values({
          companyId, agentId, status: "failed", errorCode: "command_failed",
          error: "Worker lost connection", finishedAt: new Date(start.getTime() + seconds * 1000),
          ...overrides,
        }).returning();
        return run!;
      },
      tickets: () => ctx.db.select().from(issues).where(and(
        eq(issues.companyId, companyId), eq(issues.originKind, "run_failure"),
      )),
      comments: () => ctx.db.select().from(issueComments).where(eq(issueComments.companyId, companyId)),
    };
  }

  it("skips history, allowance failures, stopped runs, and scheduled retries", async () => {
    const s = await seed();
    await s.run(-1);
    await s.poll(0);
    await s.run(1, { errorCode: "native_provider_usage_limit" });
    await s.run(2, { errorCode: "quota_exhausted" });
    await s.run(3, { error: "Terminal limit failure: hit the 5-hour limit" });
    await s.run(4, { error: "usageLimitExceeded" });
    await s.run(5, { status: "cancelled" });
    await s.run(6, { status: "interrupted" });
    await s.run(7, { status: "succeeded" });
    await s.run(8, { status: "scheduled_retry" });
    await s.run(9, { scheduledRetryAt: new Date(Date.now() + 86_400_000) });
    const retryable = await s.run(10);
    const retry = await s.run(11, { status: "scheduled_retry", retryOfRunId: retryable.id, invocationSource: "automation" });
    await s.poll(60);
    expect(await s.tickets()).toEqual([]);
    await ctx.db.update(heartbeatRuns).set({ status: "timed_out" }).where(eq(heartbeatRuns.id, retry.id));
    await s.poll(120);
    expect(await s.tickets()).toEqual([expect.objectContaining({ description: expect.stringContaining("The agent run timed out.") })]);
  });

  it("deduplicates by normalized cause and batches repeats across service instances", async () => {
    const s = await seed();
    await s.poll(0);
    await s.run(1, { error: `Worker lost connection {"commandId":"${randomUUID()}"} at 2026-11-30T01:02:03.111Z for pid 123` });
    const repeat = await s.run(2, { error: `Worker lost connection {"commandId":"${randomUUID()}"} at 2026-12-01T11:22:33.222Z for pid 456` });
    await s.run(3, { error: "Worker could not initialize" });
    await s.poll(60);
    const tickets = await s.tickets();
    expect(tickets).toHaveLength(2);
    const repeated = tickets.find(ticket => ticket.title.includes("lost connection"))!;
    expect(repeated).toMatchObject({ priority: "high", assigneeAgentId: null, assigneeUserId: null, parentId: null, projectId: null });
    expect(await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, s.companyId))).toEqual([]);
    expect(await s.comments()).toEqual([expect.objectContaining({
      issueId: repeated.id, body: expect.stringContaining(`1 more failure, latest at ${repeat.finishedAt!.toISOString()}, run ${repeat.id}`),
    })]);

    await s.run(61, { error: `Worker lost connection {"commandId":"${randomUUID()}"} at 2026-12-01T12:22:33.222Z for pid 789` });
    await s.poll(120);
    expect(await s.comments()).toHaveLength(1);
    await s.poll(3661);
    await s.poll(3721);
    expect(await s.tickets()).toHaveLength(2);
    expect(await s.comments()).toHaveLength(2);
    expect((await s.comments()).every(comment => comment.body.startsWith("1 more failure,"))).toBe(true);
  });

  it("opens a fresh ticket after closure and never files a ticket about its own work", async () => {
    const s = await seed();
    await s.poll(0);
    await s.run(1);
    await s.poll(60);
    const [original] = await s.tickets();
    await ctx.db.update(issues).set({ status: "done" }).where(eq(issues.id, original!.id));
    await s.run(61);
    await s.run(62, { error: "Recursive failure", contextSnapshot: { issue_id: original!.id } });
    await s.poll(120);
    await s.poll(180);
    expect((await s.tickets()).map(ticket => ticket.status).sort()).toEqual(["done", "todo"]);
    expect(await s.comments()).toHaveLength(0);
  });

  it("uses the most recently linked project and requests one immediate sync after committing", async () => {
    const s = await seed();
    await s.poll(0);
    const [older, newer] = [randomUUID(), randomUUID()];
    for (const [index, id] of [older!, newer!].entries()) {
      await ctx.db.insert(projects).values({ id, companyId: s.companyId, name: `Linked project ${index}` });
      await ctx.db.insert(linearProjectLinks).values({
        companyId: s.companyId, projectId: id, linearProjectId: `lin-${index}`, linearProjectName: "Linked",
        linearTeamId: "team", linearTeamKey: "TEAM", linkedAt: new Date(Date.now() - (2 - index) * 1000),
      });
    }
    const run = await s.run(1, { stderrExcerpt: "Bearer abcdef0123456789\nProcess exited unexpectedly" });
    const visibleAtSync = vi.fn(s.tickets);
    s.syncProject.mockImplementation(async () => { await visibleAtSync(); });
    await Promise.all([s.poll(60), s.poll(60)]);
    expect(s.syncProject).toHaveBeenCalledExactlyOnceWith(s.companyId, newer);
    expect(await visibleAtSync.mock.results[0]?.value).toHaveLength(1);
    const [ticket] = await s.tickets();
    expect(ticket?.projectId).toBe(newer);
    expect(ticket?.description).toContain(`https://paperclip.example/`);
    expect(ticket?.description).toContain(`/agents/${s.agentId}/runs/${run.id}`);
    expect(ticket?.description).toContain("+++ Details");
    expect(ticket?.description).toContain("Process exited unexpectedly");
    expect(ticket?.description).not.toContain("abcdef0123456789");
  });

  it("limits new tickets per rolling hour and counts capped failures once retried", async () => {
    const s = await seed();
    await s.poll(0);
    for (const cause of "abcdefghijk") await s.run(1, { error: `Boot failure at stage ${cause}` });
    await s.poll(60);
    expect(await s.tickets()).toHaveLength(10);
    await s.poll(120);
    expect(await s.tickets()).toHaveLength(10);
    await s.poll(3661);
    expect(await s.tickets()).toHaveLength(11);
    expect(await s.comments()).toHaveLength(0);
  });
});
