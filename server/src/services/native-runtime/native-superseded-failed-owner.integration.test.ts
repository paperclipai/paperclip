import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { beforeAll, expect, it } from "vitest";
import { describeEmbeddedPostgres, nativeRestartFixture } from "../../__tests__/helpers/native-restart.js";
import { currentProcessSpaceHash } from "../controller-process-identity.js";
import { releaseAbandonedNativeOwners, resetAbandonedNativeOwnerReleaseForTests } from "./native-failed-run-owner-release.js";
import { claimNativeRestartRecoveries, NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS } from "./native-restart-recovery.js";

// A run failed while its controller (on another server) still held the
// finalization claim. The task moved on to a newer run. Nothing here can prove
// that old controller stopped, so the expired-owner pass holds the task for
// the board, and restart recovery used to stop at "the task's lock moved" on
// every pass: the claim never settled and the hold never cleared, so automatic
// continuation and the user's Retry were refused indefinitely.
describeEmbeddedPostgres("a failed run's unverifiable owner after the task moved on", () => {
  const environment = nativeRestartFixture();
  const { seedRun } = environment;
  let companyId: string;
  let agentId: string;
  let successor: typeof environment.current.successor;
  beforeAll(() => { ({ companyId, agentId, successor } = environment.current); });

  async function seedSupersededFailedOwner(label: string, options: { lapsedMs: number; newerRun: boolean }) {
    const fixture = await seedRun(`${label}-${randomUUID()}`);
    const foreignSpace = `foreign:${currentProcessSpaceHash()}`;
    const failedAt = new Date(Date.now() - options.lapsedMs - 60_000);
    await fixture.db.update(heartbeatRuns).set({ status: "failed", createdAt: new Date(failedAt.getTime() - 180_000), startedAt: new Date(failedAt.getTime() - 120_000),
      finishedAt: failedAt, errorCode: "native_session_interrupted",
      error: "native_session_interrupted: native_finalization_missing: session returned no semantic result" })
      .where(eq(heartbeatRuns.id, fixture.runId));
    await fixture.db.update(nativeRunFinalizations).set({ controllerBootId: randomUUID(), controllerPid: 2_000_000_051,
      controllerProcessStartedAt: new Date(failedAt.getTime() - 600_000), controllerHostHash: foreignSpace,
      leaseOwner: `default:resume:${randomUUID()}`, leaseExpiresAt: new Date(Date.now() - options.lapsedMs),
      attempt: 1, controllerGeneration: 1 }).where(eq(nativeRunFinalizations.runId, fixture.runId));
    // The failure released the task's lock; nothing holds it now.
    await fixture.db.update(issues).set({ executionRunId: null }).where(eq(issues.id, fixture.issueId));
    let newerRunId: string | null = null;
    if (options.newerRun) {
      // A later run of the same task started after the failure and also ended.
      newerRunId = randomUUID();
      await fixture.db.insert(heartbeatRuns).values({ id: newerRunId, companyId, agentId, status: "failed",
        runtimeMode: "native", nativeIssueId: fixture.issueId, invocationSource: "automation", triggerDetail: "system",
        contextSnapshot: { issueId: fixture.issueId }, createdAt: new Date(failedAt.getTime() + 1_000),
        startedAt: new Date(failedAt.getTime() + 2_000), finishedAt: new Date(failedAt.getTime() + 30_000),
        errorCode: "native_session_interrupted" });
    }
    // The expired-owner pass cannot verify a controller in another process
    // space, so it holds the task for the board, naming the old run.
    resetAbandonedNativeOwnerReleaseForTests();
    await releaseAbandonedNativeOwners(fixture.db);
    const held = await activeHolds(fixture);
    expect(held).toEqual([expect.objectContaining({ ownerType: "board", cause: "native_restart_recovery_blocked",
      evidence: expect.objectContaining({ runId: fixture.runId }) })]);
    return { ...fixture, newerRunId };
  }

  async function activeHolds(fixture: { db: Awaited<ReturnType<typeof seedRun>>["db"]; issueId: string }) {
    return fixture.db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.sourceIssueId, fixture.issueId), eq(issueRecoveryActions.status, "active")));
  }

  it("retires the old owner after the bounded wait and releases the hold that blocked the task", async () => {
    const fixture = await seedSupersededFailedOwner("SUPERSEDED-OWNER",
      { lapsedMs: NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS + 60_000, newerRun: true });

    const dispositions = await claimNativeRestartRecoveries({ db: fixture.db, controller: successor,
      restartKind: "hard", runIds: [fixture.runId] });

    expect(dispositions).toEqual([expect.objectContaining({ kind: "blocked", runId: fixture.runId,
      reason: "native_superseded_owner_retired" })]);
    const [coordinator] = await fixture.db.select().from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, fixture.runId));
    expect(coordinator).toMatchObject({ phase: "terminal_failure", leaseOwner: null, leaseExpiresAt: null,
      failureDetail: expect.objectContaining({ successorRunId: fixture.newerRunId, executorStopEvidence: "unverified" }) });
    // The old run keeps its own failure; the task's lock is not touched.
    const [run] = await fixture.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    expect(run).toMatchObject({ status: "failed", errorCode: "native_session_interrupted", nativePhase: "terminal_failure" });
    const [task] = await fixture.db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(task!.executionRunId).toBeNull();
    // The hold that refused Retry and automatic continuation is released, and
    // the expired-owner pass does not raise it again.
    expect(await activeHolds(fixture)).toEqual([]);
    resetAbandonedNativeOwnerReleaseForTests();
    await releaseAbandonedNativeOwners(fixture.db);
    expect(await activeHolds(fixture)).toEqual([]);
  });

  it.each([
    { label: "within the bounded wait", lapsedMs: 30_000, newerRun: true },
    { label: "with no newer run of the task", lapsedMs: NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS + 60_000, newerRun: false },
  ])("keeps the old owner and its hold $label", async ({ lapsedMs, newerRun }) => {
    const fixture = await seedSupersededFailedOwner("SUPERSEDED-KEEP", { lapsedMs, newerRun });

    const dispositions = await claimNativeRestartRecoveries({ db: fixture.db, controller: successor,
      restartKind: "hard", runIds: [fixture.runId] });

    expect(dispositions).toEqual([expect.objectContaining({ runId: fixture.runId, reason: "issue_execution_lock_changed" })]);
    const [coordinator] = await fixture.db.select().from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, fixture.runId));
    expect(coordinator).toMatchObject({ phase: "observed", leaseOwner: expect.any(String) });
    expect(await activeHolds(fixture)).toHaveLength(1);
  });
});
