import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { dashboardService, getUtcMonthStart } from "../services/dashboard.ts";
import { selectDashboardRunIds } from "../services/dashboard-run-selection.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres dashboard service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function utcDay(offsetDays: number): Date {
  const now = new Date();
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, 12);
  return new Date(day);
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

describe("getUtcMonthStart", () => {
  it("anchors the monthly spend window to UTC month boundaries", () => {
    expect(getUtcMonthStart(new Date("2026-03-31T20:30:00.000-05:00")).toISOString()).toBe(
      "2026-04-01T00:00:00.000Z",
    );
    expect(getUtcMonthStart(new Date("2026-04-01T00:30:00.000+14:00")).toISOString()).toBe(
      "2026-03-01T00:00:00.000Z",
    );
  });
});

describeEmbeddedPostgres("dashboard service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-dashboard-service-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("selects distinct task cards before limiting and keeps taskless runs separate", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const repeatedIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const activeRunId = randomUUID();
    const otherTaskRunId = randomUUID();
    const tasklessRunId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Dashboard cards", issuePrefix: "CARDS" },
      { id: otherCompanyId, name: "Other company", issuePrefix: "OTHER" },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 6 }, (_, index) => ({
        id: randomUUID(), companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: repeatedIssueId },
        createdAt: new Date(`2026-04-10T10:0${index}:00.000Z`),
      })),
      { id: activeRunId, companyId, agentId, status: "running", contextSnapshot: { issueId: repeatedIssueId }, createdAt: new Date("2026-04-10T08:00:00.000Z") },
      { id: otherTaskRunId, companyId, agentId, status: "succeeded", contextSnapshot: { issueId: otherIssueId }, createdAt: new Date("2026-04-10T09:04:00.000Z") },
      { id: tasklessRunId, companyId, agentId, status: "succeeded", createdAt: new Date("2026-04-10T09:03:00.000Z") },
      { id: randomUUID(), companyId: otherCompanyId, agentId: otherAgentId, status: "running", contextSnapshot: { issueId: otherIssueId }, createdAt: new Date("2026-04-10T11:00:00.000Z") },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 3)).toEqual([
      activeRunId, otherTaskRunId, tasklessRunId,
    ]);
  });

  it("collapses task cards on native issue id before context issue or task id", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const nativeIssueId = randomUUID();
    const staleContextIssueId = randomUUID();
    const taskId = randomUUID();
    const otherIssueId = randomUUID();
    const activeNativeRunId = randomUUID();
    const newerNativeRunId = randomUUID();
    const newerTaskRunId = randomUUID();
    const olderTaskRunId = randomUUID();
    const otherIssueRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Native cards", issuePrefix: "NAT" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: activeNativeRunId, companyId, agentId, status: "running", nativeIssueId,
        contextSnapshot: { taskId: randomUUID() },
        createdAt: new Date("2026-04-10T08:00:00.000Z"),
      },
      {
        // Sorts ahead of the distinct issue. Without nativeIssueId this occupies a slot.
        id: newerNativeRunId, companyId, agentId, status: "succeeded", nativeIssueId,
        contextSnapshot: { issueId: staleContextIssueId },
        createdAt: new Date("2026-04-10T09:40:00.000Z"),
      },
      {
        // Sorts ahead of the older run for the same task. Without taskId both are kept.
        id: newerTaskRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { taskId },
        createdAt: new Date("2026-04-10T09:35:00.000Z"),
      },
      {
        id: olderTaskRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { taskId },
        createdAt: new Date("2026-04-10T09:20:00.000Z"),
      },
      {
        id: otherIssueRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date("2026-04-10T09:10:00.000Z"),
      },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 3)).toEqual([
      activeNativeRunId, newerTaskRunId, otherIssueRunId,
    ]);
  });

  it("collapses task cards on the bound issue id before context ids", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const boundIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const boundRunId = randomUUID();
    const contextRunId = randomUUID();
    const otherIssueRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Bound cards", issuePrefix: "BND" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({ id: boundIssueId, companyId, title: "Bound task" });
    await db.insert(heartbeatRuns).values([
      {
        // Bound to the issue, with a stale context id. Without issueId this occupies two slots.
        id: boundRunId, companyId, agentId, status: "succeeded", scopeKind: "issue", issueId: boundIssueId,
        contextSnapshot: { issueId: randomUUID() },
        createdAt: new Date("2026-04-10T09:40:00.000Z"),
      },
      {
        id: contextRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: boundIssueId },
        createdAt: new Date("2026-04-10T09:30:00.000Z"),
      },
      {
        id: otherIssueRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date("2026-04-10T09:10:00.000Z"),
      },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 2)).toEqual([boundRunId, otherIssueRunId]);
  });

  it("aggregates the full 14-day run activity window without recent-run truncation", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const today = utcDay(0);
    const weekAgo = utcDay(-7);

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other",
        issuePrefix: `T${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "running",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "OtherAgent",
        role: "engineer",
        status: "running",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 105 }, () => ({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: today,
      })),
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "timed_out",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "cancelled",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId: otherCompanyId,
        agentId: otherAgentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: weekAgo,
      },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    expect(summary.runActivity).toHaveLength(14);
    const todayBucket = summary.runActivity.find((bucket) => bucket.date === utcDateKey(today));
    const weekAgoBucket = summary.runActivity.find((bucket) => bucket.date === utcDateKey(weekAgo));

    expect(todayBucket).toMatchObject({
      succeeded: 105,
      failed: 0,
      recovered: 0,
      other: 0,
      total: 105,
      failedByErrorCode: {},
    });
    expect(weekAgoBucket).toMatchObject({
      succeeded: 0,
      failed: 2,
      recovered: 0,
      other: 1,
      total: 3,
      // failed + timed_out with no error code both bucket under "unknown"
      failedByErrorCode: { unknown: 2 },
    });
  });

  it("separates recovered restart kills from true failures and breaks failures down by error code", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-2);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const base = {
      companyId,
      agentId,
      invocationSource: "assignment",
      createdAt: day,
    };

    // Direct recovery: a process-loss kill whose retry succeeded.
    const original = randomUUID();
    const retry = randomUUID();
    // Chained recovery: kill -> failed retry -> succeeded retry (both kills recovered).
    const chainedOriginal = randomUUID();
    const chainedRetry = randomUUID();
    const chainedRetrySuccess = randomUUID();
    // A genuine, unrecovered failure that should remain in the failed count.
    const trueFailure = randomUUID();

    await db.insert(heartbeatRuns).values([
      { ...base, id: original, status: "failed", errorCode: "process_lost" },
      { ...base, id: retry, status: "succeeded", retryOfRunId: original },
      { ...base, id: chainedOriginal, status: "failed", errorCode: "process_lost" },
      { ...base, id: chainedRetry, status: "failed", errorCode: "process_lost", retryOfRunId: chainedOriginal },
      { ...base, id: chainedRetrySuccess, status: "succeeded", retryOfRunId: chainedRetry },
      { ...base, id: trueFailure, status: "failed", errorCode: "provider_quota" },
    ]);

    const summary = await dashboardService(db).summary(companyId);
    const bucket = summary.runActivity.find((b) => b.date === utcDateKey(day));

    expect(bucket).toMatchObject({
      succeeded: 2,
      // original + chainedOriginal + chainedRetry all recovered via a later success
      recovered: 3,
      failed: 1,
      other: 0,
      total: 6,
      failedByErrorCode: { provider_quota: 1 },
    });
    // process_lost kills that recovered must not leak into the failed breakdown.
    expect(bucket?.failedByErrorCode.process_lost).toBeUndefined();
  });

  it("counts a recovered shutdown interrupt toward recovered, not other", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-1);
    const shutdown = randomUUID();
    const shutdownRetry = randomUUID();
    const stranded = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const base = {
      companyId,
      agentId,
      invocationSource: "assignment" as const,
      createdAt: day,
    };
    await db.insert(heartbeatRuns).values([
      { ...base, id: shutdown, status: "interrupted", errorCode: "server_shutdown_interrupted" },
      { ...base, id: shutdownRetry, status: "succeeded", retryOfRunId: shutdown },
      { ...base, id: stranded, status: "interrupted", errorCode: "server_shutdown_interrupted" },
    ]);

    const summary = await dashboardService(db).summary(companyId);
    const bucket = summary.runActivity.find((entry) => entry.date === utcDateKey(day));
    expect(bucket).toMatchObject({
      succeeded: 1,
      recovered: 1,
      failed: 0,
      other: 1,
      total: 3,
      failedByErrorCode: {},
    });
  });

  async function seedAuthAlertCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  // Sequential timestamps; higher index = more recent.
  function minuteAt(index: number): Date {
    const base = Date.UTC(2026, 3, 20, 12, 0, 0);
    return new Date(base + index * 60_000);
  }

  it("flags a systemic auth outage as consecutive auth failures", async () => {
    const { companyId, agentId } = await seedAuthAlertCompany();
    const base = { companyId, agentId, invocationSource: "assignment" };

    await db.insert(heartbeatRuns).values([
      // Older healthy runs, then the credential breaks and every run fails on auth.
      { ...base, id: randomUUID(), status: "succeeded", createdAt: minuteAt(0) },
      { ...base, id: randomUUID(), status: "succeeded", createdAt: minuteAt(1) },
      { ...base, id: randomUUID(), status: "failed", errorCode: "auth_required", createdAt: minuteAt(2) },
      { ...base, id: randomUUID(), status: "failed", errorCode: "acpx_auth_required", createdAt: minuteAt(3) },
      { ...base, id: randomUUID(), status: "timed_out", errorCode: "auth_required", createdAt: minuteAt(4) },
      { ...base, id: randomUUID(), status: "failed", errorCode: "github_token_unavailable", createdAt: minuteAt(5) },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    expect(summary.authFailureAlert).toMatchObject({
      consecutiveFailures: 4,
      threshold: 3,
      triggered: true,
      errorCode: "github_token_unavailable",
    });
    expect(summary.authFailureAlert.latestFailureAt).toBe(minuteAt(5).toISOString());
  });

  it("does not flag when a later success or non-auth failure breaks the auth streak", async () => {
    const { companyId, agentId } = await seedAuthAlertCompany();
    const base = { companyId, agentId, invocationSource: "assignment" };

    await db.insert(heartbeatRuns).values([
      { ...base, id: randomUUID(), status: "failed", errorCode: "auth_required", createdAt: minuteAt(0) },
      { ...base, id: randomUUID(), status: "failed", errorCode: "auth_required", createdAt: minuteAt(1) },
      // Most recent run succeeded — the company recovered, so the streak is zero.
      { ...base, id: randomUUID(), status: "succeeded", createdAt: minuteAt(2) },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    expect(summary.authFailureAlert).toMatchObject({
      consecutiveFailures: 0,
      triggered: false,
      latestFailureAt: null,
      errorCode: null,
    });
  });

  it("does not count non-auth failures toward the auth streak", async () => {
    const { companyId, agentId } = await seedAuthAlertCompany();
    const base = { companyId, agentId, invocationSource: "assignment" };

    await db.insert(heartbeatRuns).values([
      { ...base, id: randomUUID(), status: "failed", errorCode: "auth_required", createdAt: minuteAt(0) },
      // Inactivity-monitor pollution is a failure but not an auth failure: it
      // breaks the streak so ordinary noise never trips the credential alert.
      { ...base, id: randomUUID(), status: "failed", errorCode: "claude_output_inactivity_monitor", createdAt: minuteAt(1) },
      { ...base, id: randomUUID(), status: "failed", errorCode: "auth_required", createdAt: minuteAt(2) },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    expect(summary.authFailureAlert).toMatchObject({
      consecutiveFailures: 1,
      triggered: false,
      errorCode: "auth_required",
    });
  });
});
