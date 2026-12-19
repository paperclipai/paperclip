import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker, listExecutionBlockersForIssues } from "./execution-blocker.js";
import { REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION } from "./remote-workspace-snapshot-archive.js";

// paperclip.staging, 2026-12-13: a replacement GitHub review cancelled run X. Workspace recovery held
// X's unsaved files, but its sandbox was gone, so saved-work recovery ended
// with the files permanently lost. A newer run Y of the task then failed, and
// Paperclip recorded a fresh continuation of Y from the last save. X's
// lost-files hold kept blocking that continuation, and the task stopped with
// no run, no automatic continuation and no Retry.
describe("a lost-files restore hold of an older run", () => {
  let postgres: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    postgres = await startEmbeddedPostgresTestDatabase("superseded-lost-files-hold-");
    db = createDb(postgres.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await postgres?.cleanup(); });

  type Options = {
    recovery?: "lost" | "running" | "recheck";
    continuation?: "newer_run" | "none" | "older_run";
    ownerUserId?: string | null;
  };

  async function scenario(options: Options = {}) {
    const { recovery = "lost", continuation = "newer_run", ownerUserId = null } = options;
    const companyId = randomUUID(), issueId = randomUUID(), agentId = randomUUID();
    const olderId = randomUUID(), cancelledId = randomUUID(), failedId = randomUUID();
    const holdId = randomUUID(), continuationId = randomUUID(), leaseId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Lost files", issuePrefix: `LF${companyId.slice(0, 5)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Storie", adapterType: "paperclip_runner", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Review PR", status: "in_progress", assigneeAgentId: agentId });
    const run = (id: string, minutesAgo: number, values: Partial<typeof heartbeatRuns.$inferInsert>) => ({
      id, companyId, agentId, issueId, nativeIssueId: issueId, runtimeMode: "native", invocationSource: "assignment",
      createdAt: new Date(now - minutesAgo * 60_000), startedAt: new Date(now - (minutesAgo - 1) * 60_000),
      contextSnapshot: { issueId }, ...values,
    }) as typeof heartbeatRuns.$inferInsert;
    await db.insert(heartbeatRuns).values([
      run(olderId, 120, { status: "failed", errorCode: "adapter_failed", finishedAt: new Date(now - 110 * 60_000) }),
      run(cancelledId, 90, { status: "cancelled", errorCode: "github_review_superseded", finishedAt: new Date(now - 85 * 60_000),
        processPid: 887, resultJson: { stopReason: "cancelled", workspaceRestoreFailure: "restore_failed",
          nativeCancellation: { schema: "paperclip.native-cancellation.v1", runId: cancelledId, companyId, dispatchState: "acknowledged" } } }),
      run(failedId, 84, { status: "failed", errorCode: "native_restart_recovery_blocked", error: "native_interruption_deadline_exceeded",
        finishedAt: new Date(now - 5 * 60_000), resultJson: { workspaceRestoreFailure: "restore_failed" } }),
    ]);
    const failure = recovery === "recheck"
      ? { code: "source_unavailable", retryClass: "recheck_evidence", evidenceFingerprint: "b".repeat(64) }
      : { code: "source_unavailable", retryClass: "use_alternative_strategy", evidenceFingerprint: "a".repeat(64) };
    const message = "Paperclip cannot recover the unsaved files from the previous run: the saved files are no longer available "
      + "where the run recorded them. Retry continues the task in a new workspace from its recorded work, without those files.";
    await db.insert(issueRecoveryActions).values({ id: holdId, companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "native_continuation_requires_reconciliation", fingerprint: `native-workspace:${cancelledId}`, ownerType: "board",
      ownerUserId, status: "resolved", outcome: "blocked", resolvedAt: new Date(now - 84 * 60_000), nextAction: message,
      evidence: { runId: cancelledId, originalFailureCode: "github_review_superseded", continuationDelivery: "invalidated",
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1,
          capturePolicyVersion: REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION, phase: "verify_execution",
          state: recovery === "running" ? "running" : "exhausted", failure: recovery === "running" ? null : failure,
          attempts: 1, intentId: null, revision: 2, attemptId: randomUUID(), deadlineAt: now + 600_000, retriesUsed: 0,
          sourceRunId: cancelledId, generationId: randomUUID(), nextAttemptAt: null, firstFailureAt: now - 84 * 60_000,
          freshAttemptRunId: null, providerCooldownAt: null, preservationOperationIds: [] },
        automaticRecovery: { runId: cancelledId, policy: "preserve_without_replay_v1", replay: "blocked",
          recordedAt: new Date(now - 84 * 60_000).toISOString(), actionOutcome: "unknown" },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: cancelledId, stage: "verifying_stop",
          status: "blocked", attempt: 1, attemptLimit: 6, retryable: true, requestIds: [], message },
        workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [leaseId] },
        previousWorkspaceRecovery: null } });
    const continuedRunId = continuation === "older_run" ? olderId : failedId;
    if (continuation !== "none") await db.insert(issueRecoveryActions).values({ id: continuationId, companyId,
      sourceIssueId: issueId, kind: "active_run_watchdog", cause: "native_continuation_requires_reconciliation",
      fingerprint: `native-workspace:${continuedRunId}`, ownerType: "system", returnOwnerAgentId: agentId,
      status: "resolved", outcome: "restored", resolvedAt: new Date(now - 2 * 60_000),
      resolutionNote: "continued_fresh_from_last_saved", nextAction: "Paperclip continues the task in a fresh run from its saved work.",
      evidence: { runId: continuedRunId, continuationDelivery: "pending",
        executionReconciliation: { runId: continuedRunId, providerStopped: true, providerStopProof: "isolated", actionOutcome: "mixed",
          outcomeEvidence: "continued", workspaceRepairEvidence: "restored", actorId: "fresh-continuation",
          recordedAt: new Date(now - 2 * 60_000).toISOString() },
        freshContinuation: { schema: "paperclip.fresh-continuation.v1", sourceRunId: continuedRunId, trigger: "recovery_refused",
          failureCode: "native_restart_recovery_blocked", delivery: "recorded", isolation: "remote_epoch",
          recordedAt: new Date(now - 2 * 60_000).toISOString() },
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [randomUUID()] } } });
    return { companyId, issueId, holdId };
  }

  it("no longer withholds the fresh continuation recorded for a newer run", async () => {
    const f = await scenario();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    const listed = await listExecutionBlockersForIssues(db, f.companyId, [f.issueId], { restoreHoldsOnly: true });
    expect(listed.get(f.issueId) ?? null).toBeNull();
  });

  it("still holds the task when no newer run was continued", async () => {
    const f = await scenario({ continuation: "none" });
    expect((await getExecutionBlocker(db, f.companyId, f.issueId))?.recoveryActionId).toBe(f.holdId);
  });

  it("still holds the task when only an older run was continued", async () => {
    const f = await scenario({ continuation: "older_run" });
    expect((await getExecutionBlocker(db, f.companyId, f.issueId))?.recoveryActionId).toBe(f.holdId);
  });

  it("still holds the task while saved-work recovery may yet restore the files", async () => {
    for (const recovery of ["running", "recheck"] as const) {
      const f = await scenario({ recovery });
      expect((await getExecutionBlocker(db, f.companyId, f.issueId))?.recoveryActionId).toBe(f.holdId);
    }
  });

  it("still holds the task when a person took ownership of the hold", async () => {
    const f = await scenario({ ownerUserId: "user-1" });
    expect((await getExecutionBlocker(db, f.companyId, f.issueId))?.recoveryActionId).toBe(f.holdId);
  });
});
