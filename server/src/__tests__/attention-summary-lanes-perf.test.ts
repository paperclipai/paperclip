import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatMessageLinks,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  runIdentityContexts,
  statusDecisions,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  loadConsolidatedReviewAttentionFacts,
  loadSharedAttentionLivenessFacts,
} from "../services/issue-review-attention-queries.js";
import { issueService } from "../services/issues.js";
import { listExternalReviewWaits } from "../services/native-runtime/external-review-wait.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  captureClientQueries,
  explainGenericPlan,
  explainGenericPlanTree,
  flattenRawPlan,
} from "./helpers/query-plan.js";

describeAttentionEmbeddedPostgres("attention summary lanes: review_liveness TOAST & external-wait RTT reductions", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = h.db;
  });
  const { seedCompany, insertIssue } = h;

  it("reads zero heartbeat_runs TOAST buffers for normal live runs in loadSharedAttentionLivenessFacts while preserving recoveryActionId and wake payload parity", async () => {
    const { companyId, workerId } = await seedCompany("RLT");
    const nativeIssueId = await insertIssue({ companyId, identifier: "RLT-1", title: "Native live", status: "in_review" });
    const recoveryIssueId = await insertIssue({ companyId, identifier: "RLT-2", title: "Recovery live", status: "in_review" });
    const wakeIssueId = await insertIssue({ companyId, identifier: "RLT-3", title: "Wake issue", status: "in_review" });
    const nestedWakeIssueId = await insertIssue({ companyId, identifier: "RLT-4", title: "Nested wake issue", status: "in_review" });
    const recoveryActionId = randomUUID();
    const wakeRecoveryActionId = randomUUID();
    const at = new Date("2026-07-09T12:00:00.000Z");

    // Incompressible >64KB JSONB blob forces out-of-line TOAST storage in Postgres.
    const incompressibleBlob = Array.from(
      { length: 16_000 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");

    const normalLiveRunIds = Array.from({ length: 6 }, () => randomUUID());
    const recoveryLiveRunId = randomUUID();

    // Seed an active agent-owned recovery action so `_shared_live_recovery_runs`
    // evaluates `heartbeat_runs_company_live_recovery_action_idx` while STILL
    // avoiding TOAST reads on the 6 normal live runs.
    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: recoveryIssueId,
      kind: "requeue_run",
      status: "active",
      ownerType: "agent",
      ownerAgentId: workerId,
      cause: "liveness_stall",
      fingerprint: `rlt-${recoveryActionId}`,
      evidence: {},
      nextAction: "retry",
      createdAt: at,
      updatedAt: at,
    });

    await db.insert(heartbeatRuns).values([
      ...normalLiveRunIds.map((id) => ({
        id,
        companyId,
        agentId: workerId,
        scopeKind: "issue" as const,
        nativeIssueId,
        status: "running",
        contextSnapshot: { blob: incompressibleBlob },
        createdAt: at,
        updatedAt: at,
      })),
      {
        id: recoveryLiveRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue" as const,
        nativeIssueId: recoveryIssueId,
        status: "queued",
        contextSnapshot: { recoveryActionId, blob: incompressibleBlob },
        createdAt: at,
        updatedAt: at,
      },
    ]);

    const directWakeId = randomUUID();
    const nestedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      {
        id: directWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        triggerDetail: "system",
        status: "queued",
        payload: { issueId: wakeIssueId, recoveryActionId: wakeRecoveryActionId, blob: incompressibleBlob },
        requestedAt: at,
        createdAt: at,
        updatedAt: at,
      },
      {
        id: nestedWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        triggerDetail: "system",
        status: "deferred_issue_execution",
        payload: { _paperclipWakeContext: { taskId: nestedWakeIssueId } },
        requestedAt: at,
        createdAt: at,
        updatedAt: at,
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs, agent_wakeup_requests");

    const { result, queries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
    );
    expect(queries).toHaveLength(1);

    // Exact parity for normal live runs, recovery live run, and both wake payload shapes:
    const liveRunById = new Map(result.activeRuns.map((row) => [row.id, row]));
    for (const id of normalLiveRunIds) {
      expect(liveRunById.get(id)).toMatchObject({ issueId: nativeIssueId, recoveryActionId: null, status: "running" });
    }
    expect(liveRunById.get(recoveryLiveRunId)).toMatchObject({
      issueId: recoveryIssueId,
      recoveryActionId,
      status: "queued",
    });

    const wakeById = new Map(result.activeWakes.map((row) => [row.id, row]));
    expect(wakeById.get(directWakeId)).toMatchObject({
      issueId: wakeIssueId,
      payloadIssueId: wakeIssueId,
      recoveryActionId: wakeRecoveryActionId,
    });
    expect(wakeById.get(nestedWakeId)).toMatchObject({
      issueId: nestedWakeIssueId,
      payloadIssueId: null,
      recoveryActionId: null,
    });

    // Under force_generic_plan (with seqscan disabled for the small test table),
    // _shared_live_recovery_runs uses the partial index
    // `heartbeat_runs_company_live_recovery_action_idx`.
    const genericPlan = await explainGenericPlan(db, queries[0]!, { disableSeqScan: true });
    expect(JSON.stringify(genericPlan)).toContain("heartbeat_runs_company_live_recovery_action_idx");

    // Remove the recovery run and measure buffer reads synchronously via
    // EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) against an intentional control
    // query that reads `context_snapshot ->> 'recoveryActionId'` directly.
    await db.execute(sql`delete from ${heartbeatRuns} where ${heartbeatRuns.id} = ${recoveryLiveRunId}`);
    await db.execute(sql`delete from ${agentWakeupRequests} where ${agentWakeupRequests.companyId} = ${companyId}`);

    const { queries: liveOnlyQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: false }),
    );
    expect(liveOnlyQueries).toHaveLength(1);

    const measureSharedBuffers = async (queryText: string, params: unknown[]) =>
      db.$client.begin(async (tx) => {
        // Force index plans (as on production-sized `heartbeat_runs` tables) so
        // the tiny 6-row test table uses `heartbeat_runs_company_live_recovery_action_idx`.
        await tx.unsafe("SET LOCAL enable_seqscan = off");
        const rows = (await tx.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
          params as never[],
        )) as Array<{ "QUERY PLAN": Array<{ Plan?: { "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number } }> }>;
        const rootPlan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
        return (rootPlan?.["Shared Hit Blocks"] ?? 0) + (rootPlan?.["Shared Read Blocks"] ?? 0);
      });

    const optimizedBuffers = await measureSharedBuffers(liveOnlyQueries[0]!.query, liveOnlyQueries[0]!.params);
    const controlBuffers = await measureSharedBuffers(
      `select id, context_snapshot ->> 'recoveryActionId' from heartbeat_runs where company_id = $1 and status IN ('queued', 'running')`,
      [companyId],
    );
    // 6 live runs x ~128KB TOASTed context_snapshot reads >= 80 TOAST blocks when detoasted!
    expect(controlBuffers).toBeGreaterThanOrEqual(80);
    // Optimized _shared_live_runs avoids detoasting context_snapshot completely:
    expect(optimizedBuffers).toBeLessThan(controlBuffers / 3);
    expect(optimizedBuffers).toBeLessThan(30);
  });

  it("skips the 7-table GitHub inherited review query when no chat_github_reviews exist while still enforcing provenance revocation", async () => {
    const { companyId, workerId } = await seedCompany("EXW");
    const at = new Date("2026-07-09T12:00:00.000Z");

    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const principalId = randomUUID();
    const okIssueId = await insertIssue({
      companyId,
      identifier: "EXW-1",
      title: "Slack external wait",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const revokedIssueId = await insertIssue({
      companyId,
      identifier: "EXW-2",
      title: "Revoked provenance external wait",
      status: "in_review",
      assigneeAgentId: workerId,
    });

    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "EXW Slack App",
      type: "chat",
      createdAt: at,
      updatedAt: at,
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "EXW Slack",
      uid: `exw-slack-${connectionId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      createdAt: at,
      updatedAt: at,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      publicId: `exw-ep-${endpointId}`,
      assignedAgentId: workerId,
      provider: "slack",
      providerAccountId: "T-EXW",
      status: "active",
      allowDirectMessages: true,
      allowGroupChats: true,
      allowUnlinkedPeople: true,
      createdAt: at,
      updatedAt: at,
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "T-EXW",
      externalId: "U-EXW",
      displayName: "Alice",
      createdAt: at,
      updatedAt: at,
    });

    const seedWaitingIssue = async (issueId: string, breakProvenance: boolean) => {
      const conversationId = randomUUID();
      const commentId = randomUUID();
      const deliveryId = randomUUID();
      const runId = randomUUID();
      const decisionId = randomUUID();
      const identityContextId = randomUUID();

      await db.insert(chatConversations).values({
        id: conversationId,
        companyId,
        endpointId,
        issueId,
        externalConversationId: `C-${issueId}`,
        externalThreadId: `slack:${issueId}`,
        externalLabel: "Direct message",
        isDirectMessage: true,
        state: "waiting",
        createdAt: at,
        updatedAt: at,
      });
      await db.insert(issueComments).values({
        id: commentId,
        companyId,
        issueId,
        authorType: "user",
        body: "Waiting on Slack reply",
        createdAt: at,
        updatedAt: at,
      });
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId,
        endpointId,
        conversationId,
        principalId,
        providerEventId: `evt:${issueId}`,
        deduplicationKey: `dedup:${issueId}`,
        eventKind: "message",
        normalizedEvent: {},
        state: "processed",
        receivedAt: at,
        processedAt: at,
        updatedAt: at,
      });
      await db.insert(chatMessageLinks).values({
        companyId,
        endpointId,
        conversationId,
        deliveryId,
        commentId,
        direction: "inbound",
        providerMessageId: `msg:${issueId}`,
        createdAt: at,
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: workerId,
        scopeKind: "issue" as const,
        nativeIssueId: issueId,
        status: "succeeded",
        responsibleUserId: "user-1",
        activeIdentityContextId: identityContextId,
        contextSnapshot: {
          source: "chat:slack",
          paperclipHarnessCheckedOut: true,
          wakeCommentId: commentId,
          wakeCommentIds: [commentId],
        },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      });
      await db.insert(runIdentityContexts).values({
        id: identityContextId,
        companyId,
        runId,
        revision: 1,
        cause: "chat_message",
        correlationId: `corr:${issueId}`,
        status: "accepted",
        // Mismatched responsibleUserId triggers provenance revocation!
        responsibleUserId: breakProvenance ? "user-other" : "user-1",
        messageId: commentId,
        createdAt: at,
      });
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.insert(statusDecisions).values({
          id: decisionId,
          companyId,
          issueId,
          runId,
          assessmentId: randomUUID(),
          decisionVersion: 1,
          policyVersion: "v1",
          fromStatus: "in_progress",
          toStatus: "in_review",
          applicationState: "applied",
          reasonCode: "external_chat_response_waiting",
          decisionJson: {},
          decisionDigest: `digest:${issueId}`,
          createdAt: at,
        });
      });
      await db.execute(sql`
        update ${issues}
        set last_status_decision_id = ${decisionId}
        where ${issues.id} = ${issueId}
      `);
    };

    await seedWaitingIssue(okIssueId, false);
    await seedWaitingIssue(revokedIssueId, true);

    const { result, queries } = await captureClientQueries(db, () =>
      listExternalReviewWaits(db, companyId, [okIssueId, revokedIssueId], {
        activeEndpoints: [{ id: endpointId, assignedAgentId: workerId }],
      }),
    );

    // Authorized non-revoked wait passes; broken-provenance wait is still revoked!
    expect(result.map((row) => row.issueId)).toEqual([okIssueId]);

    // 7-table readInheritedReviewsForKeys query is completely skipped when no chat_github_reviews exist!
    expect(queries.some((q) => q.query.includes("inherited_github_endpoints"))).toBe(false);
    expect(queries.some((q) => q.query.includes("chat_actions"))).toBe(false);
    // Total statements: 1 candidates + 1 provenance walk + 1 chat_bound_run_auth_batch = 3!
    expect(queries).toHaveLength(3);
  });

  it("avoids detoasting agent_wakeup_requests.payload across thousands of deferred_issue_execution wakes in shared and consolidated liveness reads", async () => {
    const { companyId, workerId } = await seedCompany("WKT");
    const reviewIssueId = await insertIssue({
      companyId,
      identifier: "WKT-REV-1",
      title: "Review covered by queued wake",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const blockedRootId = await insertIssue({
      companyId,
      identifier: "WKT-BLK-ROOT",
      title: "Blocked root",
      status: "blocked",
      assigneeAgentId: workerId,
    });
    const explicitBlockerId = await insertIssue({
      companyId,
      identifier: "WKT-BLK-DEP",
      title: "Explicit blocker with deferred wake",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: explicitBlockerId,
      relatedIssueId: blockedRootId,
      type: "blocks",
    });
    const blockedParentId = await insertIssue({
      companyId,
      identifier: "WKT-BLK-PARENT",
      title: "Blocked parent",
      status: "blocked",
      assigneeAgentId: workerId,
    });
    const childBlockerId = await insertIssue({
      companyId,
      identifier: "WKT-BLK-CHILD",
      title: "Child task with deferred wake",
      status: "todo",
      parentId: blockedParentId,
      assigneeAgentId: workerId,
    });
    const recoveryOwnerIssueId = await insertIssue({
      companyId,
      identifier: "WKT-REC-LEAF",
      title: "Leaf issue with active recovery wake",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    const recoveryBlockedRootId = await insertIssue({
      companyId,
      identifier: "WKT-REC-ROOT",
      title: "Blocked root waiting on recovery wake",
      status: "blocked",
      assigneeAgentId: workerId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: recoveryOwnerIssueId,
      relatedIssueId: recoveryBlockedRootId,
      type: "blocks",
    });
    const recoveryActionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: recoveryOwnerIssueId,
      kind: "requeue_run",
      status: "active",
      ownerType: "agent",
      ownerAgentId: workerId,
      cause: "liveness_stall",
      fingerprint: `wkt-${recoveryActionId}`,
      evidence: {},
      nextAction: "retry",
    });

    const toastBlob = Array.from(
      { length: 4_500 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");

    // Seed 1,500 unrelated deferred_issue_execution wakes with 36KB incompressible TOASTed payloads
    // (on non-candidate todo/in_progress/done tasks) plus 1,500 historical completed wakes.
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'assignment',
        CASE WHEN g <= 1500 THEN 'deferred_issue_execution' ELSE 'completed' END,
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 3000) AS g
    `);

    const reviewWakeId = randomUUID();
    const explicitBlockerWakeId = randomUUID();
    const childBlockerWakeId = randomUUID();
    const recoveryWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      {
        id: reviewWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "queued",
        payload: { issueId: reviewIssueId, blob: toastBlob },
      },
      {
        id: explicitBlockerWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "deferred_issue_execution",
        payload: { issueId: explicitBlockerId, blob: toastBlob },
      },
      {
        id: childBlockerWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "deferred_issue_execution",
        payload: { issueId: childBlockerId, blob: toastBlob },
      },
      {
        id: recoveryWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "queued",
        payload: { issueId: recoveryOwnerIssueId, recoveryActionId },
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE issues, issue_relations, issue_recovery_actions, agent_wakeup_requests");

    const { result: shared, queries: sharedQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: true,
      }),
    );
    expect(sharedQueries).toHaveLength(1);

    const wakeIds = new Set(shared.activeWakes.map((w) => w.id));
    expect(wakeIds.has(reviewWakeId)).toBe(true);
    expect(wakeIds.has(explicitBlockerWakeId)).toBe(true);
    expect(wakeIds.has(childBlockerWakeId)).toBe(true);
    expect(wakeIds.has(recoveryWakeId)).toBe(true);

    // Exact blocker & review classification parity against standalone unpreloaded calls:
    const svc = issueService(db);
    const blockedRoots = [
      { id: blockedRootId, companyId, parentId: null, identifier: "WKT-BLK-ROOT", title: "Blocked root", status: "blocked", executionRunId: null, assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedParentId, companyId, parentId: null, identifier: "WKT-BLK-PARENT", title: "Blocked parent", status: "blocked", executionRunId: null, assigneeAgentId: workerId, assigneeUserId: null },
      { id: recoveryBlockedRootId, companyId, parentId: null, identifier: "WKT-REC-ROOT", title: "Blocked root waiting on recovery wake", status: "blocked", executionRunId: null, assigneeAgentId: workerId, assigneeUserId: null },
    ];
    const standaloneBlockers = await svc.listBlockerAttentionBatch(companyId, blockedRoots);
    const preloadedBlockers = await svc.listBlockerAttentionBatch(companyId, blockedRoots, db, {
      preloaded: {
        activeRuns: shared.activeRuns,
        activeWakes: shared.activeWakes,
        pendingInteractions: [],
        pendingOrRevisionApprovals: [],
        livenessEscalationIssues: shared.livenessEscalationIssues,
        activeRecoveryActions: [
          {
            id: recoveryActionId,
            companyId,
            sourceIssueId: recoveryOwnerIssueId,
            status: "active",
            ownerType: "agent",
            ownerAgentId: workerId,
            ownerUserId: null,
          },
        ],
        agents: [{ id: workerId, companyId, status: "idle" }],
      },
    });
    for (const root of blockedRoots) {
      expect(preloadedBlockers.attention.get(root.id)).toEqual(standaloneBlockers.attention.get(root.id));
      expect(preloadedBlockers.attention.get(root.id)?.state).toBe("covered");
    }

    // Also verify consolidated standalone path across 65 review IDs (large enough that an unfenced
    // `= ANY(ids)` would degrade to a Bitmap Heap Scan + TOAST detoast on PG17):
    const extraReviewIds = Array.from({ length: 64 }, () => randomUUID());
    const { result: consolidated, queries: consolidatedQueries } = await captureClientQueries(db, () =>
      loadConsolidatedReviewAttentionFacts(db, companyId, [reviewIssueId, ...extraReviewIds], {
        loadIssues: false,
        loadAgents: false,
        loadApprovals: false,
        loadRecoveryActions: false,
        loadActiveRuns: false,
        loadActiveWakes: true,
        loadRunLinkedToolWakes: false,
        loadUndeliveredToolDeliveries: false,
        loadInteractions: false,
        loadStrandedRecoveryIssues: false,
        loadLivenessEscalations: false,
        skipUserNames: true,
      }),
    );
    expect(consolidatedQueries).toHaveLength(1);
    expect(consolidated.activeWakes.map((w) => w.id)).toEqual([reviewWakeId]);

    const measureBuffers = async (queryText: string, params: unknown[], forceGeneric: boolean) => {
      const plan = forceGeneric
        ? await explainGenericPlanTree(db, { query: queryText, params })
        : await db.$client.begin(async (tx) => {
            await tx.unsafe("SET LOCAL plan_cache_mode = auto");
            const rows = (await tx.unsafe(
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
              params as never[],
            )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
            return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
          });
      return {
        buffers: Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0),
        json: JSON.stringify(plan),
      };
    };

    const sharedAuto = await measureBuffers(sharedQueries[0]!.query, sharedQueries[0]!.params, false);
    const sharedGeneric = await measureBuffers(sharedQueries[0]!.query, sharedQueries[0]!.params, true);
    const consolidatedGeneric = await measureBuffers(
      consolidatedQueries[0]!.query,
      consolidatedQueries[0]!.params,
      true,
    );
    const controlUnfenced = await measureBuffers(
      `SELECT id, payload ->> 'issueId' AS "issueId", payload ->> 'recoveryActionId' AS "recoveryActionId"
       FROM agent_wakeup_requests
       WHERE company_id = $1 AND status IN ('queued', 'deferred_issue_execution', 'claimed')`,
      [companyId],
      true,
    );

    expect(sharedAuto.json).toContain("agent_wakeup_requests_company_active_issue_idx");
    expect(sharedGeneric.json).toContain("agent_wakeup_requests_company_active_issue_idx");
    expect(sharedGeneric.json).toContain("agent_wakeup_requests_company_active_recovery_action_idx");
    expect(sharedGeneric.json).toContain("agent_wakeup_requests_company_active_null_issue_idx");
    expect(consolidatedGeneric.json).toContain("agent_wakeup_requests_company_active_issue_idx");

    // Control scan detoasts all 1,503 36KB payloads (> 10,000 buffers), while both
    // shared and consolidated index-fenced reads stay below 300 buffers (> 35x reduction).
    expect(controlUnfenced.buffers).toBeGreaterThan(10_000);
    expect(sharedAuto.buffers).toBeLessThan(300);
    expect(sharedGeneric.buffers).toBeLessThan(300);
    expect(consolidatedGeneric.buffers).toBeLessThan(300);
  });

  it("skips full-company blocked/child issue scans in loadSharedAttentionLivenessFacts when active issue wakes are empty or sparse", async () => {
    const { companyId, workerId } = await seedCompany("SWS");
    const rootParentId = await insertIssue({
      companyId,
      identifier: "SWS-ROOT",
      title: "Parent task",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    const reviewIssueId = await insertIssue({
      companyId,
      identifier: "SWS-REV",
      title: "Review task",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const blockedParentId = await insertIssue({
      companyId,
      identifier: "SWS-BLK-P",
      title: "Blocked parent",
      status: "blocked",
      assigneeAgentId: workerId,
    });
    const childBlockerId = await insertIssue({
      companyId,
      parentId: blockedParentId,
      identifier: "SWS-CHILD",
      title: "Child blocker",
      status: "in_progress",
      assigneeAgentId: workerId,
    });
    const explicitBlockerId = await insertIssue({
      companyId,
      identifier: "SWS-EXP-BLK",
      title: "Root todo blocker linked via blocks relation",
      status: "todo",
      assigneeAgentId: workerId,
    });
    const doneNonCandidateId = await insertIssue({
      companyId,
      identifier: "SWS-DONE",
      title: "Settled done task",
      status: "done",
      assigneeAgentId: workerId,
    });
    await db.insert(issueRelations).values([
      {
        companyId,
        issueId: explicitBlockerId,
        relatedIssueId: blockedParentId,
        type: "blocks",
      },
      {
        companyId,
        issueId: doneNonCandidateId,
        relatedIssueId: blockedParentId,
        type: "blocks",
      },
    ]);

    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'SWS-B-' || g,
        'Blocked ' || g,
        'blocked',
        ${workerId}::uuid
      FROM generate_series(1, 3000) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, parent_id, identifier, title, status, assignee_agent_id)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${rootParentId}::uuid,
        'SWS-C-' || g,
        'Child ' || g,
        CASE WHEN g % 2 = 0 THEN 'todo' ELSE 'in_progress' END,
        ${workerId}::uuid
      FROM generate_series(1, 1500) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'assignment',
        'completed',
        jsonb_build_object('issueId', ${rootParentId}::text)
      FROM generate_series(1, 500) AS g
    `);
    await db.$client.unsafe("ANALYZE issues, issue_relations, agent_wakeup_requests");

    const measureBuffers = async (queryText: string, params: unknown[], forceGeneric: boolean) => {
      const plan = forceGeneric
        ? await explainGenericPlanTree(db, { query: queryText, params })
        : await db.$client.begin(async (tx) => {
            await tx.unsafe("SET LOCAL plan_cache_mode = auto");
            const rows = (await tx.unsafe(
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
              params as never[],
            )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
            return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
          });
      return Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
    };

    const { result: emptyResult, queries: emptyQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: true,
      }),
    );
    expect(emptyResult.activeWakes).toEqual([]);
    const emptyAutoBuffers = await measureBuffers(emptyQueries[0]!.query, emptyQueries[0]!.params, false);
    const emptyGenericBuffers = await measureBuffers(emptyQueries[0]!.query, emptyQueries[0]!.params, true);
    expect(emptyAutoBuffers).toBeLessThan(40);
    expect(emptyGenericBuffers).toBeLessThan(40);

    const toastBlob = Array.from(
      { length: 4_500 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");
    const reviewWakeId = randomUUID();
    const childWakeId = randomUUID();
    const explicitBlockerWakeId = randomUUID();
    const doneNonCandidateWakeId = randomUUID();
    const malformedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      {
        id: reviewWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "queued",
        payload: { issueId: reviewIssueId, blob: toastBlob },
      },
      {
        id: childWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "deferred_issue_execution",
        payload: { issueId: childBlockerId, blob: toastBlob },
      },
      {
        id: explicitBlockerWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "deferred_issue_execution",
        payload: { issueId: explicitBlockerId, blob: toastBlob },
      },
      {
        id: doneNonCandidateWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "queued",
        payload: { issueId: doneNonCandidateId, blob: toastBlob },
      },
      {
        id: malformedWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "queued",
        payload: { issueId: "not-a-canonical-uuid", blob: toastBlob },
      },
    ]);
    await db.$client.unsafe("ANALYZE agent_wakeup_requests");

    const { result: sparseResult, queries: sparseQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: true,
      }),
    );
    expect(sparseResult.activeWakes.map((w) => w.id).sort()).toEqual(
      [childWakeId, explicitBlockerWakeId, reviewWakeId].sort(),
    );
    expect(sparseResult.activeWakes.find((w) => w.id === reviewWakeId)).toMatchObject({
      issueId: reviewIssueId,
      payloadIssueId: reviewIssueId,
      recoveryActionId: null,
    });
    expect(sparseResult.activeWakes.find((w) => w.id === childWakeId)).toMatchObject({
      issueId: childBlockerId,
      payloadIssueId: childBlockerId,
      recoveryActionId: null,
    });
    expect(sparseResult.activeWakes.find((w) => w.id === explicitBlockerWakeId)).toMatchObject({
      issueId: explicitBlockerId,
      payloadIssueId: explicitBlockerId,
      recoveryActionId: null,
    });

    const unguardedCandidateScanBuffers = await measureBuffers(
      `SELECT count(*)
       FROM (
         SELECT id::text AS "issueId" FROM issues WHERE company_id = $1 AND status IN ('in_review', 'blocked')
         UNION ALL
         SELECT id::text AS "issueId" FROM issues WHERE company_id = $1 AND status IN ('backlog', 'todo', 'in_progress') AND parent_id IS NOT NULL
       ) candidate
       CROSS JOIN LATERAL (
         SELECT id FROM agent_wakeup_requests
         WHERE company_id = $1 AND status IN ('queued', 'deferred_issue_execution', 'claimed') AND (payload ->> 'issueId') = candidate."issueId"
         OFFSET 0
       ) matched`,
      [companyId],
      true,
    );
    expect(unguardedCandidateScanBuffers).toBeGreaterThan(4_000);

    const sparseAutoBuffers = await measureBuffers(sparseQueries[0]!.query, sparseQueries[0]!.params, false);
    const sparseGenericBuffers = await measureBuffers(sparseQueries[0]!.query, sparseQueries[0]!.params, true);
    expect(sparseAutoBuffers).toBeLessThan(250);
    expect(sparseGenericBuffers).toBeLessThan(250);

    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'assignment',
        CASE WHEN g <= 10 THEN 'claimed' ELSE 'deferred_issue_execution' END,
        jsonb_build_object('issueId', ${doneNonCandidateId}::text, 'seq', g, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 20) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'assignment',
        'deferred_issue_execution',
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 25) AS g
    `);
    await db.$client.unsafe("ANALYZE agent_wakeup_requests");

    const { result: moderateResult, queries: moderateQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: true,
      }),
    );
    expect(moderateResult.activeWakes.map((w) => w.id).sort()).toEqual(
      [childWakeId, explicitBlockerWakeId, reviewWakeId].sort(),
    );

    const moderateAutoBuffers = await measureBuffers(moderateQueries[0]!.query, moderateQueries[0]!.params, false);
    const moderateGenericBuffers = await measureBuffers(moderateQueries[0]!.query, moderateQueries[0]!.params, true);
    expect(moderateAutoBuffers).toBeLessThan(800);
    expect(moderateGenericBuffers).toBeLessThan(800);

    await db.execute(sql`UPDATE ${agentWakeupRequests} SET status = 'completed' WHERE id = ${malformedWakeId}::uuid`);
    const tailCandidateIssueId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await insertIssue({
      id: tailCandidateIssueId,
      companyId,
      identifier: "SWS-TAIL-129",
      title: "High-lexicographic review task beyond first 128 keys",
      status: "in_review",
      assigneeAgentId: workerId,
    });
    const tailCandidateWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: tailCandidateWakeId,
      companyId,
      agentId: workerId,
      source: "assignment",
      status: "queued",
      reason: "issue_assigned",
      idempotencyKey: "tail-cutoff-wake",
      payload: { issueId: tailCandidateIssueId, blob: toastBlob },
    });
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment', 'deferred_issue_execution',
        jsonb_build_object('issueId', '00000000-0000-4000-8000-' || lpad(g::text, 12, '0'), 'blob', ${toastBlob}::text)
      FROM generate_series(1, 98) AS g
    `);
    await db.$client.unsafe("ANALYZE issues, agent_wakeup_requests");

    const countDistinctActiveKeys = async () => {
      const [row] = await db.execute<{ cnt: number }>(sql`
        SELECT count(DISTINCT (${agentWakeupRequests.payload} ->> 'issueId'))::int AS cnt
        FROM ${agentWakeupRequests}
        WHERE ${agentWakeupRequests.companyId} = ${companyId}
          AND ${agentWakeupRequests.status} IN ('queued', 'deferred_issue_execution', 'claimed')
          AND (${agentWakeupRequests.payload} ->> 'issueId') IS NOT NULL
      `);
      return row?.cnt ?? 0;
    };

    const expectedCutoffWakeIds = [childWakeId, explicitBlockerWakeId, reviewWakeId, tailCandidateWakeId].sort();
    expect(await countDistinctActiveKeys()).toBe(128);
    const exactCutoffResult = await loadSharedAttentionLivenessFacts(db, companyId, {
      loadActiveChatEndpoints: false,
      loadReviewFacts: true,
    });
    expect(exactCutoffResult.activeWakes.map((w) => w.id).sort()).toEqual(expectedCutoffWakeIds);
    expect(exactCutoffResult.activeWakes.find((w) => w.id === tailCandidateWakeId)).toMatchObject({
      id: tailCandidateWakeId, companyId, issueId: tailCandidateIssueId, payloadIssueId: tailCandidateIssueId,
      recoveryActionId: null, agentId: workerId, status: "queued", reason: "issue_assigned",
      idempotencyKey: "tail-cutoff-wake", runId: null,
    });

    await db.insert(agentWakeupRequests).values({
      id: randomUUID(), companyId, agentId: workerId, source: "assignment", status: "deferred_issue_execution",
      payload: { issueId: "00000000-0000-4000-8000-000000000099", blob: toastBlob },
    });
    await db.$client.unsafe("ANALYZE agent_wakeup_requests");
    expect(await countDistinctActiveKeys()).toBe(129);
    const fallbackCutoffResult = await loadSharedAttentionLivenessFacts(db, companyId, {
      loadActiveChatEndpoints: false,
      loadReviewFacts: true,
    });
    expect(fallbackCutoffResult.activeWakes.map((w) => w.id).sort()).toEqual(expectedCutoffWakeIds);
    expect(fallbackCutoffResult.activeWakes.find((w) => w.id === tailCandidateWakeId)).toEqual(
      exactCutoffResult.activeWakes.find((w) => w.id === tailCandidateWakeId),
    );
  });

  it(
    "keeps large-workspace review_liveness wake reconstruction O(N log N) with zero TOAST reads and index-only external-wait scans before and after VACUUM",
    async () => {
      const { companyId, workerId } = await seedCompany("LWS");
      const at = new Date("2026-07-09T12:00:00.000Z");
      const toastBlob36k = Array.from(
        { length: 4_500 },
        (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
      ).join("");
      const descPad = "x".repeat(600);

      // Seed 4,500 blocked tasks, 500 in_review tasks, 1,500 child backlog/todo/in_progress tasks,
      // and 2,000 done tasks (6,500+ candidate tasks across >8,500 company tasks).
      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, identifier, title, description, status, assignee_agent_id)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          'LWS-BLK-' || g,
          'Blocked ' || g,
          ${descPad},
          'blocked',
          ${workerId}::uuid
        FROM generate_series(1, 4500) AS g
      `);
      const blockedRows = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id
        FROM ${issues}
        WHERE company_id = ${companyId}::uuid AND status = 'blocked'
        ORDER BY id::text ASC
      `);
      const blockedIds = Array.from(blockedRows).map((row) => row.id);

      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, identifier, title, description, status, assignee_agent_id)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          'LWS-REV-' || g,
          'Review ' || g,
          ${descPad},
          'in_review',
          ${workerId}::uuid
        FROM generate_series(1, 500) AS g
      `);
      const reviewRows = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id
        FROM ${issues}
        WHERE company_id = ${companyId}::uuid AND status = 'in_review'
        ORDER BY id::text ASC
      `);
      const reviewIds = Array.from(reviewRows).map((row) => row.id);

      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, parent_id, identifier, title, description, status, assignee_agent_id)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          (${sql.param(blockedIds.slice(0, 500))}::uuid[])[1 + (g % 500)],
          'LWS-CHD-' || g,
          'Child ' || g,
          ${descPad},
          CASE WHEN g % 3 = 0 THEN 'backlog' WHEN g % 3 = 1 THEN 'todo' ELSE 'in_progress' END,
          ${workerId}::uuid
        FROM generate_series(1, 1500) AS g
      `);
      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, identifier, title, description, status, assignee_agent_id)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          'LWS-DON-' || g,
          'Done ' || g,
          ${descPad},
          'done',
          ${workerId}::uuid
        FROM generate_series(1, 2000) AS g
      `);
      const doneRows = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id
        FROM ${issues}
        WHERE company_id = ${companyId}::uuid AND status = 'done'
        ORDER BY id::text ASC
        LIMIT 4
      `);
      const settledDoneBlockerId = doneRows[0]!.id;
      const workspaceDoneBlockerId = doneRows[1]!.id;

      // A done blocker that still holds an executionWorkspaceId remains eligible,
      // while a settled done blocker without executionWorkspaceId must be excluded.
      const workspaceId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: workspaceId,
        companyId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Active Blocker Workspace",
      });
      await db.execute(sql`
        UPDATE ${issues}
        SET execution_workspace_id = ${workspaceId}::uuid
        WHERE id = ${workspaceDoneBlockerId}::uuid
      `);

      const rootTodoBlockerId = await insertIssue({
        companyId,
        identifier: "LWS-ROOT-TODO-BLK",
        title: "Root todo blocker via blocks relation",
        status: "todo",
        assigneeAgentId: workerId,
      });

      // 600 issue_relations blocks edges across blocked tasks + root todo blocker + both done blockers.
      await db.execute(sql`
        INSERT INTO ${issueRelations} (company_id, issue_id, related_issue_id, type)
        SELECT
          ${companyId}::uuid,
          (${sql.param(blockedIds.slice(0, 600))}::uuid[])[g],
          (${sql.param(blockedIds.slice(600, 1200))}::uuid[])[g],
          'blocks'
        FROM generate_series(1, 600) AS g
      `);
      await db.insert(issueRelations).values([
        { companyId, issueId: rootTodoBlockerId, relatedIssueId: blockedIds[0]!, type: "blocks" },
        { companyId, issueId: workspaceDoneBlockerId, relatedIssueId: blockedIds[1]!, type: "blocks" },
        { companyId, issueId: settledDoneBlockerId, relatedIssueId: blockedIds[2]!, type: "blocks" },
      ]);

      // Seed active Slack endpoint, 1,500 historical chat_conversations, 2,000 historical status_decisions,
      // and 500 in_review lastStatusDecisionId rows (6 genuine external_chat_response_waiting + 494 non-wait).
      const applicationId = randomUUID();
      const connectionId = randomUUID();
      const endpointId = randomUUID();
      const principalId = randomUUID();
      await db.insert(toolApplications).values({
        id: applicationId,
        companyId,
        name: "LWS Chat App",
        type: "chat",
        createdAt: at,
        updatedAt: at,
      });
      await db.insert(toolConnections).values({
        id: connectionId,
        companyId,
        applicationId,
        name: "LWS Slack",
        uid: `lws-slack-${connectionId}`,
        connectionPurpose: "channel",
        transport: "chat_sdk",
        status: "active",
        enabled: true,
        createdAt: at,
        updatedAt: at,
      });
      await db.insert(chatEndpoints).values({
        id: endpointId,
        companyId,
        connectionId,
        publicId: `lws-ep-${endpointId}`,
        assignedAgentId: workerId,
        provider: "slack",
        providerAccountId: "T-LWS",
        status: "active",
        allowDirectMessages: true,
        allowGroupChats: true,
        allowUnlinkedPeople: true,
        createdAt: at,
        updatedAt: at,
      });
      await db.insert(chatExternalPrincipals).values({
        id: principalId,
        companyId,
        provider: "slack",
        providerAccountId: "T-LWS",
        externalId: "U-LWS",
        displayName: "Operator",
        createdAt: at,
        updatedAt: at,
      });

      const expectedExternalWaitIssueIds = reviewIds.slice(0, 6);
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`
          INSERT INTO ${chatConversations} (
            id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id,
            external_label, is_direct_message, state
          )
          SELECT
            gen_random_uuid(),
            ${companyId}::uuid,
            ${endpointId}::uuid,
            (${sql.param(blockedIds.slice(0, 1500))}::uuid[])[g],
            'C-HIST-' || g,
            'slack:hist:' || g,
            'DM',
            true,
            CASE WHEN g % 3 = 0 THEN 'waiting' ELSE 'completed' END
          FROM generate_series(1, 1500) AS g
        `);
        await tx.execute(sql`
          WITH ins_runs AS (
            INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, native_issue_id, status, context_snapshot)
            SELECT
              gen_random_uuid(),
              ${companyId}::uuid,
              ${workerId}::uuid,
              'issue',
              (${sql.param(blockedIds.slice(0, 2000))}::uuid[])[g],
              'succeeded',
              jsonb_build_object('blob', ${toastBlob36k}::text)
            FROM generate_series(1, 2000) AS g
            RETURNING id, native_issue_id
          )
          INSERT INTO ${statusDecisions} (
            id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
            from_status, to_status, application_state, reason_code, decision_json, decision_digest
          )
          SELECT
            gen_random_uuid(),
            ${companyId}::uuid,
            r.native_issue_id,
            r.id,
            gen_random_uuid(),
            1,
            'v1',
            'in_progress',
            'blocked',
            'applied',
            'blocker_detected',
            '{}'::jsonb,
            'digest:' || r.id::text
          FROM ins_runs r
        `);

        // Bulk-seed the 494 non-waiting in_review runs + decisions, plus 20 waiting conversations
        // whose latest decision is work_completed_for_review (must NOT surface as external waits).
        const nonWaitReviewIds = reviewIds.slice(6);
        await tx.execute(sql`
          INSERT INTO ${chatConversations} (
            id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id,
            external_label, is_direct_message, state
          )
          SELECT
            gen_random_uuid(),
            ${companyId}::uuid,
            ${endpointId}::uuid,
            (${sql.param(nonWaitReviewIds.slice(0, 20))}::uuid[])[g],
            'C-NONWAIT-' || g,
            'slack:nonwait:' || g,
            'DM',
            true,
            'waiting'
          FROM generate_series(1, 20) AS g
        `);
        await tx.execute(sql`
          WITH ins_rev_runs AS (
            INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, native_issue_id, status, context_snapshot)
            SELECT
              gen_random_uuid(),
              ${companyId}::uuid,
              ${workerId}::uuid,
              'issue',
              u.issue_id::uuid,
              'succeeded',
              jsonb_build_object('blob', ${toastBlob36k}::text)
            FROM unnest(${sql.param(nonWaitReviewIds)}::text[]) AS u(issue_id)
            RETURNING id, native_issue_id
          ),
          ins_rev_decisions AS (
            INSERT INTO ${statusDecisions} (
              id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
              from_status, to_status, application_state, reason_code, decision_json, decision_digest
            )
            SELECT
              gen_random_uuid(),
              ${companyId}::uuid,
              r.native_issue_id,
              r.id,
              gen_random_uuid(),
              1,
              'v1',
              'in_progress',
              'in_review',
              'applied',
              'work_completed_for_review',
              '{}'::jsonb,
              'digest:' || r.id::text
            FROM ins_rev_runs r
            RETURNING id, issue_id
          )
          UPDATE ${issues}
          SET last_status_decision_id = d.id
          FROM ins_rev_decisions d
          WHERE ${issues.id} = d.issue_id
        `);

        for (const issueId of expectedExternalWaitIssueIds) {
          const conversationId = randomUUID();
          const commentId = randomUUID();
          const deliveryId = randomUUID();
          const runId = randomUUID();
          const decisionId = randomUUID();
          const identityContextId = randomUUID();
          await tx.insert(chatConversations).values({
            id: conversationId,
            companyId,
            endpointId,
            issueId,
            externalConversationId: `C-${issueId}`,
            externalThreadId: `slack:${issueId}`,
            externalLabel: "DM",
            isDirectMessage: true,
            state: "waiting",
            createdAt: at,
            updatedAt: at,
          });
          await tx.insert(issueComments).values({
            id: commentId,
            companyId,
            issueId,
            authorType: "user",
            body: "Waiting reply",
            createdAt: at,
            updatedAt: at,
          });
          await tx.insert(chatDeliveries).values({
            id: deliveryId,
            companyId,
            endpointId,
            conversationId,
            principalId,
            providerEventId: `evt:${issueId}`,
            deduplicationKey: `dedup:${issueId}`,
            eventKind: "message",
            normalizedEvent: {},
            state: "processed",
            receivedAt: at,
            processedAt: at,
            updatedAt: at,
          });
          await tx.insert(chatMessageLinks).values({
            companyId,
            endpointId,
            conversationId,
            deliveryId,
            commentId,
            direction: "inbound",
            providerMessageId: `msg:${issueId}`,
            createdAt: at,
          });
          await tx.insert(heartbeatRuns).values({
            id: runId,
            companyId,
            agentId: workerId,
            scopeKind: "issue",
            nativeIssueId: issueId,
            status: "succeeded",
            responsibleUserId: "user-1",
            activeIdentityContextId: identityContextId,
            contextSnapshot: {
              source: "chat:slack",
              paperclipHarnessCheckedOut: true,
              wakeCommentId: commentId,
              wakeCommentIds: [commentId],
              blob: toastBlob36k,
            },
            createdAt: at,
            updatedAt: at,
            finishedAt: at,
          });
          await tx.insert(runIdentityContexts).values({
            id: identityContextId,
            companyId,
            runId,
            revision: 1,
            cause: "chat_message",
            correlationId: `corr:${issueId}`,
            status: "accepted",
            responsibleUserId: "user-1",
            messageId: commentId,
            createdAt: at,
          });
          await tx.insert(statusDecisions).values({
            id: decisionId,
            companyId,
            issueId,
            runId,
            assessmentId: randomUUID(),
            decisionVersion: 1,
            policyVersion: "v1",
            fromStatus: "in_progress",
            toStatus: "in_review",
            applicationState: "applied",
            reasonCode: "external_chat_response_waiting",
            decisionJson: {},
            decisionDigest: `digest:${decisionId}`,
            createdAt: at,
          });
          await tx.execute(sql`
            UPDATE ${issues}
            SET last_status_decision_id = ${decisionId}::uuid
            WHERE id = ${issueId}::uuid
          `);
        }
      });

      // Determine exact sorted candidate list so we explicitly cover bucket boundaries
      // (idxOffset = 0, 63, 64, N - 1) and multiple wakes sharing one candidate issueId.
      const sortedCandidateRows = await db.execute<{ id: string }>(sql`
        SELECT DISTINCT candidate_id AS id
        FROM (
          SELECT id::text AS candidate_id
          FROM ${issues}
          WHERE company_id = ${companyId}::uuid AND status IN ('in_review', 'blocked')
          UNION ALL
          SELECT id::text AS candidate_id
          FROM ${issues}
          WHERE company_id = ${companyId}::uuid
            AND status IN ('backlog', 'todo', 'in_progress')
            AND parent_id IS NOT NULL
          UNION ALL
          SELECT ir.issue_id::text AS candidate_id
          FROM ${issueRelations} ir
          INNER JOIN ${issues} bi
            ON bi.company_id = ${companyId}::uuid
            AND bi.id = ir.issue_id
            AND (bi.status <> 'done' OR bi.execution_workspace_id IS NOT NULL)
          WHERE ir.company_id = ${companyId}::uuid AND ir.type = 'blocks'
        ) c
        ORDER BY candidate_id ASC
      `);
      const allEligibleCandidateIds = Array.from(sortedCandidateRows).map((r) => r.id);
      expect(allEligibleCandidateIds.length).toBeGreaterThan(6_500);

      const spreadWakeIssueIds = [
        allEligibleCandidateIds[0]!,
        allEligibleCandidateIds[63]!,
        allEligibleCandidateIds[64]!,
        allEligibleCandidateIds[allEligibleCandidateIds.length - 1]!,
        rootTodoBlockerId,
        workspaceDoneBlockerId,
        ...Array.from(
          { length: 294 },
          (_, idx) =>
            allEligibleCandidateIds[
              1 + Math.floor(((idx + 1) * (allEligibleCandidateIds.length - 3)) / 295)
            ]!,
        ),
      ];
      const uniqueEligibleWakeIssueIds = [...new Set(spreadWakeIssueIds)];
      expect(uniqueEligibleWakeIssueIds.length).toBeGreaterThanOrEqual(290);

      // Include a second active wake on the exact same blocked task (allEligibleCandidateIds[64])
      // to verify multi-wake reconstruction per candidate bucket slot.
      const duplicateTargetIssueId = allEligibleCandidateIds[64]!;
      const allMatchingWakeTargetIds = [...uniqueEligibleWakeIssueIds, duplicateTargetIssueId];

      await db.execute(sql`
        INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, reason, payload)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          ${workerId}::uuid,
          'assignment',
          'deferred_issue_execution',
          'issue_assigned',
          jsonb_build_object('issueId', u.issue_id, 'blob', ${toastBlob36k}::text)
        FROM unnest(${sql.param(allMatchingWakeTargetIds)}::text[]) AS u(issue_id)
      `);
      // Add 150 active wakes on non-candidate tasks (including settledDoneBlockerId) + 1,000 completed wakes.
      await db.insert(agentWakeupRequests).values({
        id: randomUUID(),
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "deferred_issue_execution",
        payload: { issueId: settledDoneBlockerId, blob: toastBlob36k },
      });
      await db.execute(sql`
        INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
        SELECT
          gen_random_uuid(),
          ${companyId}::uuid,
          ${workerId}::uuid,
          'assignment',
          CASE WHEN g <= 149 THEN 'deferred_issue_execution' ELSE 'completed' END,
          jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob36k}::text)
        FROM generate_series(1, 1149) AS g
      `);

      const singleConnDb = createDb(h.connectionString, { maxConnections: 1 });
      const meter = meterDatabaseStatements(singleConnDb, h.connectionString);
      try {
        const readWakeToastBlocks = async () => {
          await singleConnDb.$client.unsafe("SELECT pg_stat_force_next_flush()");
          await singleConnDb.$client.unsafe("SELECT pg_stat_clear_snapshot()");
          const rows = (await singleConnDb.$client.unsafe(
            `SELECT coalesce(sum(toast_blks_read + toast_blks_hit), 0)::int AS blocks
             FROM pg_statio_user_tables WHERE relname = 'agent_wakeup_requests'`,
          )) as Array<{ blocks: number }>;
          return rows[0]?.blocks ?? 0;
        };

        const verifyBothPlansAndParity = async () => {
          const toastBefore = await readWakeToastBlocks();
          const meterBefore = meter.read();
          const { result: shared, queries: sharedQueries } = await captureClientQueries(singleConnDb, () =>
            loadSharedAttentionLivenessFacts(singleConnDb, companyId, {
              loadActiveChatEndpoints: false,
              loadReviewFacts: true,
            }),
          );
          const meterAfter = meter.read();
          const toastDelta = (await readWakeToastBlocks()) - toastBefore;

          expect(meterAfter.statements - meterBefore.statements).toBe(1);
          expect(meterAfter.waits - meterBefore.waits).toBe(1);
          expect(sharedQueries).toHaveLength(1);
          expect(toastDelta).toBe(0);

          expect(shared.activeWakes).toHaveLength(allMatchingWakeTargetIds.length);
          expect(shared.activeWakes.map((w) => w.issueId).sort()).toEqual(
            [...allMatchingWakeTargetIds].sort(),
          );
          expect(shared.activeWakes.some((w) => w.issueId === settledDoneBlockerId)).toBe(false);
          expect(shared.activeWakes.some((w) => w.issueId === rootTodoBlockerId)).toBe(true);
          expect(shared.activeWakes.some((w) => w.issueId === workspaceDoneBlockerId)).toBe(true);
          expect(
            shared.activeWakes.filter((w) => w.issueId === duplicateTargetIssueId),
          ).toHaveLength(2);
          expect(
            shared.activeWakes.every(
              (w) => w.payloadIssueId === w.issueId && w.recoveryActionId === null,
            ),
          ).toBe(true);

          for (const forceGeneric of [false, true]) {
            const plan = forceGeneric
              ? await explainGenericPlanTree(singleConnDb, sharedQueries[0]!)
              : await singleConnDb.$client.begin(async (tx) => {
                  await tx.unsafe("SET LOCAL plan_cache_mode = auto");
                  const rows = (await tx.unsafe(
                    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sharedQueries[0]!.query}`,
                    sharedQueries[0]!.params as never[],
                  )) as Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>;
                  return rows[0]!["QUERY PLAN"][0]!.Plan;
                });
            const nodes = flattenRawPlan(plan);
            const totalBuffers =
              Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
            const totalTimeMs = Number(plan["Actual Total Time"] ?? 0);

            expect(
              nodes.some((n) => n["Index Name"] === "agent_wakeup_requests_company_active_issue_idx"),
            ).toBe(true);
            // _shared_candidate_wake_issue_ord is scanned at most ceil(log2(N)) <= 31 times across
            // bit planes (never O(M) per matched wake), and wake/bucket CTEs scan once (never O(M^2)):
            const perWakeOrdScans = nodes.filter(
              (n) =>
                n["Node Type"] === "CTE Scan" &&
                n["CTE Name"] === "_shared_candidate_wake_issue_ord" &&
                Number(n["Actual Loops"] ?? 1) > 31,
            );
            const multiLoopWakeJoinScans = nodes.filter(
              (n) =>
                n["Node Type"] === "CTE Scan" &&
                (n["CTE Name"] === "_shared_wake_bit_offsets" ||
                  n["CTE Name"] === "_shared_matched_wakes_indexed" ||
                  n["CTE Name"] === "_shared_candidate_wake_issue_buckets" ||
                  n["CTE Name"] === "_shared_matched_wakes_resolved") &&
                Number(n["Actual Loops"] ?? 1) > 2,
            );
            expect(perWakeOrdScans).toEqual([]);
            expect(multiLoopWakeJoinScans).toEqual([]);
            expect(totalBuffers).toBeLessThan(3_800);
            expect(totalTimeMs).toBeLessThan(150);
          }

          // Also verify listExternalReviewWaits across all 500 in_review IDs & 2,500 status_decisions.
          const { result: extWaits, queries: extQueries } = await captureClientQueries(singleConnDb, () =>
            listExternalReviewWaits(singleConnDb, companyId, reviewIds, {
              activeEndpoints: [{ id: endpointId, assignedAgentId: workerId }],
            }),
          );
          expect(extWaits.map((w) => w.issueId).sort()).toEqual(
            [...expectedExternalWaitIssueIds].sort(),
          );
          expect(extQueries).toHaveLength(3);

          for (const forceGeneric of [false, true]) {
            const extPlan = forceGeneric
              ? await explainGenericPlanTree(singleConnDb, extQueries[0]!)
              : await singleConnDb.$client.begin(async (tx) => {
                  await tx.unsafe("SET LOCAL plan_cache_mode = auto");
                  const rows = (await tx.unsafe(
                    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${extQueries[0]!.query}`,
                    extQueries[0]!.params as never[],
                  )) as Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>;
                  return rows[0]!["QUERY PLAN"][0]!.Plan;
                });
            const extNodes = flattenRawPlan(extPlan);
            expect(
              extNodes.some((n) => n["Index Name"] === "status_decisions_company_external_wait_idx"),
            ).toBe(true);
            expect(
              extNodes.some((n) => n["Index Name"] === "chat_conversations_company_active_issue_idx"),
            ).toBe(true);
            expect(
              extNodes.filter(
                (n) =>
                  n["Node Type"] === "Seq Scan" &&
                  (n["Relation Name"] === "status_decisions" ||
                    n["Relation Name"] === "heartbeat_runs" ||
                    n["Relation Name"] === "chat_conversations"),
              ),
            ).toEqual([]);
          }
        };

        // 1. Freshly written rows before VACUUM (visibility-map all-visible bits unset):
        await singleConnDb.$client.unsafe(
          "ANALYZE issues, issue_relations, agent_wakeup_requests, status_decisions, heartbeat_runs, chat_conversations",
        );
        await verifyBothPlansAndParity();

        // Non-vacuous TOAST counter proof: direct payload projection detoasts >1,500 blocks.
        const controlToastBefore = await readWakeToastBlocks();
        await singleConnDb.$client.unsafe(
          `SELECT count(*) FROM agent_wakeup_requests
           WHERE company_id = $1
             AND status IN ('queued', 'deferred_issue_execution', 'claimed')
             AND (payload ->> 'issueId') = ANY($2::text[])
             AND (payload ->> 'blob') IS NOT NULL`,
          [companyId, allEligibleCandidateIds],
        );
        const controlToastDelta = (await readWakeToastBlocks()) - controlToastBefore;
        expect(controlToastDelta).toBeGreaterThan(1_500);

        // 2. Steady-state vacuumed heap pages (visibility-map bits set):
        await singleConnDb.$client.unsafe(
          "VACUUM ANALYZE issues, issue_relations, agent_wakeup_requests, status_decisions, heartbeat_runs, chat_conversations",
        );
        await verifyBothPlansAndParity();
      } finally {
        meter.uninstall();
        await singleConnDb.$client.end({ timeout: 1 });
      }
    },
    30_000,
  );
});
