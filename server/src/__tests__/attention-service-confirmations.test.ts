import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "./helpers/full-database-response-capture.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  assets,
  budgetIncidents,
  budgetPolicies,
  companies,
  createDb,
  decisionQueueItems,
  decisionQueues,
  decisions,
  decisionTriage,
  documents,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issueApprovals,
  issueAttachments,
  issueDocuments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { attentionRoutes } from "../routes/attention.js";
import { attentionService } from "../services/attention.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { decisionHistoryService } from "../services/decision-history.js";
import { agentService } from "../services/agents.js";
import { ROUTABLE_BLOCKED_ROLLOUT_AT } from "../services/routable-blocked.js";

import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

describeAttentionEmbeddedPostgres("attention service: confirmations", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { seedCompany, insertIssue, pendingUserExecutionState, pendingAgentExecutionState } = h;

  it("orders exhausted runs and reads receipts through the partial index", async () => {
    const { companyId, workerId } = await seedCompany("IDX");
    const olderId = "00000000-0000-4000-8000-000000000001";
    const tiedLowId = "00000000-0000-4000-8000-000000000002";
    const tiedHighId = "00000000-0000-4000-8000-000000000003";
    const older = new Date("2026-07-09T11:00:00.000Z");
    const tied = new Date("2026-07-09T12:00:00.000Z");
    await db.insert(heartbeatRuns).values([
      { id: olderId, companyId, agentId: workerId, status: "failed", createdAt: older, updatedAt: older },
      { id: tiedLowId, companyId, agentId: workerId, status: "timed_out", createdAt: tied, updatedAt: tied },
      { id: tiedHighId, companyId, agentId: workerId, status: "failed", createdAt: tied, updatedAt: tied },
    ]);
    // Insert order sets event ids: a tie on created_at falls back to the newest receipt.
    const receipts = [
      [tiedHighId, "Bounded retry exhausted first"],
      [olderId, "Bounded retry exhausted older"],
      [tiedLowId, "Bounded retry exhausted tied low"],
      [tiedHighId, "Bounded retry exhausted tied high"],
    ] as const;
    for (const [index, [runId, message]] of receipts.entries()) {
      await db.insert(heartbeatRunEvents).values({
        companyId, agentId: workerId, runId, seq: index + 1, eventType: "lifecycle", message,
      });
    }

    const rows = await listAttentionExhaustedRuns(db, companyId);
    expect(rows.map((row) => [row.id, row.exhaustionMessage])).toEqual([
      [tiedHighId, "Bounded retry exhausted tied high"],
    ]);

    // The partial index predicate must stay implied by the query predicate;
    // otherwise the scan silently falls back to reading all company events.
    // Check a forced generic plan too: prepared statements reuse it, and only
    // literal predicates (not bound parameters) let it use a partial index.
    const query = listAttentionExhaustedRuns(db, companyId).toSQL();
    // Shared disposable databases retain statistics from earlier fixtures after
    // TRUNCATE. Plan this fixture's actual rows, including the generic plan.
    await db.$client.unsafe("ANALYZE heartbeat_run_events");
    await db.$client.unsafe("ANALYZE heartbeat_runs");
    await db.$client.unsafe("ANALYZE agents");
    const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
    const plans = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      const fresh = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${query.sql}`, query.params as never[]);
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE attention_exhausted_runs AS ${query.sql}`);
      const generic = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE attention_exhausted_runs(${query.params.map(literal).join(", ")})`,
      );
      await tx.unsafe("DEALLOCATE attention_exhausted_runs");
      return { fresh, generic };
    });
    expect(JSON.stringify(plans.fresh)).toContain("heartbeat_run_events_retry_exhausted_idx");
    expect(JSON.stringify(plans.generic)).toContain("heartbeat_run_events_retry_exhausted_idx");
  });

  it("lists the latest crashed run even when no bounded-retry event exists", async () => {
    const { companyId, workerId } = await seedCompany("CRS");
    const issueId = await insertIssue({ companyId, identifier: "CRS-1", title: "Crashed task", status: "todo" });
    const at = new Date("2026-07-09T12:00:00.000Z");
    const earlier = new Date(at.getTime() - 60_000);
    const latestRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(), companyId, agentId: workerId, invocationSource: "automation",
        status: "failed", error: "Run failed with exit code 3", errorCode: "adapter_failed",
        contextSnapshot: { issueId }, createdAt: earlier, updatedAt: earlier, finishedAt: earlier,
      },
      {
        id: latestRunId, companyId, agentId: workerId, invocationSource: "automation",
        status: "failed", error: "Run failed with exit code 3", errorCode: "adapter_failed",
        contextSnapshot: { issueId }, createdAt: at, updatedAt: at, finishedAt: at,
      },
    ]);

    const rows = await listAttentionExhaustedRuns(db, companyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: latestRunId, exhaustionMessage: null, failedAttemptCount: 2 });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const card = feed.items.find((item) => item.sourceKind === "failed_run");
    expect(card).toMatchObject({ subject: { id: latestRunId } });
    expect(card!.whyNow).toBe("Run failed; the task now has 2 failed runs and no newer run replaced it.");
    expect(card!.entryRule).toBe("latest failed/timed_out run for the issue/agent pair.");
    expect(card!.detail).toMatchObject({ kind: "failed_run", failedAttemptCount: 2 });
    expect(card!.subject.metadata?.failedAttemptCount).toBe(2);
  });

  it("keeps SQL statement text saved by older failed runs out of the attention inbox", async () => {
    const { companyId, workerId } = await seedCompany("ATQ");
    const issueId = await insertIssue({ companyId, identifier: "ATQ-1", title: "Failed with a query", status: "in_progress" });
    const failedRunId = randomUUID();
    const failedAt = new Date("2026-07-09T12:00:00.000Z");
    await db.insert(heartbeatRuns).values({
      id: failedRunId, companyId, agentId: workerId, invocationSource: "automation", status: "failed",
      errorCode: "adapter_failed",
      error: 'Usage write failed: Failed query: update "heartbeat_runs" set "usage_json" = $1\nparams: {"apiKey":"sk-secret"}',
      contextSnapshot: { issueId }, createdAt: failedAt, updatedAt: failedAt, finishedAt: failedAt,
    });
    await db.insert(heartbeatRunEvents).values({
      companyId, runId: failedRunId, agentId: workerId, seq: 1, eventType: "lifecycle",
      message: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
      createdAt: new Date("2026-07-09T12:00:01.000Z"),
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const item = feed.items.find((entry) => entry.sourceKind === "failed_run" && entry.subject.id === failedRunId);
    expect(item?.detail).toMatchObject({ failureReasonExcerpt: "Usage write failed: Database query failed" });
    expect(item?.subject.metadata?.error).toBe("Usage write failed: Database query failed");
    expect(JSON.stringify(item)).not.toMatch(/heartbeat_runs|sk-secret|params/);
  });

  it("suppresses failed-run attention after a newer run for the same issue", async () => {
    const { companyId, workerId } = await seedCompany("ATN");
    const issueId = await insertIssue({
      companyId,
      identifier: "ATN-1",
      title: "Recoverable task",
      status: "in_progress",
    });
    const failedRunId = randomUUID();
    const failedAt = new Date("2026-07-09T12:00:00.000Z");

    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId: workerId,
        invocationSource: "automation",
        status: "failed",
        error: "adapter failed",
        contextSnapshot: { issueId },
        createdAt: failedAt,
        updatedAt: failedAt,
        finishedAt: failedAt,
      },
      {
        id: randomUUID(),
        companyId,
        agentId: workerId,
        invocationSource: "automation",
        status: "succeeded",
        contextSnapshot: { issueId },
        createdAt: new Date("2026-07-09T12:01:00.000Z"),
        updatedAt: new Date("2026-07-09T12:01:00.000Z"),
        finishedAt: new Date("2026-07-09T12:01:00.000Z"),
      },
    ]);
    await db.insert(heartbeatRunEvents).values({
      companyId,
      runId: failedRunId,
      agentId: workerId,
      seq: 1,
      eventType: "lifecycle",
      message: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
      createdAt: new Date("2026-07-09T12:00:01.000Z"),
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.items.filter((item) => item.sourceKind === "failed_run")).toEqual([]);
  });

  it("hides a failed run only after a newer run of the same agent on the same issue or task", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ATK");
    const taskIssueId = await insertIssue({ companyId, identifier: "ATK-1", title: "Task-keyed", status: "in_progress" });
    const issueKeyedId = await insertIssue({ companyId, identifier: "ATK-2", title: "Issue-keyed", status: "in_progress" });
    const otherIssueId = await insertIssue({ companyId, identifier: "ATK-3", title: "Other work", status: "in_progress" });
    const failedAt = new Date("2026-07-09T12:00:00.000Z");
    const laterAt = new Date("2026-07-09T12:01:00.000Z");
    const taskKeyedFailureId = randomUUID();
    const issueKeyedFailureId = randomUUID();
    const unkeyedHiddenFailureId = randomUUID();
    const unkeyedKeptFailureId = randomUUID();
    const failureIds = [taskKeyedFailureId, issueKeyedFailureId, unkeyedHiddenFailureId, unkeyedKeptFailureId];
    const sameMillisecondRunId = randomUUID();
    const run = (id: string, agentId: string, status: string, contextSnapshot: Record<string, unknown>, at: Date) => ({
      id, companyId, agentId, invocationSource: "automation", status, contextSnapshot,
      createdAt: at, updatedAt: at, finishedAt: at, ...(status === "failed" ? { error: "adapter failed" } : {}),
    });

    await db.insert(heartbeatRuns).values([
      run(taskKeyedFailureId, workerId, "failed", { taskId: taskIssueId }, failedAt),
      run(issueKeyedFailureId, workerId, "failed", { issueId: issueKeyedId }, failedAt),
      run(unkeyedHiddenFailureId, workerId, "failed", {}, failedAt),
      run(unkeyedKeptFailureId, reviewerId, "failed", {}, failedAt),
      run(randomUUID(), workerId, "succeeded", { taskId: taskIssueId }, laterAt),
      run(randomUUID(), workerId, "succeeded", { wakeReason: "timer" }, laterAt),
      run(randomUUID(), reviewerId, "succeeded", { issueId: issueKeyedId }, laterAt),
      run(randomUUID(), reviewerId, "succeeded", { issueId: otherIssueId }, laterAt),
      run(randomUUID(), workerId, "succeeded", { issueId: otherIssueId }, laterAt),
      run(randomUUID(), workerId, "succeeded", { issueId: otherIssueId, taskId: issueKeyedId }, laterAt),
      run(randomUUID(), workerId, "succeeded", { issueId: "", taskId: issueKeyedId }, laterAt),
      run(sameMillisecondRunId, workerId, "succeeded", { issueId: issueKeyedId }, failedAt),
      run(randomUUID(), workerId, "succeeded", { issueId: issueKeyedId }, new Date("2026-07-09T11:59:00.000Z")),
    ]);
    await db.execute(sql`update heartbeat_runs set created_at = created_at + interval '400 microseconds'
      where id in (${sql.join(failureIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
    await db.execute(sql`update heartbeat_runs set created_at = created_at + interval '600 microseconds'
      where id = ${sameMillisecondRunId}::uuid`);
    await db.insert(heartbeatRunEvents).values(
      failureIds.map((runId) => ({
        companyId,
        runId,
        agentId: runId === unkeyedKeptFailureId ? reviewerId : workerId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
        createdAt: new Date("2026-07-09T12:00:01.000Z"),
      })),
    );

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.items.filter((item) => item.sourceKind === "failed_run").map((item) => item.subject.id).sort())
      .toEqual([issueKeyedFailureId, unkeyedKeptFailureId].sort());
  });

  it("keeps newer-run response size bounded despite unrelated retained history", async () => {
    const { companyId, workerId } = await seedCompany("ATW");
    const issueId = await insertIssue({ companyId, identifier: "ATW-1", title: "Exhausted task", status: "in_progress" });
    const otherIssueId = await insertIssue({ companyId, identifier: "ATW-2", title: "Other task", status: "done" });
    const failedId = randomUUID(), failedAt = new Date("2026-07-09T12:00:00.000Z");
    await db.insert(heartbeatRuns).values({
      id: failedId, companyId, agentId: workerId, status: "failed", contextSnapshot: { issueId },
      createdAt: failedAt, updatedAt: failedAt, finishedAt: failedAt,
    });
    await db.insert(heartbeatRunEvents).values({
      companyId, agentId: workerId, runId: failedId, seq: 1, eventType: "lifecycle",
      message: "Bounded retry exhausted after scheduled attempts",
    });
    for (let batch = 0; batch < 4; batch += 1) {
      await db.insert(heartbeatRuns).values(Array.from({ length: 500 }, (_, index) => ({
        id: randomUUID(), companyId, agentId: workerId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId, prompt: "x".repeat(8_000) },
        createdAt: new Date(failedAt.getTime() + batch * 500 + index + 1),
        updatedAt: failedAt, finishedAt: failedAt,
      })));
    }
    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { heartbeatRuns }, capture);
    try {
      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      expect(feed.items.filter(item => item.sourceKind === "failed_run").map(item => item.subject.id)).toEqual([failedId]);
    } finally { capture.flush(); }
    const reads = events.filter(event => event.event === "paperclip.test_db_response_capture.entry.v1"
      && event.table === "heartbeat_runs" && (event.operation === "select" || event.operation === "execute"));
    expect(reads.reduce((sum, event) => sum + Number(event.calls), 0)).toBeGreaterThan(0);
    expect(reads.reduce((sum, event) => sum + Number(event.rows), 0)).toBeLessThan(64);
    expect(reads.reduce((sum, event) => sum + Number(event.responseValueBytes), 0)).toBeLessThan(4096);
    expect(reads.filter(event => event.operation === "execute")
      .reduce((sum, event) => sum + Number(event.calls), 0)).toBeGreaterThan(0);
    const [remaining] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, companyId));
    expect(remaining?.count).toBe(2001);
  });

  it("reads keyless history once per agent despite thousands of failures", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ATB");
    const failedAt = new Date("2026-07-09T12:00:00.000Z");
    const laterAt = new Date("2026-07-09T12:01:00.000Z");
    const hiddenIds = Array.from({ length: 16_390 }, () => randomUUID());
    const keptIds = Array.from({ length: 10 }, () => randomUUID());
    const failure = (id: string, agentId: string) => ({
      id, companyId, agentId, invocationSource: "automation", status: "failed", error: "adapter failed",
      contextSnapshot: {}, createdAt: failedAt, updatedAt: failedAt, finishedAt: failedAt,
    });
    const failures = hiddenIds.map((id) => failure(id, workerId));
    keptIds.forEach((id, index) => failures.splice(index * 1_700, 0, failure(id, reviewerId)));
    for (let start = 0; start < failures.length; start += 1_000) {
      const chunk = failures.slice(start, start + 1_000);
      await db.insert(heartbeatRuns).values(chunk);
      await db.insert(heartbeatRunEvents).values(chunk.map((run) => ({
        companyId, runId: run.id, agentId: run.agentId, seq: 1, eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
        createdAt: new Date("2026-07-09T12:00:01.000Z"),
      })));
    }
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId, agentId: workerId, invocationSource: "automation", status: "succeeded",
      contextSnapshot: { wakeReason: "timer" }, createdAt: laterAt, updatedAt: laterAt, finishedAt: laterAt,
    });

    // Bulk-loaded fixtures need planner statistics before exercising production queries.
    await db.execute(sql`ANALYZE heartbeat_runs, heartbeat_run_events`);

    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(db, { heartbeatRuns }, capture);
    try {
      const feed = await attentionService(db).list(companyId, {
        includeDismissed: true, all: true, allowUnscopedAll: true,
      });
      const failedRunCards = feed.items.filter((item) => item.sourceKind === "failed_run");
      expect(failedRunCards).toHaveLength(1);
      expect(keptIds).toContain(failedRunCards[0]!.subject.id);
    } finally { capture.flush(); }
    const reads = events.filter(event => event.event === "paperclip.test_db_response_capture.entry.v1"
      && event.table === "heartbeat_runs" && (event.operation === "select" || event.operation === "execute"));
    expect(reads.reduce((sum, event) => sum + Number(event.calls), 0)).toBeGreaterThan(0);
    expect(reads.reduce((sum, event) => sum + Number(event.calls), 0)).toBeLessThan(4);
  }, 180_000);

  it("checks more failed runs for a newer run than one statement can bind", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ATQ");
    const issueId = await insertIssue({ companyId, identifier: "ATQ-1", title: "Keyed retained failures", status: "in_progress" });
    const failedAt = new Date("2026-07-09T12:00:00.000Z");
    const laterAt = new Date("2026-07-09T12:01:00.000Z");
    const hiddenIds = Array.from({ length: 16_390 }, () => randomUUID());
    const keptIds = Array.from({ length: 10 }, () => randomUUID());
    const failure = (id: string, agentId: string) => ({
      id, companyId, agentId, invocationSource: "automation", status: "failed", error: "adapter failed",
      contextSnapshot: { issueId }, createdAt: failedAt, updatedAt: failedAt, finishedAt: failedAt,
    });
    const failures = hiddenIds.map((id) => failure(id, workerId));
    keptIds.forEach((id, index) => failures.splice(index * 1_700, 0, failure(id, reviewerId)));
    for (let start = 0; start < failures.length; start += 1_000) {
      const chunk = failures.slice(start, start + 1_000);
      await db.insert(heartbeatRuns).values(chunk);
      await db.insert(heartbeatRunEvents).values(chunk.map((run) => ({
        companyId, runId: run.id, agentId: run.agentId, seq: 1, eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
        createdAt: new Date("2026-07-09T12:00:01.000Z"),
      })));
    }
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId, agentId: workerId, invocationSource: "automation", status: "succeeded",
      contextSnapshot: { issueId }, createdAt: laterAt, updatedAt: laterAt, finishedAt: laterAt,
    });

    // Do not race autovacuum to collect statistics for the 16,400 new rows.
    await db.execute(sql`ANALYZE heartbeat_runs, heartbeat_run_events`);

    const feed = await attentionService(db).list(companyId, {
      includeDismissed: true, all: true, allowUnscopedAll: true,
    });
    const failedRunCards = feed.items.filter(item => item.sourceKind === "failed_run");
    expect(failedRunCards).toHaveLength(1);
    expect(keptIds).toContain(failedRunCards[0]!.subject.id);
  }, 180_000);

