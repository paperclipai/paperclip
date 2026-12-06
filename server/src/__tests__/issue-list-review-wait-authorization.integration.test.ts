import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, chatConversations, chatDeliveries, chatEndpointResources, chatEndpoints, chatExternalPrincipals,
  chatGitHubReviews, chatIdentityLinks, chatMessageLinks, companies, companyMemberships, createDb,
  heartbeatRuns, issueComments, issues, runIdentityContexts, statusDecisions, toolApplications, toolConnections,
  type Db } from "@paperclipai/db";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { seedBoundChatAuthorization } from "./helpers/bound-chat-authorization.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { issueService } from "../services/issues.js";
import { listExternalReviewWaits } from "../services/native-runtime/external-review-wait.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

// The bound-run message read of chat authorization. The inherited GitHub review
// read also starts from chat_message_links, but it does not join deliveries.
const boundRunLinkStatement = /from "chat_message_links" inner join "chat_deliveries"/i;

describePostgres("issue list review-wait authorization", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let f: Awaited<ReturnType<typeof seedBoundChatAuthorization>>;
  let statements: string[] | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("review-wait-authorization-");
    db = createDb(temporary.connectionString);
    const client = db.$client as unknown as { unsafe: (query: string, ...rest: unknown[]) => unknown };
    const unsafe = client.unsafe.bind(client);
    client.unsafe = (query: string, ...rest: unknown[]) => {
      statements?.push(query);
      return unsafe(query, ...rest);
    };
    f = await seedBoundChatAuthorization(db);
    // A second waiting conversation, on the other in-review issue, from the
    // same linked person.
    const otherConversationId = randomUUID(), otherCommentId = randomUUID(), deliveryId = randomUUID();
    await db.insert(chatConversations).values({ id: otherConversationId, companyId: f.companyId,
      endpointId: f.endpointId, resourceId: f.resourceId, issueId: f.otherIssueId,
      externalConversationId: "channel-1", externalThreadId: "thread-2", externalLabel: "Other thread", state: "active" });
    await db.insert(issueComments).values({ id: otherCommentId, companyId: f.companyId, issueId: f.otherIssueId,
      authorType: "user", authorUserId: f.userId, body: "Another request" });
    await db.insert(chatDeliveries).values({ id: deliveryId, companyId: f.companyId, endpointId: f.endpointId,
      conversationId: otherConversationId, principalId: f.principalId, providerEventId: deliveryId,
      deduplicationKey: deliveryId, eventKind: "message", normalizedEvent: {}, state: "processed", processedAt: new Date() });
    await db.insert(chatMessageLinks).values({ companyId: f.companyId, endpointId: f.endpointId,
      conversationId: otherConversationId, deliveryId, commentId: otherCommentId,
      providerMessageId: otherCommentId, direction: "inbound" });
    // Each issue waits on the reply that its succeeded native run asked for.
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: f.runId, companyId: f.companyId, agentId: f.agentId, status: "succeeded", runtimeMode: "native",
        nativeIssueId: f.issueId, contextSnapshot: f.context },
      { id: otherRunId, companyId: f.companyId, agentId: f.agentId, status: "succeeded", runtimeMode: "native",
        nativeIssueId: f.otherIssueId, contextSnapshot: { ...f.context, wakeCommentIds: [otherCommentId] } },
    ]);
    for (const [issueId, runId] of [[f.issueId, f.runId], [f.otherIssueId, otherRunId]] as const) {
      const decisionId = randomUUID();
      // The decision's assessment chain is not part of this read.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.insert(statusDecisions).values({ id: decisionId, companyId: f.companyId, issueId, runId,
          assessmentId: randomUUID(), decisionVersion: 1, policyVersion: "test", fromStatus: "in_progress",
          toStatus: "in_review", reasonCode: "external_chat_response_waiting", decisionJson: {},
          decisionDigest: decisionId, applicationState: "applied", appliedAt: new Date() });
      });
      await db.update(issues).set({ lastStatusDecisionId: decisionId }).where(eq(issues.id, issueId));
    }
  }, 60_000);

  afterAll(async () => {
    try { await db?.$client.end({ timeout: 1 }); }
    finally { await temporary?.cleanup(); }
  });

  async function boundRunLinkReads<T>(read: () => Promise<T>) {
    statements = [];
    try {
      const result = await read();
      return { result, reads: statements.filter((statement) => boundRunLinkStatement.test(statement)).length };
    } finally {
      statements = null;
    }
  }

  it("authorizes every wait of a page with one message read", async () => {
    const { result, reads } = await boundRunLinkReads(() =>
      listExternalReviewWaits(db, f.companyId, [f.issueId, f.otherIssueId]));
    expect(result.map((wait) => wait.issueId).sort()).toEqual([f.issueId, f.otherIssueId].sort());
    expect(reads).toBe(1);
  });

  it("reads the waits of an issue-list request once, for both attention maps", async () => {
    const { result, reads } = await boundRunLinkReads(() =>
      issueService(db).list(f.companyId, { includeBlockedInboxAttention: true }));
    expect(result.map((row) => row.id).sort()).toEqual([f.issueId, f.otherIssueId].sort());
    expect(reads).toBe(1);
  });

  it("handles non-object contexts, duplicate conversations, zero active endpoints, and deferred GitHub context fallback", async () => {
    // 1. Duplicate active/waiting conversations on the same issue must emit one wait.
    const dupConversationId = randomUUID();
    await db.insert(chatConversations).values({
      id: dupConversationId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      resourceId: f.resourceId,
      issueId: f.issueId,
      externalConversationId: "channel-1",
      externalThreadId: `dup-thread-${dupConversationId}`,
      externalLabel: "Duplicate thread",
      state: "waiting",
    });

    // 2. Non-object context_snapshot values must not throw in strict jsonpath projection.
    const [origRun] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));

    // 3. Issue has a historical GitHub review on another endpoint (so candidate query
    //    defers context_snapshot, inherited GitHub wait returns null, and fallback
    //    PK read loads the Slack authorizationContext and still authorizes the wait).
    const ghAppId = randomUUID(), ghConnId = randomUUID(), ghEndpointId = randomUUID(), ghReviewId = randomUUID();
    const slackCtxId = randomUUID();
    await db.insert(toolApplications).values({ id: ghAppId, companyId: f.companyId, name: "GH Fallback", type: "chat" });
    await db.insert(toolConnections).values({ id: ghConnId, companyId: f.companyId, applicationId: ghAppId,
      name: "GH Fallback", uid: ghConnId, transport: "chat_sdk", connectionPurpose: "channel", enabled: true, status: "active" });
    await db.insert(chatEndpoints).values({ id: ghEndpointId, companyId: f.companyId, connectionId: ghConnId,
      provider: "github", publicId: ghEndpointId, assignedAgentId: f.agentId, status: "paused" });
    await db.insert(chatGitHubReviews).values({
      id: ghReviewId,
      companyId: f.companyId,
      endpointId: ghEndpointId,
      issueId: f.issueId,
      runId: f.runId,
      repositoryId: "1",
      repository: "synthetic/repo",
      pullNumber: 1,
      headSha: "1".repeat(40),
      deliveryId: ghReviewId,
      configurationRevision: 1,
      state: "completed",
      policySnapshot: defaultGitHubReviewPolicy(),
      event: {
        event: "mention", deliveryId: ghReviewId, repositoryId: "1", repository: "synthetic/repo",
        pullNumber: 1, title: "Fallback", body: "", baseSha: "0".repeat(40), headSha: "1".repeat(40),
        baseBranch: "main", author: { id: "1", login: "a", isBot: false }, sender: { id: "1", login: "a" },
        draft: false, labels: [],
      },
      assessment: {
        reviewedCommit: "1".repeat(40), score: 5, complete: true, summary: "ok", rationale: "ok",
        coverage: { reviewedPaths: [], omittedPaths: [], limitations: [] }, findings: [],
      },
    });
    await db.insert(runIdentityContexts).values({
      id: slackCtxId,
      companyId: f.companyId,
      runId: f.runId,
      revision: 1,
      responsibleUserId: f.userId,
      messageId: f.commentId,
      cause: "chat",
      correlationId: "fallback-slack-ctx",
      status: "accepted",
    });

    try {
      // Duplicate conversation + deferred GitHub review fallback to Slack context:
      await db.update(heartbeatRuns).set({
        responsibleUserId: f.userId,
        activeIdentityContextId: slackCtxId,
      }).where(eq(heartbeatRuns.id, f.runId));
      const withFallback = await listExternalReviewWaits(db, f.companyId, [f.issueId, f.otherIssueId]);
      expect(withFallback.map((wait) => wait.issueId).sort()).toEqual([f.issueId, f.otherIssueId].sort());

      // Non-object JSONB values on context_snapshot (null, scalar, array, array-of-object)
      await db.update(heartbeatRuns).set({ activeIdentityContextId: null }).where(eq(heartbeatRuns.id, f.runId));
      for (const nonObjectSql of [
        "NULL::jsonb",
        "'null'::jsonb",
        "'123'::jsonb",
        "'[]'::jsonb",
        `'[{"source":"chat:slack","paperclipHarnessCheckedOut":true,"wakeCommentIds":["${f.commentId}"]}]'::jsonb`,
      ]) {
        await db.$client.unsafe(
          `UPDATE heartbeat_runs SET context_snapshot = ${nonObjectSql} WHERE id = $1::uuid`,
          [f.runId],
        );
        const waits = await listExternalReviewWaits(db, f.companyId, [f.issueId, f.otherIssueId]);
        expect(waits.map((wait) => wait.issueId)).toEqual([f.otherIssueId]);
      }

      // Zero active chat endpoints short-circuits cleanly.
      await db.update(heartbeatRuns).set({ contextSnapshot: origRun!.contextSnapshot }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(chatEndpoints).set({ status: "paused" }).where(eq(chatEndpoints.id, f.endpointId));
      expect(await listExternalReviewWaits(db, f.companyId, [f.issueId, f.otherIssueId])).toEqual([]);
    } finally {
      await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, f.endpointId));
      await db.update(heartbeatRuns).set({
        contextSnapshot: origRun!.contextSnapshot,
        activeIdentityContextId: null,
        responsibleUserId: null,
      }).where(eq(heartbeatRuns.id, f.runId));
      await db.delete(runIdentityContexts).where(eq(runIdentityContexts.id, slackCtxId));
      await db.delete(chatGitHubReviews).where(eq(chatGitHubReviews.id, ghReviewId));
      await db.delete(chatEndpoints).where(eq(chatEndpoints.id, ghEndpointId));
      await db.delete(toolConnections).where(eq(toolConnections.id, ghConnId));
      await db.delete(toolApplications).where(eq(toolApplications.id, ghAppId));
      await db.delete(chatConversations).where(and(
        eq(chatConversations.companyId, f.companyId),
        eq(chatConversations.id, dupConversationId),
      ));
    }
  });

  it("installs all four concurrent indexes and uses the partial external-wait indexes under generic prepared plans", async () => {
    const expectedIndexes = [
      "chat_conversations_company_active_issue_idx",
      "chat_github_reviews_company_endpoint_issue_latest_idx",
      "issue_recovery_actions_company_source_restore_hold_idx",
      "status_decisions_company_external_wait_idx",
    ];
    const indexRows = await db.$client<{ name: string; indisvalid: boolean; indisready: boolean }[]>`
      SELECT c.relname AS name, i.indisvalid, i.indisready
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY(${expectedIndexes}::text[])
      ORDER BY c.relname
    `;
    expect(indexRows).toEqual(expectedIndexes.map((name) => ({ name, indisvalid: true, indisready: true })));

    // Seed an isolated company with realistic non-wait status_decisions and
    // completed chat_conversations noise so generic prepared plans pick both
    // partial indexes cleanly.
    const planCompanyId = randomUUID();
    const planAgentId = randomUUID();
    const planAppId = randomUUID();
    const planConnId = randomUUID();
    const planEndpointId = randomUUID();
    const planResourceId = randomUUID();
    const planPrincipalId = randomUUID();
    const planUserId = `plan-chat-user-${planCompanyId.slice(0, 8)}`;
    await db.insert(companies).values({
      id: planCompanyId,
      name: "External wait plan proof",
      issuePrefix: `EW${planCompanyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: planAgentId,
      companyId: planCompanyId,
      name: "Plan chat runner",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      status: "active",
    });
    await db.insert(toolApplications).values({
      id: planAppId,
      companyId: planCompanyId,
      applicationKey: `chat:slack:${planEndpointId}`,
      name: "Slack",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: planConnId,
      companyId: planCompanyId,
      applicationId: planAppId,
      name: "Slack",
      uid: `chat-slack-${planEndpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: planEndpointId,
      companyId: planCompanyId,
      connectionId: planConnId,
      provider: "slack",
      publicId: randomUUID(),
      assignedAgentId: planAgentId,
      status: "active",
      providerAccountId: `plan-guild-${planCompanyId.slice(0, 8)}`,
      allowUnlinkedPeople: false,
    });
    await db.insert(chatEndpointResources).values({
      id: planResourceId,
      companyId: planCompanyId,
      endpointId: planEndpointId,
      type: "channel",
      providerResourceId: "plan-channel-1",
      label: "#plan-review",
      availability: "available",
      enabled: true,
    });
    await db.insert(chatExternalPrincipals).values({
      id: planPrincipalId,
      companyId: planCompanyId,
      provider: "slack",
      providerAccountId: `plan-guild-${planCompanyId.slice(0, 8)}`,
      externalId: "plan-user-1",
      kind: "user",
    });
    await db.insert(chatIdentityLinks).values({
      companyId: planCompanyId,
      endpointId: planEndpointId,
      principalId: planPrincipalId,
      paperclipUserId: planUserId,
      status: "linked",
    });
    await db.insert(companyMemberships).values({
      companyId: planCompanyId,
      principalType: "user",
      principalId: planUserId,
      status: "active",
      membershipRole: "member",
    });

    const targetIssueIds: string[] = [];
    const waitPairs: Array<[string, string]> = [];
    for (let i = 0; i < 12; i++) {
      const issueId = randomUUID();
      const conversationId = randomUUID();
      const commentId = randomUUID();
      const deliveryId = randomUUID();
      const runId = randomUUID();
      targetIssueIds.push(issueId);
      waitPairs.push([issueId, runId]);
      await db.insert(issues).values({
        id: issueId,
        companyId: planCompanyId,
        title: `Plan wait issue ${i}`,
        status: "in_review",
        assigneeAgentId: planAgentId,
      });
      await db.insert(chatConversations).values({
        id: conversationId,
        companyId: planCompanyId,
        endpointId: planEndpointId,
        resourceId: planResourceId,
        issueId,
        externalConversationId: "plan-channel-1",
        externalThreadId: `plan-thread-${i}`,
        externalLabel: `Plan thread ${i}`,
        state: i % 2 === 0 ? "active" : "waiting",
      });
      await db.insert(issueComments).values({
        id: commentId,
        companyId: planCompanyId,
        issueId,
        authorType: "user",
        authorUserId: planUserId,
        body: `Plan wait request ${i}`,
      });
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId: planCompanyId,
        endpointId: planEndpointId,
        conversationId,
        principalId: planPrincipalId,
        providerEventId: deliveryId,
        deduplicationKey: deliveryId,
        eventKind: "message",
        normalizedEvent: {},
        state: "processed",
        processedAt: new Date(),
      });
      await db.insert(chatMessageLinks).values({
        companyId: planCompanyId,
        endpointId: planEndpointId,
        conversationId,
        deliveryId,
        commentId,
        providerMessageId: commentId,
        direction: "inbound",
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: planCompanyId,
        agentId: planAgentId,
        status: "succeeded",
        runtimeMode: "native",
        nativeIssueId: issueId,
        contextSnapshot: {
          source: "chat:slack",
          paperclipHarnessCheckedOut: true,
          wakeCommentIds: [commentId],
        },
      });
    }

    // Seed historical completed conversations and non-wait status_decisions noise.
    await db.$client`
      with noise_issues as (
        insert into issues (company_id, title, status, assignee_agent_id)
        select ${planCompanyId}, 'Done chat ' || g, 'done', ${planAgentId}
        from generate_series(1, 200) g
        returning id
      ),
      numbered as (
        select id, row_number() over () as rn from noise_issues
      )
      insert into chat_conversations (company_id, endpoint_id, resource_id, issue_id, external_conversation_id, external_thread_id, external_label, state)
      select ${planCompanyId}, ${planEndpointId}, ${planResourceId}, n.id, 'plan-channel-1', 'done-' || n.rn || '-' || c, 'Done thread', 'completed'
      from numbered n cross join generate_series(1, 8) c
    `;
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      for (const [issueId, runId] of waitPairs) {
        const decisionId = randomUUID();
        await tx.insert(statusDecisions).values({
          id: decisionId,
          companyId: planCompanyId,
          issueId,
          runId,
          assessmentId: randomUUID(),
          decisionVersion: 1,
          policyVersion: "test",
          fromStatus: "in_progress",
          toStatus: "in_review",
          reasonCode: "external_chat_response_waiting",
          decisionJson: {},
          decisionDigest: decisionId,
          applicationState: "applied",
          appliedAt: new Date(),
        });
        await tx.update(issues).set({ lastStatusDecisionId: decisionId }).where(eq(issues.id, issueId));
      }
      await tx.execute(sql`
        insert into status_decisions (company_id, issue_id, run_id, assessment_id, decision_version, policy_version, from_status, to_status, reason_code, decision_json, decision_digest, application_state)
        select ${planCompanyId}, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), g, 'v1', 'in_progress', 'done',
          'work_completed', '{}'::jsonb, md5(${planCompanyId}::text || '-wait-noise-' || g::text), 'applied'
        from generate_series(1, 1500) g
      `);
    });
    await db.$client.unsafe("vacuum analyze issues, status_decisions, chat_conversations, chat_endpoints, heartbeat_runs");

    const planDb = createDb(temporary.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () =>
        listExternalReviewWaits(planDb, planCompanyId, targetIssueIds),
      );
      expect(captured.result.map((wait) => wait.issueId).sort()).toEqual([...targetIssueIds].sort());

      const candidatesQ = captured.queries.find(
        (q) => q.query.includes('"status_decisions"') && q.query.includes('"chat_conversations"'),
      );
      expect(candidatesQ).toBeDefined();
      const candidatesNodes = await explainGenericPlan(planDb, candidatesQ!);

      const sdNode = candidatesNodes.find((n) => n.index === "status_decisions_company_external_wait_idx");
      const convNode = candidatesNodes.find((n) => n.index === "chat_conversations_company_active_issue_idx");
      expect(sdNode, `candidatesNodes: ${JSON.stringify(candidatesNodes)}`).toBeDefined();
      expect(convNode, `candidatesNodes: ${JSON.stringify(candidatesNodes)}`).toBeDefined();
      expect(sdNode!.type).toBe("Index Only Scan");
      expect(convNode!.type).toBe("Index Only Scan");
      expect(candidatesNodes.some((n) => n.type === "Seq Scan" && n.relation === "status_decisions")).toBe(false);
      expect(candidatesNodes.some((n) => n.type === "Seq Scan" && n.relation === "chat_conversations")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
