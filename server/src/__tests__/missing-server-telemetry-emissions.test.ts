import { captureRunSpans } from "./helpers/capture-run-spans.js";
import { withRunExecutionTiming } from "../services/execution-preparation-timing.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  companyOnboardingSeeds,
  completionContracts,
  createDb,
  environmentLeases,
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
  statusDecisionEffects,
  statusDecisions,
  workAssessments,
} from "@paperclipai/db";
import type { NativeExecutionInputV1 } from "@paperclipai/paperclip-runner";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { scopedTelemetryCompanyId, scopedTelemetryPerson } from "../telemetry-company-scope.js";

const telemetryMocks = vi.hoisted(() => ({
  track: vi.fn(),
  getTelemetryClient: vi.fn(),
  emitAgentTaskRun: vi.fn(),
  actualEmitAgentTaskRun: null as ((...args: unknown[]) => Promise<void>) | null,
}));

const nativeRunnerMocks = vi.hoisted(() => ({
  executeNativeSession: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: telemetryMocks.getTelemetryClient,
  emitServerTelemetryPluginEvent: vi.fn(),
  trackCloudTrialExposure: vi.fn(),
}));

vi.mock("../services/agent-task-run-telemetry.js", async () => {
  const actual = await vi.importActual<typeof import("../services/agent-task-run-telemetry.js")>(
    "../services/agent-task-run-telemetry.js",
  );
  telemetryMocks.actualEmitAgentTaskRun = actual.emitAgentTaskRun as unknown as (...args: unknown[]) => Promise<void>;
  telemetryMocks.emitAgentTaskRun.mockImplementation((...args: unknown[]) =>
    actual.emitAgentTaskRun(...(args as Parameters<typeof actual.emitAgentTaskRun>)),
  );
  return {
    ...actual,
    emitAgentTaskRun: telemetryMocks.emitAgentTaskRun,
  };
});

vi.mock("../vendor/paperclip-runner/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../vendor/paperclip-runner/index.js")>()),
  executeNativeSession: nativeRunnerMocks.executeNativeSession,
}));

import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { reconcileAbandonedExecutionControl } from "../services/execution-control-reconciliation.js";
import { validateExecutionReconciliation } from "../services/execution-recovery-resolution.js";
import { createPostgresWatchdogAdapter } from "../modules/active-run-watchdog/adapters/postgres.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { onboardingSeedService } from "../services/onboarding-seed.js";
import { routineSuggestionService } from "../services/routine-suggestions.js";
import { standingCheckService, STANDING_CHECK_TRIGGER_KIND } from "../services/routine-standing-checks.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { isNewTerminalRunFailure } from "../services/run-failure-report.js";
import {
  claimNativeRestartRecoveries,
  NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS,
  NATIVE_RESTART_EVIDENCE_HARD_CAP_MS,
} from "../services/native-runtime/native-restart-recovery.js";
import { claimNativeSessionResumptions } from "../services/native-runtime/native-finalization-reconciler.js";
import { finalizeNativeRun } from "../services/native-runtime/native-run-finalizer.js";
import { projectCommittedRun } from "../services/native-runtime/native-run-projection.js";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import {
  CONTROL_PLANE_CONFORMANCE_RESULT,
  CONTROL_PLANE_CONFORMANCE_TERMINAL,
} from "../vendor/paperclip-runner/testing.js";
import { nativeControllerAuthorityDigest } from "../services/native-runtime/native-runner-ownership.js";
import { executePaperclipNativeSession } from "../services/native-runtime/native-session-executor.js";
import { prepareNativeHeartbeatRun } from "../services/native-runtime/prepare-native-run.js";
import { buildNativeCompletionContract } from "../services/native-runtime/completion-contracts.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("missing server telemetry emissions", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let storageRoot = "";
  let capturedEvents: Array<{
    event: string;
    dims: Record<string, unknown>;
    companyId: string | undefined;
    person: ReturnType<typeof scopedTelemetryPerson>;
  }> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-missing-telemetry-");
    db = createDb(tempDb.connectionString);
    storageRoot = await mkdtemp(join(tmpdir(), "paperclip-missing-telemetry-storage-"));
  }, 30_000);

  beforeEach(() => {
    capturedEvents = [];
    nativeRunnerMocks.executeNativeSession.mockReset();
    telemetryMocks.emitAgentTaskRun.mockReset();
    if (telemetryMocks.actualEmitAgentTaskRun) {
      const actualEmit = telemetryMocks.actualEmitAgentTaskRun;
      telemetryMocks.emitAgentTaskRun.mockImplementation((...args: unknown[]) => actualEmit(...args));
    }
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
    await db.delete(nativeRunFinalizations);
    await db.delete(statusDecisionEffects);
    await db.delete(statusDecisions);
    await db.delete(workAssessments);
    await db.delete(nativeRunResults);
    await db.delete(completionContracts);
    await db.delete(environmentLeases);
    await db.delete(heartbeatRunEvents);
    await db.delete(agentWakeupRequests);
    await db.delete(heartbeatRuns);
    await db.delete(companyOnboardingSeeds);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(goals);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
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

  it("classifies pending native retries as non-terminal in isNewTerminalRunFailure", () => {
    expect(isNewTerminalRunFailure(
      { status: "running", runtimeMode: "native", nativePhase: "observed" },
      { status: "failed", runtimeMode: "native", nativePhase: "retryable_failure" },
    )).toBe(false);
    expect(isNewTerminalRunFailure(
      { status: "failed", runtimeMode: "native", nativePhase: "retryable_failure" },
      { status: "failed", runtimeMode: "native", nativePhase: "terminal_failure" },
    )).toBe(true);
    expect(isNewTerminalRunFailure(
      { status: "failed", runtimeMode: "native", nativePhase: "terminal_failure" },
      { status: "failed", runtimeMode: "native", nativePhase: "terminal_failure" },
    )).toBe(false);
    expect(isNewTerminalRunFailure(
      { status: "running", runtimeMode: "native", nativePhase: "observed" },
      { status: "failed", runtimeMode: "native", nativePhase: "terminal_failure" },
    )).toBe(true);
    expect(isNewTerminalRunFailure(
      { status: "running", runtimeMode: "native", nativePhase: "observed" },
      { status: "running", runtimeMode: "native", nativePhase: "observed" },
    )).toBe(false);
    expect(isNewTerminalRunFailure(
      { status: "failed", runtimeMode: "native", nativePhase: "retryable_failure" },
      { status: "succeeded", runtimeMode: "native", nativePhase: "committed" },
    )).toBe(false);
  });

  it("emits agent.task_run after outer commit through the board containment route for both running and retryable_failure runs", async () => {
    const containmentEvidence =
      "Deployment operator verified the original host controller, provider and tools are stopped; external action outcomes were reviewed.";

    const runBoardContainment = async (initial: {
      runStatus: "running" | "failed";
      nativePhase: "observed" | "retryable_failure";
      coordinatorPhase: "observed" | "retryable_failure";
    }) => {
      const { companyId, agentId } = await seedBaseCompany();
      const operatorUserId = "user-operator";
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: operatorUserId,
        status: "active",
        membershipRole: "owner",
      });
      const issueId = randomUUID();
      const runId = randomUUID();
      const now = new Date();
      const expiredAt = new Date(now.getTime() - 10_000);

      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Board contained run (${initial.coordinatorPhase})`,
        status: "in_progress",
        assigneeAgentId: agentId,
        createdByUserId: "user-creator",
        responsibleUserId: operatorUserId,
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: initial.runStatus,
        runtimeMode: "native",
        runtimeModeResolvedAt: now,
        nativeIssueId: issueId,
        nativePhase: initial.nativePhase,
        responsibleUserId: operatorUserId,
        startedAt: new Date(now.getTime() - 60_000),
        finishedAt: initial.runStatus === "failed" ? expiredAt : null,
        contextSnapshot: { issueId },
      });
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
      const [coordinator] = await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId,
        phase: initial.coordinatorPhase,
        attempt: 1,
        leaseOwner: "foreign-controller-owner",
        leaseExpiresAt: expiredAt,
        controllerGeneration: 1,
        controllerBootId: "foreign-boot-id",
        controllerHostHash: "foreign-process-space",
        controllerPid: 999_999,
        controllerProcessStartedAt: new Date(now.getTime() - 60_000),
      }).returning();
      const [expiry] = await db
        .select({ epoch: sql<string | null>`extract(epoch from ${nativeRunFinalizations.leaseExpiresAt})::numeric::text` })
        .from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, runId));
      const digest = nativeControllerAuthorityDigest(coordinator!, expiry?.epoch ?? null);
      const [action] = await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        ownerType: "board",
        ownerAgentId: null,
        returnOwnerAgentId: agentId,
        cause: "native_restart_recovery_blocked",
        fingerprint: `native-controller-space:${runId}:${digest}`,
        status: "active",
        evidence: {
          runId,
          reason: "controller_process_space_unverified",
          controllerAuthority: {
            schema: "paperclip.native-controller-authority.v1",
            digest,
          },
        },
        nextAction: "Confirm the original controller and provider stopped before retrying.",
      }).returning();

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId: operatorUserId,
          source: "session",
          companyIds: [companyId],
          memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        };
        next();
      });
      app.use("/api", issueRoutes(db, createStorageService(createLocalDiskStorageProvider(storageRoot))));
      app.use(errorHandler);

      capturedEvents = [];
      const response = await request(app)
        .post(`/api/issues/${issueId}/recovery-actions/resolve`)
        .send({
          actionId: action!.id,
          outcome: "restored",
          sourceIssueStatus: "in_progress",
          executionReconciliation: {
            runId,
            controllerStopped: true,
            providerStopped: true,
            controllerAuthorityDigest: digest,
            actionOutcome: "mixed",
            outcomeEvidence: containmentEvidence,
          },
        });
      expect(response.status, JSON.stringify(response.body)).toBe(200);

      const [settledRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(settledRun).toMatchObject({ status: "failed", nativePhase: "terminal_failure" });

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
    };

    await runBoardContainment({
      runStatus: "running",
      nativePhase: "observed",
      coordinatorPhase: "observed",
    });
    await runBoardContainment({
      runStatus: "failed",
      nativePhase: "retryable_failure",
      coordinatorPhase: "retryable_failure",
    });
  });

  it("skips agent.task_run for retryable native session failures and emits once on terminal failure", async () => {
    const spans = captureRunSpans();
    const roots = () => spans().filter(span => span.name === "Process task run");
    const { companyId, agentId } = await seedBaseCompany();
    const issueId = randomUUID();
    const runId = randomUUID();
    const now = new Date();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Native session failure settlement",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const [run] = await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      responsibleUserId: "user-responsible",
      startedAt: now,
      contextSnapshot: { issueId },
    }).returning();
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const native = await prepareNativeHeartbeatRun({ db, run: run!, issue: issue!, environmentLeaseId: randomUUID() });
    const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issueId));
    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "observed",
    });
    const execution: NativeExecutionInputV1 = {
      schema: "paperclip.native-execution-input.v1",
      binding: { companyId, runId, issueId, agentId, executionWorkspaceId: runId },
      provider: { kind: "codex", model: "test-model" },
      task: { identifier: issueId, title: issue!.title, description: null, prompt: "Do the work.", workMode: "standard" },
      workspace: { cwd: "/tmp", repoUrl: null, repoRef: null, branchName: null },
      session: {
        normalizedSessionId: native.normalizedSessionId,
        driverKind: "codex_app_server",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      },
      completionContract: {
        id: contract!.id,
        sha256: contract!.canonicalSha256,
        schemaVersion: "paperclip.completion-contract.v1",
        contract: buildNativeCompletionContract(issue!, { revision: contract!.revision }),
      },
      interactionResponses: [],
      credentialBindings: [],
    };
    await db.update(heartbeatRuns).set({
      runnerProfileJson: {
        nativeExecutionInput: execution,
        sessionCheckpoint: {
          backendKind: "codex_app_server",
          sessionId: native.normalizedSessionId,
          providerSessionId: "provider-session-1",
          activeTurnId: "provider-turn-1",
        },
      },
    }).where(eq(heartbeatRuns.id, runId));

    const stubBackend = {
      descriptor: async () => { throw new Error("Unexpected provider call"); },
      openSession: async () => { throw new Error("Unexpected provider call"); },
    };

    // Attempt 1: transient failure persists status="failed", nativePhase="retryable_failure" -> NOT terminal.
    capturedEvents = [];
    nativeRunnerMocks.executeNativeSession.mockRejectedValueOnce(new Error("provider_transport_failed"));
    await withRunExecutionTiming(runId, () => executePaperclipNativeSession({
      db,
      execution,
      runnerInstanceId: native.runnerInstanceId,
      backend: stubBackend,
    })).catch(() => undefined);

    const [retryableRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(retryableRun).toMatchObject({ status: "failed", nativePhase: "retryable_failure" });
    // Flush pending microtasks/promises to ensure no async emitAgentTaskRun fires.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(capturedEvents.filter((e) => e.event === "agent.task_run")).toHaveLength(0);

    expect(roots()).toHaveLength(0);

    // Final attempt: resumption claims the retry (returning status to "running") and attempt 3 exhausts retries -> emits ONCE.
    await db.update(heartbeatRuns).set({
      status: "running",
      finishedAt: null,
      error: null,
      errorCode: null,
      nativePhase: "observed",
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(nativeRunFinalizations).set({
      attempt: 2,
      phase: "observed",
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: new Date(Date.now() - 1_000),
    }).where(eq(nativeRunFinalizations.runId, runId));
    nativeRunnerMocks.executeNativeSession.mockRejectedValueOnce(new Error("provider_transport_failed"));
    await withRunExecutionTiming(runId, () => executePaperclipNativeSession({
      db,
      execution,
      runnerInstanceId: native.runnerInstanceId,
      backend: stubBackend,
    })).catch(() => undefined);

    const [terminalRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(terminalRun).toMatchObject({ status: "failed", nativePhase: "terminal_failure" });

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
    expect(roots()).toHaveLength(1);
    const [root] = roots();
    expect(root.attributes["paperclip.task.run.outcome"]).toBe("failed");
    expect(root.attributes["paperclip.task.run.wall_ms"]).toBe(terminalRun.finishedAt!.getTime() - terminalRun.createdAt.getTime());
    const attempts = spans().filter(span => span.name === "task.execution_attempt");
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) expect(attempt.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
  });

  it("emits agent.task_run when native restart recovery ends an unverified run inline or via boundAwaitingEvidence", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const now = new Date();

    // Case 1: claimNativeRestartRecoveries ends a foreign-space lapsed run inline.
    const inlineIssueId = randomUUID();
    const inlineRunId = randomUUID();
    const lapsedAt = new Date(now.getTime() - NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS - 10_000);
    await db.insert(issues).values({
      id: inlineIssueId,
      companyId,
      title: "Inline restart recovery timeout",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    await db.insert(heartbeatRuns).values({
      id: inlineRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      runtimeMode: "native",
      runtimeModeResolvedAt: lapsedAt,
      nativeIssueId: inlineIssueId,
      nativePhase: "observed",
      responsibleUserId: "user-responsible",
      startedAt: new Date(lapsedAt.getTime() - 30_000),
      contextSnapshot: { issueId: inlineIssueId },
    });
    await db.update(issues).set({ executionRunId: inlineRunId }).where(eq(issues.id, inlineIssueId));
    await db.insert(nativeRunFinalizations).values({
      runId: inlineRunId,
      companyId,
      issueId: inlineIssueId,
      phase: "observed",
      attempt: 1,
      leaseOwner: "foreign-owner-inline",
      leaseExpiresAt: lapsedAt,
      controllerGeneration: 1,
      controllerBootId: "foreign-boot-inline",
      controllerHostHash: "foreign-process-space",
      controllerPid: 999_998,
      controllerProcessStartedAt: new Date(lapsedAt.getTime() - 30_000),
    });

    capturedEvents = [];
    const inlineDispositions = await claimNativeRestartRecoveries({
      db,
      restartKind: "hard",
      runIds: [inlineRunId],
      now,
    });
    expect(inlineDispositions).toEqual([
      { kind: "blocked", runId: inlineRunId, reason: "controller_process_space_unverified" },
    ]);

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

    // Case 2: boundAwaitingEvidence ends a wait that exceeded the restart evidence hard cap.
    const boundedIssueId = randomUUID();
    const boundedRunId = randomUUID();
    const justExpiredAt = new Date(now.getTime() - 1_000);
    const waitedSince = new Date(now.getTime() - NATIVE_RESTART_EVIDENCE_HARD_CAP_MS - 10_000);
    await db.insert(issues).values({
      id: boundedIssueId,
      companyId,
      title: "Bounded awaiting evidence timeout",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    await db.insert(heartbeatRuns).values({
      id: boundedRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      runtimeMode: "native",
      runtimeModeResolvedAt: waitedSince,
      nativeIssueId: boundedIssueId,
      nativePhase: "observed",
      responsibleUserId: "user-responsible",
      startedAt: new Date(waitedSince.getTime() - 30_000),
      contextSnapshot: { issueId: boundedIssueId },
    });
    await db.update(issues).set({ executionRunId: boundedRunId }).where(eq(issues.id, boundedIssueId));
    await db.insert(nativeRunFinalizations).values({
      runId: boundedRunId,
      companyId,
      issueId: boundedIssueId,
      phase: "observed",
      attempt: 1,
      leaseOwner: "other-controller-grace",
      leaseExpiresAt: justExpiredAt,
      controllerGeneration: 1,
      controllerBootId: "other-boot-grace",
      controllerHostHash: "foreign-process-space",
      controllerPid: 999_997,
      controllerProcessStartedAt: new Date(waitedSince.getTime() - 30_000),
      failureDetail: { restartEvidenceWaitSince: waitedSince.toISOString() },
    });

    capturedEvents = [];
    const boundedDispositions = await claimNativeRestartRecoveries({
      db,
      restartKind: "hard",
      runIds: [boundedRunId],
      now,
    });
    expect(boundedDispositions).toEqual([
      { kind: "blocked", runId: boundedRunId, reason: expect.stringMatching(/^restart_evidence_timeout:/) },
    ]);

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

  it("returns finalizeNativeRun and projectCommittedRun without awaiting emitAgentTaskRun when leaving retryable_failure", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const now = new Date();

    // Case 1: projectCommittedRun transitioning failed/retryable_failure -> failed/committed must not await telemetry.
    const projIssueId = randomUUID();
    const projContractId = randomUUID();
    const projRunId = randomUUID();
    const projResultId = randomUUID();
    await db.insert(issues).values({
      id: projIssueId,
      companyId,
      title: "Non-blocking projection leaving retryable failure",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    await db.insert(completionContracts).values({
      id: projContractId,
      companyId,
      issueId: projIssueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "telemetry-nonblocking-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: {
        revision: "telemetry-nonblocking-v1",
        objective: "Project non-blocking",
        criteria: [{ id: "objective", requirement: "Return immediately" }],
      },
      canonicalSha256: `contract-${projContractId}`,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    const [projRun] = await db.insert(heartbeatRuns).values({
      id: projRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      runtimeMode: "native",
      nativeIssueId: projIssueId,
      nativePhase: "retryable_failure",
      nativeSessionId: projRunId,
      runnerInstanceId: randomUUID(),
      completionContractId: projContractId,
      completionContractSha256: `contract-${projContractId}`,
      startedAt: new Date(now.getTime() - 10_000),
      finishedAt: new Date(now.getTime() - 2_000),
      errorCode: "provider_transport_failed",
      contextSnapshot: { issueId: projIssueId },
    }).returning();
    await db.insert(nativeRunResults).values({
      id: projResultId,
      companyId,
      issueId: projIssueId,
      runId: projRunId,
      completionContractId: projContractId,
      serverFingerprint: `fp-${projResultId}`,
      schemaStatus: "accepted",
      resultJson: {
        terminal: { ...CONTROL_PLANE_CONFORMANCE_TERMINAL, runTerminalState: "failed", turnTerminalState: "failed" },
      },
      canonicalSha256: `sha-${projResultId}`,
    });
    const [projCoordinator] = await db.insert(nativeRunFinalizations).values({
      runId: projRunId,
      companyId,
      issueId: projIssueId,
      phase: "committed",
      resultId: projResultId,
    }).returning();

    let releaseProjTelemetry!: () => void;
    const pendingProjTelemetry = new Promise<void>((resolve) => {
      releaseProjTelemetry = resolve;
    });
    telemetryMocks.emitAgentTaskRun.mockImplementationOnce(() => pendingProjTelemetry);
    try {
      const outcome = await Promise.race([
        projectCommittedRun({ db, run: projRun!, coordinator: projCoordinator! }).then(() => "returned" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 250)),
      ]);
      expect(outcome).toBe("returned");
      expect(telemetryMocks.emitAgentTaskRun).toHaveBeenCalledTimes(1);
    } finally {
      releaseProjTelemetry();
      await pendingProjTelemetry;
    }

    // Case 2: finalizeNativeRun transitioning failed/retryable_failure -> failed/committed must not await telemetry.
    const finIssueId = randomUUID();
    const finContractId = randomUUID();
    const finRunId = randomUUID();
    const finSessionId = randomUUID();
    const finRunnerInstanceId = randomUUID();
    const finContractSha = `contract-${finContractId}`;
    await db.insert(issues).values({
      id: finIssueId,
      companyId,
      title: "Non-blocking finalizer leaving retryable failure",
      status: "in_progress",
      assigneeAgentId: agentId,
      createdByUserId: "user-creator",
      responsibleUserId: "user-responsible",
    });
    await db.insert(completionContracts).values({
      id: finContractId,
      companyId,
      issueId: finIssueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "telemetry-nonblocking-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: {
        revision: CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim.contractRevision,
        objective: "Finalize non-blocking",
        criteria: [{ id: "objective", requirement: "Return immediately" }],
      },
      canonicalSha256: finContractSha,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: finRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      runtimeMode: "native",
      nativeIssueId: finIssueId,
      nativeSessionId: finSessionId,
      runnerInstanceId: finRunnerInstanceId,
      completionContractId: finContractId,
      completionContractSha256: finContractSha,
      contextSnapshot: { issueId: finIssueId },
    });
    const port = new PaperclipControlPlanePort(db, {
      companyId,
      issueId: finIssueId,
      runId: finRunId,
      agentId,
      sessionId: finSessionId,
      completionContractId: finContractId,
      completionContractSha256: finContractSha,
      sourceInstanceId: finRunnerInstanceId,
      controlPlaneSourceInstanceId: "telemetry-nonblocking-test",
    });
    await port.openRun({
      identity: { runId: finRunId, sessionId: finSessionId, companyId, issueId: finIssueId, agentId },
      backendKind: "mock",
      sourceInstanceId: finRunnerInstanceId,
    });
    await port.completeRun({
      result: {
        ...CONTROL_PLANE_CONFORMANCE_RESULT,
        reportedWorkDisposition: "blocked",
        completionClaim: {
          ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
          objectiveSatisfied: false,
        },
        blocker: {
          reasonCode: "tool_error",
          owner: { kind: "agent", name: "worker" },
          unblockAction: "Retry after fixing tool failure.",
          scope: "task_wide",
        },
      },
      terminal: {
        ...CONTROL_PLANE_CONFORMANCE_TERMINAL,
        reportedWorkDisposition: "blocked",
        runTerminalState: "failed",
        turnTerminalState: "failed",
      },
      callerResultId: `${finRunId}:result`,
    });
    await db.update(heartbeatRuns).set({
      status: "failed",
      nativePhase: "retryable_failure",
      finishedAt: new Date(now.getTime() - 1_000),
      errorCode: "provider_transport_failed",
    }).where(eq(heartbeatRuns.id, finRunId));
    await db.update(nativeRunFinalizations).set({
      phase: "retryable_failure",
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
    }).where(eq(nativeRunFinalizations.runId, finRunId));

    telemetryMocks.emitAgentTaskRun.mockClear();
    let releaseFinTelemetry!: () => void;
    const pendingFinTelemetry = new Promise<void>((resolve) => {
      releaseFinTelemetry = resolve;
    });
    telemetryMocks.emitAgentTaskRun.mockImplementationOnce(() => pendingFinTelemetry);
    try {
      const outcome = await Promise.race([
        finalizeNativeRun({
          db,
          runId: finRunId,
          workspaceFinalizeStatus: "succeeded",
          projectRunStatus: true,
          skipNativeResponsePresentation: true,
          skipExternalConversationSettlement: true,
          skipNativeRecoveryNotices: true,
          skipExternalAgentSettlement: true,
        }).then(() => "returned" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 250)),
      ]);
      expect(outcome).toBe("returned");
      expect(telemetryMocks.emitAgentTaskRun).toHaveBeenCalledTimes(1);
    } finally {
      releaseFinTelemetry();
      await pendingFinTelemetry;
    }
  });

  it("emits agent.task_run when retiring a superseded native retry via restart recovery or session resumption", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const now = new Date();

    async function seedSupersededRetryFixture(label: string) {
      const issueId = randomUUID();
      const runId = randomUUID();
      const successorRunId = randomUUID();
      const leaseId = randomUUID();
      const workspaceId = randomUUID();
      const providerLeaseId = `daytona-lease-${label}`;
      const remoteCwd = `/workspace/${label}`;
      const failedAt = new Date(now.getTime() - 60_000);

      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Superseded retry ${label}`,
        status: "in_progress",
        assigneeAgentId: agentId,
        createdByUserId: "user-creator",
        responsibleUserId: "user-responsible",
        executionRunId: null,
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        runtimeMode: "native",
        runtimeModeResolvedAt: failedAt,
        nativeIssueId: issueId,
        nativePhase: "retryable_failure",
        responsibleUserId: "user-responsible",
        startedAt: new Date(failedAt.getTime() - 15_000),
        finishedAt: failedAt,
        errorCode: "provider_transport_failed",
        contextSnapshot: { issueId },
        runnerProfileJson: {
          nativeWorkspaceSync: {
            schema: "paperclip.native-workspace-sync/v3",
            state: "prepared",
            descriptorSha256: "a".repeat(64),
            baselineSha256: "b".repeat(64),
            finalHostSha256: null,
            workspaceId,
            leaseId,
            providerLeaseId,
            remoteCwd,
            resourceDisposition: null,
          },
        },
      });
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId,
        phase: "retryable_failure",
        attempt: 1,
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: new Date(now.getTime() - 1_000),
      });
      await db.insert(environmentLeases).values({
        id: leaseId,
        companyId,
        issueId,
        heartbeatRunId: runId,
        provider: "daytona",
        providerLeaseId,
        leasePolicy: "ephemeral",
        status: "active",
        metadata: { remoteCwd, driver: "sandbox" },
      });
      await db.insert(heartbeatRuns).values({
        id: successorRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        runtimeMode: "native",
        nativeIssueId: issueId,
        nativePhase: "committed",
        responsibleUserId: "user-responsible",
        startedAt: new Date(failedAt.getTime() + 5_000),
        finishedAt: new Date(failedAt.getTime() + 10_000),
        contextSnapshot: {
          issueId,
          previousRunId: runId,
          taskRetryRequestId: `retry-req-${label}`,
        },
      });
      return { issueId, runId };
    }

    // Path 1: native-restart-recovery
    const restartFixture = await seedSupersededRetryFixture("restart");
    capturedEvents = [];
    const restartDispositions = await claimNativeRestartRecoveries({
      db,
      restartKind: "hard",
      runIds: [restartFixture.runId],
      now,
    });
    expect(restartDispositions).toEqual([
      { kind: "blocked", runId: restartFixture.runId, reason: "native_retry_superseded" },
    ]);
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

    // Path 2: native-finalization-reconciler (claimNativeSessionResumptions)
    const resumeFixture = await seedSupersededRetryFixture("resumption");
    capturedEvents = [];
    const resumeClaims = await claimNativeSessionResumptions({
      db,
      runnerInstanceId: "test-runner",
      runIds: [resumeFixture.runId],
      now,
    });
    expect(resumeClaims).toEqual([]);
    const [retiredRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, resumeFixture.runId));
    expect(retiredRun?.nativePhase).toBe("terminal_failure");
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

  it("requires an explicit root telemetryDb when validateExecutionReconciliation settles controller containment", async () => {
    const { companyId, agentId } = await seedBaseCompany();
    const issueId = randomUUID();
    const runId = randomUUID();
    const actionId = randomUUID();

    await expect(
      validateExecutionReconciliation({
        db,
        telemetryDb: undefined as unknown as ReturnType<typeof createDb>,
        companyId,
        issueId,
        agentId,
        sourceRunId: runId,
        controllerContainment: { actionId, actorId: "user-board" },
        decision: {
          runId,
          providerStopped: true,
          controllerStopped: true,
          controllerAuthorityDigest: "a".repeat(64),
          actionOutcome: "not_performed",
          outcomeEvidence: "Verified original controller host stopped before containment.",
        },
      }),
    ).rejects.toThrow("controller_containment_requires_root_telemetry_db");
  });
});
