import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
} from "@paperclipai/db";
import { hasWorkspaceRestoreFailure, readRemoteWorkspaceAuthority } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { PROCESS_START_REQUESTED } from "../native-process-start-events.js";
import { claimNativeRestartRecoveries } from "./native-restart-recovery.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)(
  "superseded bootstrap retries and acknowledged stops in restart recovery",
  () => {
    let db!: ReturnType<typeof createDb>;
    let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    let companyId = "";
    let agentId = "";
    let environmentId = "";

    beforeAll(async () => {
      temporary = await startEmbeddedPostgresTestDatabase("native-superseded-bootstrap-");
      db = createDb(temporary.connectionString);
      companyId = randomUUID();
      agentId = randomUUID();
      environmentId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Supersession", issuePrefix: "SUP" });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Reviewer",
        adapterType: "paperclip_runner",
      });
      await db.insert(environments).values({
        id: environmentId,
        name: "Sandbox",
        driver: "sandbox",
        status: "active",
        config: { provider: "fake" },
      });
    }, 30_000);

    afterAll(async () => {
      await db?.$client.end();
      await temporary?.cleanup();
    });

    async function seedRemoteRun(input: {
      runStatus: "failed" | "running";
      errorCode: string;
      error: string;
      resultJson?: Record<string, unknown> | null;
      failureCode: string;
      failureDetail: Record<string, unknown>;
      withProcessStartRequested?: boolean;
      withCheckpointHeader?: boolean;
      withNewerQueuedRun?: boolean;
      lockIssueToRun?: boolean;
    }) {
      const issueId = randomUUID();
      const runId = randomUUID();
      const workspaceId = randomUUID();
      const leaseId = randomUUID();
      const snapshotId = randomUUID();
      const providerLeaseId = `sandbox-${leaseId}`;
      const remoteCwd = `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}-1-${leaseId}`;
      const startedAt = new Date(Date.now() - 180_000);
      const finishedAt = new Date(Date.now() - 120_000);

      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Review PR",
        status: "in_progress",
        assigneeAgentId: agentId,
      });

      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        issueId,
        nativeIssueId: issueId,
        nativeSessionId: randomUUID(),
        runtimeMode: "native",
        status: input.runStatus,
        nativePhase: "retryable_failure",
        createdAt: startedAt,
        startedAt,
        finishedAt: input.runStatus === "failed" ? finishedAt : null,
        nextEventSeq: 2,
        errorCode: input.errorCode,
        error: input.error,
        resultJson: input.resultJson ?? null,
        contextSnapshot: { issueId },
        runnerProfileJson: {
          mode: "native",
          remoteWorkspace: {
            schema: "paperclip.remote-workspace-run.v1",
            state: "prepared",
            workspaceId,
            epoch: 1,
            leaseId,
            providerLeaseId,
            remoteCwd,
            snapshotId,
          },
        },
      });

      await db.insert(executionWorkspaces).values({
        id: workspaceId,
        companyId,
        sourceIssueId: issueId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Task workspace",
        status: "active",
        providerType: "cloud_sandbox",
        metadata: {
          remoteWorkspace: {
            schema: "paperclip.remote-workspace.v1",
            epoch: 1,
            snapshotId,
            source: { kind: "git", repoUrl: "https://github.com/paperclipai/paperclip", ref: null },
            location: { environmentId, leaseId, providerLeaseId, remoteCwd },
            writerRunId: runId,
            dirty: true,
          },
          remoteWorkspaceUnchangedBaseline: {
            schema: "paperclip.remote-workspace-unchanged-baseline.v1",
            epoch: 1,
            runId,
            snapshotId,
          },
        },
      });

      await db.insert(environmentLeases).values({
        id: leaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: runId,
        executionWorkspaceId: workspaceId,
        status: "active",
        leasePolicy: "ephemeral",
        provider: "fake",
        providerLeaseId,
        metadata: { driver: "sandbox", remoteCwd },
      });

      if (input.withProcessStartRequested !== false) {
        await db.insert(heartbeatRunEvents).values({
          companyId,
          runId,
          agentId,
          seq: 1,
          eventType: PROCESS_START_REQUESTED,
          message: "Native execution requested; prior local stop evidence no longer applies.",
        });
      }

      if (input.withCheckpointHeader) {
        await db.insert(nativeRunnerCheckpoints).values({
          companyId,
          runId,
          issueId,
          part: "header",
          material: {},
        });
      }

      if (input.lockIssueToRun) {
        await db
          .update(issues)
          .set({ executionRunId: runId, checkoutRunId: runId, executionLockedAt: startedAt })
          .where(eq(issues.id, issueId));
      }

      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId,
        phase: "retryable_failure",
        attempt: 1,
        nextAttemptAt: new Date(Date.now() - 60_000),
        recoveryState: "resuming_session",
        failureCode: input.failureCode,
        failureDetail: input.failureDetail,
      });

      let newerRunId: string | null = null;
      if (input.withNewerQueuedRun) {
        newerRunId = randomUUID();
        await db.insert(heartbeatRuns).values({
          id: newerRunId,
          companyId,
          agentId,
          issueId,
          nativeIssueId: issueId,
          runtimeMode: "native",
          status: "queued",
          createdAt: new Date(finishedAt.getTime() + 5_000),
          contextSnapshot: { issueId },
        });
      }

      return { issueId, runId, workspaceId, newerRunId };
    }

    it("retires a superseded pre-provider bootstrap_retry cleanly and hands on its unchanged workspace", async () => {
      const f = await seedRemoteRun({
        runStatus: "failed",
        errorCode: "runner_ingress_acquisition_failed",
        error: "Runner connection endpoint could not be acquired (HTTP 502).",
        failureCode: "runner_ingress_acquisition_failed",
        failureDetail: {
          message: "Runner connection endpoint could not be acquired (HTTP 502).",
          runnerIngressFailure: { phase: "private_preview", httpStatus: 502 },
          originalFailureCode: "runner_ingress_acquisition_failed",
          recoverable: true,
          recoveryMode: "bootstrap_retry",
          providerSessionEstablished: false,
          providerEventsExist: false,
          checkpointExists: false,
        },
        withCheckpointHeader: true,
        withNewerQueuedRun: true,
        lockIssueToRun: false,
      });

      const dispositions = await claimNativeRestartRecoveries({
        db,
        restartKind: "hard",
        runIds: [f.runId],
      });

      expect(dispositions).toEqual([
        { kind: "blocked", runId: f.runId, reason: "native_retry_source_superseded" },
      ]);

      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      expect(run).toMatchObject({
        status: "failed",
        nativePhase: "terminal_failure",
        errorCode: "runner_ingress_acquisition_failed",
      });
      expect(hasWorkspaceRestoreFailure(run?.resultJson)).toBe(false);

      const [coordinator] = await db
        .select()
        .from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, f.runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_retry_superseded",
        nextAttemptAt: null,
        leaseOwner: null,
      });

      const [workspace] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, f.workspaceId));
      const authority = readRemoteWorkspaceAuthority(workspace?.metadata);
      expect(authority).toMatchObject({ dirty: false, writerRunId: null });

      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(actions).toHaveLength(0);
    });

    it.each([true, false])(
      "settles a retryable_failure run with an acknowledged native Stop receipt as cancelled instead of blocking (newerQueuedRun=%s)",
      async (withNewerQueuedRun) => {
        const f = await seedRemoteRun({
          runStatus: "failed",
          errorCode: "native_session_interrupted",
          error: "native_finalization_missing: session returned no semantic result",
          failureCode: "native_session_interrupted",
          failureDetail: {
            message: "native_finalization_missing: session returned no semantic result",
            originalFailureCode: "native_session_interrupted",
            recoverable: true,
            recoveryMode: "exact_checkpoint_resume",
            providerSessionEstablished: false,
            providerEventsExist: false,
            checkpointExists: true,
          },
          withProcessStartRequested: false,
          withNewerQueuedRun,
          lockIssueToRun: false,
        });

      await db
        .update(heartbeatRuns)
        .set({
          resultJson: {
            stopReason: "cancelled",
            cancellation: {
              reason: "Superseded by a newer GitHub review push.",
              source: "control_plane",
              expected: true,
              initiator: { type: "system" },
              recordedAt: new Date().toISOString(),
            },
            startupCancellation: {
              reason: "Superseded by a newer GitHub review push.",
              errorCode: "github_review_superseded",
              recordedAt: new Date().toISOString(),
            },
            nativeCancellation: {
              schema: "paperclip.native-cancellation.v1",
              runId: f.runId,
              companyId,
              issueId: f.issueId,
              scope: "run",
              reasonCode: "cancellation_run_only",
              dispatched: true,
              dispatchState: "acknowledged",
              intentAuditId: randomUUID(),
              acknowledgementAuditId: randomUUID(),
            },
          },
        })
        .where(eq(heartbeatRuns.id, f.runId));

      const dispositions = await claimNativeRestartRecoveries({
        db,
        restartKind: "hard",
        runIds: [f.runId],
      });

      expect(dispositions).toEqual([
        { kind: "blocked", runId: f.runId, reason: "native_retry_cancelled" },
      ]);

      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      expect(run).toMatchObject({
        status: "cancelled",
        nativePhase: "terminal_failure",
        errorCode: "github_review_superseded",
        error: null,
      });
      expect(hasWorkspaceRestoreFailure(run?.resultJson)).toBe(false);

      const [coordinator] = await db
        .select()
        .from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, f.runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_retry_cancelled",
        nextAttemptAt: null,
        leaseOwner: null,
      });

      const [workspace] = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, f.workspaceId));
      const authority = readRemoteWorkspaceAuthority(workspace?.metadata);
      expect(authority).toMatchObject({ dirty: false, writerRunId: null });

      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(actions).toHaveLength(0);
    });

    it("does not supersede a retryable native run when the only newer runs were cancelled before provider work", async () => {
      const f = await seedRemoteRun({
        runStatus: "failed",
        errorCode: "native_session_interrupted",
        error: "Transient transport drop",
        failureCode: "native_session_interrupted",
        failureDetail: {
          message: "Transient transport drop",
          originalFailureCode: "native_session_interrupted",
          recoverable: true,
          recoveryMode: "exact_checkpoint_resume",
          providerSessionEstablished: true,
          providerEventsExist: true,
          checkpointExists: true,
        },
        withCheckpointHeader: true,
        withNewerQueuedRun: false,
        lockIssueToRun: false,
      });
      const [runA] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const busyRunId = randomUUID();
      const refusedRunId = randomUUID();
      const tB = new Date(runA!.finishedAt!.getTime() + 5_000);
      await db.insert(heartbeatRuns).values({
        id: busyRunId,
        companyId,
        agentId,
        issueId: f.issueId,
        runtimeMode: "legacy",
        status: "cancelled",
        errorCode: "workspace_busy",
        error: "Workspace is busy",
        createdAt: tB,
        startedAt: new Date(tB.getTime() + 500),
        finishedAt: new Date(tB.getTime() + 1_000),
        resultJson: { executionRecovery: { kind: "workspace_wait", providerWorkStarted: false } },
        contextSnapshot: { issueId: f.issueId },
      });
      await db.insert(heartbeatRuns).values({
        id: refusedRunId,
        companyId,
        agentId,
        issueId: f.issueId,
        runtimeMode: "legacy",
        status: "cancelled",
        errorCode: "execution_reconciliation_required",
        error: "Saved work recovered.",
        retryOfRunId: busyRunId,
        scheduledRetryReason: "workspace_busy",
        createdAt: new Date(tB.getTime() + 2_000),
        startedAt: null,
        finishedAt: new Date(tB.getTime() + 3_000),
        resultJson: { stopReason: "execution_reconciliation_required", timeoutSource: "stale_queued_run_gate" },
        contextSnapshot: { issueId: f.issueId },
      });

      const dispositions = await claimNativeRestartRecoveries({
        db,
        restartKind: "hard",
        runIds: [f.runId],
      });
      expect(dispositions[0]).not.toMatchObject({ reason: "native_retry_source_superseded" });
    });
  },
);
