import { armCrashPointForTest } from "@paperclipai/shared/crash-points";
import { NATIVE_FINALIZATION_AUTOMATIC_BACKOFF_MS } from "./native-run-finalizer.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../delivery-work-notifications.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import * as pluginWorkspaces from "../plugin-workspaces.js";
import * as platformProof from "./native-workspace-platform-proof.js";
import { currentNativeControllerIdentity } from "./native-restart-recovery.js";
import { nativeSha256 } from "./canonical.js";
import { resumeNativeWorkspaceAfterOwnerStop } from "./native-workspace-owner-recovery.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readProcessStartedAt } from "../hot-restart.js";
import { withNativeWorkspaceFinalizationOwnership } from "./native-workspace-finalization-ownership.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  builtInManagedResources,
  companies,
  closeDedicatedDbConnections,
  completionContracts,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  issueRecoveryActions,
  issueThreadInteractions,
  plugins,
  projects,
  workspaceOperations,
  workAssessments,
  statusDecisions,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { workspaceRecoverySourceEligible } from "../workspace-recovery-source.js";
import * as environmentExecutionTarget from "../environment-execution-target.js";
import * as nativeWorkspaceSync from "./native-workspace-sync.js";
import * as remoteWorkspaces from "../remote-workspaces.js";
import { WorkspaceProviderFailureError } from "../workspace-provider-failure.js";
import { RemoteWorkspaceOperationError } from "../remote-workspace-transport.js";
import { attemptNativeWorkspaceFinalization, recordNativeWorkspaceFinalizationFailure, resumeNativeWorkspaceFinalization } from "./native-workspace-finalizer.js";
import { prepareNativeWorkspaceSync } from "./native-workspace-sync.js";
import { nativeWorkspaceFinalizationWork } from "./native-workspace-finalization-work.js";
import { reconcileNativeFinalizations } from "./native-finalization-reconciler.js";
import { environmentService } from "../environments.js";

describe("native workspace finalization recovery", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let connectionString: string;
  let db: ReturnType<typeof createDb>;
  let workspaceRoot: string;

  const companyId = randomUUID();
  const foreignCompanyId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const foreignProjectId = randomUUID();

  async function seedRun(input: {
    executionWorkspaceId: string;
    title: string;
    runId?: string;
  }) {
    const issueId = randomUUID();
    const contractId = randomUUID();
    const runId = input.runId ?? randomUUID();
    const resultId = randomUUID();

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: input.title,
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "native-workspace-finalizer-test-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { objective: input.title },
      canonicalSha256: `contract-${contractId}`,
      createdByActorType: "system",
      createdByActorId: "test",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: issueId,
      completionContractId: contractId,
      runnerProfileJson: {
        nativeExecutionInput: {
          binding: { executionWorkspaceId: input.executionWorkspaceId },
        },
      },
    });
    await db.insert(nativeRunResults).values({
      id: resultId,
      companyId,
      issueId,
      runId,
      completionContractId: contractId,
      serverFingerprint: `result-${resultId}`,
      schemaStatus: "accepted",
      resultJson: {},
      canonicalSha256: `result-${resultId}`,
    });
    await db.insert(nativeRunFinalizations).values({
      companyId,
      issueId,
      runId,
      phase: "result_accepted",
      resultId,
    });
    return { issueId, runId };
  }

  beforeAll(async () => {
    workspaceRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "paperclip-native-workspace-finalizer-"),
    );
    vi.stubEnv("WORKSPACE_OPERATION_LOG_BASE_PATH", path.join(workspaceRoot, "operation-logs"));
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_NATIVE_WORKSPACE_FINALIZER_TEST_DATABASE_URL");
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("paperclip-native-workspace-finalizer-");
    connectionString = external ?? temporary!.connectionString;
    db = createDb(connectionString, { maxConnections: 6 });

    await db.insert(companies).values([
      { id: companyId, name: "Native workspace owner", issuePrefix: "NWO" },
      {
        id: foreignCompanyId,
        name: "Foreign workspace owner",
        issuePrefix: "FWX",
      },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native workspace agent",
      adapterType: "paperclip_runner",
      status: "running",
    });
    await db.insert(projects).values([
      {
        id: projectId,
        companyId,
        name: "Native workspace project",
        status: "active",
      },
      {
        id: foreignProjectId,
        companyId: foreignCompanyId,
        name: "Foreign workspace project",
        status: "active",
      },
    ]);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function seedDotRunWithoutControllerFiles() {
    const executionWorkspaceId = randomUUID();
    const { issueId, runId } = await seedRun({ executionWorkspaceId, title: "External run on a replaced controller" });
    const [leaseRow] = await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: runId,
      provider: "daytona", providerLeaseId: randomUUID(), status: "active", leasePolicy: "ephemeral" }).returning();
    const lease = await environmentService(db).getLeaseById(leaseRow.id);
    if (!lease?.providerLeaseId) throw new Error("Expected the original sandbox lease");
    const remoteCwd = "/workspace";
    const nativeWorkspaceSync = { schema: "paperclip.native-workspace-sync/v3", state: "prepared",
      descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null,
      workspaceId: executionWorkspaceId, leaseId: lease.id, providerLeaseId: lease.providerLeaseId, remoteCwd };
    await db.update(heartbeatRuns).set({ driverKind: "openai_dot_mcp", runnerProfileJson: {
      nativeWorkspaceSync,
      nativeExecutionInput: { schema: "paperclip.native-execution-input.v6", provider: { kind: "openai_dot" },
        workspace: { access: "none", cwd: null }, binding: { runId, companyId, issueId, agentId, executionWorkspaceId } },
    } }).where(eq(heartbeatRuns.id, runId));
    return { runId, lease, remoteCwd, executionWorkspaceId, nativeWorkspaceSync };
  }

  it("prepares a workspace-free Dot for recovery on the original sandbox without controller files", async () => {
    const seed = await seedDotRunWithoutControllerFiles();
    const { runId, lease, remoteCwd, executionWorkspaceId } = seed;
    const input: Parameters<typeof prepareNativeWorkspaceSync>[0] = {
      db, runId, companyId, lease, workspaceId: executionWorkspaceId, workspaceLocalDir: workspaceRoot,
      target: { kind: "remote", transport: "sandbox", remoteCwd, reusableLeaseConfigured: false },
      restartRecovery: { kind: "reattach_remote_runner", runId, leaseOwner: "new-controller", controllerGeneration: 2,
        providerAttempt: 1, restartKind: "hard", recoveryRequestId: null,
        remote: { providerLeaseId: lease.providerLeaseId!, remoteCwd } },
    };
    await expect(prepareNativeWorkspaceSync(input)).resolves.toBeNull();
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(saved.runnerProfileJson?.nativeWorkspaceSync).toEqual(seed.nativeWorkspaceSync);
    await expect(prepareNativeWorkspaceSync({ ...input, lease: { ...lease, id: randomUUID() } }))
      .rejects.toThrow("native_remote_recovery_lease_mismatch");
    await db.update(heartbeatRuns).set({ driverKind: "codex_app_server" }).where(eq(heartbeatRuns.id, runId));
    await expect(prepareNativeWorkspaceSync(input)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("finalizes a workspace-free Dot without requiring the old controller's copyback files", async () => {
    const { runId } = await seedDotRunWithoutControllerFiles();
    expect(await resumeNativeWorkspaceFinalization({ db, runId })).toMatchObject({ status: "succeeded", executionWorkspaceId: null });
  });

  async function seedAbandonedCopyback() {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Accepted yield, abandoned copyback" });
    const owner = { token: randomUUID(), hostname: "replaced-controller", pid: 2,
      processStartedAt: "2026-10-10T00:02:55.560Z", controllerBootId: randomUUID() };
    await db.update(heartbeatRuns).set({ status: "running", nativePhase: "workspace_finalizing",
      runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner, preserved: "workspace descriptor" },
    }).where(eq(heartbeatRuns.id, seeded.runId));
    await db.update(issues).set({ executionRunId: seeded.runId }).where(eq(issues.id, seeded.issueId));
    await db.update(nativeRunFinalizations).set({ phase: "workspace_finalizing" }).where(eq(nativeRunFinalizations.runId, seeded.runId));
    const recovery = issueRecoveryActionService(db);
    const hold = { companyId, sourceIssueId: seeded.issueId, kind: "active_run_watchdog" as const,
      ownerType: "board" as const, cause: "native_workspace_finalization_owner_unverified",
      fingerprint: nativeSha256({ runId: seeded.runId, owner }), evidence: { runId: seeded.runId, owner }, maxAttempts: 1,
      nextAction: "Verify the previous controller and its workspace-copyback processes have stopped. Resume workspace finalization without another provider turn." };
    const action = await recovery.upsertSourceScoped(hold);
    await recovery.upsertSourceScoped(hold);
    return { ...seeded, owner, actionId: action.id, companyId, db, ownerToken: owner.token,
      actorId: "operator", controllerAndCopybackStopped: true as const,
      stopEvidence: "Deployment platform confirms the exact old container and all its processes exited." };
  }

  it("retains copyback-specific instructions after repeated recovery sweeps", async () => {
    const seed = await seedAbandonedCopyback();
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, seed.actionId));
    expect(action.status).toBe("escalated");
    expect(action.nextAction).toContain("workspace-copyback processes have stopped");
    expect(action.nextAction).not.toContain("replacement run");
    await db.update(issueRecoveryActions).set({ nextAction: "Start a replacement run" }).where(eq(issueRecoveryActions.id, seed.actionId));
    await withNativeWorkspaceFinalizationOwnership(seed, async () => "unexpected");
    const [repaired] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, seed.actionId));
    expect(repaired.nextAction).toContain("confirm that the previous server stopped");
    expect(repaired.attemptCount).toBe(action.attemptCount);
    expect(repaired.evidence?.recoveryBudget).toEqual(action.evidence?.recoveryBudget);
  });

  it("releases only the verified owner and resumes the saved result without changing its disposition", async () => {
    const seed = await seedAbandonedCopyback();
    const [before] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId));
    expect(await withNativeWorkspaceFinalizationOwnership(seed, async () => "unexpected")).toEqual({ acquired: false, reason: "owner_unverified" });
    const observed: Array<Promise<unknown>> = [];
    const stop = subscribeDeliveryWork(db, DELIVERY_QUEUES.nativeStatusReassessment, () => {
      observed.push(db.select({ profile: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, seed.runId)).then(rows => rows[0].profile));
    });
    const queued: Array<Promise<unknown>> = [];
    const stopQueued = subscribeDeliveryWork(db, DELIVERY_QUEUES.queuedRunDispatch, () => {
      queued.push(db.select({ profile: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, seed.runId)).then(rows => rows[0].profile));
    });
    let receipt: Awaited<ReturnType<typeof resumeNativeWorkspaceAfterOwnerStop>>;
    try {
      receipt = await resumeNativeWorkspaceAfterOwnerStop(seed);
      await vi.waitFor(() => expect(observed).toHaveLength(1));
      expect(await Promise.all(observed)).toEqual([{ preserved: "workspace descriptor" }]);
      await vi.waitFor(() => expect(queued).toHaveLength(1));
      expect(await Promise.all(queued)).toEqual([{ preserved: "workspace descriptor" }]);
    } finally { stop(); stopQueued(); }
    expect(receipt).toEqual({ runId: seed.runId, resultId: before.resultId, status: "queued" });
    const [after] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId));
    expect(after).toEqual(before);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
    expect(run.runnerProfileJson).toEqual({ preserved: "workspace descriptor" });
    expect(run.status).toBe("running");
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, seed.actionId));
    expect(action.evidence?.workspaceOwnerStop).toMatchObject({ owner: seed.owner, actorId: "operator", resultId: before.resultId, stopEvidence: seed.stopEvidence });
    expect(action.status).toBe("escalated"); // Only commitment resolves the hold.
    expect(action.wakePolicy).toBeNull();
    expect(await db.select().from(activityLog).where(eq(activityLog.runId, seed.runId))).toHaveLength(1);
    const file = path.join(workspaceRoot, seed.runId);
    expect(await withNativeWorkspaceFinalizationOwnership(seed, async () => {
      await fs.writeFile(file, "accepted work");
      return "resumed";
    })).toEqual({ acquired: true, value: "resumed" });
    expect(await fs.readFile(file, "utf8")).toBe("accepted work");
    // A duplicate confirmation neither clears a newer owner nor writes another audit.
    await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).resolves.toEqual(receipt);
    expect(await db.select().from(activityLog).where(eq(activityLog.runId, seed.runId))).toHaveLength(1);
  });

  it.each(["expired", "live", "unknown"] as const)("checks the coordinator lease before verified recovery: %s", async state => {
    const seed = await seedAbandonedCopyback();
    const leaseExpiresAt = state === "unknown" ? null : new Date(Date.now() + (state === "expired" ? -60_000 : 60_000));
    await db.update(nativeRunFinalizations).set({ leaseOwner: "previous-reconciler", leaseExpiresAt }).where(eq(nativeRunFinalizations.runId, seed.runId));
    if (state === "expired") {
      await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).resolves.toMatchObject({ status: "queued" });
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId)))[0].leaseOwner).toBe("previous-reconciler");
    } else {
      await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).rejects.toMatchObject({ status: 409 });
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId)))[0].runnerProfileJson?.nativeWorkspaceFinalizationOwner).toEqual(seed.owner);
    }
  });

  it.each(["pending", "resolved", "superseded", "unassigned"] as const)("requires authoritative reviewer recovery: %s", async state => {
    const seed = await seedAbandonedCopyback();
    const reviewerId = randomUUID(), sourceRunId = randomUUID(), sourceResultId = randomUUID(), assessmentId = randomUUID();
    const decisionId = randomUUID(), interactionId = randomUUID();
    await db.insert(agents).values({ id: reviewerId, companyId, name: "Review agent", adapterType: "paperclip_runner", status: "running" });
    const [actingRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, nativeIssueId: seed.issueId, runtimeMode: "native", status: "succeeded", completionContractId: actingRun.completionContractId, createdAt: new Date(actingRun.createdAt.getTime() - 60_000) });
    await db.insert(nativeRunResults).values({ id: sourceResultId, companyId, issueId: seed.issueId, runId: sourceRunId, completionContractId: actingRun.completionContractId!, serverFingerprint: sourceResultId, schemaStatus: "accepted", resultJson: {}, canonicalSha256: sourceResultId });
    await db.insert(workAssessments).values({ id: assessmentId, companyId, issueId: seed.issueId, runId: sourceRunId, contractId: actingRun.completionContractId!, resultId: sourceResultId, triggerKind: "native_result", triggerActorCompanyId: companyId, priorIssueStatus: "in_progress", priorStatusVersion: 0, policyVersion: "fixture", assessmentJson: {}, inputDigest: assessmentId });
    const [issue] = await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, seed.issueId)).returning();
    await db.insert(statusDecisions).values({ id: decisionId, companyId, issueId: seed.issueId, runId: sourceRunId, assessmentId, decisionVersion: 1, policyVersion: "fixture", fromStatus: "in_progress", toStatus: "in_review", reasonCode: "explicit_review", decisionJson: { projectedStatusVersion: issue.statusVersion }, decisionDigest: decisionId, applicationState: "applied" });
    await db.update(issues).set({ lastStatusDecisionId: state === "superseded" ? null : decisionId }).where(eq(issues.id, seed.issueId));
    await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId: seed.issueId, kind: "request_confirmation", sourceRunId, addresseeAgentId: state === "unassigned" ? agentId : reviewerId, createdByAgentId: agentId, continuationPolicy: "wake_assignee", status: state === "resolved" ? "accepted" : "pending", ...(state === "resolved" ? { resolvedByRunId: seed.runId, resolvedByAgentId: reviewerId } : {}), payload: { version: 1, prompt: "Review the completed work.", target: { type: "custom", key: "native_completion_review", revisionId: decisionId } } });
    await db.update(heartbeatRuns).set({ agentId: reviewerId, contextSnapshot: { issueId: seed.issueId, nativeReviewInteractionId: interactionId, nativeReviewDecisionId: decisionId } }).where(eq(heartbeatRuns.id, seed.runId));
    if (state === "pending" || state === "resolved") {
      await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).resolves.toMatchObject({ status: "queued" });
      expect((await db.select().from(issues).where(eq(issues.id, seed.issueId)))[0].assigneeAgentId).toBe(agentId);
    } else {
      await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).rejects.toMatchObject({ status: 409 });
    }
  });

  it.each(([
    ["workspace_finalizing", "monitor"], ["workspace_finalizing", "approval"],
    ["retryable_failure", "monitor"], ["retryable_failure", "approval"],
    ["result_accepted", "monitor"], ["result_accepted", "approval"],
  ] as const).flatMap(([phase, wait]) => (["operator", "automatic"] as const).map(mode => [phase, wait, mode] as const)))("commits the saved yield from %s preserving its %s wait via %s recovery", async (phase, wait, mode) => {
    const seed = await seedAbandonedCopyback();
    await db.update(nativeRunFinalizations).set({ phase,
      ...(phase === "retryable_failure" ? { attempt: 1, nextAttemptAt: new Date(Date.now() - 60_000),
        failureCode: "native_workspace_sync_out_failed" } : {}),
    }).where(eq(nativeRunFinalizations.runId, seed.runId));
    await db.update(heartbeatRuns).set({ nativePhase: phase }).where(eq(heartbeatRuns.id, seed.runId));
    const workspaceId = randomUUID();
    const cwd = path.join(workspaceRoot, seed.runId);
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, "saved.txt"), "accepted work");
    await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, projectId,
      mode: "local", strategyType: "local_directory", name: "Retained workspace", cwd });
    const nextCheckAt = new Date(Date.now() - 60_000); // Already due, like the staging runs.
    const policy = { monitor: { nextCheckAt: nextCheckAt.toISOString(), notes: "Check the existing PR." } };
    await db.update(issues).set({ executionWorkspaceId: workspaceId,
      ...(wait === "monitor" ? { executionPolicy: policy, monitorNextCheckAt: nextCheckAt } : {}),
    }).where(eq(issues.id, seed.issueId));
    const interactionId = randomUUID();
    if (wait === "approval") await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId: seed.issueId, sourceRunId: seed.runId,
      createdByAgentId: agentId, kind: "request_confirmation", status: "pending",
      payload: { version: 1, prompt: "Approve the plan?", target: { type: "issue_document",
        issueId: seed.issueId, key: "plan", revisionId: randomUUID() } },
    });
    const resultJson = {
      result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "yielded",
        summary: "Wait for the existing continuation.",
        completionClaim: { contractRevision: "test", objectiveSatisfied: false, criteria: [],
          remainingWork: [{ description: "Wait for the check or plan confirmation.", blocksCompletion: true }] },
        continuation: { kind: wait === "monitor" ? "monitor" : "response_wake",
          summary: "Wait for the existing continuation.", idempotencyKey: "saved-wait" },
        evidence: [], verification: [], attentionRequests: [], artifacts: [] },
      terminal: { schema: "paperclip.prp.terminal.v1", turnTerminalState: "completed",
        runTerminalState: "succeeded", reportedWorkDisposition: "yielded" },
    };
    await db.update(nativeRunResults).set({ resultJson }).where(eq(nativeRunResults.runId, seed.runId));
    const [accepted] = await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, seed.runId));

    // The real reconciler must remain fenced before operator confirmation.
    await reconcileNativeFinalizations(db, [seed.runId]);
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId)))[0].phase).toBe(phase);
    const [beforeConfirmation] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId));
    if (mode === "operator") {
      await resumeNativeWorkspaceAfterOwnerStop(seed);
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId)))[0]).toEqual(beforeConfirmation);
      await reconcileNativeFinalizations(db, [seed.runId]);
    } else {
      const worker = { provider: "railway" as const, projectId: "p", environmentId: "e", serviceId: "s", deploymentId: "d" };
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
      await db.update(heartbeatRuns).set({ runnerProfileJson: { ...run.runnerProfileJson, nativeWorkspaceFinalizationOwner: { ...seed.owner, worker } } }).where(eq(heartbeatRuns.id, seed.runId));
      const probe = vi.spyOn(platformProof, "requestWorkspaceWorkerStopProof").mockResolvedValue({ status: "verified", proof: { v: 1, iss: "paperclip-cloud", aud: "paperclip-workspace-worker-stop/v1", sub: "stack", runId: seed.runId, ownerToken: seed.owner.token, worker, stopped: true, iat: 1, exp: 61 } });
      try { await reconcileNativeFinalizations(db, [seed.runId]); } finally { probe.mockRestore(); }
    }

    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId)))[0]).toMatchObject({ phase: "committed", resultId: accepted.id });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId)))[0]).toMatchObject({ status: "succeeded", nativePhase: "committed" });
    expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, seed.runId))).toEqual([accepted]);
    expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, seed.actionId)))[0].status).toBe("resolved");
    const [issue] = await db.select().from(issues).where(eq(issues.id, seed.issueId));
    expect(issue.status).toBe(wait === "monitor" ? "in_progress" : "in_review");
    if (wait === "monitor") {
      expect(issue.monitorNextCheckAt).toEqual(nextCheckAt);
      expect(issue.executionPolicy).toEqual(policy);
    } else {
      expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId)))[0].status).toBe("pending");
    }
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, seed.issueId))).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.payload}->>'issueId' = ${seed.issueId}`)).toHaveLength(0);
    expect(await db.select().from(workspaceOperations).where(and(eq(workspaceOperations.heartbeatRunId, seed.runId),
      eq(workspaceOperations.phase, "workspace_finalize"), eq(workspaceOperations.status, "succeeded")))).toHaveLength(1);
    expect(await fs.readFile(path.join(cwd, "saved.txt"), "utf8")).toBe("accepted work");
  });

  it.each(["token", "company", "result", "newer owner", "missing confirmation", "malformed owner"])("rejects stale or unverified copyback recovery: %s", async changed => {
    const seed = await seedAbandonedCopyback();
    if (changed === "malformed owner") {
      const owner = { token: seed.ownerToken };
      await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seed.runId));
      await db.update(issueRecoveryActions).set({ evidence: { runId: seed.runId, owner } }).where(eq(issueRecoveryActions.id, seed.actionId));
    }
    if (changed === "token") seed.ownerToken = randomUUID();
    if (changed === "company") seed.companyId = foreignCompanyId;
    if (changed === "result") await db.update(nativeRunFinalizations).set({ resultId: null }).where(eq(nativeRunFinalizations.runId, seed.runId));
    if (changed === "newer owner") await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: { ...seed.owner, token: randomUUID() } } }).where(eq(heartbeatRuns.id, seed.runId));
    if (changed === "missing confirmation") Object.assign(seed, { controllerAndCopybackStopped: false });
    await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).rejects.toThrow();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
    expect(run.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toBeDefined();
    expect(await db.select().from(activityLog).where(eq(activityLog.runId, seed.runId))).toHaveLength(0);
  });

  it("rejects a locally live owner even after its advisory connection is gone", async () => {
    const seed = await seedAbandonedCopyback();
    const identity = await currentNativeControllerIdentity();
    const owner = { ...seed.owner, hostname: os.hostname(), pid: identity.pid,
      processStartedAt: identity.processStartedAt.toISOString(), controllerBootId: identity.bootId };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seed.runId));
    await db.update(issueRecoveryActions).set({ evidence: { runId: seed.runId, owner } }).where(eq(issueRecoveryActions.id, seed.actionId));
    await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).rejects.toThrow("still active");
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
    expect(run.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toEqual(owner);
  });

  it("does not reopen an old result after a newer task execution exists", async () => {
    const seed = await seedAbandonedCopyback();
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", startedAt: new Date(), nativeIssueId: seed.issueId });
    await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).rejects.toThrow("no longer current");
  });

  it("rejects stop confirmation while another controller holds the physical lock", async () => {
    const seed = await seedAbandonedCopyback();
    await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`native-workspace-finalization:${companyId}:${seed.runId}`}, 0))`);
      await expect(resumeNativeWorkspaceAfterOwnerStop(seed)).rejects.toThrow("still active");
    });
  });

  it("reuses a successful export even if an old controller wrote a later failed barrier", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Late failed barrier" });
    const [success] = await db.insert(workspaceOperations).values({ companyId, heartbeatRunId: seeded.runId,
      issueId: seeded.issueId, phase: "workspace_finalize", status: "succeeded" }).returning();
    await db.insert(workspaceOperations).values({ companyId, heartbeatRunId: seeded.runId,
      issueId: seeded.issueId, phase: "workspace_finalize", status: "failed", createdAt: new Date(Date.now() + 1000) });
    const operation = await resumeNativeWorkspaceFinalization({ db, runId: seeded.runId });
    expect(operation?.id).toBe(success.id);
    expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, seeded.runId))).toHaveLength(2);
  });

  it.each(["terminal_failure", "retryable_failure"] as const)(
    "rechecks %s admission before a delayed recovery starts another export",
    async (phase) => {
      const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Delayed recovery admission" });
      await db.insert(workspaceOperations).values({ companyId, heartbeatRunId: seeded.runId,
        issueId: seeded.issueId, phase: "workspace_finalize", status: "failed",
        stderrExcerpt: "workspace_sync_out_unsafe_archive\n" });
      // A sweep can select its run before live copyback publishes this outcome,
      // then enter the export path only after the live owner releases its lock.
      await db.update(nativeRunFinalizations).set({ phase,
        failureCode: "native_workspace_sync_out_unsafe_archive",
        failureDetail: { workspaceFinalizeAttempt: 1, recoveryOwner: { kind: "board" } },
        nextAttemptAt: phase === "retryable_failure" ? new Date(Date.now() + 60_000) : null,
      }).where(eq(nativeRunFinalizations.runId, seeded.runId));
      const [before] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seeded.runId));
      expect(await resumeNativeWorkspaceFinalization({ db, runId: seeded.runId })).toBeNull();
      expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, seeded.runId))).toHaveLength(1);
      const [after] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seeded.runId));
      expect(after).toEqual(before);
    },
  );

  it("keeps ordinary progress writable even when the application pool has one connection", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Small application pool" });
    const smallPool = createDb(connectionString, { maxConnections: 1 });
    const result = await withNativeWorkspaceFinalizationOwnership({ db: smallPool, companyId, runId: seeded.runId }, async (ownership) => {
      await ownership.assertHeld();
      await smallPool.update(heartbeatRuns).set({ updatedAt: new Date() }).where(eq(heartbeatRuns.id, seeded.runId));
      return "progress saved";
    });
    expect(result).toEqual({ acquired: true, value: "progress saved" });
  });

  it("skips recovery while the live heartbeat owns slow copyback", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Live copyback" });
    const live = await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, async (ownership) => {
      await ownership.assertHeld();
      expect(await resumeNativeWorkspaceFinalization({ db: createDb(connectionString, { maxConnections: 6 }), runId: seeded.runId })).toBeNull();
      expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, seeded.runId))).toEqual([]);
      return "copied";
    });
    expect(live).toEqual({ acquired: true, value: "copied" });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    expect(run.runnerProfileJson).not.toHaveProperty("nativeWorkspaceFinalizationOwner");
  });

  it("keeps the physical owner fenced after its lock connection dies until copyback joins", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Disconnected copyback" });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let published = false;
    const first = withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, async (ownership) => {
      enter(); await finished; await ownership.assertHeld(); published = true;
    });
    // Observe rejection immediately, while retaining the promise until its callback joins.
    const outcome = first.then(() => null, (error: unknown) => error);
    try {
      await entered;
      await db.execute(sql`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and pid <> pg_backend_pid()`);
      const second = await withNativeWorkspaceFinalizationOwnership({ db: createDb(connectionString, { maxConnections: 6 }), companyId, runId: seeded.runId }, async () => "must not run");
      expect(second).toEqual({ acquired: false, reason: "busy" });
      const [held] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
      expect(held.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toBeTruthy();
    } finally { finish(); }
    expect(await outcome).toBeTruthy();
    expect(published).toBe(false);
    expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, async () => "recovered"))
      .toEqual({ acquired: true, value: "recovered" });
  });

  it("recovers its own joined copyback receipt after the application pool disconnects during cleanup", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Reconnect joined copyback" });
    const interruptedDb = createDb(connectionString, { maxConnections: 6 });
    let joined = false;
    await expect(withNativeWorkspaceFinalizationOwnership({ db: interruptedDb, companyId, runId: seeded.runId }, async () => {
      await fs.writeFile(path.join(workspaceRoot, "joined-copyback.txt"), "durable work");
      joined = true;
      await interruptedDb.$client.end({ timeout: 1 });
    })).rejects.toThrow();
    expect(joined).toBe(true);
    const [beforeReconnect] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    const receipt = beforeReconnect.runnerProfileJson?.nativeWorkspaceFinalizationOwner as Record<string, unknown>;
    expect(receipt).toBeTruthy();
    for (const unknown of [{ ...receipt, controllerBootId: randomUUID() }, { ...receipt, token: randomUUID() }]) {
      await db.update(heartbeatRuns).set({ runnerProfileJson: { ...beforeReconnect.runnerProfileJson, nativeWorkspaceFinalizationOwner: unknown } })
        .where(eq(heartbeatRuns.id, seeded.runId));
      expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, async () => "must not run"))
        .toEqual({ acquired: false, reason: "owner_unverified" });
    }
    await db.update(heartbeatRuns).set({ runnerProfileJson: beforeReconnect.runnerProfileJson }).where(eq(heartbeatRuns.id, seeded.runId));
    expect(await withNativeWorkspaceFinalizationOwnership({ db: createDb(connectionString, { maxConnections: 6 }), companyId, runId: seeded.runId }, async () => "resumed"))
      .toEqual({ acquired: true, value: "resumed" });
  });

  it("never steals pending copyback from an orphan child after its controller is killed", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Orphan copyback child" });
    const output = path.join(workspaceRoot, "orphan-copyback.txt");
    const childScript = `const fs = require('node:fs'); setInterval(() => fs.appendFileSync(${JSON.stringify(output)}, 'copying\\n'), 25);`;
    const parentScript = `const {spawn} = require('node:child_process'); const child = spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], {detached:true, stdio:'ignore'}); console.log(child.pid); child.unref(); setInterval(() => {}, 1000);`;
    const parent = spawn(process.execPath, ["-e", parentScript], { stdio: ["ignore", "pipe", "ignore"] });
    const [chunk] = await once(parent.stdout!, "data");
    const childPid = Number(String(chunk).trim());
    expect(childPid).toBeGreaterThan(0);
    try {
      const startedAt = await readProcessStartedAt(parent.pid!);
      const exited = once(parent, "close");
      parent.kill("SIGKILL"); await exited;
      process.kill(childPid, 0); // The copyback child outlived the exact controller.
      await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: {
        token: randomUUID(), hostname: os.hostname(), pid: parent.pid, processStartedAt: startedAt,
      } } }).where(eq(heartbeatRuns.id, seeded.runId));
      const work = vi.fn(async () => "second physical writer");
      expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, work)).toEqual({ acquired: false, reason: "owner_unverified" });
      expect(work).not.toHaveBeenCalled();
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, seeded.issueId));
      expect(action).toMatchObject({ ownerType: "board", cause: "native_workspace_finalization_owner_unverified", wakePolicy: null });
    } finally {
      parent.kill("SIGKILL");
      try { process.kill(-childPid, "SIGKILL"); } catch { /* fixture already exited */ }
    }
  });

  it("recovers completed copyback after the exact controller process on this host exited", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Dead copyback controller" });
    await db.insert(workspaceOperations).values({ companyId, heartbeatRunId: seeded.runId,
      issueId: seeded.issueId, phase: "workspace_finalize", status: "succeeded" });
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await once(child, "spawn");
    const startedAt = await readProcessStartedAt(child.pid!);
    expect(startedAt).toBeTruthy();
    const exited = once(child, "close");
    child.kill("SIGTERM"); await exited;
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: {
      token: randomUUID(), hostname: os.hostname(), pid: child.pid, processStartedAt: startedAt,
    } } }).where(eq(heartbeatRuns.id, seeded.runId));
    expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, async () => "recovered"))
      .toEqual({ acquired: true, value: "recovered" });
  });

  it("automatically adopts a proven stopped deployment without another agent turn", async () => {
    const seed = await seedAbandonedCopyback();
    const worker = { provider: "railway" as const, projectId: "fixture-project", environmentId: "fixture-env", serviceId: "fixture-service", deploymentId: "fixture-old" };
    const owner = { ...seed.owner, worker };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner, preserved: "workspace descriptor" } }).where(eq(heartbeatRuns.id, seed.runId));
    await db.update(issueRecoveryActions).set({ fingerprint: nativeSha256({ runId: seed.runId, owner }), evidence: { runId: seed.runId, owner, preserved: "recovery evidence" } }).where(eq(issueRecoveryActions.id, seed.actionId));
    const [before] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId));
    const proof = { v: 1 as const, iss: "paperclip-cloud" as const, aud: "paperclip-workspace-worker-stop/v1" as const, sub: "stack", runId: seed.runId, ownerToken: owner.token, worker, stopped: true as const, iat: 1, exp: 61 };
    const probe = vi.spyOn(platformProof, "requestWorkspaceWorkerStopProof").mockResolvedValue({ status: "verified", proof });
    try {
      const work = vi.fn(async () => {
        const [recovery] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, seed.actionId));
        expect(recovery.evidence?.workspaceOwnerRecovery).toEqual({ state: "resuming" });
        expect(recovery.evidence?.preserved).toBe("recovery evidence");
        return "saved workspace copied";
      });
      expect(await withNativeWorkspaceFinalizationOwnership(seed, work)).toEqual({ acquired: true, value: "saved workspace copied" });
      expect(probe).toHaveBeenCalledWith({ runId: seed.runId, ownerToken: owner.token, worker });
      expect(work).toHaveBeenCalledOnce();
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
      expect(run.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toBeUndefined();
      expect(run.runnerProfileJson?.nativeWorkspaceOwnerStopProof).toEqual(proof);
      expect(run.runnerProfileJson?.preserved).toBe("workspace descriptor");
      const [after] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId));
      expect(after).toEqual(before);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId))).toHaveLength(0);
    } finally { probe.mockRestore(); }
  });

  it("retains the fence for unknown platform evidence and owner changes during verification", async () => {
    const seed = await seedAbandonedCopyback();
    const worker = { provider: "railway" as const, projectId: "p", environmentId: "e", serviceId: "s", deploymentId: "d" };
    const owner = { ...seed.owner, worker };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seed.runId));
    const probe = vi.spyOn(platformProof, "requestWorkspaceWorkerStopProof").mockResolvedValue({ status: "pending" });
    const work = vi.fn();
    try {
      expect(await withNativeWorkspaceFinalizationOwnership(seed, work)).toEqual({ acquired: false, reason: "platform_stop_pending" });
      const [recovery] = await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, seed.issueId), eq(issueRecoveryActions.fingerprint, nativeSha256({ runId: seed.runId, owner }))));
      expect(recovery.evidence?.workspaceOwnerRecovery).toEqual({ state: "operator_required" });
      const replacement = { ...owner, token: randomUUID() };
      probe.mockImplementation(async () => {
        await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: replacement } }).where(eq(heartbeatRuns.id, seed.runId));
        return { status: "verified", proof: { v: 1, iss: "paperclip-cloud", aud: "paperclip-workspace-worker-stop/v1", sub: "stack", runId: seed.runId, ownerToken: owner.token, worker, stopped: true, iat: 1, exp: 61 } };
      });
      expect(await withNativeWorkspaceFinalizationOwnership(seed, work)).toEqual({ acquired: false, reason: "binding_changed" });
      expect(work).not.toHaveBeenCalled();
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
      expect(run.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toEqual(replacement);
    } finally { probe.mockRestore(); }
  });

  it.each(["done", "cancelled", "execution replaced", "checkout replaced", "newer run", "queued legacy run", "reassigned", "result unbound", "result rejected", "run stopped"])("does not copy saved files after the task moves on during platform verification: %s", async changed => {
    const seed = await seedAbandonedCopyback();
    const worker = { provider: "railway" as const, projectId: "p", environmentId: "e", serviceId: "s", deploymentId: "d" };
    const owner = { ...seed.owner, worker };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seed.runId));
    const file = path.join(workspaceRoot, `${seed.runId}.txt`);
    await fs.writeFile(file, "new task work");
    const probe = vi.spyOn(platformProof, "requestWorkspaceWorkerStopProof").mockImplementation(async () => {
      if (changed === "done" || changed === "cancelled") await db.update(issues).set({ status: changed }).where(eq(issues.id, seed.issueId));
      if (changed === "execution replaced") await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, seed.issueId));
      if (changed === "checkout replaced") {
        const [other] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded" }).returning();
        await db.update(issues).set({ checkoutRunId: other.id }).where(eq(issues.id, seed.issueId));
      }
      if (changed === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, seed.issueId));
      if (changed === "result unbound") await db.update(nativeRunFinalizations).set({ resultId: null }).where(eq(nativeRunFinalizations.runId, seed.runId));
      if (changed === "result rejected") await db.update(nativeRunResults).set({ schemaStatus: "rejected" }).where(eq(nativeRunResults.runId, seed.runId));
      if (changed === "run stopped") await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, seed.runId));
      if (changed === "newer run" || changed === "queued legacy run") {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
        await db.insert(heartbeatRuns).values({ companyId, agentId,
          runtimeMode: changed === "newer run" ? "native" : "legacy",
          nativeIssueId: changed === "newer run" ? seed.issueId : null,
          contextSnapshot: { issueId: seed.issueId }, status: changed === "newer run" ? "succeeded" : "queued",
          createdAt: new Date(run.createdAt.getTime() + (changed === "newer run" ? 60_000 : -60_000)),
        });
      }
      return { status: "verified", proof: { v: 1, iss: "paperclip-cloud", aud: "paperclip-workspace-worker-stop/v1", sub: "stack", runId: seed.runId, ownerToken: owner.token, worker, stopped: true, iat: 1, exp: 61 } };
    });
    const copyback = vi.fn(async () => fs.writeFile(file, "old sandbox work"));
    try {
      expect(await withNativeWorkspaceFinalizationOwnership(seed, copyback)).toEqual({ acquired: false, reason: "binding_changed" });
      expect(copyback).not.toHaveBeenCalled();
      expect(await fs.readFile(file, "utf8")).toBe("new task work");
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
      expect(run.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toEqual(owner);
      expect(run.runnerProfileJson?.nativeWorkspaceOwnerStopProof).toBeUndefined();
    } finally { probe.mockRestore(); }
  });

  it("rechecks automatic task ownership at the copyback publication boundary", async () => {
    const seed = await seedAbandonedCopyback();
    const worker = { provider: "railway" as const, projectId: "p", environmentId: "e", serviceId: "s", deploymentId: "d" };
    const owner = { ...seed.owner, worker };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seed.runId));
    const probe = vi.spyOn(platformProof, "requestWorkspaceWorkerStopProof").mockResolvedValue({ status: "verified", proof: { v: 1, iss: "paperclip-cloud", aud: "paperclip-workspace-worker-stop/v1", sub: "stack", runId: seed.runId, ownerToken: owner.token, worker, stopped: true, iat: 1, exp: 61 } });
    const write = vi.fn();
    try {
      await expect(withNativeWorkspaceFinalizationOwnership(seed, async ownership => {
        await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, seed.issueId));
        await ownership.assertHeld();
        write();
      })).rejects.toThrow("native_workspace_finalization_ownership_lost");
      expect(write).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); }
  });

  it.each(["closed", "superseded"])("does not start a workspace operation when the real reconciler selects a %s task", async changed => {
    const seed = await seedAbandonedCopyback();
    const worker = { provider: "railway" as const, projectId: "p", environmentId: "e", serviceId: "s", deploymentId: "d" };
    const owner = { ...seed.owner, worker };
    const workspaceId = randomUUID(), cwd = path.join(workspaceRoot, seed.runId);
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, "current.txt"), "new task work");
    await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, projectId, mode: "local", strategyType: "local_directory", name: "Current workspace", cwd });
    await db.update(issues).set({ executionWorkspaceId: workspaceId,
      ...(changed === "closed" ? { status: "done" } : { executionRunId: null }),
    }).where(eq(issues.id, seed.issueId));
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seed.runId));
    const probe = vi.spyOn(platformProof, "requestWorkspaceWorkerStopProof").mockResolvedValue({ status: "verified", proof: { v: 1, iss: "paperclip-cloud", aud: "paperclip-workspace-worker-stop/v1", sub: "stack", runId: seed.runId, ownerToken: owner.token, worker, stopped: true, iat: 1, exp: 61 } });
    try {
      await reconcileNativeFinalizations(db, [seed.runId]);
      expect(probe).toHaveBeenCalledOnce();
      expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, seed.runId))).toHaveLength(0);
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seed.runId)))[0].phase).toBe("workspace_finalizing");
      expect(await fs.readFile(path.join(cwd, "current.txt"), "utf8")).toBe("new task work");
    } finally { probe.mockRestore(); }
  });

  it("surfaces an unverifiable foreign controller as board recovery without physical writes", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Foreign copyback controller" });
    const owner = { token: randomUUID(), hostname: "other-controller.invalid", pid: 42, processStartedAt: new Date().toISOString() };
    await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeWorkspaceFinalizationOwner: owner } }).where(eq(heartbeatRuns.id, seeded.runId));
    const work = vi.fn();
    expect(await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, work)).toEqual({ acquired: false, reason: "owner_unverified" });
    expect(work).not.toHaveBeenCalled();
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, seeded.issueId));
    expect(action).toMatchObject({ ownerType: "board", cause: "native_workspace_finalization_owner_unverified", wakePolicy: null, evidence: { runId: seeded.runId, owner } });
    expect(action.nextAction).toContain("confirm that the previous server stopped");
    expect(action.nextAction).not.toMatch(/\bverify\b/i);
    await expect(withNativeWorkspaceFinalizationOwnership({ db, companyId: foreignCompanyId, runId: seeded.runId }, work))
      .rejects.toThrow("native_workspace_finalization_binding_missing");
    const [held] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    expect(held.runnerProfileJson?.nativeWorkspaceFinalizationOwner).toEqual(owner);
  });

  it("does not start another recovery while workspace finalization is still running", async () => {
    const cwd = path.join(workspaceRoot, "slow-workspace");
    await fs.mkdir(cwd);
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Slow workspace export" });
    await db.insert(workspaceOperations).values({
      companyId, heartbeatRunId: seeded.runId, issueId: seeded.issueId,
      phase: "workspace_finalize", cwd, status: "failed",
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const stat = fs.stat.bind(fs);
    let calls = 0;
    const spy = vi.spyOn(fs, "stat").mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
      if (args[0] === cwd) { calls += 1; entered(); await held; }
      return stat(...args);
    });
    const first = resumeNativeWorkspaceFinalization({ db, runId: seeded.runId });
    try {
      await started;
      const second = resumeNativeWorkspaceFinalization({ db, runId: seeded.runId });
      // A second invocation must return busy without waiting for or executing the slow I/O.
      const outcome = await Promise.race([second, new Promise((resolve) => setTimeout(() => resolve("still-running"), 1_000))]);
      release();
      await Promise.all([first, second]);
      expect(outcome).toBeNull();
      expect(calls).toBe(1);
      const operations = await db.select().from(workspaceOperations).where(and(
        eq(workspaceOperations.heartbeatRunId, seeded.runId), eq(workspaceOperations.status, "succeeded"),
      ));
      expect(operations).toHaveLength(1);
    } finally { release(); await first; spy.mockRestore(); }
  });

  it.each(["plugin", "adapter_managed"])("resumes accepted work without Core files for %s storage", async providerType => {
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId, projectId,
      name: "Plugin-only work", providerType, providerRef: "provider:opaque-worktree", cwd: "/workspaces/plugin-only",
      mode: "isolated_workspace", strategyType: providerType === "plugin" ? "git_worktree" : "project_primary",
      branchName: "task-branch", metadata: providerType === "plugin" ? {} : { runnerTaskWorkspaceOwner: { agentId } } }).returning();
    const seeded = await seedRun({ executionWorkspaceId: workspace.id, title: "Plugin result before controller restart" });
    const plan = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const inspect = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockResolvedValue({ kind: "inspection",
      branchName: "task-branch", headSha: "a".repeat(40), hasDirtyTrackedFiles: true, hasUntrackedFiles: false,
      hasLocalOnlyData: true, isMergedIntoBase: false, remotelyRecoverable: false });
    try {
      expect(await resumeNativeWorkspaceFinalization({ db, runId: seeded.runId })).toMatchObject({ status: "succeeded" });
      if (providerType === "plugin") expect(inspect).toHaveBeenCalledWith(db, undefined,
        expect.objectContaining({ id: workspace.id }), expect.objectContaining({ agentId, runId: seeded.runId }));
      else expect(inspect).not.toHaveBeenCalled();
    } finally { inspect.mockRestore(); plan.mockRestore(); }
  });

  it.each(["pre-placement request", "crash before dispatch"] as const)("replays the recorded route after %s", async scenario => {
    const pluginId = randomUUID(), environmentId = randomUUID(), workspaceId = randomUUID();
    const binding = { pluginId, projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
      sourceRevision: "fixture-revision", workspaceRef: "provider:pre-placement" };
    await db.insert(plugins).values({
      id: pluginId, pluginKey: pluginId, packageName: "test-storage", version: "1.0.0", status: "ready",
      manifestJson: { capabilities: ["workspaces.manage"], resourceLifecycle: ["project"],
        workspaceProvider: { finalizationVersion: 1 },
        environmentDrivers: [{ driverKey: "portable", sessionHandoffVersion: 1 }] } as never,
    });
    await db.insert(environments).values({ id: environmentId, name: `Portable tasks ${environmentId}`, driver: "plugin" });
    const [workspace] = await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId, name: "Pre-placement worktree", providerType: "plugin", providerRef: binding.workspaceRef,
      mode: "isolated_workspace", strategyType: "git_worktree", branchName: "task-branch", metadata: { workspaceProvider: binding },
    }).returning();
    const { runId, issueId } = await seedRun({ executionWorkspaceId: workspaceId, title: "Workspace finalization interrupted during upgrade" });
    await db.insert(environmentLeases).values({
      companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
      status: "active", provider: "plugin:fixture:portable", providerLeaseId: "live-task",
      metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true },
    });
    const result = { kind: "finalized", branchName: "task-branch", headSha: "a".repeat(40) };
    const worker = vi.fn().mockResolvedValue(result);
    const workers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call: worker } as unknown as pluginWorkspaces.WorkspaceWorkers;
    const resume = () => resumeNativeWorkspaceFinalization({ db, runId, pluginWorkerManager: workers });
    if (scenario === "pre-placement request") {
      worker.mockRejectedValueOnce(new Error("fixture reply lost"));
      await expect(pluginWorkspaces.callWorkspaceProvider(db, workers, {
        workspace, runId, agentId, operation: { kind: "finalize", binding },
      })).rejects.toThrow();
      await db.insert(workspaceOperations).values({
        companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        phase: "workspace_finalize", status: "running", metadata: {},
      });
      await expect(resume()).resolves.toMatchObject({ status: "succeeded" });
      const requests = worker.mock.calls.map(([, , request]) => request);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.operationId).toBe(requests[0]?.operationId);
      expect(requests.every(request => request.taskLease === undefined)).toBe(true);
    } else {
      const disarm = armCrashPointForTest("workspace.finalize.after_start_before_copyback");
      try { await expect(resume()).rejects.toThrow("workspace.finalize.after_start_before_copyback"); }
      finally { disarm(); }
      expect(worker).not.toHaveBeenCalled();
      const taskLease = { environmentId, driverKey: "portable", providerLeaseId: "live-task" };
      const [interrupted] = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, runId));
      expect(interrupted).toMatchObject({ status: "running", metadata: { pluginWorkspaceTaskLease: taskLease } });
      await db.update(environmentLeases).set({ status: "released" }).where(eq(environmentLeases.heartbeatRunId, runId));
      await expect(resume()).resolves.toMatchObject({ status: "succeeded", metadata: { pluginWorkspaceTaskLease: taskLease } });
      expect(worker).toHaveBeenCalledExactlyOnceWith(pluginId, "workspaceOperation",
        expect.objectContaining({ taskLease, runId, agentId, operation: { kind: "finalize", binding } }), 40_000);
    }
  });

  it("resolves portable task placement from an expired run-bound lease while preferring active leases and ignoring failed or superseded predecessors", async () => {
    const pluginId = randomUUID(), environmentId = randomUUID(), workspaceId = randomUUID();
    const binding = { pluginId, projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
      sourceRevision: "fixture-revision", workspaceRef: "provider:mid-run-expired-lease" };
    await db.insert(plugins).values({
      id: pluginId, pluginKey: pluginId, packageName: "test-storage-expired", version: "1.0.0", status: "ready",
      manifestJson: { capabilities: ["workspaces.manage"], resourceLifecycle: ["project"],
        workspaceProvider: { finalizationVersion: 1 },
        environmentDrivers: [{ driverKey: "portable", sessionHandoffVersion: 1 }] } as never,
    });
    await db.insert(environments).values({ id: environmentId, name: `Portable tasks ${environmentId}`, driver: "plugin" });
    const [workspace] = await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId, name: "Mid-run deploy worktree", providerType: "plugin", providerRef: binding.workspaceRef,
      mode: "isolated_workspace", strategyType: "git_worktree", branchName: "task-branch", metadata: { workspaceProvider: binding },
    }).returning();
    const { runId, issueId } = await seedRun({ executionWorkspaceId: workspaceId, title: "Mid-run deploy expired lease" });

    // Failed pre-turn startup leases and portable-superseded leases must never be chosen.
    await db.insert(environmentLeases).values([
      {
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: "failed", provider: "plugin:fixture:portable", providerLeaseId: "failed-startup-task",
        createdAt: new Date(Date.now() - 30_000),
        metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true },
      },
      {
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: "expired", provider: "plugin:fixture:portable", providerLeaseId: "superseded-portable-task",
        createdAt: new Date(Date.now() - 20_000),
        metadata: {
          pluginId, agentId, driverKey: "portable", runnerTaskLease: true, runnerTaskDispatched: true,
          portableTaskSuccessor: { targetLeaseId: randomUUID(), sourceLeaseId: "superseded-portable-task" },
        },
      },
    ]);
    await expect(pluginWorkspaces.resolvePluginWorkspaceFinalization(db, workspace, { runId, agentId }))
      .resolves.toEqual({ kind: "finalize", taskLease: undefined });

    // An older undispatched expired lease + the newer dispatched expired lease that actually executed the run.
    await db.insert(environmentLeases).values([
      {
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: "expired", provider: "plugin:fixture:portable", providerLeaseId: "undispatched-expired-task",
        createdAt: new Date(Date.now() - 10_000),
        metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true },
      },
      {
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: "expired", provider: "plugin:fixture:portable", providerLeaseId: "executed-expired-task",
        createdAt: new Date(Date.now() - 5_000),
        metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true, runnerTaskDispatched: true },
      },
    ]);
    await expect(pluginWorkspaces.resolvePluginWorkspaceFinalization(db, workspace, { runId, agentId }))
      .resolves.toEqual({
        kind: "finalize",
        taskLease: { environmentId, driverKey: "portable", providerLeaseId: "executed-expired-task" },
      });

    // Two unsuperseded dispatched expired leases for the same run fail closed rather than guessing.
    const [conflictingDispatched] = await db.insert(environmentLeases).values({
      companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
      status: "expired", provider: "plugin:fixture:portable", providerLeaseId: "second-dispatched-expired-task",
      createdAt: new Date(Date.now() - 1_000),
      metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true, runnerTaskDispatched: true },
    }).returning();
    await expect(pluginWorkspaces.resolvePluginWorkspaceFinalization(db, workspace, { runId, agentId }))
      .rejects.toThrow("Workspace Launcher placement is ambiguous");
    await db.delete(environmentLeases).where(eq(environmentLeases.id, conflictingDispatched.id));

    // An active lease still takes precedence over expired history, and >1 active leases still fail closed.
    const [activeOne] = await db.insert(environmentLeases).values({
      companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
      status: "active", provider: "plugin:fixture:portable", providerLeaseId: "live-active-task",
      metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true },
    }).returning();
    await expect(pluginWorkspaces.resolvePluginWorkspaceFinalization(db, workspace, { runId, agentId }))
      .resolves.toEqual({
        kind: "finalize",
        taskLease: { environmentId, driverKey: "portable", providerLeaseId: "live-active-task" },
      });
    const [activeTwo] = await db.insert(environmentLeases).values({
      companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
      status: "active", provider: "plugin:fixture:portable", providerLeaseId: "duplicate-active-task",
      metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true },
    }).returning();
    await expect(pluginWorkspaces.resolvePluginWorkspaceFinalization(db, workspace, { runId, agentId }))
      .rejects.toThrow("Workspace Launcher placement is ambiguous");
    await db.delete(environmentLeases).where(eq(environmentLeases.id, activeTwo.id));
    await db.delete(environmentLeases).where(eq(environmentLeases.id, activeOne.id));
  });

  it.each(["operation_metadata", "coordinator_failure_detail"] as const)(
    "re-resolves an expired run-bound taskLease on finalization retries when the failed first attempt recorded no pluginWorkspaceTaskLease (%s)",
    async (causeSource) => {
      const pluginId = randomUUID(), environmentId = randomUUID(), workspaceId = randomUUID();
      const binding = { pluginId, projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
        sourceRevision: "fixture-revision", workspaceRef: `provider:retry-expired-lease-${causeSource}` };
      await db.insert(plugins).values({
        id: pluginId, pluginKey: pluginId, packageName: "test-storage-retry-expired", version: "1.0.0", status: "ready",
        manifestJson: { capabilities: ["workspaces.manage"], resourceLifecycle: ["project"],
          workspaceProvider: { finalizationVersion: 1 },
          environmentDrivers: [{ driverKey: "portable", sessionHandoffVersion: 1 }] } as never,
      });
      await db.insert(environments).values({ id: environmentId, name: `Portable retry ${environmentId}`, driver: "plugin" });
      await db.insert(executionWorkspaces).values({
        id: workspaceId, companyId, projectId, name: "Retry expired lease worktree", providerType: "plugin",
        providerRef: binding.workspaceRef, mode: "isolated_workspace", strategyType: "git_worktree",
        branchName: "task-branch", metadata: { workspaceProvider: binding },
      });
      const { runId, issueId } = await seedRun({
        executionWorkspaceId: workspaceId,
        title: `Finalization retry after mid-run server deploy expired lease (${causeSource})`,
      });
      const expectedTaskLease = { environmentId, driverKey: "portable", providerLeaseId: "expired-sandbox-task" };
      await db.insert(environmentLeases).values({
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: "expired", releasedAt: new Date(), provider: "plugin:fixture:portable",
        providerLeaseId: expectedTaskLease.providerLeaseId,
        metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true, runnerTaskDispatched: true },
      });
      const providerCause = "plugin_workspace_inspection_failed: kind=provider reason=remote_incomplete";
      if (causeSource === "coordinator_failure_detail") {
        await db.update(nativeRunFinalizations).set({
          phase: "retryable_failure",
          failureCode: "native_workspace_sync_out_failed",
          failureDetail: {
            failureCause: providerCause,
            workspaceFinalizeAttempt: 1,
          },
        }).where(eq(nativeRunFinalizations.runId, runId));
      }
      // Simulate a failed first workspace_finalize attempt that omitted pluginWorkspaceTaskLease.
      await db.insert(workspaceOperations).values({
        companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        phase: "workspace_finalize", status: "failed",
        stderrExcerpt: "plugin_workspace_inspection_failed\n",
        metadata: causeSource === "operation_metadata"
          ? {
              owningService: "native_workspace_finalizer",
              workspaceSync: {
                code: "workspace_sync_out_failed",
                cause: providerCause,
              },
            }
          : { adapterType: "paperclip_runner", executionTargetKind: "remote" },
      });
      const worker = vi.fn(async (_id: string, _method: string, request: { taskLease?: unknown }) => {
        if (!request.taskLease) {
          throw new WorkspaceProviderFailureError({
            kind: "provider",
            reason: "remote_incomplete",
            retryable: true,
            message: "Workspace storage operation is incomplete; retry the same workspace",
          });
        }
        return { kind: "finalized", branchName: "task-branch", headSha: "d".repeat(40) };
      });
      const workers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call: worker } as unknown as pluginWorkspaces.WorkspaceWorkers;

      const resumed = await resumeNativeWorkspaceFinalization({ db, runId, pluginWorkerManager: workers });
      expect(resumed).toMatchObject({
        status: "succeeded",
        metadata: { pluginWorkspaceTaskLease: expectedTaskLease },
      });
      expect(worker).toHaveBeenCalledExactlyOnceWith(
        pluginId,
        "workspaceOperation",
        expect.objectContaining({
          runId,
          agentId,
          taskLease: expectedTaskLease,
          operation: { kind: "finalize", binding },
        }),
        40_000,
      );
    },
  );

  it.each([
    "timeout",
    "transport",
    "worker_exited",
    "legacy_running_then_timeout",
    "legacy_running_then_provider_error",
    "branch_mismatch_after_completed_save",
  ] as const)(
    "preserves the original lease-less operationId on retry when a prior save completed or had an uncertain outcome (%s)",
    async (uncertainMode) => {
      const pluginId = randomUUID(), environmentId = randomUUID(), workspaceId = randomUUID();
      const binding = {
        pluginId, projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
        sourceRevision: "fixture-revision", workspaceRef: `provider:uncertain-${uncertainMode}`,
      };
      await db.insert(plugins).values({
        id: pluginId, pluginKey: pluginId, packageName: "test-storage-uncertain", version: "1.0.0", status: "ready",
        manifestJson: {
          capabilities: ["workspaces.manage"], resourceLifecycle: ["project"],
          workspaceProvider: { finalizationVersion: 1 },
          environmentDrivers: [{ driverKey: "portable", sessionHandoffVersion: 1 }],
        } as never,
      });
      await db.insert(environments).values({ id: environmentId, name: `Portable uncertain ${environmentId}`, driver: "plugin" });
      const [workspace] = await db.insert(executionWorkspaces).values({
        id: workspaceId, companyId, projectId, name: "Uncertain save worktree", providerType: "plugin",
        providerRef: binding.workspaceRef, mode: "isolated_workspace", strategyType: "git_worktree",
        branchName: "task-branch", metadata: { workspaceProvider: binding },
      }).returning();
      const { runId, issueId } = await seedRun({
        executionWorkspaceId: workspaceId,
        title: `Uncertain finalize replay (${uncertainMode})`,
      });
      await db.insert(environmentLeases).values({
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: "expired", releasedAt: new Date(), provider: "plugin:fixture:portable",
        providerLeaseId: "expired-sandbox-task",
        metadata: { pluginId, agentId, driverKey: "portable", runnerTaskLease: true, runnerTaskDispatched: true },
      });

      const worker = vi.fn();
      const workers = {
        getWorker: () => ({ supportedMethods: ["workspaceOperation"] }),
        call: worker,
      } as unknown as pluginWorkspaces.WorkspaceWorkers;

      // Dispatch an initial lease-less request whose reply was lost so we know its exact operationId.
      worker.mockRejectedValueOnce(new Error("fixture reply lost"));
      await expect(
        pluginWorkspaces.callWorkspaceProvider(db, workers, {
          workspace, runId, agentId, operation: { kind: "finalize", binding },
        }),
      ).rejects.toThrow();

      if (
        uncertainMode === "legacy_running_then_timeout" ||
        uncertainMode === "legacy_running_then_provider_error"
      ) {
        await db.insert(workspaceOperations).values({
          companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
          phase: "workspace_finalize", status: "running",
          createdAt: new Date(Date.now() - 10_000),
          metadata: {},
        });
      }
      const recordedCause =
        uncertainMode === "branch_mismatch_after_completed_save"
          ? "plugin_workspace_branch_mismatch"
          : uncertainMode === "legacy_running_then_provider_error"
            ? "plugin_workspace_inspection_failed: kind=provider reason=remote_incomplete"
            : `plugin_workspace_inspection_failed: kind=${
                uncertainMode === "legacy_running_then_timeout" ? "timeout" : uncertainMode
              }`;
      await db.insert(workspaceOperations).values({
        companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        phase: "workspace_finalize", status: "failed",
        stderrExcerpt:
          uncertainMode === "branch_mismatch_after_completed_save"
            ? "plugin_workspace_branch_mismatch\n"
            : "plugin_workspace_inspection_failed\n",
        metadata: {
          owningService: "native_workspace_finalizer",
          workspaceSync: {
            code: "workspace_sync_out_failed",
            cause: recordedCause,
          },
        },
      });

      worker.mockResolvedValueOnce({ kind: "finalized", branchName: "task-branch", headSha: "e".repeat(40) });
      await expect(resumeNativeWorkspaceFinalization({ db, runId, pluginWorkerManager: workers })).resolves.toMatchObject({
        status: "succeeded",
      });
      const requests = worker.mock.calls.map(([, , request]) => request);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.operationId).toBe(requests[0]?.operationId);
      expect(requests[1]?.taskLease).toBeUndefined();
    },
  );

  it.each(["active lease", "retry after failed finalize and released lease", "archived leased environment"] as const)(
    "forwards the plugin environment during finalization when workspaceEnvironmentVersion is 1 (%s)",
    async scenario => {
      const pluginId = randomUUID(), environmentId = randomUUID(), workspaceId = randomUUID();
      const pluginKey = `plugin-env-${pluginId}`;
      const binding = { pluginId, projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
        sourceRevision: "fixture-revision", workspaceRef: `provider:env-${scenario}` };
      await db.insert(plugins).values({
        id: pluginId, pluginKey, packageName: "test-storage-env", version: "1.0.0", status: "ready",
        manifestJson: { capabilities: ["workspaces.manage"], resourceLifecycle: ["project"],
          workspaceProvider: { finalizationVersion: 1, workspaceEnvironmentVersion: 1 },
          environmentDrivers: [{ driverKey: "sandbox-tasks" }] } as never,
      });
      await db.insert(environments).values({
        id: environmentId, name: `Sandbox tasks ${environmentId}`, driver: "plugin",
        status: scenario === "archived leased environment" ? "archived" : "active",
        config: { pluginKey, driverKey: "sandbox-tasks", driverConfig: { region: "us-east-1" } },
      });
      await db.insert(executionWorkspaces).values({
        id: workspaceId, companyId, projectId, name: "Plugin env worktree", providerType: "plugin",
        providerRef: binding.workspaceRef, mode: "isolated_workspace", strategyType: "git_worktree",
        branchName: "task-branch",
        metadata: { workspaceProvider: binding },
      });
      const { runId, issueId } = await seedRun({ executionWorkspaceId: workspaceId, title: `Finalize with env: ${scenario}` });
      await db.insert(environmentLeases).values({
        companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
        status: scenario === "active lease" ? "active" : "released",
        releasedAt: scenario === "active lease" ? null : new Date(),
        provider: `plugin:${pluginKey}:sandbox-tasks`, providerLeaseId: "task-123",
        metadata: { pluginId, agentId, driverKey: "sandbox-tasks", runnerTaskLease: true },
      });
      if (scenario === "retry after failed finalize and released lease") {
        await db.insert(workspaceOperations).values({
          companyId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
          phase: "workspace_finalize", status: "failed", stderrExcerpt: "previous failure\n", metadata: {},
        });
      }
      const worker = vi.fn().mockResolvedValue({ kind: "finalized", branchName: "task-branch", headSha: "c".repeat(40) });
      const workers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call: worker } as unknown as pluginWorkspaces.WorkspaceWorkers;
      await expect(resumeNativeWorkspaceFinalization({ db, runId, pluginWorkerManager: workers })).resolves.toMatchObject({
        status: "succeeded",
      });
      expect(worker).toHaveBeenCalledExactlyOnceWith(pluginId, "workspaceOperation",
        expect.objectContaining({
          runId,
          agentId,
          operation: { kind: "finalize", binding },
          environment: { id: environmentId, driverKey: "sandbox-tasks", config: { region: "us-east-1" } },
        }), 40_000);
    },
  );

  it.each([
    "opt-out provider",
    "foreign environment pluginKey",
    "workspace config without run lease",
    "foreign company environment",
  ] as const)(
    "omits environment during finalization for %s",
    async scenario => {
      const pluginId = randomUUID(), environmentId = randomUUID(), workspaceId = randomUUID();
      const pluginKey = `plugin-guard-${pluginId}`;
      const binding = { pluginId, projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
        sourceRevision: "fixture-revision", workspaceRef: `provider:guard-${scenario}` };
      await db.insert(plugins).values({
        id: pluginId, pluginKey, packageName: "test-storage-guard", version: "1.0.0", status: "ready",
        manifestJson: { capabilities: ["workspaces.manage"], resourceLifecycle: ["project"],
          workspaceProvider: scenario === "opt-out provider"
            ? { finalizationVersion: 1 }
            : { finalizationVersion: 1, workspaceEnvironmentVersion: 1 },
          environmentDrivers: [{ driverKey: "sandbox-tasks" }] } as never,
      });
      await db.insert(environments).values({
        id: environmentId, name: `Guarded tasks ${environmentId}`, driver: "plugin",
        config: {
          pluginKey: scenario === "foreign environment pluginKey" ? "other-plugin" : pluginKey,
          driverKey: "sandbox-tasks",
          driverConfig: { secretScope: "foreign" },
        },
      });
      if (scenario === "foreign company environment") {
        const otherCompanyId = randomUUID();
        await db.insert(companies).values({
          id: otherCompanyId, name: `Other ${otherCompanyId}`, issuePrefix: `O${otherCompanyId.slice(0, 6).toUpperCase()}`,
        });
        await db.insert(builtInManagedResources).values({
          companyId: otherCompanyId,
          bundleKey: "test-bundle",
          resourceKind: "environment",
          resourceKey: `env-${environmentId}`,
          resourceId: environmentId,
          stockVersion: "1.0.0",
          stockHash: "hash-foreign-env",
        });
      }
      await db.insert(executionWorkspaces).values({
        id: workspaceId, companyId, projectId, name: "Guarded plugin worktree", providerType: "plugin",
        providerRef: binding.workspaceRef, mode: "isolated_workspace", strategyType: "git_worktree",
        branchName: "task-branch",
        metadata: {
          workspaceProvider: binding,
          ...(scenario === "workspace config without run lease" ? { config: { environmentId } } : {}),
        },
      });
      const { runId, issueId } = await seedRun({ executionWorkspaceId: workspaceId, title: `Finalize guard: ${scenario}` });
      if (scenario !== "workspace config without run lease") {
        await db.insert(environmentLeases).values({
          companyId, environmentId, executionWorkspaceId: workspaceId, heartbeatRunId: runId, issueId,
          status: "active", provider: `plugin:${pluginKey}:sandbox-tasks`, providerLeaseId: "task-guard",
          metadata: { pluginId, agentId, driverKey: "sandbox-tasks" },
        });
      }
      const worker = vi.fn().mockResolvedValue({ kind: "finalized", branchName: "task-branch", headSha: "d".repeat(40) });
      const workers = { getWorker: () => ({ supportedMethods: ["workspaceOperation"] }), call: worker } as unknown as pluginWorkspaces.WorkspaceWorkers;
      await expect(resumeNativeWorkspaceFinalization({ db, runId, pluginWorkerManager: workers })).resolves.toMatchObject({
        status: "succeeded",
      });
      expect(worker).toHaveBeenCalledTimes(1);
      const [, , request] = worker.mock.calls[0]!;
      expect(request).not.toHaveProperty("environment");
    },
  );

  it.each(["synthetic plugin unavailable", "plugin_workspace_branch_mismatch", "plugin_workspace_owner_mismatch"])("defers plugin failure without aborting other result recovery: %s", async message => {
    const [unavailable, healthy] = await db.insert(executionWorkspaces).values([
      { companyId, projectId, name: "Unavailable plugin", providerType: "plugin", providerRef: "provider:unavailable",
        mode: "isolated_workspace", strategyType: "git_worktree", branchName: "task-branch" },
      { companyId, projectId, name: "Healthy task", providerType: "adapter_managed", cwd: "/workspaces/healthy-task",
        mode: "shared_workspace", strategyType: "project_primary", metadata: { runnerTaskWorkspaceOwner: { agentId } } },
    ]).returning();
    const blocked = await seedRun({ executionWorkspaceId: unavailable.id, title: "Plugin is unavailable after restart" });
    const ready = await seedRun({ executionWorkspaceId: healthy.id, title: "Other result can recover" });
    const plan = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const inspect = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockRejectedValue(new Error(message));
    const code = message.startsWith("plugin_workspace_") ? message : "plugin_workspace_inspection_failed";
    try {
      await expect(reconcileNativeFinalizations(db, [blocked.runId, ready.runId])).resolves.toBeDefined();
      const [retry] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, blocked.runId));
      expect(retry).toMatchObject({ phase: "retryable_failure", nextAttemptAt: expect.any(Date), resultId: expect.any(String),
        failureCode: code === message ? `native_${code}` : "native_workspace_sync_out_failed" });
      if (code === message) expect(retry.failureDetail?.nextAction).toContain("Repair the plugin workspace");
      expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, blocked.runId)))
        .toMatchObject([{ status: "failed", stderrExcerpt: `${code}\n` }]);
      expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, ready.runId)))
        .toMatchObject([{ status: "succeeded" }]);
    } finally { inspect.mockRestore(); plan.mockRestore(); }
  });

  it("finalizes a non-pinned plugin git worktree whose branch was renamed without mutating prepare branch identity", async () => {
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId, projectId, name: "Renamed plugin worktree", providerType: "plugin",
      providerRef: "provider:renamed-worktree", mode: "isolated_workspace",
      strategyType: "git_worktree", branchName: "initial-harness-branch",
    }).returning();
    const seeded = await seedRun({ executionWorkspaceId: workspace.id, title: "Renamed plugin branch" });
    const plan = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const finalize = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockResolvedValue({
      kind: "finalized", headSha: "b".repeat(40), branchName: "fix/renamed-descriptive-branch",
    });
    try {
      await expect(resumeNativeWorkspaceFinalization({ db, runId: seeded.runId })).resolves.toMatchObject({
        status: "succeeded",
        metadata: { pluginWorkspace: { providerType: "plugin", inspection: { branchName: "fix/renamed-descriptive-branch" } } },
      });
      const [stored] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
      expect(stored?.branchName).toBe("initial-harness-branch");
    } finally { finalize.mockRestore(); plan.mockRestore(); }
  });

  it("keeps plugin branch mismatch out of export recovery and replaces bare mid-run errorCode on exhaustion", async () => {
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId, projectId, name: "Pinned plugin worktree", providerType: "plugin",
      providerRef: "provider:pinned-worktree", mode: "isolated_workspace",
      strategyType: "git_worktree", branchName: "pinned-branch",
      metadata: { workspaceProviderBranchMode: "existing" },
    }).returning();
    const seeded = await seedRun({ executionWorkspaceId: workspace.id, title: "Pinned plugin branch mismatch" });
    // Simulate a non-fatal mid-run authorization denial that only stamped errorCode.
    await db.update(heartbeatRuns)
      .set({ errorCode: "RESPONSIBLE_USER_UNAUTHORIZED", error: null })
      .where(eq(heartbeatRuns.id, seeded.runId));
    const plan = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const finalize = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockResolvedValue({
      kind: "finalized", headSha: "c".repeat(40), branchName: "unexpected-branch",
    });
    try {
      for (const attempt of [1, 2, 3]) {
        if (attempt > 1) {
          await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, seeded.runId));
        }
        await reconcileNativeFinalizations(db, [seeded.runId]);
      }
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seeded.runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_plugin_workspace_branch_mismatch",
        failureDetail: {
          originalFailureCode: "native_plugin_workspace_branch_mismatch",
          workspaceFinalizeAttempt: 3,
        },
      });
      const ops = await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, seeded.runId));
      expect(ops).toHaveLength(3);
      expect(ops[0]).toMatchObject({
        status: "failed",
        stderrExcerpt: "plugin_workspace_branch_mismatch\n",
        metadata: {
          pluginWorkspaceFailure: {
            code: "plugin_workspace_branch_mismatch",
            expectedBranchName: "pinned-branch",
            actualBranchName: "unexpected-branch",
            pinnedBranch: true,
          },
        },
      });
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, seeded.issueId));
      expect(actions).toEqual([expect.objectContaining({
        cause: "native_plugin_workspace_branch_mismatch",
        ownerType: "board",
      })]);
      const exportEligible = await db.select({ id: issueRecoveryActions.id })
        .from(issueRecoveryActions)
        .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, seeded.runId))
        .where(and(eq(issueRecoveryActions.sourceIssueId, seeded.issueId), workspaceRecoverySourceEligible()));
      expect(exportEligible).toHaveLength(0);
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
      expect(run).toMatchObject({
        status: "failed",
        errorCode: "native_plugin_workspace_branch_mismatch",
        error: expect.stringContaining("Verifying the plugin workspace branch failed"),
        resultJson: expect.objectContaining({
          failureCode: "native_plugin_workspace_branch_mismatch",
          priorRunErrorCode: "RESPONSIBLE_USER_UNAUTHORIZED",
        }),
      });
    } finally { finalize.mockRestore(); plan.mockRestore(); }
  });

  it("preserves an existing terminal error and errorCode pair when finalization exhausts", async () => {
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId, projectId, name: "Detached plugin worktree", providerType: "plugin",
      providerRef: "provider:detached-worktree", mode: "isolated_workspace",
      strategyType: "git_worktree", branchName: "task-branch",
    }).returning();
    const seeded = await seedRun({ executionWorkspaceId: workspace.id, title: "Existing root error preserved" });
    await db.update(heartbeatRuns)
      .set({ errorCode: "provider_quota_exceeded", error: "Provider quota exceeded before turn completion." })
      .where(eq(heartbeatRuns.id, seeded.runId));
    const plan = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const finalize = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockResolvedValue({
      kind: "finalized", headSha: "d".repeat(40), branchName: null,
    });
    try {
      for (const attempt of [1, 2, 3]) {
        if (attempt > 1) {
          await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, seeded.runId));
        }
        await reconcileNativeFinalizations(db, [seeded.runId]);
      }
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
      expect(run).toMatchObject({
        status: "failed",
        errorCode: "provider_quota_exceeded",
        error: "Provider quota exceeded before turn completion.",
      });
      expect((run?.resultJson as Record<string, unknown> | null)?.priorRunErrorCode).toBeUndefined();
    } finally { finalize.mockRestore(); plan.mockRestore(); }
  });

  it("accounts for a removed workspace plugin without blocking other accepted runs", async () => {
    const workspaceId = randomUUID();
    const binding = { pluginId: randomUUID(), projectId, executionWorkspaceId: workspaceId, projectWorkspaceId: randomUUID(),
      sourceRevision: "fixture-revision", workspaceRef: "provider:removed-plugin" };
    const [unavailable, healthy] = await db.insert(executionWorkspaces).values([
      { id: workspaceId, companyId, projectId, name: "Removed plugin", providerType: "plugin", providerRef: binding.workspaceRef,
        mode: "isolated_workspace", strategyType: "git_worktree", branchName: "task-branch", metadata: { workspaceProvider: binding } },
      { companyId, projectId, name: "Healthy task", providerType: "adapter_managed", cwd: "/workspaces/healthy-task",
        mode: "shared_workspace", strategyType: "project_primary", metadata: { runnerTaskWorkspaceOwner: { agentId } } },
    ]).returning();
    const blocked = await seedRun({ executionWorkspaceId: unavailable.id, title: "Removed plugin", runId: `0${randomUUID().slice(1)}` });
    const ready = await seedRun({ executionWorkspaceId: healthy.id, title: "Healthy finalization", runId: `f${randomUUID().slice(1)}` });
    await expect(reconcileNativeFinalizations(db, [blocked.runId, ready.runId])).resolves.toBeDefined();
    expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, ready.runId)))
      .toMatchObject([{ status: "succeeded" }]);
    const coordinator = () => db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, blocked.runId))
      .then(([row]) => row);
    expect(await coordinator()).toMatchObject({
      phase: "retryable_failure", nextAttemptAt: expect.any(Date),
      failureCode: "native_workspace_sync_out_failed", failureDetail: { workspaceFinalizeAttempt: 1 },
    });

    const onWorkspaceSettled = vi.fn(async () => {});
    const work = nativeWorkspaceFinalizationWork(db, { onWorkspaceSettled });
    for (const attempt of [2, 3]) {
      await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, blocked.runId));
      const [entry] = await work.load({ companyId, runId: blocked.runId });
      expect(await work.check(entry)).toEqual(attempt === 2 ? expect.objectContaining({ id: blocked.runId }) : null);
      expect(await coordinator()).toMatchObject({
        phase: attempt === 2 ? "retryable_failure" : "terminal_failure", failureDetail: { workspaceFinalizeAttempt: attempt },
      });
    }
    expect(onWorkspaceSettled).toHaveBeenCalledExactlyOnceWith({ runId: blocked.runId, companyId, agentId, succeeded: false });
    expect(await db.select().from(workspaceOperations).where(eq(workspaceOperations.heartbeatRunId, blocked.runId))).toHaveLength(0);
  });

  it("records directory-only recovery without inventing an execution-workspace foreign key", async () => {
    const cwd = path.join(workspaceRoot, "directory-only");
    await fs.mkdir(cwd);
    const seeded = await seedRun({
      executionWorkspaceId: randomUUID(),
      title: "Recover a directory-only workspace",
    });

    // Use the run id as the directory-only containment token, matching the native binding
    // that exposed the production FK failure.
    await db
      .update(heartbeatRuns)
      .set({
        runnerProfileJson: {
          nativeExecutionInput: {
            binding: { executionWorkspaceId: seeded.runId },
          },
        },
      })
      .where(eq(heartbeatRuns.id, seeded.runId));
    await db.insert(workspaceOperations).values({
      companyId,
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      phase: "workspace_finalize",
      cwd,
      status: "failed",
    });

    const operation = await resumeNativeWorkspaceFinalization({
      db,
      runId: seeded.runId,
    });

    expect(operation).toMatchObject({
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      executionWorkspaceId: null,
      cwd,
      status: "succeeded",
    });
    expect(operation?.metadata).toMatchObject({
      owningService: "native_workspace_finalizer",
      observation: "workspace_directory",
    });
  });

  it("retains a real company-owned execution workspace on the resumed operation", async () => {
    const cwd = path.join(workspaceRoot, "owned-workspace");
    await fs.mkdir(cwd);
    const executionWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "local",
      strategyType: "local_directory",
      name: "Owned workspace",
      cwd,
    });
    const seeded = await seedRun({
      executionWorkspaceId,
      title: "Recover an owned execution workspace",
    });

    const operation = await resumeNativeWorkspaceFinalization({
      db,
      runId: seeded.runId,
    });

    expect(operation).toMatchObject({
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      executionWorkspaceId,
      cwd,
      status: "succeeded",
    });
  });

  it("does not attach a foreign-company workspace while retaining the bound prior operation cwd", async () => {
    const authorizedCwd = path.join(
      workspaceRoot,
      "authorized-prior-operation",
    );
    const foreignCwd = path.join(workspaceRoot, "foreign-workspace");
    const mismatchedCwd = path.join(
      workspaceRoot,
      "mismatched-issue-operation",
    );
    await Promise.all([
      fs.mkdir(authorizedCwd),
      fs.mkdir(foreignCwd),
      fs.mkdir(mismatchedCwd),
    ]);
    const foreignWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: foreignWorkspaceId,
      companyId: foreignCompanyId,
      projectId: foreignProjectId,
      mode: "local",
      strategyType: "local_directory",
      name: "Foreign workspace",
      cwd: foreignCwd,
    });
    const seeded = await seedRun({
      executionWorkspaceId: foreignWorkspaceId,
      title: "Reject a foreign execution workspace",
    });
    await db.insert(workspaceOperations).values({
      companyId,
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      phase: "workspace_finalize",
      cwd: authorizedCwd,
      status: "failed",
    });
    const mismatchedIssueId = randomUUID();
    await db.insert(issues).values({
      id: mismatchedIssueId,
      companyId,
      title: "Unrelated workspace operation",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(workspaceOperations).values({
      companyId,
      heartbeatRunId: seeded.runId,
      issueId: mismatchedIssueId,
      phase: "workspace_finalize",
      cwd: mismatchedCwd,
      status: "failed",
      createdAt: new Date(Date.now() + 1_000),
    });

    const operation = await resumeNativeWorkspaceFinalization({
      db,
      runId: seeded.runId,
    });

    expect(operation).toMatchObject({
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      executionWorkspaceId: null,
      cwd: authorizedCwd,
      status: "succeeded",
    });
    expect(operation!.cwd).not.toBe(foreignCwd);
    expect(operation!.cwd).not.toBe(mismatchedCwd);

    const persisted = await db
      .select()
      .from(workspaceOperations)
      .where(
        and(
          eq(workspaceOperations.id, operation!.id),
          eq(workspaceOperations.companyId, companyId),
          eq(workspaceOperations.issueId, seeded.issueId),
        ),
      )
      .orderBy(desc(workspaceOperations.createdAt))
      .limit(1);
    expect(persisted).toEqual([
      expect.objectContaining({
        executionWorkspaceId: null,
        cwd: authorizedCwd,
      }),
    ]);
  });
  it("preserves a live copyback owner across the configured idle transaction timeout", async () => {
    const seeded = await seedRun({ executionWorkspaceId: randomUUID(), title: "Idle copyback lock" });
    const rows = await db.execute(sql`select current_database() as name`);
    const database = sql.identifier(String(rows[0].name));
    await db.execute(sql`alter database ${database} set idle_in_transaction_session_timeout = '1s'`);
    await closeDedicatedDbConnections(db, 1);
    try {
      const result = await withNativeWorkspaceFinalizationOwnership({ db, companyId, runId: seeded.runId }, async ownership => {
        await new Promise(resolve => setTimeout(resolve, 3200));
        await ownership.assertHeld();
        return "copied";
      });
      expect(result).toEqual({ acquired: true, value: "copied" });
    } finally {
      await db.execute(sql`alter database ${database} reset idle_in_transaction_session_timeout`);
    }
  });

  it("preserves redacted remote workspace failureCause when nativeWorkspaceSync export fails", async () => {
    const executionWorkspaceId = randomUUID();
    const seeded = await seedRun({ executionWorkspaceId, title: "Sync out failure cause" });
    const [environment] = await db.insert(environments).values({
      name: "Sandbox sync env",
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona" },
    }).returning();
    const [lease] = await db.insert(environmentLeases).values({
      companyId,
      environmentId: environment.id,
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      provider: "daytona",
      providerLeaseId: `sbx-${randomUUID().slice(0, 8)}`,
      status: "active",
      leasePolicy: "ephemeral",
      metadata: { remoteCwd: "/workspace" },
    }).returning();
    await db.update(heartbeatRuns).set({
      runnerProfileJson: {
        nativeWorkspaceSync: {
          schema: "paperclip.native-workspace-sync/v3",
          workspaceId: seeded.issueId,
          leaseId: lease.id,
          providerLeaseId: lease.providerLeaseId,
          remoteCwd: "/workspace",
          state: "prepared",
          descriptorSha256: "a".repeat(64),
          baselineSha256: "b".repeat(64),
          finalHostSha256: null,
        },
      },
    }).where(eq(heartbeatRuns.id, seeded.runId));

    const targetSpy = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockResolvedValue({
      kind: "remote",
      transport: "sandbox",
      remoteCwd: "/workspace",
      runner: { execute: vi.fn() },
    } as never);
    const syncSpy = vi.spyOn(nativeWorkspaceSync, "resumeNativeWorkspaceSync").mockRejectedValue(
      new RemoteWorkspaceOperationError("remote_workspace_operation_failed: operation=capture exit=1"),
    );
    try {
      const op = await resumeNativeWorkspaceFinalization({
        db,
        runId: seeded.runId,
        environmentRuntime: {} as never,
      });
      expect(op).toMatchObject({
        status: "failed",
        metadata: {
          workspaceSync: {
            code: "workspace_sync_out_failed",
            cause: "remote_workspace_operation_failed: operation=capture exit=1",
          },
        },
      });
    } finally {
      syncSpy.mockRestore();
      targetSpy.mockRestore();
    }
  });

  async function exhaustWorkspaceFinalization(
    runId: string,
    options: Parameters<typeof reconcileNativeFinalizations>[2] = {},
  ) {
    for (const attempt of [1, 2, 3]) {
      if (attempt > 1) {
        await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, runId));
      }
      await reconcileNativeFinalizations(db, [runId], options);
    }
  }

  async function seedNativeWorkspaceSyncRun(options: {
    title: string;
    leaseStatus?: "active" | "expired";
    missingLeaseId?: boolean;
  }) {
    const executionWorkspaceId = randomUUID();
    const seeded = await seedRun({ executionWorkspaceId, title: options.title });
    const [environment] = await db.insert(environments).values({
      name: `Sync env ${randomUUID().slice(0, 8)}`,
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona" },
    }).returning();
    const [lease] = await db.insert(environmentLeases).values({
      companyId,
      environmentId: environment.id,
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      provider: "daytona",
      providerLeaseId: `sbx-${randomUUID().slice(0, 8)}`,
      status: options.leaseStatus ?? "active",
      leasePolicy: "ephemeral",
      metadata: { remoteCwd: "/workspace" },
    }).returning();
    await db.update(heartbeatRuns).set({
      runnerProfileJson: {
        nativeWorkspaceSync: {
          schema: "paperclip.native-workspace-sync/v3",
          workspaceId: seeded.issueId,
          leaseId: options.missingLeaseId ? randomUUID() : lease.id,
          providerLeaseId: lease.providerLeaseId,
          remoteCwd: "/workspace",
          state: "prepared",
          descriptorSha256: "a".repeat(64),
          baselineSha256: "b".repeat(64),
          finalHostSha256: null,
        },
      },
    }).where(eq(heartbeatRuns.id, seeded.runId));
    return { ...seeded, environment, lease };
  }

  it.each([
    {
      label: "missing environmentRuntime",
      setup: async () => ({ runId: (await seedNativeWorkspaceSyncRun({ title: "Missing runtime" })).runId, environmentRuntime: undefined }),
      expectedCause: "remote_workspace_environment_runtime_unavailable",
    },
    {
      label: "unavailable target",
      setup: async () => {
        const { runId } = await seedNativeWorkspaceSyncRun({ title: "Unavailable target" });
        const targetSpy = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockResolvedValue(null);
        return { runId, environmentRuntime: {} as never, restore: () => targetSpy.mockRestore() };
      },
      expectedCause: "remote_workspace_target_unavailable",
    },
    {
      label: "target lookup throws without leaking credentials",
      setup: async () => {
        const { runId } = await seedNativeWorkspaceSyncRun({ title: "Target lookup error" });
        const targetSpy = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockRejectedValue(
          Object.assign(new Error("403 forbidden reading secret://tenant/sandbox-key"), { status: 403 }),
        );
        return { runId, environmentRuntime: {} as never, restore: () => targetSpy.mockRestore() };
      },
      expectedCause: "remote_workspace_target_failed: transport=provider_access_denied status=403",
    },
    {
      label: "generic transport rejection without leaking private path",
      setup: async () => {
        const { runId } = await seedNativeWorkspaceSyncRun({ title: "Generic transport rejection" });
        const targetSpy = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockResolvedValue({
          kind: "remote", transport: "sandbox", remoteCwd: "/workspace", runner: { execute: vi.fn() },
        } as never);
        const syncSpy = vi.spyOn(nativeWorkspaceSync, "resumeNativeWorkspaceSync").mockRejectedValue(
          Object.assign(new Error("connect ECONNREFUSED /private/secret/sandbox:443"), { code: "ECONNREFUSED" }),
        );
        return { runId, environmentRuntime: {} as never, restore: () => { syncSpy.mockRestore(); targetSpy.mockRestore(); } };
      },
      expectedCause: "native_workspace_sync_failed: transport=transport_closed code=ECONNREFUSED",
    },
    {
      label: "internal snake_case sync error",
      setup: async () => {
        const { runId } = await seedNativeWorkspaceSyncRun({ title: "Migrated sync source" });
        const targetSpy = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockResolvedValue({
          kind: "remote", transport: "sandbox", remoteCwd: "/workspace", runner: { execute: vi.fn() },
        } as never);
        const syncSpy = vi.spyOn(nativeWorkspaceSync, "resumeNativeWorkspaceSync").mockRejectedValue(
          new Error("native_workspace_sync_source_migrated"),
        );
        return { runId, environmentRuntime: {} as never, restore: () => { syncSpy.mockRestore(); targetSpy.mockRestore(); } };
      },
      expectedCause: "native_workspace_sync_source_migrated",
    },
  ])("surfaces Last cause on native_workspace_sync_out_retry_exhausted for nativeWorkspaceSync ($label)", async ({ setup, expectedCause }: {
    label: string;
    setup: () => Promise<{ runId: string; environmentRuntime?: never; restore?: () => void }>;
    expectedCause: string;
  }) => {
    const ctx = await setup();
    try {
      await exhaustWorkspaceFinalization(ctx.runId, { environmentRuntime: ctx.environmentRuntime });
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, ctx.runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_workspace_sync_out_retry_exhausted",
        failureDetail: expect.objectContaining({ failureCause: expectedCause }),
      });
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.runId));
      expect(run).toMatchObject({
        status: "failed",
        errorCode: "native_workspace_sync_out_retry_exhausted",
        error: expect.stringContaining(`Last cause: ${expectedCause}`),
        resultJson: expect.objectContaining({ failureCause: expectedCause }),
      });
      expect(run?.error).not.toContain("/private/secret/sandbox");
      expect(run?.error).not.toContain("secret://tenant/sandbox-key");
    } finally {
      ctx.restore?.();
    }
  });

  it.each([
    {
      label: "missing lease",
      setup: async () => ({ ...(await seedNativeWorkspaceSyncRun({ title: "Missing lease", missingLeaseId: true })), environmentRuntime: {} as never }),
      expectedCause: "remote_workspace_lease_missing",
    },
    {
      label: "expired lease",
      setup: async () => ({ ...(await seedNativeWorkspaceSyncRun({ title: "Expired lease", leaseStatus: "expired" })), environmentRuntime: {} as never }),
      expectedCause: "remote_workspace_lease_inactive: status=expired",
    },
    {
      label: "restored === false (missing sync reference)",
      setup: async () => {
        const seeded = await seedNativeWorkspaceSyncRun({ title: "Restored false" });
        const targetSpy = vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockResolvedValue({
          kind: "remote", transport: "sandbox", remoteCwd: "/workspace", runner: { execute: vi.fn() },
        } as never);
        const syncSpy = vi.spyOn(nativeWorkspaceSync, "resumeNativeWorkspaceSync").mockResolvedValue(false);
        return { ...seeded, environmentRuntime: {} as never, restore: () => { syncSpy.mockRestore(); targetSpy.mockRestore(); } };
      },
      expectedCause: "native_workspace_sync_reference_missing",
    },
  ])("records bounded failureCause on unrecoverable nativeWorkspaceSync failures ($label)", async ({ setup, expectedCause }: {
    label: string;
    setup: () => Promise<{ runId: string; environmentRuntime?: never; restore?: () => void }>;
    expectedCause: string;
  }) => {
    const ctx = await setup();
    try {
      const outcome = await attemptNativeWorkspaceFinalization({
        db, runId: ctx.runId, environmentRuntime: ctx.environmentRuntime,
      });
      expect(outcome.kind).toBe("completed");
      if (outcome.kind !== "completed") throw new Error("unexpected outcome");
      expect(outcome.operation).toMatchObject({
        status: "failed",
        metadata: { workspaceSync: { code: "workspace_sync_out_unrecoverable", cause: expectedCause } },
      });
      const failure = await recordNativeWorkspaceFinalizationFailure(db, ctx.runId, outcome.operation);
      expect(failure).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_workspace_sync_out_unrecoverable",
      });
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, ctx.runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_workspace_sync_out_unrecoverable",
        failureDetail: expect.objectContaining({ failureCause: expectedCause }),
      });
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.runId));
      expect(run?.resultJson).toMatchObject({ failureCause: expectedCause });
    } finally {
      ctx.restore?.();
    }
  });

  it.each(["save_rejected", "target_rejected"] as const)("records redacted failureCause on remoteAuthority failures (%s)", async mode => {
    const [environment] = await db.insert(environments).values({
      name: `Remote authority env ${mode}`,
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona" },
    }).returning();
    const workspaceId = randomUUID();
    const seeded = await seedRun({ executionWorkspaceId: workspaceId, title: `Remote authority fallback cause (${mode})` });
    const leaseId = randomUUID();
    const providerLeaseId = `sbx-${randomUUID().slice(0, 8)}`;
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      sourceIssueId: seeded.issueId,
      name: "Remote authority workspace",
      mode: "isolated_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      metadata: {
        remoteWorkspace: {
          schema: "paperclip.remote-workspace.v1",
          epoch: 1,
          snapshotId: null,
          dirty: true,
          writerRunId: seeded.runId,
          source: { kind: "empty" },
          location: {
            environmentId: environment.id,
            leaseId,
            providerLeaseId,
            remoteCwd: "/workspace",
          },
        },
      },
    });
    await db.insert(environmentLeases).values({
      id: leaseId,
      companyId,
      environmentId: environment.id,
      executionWorkspaceId: workspaceId,
      heartbeatRunId: seeded.runId,
      issueId: seeded.issueId,
      provider: "daytona",
      providerLeaseId,
      status: "active",
      leasePolicy: "ephemeral",
      metadata: { remoteCwd: "/workspace" },
    });
    const targetSpy = mode === "target_rejected"
      ? vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockRejectedValue(
          Object.assign(new Error("403 forbidden reading secret://tenant/sandbox-key"), { status: 403 }),
        )
      : vi.spyOn(environmentExecutionTarget, "resolveEnvironmentExecutionTarget").mockResolvedValue({
          kind: "remote", transport: "sandbox", remoteCwd: "/workspace", runner: { execute: vi.fn() },
        } as never);
    const saveSpy = mode === "save_rejected"
      ? vi.spyOn(remoteWorkspaces, "saveRemoteWorkspace").mockRejectedValue(
          Object.assign(new Error("upload to s3://private-bucket/tenant-key failed"), { status: 503 }),
        )
      : null;
    try {
      await exhaustWorkspaceFinalization(seeded.runId, { environmentRuntime: {} as never });
      const expectedCause = mode === "target_rejected"
        ? "remote_workspace_target_failed: transport=provider_access_denied status=403"
        : "remote_workspace_save_failed: transport=provider_error status=503";
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, seeded.runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_workspace_sync_out_retry_exhausted",
        failureDetail: expect.objectContaining({ failureCause: expectedCause }),
      });
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
      expect(run).toMatchObject({
        status: "failed",
        errorCode: "native_workspace_sync_out_retry_exhausted",
        error: expect.stringContaining(`Last cause: ${expectedCause}`),
        resultJson: expect.objectContaining({ failureCause: expectedCause }),
      });
      expect(run?.error).not.toContain("private-bucket");
      expect(run?.error).not.toContain("secret://tenant/sandbox-key");
    } finally {
      saveSpy?.mockRestore();
      targetSpy.mockRestore();
    }
  });

  it("surfaces Last cause on native_workspace_sync_out_retry_exhausted for plugin, path, directory, and git worktree failures", async () => {
    // 1. plugin_workspace_inspection_failed via resolvePluginWorkspaceFinalization
    const pluginWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: pluginWorkspaceId, companyId, projectId, name: "Plugin fail", providerType: "plugin",
      providerRef: "provider:plugin-fail", mode: "isolated_workspace", strategyType: "git_worktree", branchName: "main",
    });
    const pluginSeeded = await seedRun({ executionWorkspaceId: pluginWorkspaceId, title: "Plugin inspection cause" });
    const planSpy = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockRejectedValue(
      new WorkspaceProviderFailureError({
        kind: "provider",
        reason: "storage_pending",
        retryable: true,
        message: "Project storage is still being prepared",
      }),
    );
    try {
      await exhaustWorkspaceFinalization(pluginSeeded.runId);
      const expectedPluginCause = "plugin_workspace_inspection_failed: kind=provider reason=storage_pending";
      const [pluginRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, pluginSeeded.runId));
      expect(pluginRun).toMatchObject({
        status: "failed",
        errorCode: "native_workspace_sync_out_retry_exhausted",
        error: expect.stringContaining(`Last cause: ${expectedPluginCause}`),
        resultJson: expect.objectContaining({ failureCause: expectedPluginCause }),
      });
    } finally {
      planSpy.mockRestore();
    }

    // 2. missing cwd
    const missingCwdWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: missingCwdWorkspaceId, companyId, projectId, name: "Missing cwd", providerType: "local_fs",
      mode: "isolated_workspace", strategyType: "project_primary", cwd: null,
    });
    const missingCwdSeeded = await seedRun({ executionWorkspaceId: missingCwdWorkspaceId, title: "Missing cwd cause" });
    await exhaustWorkspaceFinalization(missingCwdSeeded.runId);
    const [missingCwdRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, missingCwdSeeded.runId));
    expect(missingCwdRun).toMatchObject({
      status: "failed",
      errorCode: "native_workspace_sync_out_retry_exhausted",
      error: expect.stringContaining("Last cause: native_workspace_path_missing"),
      resultJson: expect.objectContaining({ failureCause: "native_workspace_path_missing" }),
    });

    // 3. missing directory on disk (must not leak path in failureCause)
    const missingDirPath = path.join(workspaceRoot, "does-not-exist-secret-dir");
    const missingDirWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: missingDirWorkspaceId, companyId, projectId, name: "Missing dir", providerType: "local_fs",
      mode: "isolated_workspace", strategyType: "project_primary", cwd: missingDirPath,
    });
    const missingDirSeeded = await seedRun({ executionWorkspaceId: missingDirWorkspaceId, title: "Missing dir cause" });
    await exhaustWorkspaceFinalization(missingDirSeeded.runId);
    const [missingDirRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, missingDirSeeded.runId));
    expect(missingDirRun).toMatchObject({
      status: "failed",
      errorCode: "native_workspace_sync_out_retry_exhausted",
      error: expect.stringContaining("Last cause: native_workspace_directory_unavailable"),
      resultJson: expect.objectContaining({ failureCause: "native_workspace_directory_unavailable" }),
    });
    expect(missingDirRun?.error).not.toContain("does-not-exist-secret-dir");

    // 4. invalid managed git worktree (must not leak path in failureCause)
    const nonGitDir = path.join(workspaceRoot, "non-git-worktree-dir");
    await fs.mkdir(nonGitDir, { recursive: true });
    const worktreeWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: worktreeWorkspaceId, companyId, projectId, name: "Invalid worktree", providerType: "local_fs",
      mode: "isolated_workspace", strategyType: "git_worktree", branchName: "main", cwd: nonGitDir,
    });
    const worktreeSeeded = await seedRun({ executionWorkspaceId: worktreeWorkspaceId, title: "Invalid git worktree cause" });
    await exhaustWorkspaceFinalization(worktreeSeeded.runId);
    const [worktreeRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, worktreeSeeded.runId));
    expect(worktreeRun).toMatchObject({
      status: "failed",
      errorCode: "native_workspace_sync_out_retry_exhausted",
      error: expect.stringContaining("Last cause: native_workspace_git_worktree_invalid: reason=not_a_git_checkout"),
      resultJson: expect.objectContaining({ failureCause: "native_workspace_git_worktree_invalid: reason=not_a_git_checkout" }),
    });
    expect(worktreeRun?.error).not.toContain("non-git-worktree-dir");
  });

  it("backs off automatically on transient plugin workspace finalization failures and commits once the provider recovers", async () => {
    const workspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: workspaceId, companyId, projectId, name: "Plugin transient backoff", providerType: "plugin",
      providerRef: "provider:plugin-transient-backoff", mode: "isolated_workspace",
      strategyType: "git_worktree", branchName: "task-branch",
    });
    const { issueId, runId } = await seedRun({
      title: "Plugin transient backoff recovery",
      executionWorkspaceId: workspaceId,
    });
    const [initialCoord] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
    const resultId = initialCoord!.resultId;
    await db.update(heartbeatRuns).set({
      resultJson: { prpRunTerminalState: "succeeded" },
    }).where(eq(heartbeatRuns.id, runId));
    await db.update(nativeRunResults).set({
      resultJson: {
        result: {
          schema: "paperclip.run_result.v1",
          reportedWorkDisposition: "yielded",
          summary: "Work completed and ready to commit after workspace finalization.",
          completionClaim: {
            contractRevision: "test",
            objectiveSatisfied: false,
            criteria: [],
            remainingWork: [{ description: "Wait for follow-up.", blocksCompletion: true }],
          },
          continuation: {
            kind: "response_wake",
            summary: "Wait for follow-up.",
            idempotencyKey: `transient-backoff-wait-${runId}`,
          },
          evidence: [],
          verification: [],
          attentionRequests: [],
          artifacts: [],
        },
        terminal: {
          schema: "paperclip.prp.terminal.v1",
          turnTerminalState: "completed",
          runTerminalState: "succeeded",
          reportedWorkDisposition: "yielded",
        },
      },
    }).where(eq(nativeRunResults.runId, runId));

    const planSpy = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const finalizeSpy = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockRejectedValue(
      new WorkspaceProviderFailureError({
        kind: "provider",
        reason: "remote_incomplete",
        retryable: true,
        message: "Workspace storage operation is incomplete; retry the same workspace",
      }),
    );
    try {
      const started = Date.now();
      for (const attempt of [1, 2, 3]) {
        if (attempt > 1) {
          await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, runId));
        }
        await reconcileNativeFinalizations(db, [runId]);
      }
      const [afterFirstBackoff] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
      expect(afterFirstBackoff).toMatchObject({
        phase: "retryable_failure",
        failureCode: "native_workspace_sync_out_failed",
        failureDetail: expect.objectContaining({
          workspaceFinalizeAttempt: 0,
          failureCause: "plugin_workspace_inspection_failed: kind=provider reason=remote_incomplete",
        }),
      });
      expect(afterFirstBackoff?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(
        started + NATIVE_FINALIZATION_AUTOMATIC_BACKOFF_MS[0] - 1_000,
      );
      expect(afterFirstBackoff?.recoveryHistory).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "automatic_finalization_backoff",
          previousFailureCode: "native_workspace_sync_out_failed",
          delayMs: NATIVE_FINALIZATION_AUTOMATIC_BACKOFF_MS[0],
        }),
      ]));
      const actionsDuringBackoff = await db.select().from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(actionsDuringBackoff).toEqual([
        expect.objectContaining({
          status: "active",
          ownerType: "agent",
          attemptCount: 0,
          cause: "native_workspace_sync_out_failed",
          wakePolicy: expect.objectContaining({ kind: "resume_native_run", runId }),
        }),
      ]);
      const [issueDuringBackoff] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issueDuringBackoff?.status).toBe("in_progress");
      const [runDuringBackoff] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(runDuringBackoff?.status).not.toBe("failed");

      finalizeSpy.mockResolvedValueOnce({ kind: "finalized", headSha: "a".repeat(40), branchName: "task-branch" });
      await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, runId));
      await reconcileNativeFinalizations(db, [runId]);
      const [committed] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
      expect(committed).toMatchObject({ phase: "committed", runId, resultId });
      expect(committed?.decisionId).toBeTruthy();
      const [committedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(committedRun).toMatchObject({ status: "succeeded", nativePhase: "committed" });
      const [committedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(committedIssue?.status).toBe("in_progress");
      const remainingActions = await db.select().from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.status, "active")));
      const escalatedActions = await db.select().from(issueRecoveryActions)
        .where(and(eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.status, "escalated")));
      expect(remainingActions).toHaveLength(0);
      expect(escalatedActions).toHaveLength(0);
    } finally {
      finalizeSpy.mockRestore();
      planSpy.mockRestore();
    }
  });

  it("exhausts transient plugin workspace finalization after bounded automatic backoffs, and does not back off non-retryable or cancelled runs", async () => {
    const boundedWsId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: boundedWsId, companyId, projectId, name: "Plugin bounded backoff", providerType: "plugin",
      providerRef: "provider:plugin-bounded-backoff", mode: "isolated_workspace",
      strategyType: "git_worktree", branchName: "task-branch",
    });
    const bounded = await seedRun({ executionWorkspaceId: boundedWsId, title: "Plugin bounded exhaustion" });
    await db.update(heartbeatRuns)
      .set({ resultJson: { prpRunTerminalState: "succeeded" } })
      .where(eq(heartbeatRuns.id, bounded.runId));
    const planSpy = vi.spyOn(pluginWorkspaces, "resolvePluginWorkspaceFinalization").mockResolvedValue({ kind: "inspect" });
    const finalizeSpy = vi.spyOn(pluginWorkspaces, "finalizePluginWorkspace").mockRejectedValue(
      new WorkspaceProviderFailureError({
        kind: "provider",
        reason: "remote_incomplete",
        retryable: true,
        message: "Workspace storage operation is incomplete; retry the same workspace",
      }),
    );
    try {
      for (const delay of NATIVE_FINALIZATION_AUTOMATIC_BACKOFF_MS) {
        const started = Date.now();
        for (const attempt of [1, 2, 3]) {
          if (attempt > 1) {
            await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, bounded.runId));
          }
          await reconcileNativeFinalizations(db, [bounded.runId]);
        }
        const [row] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, bounded.runId));
        expect(row).toMatchObject({ phase: "retryable_failure", failureCode: "native_workspace_sync_out_failed" });
        expect(row?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(started + delay - 1_000);
        await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, bounded.runId));
      }
      for (const attempt of [1, 2, 3]) {
        if (attempt > 1) {
          await db.update(nativeRunFinalizations).set({ nextAttemptAt: null }).where(eq(nativeRunFinalizations.runId, bounded.runId));
        }
        await reconcileNativeFinalizations(db, [bounded.runId]);
      }
      const [exhausted] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, bounded.runId));
      expect(exhausted).toMatchObject({ phase: "terminal_failure", failureCode: "native_workspace_sync_out_retry_exhausted" });
      const [blockedIssue] = await db.select().from(issues).where(eq(issues.id, bounded.issueId));
      expect(blockedIssue?.status).toBe("blocked");

      const nonRetryableWsId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: nonRetryableWsId, companyId, projectId, name: "Plugin non-retryable", providerType: "plugin",
        providerRef: "provider:plugin-non-retryable", mode: "isolated_workspace",
        strategyType: "git_worktree", branchName: "task-branch",
      });
      const nonRetryable = await seedRun({ executionWorkspaceId: nonRetryableWsId, title: "Plugin non-retryable" });
      await db.update(heartbeatRuns)
        .set({ resultJson: { prpRunTerminalState: "succeeded" } })
        .where(eq(heartbeatRuns.id, nonRetryable.runId));
      finalizeSpy.mockRejectedValue(
        new WorkspaceProviderFailureError({
          kind: "provider",
          reason: "binding_mismatch",
          retryable: false,
          message: "Saved workspace storage no longer matches this workspace",
        }),
      );
      await exhaustWorkspaceFinalization(nonRetryable.runId);
      const [nonRetryableCoord] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, nonRetryable.runId));
      expect(nonRetryableCoord).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_workspace_sync_out_retry_exhausted",
        recoveryHistory: [],
      });

      const cancelledWsId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: cancelledWsId, companyId, projectId, name: "Plugin cancelled", providerType: "plugin",
        providerRef: "provider:plugin-cancelled", mode: "isolated_workspace",
        strategyType: "git_worktree", branchName: "task-branch",
      });
      const cancelled = await seedRun({ executionWorkspaceId: cancelledWsId, title: "Plugin cancelled" });
      await db.update(heartbeatRuns)
        .set({ status: "cancelled", resultJson: { prpRunTerminalState: "succeeded" } })
        .where(eq(heartbeatRuns.id, cancelled.runId));
      finalizeSpy.mockRejectedValue(
        new WorkspaceProviderFailureError({
          kind: "provider",
          reason: "remote_incomplete",
          retryable: true,
          message: "Workspace storage operation is incomplete; retry the same workspace",
        }),
      );
      await exhaustWorkspaceFinalization(cancelled.runId);
      const [cancelledCoord] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, cancelled.runId));
      expect(cancelledCoord).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_workspace_sync_out_retry_exhausted",
        recoveryHistory: [],
      });
    } finally {
      finalizeSpy.mockRestore();
      planSpy.mockRestore();
    }
  });

});
