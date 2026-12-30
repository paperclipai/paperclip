import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, environmentLeases, environments, executionWorkspaces, heartbeatRunEvents, heartbeatRuns,
  issues, nativeRunFinalizations, nativeRunnerCheckpoints,
} from "@paperclipai/db";
import { readRemoteWorkspaceAuthority } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { PROCESS_START_REQUESTED } from "../native-process-start-events.js";
import { preserveNativeFailedWorkspace } from "./native-failed-workspace-recovery.js";

const support = await getEmbeddedPostgresTestSupport();

// A remote run launched its runner,
// then could not acquire the runner's connection endpoint (HTTP 502), so the
// controller never delivered a command and no provider session, provider event
// or checkpoint existed. A deploy restart then ended the run. Its workspace
// was not handed on unchanged: the runner launch event counted as execution,
// so a restore hold was recorded for files the run never touched. That hold
// cancelled the newer run that superseded it and left the task waiting for a
// person's Retry.
(support.supported ? describe : describe.skip)("a remote run whose runner endpoint was never acquired", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let companyId = "", agentId = "", environmentId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-ingress-unchanged-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID(); agentId = randomUUID(); environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Ingress", issuePrefix: "ING" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", adapterType: "paperclip_runner" });
    await db.insert(environments).values({ id: environmentId, name: "Sandbox", driver: "sandbox", status: "active",
      config: { provider: "fake" } });
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  const ingressFailure = {
    message: "Runner connection endpoint could not be acquired (HTTP 502).",
    runnerIngressFailure: { phase: "private_preview", httpStatus: 502 },
    originalFailureCode: "runner_ingress_acquisition_failed", recoverable: true, recoveryMode: "bootstrap_retry",
    providerSessionEstablished: false, providerEventsExist: false, checkpointExists: false,
  };

  async function seed(options: { failureDetail?: Record<string, unknown>; providerTurn?: boolean } = {}) {
    const issueId = randomUUID(), runId = randomUUID(), workspaceId = randomUUID(), leaseId = randomUUID();
    const snapshotId = randomUUID(), providerLeaseId = `sandbox-${leaseId}`;
    const remoteCwd = `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}-1-${leaseId}`;
    const finishedAt = new Date(Date.now() - 60_000);
    await db.insert(issues).values({ id: issueId, companyId, title: "Review PR", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, nativeIssueId: issueId,
      nativeSessionId: randomUUID(), runtimeMode: "native", status: "failed", nativePhase: "terminal_failure",
      startedAt: new Date(finishedAt.getTime() - 300_000), finishedAt, nextEventSeq: 2,
      errorCode: "native_restart_recovery_blocked", error: "native_retry_source_superseded",
      contextSnapshot: { issueId },
      runnerProfileJson: { mode: "native", remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", state: "prepared",
        workspaceId, epoch: 1, leaseId, providerLeaseId, remoteCwd, snapshotId } } });
    await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, sourceIssueId: issueId, mode: "isolated_workspace",
      strategyType: "git_worktree", name: "Task workspace", status: "active", providerType: "cloud_sandbox",
      metadata: {
        remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 1, snapshotId,
          source: { kind: "git", repoUrl: "https://github.com/paperclipai/paperclip", ref: null },
          location: { environmentId, leaseId, providerLeaseId, remoteCwd }, writerRunId: runId, dirty: true },
        remoteWorkspaceUnchangedBaseline: { schema: "paperclip.remote-workspace-unchanged-baseline.v1", epoch: 1, runId, snapshotId },
      } });
    await db.insert(environmentLeases).values({ id: leaseId, companyId, environmentId, issueId, heartbeatRunId: runId,
      executionWorkspaceId: workspaceId, status: "active", leasePolicy: "ephemeral", provider: "fake", providerLeaseId,
      metadata: { driver: "sandbox", remoteCwd } });
    // The runner process was launched, and the controller registered its
    // checkpoint before trying to reach it.
    await db.insert(heartbeatRunEvents).values({ companyId, runId, agentId, seq: 1, eventType: PROCESS_START_REQUESTED,
      message: "Native execution requested; prior local stop evidence no longer applies." });
    if (options.providerTurn) await db.insert(heartbeatRunEvents).values({ companyId, runId, agentId, seq: 2,
      eventType: "turn.started", message: "turn started" });
    await db.insert(nativeRunnerCheckpoints).values({ companyId, runId, issueId, part: "header", material: {} });
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "terminal_failure", attempt: 1,
      recoveryState: "blocked", failureCode: "native_restart_recovery_blocked",
      failureDetail: { ...(options.failureDetail ?? ingressFailure), reason: "native_retry_source_superseded" } });
    return { issueId, runId, workspaceId };
  }

  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
  const readWorkspace = async (id: string) =>
    (await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id)))[0]!;

  it("hands the workspace on unchanged instead of recording a restore hold", async () => {
    const f = await seed();
    await preserveNativeFailedWorkspace(db, await readRun(f.runId));
    expect((await readRun(f.runId)).resultJson ?? {}).not.toHaveProperty("workspaceRestoreFailure");
    expect(readRemoteWorkspaceAuthority((await readWorkspace(f.workspaceId)).metadata))
      .toMatchObject({ dirty: false, writerRunId: null });
  });

  it("still records the restore hold when a provider turn started", async () => {
    const f = await seed({ providerTurn: true });
    await preserveNativeFailedWorkspace(db, await readRun(f.runId));
    expect((await readRun(f.runId)).resultJson).toMatchObject({ workspaceRestoreFailure: "restore_failed" });
    expect(readRemoteWorkspaceAuthority((await readWorkspace(f.workspaceId)).metadata))
      .toMatchObject({ dirty: true, writerRunId: f.runId });
  });

  it("still records the restore hold for a startup failure after the runner was reached", async () => {
    const f = await seed({ failureDetail: { ...ingressFailure, runnerIngressFailure: undefined,
      originalFailureCode: "provider_session_open_rejected" } });
    await preserveNativeFailedWorkspace(db, await readRun(f.runId));
    expect((await readRun(f.runId)).resultJson).toMatchObject({ workspaceRestoreFailure: "restore_failed" });
  });

  it("still records the restore hold when the run kept provider evidence", async () => {
    const f = await seed({ failureDetail: { ...ingressFailure, providerEventsExist: true } });
    await preserveNativeFailedWorkspace(db, await readRun(f.runId));
    expect((await readRun(f.runId)).resultJson).toMatchObject({ workspaceRestoreFailure: "restore_failed" });
  });
});
