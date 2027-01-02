import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService, startTaskDrain, stopTaskDrain } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres task drain exemption tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// An operator drains everything except the agent doing the maintenance, so
// that agent can still answer the person while every other agent is held.
describeEmbeddedPostgres("task drain with exempt agents", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-task-drain-exemption-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: "board-user", name: "Drain fixture operator",
      email: "drain-operator@example.test", createdAt: new Date(), updatedAt: new Date() });
  }, 60_000);

  afterEach(async () => {
    stopTaskDrain();
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user",
      membershipRole: "operator", status: "active" });
    return companyId;
  }

  async function seedAgentWithIssue(companyId: string, name: string,
    opts: { script?: string; lastHeartbeatAt?: Date } = {}) {
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", opts.script ?? "process.exit(0)"] },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true } },
      permissions: {},
      lastHeartbeatAt: opts.lastHeartbeatAt ?? null,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: `Work for ${name}`,
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      responsibleUserId: "board-user",
    });
    return { companyId, agentId, issueId };
  }

  async function commentAndWake(heartbeat: ReturnType<typeof heartbeatService>,
    target: { companyId: string; agentId: string; issueId: string }) {
    const commentId = randomUUID();
    await db.insert(issueComments).values({ id: commentId, companyId: target.companyId, issueId: target.issueId,
      authorUserId: "board-user", body: "Are you still there?" });
    return heartbeat.wakeup(target.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: target.issueId, commentId },
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      contextSnapshot: { issueId: target.issueId, commentId, wakeCommentId: commentId,
        wakeReason: "issue_commented", source: "issue.comment" },
    });
  }

  // The stub agent neither replies nor moves its task, so Paperclip follows a
  // finished comment wake with a disposition-repair wake. These tests are
  // about the comment wake itself.
  async function commentWakeRunsFor(agentId: string) {
    const rows = await db.select({ status: heartbeatRuns.status, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    return rows.filter(row => (row.contextSnapshot as { wakeReason?: string } | null)?.wakeReason === "issue_commented")
      .map(row => row.status);
  }

  async function runsFor(agentId: string) {
    return db.select({ status: heartbeatRuns.status, invocationSource: heartbeatRuns.invocationSource })
      .from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
  }

  it("wakes an exempt agent on a comment at once and keeps another agent's comment wake queued until resume", async () => {
    const companyId = await seedCompany();
    const exempt = await seedAgentWithIssue(companyId, "Investigator");
    const held = await seedAgentWithIssue(companyId, "Other worker");
    startTaskDrain({ exemptAgentIds: [exempt.agentId] });
    const heartbeat = heartbeatService(db);

    await commentAndWake(heartbeat, exempt);
    await commentAndWake(heartbeat, held);
    await heartbeat.drainActiveRunExecutions();

    expect(await commentWakeRunsFor(exempt.agentId)).toEqual(["succeeded"]);
    expect(await runsFor(held.agentId)).toEqual([{ status: "queued", invocationSource: "automation" }]);

    stopTaskDrain();
    await heartbeat.resumeQueuedRunsAfterDrain();
    await heartbeat.drainActiveRunExecutions();
    expect(await commentWakeRunsFor(held.agentId)).toEqual(["succeeded"]);
  }, 30_000);

  it("starts timer heartbeats only for exempt agents while the drain is on", async () => {
    const companyId = await seedCompany();
    const longAgo = new Date(Date.now() - 10 * 60_000);
    const exempt = await seedAgentWithIssue(companyId, "Investigator", { lastHeartbeatAt: longAgo });
    const held = await seedAgentWithIssue(companyId, "Other worker", { lastHeartbeatAt: longAgo });
    startTaskDrain({ exemptAgentIds: [exempt.agentId] });
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.tickAgentTimers(new Date());
    await heartbeat.drainActiveRunExecutions();

    expect(result.enqueued).toBe(1);
    expect(await runsFor(exempt.agentId)).toEqual([{ status: "succeeded", invocationSource: "timer" }]);
    expect(await runsFor(held.agentId)).toEqual([]);
  }, 30_000);

  it("keeps a reviewer's quota monitor due, and wakes the reviewer, when only the reviewer is exempt", async () => {
    const companyId = await seedCompany();
    const worker = await seedAgentWithIssue(companyId, "Worker");
    const reviewer = await seedAgentWithIssue(companyId, "Reviewer");
    const nextCheckAt = new Date(Date.now() + 60 * 60_000);
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId: reviewer.agentId, status: "failed", errorCode: "provider_quota",
      finishedAt: new Date(), contextSnapshot: { issueId: worker.issueId },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    const monitorFor = (serviceName: string) => ({ monitor: {
      nextCheckAt: nextCheckAt.toISOString(), scheduledBy: "assignee", serviceName, externalRef: sourceRunId } });
    await db.update(issues).set({
      status: "in_review",
      monitorNextCheckAt: nextCheckAt,
      executionPolicy: monitorFor(PROVIDER_QUOTA_MONITOR_SERVICE_NAME),
      executionState: {
        status: "pending",
        currentStageId: randomUUID(),
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewer.agentId, userId: null },
        returnAssignee: { type: "agent", agentId: worker.agentId, userId: null },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, worker.issueId));
    const heartbeat = heartbeatService(db);
    const dueAt = new Date(nextCheckAt.getTime() + 1_000);
    const retries = () => db.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, sourceRunId));

    startTaskDrain({ exemptAgentIds: [worker.agentId] });
    expect(await heartbeat.nextIssueMonitorAt()).toBeNull();
    await heartbeat.tickTimers(dueAt);
    expect(await retries()).toEqual([]);

    // A monitor of any other service wakes the assignee.
    await db.update(issues).set({ executionPolicy: monitorFor("github") }).where(eq(issues.id, worker.issueId));
    expect(await heartbeat.nextIssueMonitorAt()).toBe(nextCheckAt.getTime());
    await db.update(issues).set({ executionPolicy: monitorFor(PROVIDER_QUOTA_MONITOR_SERVICE_NAME) })
      .where(eq(issues.id, worker.issueId));
    stopTaskDrain();

    startTaskDrain({ exemptAgentIds: [reviewer.agentId] });
    expect(await heartbeat.nextIssueMonitorAt()).toBe(nextCheckAt.getTime());
    await heartbeat.tickTimers(dueAt);
    expect(await retries()).toEqual([{ agentId: reviewer.agentId }]);
  }, 30_000);

  it("reports the exempt agents and leaves their live runs out of the drain's run count", async () => {
    const companyId = await seedCompany();
    // The run stays live until the test writes the release file, so no real-clock sleep is needed.
    const releaseFile = path.join(tmpdir(), `drain-exemption-release-${randomUUID()}`);
    const exempt = await seedAgentWithIssue(companyId, "Investigator", {
      script: `const fs = require("node:fs"); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(releaseFile)})) { clearInterval(t); process.exit(0); } }, 20);`,
    });
    startTaskDrain({ exemptAgentIds: [exempt.agentId] });
    const heartbeat = heartbeatService(db);

    try {
      await commentAndWake(heartbeat, exempt);
      await expect.poll(async () => (await runsFor(exempt.agentId))[0]?.status, { timeout: 10_000 }).toBe("running");

      expect(heartbeat.getTaskDrainStatus()).toMatchObject({
        draining: true,
        exemptAgentIds: [exempt.agentId],
        activeRuns: 0,
        exemptActiveRuns: 1,
      });
    } finally {
      // Release the child even when an assertion fails, so teardown never waits on it.
      writeFileSync(releaseFile, "");
      await heartbeat.drainActiveRunExecutions();
      rmSync(releaseFile, { force: true });
    }
    expect(heartbeat.getTaskDrainStatus()).toMatchObject({ activeRuns: 0, exemptActiveRuns: 0 });
  }, 30_000);

  it("holds every agent when the drain names no exempt agents", async () => {
    const companyId = await seedCompany();
    const held = await seedAgentWithIssue(companyId, "Other worker");
    startTaskDrain({});
    const heartbeat = heartbeatService(db);

    await commentAndWake(heartbeat, held);
    await heartbeat.drainActiveRunExecutions();

    expect(await runsFor(held.agentId)).toEqual([{ status: "queued", invocationSource: "automation" }]);
    expect(heartbeat.getTaskDrainStatus()).toMatchObject({ draining: true, exemptAgentIds: [] });
  }, 30_000);
});
