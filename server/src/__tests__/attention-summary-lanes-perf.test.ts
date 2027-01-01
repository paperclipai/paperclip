import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import {
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatMessageLinks,
  companyMemberships,
  createDb,
  decisionTargetIssues,
  decisions,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  runIdentityContexts,
  statusDecisions,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { loadDecisionLane } from "../services/attention-decision-lane.js";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";
import { issueReadSqlCondition, type AuthorizationActor } from "../services/authorization.js";
import {
  invalidateDecisionPresenceCache,
  isCompanyOpenDecisionsKnownEmpty,
} from "../services/decision-presence-cache.js";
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

function makeIncompressibleHex(words: number): string {
  return Array.from({ length: words }, (_, i) =>
    ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
  ).join("");
}

describeAttentionEmbeddedPostgres("attention summary lanes: review_liveness TOAST & external-wait RTT reductions", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = h.db;
  });
  const { seedCompany, insertIssue } = h;

  async function explainAutoOrGenericPlan(
    targetDb: ReturnType<typeof createDb>,
    queryText: string,
    params: unknown[],
    forceGeneric: boolean,
  ): Promise<Record<string, unknown>> {
    if (forceGeneric) {
      return explainGenericPlanTree(targetDb, { query: queryText, params });
    }
    return targetDb.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = auto");
      const rows = (await tx.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
        params as never[],
      )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
      return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
    });
  }

  async function measurePlanBuffers(
    targetDb: ReturnType<typeof createDb>,
    queryText: string,
    params: unknown[],
    forceGeneric: boolean,
  ) {
    const plan = await explainAutoOrGenericPlan(targetDb, queryText, params, forceGeneric);
    return {
      plan,
      buffers: Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0),
      timeMs: Number(plan["Actual Total Time"] ?? 0),
      json: JSON.stringify(plan),
    };
  }

  async function seedActiveSlackEndpoint(companyId: string, workerId: string, tag: string, at: Date) {
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    const principalId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId, companyId, name: `${tag} Slack App`, type: "chat", createdAt: at, updatedAt: at,
    });
    await db.insert(toolConnections).values({
      id: connectionId, companyId, applicationId, name: `${tag} Slack`, uid: `${tag}-slack-${connectionId}`,
      connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true, createdAt: at, updatedAt: at,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId, companyId, connectionId, publicId: `${tag}-ep-${endpointId}`, assignedAgentId: workerId,
      provider: "slack", providerAccountId: `T-${tag}`, status: "active", allowDirectMessages: true,
      allowGroupChats: true, allowUnlinkedPeople: true, createdAt: at, updatedAt: at,
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId, companyId, provider: "slack", providerAccountId: `T-${tag}`,
      externalId: `U-${tag}`, displayName: "Alice", createdAt: at, updatedAt: at,
    });
    return { endpointId, principalId };
  }

  async function seedSlackWaitingIssue(input: {
    companyId: string;
    workerId: string;
    endpointId: string;
    principalId: string;
    issueId: string;
    at: Date;
    breakProvenance?: boolean;
    extraContext?: Record<string, unknown>;
  }) {
    const { companyId, workerId, endpointId, principalId, issueId, at, breakProvenance = false, extraContext } = input;
    const conversationId = randomUUID();
    const commentId = randomUUID();
    const deliveryId = randomUUID();
    const runId = randomUUID();
    const decisionId = randomUUID();
    const identityContextId = randomUUID();

    await db.insert(chatConversations).values({
      id: conversationId, companyId, endpointId, issueId, externalConversationId: `C-${issueId}`,
      externalThreadId: `slack:${issueId}`, externalLabel: "Direct message", isDirectMessage: true,
      state: "waiting", createdAt: at, updatedAt: at,
    });
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId, authorType: "user", body: "Waiting on Slack reply",
      createdAt: at, updatedAt: at,
    });
    await db.insert(chatDeliveries).values({
      id: deliveryId, companyId, endpointId, conversationId, principalId, providerEventId: `evt:${issueId}`,
      deduplicationKey: `dedup:${issueId}`, eventKind: "message", normalizedEvent: {}, state: "processed",
      receivedAt: at, processedAt: at, updatedAt: at,
    });
    await db.insert(chatMessageLinks).values({
      companyId, endpointId, conversationId, deliveryId, commentId, direction: "inbound",
      providerMessageId: `msg:${issueId}`, createdAt: at,
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: workerId, scopeKind: "issue", nativeIssueId: issueId, status: "succeeded",
      responsibleUserId: "user-1", activeIdentityContextId: identityContextId,
      contextSnapshot: {
        source: "chat:slack",
        paperclipHarnessCheckedOut: true,
        wakeCommentId: commentId,
        wakeCommentIds: [commentId],
        ...extraContext,
      },
      createdAt: at, updatedAt: at, finishedAt: at,
    });
    await db.insert(runIdentityContexts).values({
      id: identityContextId, companyId, runId, revision: 1, cause: "chat_message", correlationId: `corr:${issueId}`,
      status: "accepted", responsibleUserId: breakProvenance ? "user-other" : "user-1",
      messageId: commentId, createdAt: at,
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(statusDecisions).values({
        id: decisionId, companyId, issueId, runId, assessmentId: randomUUID(), decisionVersion: 1,
        policyVersion: "v1", fromStatus: "in_progress", toStatus: "in_review", applicationState: "applied",
        reasonCode: "external_chat_response_waiting", decisionJson: {}, decisionDigest: `digest:${issueId}`,
        createdAt: at,
      });
    });
    await db.execute(sql`update ${issues} set last_status_decision_id = ${decisionId} where ${issues.id} = ${issueId}`);
  }

  it("reads zero heartbeat_runs TOAST buffers for normal live runs in loadSharedAttentionLivenessFacts while preserving recoveryActionId and wake payload parity", async () => {
    const { companyId, workerId } = await seedCompany("RLT");
    const nativeIssueId = await insertIssue({ companyId, identifier: "RLT-1", title: "Native live", status: "in_review" });
    const recoveryIssueId = await insertIssue({ companyId, identifier: "RLT-2", title: "Recovery live", status: "in_review" });
    const wakeIssueId = await insertIssue({ companyId, identifier: "RLT-3", title: "Wake issue", status: "in_review" });
    const nestedWakeIssueId = await insertIssue({ companyId, identifier: "RLT-4", title: "Nested wake issue", status: "in_review" });
    const recoveryActionId = randomUUID();
    const wakeRecoveryActionId = randomUUID();
    const at = new Date("2026-07-09T12:00:00.000Z");
    const incompressibleBlob = makeIncompressibleHex(16_000);
    const normalLiveRunIds = Array.from({ length: 6 }, () => randomUUID());
    const recoveryLiveRunId = randomUUID();

    // Seed an active agent-owned recovery action so `_shared_live_recovery_runs`
    // evaluates `heartbeat_runs_company_live_recovery_action_idx` while avoiding TOAST reads on normal runs.
    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId, companyId, sourceIssueId: recoveryIssueId, kind: "requeue_run", status: "active",
      ownerType: "agent", ownerAgentId: workerId, cause: "liveness_stall", fingerprint: `rlt-${recoveryActionId}`,
      evidence: {}, nextAction: "retry", createdAt: at, updatedAt: at,
    });
    await db.insert(heartbeatRuns).values([
      ...normalLiveRunIds.map((id) => ({
        id, companyId, agentId: workerId, scopeKind: "issue" as const, nativeIssueId,
        status: "running", contextSnapshot: { blob: incompressibleBlob }, createdAt: at, updatedAt: at,
      })),
      {
        id: recoveryLiveRunId, companyId, agentId: workerId, scopeKind: "issue" as const,
        nativeIssueId: recoveryIssueId, status: "queued",
        contextSnapshot: { recoveryActionId, blob: incompressibleBlob }, createdAt: at, updatedAt: at,
      },
    ]);

    const directWakeId = randomUUID();
    const nestedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      {
        id: directWakeId, companyId, agentId: workerId, source: "assignment", triggerDetail: "system",
        status: "queued", payload: { issueId: wakeIssueId, recoveryActionId: wakeRecoveryActionId, blob: incompressibleBlob },
        requestedAt: at, createdAt: at, updatedAt: at,
      },
      {
        id: nestedWakeId, companyId, agentId: workerId, source: "assignment", triggerDetail: "system",
        status: "deferred_issue_execution", payload: { _paperclipWakeContext: { taskId: nestedWakeIssueId } },
        requestedAt: at, createdAt: at, updatedAt: at,
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs, agent_wakeup_requests");

    const { result, queries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
    );
    expect(queries).toHaveLength(1);

    const liveRunById = new Map(result.activeRuns.map((row) => [row.id, row]));
    for (const id of normalLiveRunIds) {
      expect(liveRunById.get(id)).toMatchObject({ issueId: nativeIssueId, recoveryActionId: null, status: "running" });
    }
    expect(liveRunById.get(recoveryLiveRunId)).toMatchObject({
      issueId: recoveryIssueId, recoveryActionId, status: "queued",
    });

    const wakeById = new Map(result.activeWakes.map((row) => [row.id, row]));
    expect(wakeById.get(directWakeId)).toMatchObject({
      issueId: wakeIssueId, payloadIssueId: wakeIssueId, recoveryActionId: wakeRecoveryActionId,
    });
    expect(wakeById.get(nestedWakeId)).toMatchObject({
      issueId: nestedWakeIssueId, payloadIssueId: null, recoveryActionId: null,
    });

    const genericPlan = await explainGenericPlan(db, queries[0]!, { disableSeqScan: true });
    expect(JSON.stringify(genericPlan)).toContain("heartbeat_runs_company_live_recovery_action_idx");

    await db.execute(sql`delete from ${heartbeatRuns} where ${heartbeatRuns.id} = ${recoveryLiveRunId}`);
    await db.execute(sql`delete from ${agentWakeupRequests} where ${agentWakeupRequests.companyId} = ${companyId}`);

    const { queries: liveOnlyQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: false }),
    );
    expect(liveOnlyQueries).toHaveLength(1);

    const measureSharedBuffers = async (queryText: string, params: unknown[]) =>
      db.$client.begin(async (tx) => {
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
    expect(controlBuffers).toBeGreaterThanOrEqual(80);
    expect(optimizedBuffers).toBeLessThan(controlBuffers / 3);
    expect(optimizedBuffers).toBeLessThan(30);
  });

  it("skips the 7-table GitHub inherited review query when no chat_github_reviews exist while still enforcing provenance revocation", async () => {
    const { companyId, workerId } = await seedCompany("EXW");
    const at = new Date("2026-07-09T12:00:00.000Z");
    const okIssueId = await insertIssue({
      companyId, identifier: "EXW-1", title: "Slack external wait", status: "in_review", assigneeAgentId: workerId,
    });
    const revokedIssueId = await insertIssue({
      companyId, identifier: "EXW-2", title: "Revoked provenance external wait", status: "in_review", assigneeAgentId: workerId,
    });
    const { endpointId, principalId } = await seedActiveSlackEndpoint(companyId, workerId, "EXW", at);
    await seedSlackWaitingIssue({ companyId, workerId, endpointId, principalId, issueId: okIssueId, at });
    await seedSlackWaitingIssue({
      companyId, workerId, endpointId, principalId, issueId: revokedIssueId, at, breakProvenance: true,
    });

    const { result, queries } = await captureClientQueries(db, () =>
      listExternalReviewWaits(db, companyId, [okIssueId, revokedIssueId], {
        activeEndpoints: [{ id: endpointId, assignedAgentId: workerId }],
      }),
    );
    expect(result.map((row) => row.issueId)).toEqual([okIssueId]);
    expect(queries.some((q) => q.query.includes("inherited_github_endpoints"))).toBe(false);
    expect(queries.some((q) => q.query.includes("chat_actions"))).toBe(false);
    expect(queries).toHaveLength(3);
  });

  it("avoids detoasting agent_wakeup_requests.payload across thousands of deferred_issue_execution wakes in shared and consolidated liveness reads", async () => {
    const { companyId, workerId } = await seedCompany("WKT");
    const reviewIssueId = await insertIssue({
      companyId, identifier: "WKT-REV-1", title: "Review covered by queued wake", status: "in_review", assigneeAgentId: workerId,
    });
    const blockedRootId = await insertIssue({
      companyId, identifier: "WKT-BLK-ROOT", title: "Blocked root", status: "blocked", assigneeAgentId: workerId,
    });
    const explicitBlockerId = await insertIssue({
      companyId, identifier: "WKT-BLK-DEP", title: "Explicit blocker with deferred wake", status: "in_progress", assigneeAgentId: workerId,
    });
    const blockedParentId = await insertIssue({
      companyId, identifier: "WKT-BLK-PARENT", title: "Blocked parent", status: "blocked", assigneeAgentId: workerId,
    });
    const childBlockerId = await insertIssue({
      companyId, identifier: "WKT-BLK-CHILD", title: "Child task with deferred wake", status: "todo", parentId: blockedParentId, assigneeAgentId: workerId,
    });
    const recoveryOwnerIssueId = await insertIssue({
      companyId, identifier: "WKT-REC-LEAF", title: "Leaf issue with active recovery wake", status: "in_progress", assigneeAgentId: workerId,
    });
    const recoveryBlockedRootId = await insertIssue({
      companyId, identifier: "WKT-REC-ROOT", title: "Blocked root waiting on recovery wake", status: "blocked", assigneeAgentId: workerId,
    });
    await db.insert(issueRelations).values([
      { companyId, issueId: explicitBlockerId, relatedIssueId: blockedRootId, type: "blocks" },
      { companyId, issueId: recoveryOwnerIssueId, relatedIssueId: recoveryBlockedRootId, type: "blocks" },
    ]);
    const recoveryActionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId, companyId, sourceIssueId: recoveryOwnerIssueId, kind: "requeue_run", status: "active",
      ownerType: "agent", ownerAgentId: workerId, cause: "liveness_stall", fingerprint: `wkt-${recoveryActionId}`,
      evidence: {}, nextAction: "retry",
    });

    const toastBlob = makeIncompressibleHex(4_500);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment',
        CASE WHEN g <= 1500 THEN 'deferred_issue_execution' ELSE 'completed' END,
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 3000) AS g
    `);

    const reviewWakeId = randomUUID();
    const explicitBlockerWakeId = randomUUID();
    const childBlockerWakeId = randomUUID();
    const recoveryWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      { id: reviewWakeId, companyId, agentId: workerId, source: "assignment", status: "queued", payload: { issueId: reviewIssueId, blob: toastBlob } },
      { id: explicitBlockerWakeId, companyId, agentId: workerId, source: "assignment", status: "deferred_issue_execution", payload: { issueId: explicitBlockerId, blob: toastBlob } },
      { id: childBlockerWakeId, companyId, agentId: workerId, source: "assignment", status: "deferred_issue_execution", payload: { issueId: childBlockerId, blob: toastBlob } },
      { id: recoveryWakeId, companyId, agentId: workerId, source: "assignment", status: "queued", payload: { issueId: recoveryOwnerIssueId, recoveryActionId } },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE issues, issue_relations, issue_recovery_actions, agent_wakeup_requests");

    const { result: shared, queries: sharedQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
    );
    expect(sharedQueries).toHaveLength(1);

    const wakeIds = new Set(shared.activeWakes.map((w) => w.id));
    expect(wakeIds.has(reviewWakeId)).toBe(true);
    expect(wakeIds.has(explicitBlockerWakeId)).toBe(true);
    expect(wakeIds.has(childBlockerWakeId)).toBe(true);
    expect(wakeIds.has(recoveryWakeId)).toBe(true);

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
            id: recoveryActionId, companyId, sourceIssueId: recoveryOwnerIssueId, status: "active",
            ownerType: "agent", ownerAgentId: workerId, ownerUserId: null,
          },
        ],
        agents: [{ id: workerId, companyId, status: "idle" }],
      },
    });
    for (const root of blockedRoots) {
      expect(preloadedBlockers.attention.get(root.id)).toEqual(standaloneBlockers.attention.get(root.id));
      expect(preloadedBlockers.attention.get(root.id)?.state).toBe("covered");
    }

    const extraReviewIds = Array.from({ length: 64 }, () => randomUUID());
    const { result: consolidated, queries: consolidatedQueries } = await captureClientQueries(db, () =>
      loadConsolidatedReviewAttentionFacts(db, companyId, [reviewIssueId, ...extraReviewIds], {
        loadIssues: false, loadAgents: false, loadApprovals: false, loadRecoveryActions: false,
        loadActiveRuns: false, loadActiveWakes: true, loadRunLinkedToolWakes: false,
        loadUndeliveredToolDeliveries: false, loadInteractions: false, loadStrandedRecoveryIssues: false,
        loadLivenessEscalations: false, skipUserNames: true,
      }),
    );
    expect(consolidatedQueries).toHaveLength(1);
    expect(consolidated.activeWakes.map((w) => w.id)).toEqual([reviewWakeId]);

    const sharedAuto = await measurePlanBuffers(db, sharedQueries[0]!.query, sharedQueries[0]!.params, false);
    const sharedGeneric = await measurePlanBuffers(db, sharedQueries[0]!.query, sharedQueries[0]!.params, true);
    const consolidatedGeneric = await measurePlanBuffers(
      db, consolidatedQueries[0]!.query, consolidatedQueries[0]!.params, true,
    );
    const controlUnfenced = await measurePlanBuffers(
      db,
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

    expect(controlUnfenced.buffers).toBeGreaterThan(10_000);
    expect(sharedAuto.buffers).toBeLessThan(300);
    expect(sharedGeneric.buffers).toBeLessThan(300);
    expect(consolidatedGeneric.buffers).toBeLessThan(300);
  });

  it("skips full-company blocked/child issue scans in loadSharedAttentionLivenessFacts when active issue wakes are empty or sparse", async () => {
    const { companyId, workerId } = await seedCompany("SWS");
    const rootParentId = await insertIssue({
      companyId, identifier: "SWS-ROOT", title: "Parent task", status: "in_progress", assigneeAgentId: workerId,
    });
    const reviewIssueId = await insertIssue({
      companyId, identifier: "SWS-REV", title: "Review task", status: "in_review", assigneeAgentId: workerId,
    });
    const blockedParentId = await insertIssue({
      companyId, identifier: "SWS-BLK-P", title: "Blocked parent", status: "blocked", assigneeAgentId: workerId,
    });
    const childBlockerId = await insertIssue({
      companyId, parentId: blockedParentId, identifier: "SWS-CHILD", title: "Child blocker", status: "in_progress", assigneeAgentId: workerId,
    });
    const explicitBlockerId = await insertIssue({
      companyId, identifier: "SWS-EXP-BLK", title: "Root todo blocker linked via blocks relation", status: "todo", assigneeAgentId: workerId,
    });
    const doneNonCandidateId = await insertIssue({
      companyId, identifier: "SWS-DONE", title: "Settled done task", status: "done", assigneeAgentId: workerId,
    });
    await db.insert(issueRelations).values([
      { companyId, issueId: explicitBlockerId, relatedIssueId: blockedParentId, type: "blocks" },
      { companyId, issueId: doneNonCandidateId, relatedIssueId: blockedParentId, type: "blocks" },
    ]);

    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
      SELECT gen_random_uuid(), ${companyId}::uuid, 'SWS-B-' || g, 'Blocked ' || g, 'blocked', ${workerId}::uuid
      FROM generate_series(1, 3000) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, parent_id, identifier, title, status, assignee_agent_id)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${rootParentId}::uuid, 'SWS-C-' || g, 'Child ' || g,
        CASE WHEN g % 2 = 0 THEN 'todo' ELSE 'in_progress' END, ${workerId}::uuid
      FROM generate_series(1, 1500) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment', 'completed',
        jsonb_build_object('issueId', ${rootParentId}::text)
      FROM generate_series(1, 500) AS g
    `);
    await db.$client.unsafe("ANALYZE issues, issue_relations, agent_wakeup_requests");

    const { result: emptyResult, queries: emptyQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
    );
    expect(emptyResult.activeWakes).toEqual([]);
    expect((await measurePlanBuffers(db, emptyQueries[0]!.query, emptyQueries[0]!.params, false)).buffers).toBeLessThan(40);
    expect((await measurePlanBuffers(db, emptyQueries[0]!.query, emptyQueries[0]!.params, true)).buffers).toBeLessThan(40);

    const toastBlob = makeIncompressibleHex(4_500);
    const reviewWakeId = randomUUID();
    const childWakeId = randomUUID();
    const explicitBlockerWakeId = randomUUID();
    const doneNonCandidateWakeId = randomUUID();
    const malformedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      { id: reviewWakeId, companyId, agentId: workerId, source: "assignment", status: "queued", payload: { issueId: reviewIssueId, blob: toastBlob } },
      { id: childWakeId, companyId, agentId: workerId, source: "assignment", status: "deferred_issue_execution", payload: { issueId: childBlockerId, blob: toastBlob } },
      { id: explicitBlockerWakeId, companyId, agentId: workerId, source: "assignment", status: "deferred_issue_execution", payload: { issueId: explicitBlockerId, blob: toastBlob } },
      { id: doneNonCandidateWakeId, companyId, agentId: workerId, source: "assignment", status: "queued", payload: { issueId: doneNonCandidateId, blob: toastBlob } },
      { id: malformedWakeId, companyId, agentId: workerId, source: "assignment", status: "queued", payload: { issueId: "not-a-canonical-uuid", blob: toastBlob } },
    ]);
    await db.$client.unsafe("ANALYZE agent_wakeup_requests");

    const { result: sparseResult, queries: sparseQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
    );
    expect(sparseResult.activeWakes.map((w) => w.id).sort()).toEqual(
      [childWakeId, explicitBlockerWakeId, reviewWakeId].sort(),
    );
    expect(sparseResult.activeWakes.find((w) => w.id === reviewWakeId)).toMatchObject({
      issueId: reviewIssueId, payloadIssueId: reviewIssueId, recoveryActionId: null,
    });
    expect(sparseResult.activeWakes.find((w) => w.id === childWakeId)).toMatchObject({
      issueId: childBlockerId, payloadIssueId: childBlockerId, recoveryActionId: null,
    });
    expect(sparseResult.activeWakes.find((w) => w.id === explicitBlockerWakeId)).toMatchObject({
      issueId: explicitBlockerId, payloadIssueId: explicitBlockerId, recoveryActionId: null,
    });

    const unguardedCandidateScan = await measurePlanBuffers(
      db,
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
    expect(unguardedCandidateScan.buffers).toBeGreaterThan(4_000);
    expect((await measurePlanBuffers(db, sparseQueries[0]!.query, sparseQueries[0]!.params, false)).buffers).toBeLessThan(250);
    expect((await measurePlanBuffers(db, sparseQueries[0]!.query, sparseQueries[0]!.params, true)).buffers).toBeLessThan(250);

    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment',
        CASE WHEN g <= 10 THEN 'claimed' ELSE 'deferred_issue_execution' END,
        jsonb_build_object('issueId', ${doneNonCandidateId}::text, 'seq', g, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 20) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment', 'deferred_issue_execution',
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 25) AS g
    `);
    await db.$client.unsafe("ANALYZE agent_wakeup_requests");

    const { result: moderateResult, queries: moderateQueries } = await captureClientQueries(db, () =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
    );
    expect(moderateResult.activeWakes.map((w) => w.id).sort()).toEqual(
      [childWakeId, explicitBlockerWakeId, reviewWakeId].sort(),
    );
    expect((await measurePlanBuffers(db, moderateQueries[0]!.query, moderateQueries[0]!.params, false)).buffers).toBeLessThan(800);
    expect((await measurePlanBuffers(db, moderateQueries[0]!.query, moderateQueries[0]!.params, true)).buffers).toBeLessThan(800);

    await db.execute(sql`UPDATE ${agentWakeupRequests} SET status = 'completed' WHERE id = ${malformedWakeId}::uuid`);
    const tailCandidateIssueId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await insertIssue({
      id: tailCandidateIssueId, companyId, identifier: "SWS-TAIL-129",
      title: "High-lexicographic review task beyond first 128 keys", status: "in_review", assigneeAgentId: workerId,
    });
    const tailCandidateWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: tailCandidateWakeId, companyId, agentId: workerId, source: "assignment", status: "queued",
      reason: "issue_assigned", idempotencyKey: "tail-cutoff-wake", payload: { issueId: tailCandidateIssueId, blob: toastBlob },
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
      loadActiveChatEndpoints: false, loadReviewFacts: true,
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
      loadActiveChatEndpoints: false, loadReviewFacts: true,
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
      const toastBlob36k = makeIncompressibleHex(4_500);
      const descPad = "x".repeat(600);

      // Seed 4,500 blocked tasks, 500 in_review tasks, 1,500 child tasks, and 2,000 done tasks.
      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, identifier, title, description, status, assignee_agent_id)
        SELECT gen_random_uuid(), ${companyId}::uuid, 'LWS-BLK-' || g, 'Blocked ' || g, ${descPad}, 'blocked', ${workerId}::uuid
        FROM generate_series(1, 4500) AS g
      `);
      const blockedRows = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM ${issues}
        WHERE company_id = ${companyId}::uuid AND status = 'blocked' ORDER BY id::text ASC
      `);
      const blockedIds = Array.from(blockedRows).map((row) => row.id);

      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, identifier, title, description, status, assignee_agent_id)
        SELECT gen_random_uuid(), ${companyId}::uuid, 'LWS-REV-' || g, 'Review ' || g, ${descPad}, 'in_review', ${workerId}::uuid
        FROM generate_series(1, 500) AS g
      `);
      const reviewRows = await db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM ${issues}
        WHERE company_id = ${companyId}::uuid AND status = 'in_review' ORDER BY id::text ASC
      `);
      const reviewIds = Array.from(reviewRows).map((row) => row.id);

      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, parent_id, identifier, title, description, status, assignee_agent_id)
        SELECT gen_random_uuid(), ${companyId}::uuid,
          (${sql.param(blockedIds.slice(0, 500))}::uuid[])[1 + (g % 500)],
          'LWS-CHD-' || g, 'Child ' || g, ${descPad},
          CASE WHEN g % 3 = 0 THEN 'backlog' WHEN g % 3 = 1 THEN 'todo' ELSE 'in_progress' END,
          ${workerId}::uuid
        FROM generate_series(1, 1500) AS g
      `);
      await db.execute(sql`
        INSERT INTO ${issues} (id, company_id, identifier, title, description, status, assignee_agent_id)
        SELECT gen_random_uuid(), ${companyId}::uuid, 'LWS-DON-' || g, 'Done ' || g, ${descPad}, 'done', ${workerId}::uuid
        FROM generate_series(1, 2000) AS g
      `);

      // Anchor deterministic low/high boundary tasks and place a settled `done` relation target
      // at exact `idxOffset = 1` (`00000000-...0002`), strictly before the 63/64 bucket boundary so
      // unfiltered `_shared_candidate_wake_issue_ord` shifts subsequent offsets while post-match
      // eligibility still excludes the settled `done` relation wake.
      await insertIssue({
        id: "00000000-0000-4000-8000-000000000001",
        companyId, identifier: "LWS-BLK-LOW", title: "Lowest-UUID blocked task", status: "blocked", assigneeAgentId: workerId,
      });
      const settledDoneBlockerId = await insertIssue({
        id: "00000000-0000-4000-8000-000000000002",
        companyId, identifier: "LWS-DONE-SETTLED", title: "Settled done blocker", status: "done", assigneeAgentId: workerId,
      });
      await insertIssue({
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        companyId, identifier: "LWS-BLK-HIGH", title: "Highest-UUID blocked task", status: "blocked", assigneeAgentId: workerId,
      });
      const workspaceDoneBlockerId = await insertIssue({
        companyId, identifier: "LWS-DONE-WS", title: "Workspace-bound done blocker", status: "done", assigneeAgentId: workerId,
      });
      const workspaceId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: workspaceId, companyId, mode: "isolated_workspace", strategyType: "git_worktree", name: "Active Blocker WS",
      });
      await db.execute(sql`UPDATE ${issues} SET execution_workspace_id = ${workspaceId}::uuid WHERE id = ${workspaceDoneBlockerId}::uuid`);

      const rootTodoBlockerId = await insertIssue({
        companyId, identifier: "LWS-ROOT-TODO-BLK", title: "Root todo blocker", status: "todo", assigneeAgentId: workerId,
      });

      await db.execute(sql`
        INSERT INTO ${issueRelations} (company_id, issue_id, related_issue_id, type)
        SELECT ${companyId}::uuid,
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

      const { endpointId, principalId } = await seedActiveSlackEndpoint(companyId, workerId, "LWS", at);
      const expectedExternalWaitIssueIds = reviewIds.slice(0, 6);
      const nonWaitReviewIds = reviewIds.slice(6);

      await db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`
          INSERT INTO ${chatConversations} (
            id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id,
            external_label, is_direct_message, state
          )
          SELECT gen_random_uuid(), ${companyId}::uuid, ${endpointId}::uuid,
            (${sql.param(blockedIds.slice(0, 1500))}::uuid[])[g],
            'C-HIST-' || g, 'slack:hist:' || g, 'DM', true,
            CASE WHEN g % 3 = 0 THEN 'waiting' ELSE 'completed' END
          FROM generate_series(1, 1500) AS g
        `);
        await tx.execute(sql`
          WITH ins_runs AS (
            INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, native_issue_id, status, context_snapshot)
            SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'issue',
              (${sql.param(blockedIds.slice(0, 2000))}::uuid[])[g], 'succeeded',
              jsonb_build_object('blob', ${toastBlob36k}::text)
            FROM generate_series(1, 2000) AS g
            RETURNING id, native_issue_id
          )
          INSERT INTO ${statusDecisions} (
            id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
            from_status, to_status, application_state, reason_code, decision_json, decision_digest
          )
          SELECT gen_random_uuid(), ${companyId}::uuid, r.native_issue_id, r.id, gen_random_uuid(),
            1, 'v1', 'in_progress', 'blocked', 'applied', 'blocker_detected', '{}'::jsonb, 'digest:' || r.id::text
          FROM ins_runs r
        `);
        await tx.execute(sql`
          INSERT INTO ${chatConversations} (
            id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id,
            external_label, is_direct_message, state
          )
          SELECT gen_random_uuid(), ${companyId}::uuid, ${endpointId}::uuid,
            (${sql.param(nonWaitReviewIds.slice(0, 20))}::uuid[])[g],
            'C-NONWAIT-' || g, 'slack:nonwait:' || g, 'DM', true, 'waiting'
          FROM generate_series(1, 20) AS g
        `);
        await tx.execute(sql`
          WITH ins_rev_runs AS (
            INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, native_issue_id, status, context_snapshot)
            SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'issue', u.issue_id::uuid, 'succeeded',
              jsonb_build_object('blob', ${toastBlob36k}::text)
            FROM unnest(${sql.param(nonWaitReviewIds)}::text[]) AS u(issue_id)
            RETURNING id, native_issue_id
          ),
          ins_rev_decisions AS (
            INSERT INTO ${statusDecisions} (
              id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
              from_status, to_status, application_state, reason_code, decision_json, decision_digest
            )
            SELECT gen_random_uuid(), ${companyId}::uuid, r.native_issue_id, r.id, gen_random_uuid(),
              1, 'v1', 'in_progress', 'in_review', 'applied', 'work_completed_for_review', '{}'::jsonb, 'digest:' || r.id::text
            FROM ins_rev_runs r
            RETURNING id, issue_id
          )
          UPDATE ${issues} SET last_status_decision_id = d.id FROM ins_rev_decisions d WHERE ${issues.id} = d.issue_id
        `);
      });

      for (const issueId of expectedExternalWaitIssueIds) {
        await seedSlackWaitingIssue({
          companyId, workerId, endpointId, principalId, issueId, at, extraContext: { blob: toastBlob36k },
        });
      }

      // Query the EXACT unfiltered candidate set ranked by `_shared_candidate_wake_issue_ord`
      // (including `settledDoneBlockerId` from `issue_relations`) so offsets 0, 63, 64, and N - 1
      // exercise the true 64-UUID bucket boundaries even when an ineligible relation precedes them.
      const unfilteredCandidateRows = await db.execute<{ id: string }>(sql`
        SELECT DISTINCT candidate_id AS id
        FROM (
          SELECT id::text AS candidate_id FROM ${issues}
          WHERE company_id = ${companyId}::uuid AND status IN ('in_review', 'blocked')
          UNION ALL
          SELECT id::text AS candidate_id FROM ${issues}
          WHERE company_id = ${companyId}::uuid
            AND status IN ('backlog', 'todo', 'in_progress')
            AND parent_id IS NOT NULL
          UNION ALL
          SELECT ir.issue_id::text AS candidate_id FROM ${issueRelations} ir
          WHERE ir.company_id = ${companyId}::uuid AND ir.type = 'blocks'
        ) c
        ORDER BY candidate_id ASC
      `);
      const unfilteredCandidateIds = Array.from(unfilteredCandidateRows).map((r) => r.id);
      expect(unfilteredCandidateIds.length).toBeGreaterThan(6_500);

      const settledOrdIndex = unfilteredCandidateIds.indexOf(settledDoneBlockerId);
      expect(settledOrdIndex).toBe(1);
      const boundaryOffsets = [0, 63, 64, unfilteredCandidateIds.length - 1];

      const boundaryTargets = boundaryOffsets.map((offset) => unfilteredCandidateIds[offset]!);
      const sampledEligibleIds = Array.from({ length: 294 }, (_, idx) => {
        const candidate = unfilteredCandidateIds[
          1 + Math.floor(((idx + 1) * (unfilteredCandidateIds.length - 3)) / 295)
        ]!;
        return candidate === settledDoneBlockerId ? rootTodoBlockerId : candidate;
      });
      const uniqueEligibleWakeIssueIds = [
        ...new Set([...boundaryTargets, rootTodoBlockerId, workspaceDoneBlockerId, ...sampledEligibleIds]),
      ];
      expect(uniqueEligibleWakeIssueIds).not.toContain(settledDoneBlockerId);
      expect(uniqueEligibleWakeIssueIds.length).toBeGreaterThanOrEqual(290);

      // Add a second active wake at exact `_shared_candidate_wake_issue_ord` idxOffset = 64
      // (first slot of bucket 1) to verify multi-wake reconstruction per bucket slot.
      const duplicateTargetIssueId = unfilteredCandidateIds[64]!;
      const allExpectedEligibleWakeTargets = [...uniqueEligibleWakeIssueIds, duplicateTargetIssueId];

      await db.execute(sql`
        INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, reason, payload)
        SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment',
          'deferred_issue_execution', 'issue_assigned',
          jsonb_build_object('issueId', u.issue_id, 'blob', ${toastBlob36k}::text)
        FROM unnest(${sql.param([...allExpectedEligibleWakeTargets, settledDoneBlockerId])}::text[]) AS u(issue_id)
      `);
      await db.execute(sql`
        INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
        SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment',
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
              loadActiveChatEndpoints: false, loadReviewFacts: true,
            }),
          );
          const meterAfter = meter.read();
          const toastDelta = (await readWakeToastBlocks()) - toastBefore;

          expect(meterAfter.statements - meterBefore.statements).toBe(1);
          expect(meterAfter.waits - meterBefore.waits).toBe(1);
          expect(sharedQueries).toHaveLength(1);
          expect(toastDelta).toBe(0);

          expect(shared.activeWakes).toHaveLength(allExpectedEligibleWakeTargets.length);
          expect(shared.activeWakes.map((w) => w.issueId).sort()).toEqual(
            [...allExpectedEligibleWakeTargets].sort(),
          );
          expect(shared.activeWakes.some((w) => w.issueId === settledDoneBlockerId)).toBe(false);
          expect(shared.activeWakes.some((w) => w.issueId === rootTodoBlockerId)).toBe(true);
          expect(shared.activeWakes.some((w) => w.issueId === workspaceDoneBlockerId)).toBe(true);
          for (const boundaryId of boundaryTargets) {
            expect(shared.activeWakes.some((w) => w.issueId === boundaryId)).toBe(true);
          }
          expect(shared.activeWakes.filter((w) => w.issueId === duplicateTargetIssueId)).toHaveLength(2);
          expect(
            shared.activeWakes.every((w) => w.payloadIssueId === w.issueId && w.recoveryActionId === null),
          ).toBe(true);

          for (const forceGeneric of [false, true]) {
            const { plan, buffers, timeMs } = await measurePlanBuffers(
              singleConnDb, sharedQueries[0]!.query, sharedQueries[0]!.params, forceGeneric,
            );
            const nodes = flattenRawPlan(plan);
            expect(
              nodes.some((n) => n["Index Name"] === "agent_wakeup_requests_company_active_issue_idx"),
            ).toBe(true);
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
            expect(buffers).toBeLessThan(3_800);
            expect(timeMs).toBeLessThan(150);
          }

          const { result: extWaits, queries: extQueries } = await captureClientQueries(singleConnDb, () =>
            listExternalReviewWaits(singleConnDb, companyId, reviewIds, {
              activeEndpoints: [{ id: endpointId, assignedAgentId: workerId }],
            }),
          );
          expect(extWaits.map((w) => w.issueId).sort()).toEqual([...expectedExternalWaitIssueIds].sort());
          expect(extQueries).toHaveLength(3);

          for (const forceGeneric of [false, true]) {
            const extPlan = await explainAutoOrGenericPlan(
              singleConnDb, extQueries[0]!.query, extQueries[0]!.params, forceGeneric,
            );
            const extNodes = flattenRawPlan(extPlan);
            expect(extNodes.some((n) => n["Index Name"] === "status_decisions_company_external_wait_idx")).toBe(true);
            expect(extNodes.some((n) => n["Index Name"] === "chat_conversations_company_active_issue_idx")).toBe(true);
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

        await singleConnDb.$client.unsafe(
          "ANALYZE issues, issue_relations, agent_wakeup_requests, status_decisions, heartbeat_runs, chat_conversations",
        );
        await verifyBothPlansAndParity();

        const controlToastBefore = await readWakeToastBlocks();
        await singleConnDb.$client.unsafe(
          `SELECT count(*) FROM agent_wakeup_requests
           WHERE company_id = $1
             AND status IN ('queued', 'deferred_issue_execution', 'claimed')
             AND (payload ->> 'issueId') = ANY($2::text[])
             AND (payload ->> 'blob') IS NOT NULL`,
          [companyId, unfilteredCandidateIds],
        );
        expect((await readWakeToastBlocks()) - controlToastBefore).toBeGreaterThan(1_500);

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

  it("caches empty open-decision presence when actor readCondition is present without caching false empties for unreadable private target issues", async () => {
    invalidateDecisionPresenceCache(db);
    const { companyId, workerId } = await seedCompany("DEC");
    const viewerUserId = `viewer-${randomUUID()}`;
    const ownerUserId = `owner-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: viewerUserId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId,
        principalType: "user",
        principalId: ownerUserId,
        status: "active",
        membershipRole: "owner",
      },
    ]);

    const settledOriginIssueId = await insertIssue({
      companyId,
      identifier: "DEC-1",
      title: "Settled decision origin",
      status: "in_progress",
    });
    const settledRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: settledRunId,
      companyId,
      agentId: workerId,
      invocationSource: "assignment",
      status: "succeeded",
    });
    await db.insert(decisions).values({
      id: randomUUID(),
      companyId,
      originAgentId: workerId,
      originIssueId: settledOriginIssueId,
      originRunId: settledRunId,
      title: "Already decided",
      body: "Historical decision",
      options: [{ id: "ok", label: "OK", effects: [] }],
      status: "decided",
      expiresAt: new Date(Date.now() + 3_600_000),
      signedSpec: "sig-decided",
      targetSnapshots: {},
      continuationPolicy: "none",
      metadata: {},
    });

    const viewerActor: AuthorizationActor = {
      type: "board",
      userId: viewerUserId,
      source: "cloud_tenant",
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const ownerActor: AuthorizationActor = {
      type: "board",
      userId: ownerUserId,
      source: "cloud_tenant",
      companyIds: [companyId],
      isInstanceAdmin: false,
    };
    const viewerReadCondition = await issueReadSqlCondition(db, viewerActor);
    const ownerReadCondition = await issueReadSqlCondition(db, ownerActor);
    invalidateDecisionPresenceCache(db);

    const { result: firstEmpty, queries: firstQueries } = await captureClientQueries(db, () =>
      loadDecisionLane({
        readDb: db,
        cacheDb: db,
        companyId,
        readCondition: viewerReadCondition,
        summaryOnly: true,
        dismissals: new Map(),
        includeAllSources: true,
        openDecisionLimit: 50,
        timing: createAttentionReadTiming(),
      }),
    );
    expect(firstEmpty.openDecisions).toEqual([]);
    expect(firstQueries).toHaveLength(1);
    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(true);

    const { result: cachedEmpty, queries: cachedQueries } = await captureClientQueries(db, () =>
      loadDecisionLane({
        readDb: db,
        cacheDb: db,
        companyId,
        readCondition: viewerReadCondition,
        summaryOnly: false,
        dismissals: new Map(),
        includeAllSources: true,
        openDecisionLimit: 50,
        timing: createAttentionReadTiming(),
      }),
    );
    expect(cachedEmpty.openDecisions).toEqual([]);
    expect(cachedQueries).toHaveLength(0);

    // Insert an open decision linked to a private target issue unreadable to viewerActor.
    const privateIssueId = randomUUID();
    await insertIssue({
      companyId,
      id: privateIssueId,
      identifier: "DEC-PRIV-1",
      title: "Private target issue",
      status: "in_progress",
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: ownerUserId,
    });
    const privateDecisionId = randomUUID();
    await db.insert(decisions).values({
      id: privateDecisionId,
      companyId,
      originAgentId: workerId,
      originIssueId: settledOriginIssueId,
      originRunId: settledRunId,
      title: "Private decision",
      body: "Targets private conversation",
      options: [{ id: "approve", label: "Approve", effects: [] }],
      status: "open",
      expiresAt: new Date(Date.now() + 3_600_000),
      signedSpec: "sig-private",
      targetSnapshots: {},
      continuationPolicy: "none",
      metadata: {},
    });
    await db.insert(decisionTargetIssues).values({
      decisionId: privateDecisionId,
      issueId: privateIssueId,
      companyId,
    });

    const restrictedRead = await loadDecisionLane({
      readDb: db,
      cacheDb: db,
      companyId,
      readCondition: viewerReadCondition,
      summaryOnly: false,
      dismissals: new Map(),
      includeAllSources: true,
      openDecisionLimit: 50,
      timing: createAttentionReadTiming(),
    });
    expect(restrictedRead.openDecisions).toEqual([]);
    // Must NOT mark the company globally empty when open decisions exist in the company.
    expect(isCompanyOpenDecisionsKnownEmpty(db, companyId)).toBe(false);

    const ownerRead = await loadDecisionLane({
      readDb: db,
      cacheDb: db,
      companyId,
      readCondition: ownerReadCondition,
      summaryOnly: false,
      dismissals: new Map(),
      includeAllSources: true,
      openDecisionLimit: 50,
      timing: createAttentionReadTiming(),
    });
    expect(ownerRead.openDecisions.map((d) => d.id)).toEqual([privateDecisionId]);
  });

  it("reads zero context_snapshot TOAST blocks in non-compact listAttentionExhaustedRuns for bound non-limit failures while preserving usage-limit account parity", async () => {
    const { companyId, workerId } = await seedCompany("EXR");
    const openIssueId = await insertIssue({
      companyId,
      identifier: "EXR-1",
      title: "Open task with exhausted runs",
      status: "in_progress",
    });
    const at = new Date("2026-07-15T12:00:00.000Z");
    const toastBlob64k = makeIncompressibleHex(16_000);
    const runIds = Array.from({ length: 12 }, () => randomUUID());

    await db.insert(heartbeatRuns).values(
      runIds.map((id, idx) => ({
        id,
        companyId,
        agentId: workerId,
        scopeKind: "issue" as const,
        issueId: idx % 2 === 0 ? openIssueId : null,
        nativeIssueId: idx % 2 === 1 ? openIssueId : null,
        status: "failed",
        error: `Failure ${idx}`,
        errorCode: "adapter_failed",
        resultJson: { stopReason: "error" },
        contextSnapshot: {
          issueId: openIssueId,
          aiConnection: { subscriptionId: "ignored-non-limit-sub" },
          blob: toastBlob64k,
        },
        createdAt: new Date(at.getTime() + idx * 1_000),
        updatedAt: new Date(at.getTime() + idx * 1_000),
        finishedAt: new Date(at.getTime() + idx * 1_000),
      })),
    );
    await db.insert(heartbeatRunEvents).values(
      runIds.map((runId) => ({
        companyId,
        agentId: workerId,
        runId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })),
    );

    const singleConnDb = createDb(h.connectionString, { maxConnections: 1 });
    try {
      await singleConnDb.$client.unsafe("ANALYZE heartbeat_runs, heartbeat_run_events, issues, agents");
      const readRunsToastBlocks = async () => {
        await singleConnDb.$client.unsafe("SELECT pg_stat_force_next_flush()");
        await singleConnDb.$client.unsafe("SELECT pg_stat_clear_snapshot()");
        const rows = (await singleConnDb.$client.unsafe(
          `SELECT coalesce(sum(toast_blks_read + toast_blks_hit), 0)::int AS blocks
           FROM pg_statio_user_tables WHERE relname = 'heartbeat_runs'`,
        )) as Array<{ blocks: number }>;
        return rows[0]?.blocks ?? 0;
      };

      const toastBefore = await readRunsToastBlocks();
      const { result: compactRows } = await captureClientQueries(singleConnDb, () =>
        listAttentionExhaustedRuns(singleConnDb as unknown as Db, companyId, {
          excludeClosedIssues: true,
          compact: true,
        }),
      );
      const { result: nonCompactRows, queries } = await captureClientQueries(singleConnDb, () =>
        listAttentionExhaustedRuns(singleConnDb as unknown as Db, companyId, {
          excludeClosedIssues: true,
          compact: false,
        }),
      );
      const toastDelta = (await readRunsToastBlocks()) - toastBefore;

      expect(queries[0]?.query).not.toContain("raw_context_snapshot");
      expect(compactRows).toHaveLength(12);
      expect(nonCompactRows).toHaveLength(12);
      expect(nonCompactRows.every((r) => r.boundTaskId === openIssueId && r.account === null && !r.providerLimited)).toBe(
        true,
      );
      expect(toastDelta).toBe(0);

      for (const forceGeneric of [false, true]) {
        const { buffers } = await measurePlanBuffers(
          singleConnDb,
          queries[0]!.query,
          queries[0]!.params,
          forceGeneric,
        );
        expect(buffers).toBeLessThan(200);
      }

      // Usage-limit failure still extracts account from context_snapshot.
      const limitRunId = randomUUID();
      await singleConnDb.insert(heartbeatRuns).values({
        id: limitRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        issueId: openIssueId,
        status: "failed",
        error: "Quota reached",
        errorCode: "native_provider_usage_limit",
        resultJson: { providerFailure: { category: "quota_exhausted", retryAt: "2099-03-01T00:00:00.000Z" } },
        contextSnapshot: { aiConnection: { connectionId: "conn-limit-1" }, blob: toastBlob64k },
        createdAt: new Date(at.getTime() + 99_000),
        updatedAt: new Date(at.getTime() + 99_000),
        finishedAt: new Date(at.getTime() + 99_000),
      });
      await singleConnDb.insert(heartbeatRunEvents).values({
        companyId,
        agentId: workerId,
        runId: limitRunId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      });

      const withLimit = await listAttentionExhaustedRuns(singleConnDb as unknown as Db, companyId, {
        excludeClosedIssues: true,
        compact: false,
      });
      const limitRow = withLimit.find((r) => r.id === limitRunId);
      expect(limitRow).toMatchObject({
        providerLimited: true,
        providerRetryAt: "2099-03-01T00:00:00.000Z",
        account: "conn-limit-1",
      });
    } finally {
      await singleConnDb.$client.end({ timeout: 1 });
    }
  });

  it("queries agents once per authenticated attention feed read and collapses multi-hop blockedWorkCountMap traversal into one recursive SQL statement", async () => {
    const { companyId, workerId, errorAgentId } = await seedCompany("AGB");
    const viewerUserId = `viewer-${randomUUID()}`;
    const otherOwnerId = `other-${randomUUID()}`;
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: viewerUserId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId,
        principalType: "user",
        principalId: otherOwnerId,
        status: "active",
        membershipRole: "owner",
      },
    ]);

    const erroredAgentId = randomUUID();
    const privateAgentId = randomUUID();
    await db.insert(agents).values([
      {
        id: erroredAgentId,
        companyId,
        name: "Errored Public Bot",
        role: "engineer",
        status: "error",
        errorReason: "adapter_crash",
      },
      {
        id: privateAgentId,
        companyId,
        name: "Secret Private Bot",
        role: "engineer",
        status: "error",
        errorReason: "private_crash",
        visibility: "private",
        privacyOwnerUserId: otherOwnerId,
        createdByUserId: otherOwnerId,
      },
    ]);
    await db.insert(agentRuntimeState).values({
      agentId: erroredAgentId,
      companyId,
      adapterType: "process",
      sessionId: "sess-1",
      stateJson: {},
      lastError: "Process exited with code 137",
    });

    const failedIssueId = await insertIssue({
      companyId,
      identifier: "AGB-FAIL-1",
      title: "Failed run task",
      status: "in_progress",
      assigneeUserId: viewerUserId,
    });
    const publicFailedRunId = randomUUID();
    const privateFailedRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: publicFailedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        issueId: failedIssueId,
        status: "failed",
        error: "Public worker failed",
        errorCode: "adapter_failed",
      },
      {
        id: privateFailedRunId,
        companyId,
        agentId: privateAgentId,
        scopeKind: "issue",
        issueId: failedIssueId,
        status: "failed",
        error: "Private worker failed",
        errorCode: "adapter_failed",
      },
    ]);
    await db.insert(heartbeatRunEvents).values([
      {
        companyId,
        agentId: workerId,
        runId: publicFailedRunId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      },
      {
        companyId,
        agentId: privateAgentId,
        runId: privateFailedRunId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      },
    ]);

    // Seed a 5-hop blocked dependency + child graph with a diamond, a cycle, and closed/hidden exclusions.
    // Root R1 blocks D1 -> blocks D2 -> blocks D3 -> has child C4 -> has child C5 (5 open tasks),
    // plus cycle D2 <-> D3, plus done task DONE1 and hidden task HID1.
    // Root R2 blocks D2 directly (reaches D2, D3, C4, C5 = 4 open tasks).
    const r1 = await insertIssue({
      companyId,
      identifier: "AGB-R1",
      title: "Terminal Blocker Root 1",
      status: "blocked",
      assigneeUserId: viewerUserId,
    });
    const r2 = await insertIssue({
      companyId,
      identifier: "AGB-R2",
      title: "Terminal Blocker Root 2",
      status: "blocked",
      assigneeUserId: viewerUserId,
    });
    const d1 = await insertIssue({ companyId, identifier: "AGB-D1", title: "Dep 1", status: "blocked" });
    const d2 = await insertIssue({ companyId, identifier: "AGB-D2", title: "Dep 2", status: "blocked" });
    const d3 = await insertIssue({ companyId, identifier: "AGB-D3", title: "Dep 3", status: "todo" });
    const c4 = await insertIssue({
      companyId,
      parentId: d3,
      identifier: "AGB-C4",
      title: "Child 4",
      status: "in_progress",
    });
    const c5 = await insertIssue({
      companyId,
      parentId: c4,
      identifier: "AGB-C5",
      title: "Child 5",
      status: "todo",
    });
    const doneDep = await insertIssue({ companyId, identifier: "AGB-DONE", title: "Done dep", status: "done" });
    const hiddenDep = randomUUID();
    await db.insert(issues).values({
      id: hiddenDep,
      companyId,
      identifier: "AGB-HID",
      title: "Hidden dep",
      status: "todo",
      hiddenAt: new Date(),
    });
    await db.insert(issueRelations).values([
      { companyId, issueId: r1, relatedIssueId: d1, type: "blocks" },
      { companyId, issueId: d1, relatedIssueId: d2, type: "blocks" },
      { companyId, issueId: d2, relatedIssueId: d3, type: "blocks" },
      { companyId, issueId: d3, relatedIssueId: d2, type: "blocks" },
      { companyId, issueId: r2, relatedIssueId: d2, type: "blocks" },
      { companyId, issueId: r1, relatedIssueId: doneDep, type: "blocks" },
      { companyId, issueId: d1, relatedIssueId: hiddenDep, type: "blocks" },
    ]);

    const viewerActor: AuthorizationActor = {
      type: "board",
      userId: viewerUserId,
      source: "cloud_tenant",
      companyIds: [companyId],
      isInstanceAdmin: false,
    };

    const singleConnDb = createDb(h.connectionString, { maxConnections: 1 });
    try {
      const svc = attentionService(singleConnDb as unknown as Db);
      const { result: feed, queries } = await captureClientQueries(singleConnDb, () =>
        svc.list(companyId, {
          userId: viewerUserId,
          actor: viewerActor,
          view: "all",
        }),
      );

      // Verify errored public agents are surfaced while private agent is filtered out,
      // and runtime lastError is joined for errored agents (suppressing duplicate provider-limit errors).
      const errorCards = feed.items.filter((item) => item.sourceKind === "agent_error_alert");
      expect(errorCards.map((item) => item.subject.id).sort()).toEqual([erroredAgentId, errorAgentId].sort());
      const erroredCard = errorCards.find((item) => item.subject.id === erroredAgentId);
      expect(erroredCard?.detail).toMatchObject({
        kind: "agent_error",
        failureReasonExcerpt: "adapter_crash",
      });

      // Verify failed runs filtered out privateAgentId.
      const failedCards = feed.items.filter((item) => item.sourceKind === "failed_run");
      expect(failedCards.map((item) => item.subject.id)).toEqual([publicFailedRunId]);

      // Verify exact per-root blocked task counts across multi-hop DAG + children + cycle.
      const r1Card = feed.items.find((item) => item.sourceKind === "blocker_attention" && item.subject.id === r1);
      const r2Card = feed.items.find((item) => item.sourceKind === "blocker_attention" && item.subject.id === r2);
      expect(r1Card?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 5 });
      expect(r1Card?.whyNow).toContain("Blocks 5 tasks");
      expect(r2Card?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 4 });
      expect(r2Card?.whyNow).toContain("Blocks 4 tasks");

      // `agents` table must be queried only ONCE across all lanes + presentation + private-agent redaction
      // (excluding joined subqueries like listAttentionExhaustedRuns / scheduledProviderWaits).
      const standaloneAgentsQueries = queries.filter(
        (q) => /\bfrom "agents"(?:\s|$)/i.test(q.query) && !/\bheartbeat_runs\b/i.test(q.query),
      );
      expect(standaloneAgentsQueries).toHaveLength(1);

      // Blocked-work count traversal must execute in 1 recursive SQL statement instead of 2 * depth BFS round-trips,
      // and avoid full-table Seq Scans under both auto and force_generic_plan.
      const blockedWalkQueries = queries.filter((q) => q.query.includes('"blocked_work_edges"'));
      expect(blockedWalkQueries).toHaveLength(1);
      await singleConnDb.$client.unsafe("ANALYZE issues, issue_relations");
      for (const forceGeneric of [false, true]) {
        const { buffers } = await measurePlanBuffers(
          singleConnDb,
          blockedWalkQueries[0]!.query,
          blockedWalkQueries[0]!.params,
          forceGeneric,
        );
        expect(buffers).toBeLessThan(200);
      }
    } finally {
      await singleConnDb.$client.end({ timeout: 1 });
    }
  });
});
