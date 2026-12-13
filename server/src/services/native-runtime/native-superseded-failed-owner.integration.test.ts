import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { activityLog, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { afterEach, beforeAll, expect, it } from "vitest";
import { describeEmbeddedPostgres, nativeRestartFixture } from "../../__tests__/helpers/native-restart.js";
import { currentProcessSpaceHash } from "../controller-process-identity.js";
import { setNativeExecutionActive } from "./native-active-runs.js";
import { nextAbandonedNativeOwnerReleaseAt, releaseAbandonedNativeOwners, resetAbandonedNativeOwnerReleaseForTests } from "./native-failed-run-owner-release.js";
import { NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS } from "./native-restart-recovery.js";

describeEmbeddedPostgres("a failed run's unverifiable owner after the task moved on", () => {
  const environment = nativeRestartFixture();
  const { seedRun } = environment;
  let companyId: string;
  let agentId: string;
  const activeRuns: string[] = [];
  beforeAll(() => { ({ companyId, agentId } = environment.current); });
  afterEach(() => { for (const runId of activeRuns.splice(0)) setNativeExecutionActive(runId, false); });

  type Fixture = Awaited<ReturnType<typeof seedRun>> & { leaseExpiresAt: Date; newerRunId: string | null };

  async function pass(fixture: Fixture, now: Date) {
    resetAbandonedNativeOwnerReleaseForTests();
    return releaseAbandonedNativeOwners(fixture.db, now);
  }

  async function activeHolds(fixture: Fixture) {
    return fixture.db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.sourceIssueId, fixture.issueId), eq(issueRecoveryActions.status, "active")));
  }

  async function coordinatorOf(fixture: Fixture) {
    const [row] = await fixture.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, fixture.runId));
    return row!;
  }

  async function seedHeldSupersededOwner(label: string, options: { newerRun?: boolean } = {}): Promise<Fixture> {
    const fixture = await seedRun(`${label}-${randomUUID()}`);
    const leaseExpiresAt = new Date(Date.now() - 30_000);
    const failedAt = new Date(leaseExpiresAt.getTime() - 60_000);
    await fixture.db.update(heartbeatRuns).set({ status: "failed", createdAt: new Date(failedAt.getTime() - 180_000),
      startedAt: new Date(failedAt.getTime() - 120_000), finishedAt: failedAt, errorCode: "native_session_interrupted",
      error: "native_session_interrupted: native_finalization_missing: session returned no semantic result" })
      .where(eq(heartbeatRuns.id, fixture.runId));
    await fixture.db.update(nativeRunFinalizations).set({ controllerBootId: randomUUID(), controllerPid: 2_000_000_051,
      controllerProcessStartedAt: new Date(failedAt.getTime() - 600_000), controllerHostHash: `foreign:${currentProcessSpaceHash()}`,
      leaseOwner: `default:resume:${randomUUID()}`, leaseExpiresAt, attempt: 1, controllerGeneration: 1 })
      .where(eq(nativeRunFinalizations.runId, fixture.runId));
    await fixture.db.update(issues).set({ executionRunId: null }).where(eq(issues.id, fixture.issueId));
    let newerRunId: string | null = null;
    if (options.newerRun !== false) {
      newerRunId = randomUUID();
      await fixture.db.insert(heartbeatRuns).values({ id: newerRunId, companyId, agentId, status: "failed",
        runtimeMode: "native", nativeIssueId: fixture.issueId, invocationSource: "automation", triggerDetail: "system",
        contextSnapshot: { issueId: fixture.issueId }, createdAt: new Date(failedAt.getTime() + 1_000),
        startedAt: new Date(failedAt.getTime() + 2_000), finishedAt: new Date(failedAt.getTime() + 20_000),
        errorCode: "native_session_interrupted" });
    }
    const held = { ...fixture, leaseExpiresAt, newerRunId };
    await pass(held, new Date());
    expect(await activeHolds(held)).toEqual([expect.objectContaining({ ownerType: "board",
      cause: "native_restart_recovery_blocked", evidence: expect.objectContaining({ runId: fixture.runId }) })]);
    return held;
  }

  const afterBound = (fixture: Fixture) => new Date(fixture.leaseExpiresAt.getTime() + NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS + 1_000);

  it("releases the old owner and its hold once the bounded wait has passed", async () => {
    const fixture = await seedHeldSupersededOwner("SUPERSEDED-OWNER");
    const due = await nextAbandonedNativeOwnerReleaseAt(fixture.db);
    expect(due).not.toBeNull();
    expect(due!.getTime()).toBeLessThanOrEqual(fixture.leaseExpiresAt.getTime() + NATIVE_NAMESPACE_UNVERIFIED_WAIT_MS);

    await pass(fixture, afterBound(fixture));

    expect(await coordinatorOf(fixture)).toMatchObject({ phase: "terminal_failure", leaseOwner: null, leaseExpiresAt: null,
      failureDetail: expect.objectContaining({ successorRunId: fixture.newerRunId }) });
    const [run] = await fixture.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    expect(run).toMatchObject({ status: "failed", errorCode: "native_session_interrupted", nativePhase: "terminal_failure" });
    const [task] = await fixture.db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(task!.executionRunId).toBeNull();
    expect(await activeHolds(fixture)).toEqual([]);
    const audit = await fixture.db.select().from(activityLog).where(and(eq(activityLog.entityId, fixture.runId),
      eq(activityLog.action, "native.failed_run_owner_released")));
    expect(audit).toEqual([expect.objectContaining({ details: expect.objectContaining({ supersededByRunId: fixture.newerRunId }) })]);
    await pass(fixture, afterBound(fixture));
    expect(await activeHolds(fixture)).toEqual([]);
  });

  it.each([
    { label: "within the bounded wait", at: (fixture: Fixture) => new Date(fixture.leaseExpiresAt.getTime() + 1_000) },
    { label: "with no newer run of the task", newerRun: false },
    { label: "while the old run has a recorded process", change: (fixture: Fixture) => fixture.db.update(heartbeatRuns)
      .set({ processPid: 2_000_000_061, processGroupId: 2_000_000_061 }).where(eq(heartbeatRuns.id, fixture.runId)) },
    { label: "while the old run's controller lease is live", change: (fixture: Fixture) => fixture.db.update(heartbeatRuns)
      .set({ controllerLeaseExpiresAt: new Date(Date.now() + 60 * 60_000) }).where(eq(heartbeatRuns.id, fixture.runId)) },
    { label: "while this server still executes the old run", change: async (fixture: Fixture) => {
      setNativeExecutionActive(fixture.runId, true); activeRuns.push(fixture.runId); } },
    { label: "while the task's lock is still on the old run", change: (fixture: Fixture) => fixture.db.update(issues)
      .set({ executionRunId: fixture.runId }).where(eq(issues.id, fixture.issueId)) },
  ] as Array<{ label: string; newerRun?: boolean; at?: (fixture: Fixture) => Date; change?: (fixture: Fixture) => Promise<unknown> }>)(
    "keeps the old owner and its hold $label", async ({ newerRun, at, change }) => {
      const fixture = await seedHeldSupersededOwner("SUPERSEDED-KEEP", { newerRun });
      await change?.(fixture);

      await pass(fixture, at?.(fixture) ?? afterBound(fixture));

      expect(await coordinatorOf(fixture)).toMatchObject({ phase: "observed", leaseOwner: expect.any(String) });
      expect(await activeHolds(fixture)).toHaveLength(1);
    });
});
