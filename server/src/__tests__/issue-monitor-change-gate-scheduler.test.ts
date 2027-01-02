import { eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import type { MonitorTargetFingerprint } from "@paperclipai/shared";
import { activityLog, agentWakeupRequests, heartbeatRuns, issues } from "@paperclipai/db";
import {
  describeIssueMonitorDatabase,
  useIssueMonitorSchedulerDatabase,
  type IssueMonitorTestDb,
} from "./helpers/issue-monitor-scheduler-fixture.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { MAX_MONITOR_CONSECUTIVE_SKIPS, MONITOR_DIRECT_TARGET_READ_MS, monitorTargetKey } from "../services/heartbeat/issue-monitor-change-gate.ts";
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from "../services/issue-execution-policy.ts";

vi.mock("../services/company-skills.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/company-skills.js")>();
  return { ...actual, companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
    const service = actual.companySkillService(...args);
    return { ...service, withRuntimeSkillEntries: async <T>(_companyId: string,
      options: Parameters<typeof service.withRuntimeSkillEntries>[1],
      consume: (entries: Awaited<ReturnType<typeof service.listRuntimeSkillEntries>>) => T | Promise<T>) => {
      await options.selectVersions?.([]);
      return consume([]);
    } };
  } };
});

describeIssueMonitorDatabase("issue monitor change gate", () => {
  const fixture = useIssueMonitorSchedulerDatabase();
  const { seedFixture } = fixture;
  let db!: IssueMonitorTestDb;
  beforeAll(() => {
    db = fixture.db;
  });

  const target = { forge: "github", repo: "acme/app", pr: 7 } as const;
  const fingerprint: MonitorTargetFingerprint = { head: "h1", state: "open", ci: "pending", reviews: 1, base: "b1" };
  const tickAt = new Date("2026-04-11T12:31:00.000Z");

  function provider(result: () => Promise<MonitorTargetFingerprint>) {
    return { fingerprint: vi.fn(result) };
  }

  async function seedGatedFixture(monitorState: Record<string, unknown> = {}) {
    return seedFixture({
      monitorAttemptCount: 1,
      monitor: { targets: [target] },
      monitorState: {
        scheduledAt: "2026-04-11T12:00:00.000Z",
        lastTriggeredAt: "2026-04-11T11:00:00.000Z",
        changeSnapshot: { [monitorTargetKey(target)]: fingerprint },
        ...monitorState,
      },
    });
  }

  async function monitorActivity(issueId: string) {
    return db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
  }

  it("skips an unchanged target without a run or an attempt and backs off the next check", async () => {
    const { issueId } = await seedGatedFixture();
    const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => fingerprint) });

    const result = await heartbeat.tickIssueMonitors(tickAt);

    expect(result).toMatchObject({ triggered: 0, skipped: 1 });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    const nextCheckAt = "2026-04-11T13:31:00.000Z";
    expect(issue).toMatchObject({ monitorAttemptCount: 1, monitorWakeRequestedAt: null });
    expect(issue.monitorNextCheckAt?.toISOString()).toBe(nextCheckAt);
    expect(normalizeIssueExecutionPolicy(issue.executionPolicy)?.monitor).toMatchObject({ nextCheckAt, targets: [target] });
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "scheduled", nextCheckAt, attemptCount: 1, skipCount: 1,
      changeSnapshot: { [monitorTargetKey(target)]: fingerprint },
    });
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    const activity = await monitorActivity(issueId);
    expect(activity.map(row => row.action)).toEqual(["issue.monitor_skipped_unchanged"]);
    expect(activity[0]!.details).toMatchObject({ reason: "unchanged", nextCheckAt: "2026-04-11T12:30:00.000Z",
      rescheduledAt: nextCheckAt, attemptCount: 1, skipCount: 1, source: "scheduled" });
  });

  it("wakes the agent once the skip limit is reached and resets the count", async () => {
    const { issueId } = await seedGatedFixture({ skipCount: MAX_MONITOR_CONSECUTIVE_SKIPS });
    const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => fingerprint) });

    expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorAttemptCount).toBe(2);
    expect(parseIssueExecutionState(issue.executionState)?.monitor?.skipCount ?? 0).toBe(0);
    const activity = await monitorActivity(issueId);
    expect(activity.find(row => row.action === "issue.monitor_triggered")?.details).toMatchObject({ changeGate: "skip_limit" });
  });

  it("wakes the agent when every target is merged", async () => {
    const merged = { ...fingerprint, state: "merged" as const };
    const { issueId } = await seedGatedFixture({ changeSnapshot: { [monitorTargetKey(target)]: merged } });
    const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => merged) });

    expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

    const activity = await monitorActivity(issueId);
    expect(activity.find(row => row.action === "issue.monitor_triggered")?.details).toMatchObject({ changeGate: "targets_closed" });
  });

  it("stores the fresh snapshot when a changed target wakes the agent", async () => {
    const { issueId } = await seedGatedFixture();
    const changed = { ...fingerprint, head: "h2" };
    const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => changed) });

    expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorAttemptCount).toBe(2);
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "triggered", changeSnapshot: { [monitorTargetKey(target)]: changed },
    });
    const activity = await monitorActivity(issueId);
    expect(activity.find(row => row.action === "issue.monitor_triggered")?.details).toMatchObject({ changeGate: "head_changed" });
  });

  it("wakes the agent when a forge call fails", async () => {
    const { issueId, agentId } = await seedGatedFixture();
    const heartbeat = heartbeatService(db, {
      monitorFingerprintProvider: provider(async () => { throw new Error("GitHub returned HTTP 502"); }),
    });

    expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorAttemptCount).toBe(2);
    expect(parseIssueExecutionState(issue.executionState)?.monitor?.changeSnapshot)
      .toEqual({ [monitorTargetKey(target)]: fingerprint });
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(wakes.map(wake => wake.reason)).toEqual(["issue_monitor_due"]);
    const activity = await monitorActivity(issueId);
    expect(activity.find(row => row.action === "issue.monitor_triggered")?.details)
      .toMatchObject({ changeGate: "forge_error: GitHub returned HTTP 502" });
  });

  it("does not gate a human check-now request", async () => {
    const { issueId } = await seedGatedFixture();
    const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(async () => fingerprint) });

    expect(await heartbeat.triggerIssueMonitor(issueId, { now: tickAt, actorType: "user", actorId: "local-board" }))
      .toMatchObject({ outcome: "triggered" });
  });

  it("wakes the agent from a human check-now request when the forge does not answer in time", async () => {
    const { issueId } = await seedGatedFixture();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(ms => realTimeout(ms === MONITOR_DIRECT_TARGET_READ_MS ? 10 : ms));
    try {
      const heartbeat = heartbeatService(db, { monitorFingerprintProvider: provider(() => new Promise(() => {})) });

      expect(await heartbeat.triggerIssueMonitor(issueId, { now: tickAt, actorType: "user", actorId: "local-board" }))
        .toMatchObject({ outcome: "triggered" });
    } finally {
      timeout.mockRestore();
    }
  });

  it("dispatches a monitor without targets as before, without reading any forge", async () => {
    const { issueId } = await seedFixture();
    const fingerprintProvider = provider(async () => fingerprint);
    const heartbeat = heartbeatService(db, { monitorFingerprintProvider: fingerprintProvider });

    expect(await heartbeat.tickIssueMonitors(tickAt)).toMatchObject({ triggered: 1, skipped: 0 });

    expect(fingerprintProvider.fingerprint).not.toHaveBeenCalled();
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(parseIssueExecutionState(issue.executionState)?.monitor).not.toHaveProperty("changeSnapshot");
  });
});
