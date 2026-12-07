import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { agents, authUsers, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { decisionService } from "../services/decisions.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("decision child issue transactions", () => {
  const ctx = useEmbeddedPostgres("paperclip-decision-child-");

  it.each([false, true])("creates a child under its locked parent (explicit parent: %s)", async explicitParent => {
    const { companyId, userId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Decision child");
    const now = new Date();
    await ctx.db.insert(authUsers).values({
      id: userId, name: "Decider", email: `${userId}@example.test`, createdAt: now, updatedAt: now,
    });
    const [agent] = await ctx.db.insert(agents).values({
      companyId, name: "Proposer", role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    const originIssueId = randomUUID();
    const targetIssueId = randomUUID();
    await ctx.db.insert(issues).values([
      { id: originIssueId, companyId, title: "Origin", status: "in_progress", assigneeAgentId: agent.id, responsibleUserId: userId },
      { id: targetIssueId, companyId, title: "Target", status: "todo", responsibleUserId: userId },
    ]);
    const [run] = await ctx.db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "running", responsibleUserId: userId, contextSnapshot: { issueId: originIssueId },
    }).returning();
    const parentId = explicitParent ? originIssueId : targetIssueId;
    const svc = decisionService(ctx.db, {});
    const created = await svc.create({
      companyId,
      actor: {
        type: "agent", companyId, agentId: agent.id, runId: run.id, source: "agent_jwt",
        onBehalfOfUserId: userId,
        onBehalfOfMemberships: actor.memberships,
      },
      agentId: agent.id,
      runId: run.id,
      title: "Create child?",
      body: "Body",
      options: [{
        id: "yes",
        label: "Yes",
        effects: [{
          type: "create_issue", targetIssueId, staleness: "lenient",
          draft: { title: "Decision child", ...(explicitParent ? { parentId } : {}) },
        }],
      }],
    });
    const boundedDb = createDb(ctx.connectionString, {
      maxConnections: 2,
      statementTimeoutMs: 1000,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    try {
      const boundedService = decisionService(boundedDb, {});
      const input = {
        id: created.id,
        optionId: "yes",
        idempotencyKey: "create-child",
        decidedByUserId: userId,
        userActor: actor,
      };
      const result = await boundedService.decide(input);
      expect(result).toMatchObject({
        executionStatus: "succeeded",
        executions: [{ status: "executed", result: { issueId: expect.any(String) } }],
      });
      const children = await ctx.db.select().from(issues).where(eq(issues.parentId, parentId));
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        id: result.executions[0]?.result?.issueId, title: "Decision child", companyId,
      });
      const replay = await boundedService.decide(input);
      expect(replay.executions).toEqual(result.executions);
      expect(await ctx.db.select().from(issues).where(eq(issues.parentId, parentId))).toHaveLength(1);
    } finally {
      await boundedDb.$client.end({ timeout: 1 });
    }
  });
});
