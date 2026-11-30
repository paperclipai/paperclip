import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyOnboardingSeeds,
  completionContracts,
  createDb,
  goals,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  principalPermissionGrants,
  projects,
  routineRuns,
  routineTriggers,
  routines,
  statusDecisions,
  workAssessments,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { scopedTelemetryCompanyId, scopedTelemetryPerson } from "../telemetry-company-scope.js";

const telemetryMocks = vi.hoisted(() => ({
  track: vi.fn(),
  getTelemetryClient: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: telemetryMocks.getTelemetryClient,
  trackCloudPostHogEvent: vi.fn(),
  trackCloudTrialExposure: vi.fn(),
}));

import { reconcileAbandonedExecutionControl } from "../services/execution-control-reconciliation.js";
import { createPostgresWatchdogAdapter } from "../modules/active-run-watchdog/adapters/postgres.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { onboardingSeedService } from "../services/onboarding-seed.js";
import { routineSuggestionService } from "../services/routine-suggestions.js";
import { standingCheckService, STANDING_CHECK_TRIGGER_KIND } from "../services/routine-standing-checks.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("missing server telemetry emissions", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let capturedEvents: Array<{
    event: string;
    dims: Record<string, unknown>;
    companyId: string | undefined;
    person: ReturnType<typeof scopedTelemetryPerson>;
  }> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-missing-telemetry-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  beforeEach(() => {
    capturedEvents = [];
    telemetryMocks.track.mockReset();
    telemetryMocks.track.mockImplementation((event: string, dims: Record<string, unknown>) => {
      capturedEvents.push({
        event,
        dims,
        companyId: scopedTelemetryCompanyId(),
        person: scopedTelemetryPerson(),
      });
    });
    telemetryMocks.getTelemetryClient.mockReturnValue({
      track: telemetryMocks.track,
      hashPrivateRef: (value: string) => `hashed:${value}`,
    });
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(issueThreadInteractions);
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(statusDecisions);
    await db.delete(workAssessments);
    await db.delete(nativeRunResults);
    await db.delete(completionContracts);
    await db.delete(nativeRunFinalizations);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(companyOnboardingSeeds);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(principalPermissionGrants);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedBaseCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const reviewerAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Telemetry Audit Co",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "user-default",
    });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Worker Agent",
        role: "engineer",
        status: "running",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" },
        runtimeConfig: {},
        permissions: {},
        lastHeartbeatAt: null,
      },
      {
        id: reviewerAgentId,
        companyId,
        name: "Reviewer Agent",
        role: "qa",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "codex", model: "gpt-5-codex" },
        runtimeConfig: {},
        permissions: {},
        lastHeartbeatAt: null,
      },
    ]);
    return { companyId, agentId, reviewerAgentId };
  }

  it("emits agent.task_run when execution-control reconciliation marks an abandoned run failed", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();
    const past = new Date(now.getTime() - 120_000);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Abandoned execution control task",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      startedAt: past,
      executionControlDeadlineAt: past,
      contextSnapshot: { issueId },
    });

    await reconcileAbandonedExecutionControl(db, now);

    await vi.waitFor(() => {
      const taskRunEvents = capturedEvents.filter((e) => e.event === "agent.task_run");
      expect(taskRunEvents).toHaveLength(1);
      expect(taskRunEvents[0]?.dims).toMatchObject({
        agent_id: agentId,
        state: "failed",
        adapter_type: "claude_local",
        agent_role: "engineer",
      });
      expect(taskRunEvents[0]?.companyId).toBe(companyId);
      expect(taskRunEvents[0]?.person?.userId).toBe("user-creator");
    });
  });

  it("preserves null lastHeartbeatAt when active-run-watchdog folds a never-heartbeated agent's run", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();
    const startedAt = new Date(now.getTime() - 60_000);

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Folded first run task",
      status: "done",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      startedAt,
      contextSnapshot: { issueId },
    });

    const writer = createPostgresWatchdogAdapter(db);
    const outcome = await writer.foldSourceResolvedRun(companyId, {
      run: {
        id: runId,
        companyId,
        agentId,
        status: "running",
        startedAt,
        contextSnapshot: { issueId },
        resultJson: null,
      } as unknown as Parameters<typeof writer.foldSourceResolvedRun>[1]["run"],
      sourceIssue: {
        id: issueId,
        companyId,
        identifier: "TLM-1",
        status: "done",
        title: "Folded first run task",
        assigneeAgentId: agentId,
      } as unknown as Parameters<typeof writer.foldSourceResolvedRun>[1]["sourceIssue"],
      evidence: {
        kind: "activity",
        id: randomUUID(),
        action: "issue.updated",
        createdAt: now,
      },
      silenceStartedAt: startedAt,
      silenceAgeMs: 60_000,
      existingEvaluation: null,
      cleanup: { attempted: false, outcome: "no_process_metadata", adapterType: "paperclip_runner" },
      now,
    });

    expect(outcome.kind).toBe("folded");
    const [agent] = await db.select({ lastHeartbeatAt: agents.lastHeartbeatAt })
      .from(agents)
      .where(eq(agents.id, agentId));
    expect(agent?.lastHeartbeatAt).toBeNull();
  });

  it("emits agent.task_completed when an agent reviewer accepts a native_completion_review card closing the task", async () => {
    const { companyId, agentId, reviewerAgentId } = await seedBaseCompany();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const sourceRunId = randomUUID();
    const reviewerRunId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    const assessmentId = randomUUID();
    const decisionId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Reviewed task",
      status: "in_review",
      statusVersion: 1,
      lastStatusDecisionId: decisionId,
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "task-completed-telemetry-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "task-completed-telemetry-v1", objective: "Finish", criteria: [] },
      canonicalSha256: `contract-${contractId}`,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: sourceRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        runtimeMode: "native",
        nativeIssueId: issueId,
        nativeSessionId: sourceRunId,
        runnerInstanceId: randomUUID(),
        completionContractId: contractId,
        completionContractSha256: `contract-${contractId}`,
        startedAt: new Date(),
        finishedAt: new Date(),
        contextSnapshot: { issueId },
      },
      {
        id: reviewerRunId,
        companyId,
        agentId: reviewerAgentId,
        invocationSource: "assignment",
        status: "running",
        nativeIssueId: issueId,
        startedAt: new Date(),
        contextSnapshot: {
          issueId,
          nativeReviewInteractionId: interactionId,
          nativeReviewDecisionId: decisionId,
        },
      },
    ]);
    await db.update(issues).set({ executionRunId: reviewerRunId }).where(eq(issues.id, issueId));
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId,
      issueId,
      runId: sourceRunId,
      completionContractId: contractId,
      serverFingerprint: `fp-${resultId}`,
      schemaStatus: "accepted",
      resultJson: {},
      canonicalSha256: `sha-${resultId}`,
    });
    await db.insert(workAssessments).values({
      id: assessmentId,
      companyId,
      issueId,
      runId: sourceRunId,
      contractId,
      resultId,
      triggerKind: "native_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 0,
      policyVersion: "task-completed-telemetry-v1",
      assessmentJson: {},
      inputDigest: `digest-${assessmentId}`,
    });
    await db.insert(statusDecisions).values({
      id: decisionId,
      companyId,
      issueId,
      runId: sourceRunId,
      assessmentId,
      decisionVersion: 1,
      policyVersion: "native-status-arbiter-v1",
      fromStatus: "in_progress",
      toStatus: "in_review",
      reasonCode: "review_required",
      applicationState: "applied",
      decisionJson: { projectedStatusVersion: 1 },
      decisionDigest: `digest-${decisionId}`,
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone",
      createdByAgentId: agentId,
      sourceRunId,
      addresseeAgentId: reviewerAgentId,
      payload: {
        version: 1,
        title: "Review completed work",
        prompt: "Please approve",
        target: { type: "custom", key: "native_completion_review", revisionId: decisionId },
        recipients: [{ type: "agent", agentId: reviewerAgentId }],
      } as unknown as typeof issueThreadInteractions.$inferInsert["payload"],
    });

    const interactionsSvc = issueThreadInteractionService(db);
    await interactionsSvc.acceptInteraction(
      { id: issueId, companyId, projectId: null, goalId: null },
      interactionId,
      {},
      { agentId: reviewerAgentId, userId: null, runId: reviewerRunId },
    );

    await vi.waitFor(() => {
      const completedEvents = capturedEvents.filter((e) => e.event === "agent.task_completed");
      expect(completedEvents).toHaveLength(1);
      expect(completedEvents[0]?.dims).toMatchObject({
        agent_id: reviewerAgentId,
        agent_role: "qa",
        adapter_type: "codex_local",
        model: "gpt-5-codex",
        task_id: `hashed:${issueId}`,
      });
      expect(completedEvents[0]?.companyId).toBe(companyId);
      expect(completedEvents[0]?.person?.userId).toBe("user-creator");
    });
  });

  it("emits agent.created and goal.created once when onboarding-seed creates the first agent and mission goal", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Onboarding Co",
      issuePrefix: `O${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "user-founder",
    });

    const selection = await import("../services/agent-runner-selection.js");
    const spy = vi.spyOn(selection, "resolveNewAgentRunnerForCompany").mockImplementation(async (_db, _companyId, input) =>
      selection.resolveNewAgentRunner({ ...input, target: { driver: "local", platform: "linux", architecture: "x64" } }),
    );
    try {
      const seed = {
        revision: "b".repeat(32),
        mission: "Build reliable telemetry",
        agent: { name: "Ada", role: "Chief of Staff" },
      };
      const svc = onboardingSeedService(db);
      const first = await svc.apply(companyId, seed, { actorType: "user", actorId: "user-founder" });
      expect(first.changed).toBe(true);
      expect(first.agentId).toBeTruthy();
      expect(first.goalId).toBeTruthy();

      const agentCreated = capturedEvents.filter((e) => e.event === "agent.created");
      const goalCreated = capturedEvents.filter((e) => e.event === "goal.created");
      expect(agentCreated).toHaveLength(1);
      expect(agentCreated[0]?.dims).toMatchObject({
        agent_id: first.agentId,
        agent_role: "ceo",
      });
      expect(agentCreated[0]?.companyId).toBe(companyId);
      expect(agentCreated[0]?.person?.userId).toBe("user-founder");

      expect(goalCreated).toHaveLength(1);
      expect(goalCreated[0]?.dims).toMatchObject({ goal_level: "company" });
      expect(goalCreated[0]?.companyId).toBe(companyId);

      // Re-applying the same revision must not double-emit.
      capturedEvents = [];
      const second = await svc.apply(companyId, seed, { actorType: "user", actorId: "user-founder" });
      expect(second.changed).toBe(false);
      expect(capturedEvents.filter((e) => e.event === "agent.created")).toHaveLength(0);
      expect(capturedEvents.filter((e) => e.event === "goal.created")).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("emits routine.created for routine suggestions and routine.run for standing check reports", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const projectId = randomUUID();
    const issueId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Ops",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Check inbox daily",
      status: "done",
      assigneeAgentId: agentId,
      createdByUserId: "user-founder",
    });

    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const suggestionSvc = routineSuggestionService(db);
    const created = await suggestionSvc.createFromTask(
      { id: issueId, companyId },
      {
        title: "Daily inbox check",
        assigneeAgentId: agentId,
        cadence: { frequency: "daily", time: "09:00" },
        timezone: "UTC",
      },
      { userId: "user-founder", runId: null },
    );

    const routineCreatedEvents = capturedEvents.filter((e) => e.event === "routine.created");
    expect(routineCreatedEvents).toHaveLength(1);
    expect(routineCreatedEvents[0]?.companyId).toBe(companyId);
    expect(routineCreatedEvents[0]?.person?.userId).toBe("user-founder");

    // Seed a heartbeat standing-check trigger on the routine and report it.
    await db.insert(routineTriggers).values({
      companyId,
      routineId: created.routine.id,
      kind: STANDING_CHECK_TRIGGER_KIND,
      label: "Every heartbeat",
      enabled: true,
    });
    capturedEvents = [];
    const standingSvc = standingCheckService(db);
    await standingSvc.report(
      { id: created.routine.id, companyId },
      { outcome: "nothing_needed" },
      { agentId, runId: null },
    );

    const routineRunEvents = capturedEvents.filter((e) => e.event === "routine.run");
    expect(routineRunEvents).toHaveLength(1);
    expect(routineRunEvents[0]?.dims).toEqual({
      source: STANDING_CHECK_TRIGGER_KIND,
      status: "completed",
    });
    expect(routineRunEvents[0]?.companyId).toBe(companyId);
  });
});
