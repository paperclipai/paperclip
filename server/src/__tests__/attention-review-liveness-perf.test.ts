import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  issueThreadInteractions,
  toolActionDeliveries,
  toolActionRequests,
  toolInvocations,
} from "@paperclipai/db";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { listIssueReviewAttentionMap } from "../services/issue-review-attention.js";
import {
  loadConsolidatedReviewAttentionFacts,
  loadSharedAttentionLivenessFacts,
} from "../services/issue-review-attention-queries.js";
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

    const bundleSql = queries.find((q) => q.includes("_active_runs as materialized")) ?? "";
    expect(bundleSql).toBeTruthy();
    expect(bundleSql).toContain(`"heartbeat_runs"."native_issue_id" = any(`);
    expect(bundleSql).toContain(`"heartbeat_runs"."issue_id" = any(`);
    expect(bundleSql).not.toMatch(/coalesce\(\s*"heartbeat_runs"\."native_issue_id"::text,\s*"heartbeat_runs"\."issue_id"::text[\s\S]*?\)\s*=\s*any\(/i);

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

    const filteredQuery = listAttentionExhaustedRuns(db, companyId, { excludeClosedIssues: true }).toSQL();
    const loweredSql = filteredQuery.sql.toLowerCase();
    const materializedIdx = loweredSql.indexOf("as materialized");
    const holdExistsIdx = loweredSql.indexOf("issue_recovery_actions");
    expect(materializedIdx).toBeGreaterThan(-1);
    expect(holdExistsIdx).toBeGreaterThan(-1);
    expect(holdExistsIdx).toBeLessThan(materializedIdx);
    expect(loweredSql.slice(materializedIdx)).not.toContain("issue_recovery_actions");
    expect(loweredSql.slice(materializedIdx)).not.toContain("result_json");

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

  it("short-circuits loadConsolidatedReviewAttentionFacts and listIssueReviewAttentionMap to 0 DB queries when preloaded", async () => {
    const { companyId, workerId } = await seedCompany("ZQP");
    const reviewIssueId = await insertIssue({
      companyId,
      identifier: "ZQP-1",
      title: "Suspect review with user assignee and active company run",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const otherIssueId = await insertIssue({
      companyId,
      identifier: "ZQP-2",
      title: "Other active issue",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      scopeKind: "issue",
      issueId: otherIssueId,
      status: "running",
    });

    const shared = await loadSharedAttentionLivenessFacts(db, companyId, {
      loadActiveChatEndpoints: false,
    });
    const now = new Date();
    const preloadedReviewIssue = {
      id: reviewIssueId,
      companyId,
      identifier: "ZQP-1",
      title: "Suspect review with user assignee and active company run",
      status: "in_review",
      assigneeAgentId: workerId,
      assigneeUserId: "user-1",
      createdByAgentId: null,
      conversationAgentId: null,
      conversationUserId: null,
      conversationState: null,
      executionPolicy: null,
      executionState: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      lastStatusDecisionId: null,
      updatedAt: now,
      externalConversationState: null,
    };

    const direct = await captureExecutedSql(() =>
      loadConsolidatedReviewAttentionFacts(db, companyId, [reviewIssueId], {
        loadIssues: false,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
        loadActiveRuns: false,
        loadActiveWakes: false,
        loadRunLinkedToolWakes: false,
        loadUndeliveredToolDeliveries: false,
        loadInteractions: false,
        loadStrandedRecoveryIssues: false,
        loadLivenessEscalations: false,
        skipUserNames: true,
      }),
    );
    expect(direct.queries).toHaveLength(0);

    const viaMap = await captureExecutedSql(() =>
      listIssueReviewAttentionMap(db, companyId, [preloadedReviewIssue], {
        preloaded: {
          reviewIssues: [preloadedReviewIssue],
          agents: [{ id: workerId, companyId, name: "Worker", role: "engineer", status: "idle", reportsTo: null }],
          activeRecoveryActions: [],
          pendingOrRevisionApprovals: [],
          pendingInteractions: [],
          activeRuns: shared.activeRuns,
          activeWakes: shared.activeWakes,
          livenessEscalationIssues: shared.livenessEscalationIssues,
          strandedRecoveryIssues: shared.strandedRecoveryIssues,
          undeliveredToolDeliveries: shared.undeliveredToolDeliveries,
          runLinkedToolWakes: shared.runLinkedToolWakes,
          deliveredToolContinuationCandidates: shared.deliveredToolContinuationCandidates,
          skipUserNames: true,
        },
      }),
    );
    expect(viaMap.queries).toHaveLength(0);
    expect(viaMap.result.get(reviewIssueId)?.state).toBe("covered");
  });

  it("keeps 0 DB queries for delivered tool-action continuations on an unbound live run and skips review joins when loadReviewFacts is false", async () => {
    const { companyId, workerId } = await seedCompany("DTC");
    const reviewIssueId = await insertIssue({
      companyId,
      identifier: "DTC-1",
      title: "Review with delivered continuation on unbound live run",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const unboundRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: unboundRunId,
      companyId,
      agentId: workerId,
      scopeKind: "company",
      issueId: null,
      nativeIssueId: null,
      status: "running",
      contextSnapshot: {},
    });
    const [interaction] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId,
        issueId: reviewIssueId,
        kind: "request_confirmation",
        status: "resolved",
        title: "Tool review",
        payload: { version: 1, prompt: "Approve?" },
      })
      .returning();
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
    const actionRequestId = randomUUID();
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
    await db.insert(toolActionDeliveries).values({
      actionRequestId,
      companyId,
      issueId: reviewIssueId,
      interactionId: interaction!.id,
      deliveredAt: new Date("2026-07-09T12:00:00.000Z"),
    });
    await db.insert(agentWakeupRequests).values({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      source: "automation",
      status: "completed",
      idempotencyKey: `tool-action-response:${actionRequestId}`,
      runId: unboundRunId,
      payload: {},
    });

    const blockedOnly = await captureExecutedSql(() =>
      loadSharedAttentionLivenessFacts(db, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: false,
      }),
    );
    expect(blockedOnly.result.strandedRecoveryIssues).toBeUndefined();
    expect(blockedOnly.result.undeliveredToolDeliveries).toBeUndefined();
    expect(blockedOnly.result.runLinkedToolWakes).toBeUndefined();
    expect(blockedOnly.result.deliveredToolContinuationCandidates).toBeUndefined();
    expect(blockedOnly.queries[0] ?? "").not.toContain("tool_action_deliveries");
    expect(blockedOnly.queries[0] ?? "").not.toContain("stranded_issue_recovery");

    const shared = await loadSharedAttentionLivenessFacts(db, companyId, {
      loadActiveChatEndpoints: false,
      loadReviewFacts: true,
    });
    expect(shared.runLinkedToolWakes?.map((w) => w.runId)).toContain(unboundRunId);
    expect(shared.deliveredToolContinuationCandidates?.map((d) => d.id)).toContain(actionRequestId);

    const now = new Date();
    const reviewRow = {
      id: reviewIssueId,
      companyId,
      identifier: "DTC-1",
      title: "Review with delivered continuation on unbound live run",
      status: "in_review",
      assigneeAgentId: workerId,
      assigneeUserId: null,
      createdByAgentId: null,
      conversationAgentId: null,
      conversationUserId: null,
      conversationState: null,
      executionPolicy: null,
      executionState: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      lastStatusDecisionId: null,
      updatedAt: now,
      externalConversationState: null,
    };
    const expected = await listIssueReviewAttentionMap(db, companyId, [reviewRow]);
    const actual = await captureExecutedSql(() =>
      listIssueReviewAttentionMap(db, companyId, [reviewRow], {
        preloaded: {
          reviewIssues: [reviewRow],
          agents: [{ id: workerId, companyId, name: "Worker", role: "engineer", status: "idle", reportsTo: null }],
          activeRecoveryActions: [],
          pendingOrRevisionApprovals: [],
          pendingInteractions: [],
          activeRuns: shared.activeRuns,
          activeWakes: shared.activeWakes,
          livenessEscalationIssues: shared.livenessEscalationIssues,
          strandedRecoveryIssues: shared.strandedRecoveryIssues,
          undeliveredToolDeliveries: shared.undeliveredToolDeliveries,
          runLinkedToolWakes: shared.runLinkedToolWakes,
          deliveredToolContinuationCandidates: shared.deliveredToolContinuationCandidates,
          skipUserNames: true,
        },
      }),
    );
    expect(actual.queries).toHaveLength(0);
    expect(actual.result.get(reviewIssueId)?.state).toBe("covered");
    expect(actual.result.get(reviewIssueId)?.paths.map((p) => ({ kind: p.kind, ref: p.ref }))).toEqual(
      expected.get(reviewIssueId)?.paths.map((p) => ({ kind: p.kind, ref: p.ref })),
    );
  });

  it("produces identical stranded_issue_recovery and undeliveredToolDeliveries classification between preloaded and un-preloaded paths", async () => {
    const { companyId, workerId } = await seedCompany("PAR");
    const strandedCoveredId = await insertIssue({
      companyId,
      identifier: "PAR-1",
      title: "Covered by stranded recovery",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const undeliveredCoveredId = await insertIssue({
      companyId,
      identifier: "PAR-2",
      title: "Covered by undelivered tool delivery",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const doneRecoveryStalledId = await insertIssue({
      companyId,
      identifier: "PAR-3",
      title: "Done recovery does not cover",
      status: "in_review",
      assigneeAgentId: workerId,
    });

    await db.insert(issues).values([
      {
        id: randomUUID(),
        companyId,
        identifier: "PAR-10",
        title: "Open stranded recovery",
        status: "todo",
        originKind: "stranded_issue_recovery",
        originId: strandedCoveredId,
      },
      {
        id: randomUUID(),
        companyId,
        identifier: "PAR-11",
        title: "Closed stranded recovery",
        status: "done",
        originKind: "stranded_issue_recovery",
        originId: doneRecoveryStalledId,
      },
    ]);

    const [interaction] = await db
      .insert(issueThreadInteractions)
      .values({
        companyId,
        issueId: undeliveredCoveredId,
        kind: "request_confirmation",
        status: "resolved",
        title: "Tool review",
        payload: { version: 1, prompt: "Approve?" },
      })
      .returning();
    const [invocation] = await db
      .insert(toolInvocations)
      .values({
        companyId,
        agentId: workerId,
        issueId: undeliveredCoveredId,
        toolName: "deploy_service",
        approvalState: "approved",
        status: "pending",
      })
      .returning();
    const actionRequestId = randomUUID();
    await db.insert(toolActionRequests).values({
      id: actionRequestId,
      companyId,
      invocationId: invocation!.id,
      issueId: undeliveredCoveredId,
      requestedByAgentId: workerId,
      status: "executing",
      canonicalArgumentsHash: `hash-${undeliveredCoveredId}`,
      canonicalArgumentsSummary: { type: "object" } as never,
    });
    await db.insert(toolActionDeliveries).values({
      actionRequestId,
      companyId,
      issueId: undeliveredCoveredId,
      interactionId: interaction!.id,
      deliveredAt: null,
    });

    const shared = await loadSharedAttentionLivenessFacts(db, companyId, {
      loadActiveChatEndpoints: false,
    });
    expect(shared.strandedRecoveryIssues?.map((r) => r.originId)).toContain(strandedCoveredId);
    expect(shared.strandedRecoveryIssues?.map((r) => r.originId)).not.toContain(doneRecoveryStalledId);
    expect(shared.undeliveredToolDeliveries?.map((d) => d.issueId)).toContain(undeliveredCoveredId);

    const now = new Date();
    const makeRow = (id: string, identifier: string, title: string) => ({
      id,
      companyId,
      identifier,
      title,
      status: "in_review",
      assigneeAgentId: workerId,
      assigneeUserId: null,
      createdByAgentId: null,
      conversationAgentId: null,
      conversationUserId: null,
      conversationState: null,
      executionPolicy: null,
      executionState: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      lastStatusDecisionId: null,
      updatedAt: now,
      externalConversationState: null,
    });
    const reviewRows = [
      makeRow(strandedCoveredId, "PAR-1", "Covered by stranded recovery"),
      makeRow(undeliveredCoveredId, "PAR-2", "Covered by undelivered tool delivery"),
      makeRow(doneRecoveryStalledId, "PAR-3", "Done recovery does not cover"),
    ];

    const unpreloaded = await listIssueReviewAttentionMap(db, companyId, reviewRows);
    const { result: preloadedResult, queries } = await captureExecutedSql(() =>
      listIssueReviewAttentionMap(db, companyId, reviewRows, {
        preloaded: {
          reviewIssues: reviewRows,
          agents: [{ id: workerId, companyId, name: "Worker", role: "engineer", status: "idle", reportsTo: null }],
          activeRecoveryActions: [],
          pendingOrRevisionApprovals: [],
          pendingInteractions: [],
          activeRuns: shared.activeRuns,
          activeWakes: shared.activeWakes,
          livenessEscalationIssues: shared.livenessEscalationIssues,
          strandedRecoveryIssues: shared.strandedRecoveryIssues,
          undeliveredToolDeliveries: shared.undeliveredToolDeliveries,
          runLinkedToolWakes: shared.runLinkedToolWakes,
          skipUserNames: true,
        },
      }),
    );

    expect(queries).toHaveLength(0);
    for (const id of [strandedCoveredId, undeliveredCoveredId, doneRecoveryStalledId]) {
      const expected = unpreloaded.get(id);
      const actual = preloadedResult.get(id);
      expect(actual?.state).toBe(expected?.state);
      expect(actual?.paths.map((p) => ({ kind: p.kind, ref: p.ref }))).toEqual(
        expected?.paths.map((p) => ({ kind: p.kind, ref: p.ref })),
      );
    }
    expect(preloadedResult.get(strandedCoveredId)?.state).toBe("covered");
    expect(preloadedResult.get(undeliveredCoveredId)?.state).toBe("covered");
    expect(preloadedResult.get(doneRecoveryStalledId)?.state).toBe("stalled");
  });

  it("materializes empty undelivered tool deliveries and delivered continuation request IDs before 5-table joins", async () => {
    const { companyId, workerId } = await seedCompany("MAT");
    const reviewIssueId = await insertIssue({
      companyId,
      identifier: "MAT-1",
      title: "In-review issue with no tool deliveries",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const livenessEscalationId = randomUUID();
    const strandedRecoveryId = randomUUID();
    await db.insert(issues).values([
      {
        id: livenessEscalationId,
        companyId,
        identifier: "MAT-2",
        title: "Active liveness escalation",
        status: "todo",
        originKind: "harness_liveness_escalation",
        originId: `${companyId}:${reviewIssueId}`,
      },
      {
        id: strandedRecoveryId,
        companyId,
        identifier: "MAT-3",
        title: "Active stranded recovery",
        status: "todo",
        originKind: "stranded_issue_recovery",
        originId: reviewIssueId,
      },
    ]);

    const capturedParams: unknown[][] = [];
    const queries: string[] = [];
    const origUnsafe = db.$client.unsafe;
    (db.$client as unknown as { unsafe: (...args: unknown[]) => unknown }).unsafe = function (...args: unknown[]) {
      if (typeof args[0] === "string") {
        queries.push(args[0]);
        capturedParams.push(Array.isArray(args[1]) ? args[1] : []);
      }
      return Reflect.apply(origUnsafe, this, args);
    };
    let shared: Awaited<ReturnType<typeof loadSharedAttentionLivenessFacts>>;
    let consolidated: Awaited<ReturnType<typeof loadConsolidatedReviewAttentionFacts>>;
    try {
      shared = await loadSharedAttentionLivenessFacts(db, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: true,
      });
      consolidated = await loadConsolidatedReviewAttentionFacts(db, companyId, [reviewIssueId], {
        loadIssues: false,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
        loadActiveRuns: false,
        loadActiveWakes: false,
        loadRunLinkedToolWakes: false,
        loadUndeliveredToolDeliveries: true,
        loadInteractions: false,
        loadStrandedRecoveryIssues: false,
        loadLivenessEscalations: false,
        skipUserNames: true,
      });
    } finally {
      (db.$client as unknown as { unsafe: unknown }).unsafe = origUnsafe;
    }

    expect(shared.undeliveredToolDeliveries).toEqual([]);
    expect(shared.deliveredToolContinuationCandidates).toEqual([]);
    expect(shared.livenessEscalationIssues.map((row) => row.id)).toEqual([livenessEscalationId]);
    expect(shared.strandedRecoveryIssues?.map((row) => row.id)).toEqual([strandedRecoveryId]);
    expect(consolidated.undeliveredToolDeliveries).toEqual([]);

    const sharedIdx = queries.findIndex((q) => q.includes("_shared_live_runs as materialized"));
    expect(sharedIdx).toBeGreaterThanOrEqual(0);
    const sharedSql = queries[sharedIdx]!;
    expect(sharedSql).toContain("_shared_undelivered_tool_deliveries as materialized");
    expect(sharedSql).toContain("_shared_delivered_tool_request_ids as materialized");

    const consolidatedIdx = queries.findIndex(
      (q) => q.includes("_bundle") && q.includes("_undelivered_tool_deliveries as materialized"),
    );
    expect(consolidatedIdx).toBeGreaterThanOrEqual(0);
    const consolidatedSql = queries[consolidatedIdx]!;
    expect(consolidatedSql).toContain("tool_action_requests.issue_id = any(");

    type PlanNode = {
      "Node Type"?: string;
      "Index Name"?: string;
      "CTE Name"?: string;
      "Relation Name"?: string;
      "Subplan Name"?: string;
      "Actual Rows"?: number;
      "Actual Loops"?: number;
      Plans?: PlanNode[];
    };
    const collectPlanNodes = (root: PlanNode): PlanNode[] => {
      const nodes: PlanNode[] = [root];
      for (const child of root.Plans ?? []) nodes.push(...collectPlanNodes(child));
      return nodes;
    };
    const extractRootPlan = (rows: unknown): PlanNode => {
      const first = (rows as Array<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>)[0];
      return first!["QUERY PLAN"][0]!.Plan;
    };

    const sharedExplain = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      return tx.unsafe(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${sharedSql}`,
        capturedParams[sharedIdx] as never[],
      );
    });
    const sharedNodes = collectPlanNodes(extractRootPlan(sharedExplain));
    const recoveryIndexNames = new Set(
      sharedNodes
        .map((n) => n["Index Name"])
        .filter((name): name is string => typeof name === "string"),
    );
    expect(recoveryIndexNames.has("issues_active_liveness_recovery_incident_uq")).toBe(true);
    expect(recoveryIndexNames.has("issues_active_stranded_issue_recovery_uq")).toBe(true);
    expect(
      sharedNodes.filter((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "issues"),
    ).toEqual([]);
    const sharedUndeliveredScan = sharedNodes.find(
      (n) => n["Node Type"] === "CTE Scan" && n["CTE Name"] === "_shared_undelivered_tool_deliveries",
    );
    const sharedDeliveredScan = sharedNodes.find(
      (n) => n["Node Type"] === "CTE Scan" && n["CTE Name"] === "_shared_delivered_tool_request_ids",
    );
    expect(sharedUndeliveredScan?.["Actual Rows"]).toBe(0);
    expect(sharedDeliveredScan?.["Actual Rows"]).toBe(0);

    const assertZeroExecutionsInSubplanForCte = (nodes: PlanNode[], cteName: string, relations: string[]) => {
      const subplan = nodes.find(
        (n) =>
          typeof n["Subplan Name"] === "string" &&
          collectPlanNodes(n).some((c) => c["Node Type"] === "CTE Scan" && c["CTE Name"] === cteName),
      );
      expect(subplan).toBeTruthy();
      const subplanNodes = collectPlanNodes(subplan!);
      for (const rel of relations) {
        const relScans = subplanNodes.filter((n) => n["Relation Name"] === rel);
        for (const scan of relScans) {
          expect(scan["Actual Loops"] ?? 0).toBe(0);
        }
      }
    };

    assertZeroExecutionsInSubplanForCte(sharedNodes, "_shared_live_runs", [
      "agent_wakeup_requests",
      "tool_action_requests",
    ]);
    assertZeroExecutionsInSubplanForCte(sharedNodes, "_shared_undelivered_tool_deliveries", [
      "tool_action_requests",
      "issue_thread_interactions",
      "issues",
      "agents",
    ]);
    assertZeroExecutionsInSubplanForCte(sharedNodes, "_shared_delivered_tool_request_ids", [
      "tool_action_deliveries",
      "tool_action_requests",
      "issue_thread_interactions",
      "issues",
      "agents",
    ]);

    const consolidatedExplain = await db.$client.unsafe(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${consolidatedSql}`,
      capturedParams[consolidatedIdx] as never[],
    );
    const consolidatedNodes = collectPlanNodes(extractRootPlan(consolidatedExplain));
    const consolidatedUndeliveredScan = consolidatedNodes.find(
      (n) => n["Node Type"] === "CTE Scan" && n["CTE Name"] === "_undelivered_tool_deliveries",
    );
    expect(consolidatedUndeliveredScan?.["Actual Rows"]).toBe(0);
    assertZeroExecutionsInSubplanForCte(consolidatedNodes, "_undelivered_tool_deliveries", [
      "issue_thread_interactions",
      "issues",
      "agents",
    ]);
  });

  it("avoids detoasting heartbeat_runs.context_snapshot in loadSharedAttentionLivenessFacts when no active agent-owned recovery actions exist", async () => {
    const { companyId, workerId } = await seedCompany("TLF");
    const issueId = await insertIssue({ companyId, identifier: "TLF-1", title: "Live run issue", status: "in_review", assigneeAgentId: workerId });
    const runId = randomUUID();
    const recoveryActionId = randomUUID();
    const bigBlob = "x".repeat(48_000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: workerId,
      scopeKind: "issue",
      nativeIssueId: issueId,
      status: "running",
      contextSnapshot: { issueId, recoveryActionId, padding: bigBlob },
    });

    const readToastBlocks = async () => {
      await db.$client.unsafe("SELECT pg_stat_force_next_flush()");
      const [row] = await db.$client<{ total: string }[]>`
        SELECT (coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0))::text AS total
        FROM pg_statio_user_tables
        WHERE relname = 'heartbeat_runs'
      `;
      return Number(row?.total ?? 0);
    };

    const beforeNoRecovery = await readToastBlocks();
    const withoutRecovery = await loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: false });
    const afterNoRecovery = await readToastBlocks();
    expect(withoutRecovery.activeRuns.find((row) => row.id === runId)).toMatchObject({ issueId, recoveryActionId: null });
    expect(afterNoRecovery - beforeNoRecovery).toBe(0);

    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: issueId,
      kind: "agent_action",
      status: "active",
      ownerType: "agent",
      ownerAgentId: workerId,
      cause: "workspace_restore",
      fingerprint: `tlf:${recoveryActionId}`,
      evidence: {},
      nextAction: "Resume run",
    });

    const withRecovery = await loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: false });
    expect(withRecovery.activeRuns.find((row) => row.id === runId)).toMatchObject({ issueId, recoveryActionId });
  });
});
