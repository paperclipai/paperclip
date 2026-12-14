import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  agents,
  approvalComments,
  approvals,
  budgetIncidents,
  budgetPolicies,
  chatEndpoints,
  companies,
  companySkills,
  companySkillTestRuns,
  companySkillVersions,
  createDb,
  decisionBundles,
  decisions,
  goals,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  issueWatchdogs,
  projects,
  routines,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";

describe("agent purge dependency cleanup", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("agent-lifecycle-deletion-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  it("cleans up or nulls dependent operational, planning, decision, and budget records on purge", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Purge test", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Terminated worker",
      status: "terminated",
      lifecycleState: "terminated",
    });

    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed" }).returning();
    const [goal] = await db.insert(goals).values({ companyId, title: "Goal", ownerAgentId: agentId }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Project", leadAgentId: agentId }).returning();
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Chat",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: "user-1",
      conversationState: "waiting",
    }).returning();
    const [routine] = await db.insert(routines).values({
      companyId,
      title: "Routine",
      assigneeAgentId: agentId,
    }).returning();
    const [approval] = await db.insert(approvals).values({
      companyId,
      type: "hire_agent",
      requestedByAgentId: agentId,
      payload: {},
    }).returning();
    await db.insert(approvalComments).values({
      companyId,
      approvalId: approval!.id,
      authorAgentId: agentId,
      body: "Comment",
    });
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: issue!.id,
      kind: "request_confirmation",
      createdByAgentId: agentId,
      payload: {} as never,
    });
    await db.insert(issueWatchdogs).values({
      companyId,
      issueId: issue!.id,
      watchdogAgentId: agentId,
      instructions: "Watch",
    });
    const [skill] = await db.insert(companySkills).values({
      companyId,
      key: `skill-${agentId.slice(0, 8)}`,
      slug: `skill-${agentId.slice(0, 8)}`,
      name: "Skill",
      markdown: "# Skill",
    }).returning();
    const [skillVersion] = await db.insert(companySkillVersions).values({
      companyId,
      companySkillId: skill!.id,
      revisionNumber: 1,
    }).returning();
    await db.insert(companySkillTestRuns).values({
      companyId,
      skillId: skill!.id,
      skillVersionId: skillVersion!.id,
      issueId: issue!.id,
      agentId,
      inputSnapshot: "input",
      status: "succeeded",
    });
    const [bundle] = await db.insert(decisionBundles).values({
      companyId,
      title: "Bundle",
      summary: "Summary",
      originAgentId: agentId,
      originIssueId: issue!.id,
      originRunId: run!.id,
    }).returning();
    await db.insert(decisions).values({
      companyId,
      bundleId: bundle!.id,
      originAgentId: agentId,
      originIssueId: issue!.id,
      originRunId: run!.id,
      title: "Decision",
      body: "Body",
      options: [],
      expiresAt: new Date(Date.now() + 60_000),
      signedSpec: "spec",
      targetSnapshots: {},
    });
    const [policy] = await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "agent",
      scopeId: agentId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 1000,
    }).returning();
    await db.insert(budgetIncidents).values({
      companyId,
      policyId: policy!.id,
      scopeType: "agent",
      scopeId: agentId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      windowStart: new Date(),
      windowEnd: new Date(Date.now() + 86_400_000),
      thresholdType: "hard",
      amountLimit: 1000,
      amountObserved: 1000,
    });

    const deleted = await createAgentLifecycle(db).purgeAgent(agentId);
    expect(deleted).toMatchObject({ id: agentId });
    expect(await db.select().from(agents).where(eq(agents.id, agentId))).toEqual([]);
    expect(await db.select().from(goals).where(eq(goals.id, goal!.id))).toMatchObject([{ ownerAgentId: null }]);
    expect(await db.select().from(projects).where(eq(projects.id, project!.id))).toMatchObject([{ leadAgentId: null }]);
    expect(await db.select().from(routines).where(eq(routines.id, routine!.id))).toMatchObject([{ assigneeAgentId: null }]);
    expect(await db.select().from(issues).where(eq(issues.id, issue!.id))).toMatchObject([{ conversationAgentId: null }]);
    expect(await db.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy!.id))).toEqual([]);
    expect(await db.select().from(budgetIncidents).where(eq(budgetIncidents.policyId, policy!.id))).toEqual([]);
  });

  it("refuses purge with 409 when a chat endpoint is still assigned to the agent", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Endpoint guard", issuePrefix: `E${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Assigned endpoint agent",
      status: "terminated",
      lifecycleState: "terminated",
    });
    await db.insert(chatEndpoints).values({
      companyId,
      connectionId: randomUUID(),
      provider: "slack",
      publicId: `pub-${agentId.slice(0, 8)}`,
      assignedAgentId: agentId,
    });

    await expect(createAgentLifecycle(db).purgeAgent(agentId)).rejects.toMatchObject({
      status: 409,
      details: { code: "agent_chat_endpoints_assigned" },
    });
  });
});
