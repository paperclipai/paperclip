import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { approvals, issueApprovals, issueRelations, issueThreadInteractions, issues } from "@paperclipai/db";
import { attentionService, invalidateAttentionSummaryCache } from "../services/attention.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import {
  DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS,
} from "../services/attention-summary-cache.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { captureClientQueries } from "./helpers/query-plan.js";

describeAttentionEmbeddedPostgres("attention summary and taskIndex shared SWR cache and mount-burst coalescing", () => {
  const h = createAttentionServiceHarness();
  const { seedCompany, insertIssue } = h;

  it("coalesces concurrent summary() and taskIndex() calls into one SQL execution wave and preserves exact contract shapes", async () => {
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

    // Baseline single uncached taskIndex query count
    const singleCapture = await captureClientQueries(h.db, () =>
      svc.taskIndex(companyId, { userId: "board-user" }),
    );
    const singleQueryCount = singleCapture.queries.length;
    expect(singleQueryCount).toBeGreaterThan(5);

    invalidateAttentionSummaryCache(h.db, companyId);

    // Concurrent Task List mount burst: App Shell summary() + CanonicalTasksView taskIndex()
    const summaryTiming = createAttentionReadTiming();
    const taskIndexTiming = createAttentionReadTiming();
    const burstCapture = await captureClientQueries(h.db, () =>
      Promise.all([
        svc.summary(companyId, { userId: "board-user", timing: summaryTiming }),
        svc.taskIndex(companyId, { userId: "board-user", timing: taskIndexTiming }),
      ]),
    );
    const [summary, index] = burstCapture.result;

    // Must execute only ONE underlying attention read wave, not two duplicate 25-query waves.
    expect(burstCapture.queries.length).toBeLessThanOrEqual(singleQueryCount);

    // Exact contract parity: summary must NOT leak `taskIds`, while taskIndex includes both blocked root & interaction issue (+ harness errored agent card).
    expect("taskIds" in summary).toBe(false);
    expect(summary.totalCount).toBe(3);
    expect(index.totalCount).toBe(3);
    expect(new Set(index.taskIds)).toEqual(new Set([blockedRootId, interactionIssueId]));
    expect(index.countsBySourceKind).toEqual(summary.countsBySourceKind);
    expect(index.viewCounts).toEqual(summary.viewCounts);
  });

  it("serves warm and stale-while-revalidate taskIndex() reads with zero foreground SQL queries and invalidates immediately on mutations", async () => {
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

    // Subsequent warm taskIndex() within TTL executes 0 SQL queries
    clockMs += 500;
    const warmIndexCapture = await captureClientQueries(h.db, () =>
      svc.taskIndex(companyId, { userId: "board-user" }),
    );
    expect(warmIndexCapture.queries.length).toBe(0);
    expect(warmIndexCapture.result.taskIds).toEqual([issueA]);

    // Stale-while-revalidate hit (past TTL, inside SWR window) also returns immediately without blocking on foreground SQL
    clockMs += DEFAULT_ATTENTION_SUMMARY_CACHE_TTL_MS + 500;
    const staleHitResult = await svc.taskIndex(companyId, { userId: "board-user" });
    expect(staleHitResult.taskIds).toEqual([issueA]);
    // Wait briefly for background SWR refresh to settle
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Mutating a relevant table (creating a pending thread interaction on issueB) invalidates the shared cache immediately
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
    const postInteractionCapture = await captureClientQueries(h.db, () =>
      svc.taskIndex(companyId, { userId: "board-user" }),
    );
    // Non-vacuous proof that captureClientQueries observes foreground SQL on this db handle
    expect(postInteractionCapture.queries.length).toBeGreaterThan(5);
    expect(postInteractionCapture.result.totalCount).toBe(3);
    expect(new Set(postInteractionCapture.result.taskIds)).toEqual(new Set([issueA, issueB]));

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
    expect(postApprovalIndex.totalCount).toBe(4);
    expect(new Set(postApprovalIndex.taskIds)).toEqual(new Set([issueA, issueB]));
  });
});
