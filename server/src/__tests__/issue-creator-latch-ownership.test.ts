import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  executionWorkspaces,
  goals,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issueInboxArchives,
  issueRelations,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { creatorRunLatchEligible } from "../routes/authz.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issueService creator latch ownership", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-creator-latch-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await instanceSettingsService(db).updateExperimental({ enableCreateLatchOwnership: true });
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAgent(companyId = randomUUID(), agentId = randomUUID()) {
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Latch Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedRun(params: {
    companyId: string;
    agentId: string;
    runId?: string;
    status?: "running" | "succeeded" | "failed" | "cancelled";
    issueId?: string | null;
    snapshotIssueId?: string | null;
  }) {
    const runId = params.runId ?? randomUUID();
    const status = params.status ?? "running";
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: params.companyId,
      agentId: params.agentId,
      status,
      scopeKind: params.issueId ? "issue" : "company",
      issueId: params.issueId ?? null,
      invocationSource: "manual",
      startedAt: status === "running" ? new Date() : null,
      finishedAt: status === "running" ? null : new Date(),
      ...(params.snapshotIssueId
        ? { contextSnapshot: { issueId: params.snapshotIssueId } }
        : {}),
    });
    return runId;
  }

  it("T1: an opted-in run creator latches checkoutRunId at creation (executionRunId stays null)", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });

    const issue = await svc.create(companyId, {
      title: "Latched child",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });

    expect(issue.checkoutRunId).toBe(creatorRunId);
    expect(issue.executionRunId).toBeNull();
    expect(issue.executionLockedAt).toBeNull();
    expect(issue.status).toBe("todo");
  });

  it("T1: internal creates never latch even when actorRunId is set", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const runId = await seedRun({ companyId, agentId });

    const issue = await svc.create(companyId, {
      title: "Internal create",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: runId,
    });

    expect(issue.checkoutRunId).toBeNull();
    expect(issue.executionRunId).toBeNull();
  });

  it("T1: the flag gates the latch", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const runId = await seedRun({ companyId, agentId });
    await instanceSettingsService(db).updateExperimental({ enableCreateLatchOwnership: false });

    const issue = await svc.create(companyId, {
      title: "Flag-off create",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: runId,
      latchCreatorRun: true,
    });

    expect(issue.checkoutRunId).toBeNull();
    expect(issue.executionRunId).toBeNull();
  });

  it("T1: an unverifiable run id skips the latch instead of failing the create", async () => {
    const { companyId, agentId } = await seedCompanyAgent();

    const issue = await svc.create(companyId, {
      title: "Unknown run create",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: randomUUID(),
      latchCreatorRun: true,
    });

    expect(issue.checkoutRunId).toBeNull();
    expect(issue.executionRunId).toBeNull();
  });

  it("T1: terminal creates never latch", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const runId = await seedRun({ companyId, agentId });

    const issue = await svc.create(companyId, {
      title: "Terminal create",
      status: "done",
      actorRunId: runId,
      latchCreatorRun: true,
    });

    expect(issue.checkoutRunId).toBeNull();
    expect(issue.executionRunId).toBeNull();
  });

  it("T3: the wake claim adopts the same-agent creator latch and logs assignment_claim", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched for wake claim",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    const checkedOut = await svc.checkout(issue.id, agentId, ["todo"], wakeRunId);

    expect(checkedOut.checkoutRunId).toBe(wakeRunId);
    expect(checkedOut.executionRunId).toBe(wakeRunId);
    expect(checkedOut.status).toBe("in_progress");
    const [activity] = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.checkout_lock_adopted"),
      eq(activityLog.entityId, issue.id),
    ));
    expect(activity).toBeTruthy();
    expect(activity?.details).toMatchObject({
      previousCheckoutRunId: creatorRunId,
      checkoutRunId: wakeRunId,
      reason: "assignment_claim",
    });
  });

  it("T3: the flag disables adoption so a wake claim 409s against the latch", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched, flag off",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    await instanceSettingsService(db).updateExperimental({ enableCreateLatchOwnership: false });
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], wakeRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
  });

  it("T3: an actor run belonging to another agent is never adopted", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Other",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched, cross-agent actor",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const foreignRunId = await seedRun({ companyId, agentId: otherAgentId, issueId: issue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], foreignRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
  });

  it("T1/C1: a live latch protects an unassigned issue from another agent's checkout", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Unassigned latched",
      status: "todo",
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Taker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const takerRunId = await seedRun({ companyId, agentId: otherAgentId });

    await expect(svc.checkout(issue.id, otherAgentId, ["todo"], takerRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
    expect(after?.assigneeAgentId).toBeNull();
  });

  it("T1/C1: an unlatched unassigned issue stays takeable by any agent", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const issue = await svc.create(companyId, { title: "Unassigned unlatched", status: "todo" });
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Taker",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const takerRunId = await seedRun({ companyId, agentId: otherAgentId });

    const checkedOut = await svc.checkout(issue.id, otherAgentId, ["todo"], takerRunId);

    expect(checkedOut.checkoutRunId).toBe(takerRunId);
    expect(checkedOut.assigneeAgentId).toBe(otherAgentId);
  });

  it("T1/C1: the verified holder run reclaims its own creator latch on an unassigned issue", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Unassigned latched, self reclaim",
      status: "todo",
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });

    const checkedOut = await svc.checkout(issue.id, agentId, ["todo"], creatorRunId, {
      actorRunIdVerified: true,
    });

    expect(checkedOut.checkoutRunId).toBe(creatorRunId);
    expect(checkedOut.executionRunId).toBe(creatorRunId);
    expect(checkedOut.assigneeAgentId).toBe(agentId);
    expect(checkedOut.status).toBe("in_progress");
  });

  it("T1/C1: without a verified run id the holder cannot reclaim a creator latch on an unassigned issue", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Unassigned latched, unverified reclaim",
      status: "todo",
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });

    await expect(svc.checkout(issue.id, agentId, ["todo"], creatorRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
    expect(after?.assigneeAgentId).toBeNull();
    expect(after?.status).toBe("todo");
  });

  it("T3: adopts from a terminal creator latch (creator finished before the claim)", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched, creator gone",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, creatorRunId));
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    const checkedOut = await svc.checkout(issue.id, agentId, ["todo"], wakeRunId);

    expect(checkedOut.checkoutRunId).toBe(wakeRunId);
    expect(checkedOut.status).toBe("in_progress");
  });

  it("T1: a create assigned to another agent is not latched so delegation is unaffected", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const delegateAgentId = randomUUID();
    await db.insert(agents).values({
      id: delegateAgentId,
      companyId,
      name: "Delegate",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Delegated to another agent",
      status: "todo",
      assigneeAgentId: delegateAgentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });

    expect(issue.checkoutRunId).toBeNull();
    expect(issue.executionRunId).toBeNull();
    const delegateRunId = await seedRun({ companyId, agentId: delegateAgentId, issueId: issue.id });
    const checkedOut = await svc.checkout(issue.id, delegateAgentId, ["todo"], delegateRunId);
    expect(checkedOut.checkoutRunId).toBe(delegateRunId);
    expect(checkedOut.status).toBe("in_progress");
    const [activity] = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.checkout_lock_adopted"),
      eq(activityLog.entityId, issue.id),
    ));
    expect(activity).toBeFalsy();
  });

  it("T3: an explicit continuation retry claim on the holder blocks the adoption", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched, holder pending explicit continuation",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    await db.update(issues).set({ executionRunId: creatorRunId }).where(eq(issues.id, issue.id));
    await db.update(heartbeatRuns).set({
      status: "failed",
      runtimeMode: "legacy",
      finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id, explicitUserContinuation: true },
    }).where(eq(heartbeatRuns.id, creatorRunId));
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], wakeRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
    expect(after?.executionRunId).toBe(creatorRunId);
  });

  it("T3: an explicit continuation retry claim on a distinct execution run blocks the adoption", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched, execution run pending explicit continuation",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const priorRunId = await seedRun({ companyId, agentId, issueId: issue.id });
    await db.update(issues).set({ executionRunId: priorRunId }).where(eq(issues.id, issue.id));
    await db.update(heartbeatRuns).set({
      status: "failed",
      runtimeMode: "legacy",
      finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id, explicitUserContinuation: true },
    }).where(eq(heartbeatRuns.id, priorRunId));
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], wakeRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
    expect(after?.executionRunId).toBe(priorRunId);
  });

  it("T3: a failed holder without a protected claim is still adopted", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched, plain failed holder",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    await db.update(heartbeatRuns).set({
      status: "failed",
      runtimeMode: "legacy",
      finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id },
    }).where(eq(heartbeatRuns.id, creatorRunId));
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    const checkedOut = await svc.checkout(issue.id, agentId, ["todo"], wakeRunId);

    expect(checkedOut.checkoutRunId).toBe(wakeRunId);
    expect(checkedOut.executionRunId).toBe(wakeRunId);
    expect(checkedOut.status).toBe("in_progress");
  });

  it("T3 C1: a foreign agent's latch is never adopted while it is live", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const foreignAgentId = randomUUID();
    await db.insert(agents).values({
      id: foreignAgentId,
      companyId,
      name: "Foreign",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const foreignRunId = await seedRun({ companyId, agentId: foreignAgentId });
    const issue = await svc.create(companyId, {
      title: "Foreign latch",
      status: "todo",
      assigneeAgentId: foreignAgentId,
      actorRunId: foreignRunId,
      latchCreatorRun: true,
    });
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], wakeRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(foreignRunId);
    expect(after?.assigneeAgentId).toBe(foreignAgentId);
  });

  it("T3 C2: a run bound to another issue can never claim the latch by knowing its id", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const otherIssue = await svc.create(companyId, { title: "Other issue", status: "todo" });
    const unrelatedRunId = await seedRun({ companyId, agentId, issueId: otherIssue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], unrelatedRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.checkoutRunId).toBe(creatorRunId);
  });

  it("T3 C2: an unbound run without a legacy snapshot binding is rejected", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const unboundRunId = await seedRun({ companyId, agentId });

    await expect(svc.checkout(issue.id, agentId, ["todo"], unboundRunId))
      .rejects.toMatchObject({ status: 409 });
  });

  it("T3 C2: the legacy contextSnapshot issueId binding still grants adoption", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Legacy-bound claim",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    const legacyRunId = await seedRun({ companyId, agentId, snapshotIssueId: issue.id });

    const checkedOut = await svc.checkout(issue.id, agentId, ["todo"], legacyRunId);

    expect(checkedOut.checkoutRunId).toBe(legacyRunId);
  });

  it("T3 C3: the adoption CAS re-asserts expectedStatuses and loses cleanly", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Moved while latched",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issue.id));
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    await expect(svc.checkout(issue.id, agentId, ["todo"], wakeRunId))
      .rejects.toMatchObject({ status: 409 });
    const after = await svc.getById(issue.id);
    expect(after?.status).toBe("blocked");
    expect(after?.checkoutRunId).toBe(creatorRunId);
  });

  it("T3: the latch survives a status move to in_review and the claim adopts from there", async () => {
    const { companyId, agentId } = await seedCompanyAgent();
    const creatorRunId = await seedRun({ companyId, agentId });
    const issue = await svc.create(companyId, {
      title: "Latched then reviewed",
      status: "todo",
      assigneeAgentId: agentId,
      actorRunId: creatorRunId,
      latchCreatorRun: true,
    });
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issue.id));
    const wakeRunId = await seedRun({ companyId, agentId, issueId: issue.id });

    const checkedOut = await svc.checkout(issue.id, agentId, ["in_review"], wakeRunId);

    expect(checkedOut.checkoutRunId).toBe(wakeRunId);
    expect(checkedOut.status).toBe("in_progress");
  });
});

describe("creatorRunLatchEligible (C4)", () => {
  it("latches only for JWT-verified agent runs with a run id", () => {
    expect(creatorRunLatchEligible({
      actorType: "agent", actorId: "a", agentId: "a", runId: "run", agentApiKeyId: null, actorSource: "agent_jwt",
    })).toBe(true);
  });

  it("never latches for raw-header actors: API keys, board sessions, board keys", () => {
    expect(creatorRunLatchEligible({
      actorType: "agent", actorId: "a", agentId: "a", runId: "run", agentApiKeyId: "k", actorSource: "agent_key",
    })).toBe(false);
    expect(creatorRunLatchEligible({
      actorType: "user", actorId: "u", sessionId: "s", agentId: null, runId: "run", agentApiKeyId: null, actorSource: "session",
    })).toBe(false);
    expect(creatorRunLatchEligible({
      actorType: "user", actorId: "u", sessionId: null, agentId: null, runId: "run", agentApiKeyId: null, actorSource: "board_key",
    })).toBe(false);
    expect(creatorRunLatchEligible({
      actorType: "agent", actorId: "a", agentId: "a", runId: null, agentApiKeyId: null, actorSource: "agent_jwt",
    })).toBe(false);
  });
});
