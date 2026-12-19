import { randomBytes, randomUUID } from "node:crypto";
import {
  agents,
  agentWakeupRequests,
  chatConversations,
  chatEndpoints,
  companies,
  createDb,
  environmentLeases,
  executionWorkspaces,
  executionWorkspaceSnapshots,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  toolApplications,
  toolConnections,
  workspaceOperations,
  type Db,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "../__tests__/helpers/query-plan.js";
import { EXECUTION_BLOCKER_PERSON_RETRY_ACTION, getExecutionBlocker, listExecutionBlockersForIssues } from "./execution-blocker.js";
import { getConversationOwnershipBlocker, listConversationOwnershipBlockers } from "./conversation-continuation.js";
import { EXECUTION_FINALIZATION_DEADLINE_MESSAGE } from "./execution-control-deadline.js";
import { LEGACY_WORKSPACE_RECOVERY_MIGRATION } from "./legacy-workspace-recovery-migration.js";
import { REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA } from "./remote-workspace-epoch-abandonment.js";
import { REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION } from "./remote-workspace-snapshot-archive.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("execution blocker PostgreSQL read projection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("execution-blocker-read-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function fixture(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}, extraEvidence: Record<string, unknown> = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Blocker fixture", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Blocker agent", adapterType: "process", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Blocker task", status: "blocked", assigneeAgentId: agentId });
    const payload = randomBytes(128 * 1024).toString("base64");
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "failed", runtimeMode: "legacy",
      startedAt: new Date("2020-01-01T00:00:00Z"), finishedAt: new Date("2020-01-01T00:01:00Z"),
      errorCode: "adapter_failed", error: "Fixture failure", contextSnapshot: { issueId, prompt: payload },
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner", adapterConfig: { instructions: payload } }, instructions: payload },
      stdoutExcerpt: payload, ...patch,
    }).returning();
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: run.id, status: "active", nextAction: "Inspect the source run.",
      evidence: { runId: run.id, ...extraEvidence } });
    return { companyId, agentId, issueId, run };
  }

  function recordRunReads(fullRows = false) {
    const reads: unknown[][] = [];
    const recorded = new Proxy(db, { get(target, key) {
      if (key !== "select") return Reflect.get(target, key);
      return (...fields: Parameters<Db["select"]>) => {
        const builder = target.select(...fields), from = builder.from.bind(builder);
        builder.from = ((...args: Parameters<typeof from>) => {
          const query = args[0] === heartbeatRuns && fullRows ? target.select().from(heartbeatRuns) : from(...args);
          if (args[0] === heartbeatRuns) {
            const execute = query.execute.bind(query);
            query.execute = async (...executeArgs: Parameters<typeof execute>) => {
              const rows = await execute(...executeArgs); reads.push(rows); return rows;
            };
            const prepare = query.prepare.bind(query);
            query.prepare = ((...prepareArgs: Parameters<typeof prepare>) => {
              const prepared = prepare(...prepareArgs);
              const preparedExecute = prepared.execute.bind(prepared);
              prepared.execute = async (...executeArgs: Parameters<typeof preparedExecute>) => {
                const rows = await preparedExecute(...executeArgs); reads.push(rows); return rows;
              };
              return prepared;
            }) as typeof query.prepare;
          }
          return query;
        }) as typeof builder.from;
        return builder;
      };
    }});
    return { recorded, reads };
  }

  async function compare(f: Awaited<ReturnType<typeof fixture>>) {
    const baseline = recordRunReads(true), projected = recordRunReads();
    const expected = await getExecutionBlocker(baseline.recorded, f.companyId, f.issueId);
    const result = await getExecutionBlocker(projected.recorded, f.companyId, f.issueId);
    expect(expected).not.toBeNull();
    expect(result).toEqual(expected);
    expect(projected.reads).toHaveLength(baseline.reads.length);
    expect(projected.reads.flat()).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(projected.reads))).toBeLessThan(4096);
    expect(Buffer.byteLength(JSON.stringify(baseline.reads))).toBeGreaterThan(128 * 1024);
    return result;
  }

  it("preserves blocker and retry decisions without returning prompts, profiles, or output", async () => {
    const f = await fixture();
    expect(await compare(f)).toMatchObject({ runId: f.run.id, agentId: f.agentId, canRetry: true, canContinue: false });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)))[0]).toEqual(f.run);
    expect(await getExecutionBlocker(db, randomUUID(), f.issueId)).toBeNull();
  });

  it("names Retry as the person's control, so an agent reading the blocker does not re-run the work", async () => {
    const f = await fixture();
    const blocker = await getExecutionBlocker(db, f.companyId, f.issueId);
    expect(blocker).toMatchObject({ canRetry: true });
    expect(blocker!.nextAction).toBe(`Inspect the source run. ${EXECUTION_BLOCKER_PERSON_RETRY_ACTION}`);
    expect(EXECUTION_BLOCKER_PERSON_RETRY_ACTION).toMatch(/^A person can use Retry on this task/);
    expect(EXECUTION_BLOCKER_PERSON_RETRY_ACTION).toContain("Agents cannot retry it for them.");
  });

  it("shows plain wording and Retry for a finalization deadline saved by the previous release", async () => {
    const previousReleaseText = "Inspect the failed run and verify its provider has stopped. Reconcile any uncertain external action before explicitly continuing this task.";
    const f = await fixture({ runtimeMode: "native", errorCode: "execution_finalization_deadline_exceeded",
      error: previousReleaseText, nextAction: previousReleaseText });
    await db.update(issueRecoveryActions).set({ cause: "execution_finalization_deadline_exceeded", ownerType: "board",
      nextAction: previousReleaseText }).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));

    const blocker = await getExecutionBlocker(db, f.companyId, f.issueId);

    expect(blocker).toMatchObject({ canRetry: true, runError: EXECUTION_FINALIZATION_DEADLINE_MESSAGE,
      nextAction: `${EXECUTION_FINALIZATION_DEADLINE_MESSAGE} ${EXECUTION_BLOCKER_PERSON_RETRY_ACTION}` });
    expect(JSON.stringify(blocker)).not.toMatch(/Inspect the failed run|verify its provider|Reconcile any uncertain/);
  });

  it("retains the claimed adapter and startup receipts for a cancelled pre-provider run", async () => {
    const f = await fixture({ status: "cancelled", startedAt: null, errorCode: "operator_interrupted",
      resultJson: { startupCancellation: { beforeNativeSelection: true }, startupPreparationSettledAt: "2020-01-01T00:01:00Z" } });
    expect(await compare(f)).toMatchObject({ canRetry: true, canContinue: false });
    await db.update(heartbeatRuns).set({ processPid: 424242 }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ canRetry: false });
  });

  it.each(["valid", "number", "missing"])("preserves typed pre-dispatch interaction evidence (%s)", async kind => {
    const context = { source: "connection_intent.resolved", connectionIntentResolution: "existing_connection",
      interactionKind: "connection_intent", interactionStatus: "expired", mutation: "interaction",
      ...(kind === "missing" ? {} : { interactionId: kind === "valid" ? randomUUID() : 42 }) };
    const f = await fixture({ status: "cancelled", errorCode: "issue_waiting_for_response", contextSnapshot: context,
      resultJson: { stopReason: "issue_waiting_for_response", timeoutSource: "stale_queued_run_gate",
        preDispatchResponseWait: { version: 1, providerWorkStarted: false } } });
    expect(await compare(f)).toMatchObject({ canRetry: kind === "valid" });
  });

  it.each([true, false])("preserves native no-workspace evidence and cwd presence (%s)", async hasCwd => {
    const f = await fixture({ runtimeMode: "native", driverKind: "grok_bot_mcp" }, {
      workspaceRestoreFailure: "restore_unsafe_archive",
      workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
    });
    const input = { schema: "paperclip.native-execution-input.v6",
      binding: { runId: f.run.id, companyId: f.companyId, agentId: f.agentId, issueId: f.issueId },
      provider: { kind: "grok_bot" }, workspace: { access: "none", ...(hasCwd ? { cwd: null } : {}) },
      task: { description: randomBytes(128 * 1024).toString("base64") },
      runtimeContext: { instructions: randomBytes(128 * 1024).toString("base64") } };
    await db.update(heartbeatRuns).set({ nativeIssueId: f.issueId,
      runnerProfileJson: { ...f.run.runnerProfileJson, nativeExecutionInput: input } }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await compare(f)).toMatchObject({ workspaceRepairRequired: !hasCwd, canRetry: false });
    const [stored] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(stored.runnerProfileJson?.nativeExecutionInput).toEqual(input);
  });

  it.each(["run", "company", "agent", "issue", "provider", "schema", "access", "workspace", "binding", "missing_binding",
    "null_input", "array_input", "scalar_input", "number_input"])(
    "does not relax native workspace recovery for invalid input (%s)", async kind => {
      const f = await fixture({ runtimeMode: "native", driverKind: "grok_bot_mcp" }, {
        workspaceRestoreFailure: "restore_unsafe_archive",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
      });
      const input: Record<string, unknown> = {
        schema: "paperclip.native-execution-input.v6",
        binding: { runId: f.run.id, companyId: f.companyId, agentId: f.agentId, issueId: f.issueId },
        provider: { kind: "grok_bot" }, workspace: { access: "none", cwd: null },
        task: { description: randomBytes(128 * 1024).toString("base64") },
      };
      const binding = input.binding as Record<string, unknown>;
      if (kind === "run") binding.runId = randomUUID();
      if (kind === "company") binding.companyId = randomUUID();
      if (kind === "agent") binding.agentId = randomUUID();
      if (kind === "issue") binding.issueId = randomUUID();
      if (kind === "provider") input.provider = { kind: "codex" };
      if (kind === "schema") input.schema = "unsupported";
      if (kind === "access") input.workspace = { cwd: null };
      if (kind === "workspace") input.workspace = "none";
      if (kind === "binding") input.binding = [];
      if (kind === "missing_binding") delete input.binding;
      const selectedInput = kind === "null_input" ? null : kind === "array_input" ? []
        : kind === "scalar_input" ? "input" : kind === "number_input" ? 42 : input;
      await db.update(heartbeatRuns).set({ nativeIssueId: f.issueId,
        runnerProfileJson: { ...f.run.runnerProfileJson, nativeExecutionInput: selectedInput } }).where(eq(heartbeatRuns.id, f.run.id));
      expect(await compare(f)).toMatchObject({ workspaceRepairRequired: true, canRetry: false });
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id)))[0].runnerProfileJson?.nativeExecutionInput).toEqual(selectedInput);
    },
  );

  it.each([null, [], "scalar", 42, { issueId: 42, taskId: false }].map(context => ({ context })))("preserves decisions for malformed context $context", async ({ context }) => {
    const f = await fixture({ contextSnapshot: context as Record<string, unknown> | null });
    expect(await compare(f)).toMatchObject({ canRetry: true });
  });

  it("evaluates batched restore holds, migrated legacy workspaces, ownership signals, boundaries, chat bindings, and refusals with exact expectations and O(1) queries", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Batched parity", issuePrefix: `B${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Primary", adapterType: "paperclip_runner", status: "idle" },
      { id: otherAgentId, companyId, name: "Secondary", adapterType: "paperclip_runner", status: "idle" },
    ]);
    const [app] = await db.insert(toolApplications).values({ companyId, name: "Chat", applicationKey: randomUUID(), type: "chat" }).returning();
    const [conn] = await db.insert(toolConnections).values({
      companyId, applicationId: app!.id, name: "Slack", uid: randomUUID(), transport: "chat_sdk", connectionPurpose: "channel", status: "active", enabled: true,
    }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({
      companyId, connectionId: conn!.id, assignedAgentId: agentId, provider: "slack", publicId: randomUUID(), status: "active",
    }).returning();

    const terminated = (runId: string, leaseId: string, providerLeaseId: string) => ({
      pendingCleanupInFlight: false,
      remoteExecutionTermination: {
        schema: "paperclip.remote-termination.v1",
        companyId, runId, leaseId, provider: "daytona", providerLeaseId, state: "destroyed",
        confirmedAt: new Date(now - 60_000).toISOString(),
      },
    });

    // 1. Export hold with destroyed lease -> canReconstructWorkspace: true
    const [exportReconstruct] = await db.insert(issues).values({ companyId, title: "Export reconstruct", status: "blocked", assigneeAgentId: agentId }).returning();
    const expRunId = randomUUID(), expLeaseId = randomUUID(), expWsId = randomUUID();
    await db.insert(executionWorkspaces).values({ id: expWsId, companyId, sourceIssueId: exportReconstruct!.id, mode: "isolated_workspace", strategyType: "git_worktree", name: "ExpWS", providerType: "cloud_sandbox" });
    await db.insert(heartbeatRuns).values({
      id: expRunId, companyId, agentId, nativeIssueId: exportReconstruct!.id, issueId: exportReconstruct!.id,
      scopeKind: "issue", runtimeMode: "native", status: "failed", finishedAt: new Date(now - 120_000),
      runnerProfileJson: { nativeWorkspaceSync: { schema: "paperclip.native-workspace-sync/v3", workspaceId: expWsId, leaseId: expLeaseId, providerLeaseId: "sbx-exp", remoteCwd: "/ws", descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), state: "prepared" } },
    });
    await db.insert(environmentLeases).values({
      id: expLeaseId, companyId, issueId: exportReconstruct!.id, heartbeatRunId: expRunId, executionWorkspaceId: expWsId,
      provider: "daytona", providerLeaseId: "sbx-exp", status: "released", releasedAt: new Date(now - 60_000), cleanupStatus: "success",
      metadata: terminated(expRunId, expLeaseId, "sbx-exp"),
    });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: exportReconstruct!.id, kind: "active_run_watchdog", status: "active", ownerType: "board",
      cause: "native_workspace_sync_out_unrecoverable", fingerprint: `exp-${expRunId}`, nextAction: "Inspect export.",
      evidence: { runId: expRunId },
    });

    // 2. Restored unchanged snapshot hold -> workspaceRepairRequired: false, canRetry: true
    const [restoredHold] = await db.insert(issues).values({ companyId, title: "Restored unchanged", status: "blocked", assigneeAgentId: agentId }).returning();
    const rWsId = randomUUID(), rEarlierId = randomUUID(), rSourceId = randomUUID(), rActionId = randomUUID(), rLeaseId = randomUUID(), rSnapId = randomUUID();
    const rSha = "c".repeat(64), rCwd = "/home/daytona/rws";
    await db.insert(executionWorkspaces).values({
      id: rWsId, companyId, sourceIssueId: restoredHold!.id, mode: "isolated_workspace", strategyType: "git_worktree", name: "RWS", providerType: "cloud_sandbox",
      metadata: { remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 3, dirty: false, source: { kind: "empty" }, location: { leaseId: rLeaseId, providerLeaseId: "sbx-r", remoteCwd: rCwd, environmentId: randomUUID() }, snapshotId: rSnapId, writerRunId: null } },
    });
    await db.insert(heartbeatRuns).values({ id: rEarlierId, companyId, agentId, issueId: restoredHold!.id, scopeKind: "issue", status: "succeeded", runtimeMode: "native", createdAt: new Date(now - 7_200_000), finishedAt: new Date(now - 7_000_000) });
    const [rEarlierOp] = await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: rWsId, heartbeatRunId: rEarlierId, issueId: restoredHold!.id, phase: "remote_workspace_snapshot", status: "succeeded", metadata: { boundary: "final", epoch: 3, snapshotId: rSnapId } }).returning();
    await db.insert(executionWorkspaceSnapshots).values({ id: rSnapId, companyId, executionWorkspaceId: rWsId, sourceOperationId: rEarlierOp!.id, sourceRunId: rEarlierId, generation: 3, epoch: 3, status: "committed", objectKey: `${companyId}/workspace-snapshots/${rWsId}/${rSnapId}/archive`, sha256: rSha, byteSize: 512, key: { kind: "fixture" }, manifestDigest: "d".repeat(64) });
    await db.insert(heartbeatRuns).values({
      id: rSourceId, companyId, agentId, issueId: restoredHold!.id, scopeKind: "issue", status: "failed", runtimeMode: "legacy",
      errorCode: "setup_failed", executionStage: "preparing", createdAt: new Date(now - 300_000), finishedAt: new Date(now - 220_000),
      contextSnapshot: { issueId: restoredHold!.id },
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" }, remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", workspaceId: rWsId, leaseId: rLeaseId, providerLeaseId: "sbx-r", remoteCwd: rCwd, epoch: 3, state: "saved", snapshotId: rSnapId } },
      resultJson: { stopReason: "adapter_failed", executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [rLeaseId] } },
    });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: rWsId, heartbeatRunId: rSourceId, issueId: restoredHold!.id, phase: "remote_workspace_restore", status: "succeeded", metadata: { epoch: 3, snapshotId: rSnapId, exportCleanup: { leaseId: rLeaseId, providerLeaseId: "sbx-r", remoteCwd: rCwd } } });
    const [rRecOp] = await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: rWsId, heartbeatRunId: rSourceId, issueId: restoredHold!.id, phase: "workspace_recovery", status: "succeeded", metadata: { epoch: 3, sha256: rSha, leaseId: rLeaseId, storage: "remote_workspace", generation: 3, snapshotId: rSnapId, providerLeaseId: "sbx-r", recoveryActionId: rActionId } }).returning();
    await db.insert(issueRecoveryActions).values({
      id: rActionId, companyId, sourceIssueId: restoredHold!.id, kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      fingerprint: rSourceId, status: "resolved", outcome: "blocked", nextAction: "Saved work recovered.",
      evidence: {
        runId: rSourceId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [rLeaseId] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: rSourceId, stage: "saving_receipts", status: "recovered", attempt: 1, requestIds: [] },
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1, capturePolicyVersion: REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION, phase: "reconcile_effects", state: "complete", sourceRunId: rSourceId, preservationOperationIds: [rRecOp!.id] },
      },
    });

    // 3. Abandoned prepared remote workspace + chat binding + deferred comment -> canRetry: true (recoveredFailure overrides chatBinding), savedMessageCount: 1
    const [abandonedHold] = await db.insert(issues).values({ companyId, title: "Abandoned prep", status: "blocked", assigneeAgentId: agentId }).returning();
    const aWsId = randomUUID(), aRunId = randomUUID(), aActionId = randomUUID(), aLeaseId = randomUUID(), aSnapId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: aWsId, companyId, sourceIssueId: abandonedHold!.id, mode: "isolated_workspace", strategyType: "git_worktree", name: "AWS", providerType: "cloud_sandbox",
      metadata: {
        remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 9, dirty: false, source: { kind: "empty" }, location: null, snapshotId: aSnapId, writerRunId: null },
        remoteWorkspaceAbandonedEpochs: [{ schema: REMOTE_WORKSPACE_ABANDONED_EPOCH_SCHEMA, runId: aRunId, epoch: 8, location: { leaseId: aLeaseId, providerLeaseId: "sbx-a", remoteCwd: "/home/daytona/a", environmentId: randomUUID() }, snapshotId: aSnapId, abandonedAt: new Date(now - 500_000).toISOString(), providerRef: "/home/daytona/a" }],
      },
    });
    await db.insert(heartbeatRuns).values({
      id: aRunId, companyId, agentId, issueId: abandonedHold!.id, scopeKind: "issue", status: "failed", runtimeMode: "legacy",
      errorCode: "adapter_failed", executionStage: "preparing", finishedAt: new Date(now - 200_000), contextSnapshot: { issueId: abandonedHold!.id },
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" }, remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", workspaceId: aWsId, leaseId: aLeaseId, providerLeaseId: "sbx-a", remoteCwd: "/home/daytona/a", epoch: 8, state: "prepared", snapshotId: aSnapId } },
      resultJson: { stopReason: "adapter_failed", executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [aLeaseId] } },
    });
    await db.insert(issueRecoveryActions).values({
      id: aActionId, companyId, sourceIssueId: abandonedHold!.id, kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      fingerprint: aRunId, status: "resolved", outcome: "blocked", nextAction: "Source unavailable.",
      evidence: {
        runId: aRunId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [aLeaseId] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: aRunId, stage: "verifying_stop", status: "blocked", attempt: 1, retryable: true, requestIds: [] },
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1, capturePolicyVersion: REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION, phase: "verify_execution", state: "exhausted", failure: { code: "source_unavailable", retryClass: "use_alternative_strategy", evidenceFingerprint: "a".repeat(64) }, attempts: 1, intentId: null, revision: 1, attemptId: randomUUID(), deadlineAt: now + 600_000, retriesUsed: 0, sourceRunId: aRunId, generationId: randomUUID(), nextAttemptAt: null, firstFailureAt: now - 600_000, freshAttemptRunId: null, providerCooldownAt: null, preservationOperationIds: [] },
      },
    });
    await db.insert(chatConversations).values({ companyId, endpointId: endpoint!.id, issueId: abandonedHold!.id, externalConversationId: "C-a", externalThreadId: "T-a", externalLabel: "A", state: "active" });
    const [savedComment] = await db.insert(issueComments).values({ companyId, issueId: abandonedHold!.id, authorUserId: "u1", authorType: "user", body: "Please continue" }).returning();
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "on_demand", reason: "issue_commented", status: "deferred_issue_execution", requestedByActorType: "user", payload: { issueId: abandonedHold!.id, commentId: savedComment!.id } });

    // 4. Snapshot-only preservation hold on reassigned owner -> MUST STAY HELD (not released by copyback-only predicate)
    const [snapshotOnlyHold] = await db.insert(issues).values({ companyId, title: "Snapshot only", status: "in_progress", assigneeAgentId: otherAgentId }).returning();
    const sRunId = randomUUID(), sActionId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sRunId, companyId, agentId, issueId: snapshotOnlyHold!.id, scopeKind: "issue", status: "failed", runtimeMode: "native", finishedAt: new Date(now - 200_000) });
    const [sOp] = await db.insert(workspaceOperations).values({ companyId, issueId: snapshotOnlyHold!.id, heartbeatRunId: sRunId, phase: "workspace_recovery_snapshot", status: "succeeded", metadata: { recoveryActionId: sActionId } }).returning();
    await db.insert(workspaceOperations).values({ companyId, issueId: snapshotOnlyHold!.id, heartbeatRunId: sRunId, phase: "workspace_finalize", status: "succeeded", metadata: { owningService: "workspace_recovery", preservationOperationIds: [sOp!.id] } });
    await db.insert(issueRecoveryActions).values({
      id: sActionId, companyId, sourceIssueId: snapshotOnlyHold!.id, kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      fingerprint: sRunId, status: "resolved", outcome: "blocked", nextAction: "Attach snapshot.",
      evidence: {
        runId: sRunId, automaticRecovery: { replay: "blocked" },
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: sRunId, status: "recovered", stage: "saving_receipts", attempt: 1, requestIds: [] },
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1, sourceRunId: sRunId, state: "complete", preservationOperationIds: [sOp!.id] },
      },
    });

    // 5. Released copyback hold on reassigned owner -> null
    const [releasedHold] = await db.insert(issues).values({ companyId, title: "Released copyback", status: "in_progress", assigneeAgentId: otherAgentId }).returning();
    const relRunId = randomUUID(), relActionId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: relRunId, companyId, agentId, issueId: releasedHold!.id, scopeKind: "issue", status: "failed", runtimeMode: "native", finishedAt: new Date(now - 200_000) });
    const [relOp] = await db.insert(workspaceOperations).values({ companyId, issueId: releasedHold!.id, heartbeatRunId: relRunId, phase: "workspace_recovery", status: "succeeded", metadata: { recoveryActionId: relActionId } }).returning();
    await db.insert(workspaceOperations).values({ companyId, issueId: releasedHold!.id, heartbeatRunId: relRunId, phase: "workspace_finalize", status: "succeeded", metadata: { owningService: "workspace_recovery", preservationOperationIds: [relOp!.id] } });
    await db.insert(issueRecoveryActions).values({
      id: relActionId, companyId, sourceIssueId: releasedHold!.id, kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation",
      fingerprint: relRunId, status: "resolved", outcome: "blocked", nextAction: "Released.",
      evidence: {
        runId: relRunId, automaticRecovery: { replay: "blocked" },
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: relRunId, status: "recovered", stage: "saving_receipts", attempt: 1, requestIds: [] },
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1, sourceRunId: relRunId, state: "complete", preservationOperationIds: [relOp!.id] },
      },
    });

    // 6. Non-restore-hold blocker with deferred terminal task_retry refusal -> canRetry: false
    const [refusalIssue] = await db.insert(issues).values({ companyId, title: "Retry refused", status: "blocked", assigneeAgentId: agentId }).returning();
    const refRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: refRunId, companyId, agentId, issueId: refusalIssue!.id, scopeKind: "issue", status: "failed", runtimeMode: "native", finishedAt: new Date(now - 100_000), contextSnapshot: { issueId: refusalIssue!.id } });
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: refusalIssue!.id, kind: "active_run_watchdog", status: "active", cause: "native_restart_recovery_blocked", fingerprint: refRunId, nextAction: "Inspect run.", evidence: { runId: refRunId } });
    await db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "on_demand", reason: "task_retry", status: "deferred_issue_execution", requestedByActorType: "user",
      payload: { issueId: refusalIssue!.id, taskRetry: { sourceRunId: refRunId }, executionWait: { reason: "previous_execution_unverified", message: "Unverified." } },
    });

    // 7. Conversation ownership blocker (active legacy claude_local lease) alongside a restore hold -> ownership takes precedence unless recoveryHoldOnly
    const [ownedIssue] = await db.insert(issues).values({ companyId, title: "Active owner", status: "blocked", assigneeAgentId: agentId }).returning();
    const ownRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: ownRunId, companyId, agentId, nativeIssueId: ownedIssue!.id, issueId: ownedIssue!.id, scopeKind: "issue",
      runtimeMode: "legacy", status: "failed", finishedAt: new Date(now - 100_000),
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    });
    await db.insert(environmentLeases).values({ companyId, issueId: ownedIssue!.id, heartbeatRunId: ownRunId, provider: "daytona", providerLeaseId: "sbx-own", status: "active" });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: ownedIssue!.id, kind: "active_run_watchdog", status: "active", cause: "legacy_execution_requires_reconciliation",
      fingerprint: ownRunId, nextAction: "Inspect.", evidence: { runId: ownRunId, workspaceRestoreFailure: "restore_unsafe_archive" },
    });

    // 8. Conversation boundary hiding older legacy hold
    const [boundedIssue] = await db.insert(issues).values({ companyId, title: "Bounded conv", status: "blocked", assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: "u1", conversationState: "active" }).returning();
    const [boundaryComment] = await db.insert(issueComments).values({ companyId, issueId: boundedIssue!.id, authorUserId: "u1", authorType: "user", body: "/new", createdAt: new Date(now - 60_000) }).returning();
    await db.update(issues).set({ conversationBoundaryCommentId: boundaryComment!.id }).where(eq(issues.id, boundedIssue!.id));
    const oldLegacyRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: oldLegacyRunId, companyId, agentId, issueId: boundedIssue!.id, scopeKind: "issue", runtimeMode: "legacy", status: "failed", finishedAt: new Date(now - 120_000) });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: boundedIssue!.id, kind: "active_run_watchdog", status: "active", cause: "legacy_execution_requires_reconciliation",
      fingerprint: oldLegacyRunId, nextAction: "Old hold.", createdAt: new Date(now - 120_000), evidence: { runId: oldLegacyRunId },
    });

    // 9. Three migrated legacy workspaces with remoteWorkspace authority markers (2 valid recovered, 1 unrecovered) -> batched O(1)
    const migratedValidIds: string[] = [];
    let migratedUnrecoveredId = "";
    for (let i = 0; i < 3; i++) {
      const valid = i < 2;
      const [migIssue] = await db.insert(issues).values({ companyId, title: `Migrated ${i}`, status: "blocked", assigneeAgentId: agentId }).returning();
      if (valid) migratedValidIds.push(migIssue!.id);
      else migratedUnrecoveredId = migIssue!.id;
      const migWsId = randomUUID(), migOpId = randomUUID(), migRunId = randomUUID(), migLeaseId = randomUUID(), migActionId = randomUUID();
      const migProviderLeaseId = `sbx-mig-${i}`, migCwd = `/home/daytona/mig-${i}`;
      const migMarker = { schema: LEGACY_WORKSPACE_RECOVERY_MIGRATION, operationId: migOpId, workspaceId: migWsId };
      const migSyncRef = {
        schema: "paperclip.native-workspace-sync/v3", workspaceId: migWsId, leaseId: migLeaseId,
        providerLeaseId: migProviderLeaseId, remoteCwd: migCwd,
        descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64), finalHostSha256: null,
        resourceDisposition: null, state: "prepared",
      };
      await db.insert(executionWorkspaces).values({
        id: migWsId, companyId, sourceIssueId: migIssue!.id, mode: "isolated_workspace", strategyType: "git_worktree", name: `MigWS-${i}`, providerType: "cloud_sandbox",
        metadata: {
          remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 1, dirty: false, source: { kind: "empty" }, location: null, snapshotId: null, writerRunId: null },
          legacyWorkspaceRecoveryMigration: { schema: LEGACY_WORKSPACE_RECOVERY_MIGRATION, operationId: migOpId },
        },
      });
      await db.insert(heartbeatRuns).values({
        id: migRunId, companyId, agentId, nativeIssueId: migIssue!.id, issueId: migIssue!.id, scopeKind: "issue",
        runtimeMode: "native", status: "failed", finishedAt: new Date(now - 100_000),
        runnerProfileJson: { nativeWorkspaceSync: migSyncRef, legacyWorkspaceRecoveryMigration: migMarker },
      });
      await db.insert(environmentLeases).values({
        id: migLeaseId, companyId, issueId: migIssue!.id, heartbeatRunId: migRunId, executionWorkspaceId: migWsId,
        provider: "daytona", providerLeaseId: migProviderLeaseId, status: "released", releasedAt: new Date(now - 60_000), cleanupStatus: "success",
        metadata: { ...terminated(migRunId, migLeaseId, migProviderLeaseId), remoteCwd: migCwd },
      });
      await db.insert(workspaceOperations).values({
        id: migOpId, companyId, executionWorkspaceId: migWsId, phase: "remote_workspace_migration", status: "succeeded",
        metadata: {
          legacyRecoverySources: [{
            runId: migRunId, issueId: migIssue!.id, reference: migSyncRef,
            recoveryAllocations: [{ leaseId: migLeaseId, providerLeaseId: migProviderLeaseId, remoteCwd: migCwd }],
          }],
        },
      });
      if (valid) {
        const archiveSha = "e".repeat(64), manifestSha = "f".repeat(64);
        const prefix = `${companyId}/workspace-recovery/${migRunId}/${migLeaseId}/`;
        await db.insert(workspaceOperations).values({
          companyId, executionWorkspaceId: migWsId, heartbeatRunId: migRunId, issueId: migIssue!.id,
          phase: "workspace_recovery_snapshot", status: "succeeded",
          metadata: {
            schema: "paperclip.workspace-recovery-snapshot.v1", recoveryActionId: migActionId,
            leaseId: migLeaseId, providerLeaseId: migProviderLeaseId,
            archive: { objectKey: `${prefix}${archiveSha}.tar`, sha256: archiveSha, byteSize: 256 },
            manifest: { objectKey: `${prefix}${manifestSha}.jsonl`, sha256: manifestSha, byteSize: 128 },
          },
        });
      }
      await db.insert(issueRecoveryActions).values({
        id: migActionId, companyId, sourceIssueId: migIssue!.id, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
        cause: "legacy_execution_requires_reconciliation", fingerprint: `mig-${i}`, nextAction: "Migrated hold.",
        evidence: {
          runId: migRunId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
          workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [migLeaseId] },
          workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: migRunId, stage: "saving_receipts", status: valid ? "recovered" : "blocked", attempt: 1, requestIds: [] },
        },
      });
    }

    // 10. Repeated historical preparation-cancelled conversation turns without PID/PGID/lease/restore marker must not trigger ownership reads
    const cancelledPrepRunIds = Array.from({ length: 30 }, () => randomUUID());
    await db.insert(heartbeatRuns).values(cancelledPrepRunIds.map((id, idx) => ({
      id, companyId, agentId, issueId: exportReconstruct!.id, scopeKind: "issue" as const,
      runtimeMode: "legacy" as const, status: "cancelled" as const, executionStage: "preparing",
      finishedAt: new Date(now - (400_000 + idx * 1000)),
      contextSnapshot: { issueId: exportReconstruct!.id },
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    })));

    // 11. Extra 12 export holds to verify O(1) query count scaling
    const extraHoldIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const [extra] = await db.insert(issues).values({ companyId, title: `Extra hold ${i}`, status: "in_progress", assigneeAgentId: agentId }).returning();
      extraHoldIds.push(extra!.id);
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, nativeIssueId: extra!.id, issueId: extra!.id, scopeKind: "issue",
        runtimeMode: "native", status: "failed", finishedAt: new Date(now - 100_000),
        runnerProfileJson: { nativeWorkspaceSync: { state: "prepared" } },
      });
      await db.insert(issueRecoveryActions).values({
        companyId, sourceIssueId: extra!.id, kind: "active_run_watchdog", status: "active", ownerType: "board",
        cause: "native_workspace_sync_out_unrecoverable", fingerprint: `extra-${i}`, nextAction: "Inspect.", evidence: { runId },
      });
    }

    const allIssueIds = [
      exportReconstruct!.id, restoredHold!.id, abandonedHold!.id, snapshotOnlyHold!.id,
      releasedHold!.id, refusalIssue!.id, ownedIssue!.id, boundedIssue!.id,
      ...migratedValidIds, migratedUnrecoveredId, ...extraHoldIds,
    ];

    const batchedAll = await listExecutionBlockersForIssues(db, companyId, allIssueIds);
    // Explicit per-scenario golden expectations (independent of getExecutionBlocker delegation)
    expect(batchedAll.get(exportReconstruct!.id)).toMatchObject({
      runId: expRunId, agentId, cause: "native_workspace_sync_out_unrecoverable",
      canReconstructWorkspace: true, workspaceRepairRequired: true, canRecordWorkspaceRepair: false,
      canRetry: false, canContinue: false, savedMessageCount: 0,
    });
    expect(batchedAll.get(restoredHold!.id)).toMatchObject({
      recoveryActionId: rActionId, runId: rSourceId, agentId, cause: "legacy_execution_requires_reconciliation",
      workspaceRepairRequired: false, canRecordWorkspaceRepair: false, canRetry: true, canContinue: false,
      savedMessageCount: 0, workspaceRecovery: { status: "recovered", stage: "saving_receipts" },
    });
    expect(batchedAll.get(abandonedHold!.id)).toMatchObject({
      recoveryActionId: aActionId, runId: aRunId, agentId, cause: "legacy_execution_requires_reconciliation",
      workspaceRepairRequired: false, canRecordWorkspaceRepair: false, canRetry: true, canContinue: false,
      savedMessageCount: 1, workspaceRecovery: { status: "blocked", canRetry: true },
    });
    expect(batchedAll.get(snapshotOnlyHold!.id)).toMatchObject({
      recoveryActionId: sActionId, runId: sRunId, agentId, cause: "legacy_execution_requires_reconciliation",
      workspaceRepairRequired: true, canRecordWorkspaceRepair: false, canRetry: false, canContinue: false,
    });
    expect(batchedAll.get(releasedHold!.id)).toBeNull();
    expect(batchedAll.get(refusalIssue!.id)).toMatchObject({
      runId: refRunId, agentId, cause: "native_restart_recovery_blocked", canRetry: false, canContinue: false,
    });
    expect(batchedAll.get(ownedIssue!.id)).toMatchObject({
      recoveryActionId: null, runId: ownRunId, agentId, cause: "execution_owner_active",
      nextAction: "The previous execution has not released its environment lease. Wait for cleanup before continuing this task.",
    });
    expect(batchedAll.get(boundedIssue!.id)).toBeNull();
    for (const migId of migratedValidIds) {
      expect(batchedAll.get(migId)).toMatchObject({
        workspaceRepairRequired: false, canRetry: true, workspaceRecovery: { status: "recovered" },
      });
    }
    expect(batchedAll.get(migratedUnrecoveredId)).toMatchObject({
      workspaceRepairRequired: true, canRecordWorkspaceRepair: true, canRetry: false, workspaceRecovery: { status: "blocked" },
    });
    // Batch-vs-single-issue consistency check (guards against cross-issue bucketing/grouping bugs)
    for (const id of allIssueIds) {
      expect(batchedAll.get(id)).toEqual(await getExecutionBlocker(db, companyId, id));
    }

    // recoveryHoldOnly skips ownership blocker
    const batchedRecoveryOnly = await listExecutionBlockersForIssues(db, companyId, [ownedIssue!.id], { recoveryHoldOnly: true });
    expect(batchedRecoveryOnly.get(ownedIssue!.id)).toMatchObject({
      runId: ownRunId, cause: "legacy_execution_requires_reconciliation", workspaceRepairRequired: true, canRetry: false,
    });

    // restoreHoldsOnly matches full batch for held issues, skips non-restore-hold actions, and stays O(1) even with migrated workspaces
    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () =>
        listExecutionBlockersForIssues(planDb, companyId, allIssueIds, { restoreHoldsOnly: true }),
      );
      expect(captured.result.get(exportReconstruct!.id)).toEqual(batchedAll.get(exportReconstruct!.id));
      expect(captured.result.get(restoredHold!.id)).toEqual(batchedAll.get(restoredHold!.id));
      expect(captured.result.get(abandonedHold!.id)).toEqual(batchedAll.get(abandonedHold!.id));
      expect(captured.result.get(snapshotOnlyHold!.id)).toEqual(batchedAll.get(snapshotOnlyHold!.id));
      expect(captured.result.get(ownedIssue!.id)).toEqual(batchedAll.get(ownedIssue!.id));
      for (const migId of migratedValidIds) expect(captured.result.get(migId)).toEqual(batchedAll.get(migId));
      expect(captured.result.get(migratedUnrecoveredId)).toEqual(batchedAll.get(migratedUnrecoveredId));
      expect(captured.result.get(releasedHold!.id)).toBeNull();
      expect(captured.result.get(refusalIssue!.id)).toBeNull();
      // 20 held issues (including 3 migrated legacy workspaces) evaluated in O(1) batched queries instead of ~160+ serial queries.
      // The abandoned lost-files hold adds one batched superseded-hold check, issued once for the whole batch.
      expect(captured.queries.length).toBeLessThanOrEqual(18);
      expect(captured.queries.filter((entry) => entry.query.includes("continued.evidence"))).toHaveLength(1);
      // Preparation-cancelled turns without PID/PGID/restore/lease signals must be filtered out in SQL before follow-up reads
      const cancelledPrepSet = new Set<string>(cancelledPrepRunIds);
      for (const q of captured.queries.filter((entry) => entry.query.includes('from "heartbeat_run_events"'))) {
        expect(q.params.some((param) => typeof param === "string" && cancelledPrepSet.has(param))).toBe(false);
      }
      const prepOnlyOwnership = await captureClientQueries(planDb, () =>
        listConversationOwnershipBlockers(planDb, companyId, [exportReconstruct!.id, releasedHold!.id]),
      );
      expect(prepOnlyOwnership.result.size).toBe(0);
      expect(prepOnlyOwnership.queries).toHaveLength(1);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("skips deep verification queries for resolved history and non-legacy holds while keeping single-issue ownership on UNION ALL", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Fast path", issuePrefix: `F${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", adapterType: "claude_local", status: "idle" });

    const [resolvedHistoryIssue] = await db.insert(issues).values({
      companyId, title: "Resolved history", status: "in_progress", assigneeAgentId: agentId,
    }).returning();
    const oldRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: oldRunId, companyId, agentId, nativeIssueId: resolvedHistoryIssue!.id, issueId: resolvedHistoryIssue!.id,
      scopeKind: "issue", runtimeMode: "native", status: "failed", finishedAt: new Date(now - 120_000),
    });
    await db.insert(issueRecoveryActions).values([
      {
        companyId, sourceIssueId: resolvedHistoryIssue!.id, kind: "active_run_watchdog", status: "resolved",
        cause: "legacy_execution_requires_reconciliation", fingerprint: `res-${oldRunId}`, nextAction: "Done.",
        evidence: { runId: oldRunId },
      },
      {
        companyId, sourceIssueId: resolvedHistoryIssue!.id, kind: "active_run_watchdog", status: "cancelled",
        cause: "native_restart_recovery_blocked", fingerprint: `can-${oldRunId}`, nextAction: "Cancelled.",
        evidence: { runId: oldRunId },
      },
    ]);

    const [nativeHoldIssue] = await db.insert(issues).values({
      companyId, title: "Native hold", status: "blocked", assigneeAgentId: agentId,
    }).returning();
    const nativeHoldRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: nativeHoldRunId, companyId, agentId, nativeIssueId: nativeHoldIssue!.id, issueId: nativeHoldIssue!.id,
      scopeKind: "issue", runtimeMode: "native", status: "failed", finishedAt: new Date(now - 60_000),
      errorCode: "native_restart_recovery_blocked", error: "Restart blocked",
    });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: nativeHoldIssue!.id, kind: "active_run_watchdog", status: "active",
      cause: "native_restart_recovery_blocked", fingerprint: nativeHoldRunId, nextAction: "Inspect native run.",
      evidence: { runId: nativeHoldRunId },
      wakePolicy: { kind: "resume_native_run", runId: nativeHoldRunId },
    });

    const [ownedIssue] = await db.insert(issues).values({
      companyId, title: "Single ownership", status: "blocked", assigneeAgentId: agentId,
    }).returning();
    const ownedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: ownedRunId, companyId, agentId, nativeIssueId: ownedIssue!.id, issueId: ownedIssue!.id,
      scopeKind: "issue", runtimeMode: "legacy", status: "failed", finishedAt: new Date(now - 60_000),
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    });
    await db.insert(environmentLeases).values([
      {
        companyId, issueId: ownedIssue!.id, heartbeatRunId: ownedRunId, provider: "daytona",
        providerLeaseId: "sbx-single-own", status: "active",
      },
      ...Array.from({ length: 400 }, (_, i) => ({
        companyId, issueId: resolvedHistoryIssue!.id, heartbeatRunId: oldRunId, provider: "daytona",
        providerLeaseId: `sbx-noise-${i}`, status: "released", releasedAt: new Date(now - 60_000), cleanupStatus: "success",
      })),
    ]);

    await db.$client`analyze issue_recovery_actions, heartbeat_runs, environment_leases, heartbeat_run_events`;

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const resolvedCaptured = await captureClientQueries(planDb, () =>
        getExecutionBlocker(planDb, companyId, resolvedHistoryIssue!.id, { lockedIssue: resolvedHistoryIssue! }),
      );
      expect(resolvedCaptured.result).toBeNull();
      expect(resolvedCaptured.queries).toHaveLength(2);
      const ownershipQ = resolvedCaptured.queries.find((q) => q.query.includes("union all"));
      expect(ownershipQ).toBeDefined();
      const ownershipNodes = await explainGenericPlan(planDb, ownershipQ!);
      expect(ownershipNodes.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_run_events")).toBe(false);
      expect(ownershipNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);

      const nativeHoldCaptured = await captureClientQueries(planDb, () =>
        getExecutionBlocker(planDb, companyId, nativeHoldIssue!.id, { lockedIssue: nativeHoldIssue! }),
      );
      expect(nativeHoldCaptured.result).toMatchObject({
        runId: nativeHoldRunId,
        cause: "native_restart_recovery_blocked",
        canRetry: true,
        canContinue: false,
      });
      const recoveryQueries = nativeHoldCaptured.queries.filter((q) => q.query.includes('from "issue_recovery_actions"'));
      expect(recoveryQueries).toHaveLength(1);
      expect(nativeHoldCaptured.queries).toHaveLength(5);

      expect(await getExecutionBlocker(planDb, companyId, nativeHoldIssue!.id, {
        lockedIssue: nativeHoldIssue!,
        resumingNativeRunId: nativeHoldRunId,
      })).toBeNull();

      const singleOwnership = await captureClientQueries(planDb, () =>
        getConversationOwnershipBlocker(planDb, companyId, ownedIssue!.id),
      );
      expect(singleOwnership.result).toMatchObject({
        runId: ownedRunId,
        agentId,
        cause: "execution_owner_active",
      });
      expect(singleOwnership.queries).toHaveLength(1);
      expect(singleOwnership.queries[0]!.query).toContain("union all");
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("uses lightweight candidate filtering for batched restoreHoldsOnly, skips release checks on incomplete recovery, and projects wakeup payloads", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Batch fast path", issuePrefix: `B${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", adapterType: "claude_local", status: "idle" });

    const issueRows = Array.from({ length: 50 }, (_, i) => ({
      id: randomUUID(),
      companyId,
      title: `Batch task ${i}`,
      status: i < 10 ? "blocked" : "in_progress",
      assigneeAgentId: agentId,
    }));
    await db.insert(issues).values(issueRows);
    const allIds = issueRows.map((row) => row.id);
    const resolvedOnlyIds = allIds.slice(10);

    const histRuns: Array<typeof heartbeatRuns.$inferInsert> = [];
    const histActions: Array<typeof issueRecoveryActions.$inferInsert> = [];
    for (let i = 0; i < 50; i++) {
      const issueId = allIds[i]!;
      for (let h = 0; h < 4; h++) {
        const runId = randomUUID();
        histRuns.push({
          id: runId,
          companyId,
          agentId,
          issueId,
          nativeIssueId: issueId,
          scopeKind: "issue",
          runtimeMode: "legacy",
          status: "failed",
          finishedAt: new Date(now - (h + 2) * 60_000),
          contextSnapshot: { issueId },
        });
        histActions.push({
          companyId,
          sourceIssueId: issueId,
          kind: "active_run_watchdog",
          status: "resolved",
          cause: "legacy_execution_requires_reconciliation",
          fingerprint: `batch-hist-${i}-${h}`,
          nextAction: "Resolved.",
          evidence: { runId },
        });
      }
    }
    await db.insert(heartbeatRuns).values(histRuns);
    await db.insert(issueRecoveryActions).values(histActions);

    const exportIssueId = allIds[0]!;
    const exportRunId = randomUUID();
    const legacyIssueId = allIds[1]!;
    const legacyRunId = randomUUID();
    const savedCommentId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: exportRunId,
        companyId,
        agentId,
        issueId: exportIssueId,
        nativeIssueId: exportIssueId,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        finishedAt: new Date(now - 30_000),
        runnerProfileJson: { nativeWorkspaceSync: { state: "prepared" } },
      },
      {
        id: legacyRunId,
        companyId,
        agentId,
        issueId: legacyIssueId,
        nativeIssueId: legacyIssueId,
        scopeKind: "issue",
        runtimeMode: "legacy",
        status: "failed",
        finishedAt: new Date(now - 30_000),
        runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      },
    ]);
    await db.insert(issueRecoveryActions).values([
      {
        companyId,
        sourceIssueId: exportIssueId,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "board",
        cause: "native_workspace_sync_out_unrecoverable",
        fingerprint: `exp-${exportRunId}`,
        nextAction: "Inspect export.",
        evidence: { runId: exportRunId },
      },
      {
        companyId,
        sourceIssueId: legacyIssueId,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "board",
        cause: "legacy_execution_requires_reconciliation",
        fingerprint: `leg-${legacyRunId}`,
        nextAction: "Inspect legacy restore.",
        evidence: { runId: legacyRunId, workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } },
      },
    ]);
    await db.insert(issueComments).values({
      id: savedCommentId,
      companyId,
      issueId: exportIssueId,
      authorType: "user",
      authorUserId: "user-1",
      body: "Saved follow-up",
    });
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "on_demand",
      reason: "issue_commented",
      status: "deferred_issue_execution",
      payload: {
        issueId: exportIssueId,
        commentId: savedCommentId,
        largeUnusedBlob: randomBytes(32 * 1024).toString("base64"),
        _paperclipWakeContext: { wakeCommentIds: [savedCommentId], wakeCommentId: savedCommentId },
      },
    });

    await db.$client`analyze issues, heartbeat_runs, issue_recovery_actions, agent_wakeup_requests, issue_comments`;

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const emptyRestore = await captureClientQueries(planDb, () =>
        listExecutionBlockersForIssues(planDb, companyId, resolvedOnlyIds, { restoreHoldsOnly: true }),
      );
      expect([...emptyRestore.result.values()].every((v) => v === null)).toBe(true);
      expect(emptyRestore.queries).toHaveLength(1);
      expect(emptyRestore.queries[0]!.query).not.toContain("workspace_operations");
      expect(emptyRestore.queries[0]!.query).not.toContain("heartbeat_run_events");
      expect(emptyRestore.queries[0]!.query).not.toContain("environment_leases");
      const emptyNodes = await explainGenericPlan(planDb, emptyRestore.queries[0]!);
      expect(emptyNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);

      const activeRestore = await captureClientQueries(planDb, () =>
        listExecutionBlockersForIssues(planDb, companyId, allIds, { restoreHoldsOnly: true }),
      );
      const activeDefault = await captureClientQueries(planDb, () =>
        listExecutionBlockersForIssues(planDb, companyId, allIds),
      );
      const activeRecoveryOnly = await listExecutionBlockersForIssues(planDb, companyId, allIds, { recoveryHoldOnly: true });

      expect(activeRestore.result.get(exportIssueId)).toMatchObject({
        runId: exportRunId,
        cause: "native_workspace_sync_out_unrecoverable",
        workspaceRepairRequired: true,
        savedMessageCount: 1,
      });
      expect(activeRestore.result.get(legacyIssueId)).toMatchObject({
        runId: legacyRunId,
        cause: "legacy_execution_requires_reconciliation",
        workspaceRepairRequired: true,
      });
      for (const id of allIds) {
        expect(activeRestore.result.get(id)).toEqual(activeDefault.result.get(id));
        expect(activeRecoveryOnly.get(id)).toEqual(activeDefault.result.get(id));
      }

      for (const q of [...activeRestore.queries, ...activeDefault.queries]) {
        if (q.query.includes('from "issue_recovery_actions"')) {
          expect(q.query).not.toContain("workspace_operations");
          expect(q.query).not.toContain("native_run_results");
        }
        if (q.query.includes('from "agent_wakeup_requests"')) {
          expect(q.query).not.toMatch(/select[^]*,\s*"payload",/i);
        }
      }
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
