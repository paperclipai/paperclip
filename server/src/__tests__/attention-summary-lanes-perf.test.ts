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
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  runIdentityContexts,
  statusDecisions,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { loadSharedAttentionLivenessFacts } from "../services/issue-review-attention-queries.js";
import { listExternalReviewWaits } from "../services/native-runtime/external-review-wait.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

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
});
