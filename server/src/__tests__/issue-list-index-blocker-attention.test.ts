import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("issue list index blocker attention", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-list-index-blocker-attention-");
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce"; });
  afterAll(() => {
    if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy;
  });

  it("carries blockerAttention for blocked rows in the index projection", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Index blocker attention");
    const [agent] = await ctx.db.insert(agents).values({
      companyId, name: "Builder", role: "engineer", adapterType: "process",
    }).returning();
    const [parent] = await ctx.db.insert(issues).values({
      companyId, title: "Covered blocked", status: "blocked", priority: "medium",
    }).returning();
    const [child] = await ctx.db.insert(issues).values({
      companyId, title: "Running child", identifier: "IDX-9", status: "todo", priority: "medium",
      parentId: parent!.id, assigneeAgentId: agent!.id,
    }).returning();
    await ctx.db.insert(issueRelations).values({
      companyId, issueId: child!.id, relatedIssueId: parent!.id, type: "blocks",
    });
    const runId = randomUUID();
    await ctx.db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: agent!.id, status: "running", contextSnapshot: { issueId: child!.id },
    });
    await ctx.db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, child!.id));
    await ctx.db.insert(issues).values({
      companyId, title: "Plain todo", status: "todo", priority: "medium",
    });

    const res = await request(routeApp(ctx.db, actor, issueRoutes))
      .get(`/api/companies/${companyId}/issues?view=index`)
      .expect(200);
    const byTitle = new Map((res.body as Array<{ title: string; blockerAttention?: unknown }>).map((row) => [row.title, row]));
    expect(byTitle.get("Covered blocked")?.blockerAttention).toMatchObject({
      state: "covered", reason: "active_child", sampleBlockerIdentifier: "IDX-9",
    });
    expect(byTitle.get("Plain todo")).not.toHaveProperty("blockerAttention");
  });

  it("does not disclose a private blocker through an index row", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Index private blocker");
    const [parent] = await ctx.db.insert(issues).values({
      companyId, title: "Public blocked", status: "blocked", priority: "medium",
    }).returning();
    const privateId = randomUUID();
    await ctx.db.insert(issues).values({
      id: privateId, companyId, title: "Secret blocker title", status: "todo", priority: "medium",
      visibility: "private", privacyRootIssueId: privateId,
      responsibleUserId: "someone-else", createdByUserId: "someone-else",
    });
    await ctx.db.insert(issueRelations).values({
      companyId, issueId: privateId, relatedIssueId: parent!.id, type: "blocks",
    });

    const res = await request(routeApp(ctx.db, actor, issueRoutes))
      .get(`/api/companies/${companyId}/issues?view=index`)
      .expect(200);
    const row = (res.body as Array<{ id: string; blockerAttention?: Record<string, unknown> }>)
      .find((item) => item.id === parent!.id);
    expect(row?.blockerAttention?.state).toBeDefined();
    expect(row?.blockerAttention).not.toHaveProperty("terminalBlocker");
    expect(JSON.stringify(res.body)).not.toContain("Secret blocker title");
    expect(JSON.stringify(res.body)).not.toContain(privateId);
  });
});
