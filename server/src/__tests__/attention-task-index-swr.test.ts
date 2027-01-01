import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { approvals, createDb, issueApprovals, issueRelations, issueThreadInteractions } from "@paperclipai/db";
import { attentionService, invalidateAttentionSummaryCache } from "../services/attention.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import {
  DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS,
} from "../services/attention-summary-cache.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";

describeAttentionEmbeddedPostgres("attention summary and taskIndex shared SWR cache and mount-burst coalescing", () => {
  const h = createAttentionServiceHarness();
  const { seedCompany, insertIssue } = h;
  let meter!: ReturnType<typeof meterDatabaseStatements>;

  beforeAll(() => {
    meter = meterDatabaseStatements(h.db, h.connectionString);
  });

  afterAll(() => {
    meter?.uninstall();
  });

  it("coalesces concurrent summary() and taskIndex() calls into one metered SQL read wave and preserves exact contract shapes", async () => {
    const { companyId, workerId } = await seedCompany("SWR");
    const now = new Date("2026-12-31T12:00:00.000Z");

    const blockerLeafId = await insertIssue({
      companyId,
      identifier: "SWR-1",
      title: "Unassigned blocker leaf",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: new Date("2026-12-31T11:00:00.000Z"),
    });
    const blockedRootId = await insertIssue({
      companyId,
      identifier: "SWR-2",
      title: "Blocked root task",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: new Date("2026-12-31T11:30:00.000Z"),
    });
    await h.db.insert(issueRelations).values({
      companyId,
      issueId: blockerLeafId,
      relatedIssueId: blockedRootId,
      type: "blocks",
    });

    const interactionIssueId = await insertIssue({
      companyId,
      identifier: "SWR-3",
      title: "Question task",
      status: "in_review",
      assigneeAgentId: workerId,
      updatedAt: now,
    });
    await h.db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: interactionIssueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "none",
      createdByAgentId: workerId,
      title: "Approve rollout",
      payload: { version: 1, prompt: "Ship now?" },
      createdAt: now,
      updatedAt: now,
    });

    let clockMs = 1_000_000;
    const svc = attentionService(h.db, { now: () => clockMs });
    invalidateAttentionSummaryCache(h.db, companyId);

    // Baseline single uncached taskIndex statements and wait waves via meterDatabaseStatements
    const beforeSingle = meter.read();
    await svc.taskIndex(companyId, { userId: "board-user" });
    const afterSingle = meter.read();
    const singleStatements = afterSingle.statements - beforeSingle.statements;
    const singleWaits = afterSingle.waits - beforeSingle.waits;
    expect(singleStatements).toBeGreaterThan(5);
    expect(singleWaits).toBeGreaterThanOrEqual(2);

    invalidateAttentionSummaryCache(h.db, companyId);

    // Concurrent Task List mount burst: App Shell summary() + CanonicalTasksView taskIndex()
    const summaryTiming = createAttentionReadTiming();
    const taskIndexTiming = createAttentionReadTiming();
    const beforeBurst = meter.read();
    const [summary, index] = await Promise.all([
      svc.summary(companyId, { userId: "board-user", timing: summaryTiming }),
      svc.taskIndex(companyId, { userId: "board-user", timing: taskIndexTiming }),
    ]);
    const afterBurst = meter.read();
    const burstStatements = afterBurst.statements - beforeBurst.statements;
    const burstWaits = afterBurst.waits - beforeBurst.waits;

    // Must execute only ONE underlying attention read wave, not two duplicate waves.
    expect(burstStatements).toBeLessThanOrEqual(singleStatements);
    expect(burstStatements).toBeGreaterThan(singleStatements - 3);
    expect(burstWaits).toBeLessThanOrEqual(singleWaits + 1);

    // Exact contract parity: summary must NOT leak `taskIds`, while taskIndex includes both blocked root & interaction issue (+ harness errored agent card).
    expect("taskIds" in summary).toBe(false);
    expect(summary.totalCount).toBe(3);
    expect(index.totalCount).toBe(3);
    expect(new Set(index.taskIds)).toEqual(new Set([blockedRootId, interactionIssueId]));
    expect(index.countsBySourceKind).toEqual(summary.countsBySourceKind);
    expect(index.viewCounts).toEqual(summary.viewCounts);
  });

  it("serves warm and stale-while-revalidate taskIndex() reads before background refresh completes and invalidates immediately on mutations", async () => {
    const { companyId, workerId } = await seedCompany("SWT");
    const now = new Date("2026-12-31T12:00:00.000Z");
    const issueA = await insertIssue({
      companyId,
      identifier: "SWT-1",
      title: "First review",
      status: "in_review",
      assigneeAgentId: workerId,
      updatedAt: now,
    });

    let clockMs = 2_000_000;
    const svc = attentionService(h.db, { now: () => clockMs });
    invalidateAttentionSummaryCache(h.db, companyId);

    // Cold summary() populates the shared actor-scoped entry (1 stalled review + 1 harness errored agent = 2)
    const initialSummary = await svc.summary(companyId, { userId: "board-user" });
    expect(initialSummary.totalCount).toBe(2);

    // Subsequent warm taskIndex() within TTL executes 0 SQL statements and 0 waits
    clockMs += 500;
    const beforeWarm = meter.read();
    const warmIndex = await svc.taskIndex(companyId, { userId: "board-user" });
    const afterWarm = meter.read();
    expect(afterWarm.statements - beforeWarm.statements).toBe(0);
    expect(afterWarm.waits - beforeWarm.waits).toBe(0);
    expect(warmIndex.taskIds).toEqual([issueA]);

    // Simulate an out-of-band database write on an independent PostgreSQL connection (so local
    // Drizzle mutation hooks on `h.db` do not fire) and hold an ACCESS EXCLUSIVE lock on
    // `inbox_dismissals` so any database refresh blocks in PostgreSQL until released.
    const outOfBandIssueId = randomUUID();
    const externalDb = createDb(h.connectionString, { maxConnections: 1 });
    try {
      await externalDb.$client.unsafe(
        `INSERT INTO issues (
          id, company_id, issue_number, identifier, title, status, priority,
          assignee_agent_id, origin_kind, origin_fingerprint, visibility, created_at, updated_at
        )
        VALUES ($1::uuid, $2::uuid, 99, 'SWT-99', 'Out-of-band stalled review', 'in_review', 'medium', $3::uuid, 'manual', 'default', 'open', $4::timestamptz, $4::timestamptz)`,
        [outOfBandIssueId, companyId, workerId, now.toISOString()],
      );

      await externalDb.$client.begin(async (lockTx) => {
        await lockTx.unsafe("LOCK TABLE inbox_dismissals IN ACCESS EXCLUSIVE MODE");

        clockMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 500;
        const staleHitResult = await svc.taskIndex(companyId, { userId: "board-user" });
        // Stale read resolves immediately with cached taskIds while the background refresh is blocked on the table lock!
        expect(staleHitResult.taskIds).toEqual([issueA]);
        expect(idleWorkSnapshot().active).toBeGreaterThanOrEqual(1);
      });

      await vi.waitFor(() => {
        expect(idleWorkSnapshot().active).toBe(0);
      });
    } finally {
      await externalDb.$client.end({ timeout: 1 });
    }

    // Now the completed background refresh is served warmly with 0 foreground SQL statements!
    clockMs += 50;
    const beforeRefreshedWarm = meter.read();
    const refreshedWarmIndex = await svc.taskIndex(companyId, { userId: "board-user" });
    const afterRefreshedWarm = meter.read();
    expect(afterRefreshedWarm.statements - beforeRefreshedWarm.statements).toBe(0);
    expect(afterRefreshedWarm.waits - beforeRefreshedWarm.waits).toBe(0);
    expect(new Set(refreshedWarmIndex.taskIds)).toEqual(new Set([issueA, outOfBandIssueId]));

    // Mutating a relevant table through Drizzle invalidates the shared cache immediately
    const issueB = await insertIssue({
      companyId,
      identifier: "SWT-2",
      title: "Second question task",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: now,
    });
    await h.db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: issueB,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "none",
      createdByAgentId: workerId,
      title: "Confirm deployment window",
      payload: { version: 1, prompt: "Proceed with rollout?" },
      createdAt: now,
      updatedAt: now,
    });

    clockMs += 100;
    const beforePostInteraction = meter.read();
    const postInteractionIndex = await svc.taskIndex(companyId, { userId: "board-user" });
    const afterPostInteraction = meter.read();
    expect(afterPostInteraction.statements - beforePostInteraction.statements).toBeGreaterThan(5);
    expect(afterPostInteraction.waits - beforePostInteraction.waits).toBeGreaterThanOrEqual(2);
    expect(postInteractionIndex.totalCount).toBe(4);
    expect(new Set(postInteractionIndex.taskIds)).toEqual(
      new Set([issueA, outOfBandIssueId, issueB]),
    );

    // Board approval mutations also invalidate the shared cache immediately without adding approval IDs to taskIds
    const approvalId = randomUUID();
    await h.db.insert(approvals).values({
      id: approvalId,
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { name: "NewHire" },
      createdAt: now,
      updatedAt: now,
    });
    await h.db.insert(issueApprovals).values({
      companyId,
      issueId: issueB,
      approvalId,
    });

    clockMs += 100;
    const postApprovalIndex = await svc.taskIndex(companyId, { userId: "board-user" });
    expect(postApprovalIndex.totalCount).toBe(5);
    expect(new Set(postApprovalIndex.taskIds)).toEqual(
      new Set([issueA, outOfBandIssueId, issueB]),
    );
  });
});
