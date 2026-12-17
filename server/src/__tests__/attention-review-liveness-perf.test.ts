import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  toolActionRequests,
  toolInvocations,
} from "@paperclipai/db";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { loadConsolidatedReviewAttentionFacts } from "../services/issue-review-attention-queries.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

describeAttentionEmbeddedPostgres("attention review_liveness and failed_runs query optimization", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = h.db;
  });
  const { seedCompany, insertIssue } = h;

  async function captureExecutedSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
    const queries: string[] = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (typeof args[0] === "string") {
        queries.push(args[0]);
      }
      return Reflect.apply(origUnsafe, this, args);
    };
    try {
      const result = await fn();
      return { result, queries };
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }
  }

  it("splits active-run UUID matching from legacy context_snapshot fallback while preserving exact precedence", async () => {
    const { companyId, workerId } = await seedCompany("RLP");
    const nativeIssueId = await insertIssue({ companyId, identifier: "RLP-1", title: "Native bound", status: "in_review" });
    const directIssueId = await insertIssue({ companyId, identifier: "RLP-2", title: "Issue bound", status: "in_review" });
    const legacyIssueId = await insertIssue({ companyId, identifier: "RLP-3", title: "Legacy issueId", status: "in_review" });
    const legacyTaskId = await insertIssue({ companyId, identifier: "RLP-4", title: "Legacy taskId", status: "in_review" });
    const shadowedIssueId = await insertIssue({ companyId, identifier: "RLP-5", title: "Shadowed by native", status: "in_review" });
    const otherIssueId = await insertIssue({ companyId, identifier: "RLP-6", title: "Other issue", status: "in_review" });

    const nativeRunId = randomUUID();
    const directRunId = randomUUID();
    const legacyIssueRunId = randomUUID();
    const legacyTaskRunId = randomUUID();
    const emptyIssueIdShadowRunId = randomUUID();
    const nativeShadowsDirectRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: nativeRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId,
        issueId: null,
        status: "running",
      },
      {
        id: directRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId: null,
        issueId: directIssueId,
        status: "queued",
      },
      {
        id: legacyIssueRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        nativeIssueId: null,
        issueId: null,
        status: "running",
        contextSnapshot: { issueId: legacyIssueId },
      },
      {
        id: legacyTaskRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        nativeIssueId: null,
        issueId: null,
        status: "queued",
        contextSnapshot: { taskId: legacyTaskId },
      },
      {
        // Explicit empty string `issueId: ""` must NOT fall through to `taskId`.
        id: emptyIssueIdShadowRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        nativeIssueId: null,
        issueId: null,
        status: "running",
        contextSnapshot: { issueId: "", taskId: legacyTaskId },
      },
      {
        // `native_issue_id` takes precedence over `issue_id` and `context_snapshot`.
        id: nativeShadowsDirectRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId: otherIssueId,
        issueId: shadowedIssueId,
        status: "running",
        contextSnapshot: { issueId: shadowedIssueId },
      },
    ]);

    const targetIds = [nativeIssueId, directIssueId, legacyIssueId, legacyTaskId, shadowedIssueId];
    const { result, queries } = await captureExecutedSql(() =>
      loadConsolidatedReviewAttentionFacts(db, companyId, targetIds, {
        loadIssues: false,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
        loadActiveRuns: true,
        loadActiveWakes: false,
        loadRunLinkedToolWakes: false,
        loadInteractions: false,
        loadLivenessEscalations: false,
      }),
    );

    const matchedByRunId = new Map(result.activeRuns.map((row) => [row.id, row.issueId]));
    expect(matchedByRunId.get(nativeRunId)).toBe(nativeIssueId);
    expect(matchedByRunId.get(directRunId)).toBe(directIssueId);
    expect(matchedByRunId.get(legacyIssueRunId)).toBe(legacyIssueId);
    expect(matchedByRunId.get(legacyTaskRunId)).toBe(legacyTaskId);
    expect(matchedByRunId.has(emptyIssueIdShadowRunId)).toBe(false);
    expect(matchedByRunId.has(nativeShadowsDirectRunId)).toBe(false);
    expect(result.activeRuns).toHaveLength(4);

    // Must not wrap `coalesce(native_issue_id::text, issue_id::text, context_snapshot...) = any(...)`
    // in `_active_runs`; instead split indexed UUID predicates from the legacy fallback.
    const bundleSql = queries.find((q) => q.includes("_active_runs as materialized")) ?? "";
    expect(bundleSql).toBeTruthy();
    expect(bundleSql).toContain(`"heartbeat_runs"."native_issue_id" = any(`);
    expect(bundleSql).toContain(`"heartbeat_runs"."issue_id" = any(`);
    expect(bundleSql).not.toMatch(/coalesce\(\s*"heartbeat_runs"\."native_issue_id"::text,\s*"heartbeat_runs"\."issue_id"::text[\s\S]*?\)\s*=\s*any\(/i);

    // Non-UUID target IDs must not throw `invalid input syntax for type uuid`.
    const legacyOnlyRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: legacyOnlyRunId,
      companyId,
      agentId: workerId,
      scopeKind: "company",
      status: "running",
      contextSnapshot: { taskId: "legacy-non-uuid-task" },
    });
    const nonUuidBundle = await loadConsolidatedReviewAttentionFacts(db, companyId, ["legacy-non-uuid-task"], {
      loadIssues: false,
      loadAgents: false,
      loadApprovals: false,
      loadRecoveryActions: false,
      loadActiveRuns: true,
      loadActiveWakes: false,
      loadRunLinkedToolWakes: false,
      loadInteractions: false,
      loadLivenessEscalations: false,
    });
    expect(nonUuidBundle.activeRuns.map((row) => row.id)).toEqual([legacyOnlyRunId]);
  });

  it("short-circuits tool-action wake scans when toolActionReviewIds or activeRunIds are empty", async () => {
    const { companyId, workerId } = await seedCompany("RLW");
    const reviewIssueId = await insertIssue({ companyId, identifier: "RLW-1", title: "Review with tool wake", status: "in_review" });
    const actionRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: workerId,
      scopeKind: "issue",
      issueId: reviewIssueId,
      status: "running",
    });
    const [invocation] = await db
      .insert(toolInvocations)
      .values({
        companyId,
        agentId: workerId,
        issueId: reviewIssueId,
        toolName: "deploy_service",
        approvalState: "approved",
        status: "pending",
      })
      .returning();
    await db.insert(toolActionRequests).values({
      id: actionRequestId,
      companyId,
      invocationId: invocation!.id,
      issueId: reviewIssueId,
      requestedByAgentId: workerId,
      status: "executing",
      canonicalArgumentsHash: `hash-${reviewIssueId}`,
      canonicalArgumentsSummary: { type: "object" } as never,
    });
    await db.insert(agentWakeupRequests).values({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      source: "automation",
      status: "queued",
      idempotencyKey: `tool-action-response:${actionRequestId}`,
      runId,
      payload: {},
    });

    // When `toolActionReviewIds` is empty, neither `_active_tool_action_wakes` nor
    // `runLinkedToolWakes` should scan `agent_wakeup_requests` for `tool-action-response:%`.
    const emptyToolTargets = await captureExecutedSql(() =>
      loadConsolidatedReviewAttentionFacts(db, companyId, [reviewIssueId], {
        loadIssues: false,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
        loadActiveRuns: false,
        loadActiveWakes: true,
        loadRunLinkedToolWakes: true,
        toolActionReviewIds: [],
        loadInteractions: false,
        loadLivenessEscalations: false,
      }),
    );
    const emptyToolSql = emptyToolTargets.queries.find((q) => q.includes("_bundle")) ?? "";
    expect(emptyToolSql).toBeTruthy();
    expect(emptyToolSql).not.toContain("_active_tool_action_wakes");
    expect(emptyToolSql).not.toContain("tool-action-response:%");
    expect(emptyToolTargets.result.runLinkedToolWakes).toEqual([]);

    // When `toolActionReviewIds` includes the review issue, both active and run-linked tool wakes are returned.
    const populatedToolTargets = await loadConsolidatedReviewAttentionFacts(db, companyId, [reviewIssueId], {
      loadIssues: false,
      loadAgents: false,
      loadApprovals: false,
      loadRecoveryActions: false,
      loadActiveRuns: false,
      loadActiveWakes: true,
      loadRunLinkedToolWakes: true,
      activeRunIds: [runId],
      toolActionReviewIds: [reviewIssueId],
      loadInteractions: false,
      loadLivenessEscalations: false,
    });
    expect(populatedToolTargets.activeWakes.some((w) => w.idempotencyKey === `tool-action-response:${actionRequestId}`)).toBe(true);
    expect(populatedToolTargets.runLinkedToolWakes.some((w) => w.idempotencyKey === `tool-action-response:${actionRequestId}`)).toBe(true);
  });

  it("materializes candidate exhausted runs before correlated subqueries and JSONB detoasts", async () => {
    const { companyId, workerId } = await seedCompany("EXM");
    const openIssueId = await insertIssue({ companyId, identifier: "EXM-1", title: "Open issue", status: "in_progress" });
    const closedIssueId = await insertIssue({ companyId, identifier: "EXM-2", title: "Done issue", status: "done" });

    const openRunId = randomUUID();
    const closedRunId = randomUUID();
    const unkeyedRunId = randomUUID();
    const t1 = new Date("2026-07-09T11:00:00.000Z");
    const t2 = new Date("2026-07-09T12:00:00.000Z");
    const t3 = new Date("2026-07-09T13:00:00.000Z");

    await db.insert(heartbeatRuns).values([
      {
        id: openRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        issueId: openIssueId,
        status: "failed",
        errorCode: "native_provider_usage_limit",
        resultJson: { providerFailure: { category: "rate_limit", retryAt: "2099-01-01T00:00:00.000Z" } },
        contextSnapshot: { issueId: openIssueId, aiConnection: { subscriptionId: "sub-1" } },
        createdAt: t2,
        updatedAt: t2,
      },
      {
        id: closedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        issueId: closedIssueId,
        status: "failed",
        errorCode: "native_provider_usage_limit",
        resultJson: { providerFailure: { category: "quota_exhausted" } },
        contextSnapshot: { issueId: closedIssueId, aiConnection: { connectionId: "conn-closed" } },
        createdAt: t1,
        updatedAt: t1,
      },
      {
        id: unkeyedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "timed_out",
        createdAt: t3,
        updatedAt: t3,
      },
    ]);

    for (const [idx, runId] of [closedRunId, openRunId, unkeyedRunId].entries()) {
      await db.insert(heartbeatRunEvents).values({
        companyId,
        agentId: workerId,
        runId,
        seq: idx + 1,
        eventType: "lifecycle",
        message: `Bounded retry exhausted ${idx + 1}`,
      });
    }

    await db.insert(issueRecoveryActions).values({
      id: randomUUID(),
      companyId,
      sourceIssueId: openIssueId,
      kind: "operator_action",
      status: "resolved",
      ownerType: "board",
      cause: "native_provider_usage_limit",
      fingerprint: `limit:${openRunId}`,
      evidence: { runId: openRunId },
      nextAction: "Retry after cooldown",
    });

    const filteredRows = await listAttentionExhaustedRuns(db, companyId, { excludeClosedIssues: true });
    expect(filteredRows.map((r) => r.id)).toEqual([unkeyedRunId, openRunId]);
    const openRow = filteredRows.find((r) => r.id === openRunId);
    expect(openRow).toMatchObject({
      providerLimited: true,
      providerResumed: false,
      providerRetryAt: "2099-01-01T00:00:00.000Z",
      account: "sub-1",
      settledProviderHold: true,
      boundTaskId: openIssueId,
    });

    const allRows = await listAttentionExhaustedRuns(db, companyId, { excludeClosedIssues: false });
    expect(allRows.map((r) => r.id)).toEqual([unkeyedRunId, openRunId, closedRunId]);

    // The SQL must pre-filter candidates inside a MATERIALIZED CTE before
    // evaluating correlated EXISTS / JSONB projections in the outer SELECT.
    const filteredQuery = listAttentionExhaustedRuns(db, companyId, { excludeClosedIssues: true }).toSQL();
    const loweredSql = filteredQuery.sql.toLowerCase();
    const materializedIdx = loweredSql.indexOf("as materialized");
    const holdExistsIdx = loweredSql.indexOf("issue_recovery_actions");
    expect(materializedIdx).toBeGreaterThan(-1);
    expect(holdExistsIdx).toBeGreaterThan(-1);
    // `issue_recovery_actions` correlated EXISTS and `result_json` detoast must
    // live in the outer SELECT, never inside the MATERIALIZED candidate CTE.
    expect(holdExistsIdx).toBeLessThan(materializedIdx);
    expect(loweredSql.slice(materializedIdx)).not.toContain("issue_recovery_actions");
    expect(loweredSql.slice(materializedIdx)).not.toContain("result_json");

    // Partial index on `heartbeat_run_events` must still be used in both fresh and generic plans.
    await db.$client.unsafe("ANALYZE heartbeat_run_events");
    await db.$client.unsafe("ANALYZE heartbeat_runs");
    await db.$client.unsafe("ANALYZE agents");
    await db.$client.unsafe("ANALYZE issues");
    const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
    const plans = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      const fresh = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${filteredQuery.sql}`, filteredQuery.params as never[]);
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.unsafe(`PREPARE attention_exhausted_runs_mat AS ${filteredQuery.sql}`);
      const generic = await tx.unsafe(
        `EXPLAIN (FORMAT JSON) EXECUTE attention_exhausted_runs_mat(${filteredQuery.params.map(literal).join(", ")})`,
      );
      await tx.unsafe("DEALLOCATE attention_exhausted_runs_mat");
      return { fresh, generic };
    });
    expect(JSON.stringify(plans.fresh)).toContain("heartbeat_run_events_retry_exhausted_idx");
    expect(JSON.stringify(plans.generic)).toContain("heartbeat_run_events_retry_exhausted_idx");
  });
});
