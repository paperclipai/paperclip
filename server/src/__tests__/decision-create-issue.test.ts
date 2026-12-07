import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { agents, authUsers, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { decisionService } from "../services/decisions.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("decision child creation transactions", () => {
  const ctx = useEmbeddedPostgres("paperclip-decision-create-issue-");

  it.each(["target", "explicit"] as const)("creates a child under the %s parent", async parent => {
    vi.stubEnv("PAPERCLIP_DECISION_SIGNING_SECRET", "0123456789abcdef0123456789abcdef");
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Decision child");
    const agentId = randomUUID();
    const runId = randomUUID();
    const originIssueId = randomUUID();
    const targetIssueId = randomUUID();
    const now = new Date();
    await ctx.db.insert(authUsers).values({
      id: userId,
      name: "Decider",
      email: `${userId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(agents).values({
      id: agentId, companyId, name: "Proposer", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await ctx.db.insert(issues).values([
      { id: originIssueId, companyId, title: "Origin", status: "in_progress", priority: "medium", assigneeAgentId: agentId, responsibleUserId: userId },
      { id: targetIssueId, companyId, title: "Target", status: "todo", priority: "medium", responsibleUserId: userId },
    ]);
    await ctx.db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", responsibleUserId: userId,
      contextSnapshot: { issueId: originIssueId },
    });
    const parentId = parent === "target" ? targetIssueId : originIssueId;
    const created = await decisionService(ctx.db, { wakeOriginAgent: async () => {} }).create({
      companyId,
      actor: {
        type: "agent", companyId, agentId, runId, source: "agent_jwt",
        onBehalfOfUserId: userId,
        onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
      },
      agentId,
      runId,
      title: "Create child?",
      body: "Body",
      options: [{ id: "yes", label: "Yes", effects: [{
        type: "create_issue", targetIssueId, staleness: "lenient",
        draft: { title: "Decision child", ...(parent === "explicit" ? { parentId } : {}) },
      }] }],
    });
    const effectDb = createDb(ctx.connectionString, {
      maxConnections: 2,
      statementTimeoutMs: 1000,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    try {
      const svc = decisionService(effectDb, { wakeOriginAgent: async () => {} });
      const input = {
        id: created.id,
        optionId: "yes",
        idempotencyKey: "create-child",
        decidedByUserId: userId,
        userActor: actor,
      };
      const result = await svc.decide(input);
      expect(result.executions).toMatchObject([{ status: "executed", result: { issueId: expect.any(String) } }]);
      expect(result.executionStatus).toBe("succeeded");
      const children = await ctx.db.select().from(issues).where(eq(issues.parentId, parentId));
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({ title: "Decision child", companyId });
      await svc.decide(input);
      expect(await ctx.db.select().from(issues).where(eq(issues.parentId, parentId))).toHaveLength(1);
    } finally {
      await effectDb.$client.end({ timeout: 1 });
      vi.unstubAllEnvs();
    }
  });
});
