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
  completionContracts,
  createDb,
  decisionBundles,
  decisions,
  goals,
  heartbeatRuns,
  issues,
  issueThreadInteractions,
  issueWatchdogs,
  nativeRunFinalizations,
  nativeRunResults,
  projects,
  routines,
  statusDecisionEffects,
  statusDecisions,
  toolApplications,
  toolConnections,
  workAssessments,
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
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "Chat app",
      type: "rest_api",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Chat connection",
      uid: `chat-${agentId.slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
    });
    await db.insert(chatEndpoints).values({
      companyId,
      connectionId,
      provider: "slack",
      publicId: `pub-${agentId.slice(0, 8)}`,
      assignedAgentId: agentId,
    });

    await expect(createAgentLifecycle(db).purgeAgent(agentId)).rejects.toMatchObject({
      status: 409,
      details: { code: "agent_chat_endpoints_assigned" },
    });
  });

  it("cleans up native run results, work assessments, status decisions, effects, and finalizations on purge", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Native chain", issuePrefix: `N${companyId.slice(0, 6)}` });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native worker",
      status: "terminated",
      lifecycleState: "terminated",
    });
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Native task",
      assigneeAgentId: agentId,
    }).returning();
    const [contract] = await db.insert(completionContracts).values({
      companyId,
      issueId: issue!.id,
      revision: 1,
      schemaVersion: "v1",
      policyVersion: "v1",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "block",
      contractJson: {},
      canonicalSha256: "contract-sha",
      createdByActorType: "user",
      createdByActorId: "user-1",
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: issue!.id,
      nativeIssueId: issue!.id,
      completionContractId: contract!.id,
      status: "failed",
    }).returning();
    const [result] = await db.insert(nativeRunResults).values({
      companyId,
      issueId: issue!.id,
      runId: run!.id,
      completionContractId: contract!.id,
      serverFingerprint: "fp-1",
      schemaStatus: "valid",
      resultJson: {},
      canonicalSha256: "res-sha",
    }).returning();
    const [assessment] = await db.insert(workAssessments).values({
      companyId,
      issueId: issue!.id,
      runId: run!.id,
      contractId: contract!.id,
      resultId: result!.id,
      triggerKind: "run_completed",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 1,
      policyVersion: "v1",
      assessmentJson: {},
      inputDigest: "assess-digest",
    }).returning();
    const [decision] = await db.insert(statusDecisions).values({
      companyId,
      issueId: issue!.id,
      runId: run!.id,
      assessmentId: assessment!.id,
      decisionVersion: 1,
      policyVersion: "v1",
      fromStatus: "in_progress",
      toStatus: "done",
      reasonCode: "completed",
      decisionJson: {},
      decisionDigest: "dec-digest",
    }).returning();
    await db.insert(statusDecisionEffects).values({
      companyId,
      issueId: issue!.id,
      decisionId: decision!.id,
      ordinal: 1,
      effectKind: "comment",
      targetType: "issue",
      idempotencyKey: `eff-${decision!.id}`,
      payload: {},
    });
    await db.insert(nativeRunFinalizations).values({
      companyId,
      issueId: issue!.id,
      runId: run!.id,
      phase: "completed",
      resultId: result!.id,
      assessmentId: assessment!.id,
      decisionId: decision!.id,
    });

    const deleted = await createAgentLifecycle(db).purgeAgent(agentId);
    expect(deleted).toMatchObject({ id: agentId });
    expect(await db.select().from(agents).where(eq(agents.id, agentId))).toEqual([]);
    expect(await db.select().from(statusDecisionEffects).where(eq(statusDecisionEffects.decisionId, decision!.id))).toEqual([]);
    expect(await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, run!.id))).toEqual([]);
    expect(await db.select().from(statusDecisions).where(eq(statusDecisions.id, decision!.id))).toEqual([]);
    expect(await db.select().from(workAssessments).where(eq(workAssessments.id, assessment!.id))).toEqual([]);
    expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.id, result!.id))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id))).toEqual([]);
  });

  it("clears cross-agent supersedesDecisionId references when purging an agent", async () => {
    const companyId = randomUUID();
    const agentAId = randomUUID();
    const agentBId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Supersede chain", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      {
        id: agentAId,
        companyId,
        name: "Original worker",
        status: "terminated",
        lifecycleState: "terminated",
      },
      {
        id: agentBId,
        companyId,
        name: "Follow-up worker",
        status: "idle",
        lifecycleState: "ready",
      },
    ]);
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Superseding decision task",
      assigneeAgentId: agentBId,
    }).returning();
    const [contract] = await db.insert(completionContracts).values({
      companyId,
      issueId: issue!.id,
      revision: 1,
      schemaVersion: "v1",
      policyVersion: "v1",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "block",
      contractJson: {},
      canonicalSha256: "contract-sha-supersede",
      createdByActorType: "user",
      createdByActorId: "user-1",
    }).returning();
    const [runA] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agentAId,
      issueId: issue!.id,
      nativeIssueId: issue!.id,
      completionContractId: contract!.id,
      status: "failed",
    }).returning();
    const [resultA] = await db.insert(nativeRunResults).values({
      companyId,
      issueId: issue!.id,
      runId: runA!.id,
      completionContractId: contract!.id,
      serverFingerprint: "fp-a",
      schemaStatus: "valid",
      resultJson: {},
      canonicalSha256: "res-sha-a",
    }).returning();
    const [assessmentA] = await db.insert(workAssessments).values({
      companyId,
      issueId: issue!.id,
      runId: runA!.id,
      contractId: contract!.id,
      resultId: resultA!.id,
      triggerKind: "run_completed",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 1,
      policyVersion: "v1",
      assessmentJson: {},
      inputDigest: "assess-digest-a",
    }).returning();
    const [decisionA] = await db.insert(statusDecisions).values({
      companyId,
      issueId: issue!.id,
      runId: runA!.id,
      assessmentId: assessmentA!.id,
      decisionVersion: 1,
      policyVersion: "v1",
      fromStatus: "in_progress",
      toStatus: "blocked",
      reasonCode: "blocked",
      decisionJson: {},
      decisionDigest: "dec-digest-a",
    }).returning();
    const [runB] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agentBId,
      issueId: issue!.id,
      nativeIssueId: issue!.id,
      completionContractId: contract!.id,
      status: "succeeded",
    }).returning();
    const [resultB] = await db.insert(nativeRunResults).values({
      companyId,
      issueId: issue!.id,
      runId: runB!.id,
      completionContractId: contract!.id,
      serverFingerprint: "fp-b",
      schemaStatus: "valid",
      resultJson: {},
      canonicalSha256: "res-sha-b",
    }).returning();
    const [assessmentB] = await db.insert(workAssessments).values({
      companyId,
      issueId: issue!.id,
      runId: runB!.id,
      contractId: contract!.id,
      resultId: resultB!.id,
      triggerKind: "run_completed",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "blocked",
      priorStatusVersion: 2,
      policyVersion: "v1",
      assessmentJson: {},
      inputDigest: "assess-digest-b",
    }).returning();
    const [decisionB] = await db.insert(statusDecisions).values({
      companyId,
      issueId: issue!.id,
      runId: runB!.id,
      assessmentId: assessmentB!.id,
      decisionVersion: 2,
      policyVersion: "v1",
      fromStatus: "blocked",
      toStatus: "done",
      reasonCode: "completed",
      decisionJson: {},
      decisionDigest: "dec-digest-b",
      supersedesDecisionId: decisionA!.id,
    }).returning();

    const deleted = await createAgentLifecycle(db).purgeAgent(agentAId);
    expect(deleted).toMatchObject({ id: agentAId });
    expect(await db.select().from(agents).where(eq(agents.id, agentAId))).toEqual([]);
    expect(await db.select().from(statusDecisions).where(eq(statusDecisions.id, decisionA!.id))).toEqual([]);
    expect(await db.select().from(agents).where(eq(agents.id, agentBId))).toHaveLength(1);
    const [remainingDecisionB] = await db.select().from(statusDecisions).where(eq(statusDecisions.id, decisionB!.id));
    expect(remainingDecisionB).toBeDefined();
    expect(remainingDecisionB!.supersedesDecisionId).toBeNull();
  });
});
