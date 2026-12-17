import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  approvals,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
} from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { scheduledProviderWaits } from "../services/attention-provider-limits.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { listFailedRunsWithNewerRun } from "../services/attention-source-eligibility.js";
import { loadAttentionSourceLanes } from "../services/attention-source-lanes.js";
import {
  createFullDatabaseResponseCapture,
  installDatabaseResponseCapture,
} from "./helpers/full-database-response-capture.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

describeAttentionEmbeddedPostgres("attention service: failed runs", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { seedCompany, insertIssue } = h;

  it("orders exhausted runs and reads receipts through the partial index", async () => {
    const { companyId, workerId } = await seedCompany("IDX");
    const [olderId, tiedLowId, tiedHighId] = Array.from({ length: 3 }, () => randomUUID());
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
      [tiedLowId, "Bounded retry exhausted tied low"],
      [olderId, "Bounded retry exhausted older"],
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

    // Compact summary reads must omit `heartbeat_run_events.message` from the
    // `latest_exhaustion` projection so Postgres can use an Index-Only Scan, and
    // must keep status/scope predicates as SQL literals rather than bound params.
    const compactSql = listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    }).toSQL();
    expect(compactSql.sql).not.toMatch(/select distinct on \([^)]+\)[^]*?"heartbeat_run_events"\."message"\s+from/i);
    expect(compactSql.params).not.toContain("failed");
    expect(compactSql.params).not.toContain("timed_out");
    expect(compactSql.params).not.toContain("terminated");
    expect(compactSql.params).not.toContain("done");
    expect(compactSql.params).not.toContain("cancelled");
    expect(compactSql.params).not.toContain("chat");

    // `scheduledProviderWaits` must use literal retry status predicates so
    // `force_generic_plan` probes `heartbeat_runs_company_live_ctx_issue_idx`
    // instead of scanning all historical company runs.
    const noiseRuns = Array.from({ length: 120 }, (_, i) => ({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      status: "succeeded",
      createdAt: new Date(older.getTime() + i * 1000),
      updatedAt: new Date(older.getTime() + i * 1000),
    }));
    await db.insert(heartbeatRuns).values(noiseRuns);
    const issueId = await insertIssue({ companyId, identifier: "IDX-W1", title: "Provider wait", status: "in_progress" });
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: sourceRunId,
      companyId,
      agentId: workerId,
      scopeKind: "issue",
      issueId,
      status: "failed",
      errorCode: "provider_limit_wait",
      contextSnapshot: { issueId },
      createdAt: tied,
      updatedAt: tied,
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      scopeKind: "issue",
      issueId,
      retryOfRunId: sourceRunId,
      status: "scheduled_retry",
      scheduledRetryAt: new Date("2099-01-01T00:00:00.000Z"),
      contextSnapshot: { issueId },
      createdAt: tied,
      updatedAt: tied,
    });
    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");

    let waitSql = "";
    let waitParams: unknown[] = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes("scheduled_provider_retry")) {
        waitSql = args[0];
        waitParams = Array.isArray(args[1]) ? args[1] : [];
      }
      return Reflect.apply(origUnsafe, this, args);
    };
    try {
      const waits = await scheduledProviderWaits(db, companyId);
      expect(waits).toHaveLength(1);
      expect(waits[0]?.id).toBe(sourceRunId);
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }
    expect(waitParams).not.toContain("scheduled_retry");
    expect(waitParams).not.toContain("queued");
    const waitGenericPlan = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE scheduled_provider_waits_plan AS ${waitSql}`);
      const plan = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE scheduled_provider_waits_plan(${waitParams.map(literal).join(", ")})`,
      );
      await tx.unsafe("DEALLOCATE scheduled_provider_waits_plan");
      return JSON.stringify(plan);
    });
    expect(waitGenericPlan).toMatch(
      /heartbeat_runs_company_status_process_started_idx|heartbeat_runs_company_live_ctx_issue_idx/,
    );
    expect(waitGenericPlan).toContain("id = scheduled_provider_retry.retry_of_run_id");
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
      expect(feed.items.filter((item) => item.sourceKind === "failed_run").map((item) => item.subject.id).sort())
        .toEqual([...keptIds].sort());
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
    expect(feed.items.filter(item => item.sourceKind === "failed_run").map(item => item.subject.id).sort())
      .toEqual([...keptIds].sort());
  }, 180_000);

  it("deduplicates keyed newer-run probes per (agentId, issueId), uses the context-issue index, and merges keyed+unkeyed results", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ATD");
    const issueA = await insertIssue({ companyId, identifier: "ATD-1", title: "Multi-failure issue", status: "in_progress" });
    const issueB = await insertIssue({ companyId, identifier: "ATD-2", title: "Task-id issue", status: "in_progress" });
    const issueC = await insertIssue({ companyId, identifier: "ATD-3", title: "Self-superseded chain", status: "in_progress" });
    const otherIssue = await insertIssue({ companyId, identifier: "ATD-4", title: "Other issue", status: "in_progress" });

    const baseAt = new Date("2026-07-09T12:00:00.000Z");
    const run = (id: string, agentId: string, status: string, contextSnapshot: Record<string, unknown>, at: Date) => ({
      id, companyId, agentId, invocationSource: "automation", status, contextSnapshot,
      createdAt: at, updatedAt: at, finishedAt: at,
    });

    // 1,100 historical failed runs on (workerId, issueA) — exceeds FAILED_RUN_PROBE_BATCH_SIZE (1000)
    // so an un-deduplicated implementation must issue >= 2 SQL queries.
    const repeatedFailureProbes: Array<{ id: string; agentId: string; issueId: string | null; createdAt: Date }> = [];
    const repeatedRows = Array.from({ length: 1_100 }, (_, index) => {
      const id = randomUUID();
      const at = new Date(baseAt.getTime() + index * 10);
      repeatedFailureProbes.push({ id, agentId: workerId, issueId: issueA, createdAt: at });
      return run(id, workerId, "failed", { issueId: issueA }, at);
    });
    const afterAllRepeatedAt = new Date(baseAt.getTime() + 1_100 * 10 + 1_000);

    // Chain on (workerId, issueC): older fails at +0ms, middle fails at +1000ms, newest fails at +2000ms.
    // No later run after newest -> older & middle are superseded by newest, newest is kept.
    const chainOldId = randomUUID();
    const chainMidId = randomUUID();
    const chainNewId = randomUUID();
    const chainOldAt = new Date("2026-07-09T13:00:00.000Z");
    const chainMidAt = new Date("2026-07-09T13:00:01.000Z");
    const chainNewAt = new Date("2026-07-09T13:00:02.000Z");

    // Same-millisecond tie on (reviewerId, issueC): +400us failed vs +600us succeeded -> NOT newer.
    const tieFailedId = randomUUID();
    const tieLaterUsId = randomUUID();
    const tieAt = new Date("2026-07-09T13:05:00.000Z");

    // Exact +1ms later run on (reviewerId, issueB) via taskId when issueId is JSON null -> IS newer.
    const plus1msFailedId = randomUUID();
    const plus1msLaterId = randomUUID();
    const plus1msAt = new Date("2026-07-09T13:06:00.000Z");

    // Empty-string issueId with matching taskId and mismatched issueId with matching taskId -> NOT newer.
    const emptyGuardFailedId = randomUUID();
    const emptyGuardAt = new Date("2026-07-09T13:07:00.000Z");
    const emptyGuardLaterAt = new Date("2026-07-09T13:08:00.000Z");

    // Unkeyed probes: reviewerId has a newer unkeyed run (superseded), workerId's unkeyed run is newest (kept).
    const unkeyedSupersededId = randomUUID();
    const unkeyedKeptId = randomUUID();
    const unkeyedKeptAt = new Date(emptyGuardLaterAt.getTime() + 1_000);

    for (let start = 0; start < repeatedRows.length; start += 500) {
      await db.insert(heartbeatRuns).values(repeatedRows.slice(start, start + 500));
    }
    await db.insert(heartbeatRuns).values([
      run(randomUUID(), workerId, "succeeded", { issueId: issueA }, afterAllRepeatedAt),
      run(chainOldId, workerId, "failed", { issueId: issueC }, chainOldAt),
      run(chainMidId, workerId, "failed", { issueId: issueC }, chainMidAt),
      run(chainNewId, workerId, "failed", { issueId: issueC }, chainNewAt),
      run(tieFailedId, reviewerId, "failed", { issueId: issueC }, tieAt),
      run(tieLaterUsId, reviewerId, "succeeded", { issueId: issueC }, tieAt),
      run(plus1msFailedId, reviewerId, "failed", { taskId: issueB }, plus1msAt),
      run(plus1msLaterId, reviewerId, "succeeded", { issueId: null, taskId: issueB }, new Date(plus1msAt.getTime() + 1)),
      run(emptyGuardFailedId, workerId, "failed", { taskId: issueB }, emptyGuardAt),
      run(randomUUID(), workerId, "succeeded", { issueId: "", taskId: issueB }, emptyGuardLaterAt),
      run(randomUUID(), workerId, "succeeded", { issueId: otherIssue, taskId: issueB }, emptyGuardLaterAt),
      run(unkeyedSupersededId, reviewerId, "failed", {}, emptyGuardAt),
      run(randomUUID(), reviewerId, "succeeded", { wakeReason: "timer" }, emptyGuardLaterAt),
      run(unkeyedKeptId, workerId, "failed", {}, unkeyedKeptAt),
    ]);
    await db.execute(sql`update heartbeat_runs set created_at = created_at + interval '400 microseconds'
      where id = ${tieFailedId}::uuid`);
    await db.execute(sql`update heartbeat_runs set created_at = created_at + interval '600 microseconds'
      where id = ${tieLaterUsId}::uuid`);
    await db.$client.unsafe("ANALYZE heartbeat_runs");

    const keyedProbes = [
      ...repeatedFailureProbes,
      { id: chainOldId, agentId: workerId, issueId: issueC, createdAt: chainOldAt },
      { id: chainMidId, agentId: workerId, issueId: issueC, createdAt: chainMidAt },
      { id: chainNewId, agentId: workerId, issueId: issueC, createdAt: chainNewAt },
      { id: tieFailedId, agentId: reviewerId, issueId: issueC, createdAt: tieAt },
      { id: plus1msFailedId, agentId: reviewerId, issueId: issueB, createdAt: plus1msAt },
      { id: emptyGuardFailedId, agentId: workerId, issueId: issueB, createdAt: emptyGuardAt },
    ];

    // 1. Keyed-only call: 1,106 keyed probes collapse to 5 unique (agentId, issueId) pairs -> 1 execute call.
    // Also capture the exact executed SQL + params so we can verify both fresh and generic plans.
    let keyedProbeSql = "";
    let keyedProbeParams: unknown[] = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes("cross join lateral") && args[0].includes("probe.issue_id")) {
        keyedProbeSql = args[0];
        keyedProbeParams = Array.isArray(args[1]) ? args[1] : [];
      }
      return Reflect.apply(origUnsafe, this, args);
    };
    const keyedEvents: Array<Record<string, unknown>> = [];
    const keyedNow = Date.now();
    const keyedCapture = createFullDatabaseResponseCapture(
      { start: keyedNow - 100, end: keyedNow + 59_000 },
      (event) => keyedEvents.push(event),
    );
    installDatabaseResponseCapture(db, { heartbeatRuns }, keyedCapture);
    let keyedActual!: Set<string>;
    try {
      keyedActual = await listFailedRunsWithNewerRun(db, companyId, keyedProbes);
    } finally {
      keyedCapture.flush();
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    const expectedKeyed = new Set<string>([
      ...repeatedFailureProbes.map((p) => p.id),
      chainOldId,
      chainMidId,
      plus1msFailedId,
    ]);
    expect([...keyedActual].sort()).toEqual([...expectedKeyed].sort());
    expect(keyedActual.has(chainNewId)).toBe(false);
    expect(keyedActual.has(tieFailedId)).toBe(false);
    expect(keyedActual.has(emptyGuardFailedId)).toBe(false);

    const keyedExecuteCalls = keyedEvents
      .filter((event) => event.event === "paperclip.test_db_response_capture.entry.v1"
        && event.table === "heartbeat_runs" && event.operation === "execute")
      .reduce((sum, event) => sum + Number(event.calls), 0);
    expect(keyedExecuteCalls).toBe(1);

    // 2. Verify fresh and forced-generic plans use `heartbeat_runs_company_context_issue_created_idx` without a Seq Scan.
    expect(keyedProbeSql).toContain("cross join lateral");
    const pgLiteral = (value: unknown, index: number) => {
      if (Array.isArray(value)) {
        const items = value.map((item) => `'${String(item).replaceAll("'", "''")}'`).join(", ");
        return index === 0 ? `ARRAY[${items}]::uuid[]` : `ARRAY[${items}]::text[]`;
      }
      return `'${String(value).replaceAll("'", "''")}'`;
    };
    const plans = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      const fresh = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${keyedProbeSql}`, keyedProbeParams as never[]);
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE keyed_newer_run_probe_plan AS ${keyedProbeSql}`);
      const generic = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE keyed_newer_run_probe_plan(${keyedProbeParams.map(pgLiteral).join(", ")})`,
      );
      await tx.unsafe("DEALLOCATE keyed_newer_run_probe_plan");
      return { fresh: JSON.stringify(fresh), generic: JSON.stringify(generic) };
    });
    expect(plans.fresh).toContain("heartbeat_runs_company_context_issue_created_idx");
    expect(plans.generic).toContain("heartbeat_runs_company_context_issue_created_idx");
    expect(plans.fresh).not.toContain('"Node Type":"Seq Scan"');
    expect(plans.generic).not.toContain('"Node Type":"Seq Scan"');

    // 3. Combined keyed + unkeyed call executes 2 queries (1 keyed + 1 unkeyed) and merges both result sets.
    const combinedEvents: Array<Record<string, unknown>> = [];
    const combinedNow = Date.now();
    const combinedCapture = createFullDatabaseResponseCapture(
      { start: combinedNow - 100, end: combinedNow + 59_000 },
      (event) => combinedEvents.push(event),
    );
    installDatabaseResponseCapture(db, { heartbeatRuns }, combinedCapture);
    let combinedActual!: Set<string>;
    try {
      combinedActual = await listFailedRunsWithNewerRun(db, companyId, [
        ...keyedProbes,
        { id: unkeyedSupersededId, agentId: reviewerId, issueId: null, createdAt: emptyGuardAt },
        { id: unkeyedKeptId, agentId: workerId, issueId: null, createdAt: unkeyedKeptAt },
      ]);
    } finally {
      combinedCapture.flush();
    }
    expect([...combinedActual].sort()).toEqual([...expectedKeyed, unkeyedSupersededId].sort());
    expect(combinedActual.has(unkeyedKeptId)).toBe(false);
    const combinedExecuteCalls = combinedEvents
      .filter((event) => event.event === "paperclip.test_db_response_capture.entry.v1"
        && event.table === "heartbeat_runs" && event.operation === "execute")
      .reduce((sum, event) => sum + Number(event.calls), 0);
    expect(combinedExecuteCalls).toBe(2);
  });

  it("avoids context_snapshot detoast on non-compact exhausted-run reads when issue_id or native_issue_id is bound", async () => {
    const { companyId, workerId } = await seedCompany("DET");
    const boundIssueId = await insertIssue({ companyId, identifier: "DET-1", title: "Bound issue", status: "in_progress" });
    const nativeBoundIssueId = await insertIssue({ companyId, identifier: "DET-2", title: "Native bound issue", status: "in_progress" });
    const legacyTaskId = await insertIssue({ companyId, identifier: "DET-3", title: "Legacy task", status: "in_progress" });
    const at = new Date("2026-07-09T12:00:00.000Z");

    const boundRunId = randomUUID();
    const nativeRunId = randomUUID();
    const legacyRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: boundRunId, companyId, agentId: workerId, scopeKind: "issue", issueId: boundIssueId,
        status: "failed", contextSnapshot: { issueId: boundIssueId, prompt: "p".repeat(16_000) },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: nativeRunId, companyId, agentId: workerId, nativeIssueId: nativeBoundIssueId,
        status: "failed", contextSnapshot: { taskId: nativeBoundIssueId, prompt: "q".repeat(16_000) },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: legacyRunId, companyId, agentId: workerId,
        status: "failed", contextSnapshot: { taskId: legacyTaskId, prompt: "r".repeat(16_000) },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
    ]);
    await db.insert(heartbeatRunEvents).values([boundRunId, nativeRunId, legacyRunId].map((runId) => ({
      companyId, agentId: workerId, runId, seq: 1, eventType: "lifecycle",
      message: "Bounded retry exhausted after 4 scheduled attempts",
    })));
    // Simulate a legacy pre-backfill run with neither issue_id nor native_issue_id populated.
    await db.execute(sql`update heartbeat_runs set scope_kind = 'company', issue_id = null where id = ${legacyRunId}::uuid`);

    const feedSql = listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: false,
    }).toSQL();
    // Non-compact feed reads must short-circuit context_snapshot via issue_id / native_issue_id.
    expect(feedSql.sql).toMatch(/when "heartbeat_runs"\."issue_id" is not null then jsonb_build_object/i);

    const rows = await listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: false,
    });
    expect(rows.find((row) => row.id === boundRunId)?.contextSnapshot).toEqual({ issueId: boundIssueId, taskId: null });
    expect(rows.find((row) => row.id === nativeRunId)?.contextSnapshot).toEqual({ issueId: nativeBoundIssueId, taskId: null });
    expect(rows.find((row) => row.id === legacyRunId)?.contextSnapshot).toEqual({ issueId: null, taskId: legacyTaskId });
    expect(rows.every((row) => row.providerRetryAt === null)).toBe(true);
  });

  it("fast-paths native UUID issue joins and gates settledProviderHold in listAttentionExhaustedRuns", async () => {
    const { companyId, workerId } = await seedCompany("FPR");
    const openIssueId = await insertIssue({ companyId, identifier: "FPR-1", title: "Open bound issue", status: "in_progress" });
    const closedIssueId = await insertIssue({ companyId, identifier: "FPR-2", title: "Closed bound issue", status: "done" });
    const nativeOpenIssueId = await insertIssue({ companyId, identifier: "FPR-3", title: "Native open issue", status: "in_progress" });
    const legacyOpenIssueId = await insertIssue({ companyId, identifier: "FPR-4", title: "Legacy open issue", status: "in_progress" });
    const legacyClosedIssueId = await insertIssue({ companyId, identifier: "FPR-5", title: "Legacy closed issue", status: "done" });
    const limitSettledIssueId = await insertIssue({ companyId, identifier: "FPR-6", title: "Usage limit settled hold", status: "in_progress" });
    const limitResumedIssueId = await insertIssue({ companyId, identifier: "FPR-7", title: "Usage limit resumed", status: "in_progress" });
    const at = new Date("2026-07-09T12:00:00.000Z");
    const laterAt = new Date("2026-07-09T12:05:00.000Z");

    const openBoundRunId = randomUUID();
    const closedBoundRunId = randomUUID();
    const nativeOpenRunId = randomUUID();
    const legacyOpenRunId = randomUUID();
    const legacyClosedRunId = randomUUID();
    const legacyInvalidUuidRunId = randomUUID();
    const unkeyedRunId = randomUUID();
    const limitSettledRunId = randomUUID();
    const limitResumedRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: openBoundRunId, companyId, agentId: workerId, scopeKind: "issue", issueId: openIssueId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: { issueId: openIssueId },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: closedBoundRunId, companyId, agentId: workerId, scopeKind: "issue", issueId: closedIssueId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: { issueId: closedIssueId },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: nativeOpenRunId, companyId, agentId: workerId, nativeIssueId: nativeOpenIssueId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: {},
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: legacyOpenRunId, companyId, agentId: workerId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: { issueId: legacyOpenIssueId.toUpperCase() },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: legacyClosedRunId, companyId, agentId: workerId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: { taskId: legacyClosedIssueId },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: legacyInvalidUuidRunId, companyId, agentId: workerId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: { issueId: "not-a-uuid" },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: unkeyedRunId, companyId, agentId: workerId,
        status: "failed", errorCode: "adapter_failed", contextSnapshot: {},
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: limitSettledRunId, companyId, agentId: workerId, scopeKind: "issue", issueId: limitSettledIssueId,
        status: "failed", errorCode: "native_provider_usage_limit",
        contextSnapshot: { issueId: limitSettledIssueId, aiConnection: { subscriptionId: "sub-1" } },
        resultJson: { providerFailure: { category: "quota_exhausted", retryAt: "2026-07-09T13:00:00.000Z" } },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: limitResumedRunId, companyId, agentId: workerId, scopeKind: "issue", issueId: limitResumedIssueId,
        status: "failed", errorCode: "native_provider_usage_limit",
        contextSnapshot: { issueId: limitResumedIssueId },
        createdAt: at, updatedAt: at, finishedAt: at,
      },
      {
        id: randomUUID(), companyId, agentId: workerId, scopeKind: "issue", issueId: limitResumedIssueId,
        status: "succeeded", contextSnapshot: { issueId: limitResumedIssueId },
        createdAt: laterAt, updatedAt: laterAt, finishedAt: laterAt,
      },
    ]);
    await db.insert(heartbeatRunEvents).values(
      [
        openBoundRunId,
        closedBoundRunId,
        nativeOpenRunId,
        legacyOpenRunId,
        legacyClosedRunId,
        legacyInvalidUuidRunId,
        unkeyedRunId,
        limitSettledRunId,
        limitResumedRunId,
      ].map((runId) => ({
        companyId, agentId: workerId, runId, seq: 1, eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })),
    );
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: limitSettledIssueId,
      kind: "operator_action",
      status: "resolved",
      ownerType: "board",
      cause: "native_provider_usage_limit",
      fingerprint: `limit:${limitSettledRunId}`,
      evidence: { runId: limitSettledRunId },
      nextAction: "Retry after cooldown",
    });

    const compactSql = listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    }).toSQL().sql;
    // Native UUID columns must bypass text cast + regex + uuid cast on the issues join.
    expect(compactSql).toMatch(/when "heartbeat_runs"\."issue_id" is not null then "heartbeat_runs"\."issue_id"\s+when "heartbeat_runs"\."native_issue_id" is not null then "heartbeat_runs"\."native_issue_id"/i);
    // settledProviderHold must short-circuit via CASE WHEN so non-usage-limit runs never probe issue_recovery_actions.
    expect(compactSql).toMatch(/case\s+when "heartbeat_runs"\."error_code" = 'native_provider_usage_limit'/i);

    const filteredRows = await listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    });
    expect(filteredRows.map((row) => row.id).sort()).toEqual([
      openBoundRunId,
      nativeOpenRunId,
      legacyOpenRunId,
      unkeyedRunId,
      limitSettledRunId,
      limitResumedRunId,
    ].sort());

    const byId = new Map(filteredRows.map((row) => [row.id, row]));
    expect(byId.get(openBoundRunId)).toMatchObject({
      providerLimited: false,
      providerResumed: false,
      settledProviderHold: false,
      providerRetryAt: null,
      account: null,
    });
    expect(byId.get(limitSettledRunId)).toMatchObject({
      providerLimited: true,
      providerResumed: false,
      settledProviderHold: true,
      providerRetryAt: "2026-07-09T13:00:00.000Z",
      account: "sub-1",
    });
    expect(byId.get(limitResumedRunId)).toMatchObject({
      providerLimited: true,
      providerResumed: true,
      settledProviderHold: false,
    });

    const unfilteredRows = await listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: false,
      compact: false,
    });
    expect(unfilteredRows.map((row) => row.id)).toContain(closedBoundRunId);
    expect(unfilteredRows.map((row) => row.id)).toContain(legacyClosedRunId);
  });

  it("scopes issue_approvals to reviewIssueIds when no blocked roots exist and preserves company scope for blocked graphs", async () => {
    const { companyId, workerId } = await seedCompany("APS");
    const reviewIssueId = await insertIssue({
      companyId, identifier: "APS-1", title: "Review with approval", status: "in_review", assigneeAgentId: workerId,
    });
    const unrelatedIssueIds = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        insertIssue({
          companyId, identifier: `APS-${index + 2}`, title: `Unrelated ${index + 1}`, status: "in_progress", assigneeAgentId: workerId,
        }),
      ),
    );
    const reviewApprovalId = randomUUID();
    const unrelatedApprovalIds = unrelatedIssueIds.map(() => randomUUID());
    await db.insert(approvals).values([
      { id: reviewApprovalId, companyId, type: "approve_ceo_strategy", status: "pending", payload: {} },
      ...unrelatedApprovalIds.map((id) => ({
        id, companyId, type: "approve_ceo_strategy", status: "pending", payload: {},
      })),
    ]);
    await db.insert(issueApprovals).values([
      { companyId, issueId: reviewIssueId, approvalId: reviewApprovalId },
      ...unrelatedIssueIds.map((issueId, idx) => ({
        companyId, issueId, approvalId: unrelatedApprovalIds[idx]!,
      })),
    ]);

    let approvalJoinSql = "";
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (
        typeof args[0] === "string"
        && args[0].includes('"issue_approvals"')
        && args[0].includes("'revision_requested'")
      ) {
        approvalJoinSql = args[0];
      }
      return Reflect.apply(origUnsafe, this, args);
    };
    let noBlockedLanes!: Awaited<ReturnType<typeof loadAttentionSourceLanes>>;
    try {
      noBlockedLanes = await loadAttentionSourceLanes({
        readDb: db,
        companyId,
        readCondition: sql`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: true,
        countsOnly: true,
        includeQueues: false,
        includeApprovals: true,
        includeAllSources: true,
        includeJoins: false,
        openDecisionLimit: 50,
      });
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    expect(approvalJoinSql).toMatch(/"issue_approvals"\."issue_id"\s*=\s*any\(/i);
    expect(noBlockedLanes.pre.pendingApprovalByIssueId.get(reviewIssueId)).toBe(reviewApprovalId);
    expect(noBlockedLanes.pre.pendingOrRevisionApprovalFacts.map((row) => row.id)).toEqual([reviewApprovalId]);

    // When a blocked root exists, the approval preload must stay company-scoped so
    // transitive blockers outside reviewIssueIds retain approval coverage.
    const blockedRootId = await insertIssue({
      companyId, identifier: "APS-99", title: "Blocked root", status: "blocked", assigneeAgentId: workerId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockedRootId,
      relatedIssueId: unrelatedIssueIds[0]!,
      type: "blocks",
    });

    const withBlockedLanes = await loadAttentionSourceLanes({
      readDb: db,
      companyId,
      readCondition: sql`true`,
      dismissals: new Map(),
      timing: createAttentionReadTiming(),
      summaryOnly: true,
      countsOnly: true,
      includeQueues: false,
      includeApprovals: true,
      includeAllSources: true,
      includeJoins: false,
      openDecisionLimit: 50,
    });
    expect(withBlockedLanes.pre.pendingOrRevisionApprovalFacts.map((row) => row.id)).toContain(unrelatedApprovalIds[0]);
    expect(withBlockedLanes.pre.pendingApprovalByIssueId.get(reviewIssueId)).toBe(reviewApprovalId);
  });
});
