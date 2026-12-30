import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { readChatControlRecoveryStop } from "./chat-control-recovery-stop.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("readChatControlRecoveryStop corrupted native ancestor handling", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("chat-control-recovery-stop-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedBase() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueAId = randomUUID();
    const issueBId = randomUUID();
    const suffix = companyId.slice(0, 6).toUpperCase();

    await db.insert(companies).values({
      id: companyId,
      name: `Recovery Stop Co ${suffix}`,
      issuePrefix: `R${suffix}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Recovery Agent",
      role: "engineer",
      adapterType: "process",
      status: "idle",
    });
    await db.insert(issues).values([
      {
        id: issueAId,
        companyId,
        title: "Primary Issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: `R${suffix}-1`,
      },
      {
        id: issueBId,
        companyId,
        title: "Other Issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 2,
        identifier: `R${suffix}-2`,
      },
    ]);
    return { companyId, agentId, issueAId, issueBId };
  }

  it("returns clear when a historical ancestor has authoritative nativeIssueId matching scope despite mismatched contextSnapshot.issueId", async () => {
    const { companyId, agentId, issueAId, issueBId } = await seedBase();
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    const ancestorWakeId = randomUUID();
    const ancestorRunId = randomUUID();
    const queuedWakeId = randomUUID();
    const queuedRunId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: ancestorWakeId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: issueAId },
      status: "completed",
      requestedByActorType: "user",
      requestedByActorId: "user-1",
      runId: ancestorRunId,
      requestedAt: t0,
    });
    await db.insert(heartbeatRuns).values({
      id: ancestorRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      wakeupRequestId: ancestorWakeId,
      nativeIssueId: issueAId,
      contextSnapshot: { issueId: issueBId, taskId: issueBId },
      createdAt: t0,
      updatedAt: t0,
      finishedAt: t0,
    });

    await db.insert(agentWakeupRequests).values({
      id: queuedWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: issueAId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId: queuedRunId,
      requestedAt: t1,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeId,
      nativeIssueId: null,
      contextSnapshot: {
        issueId: issueAId,
        taskId: issueAId,
        wakeReason: "issue_continuation_needed",
      },
      createdAt: t1,
      updatedAt: t1,
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId,
      issueId: issueAId,
      agentId,
      sourceRunId: queuedRunId,
    });
    expect(result).toEqual({ kind: "clear" });
  });

  it("still returns unresolved when the claimed run itself (depth 0) has a mismatched contextSnapshot.issueId", async () => {
    const { companyId, agentId, issueAId, issueBId } = await seedBase();
    const wakeId = randomUUID();
    const runId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: issueAId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: wakeId,
      nativeIssueId: issueAId,
      contextSnapshot: { issueId: issueBId, taskId: issueBId },
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId,
      issueId: issueAId,
      agentId,
      sourceRunId: runId,
    });
    expect(result).toEqual({ kind: "unresolved" });
  });

  it("still returns unresolved when a historical ancestor has a different nativeIssueId", async () => {
    const { companyId, agentId, issueAId, issueBId } = await seedBase();
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    const ancestorRunId = randomUUID();
    const queuedWakeId = randomUUID();
    const queuedRunId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: ancestorRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      nativeIssueId: issueBId,
      contextSnapshot: { issueId: issueAId, taskId: issueAId },
      createdAt: t0,
      updatedAt: t0,
      finishedAt: t0,
    });
    await db.insert(agentWakeupRequests).values({
      id: queuedWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: issueAId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId: queuedRunId,
      requestedAt: t1,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeId,
      retryOfRunId: ancestorRunId,
      contextSnapshot: { issueId: issueAId, taskId: issueAId },
      createdAt: t1,
      updatedAt: t1,
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId,
      issueId: issueAId,
      agentId,
      sourceRunId: queuedRunId,
    });
    expect(result).toEqual({ kind: "unresolved" });
  });
});
