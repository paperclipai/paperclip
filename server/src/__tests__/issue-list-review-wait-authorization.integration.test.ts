import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, chatConversations, chatDeliveries, chatEndpointResources, chatEndpoints,
  chatExternalPrincipals, chatGitHubReviews, chatIdentityLinks, chatMessageLinks, companies,
  companyMemberships, createDb, heartbeatRuns, issueComments, issues, runIdentityContexts,
  statusDecisions, toolApplications, toolConnections, type Db } from "@paperclipai/db";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { seedBoundChatAuthorization } from "./helpers/bound-chat-authorization.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";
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

    // Seed an isolated company via `seedBoundChatAuthorization` plus realistic
    // non-wait status_decisions and completed chat_conversations noise so
    // generic prepared plans pick both partial indexes cleanly.
    const planSuffix = randomUUID().slice(0, 6).toUpperCase();
    const pf = await seedBoundChatAuthorization(db, {
      issuePrefix: `EW${planSuffix}`,
      providerAccountId: `plan-guild-${planSuffix}`,
      userId: `plan-chat-user-${planSuffix}`,
    });
    const targetIssueIds: string[] = [pf.issueId];
    const waitPairs: Array<[string, string]> = [[pf.issueId, pf.runId]];
    await db.insert(heartbeatRuns).values({
      id: pf.runId,
      companyId: pf.companyId,
      agentId: pf.agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: pf.issueId,
      contextSnapshot: pf.context,
    });
    for (let i = 0; i < 11; i++) {
      const issueId = randomUUID();
      const conversationId = randomUUID();
      const commentId = randomUUID();
      const deliveryId = randomUUID();
      const runId = randomUUID();
      targetIssueIds.push(issueId);
      waitPairs.push([issueId, runId]);
      await db.insert(issues).values({
        id: issueId,
        companyId: pf.companyId,
        title: `Plan wait issue ${i}`,
        status: "in_review",
        assigneeAgentId: pf.agentId,
      });
      await db.insert(chatConversations).values({
        id: conversationId,
        companyId: pf.companyId,
        endpointId: pf.endpointId,
        resourceId: pf.resourceId,
        issueId,
        externalConversationId: "channel-1",
        externalThreadId: `plan-thread-${i}`,
        externalLabel: `Plan thread ${i}`,
        state: i % 2 === 0 ? "active" : "waiting",
      });
      await db.insert(issueComments).values({
        id: commentId,
        companyId: pf.companyId,
        issueId,
        authorType: "user",
        authorUserId: pf.userId,
        body: `Plan wait request ${i}`,
      });
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId: pf.companyId,
        endpointId: pf.endpointId,
        conversationId,
        principalId: pf.principalId,
        providerEventId: deliveryId,
        deduplicationKey: deliveryId,
        eventKind: "message",
        normalizedEvent: {},
        state: "processed",
        processedAt: new Date(),
      });
      await db.insert(chatMessageLinks).values({
        companyId: pf.companyId,
        endpointId: pf.endpointId,
        conversationId,
        deliveryId,
        commentId,
        providerMessageId: commentId,
        direction: "inbound",
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: pf.companyId,
        agentId: pf.agentId,
        status: "succeeded",
        runtimeMode: "native",
        nativeIssueId: issueId,
        contextSnapshot: { ...pf.context, wakeCommentIds: [commentId] },
      });
    }

    // Seed historical completed conversations and non-wait status_decisions noise.
    await db.$client`
      with noise_issues as (
        insert into issues (company_id, title, status, assignee_agent_id)
        select ${pf.companyId}, 'Done chat ' || g, 'done', ${pf.agentId}
        from generate_series(1, 200) g
        returning id
      ),
      numbered as (
        select id, row_number() over () as rn from noise_issues
      )
      insert into chat_conversations (company_id, endpoint_id, resource_id, issue_id, external_conversation_id, external_thread_id, external_label, state)
      select ${pf.companyId}, ${pf.endpointId}, ${pf.resourceId}, n.id, 'channel-1', 'done-' || n.rn || '-' || c, 'Done thread', 'completed'
      from numbered n cross join generate_series(1, 8) c
    `;
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      for (const [issueId, runId] of waitPairs) {
        const decisionId = randomUUID();
        await tx.insert(statusDecisions).values({
          id: decisionId,
          companyId: pf.companyId,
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
        select ${pf.companyId}, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), g, 'v1', 'in_progress', 'done',
          'work_completed', '{}'::jsonb, md5(${pf.companyId}::text || '-wait-noise-' || g::text), 'applied'
        from generate_series(1, 1500) g
      `);
    });
    await db.$client.unsafe("vacuum analyze issues, status_decisions, chat_conversations, chat_endpoints, heartbeat_runs");

    const planDb = createDb(temporary.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () =>
        listExternalReviewWaits(planDb, pf.companyId, targetIssueIds),
      );
      expect(captured.result.map((wait) => wait.issueId).sort()).toEqual([...targetIssueIds].sort());

      const candidatesQ = captured.queries.find(
        (q) => q.query.includes('"status_decisions"') && q.query.includes('"chat_conversations"'),
      );
      expect(candidatesQ).toBeDefined();
      expect(candidatesQ!.query).not.toContain('"chat_endpoints"');
      const candidatesNodes = await explainGenericPlan(planDb, candidatesQ!);

      const sdNode = candidatesNodes.find((n) => n.index === "status_decisions_company_external_wait_idx");
      const convNode = candidatesNodes.find((n) => n.index === "chat_conversations_company_active_issue_idx");
      expect(sdNode, `candidatesNodes: ${JSON.stringify(candidatesNodes)}`).toBeDefined();
      expect(convNode, `candidatesNodes: ${JSON.stringify(candidatesNodes)}`).toBeDefined();
      expect(sdNode!.type).toBe("Index Only Scan");
      expect(convNode!.type).toBe("Index Only Scan");
      expect(candidatesNodes.some((n) => n.type === "Seq Scan" && n.relation === "status_decisions")).toBe(false);
      expect(candidatesNodes.some((n) => n.type === "Seq Scan" && n.relation === "chat_conversations")).toBe(false);

      const preloadedCaptured = await captureClientQueries(planDb, () =>
        listExternalReviewWaits(planDb, pf.companyId, targetIssueIds, {
          activeEndpoints: [{ id: pf.endpointId, assignedAgentId: pf.agentId }],
        }),
      );
      expect(preloadedCaptured.result.map((wait) => wait.issueId).sort()).toEqual([...targetIssueIds].sort());
      expect(preloadedCaptured.queries).toHaveLength(captured.queries.length - 1);
      expect(preloadedCaptured.queries.some((q) => q.query.includes('from "chat_endpoints"'))).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("uses primary and unique index probes across candidates, bound-run authorization, and recursive run-origin checks under force_generic_plan at 120+ active conversations", async () => {
    const companyId = randomUUID();
    const bgCompanyId = randomUUID();
    const userId = `wait-scale-user-${randomUUID()}`;
    const agentId = randomUUID();
    const bgAgentId = randomUUID();
    const appId = randomUUID();
    const connId = randomUUID();
    const endpointId = randomUUID();
    const resourceId = randomUUID();
    const bgAppId = randomUUID();
    const bgConnId = randomUUID();
    const bgEndpointId = randomUUID();
    const principalId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Wait Generic Scale Co", issuePrefix: `WG${companyId.slice(0, 4).toUpperCase()}` },
      { id: bgCompanyId, name: "Wait Generic BG Co", issuePrefix: `WB${bgCompanyId.slice(0, 4).toUpperCase()}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Channel Worker", role: "engineer", status: "active", adapterType: "process" },
      { id: bgAgentId, companyId: bgCompanyId, name: "BG Worker", role: "engineer", status: "active", adapterType: "process" },
    ]);
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.execute(sql`
      INSERT INTO ${companyMemberships} (id, company_id, principal_type, principal_id, status, membership_role)
      SELECT gen_random_uuid(),
        CASE WHEN g % 2 = 0 THEN ${companyId}::uuid ELSE ${bgCompanyId}::uuid END,
        'user', 'bg-member-' || g, 'active', 'member'
      FROM generate_series(1, 600) AS g
    `);
    await db.insert(toolApplications).values([
      { id: appId, companyId, applicationKey: `chat:slack:${endpointId}`, name: "Slack", type: "chat", status: "active" },
      { id: bgAppId, companyId: bgCompanyId, applicationKey: `chat:slack:${bgEndpointId}`, name: "BG Slack", type: "chat", status: "active" },
    ]);
    await db.insert(toolConnections).values([
      { id: connId, companyId, applicationId: appId, name: "Slack", uid: `slk-${endpointId}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true },
      { id: bgConnId, companyId: bgCompanyId, applicationId: bgAppId, name: "BG Slack", uid: `slk-${bgEndpointId}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true },
    ]);
    await db.insert(chatEndpoints).values([
      { id: endpointId, companyId, connectionId: connId, provider: "slack", publicId: randomUUID(), assignedAgentId: agentId, status: "active", providerAccountId: "T-GENERIC" },
      { id: bgEndpointId, companyId: bgCompanyId, connectionId: bgConnId, provider: "slack", publicId: randomUUID(), assignedAgentId: bgAgentId, status: "active", providerAccountId: "T-BG" },
    ]);
    await db.insert(chatEndpointResources).values({
      id: resourceId, companyId, endpointId, type: "channel", providerResourceId: "C-MAIN", label: "#eng", availability: "available", enabled: true,
    });
    await db.execute(sql`
      INSERT INTO ${chatEndpointResources} (id, company_id, endpoint_id, type, provider_resource_id, label, availability, enabled)
      SELECT gen_random_uuid(),
        CASE WHEN g % 2 = 0 THEN ${companyId}::uuid ELSE ${bgCompanyId}::uuid END,
        CASE WHEN g % 2 = 0 THEN ${endpointId}::uuid ELSE ${bgEndpointId}::uuid END,
        'channel', 'C-NOISE-' || g, '#noise-' || g, 'available', true
      FROM generate_series(1, 500) AS g
    `);
    await db.insert(chatExternalPrincipals).values({
      id: principalId, companyId, provider: "slack", providerAccountId: "T-GENERIC", externalId: "U-GENERIC", kind: "user",
    });
    await db.insert(chatIdentityLinks).values({
      companyId, endpointId, principalId, paperclipUserId: userId, status: "linked",
    });
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
      SELECT gen_random_uuid(), ${companyId}::uuid, 'WG-I-' || g, 'Review #' || g, 'in_review', ${agentId}::uuid
      FROM generate_series(1, 800) AS g
    `);
    const targetIssues = await db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId} AND ${issues.status} = 'in_review'`)
      .limit(120);

    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const commentRows: (typeof issueComments.$inferInsert)[] = [];
      const runRows: (typeof heartbeatRuns.$inferInsert)[] = [];
      const ctxRows: (typeof runIdentityContexts.$inferInsert)[] = [];
      const convRows: (typeof chatConversations.$inferInsert)[] = [];
      const delivRows: (typeof chatDeliveries.$inferInsert)[] = [];
      const linkRows: (typeof chatMessageLinks.$inferInsert)[] = [];
      const decisionRows: (typeof statusDecisions.$inferInsert)[] = [];
      const issIds: string[] = [];
      const decIds: string[] = [];

      for (let i = 0; i < targetIssues.length; i += 1) {
        const issueId = targetIssues[i]!.id;
        const parentRunId = randomUUID();
        const parentCtxId = randomUUID();
        const runId = randomUUID();
        const ctxId = randomUUID();
        const commentId = randomUUID();
        const convId = randomUUID();
        const delivId = randomUUID();
        const decId = randomUUID();
        const useParentHop = i % 6 === 0;

        commentRows.push({ id: commentId, companyId, issueId, authorUserId: userId, authorType: "user", body: `inbound-${i}` });
        if (useParentHop) {
          runRows.push({
            id: parentRunId, companyId, agentId, scopeKind: "issue", issueId, nativeIssueId: issueId,
            status: "succeeded", runtimeMode: "native", responsibleUserId: userId, activeIdentityContextId: parentCtxId,
          });
          ctxRows.push({
            id: parentCtxId, companyId, runId: parentRunId, revision: 1, cause: "chat_message",
            correlationId: `parent-corr-${i}`, status: "accepted", responsibleUserId: userId, messageId: commentId,
          });
        }
        runRows.push({
          id: runId, companyId, agentId, scopeKind: "issue", issueId, nativeIssueId: issueId,
          status: "succeeded", runtimeMode: "native", responsibleUserId: userId, activeIdentityContextId: ctxId,
          contextSnapshot: {
            source: "chat:slack", issueId, wakeCommentId: commentId, wakeCommentIds: [commentId],
            paperclipHarnessCheckedOut: true, paperclipExternalChatExecutionBound: true,
          },
        });
        ctxRows.push({
          id: ctxId, companyId, runId, revision: 1, cause: useParentHop ? "continuation" : "chat_message",
          correlationId: `corr-${i}`, status: "accepted", responsibleUserId: userId,
          messageId: useParentHop ? null : commentId, parentContextId: useParentHop ? parentCtxId : null,
        });
        convRows.push({
          id: convId, companyId, endpointId, resourceId, issueId,
          externalConversationId: `C-GEN-${i}`, externalThreadId: `T-GEN-${i}`, externalLabel: `#eng-${i}`,
          isDirectMessage: false, state: i % 2 === 0 ? "waiting" : "active",
        });
        delivRows.push({
          id: delivId, companyId, endpointId, conversationId: convId, principalId,
          providerEventId: `gen-ev-${i}`, deduplicationKey: `gen-dk-${i}`, eventKind: "message",
          normalizedEvent: {}, state: "processed", processedAt: new Date(),
        });
        linkRows.push({
          companyId, endpointId, conversationId: convId, deliveryId: delivId,
          commentId, direction: "inbound", providerMessageId: `gen-pm-${i}`,
        });
        decisionRows.push({
          id: decId, companyId, issueId, runId, assessmentId: randomUUID(), decisionVersion: 1, policyVersion: "v1",
          fromStatus: "in_progress", toStatus: "in_review", reasonCode: "external_chat_response_waiting",
          decisionJson: {}, decisionDigest: `gen-ddig-${i}`, applicationState: "applied", appliedAt: new Date(),
        });
        issIds.push(issueId);
        decIds.push(decId);
      }

      await tx.insert(issueComments).values(commentRows);
      await tx.insert(heartbeatRuns).values(runRows);
      await tx.insert(runIdentityContexts).values(ctxRows);
      await tx.insert(chatConversations).values(convRows);
      await tx.insert(chatDeliveries).values(delivRows);
      await tx.insert(chatMessageLinks).values(linkRows);
      await tx.insert(statusDecisions).values(decisionRows);
      await tx.execute(sql`
        UPDATE ${issues} SET last_status_decision_id = u.dec_id
        FROM unnest(${sql.param(issIds)}::uuid[], ${sql.param(decIds)}::uuid[]) AS u(iss_id, dec_id)
        WHERE ${issues.id} = u.iss_id
      `);
      await tx.execute(sql`
        INSERT INTO ${statusDecisions} (
          id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
          from_status, to_status, reason_code, decision_json, decision_digest, application_state, applied_at
        )
        SELECT gen_random_uuid(), ${bgCompanyId}::uuid, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
          1, 'v1', 'in_progress', 'done', 'work_completed', '{}'::jsonb, 'bg-dec-' || g, 'applied', now()
        FROM generate_series(1, 1500) AS g
      `);
      await tx.execute(sql`
        INSERT INTO ${runIdentityContexts} (
          id, company_id, run_id, revision, cause, correlation_id, status, responsible_user_id
        )
        SELECT gen_random_uuid(), ${bgCompanyId}::uuid, gen_random_uuid(), 1, 'chat_message', 'bg-ctx-' || g, 'accepted', 'bg-user'
        FROM generate_series(1, 1000) AS g
      `);
      await tx.execute(sql`
        INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, status, runtime_mode, issue_id, native_issue_id)
        SELECT gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'issue', 'succeeded', 'native',
          ${targetIssues[0]!.id}::uuid, ${targetIssues[0]!.id}::uuid
        FROM generate_series(1, 1500) AS g
      `);
      await tx.execute(sql`
        INSERT INTO ${issueComments} (id, company_id, issue_id, author_user_id, author_type, body)
        SELECT gen_random_uuid(), ${companyId}::uuid, ${targetIssues[0]!.id}::uuid, 'bg-commenter', 'user', 'comment noise ' || g
        FROM generate_series(1, 1000) AS g
      `);
      await tx.execute(sql`
        WITH bg_issue AS (
          INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
          VALUES (gen_random_uuid(), ${bgCompanyId}::uuid, 'WB-NOISE-1', 'BG Noise', 'done', ${bgAgentId}::uuid)
          RETURNING id
        ),
        bg_conv AS (
          INSERT INTO ${chatConversations} (id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id, external_label, state)
          SELECT gen_random_uuid(), ${bgCompanyId}::uuid, ${bgEndpointId}::uuid, bg_issue.id, 'C-BG-' || g, 'T-BG-' || g, '#bg', 'completed'
          FROM bg_issue, generate_series(1, 400) AS g
          RETURNING id
        )
        INSERT INTO ${chatMessageLinks} (company_id, endpoint_id, conversation_id, provider_message_id, direction)
        SELECT ${bgCompanyId}::uuid, ${bgEndpointId}::uuid, bg_conv.id, 'bg-pm-' || g, 'inbound'
        FROM bg_conv
        CROSS JOIN generate_series(1, 3) AS g
      `);
    });

    await db.$client.unsafe(
      "VACUUM ANALYZE issues, status_decisions, chat_conversations, chat_endpoints, chat_endpoint_resources, company_memberships, chat_message_links, run_identity_contexts, issue_comments, heartbeat_runs",
    );

    const allInReviewRows = await db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId} AND ${issues.status} = 'in_review'`);
    const allInReviewIds = allInReviewRows.map((row) => row.id);
    expect(allInReviewIds).toHaveLength(800);

    const planDb = createDb(temporary.connectionString, { maxConnections: 1 });
    try {
      const capturedScale = await captureClientQueries(planDb, () =>
        listExternalReviewWaits(planDb, companyId, allInReviewIds, {
          activeEndpoints: [{ id: endpointId, assignedAgentId: agentId }],
        }),
      );
      expect(capturedScale.result.map((row) => row.issueId).sort()).toEqual(
        targetIssues.map((row) => row.id).sort(),
      );
      expect(capturedScale.queries).toHaveLength(3);

      const bannedSeqScanRelations = new Set([
        "status_decisions", "chat_conversations", "chat_endpoint_resources", "company_memberships",
        "chat_message_links", "run_identity_contexts", "issue_comments", "heartbeat_runs",
      ]);
      const bannedSecondaryIndexes = new Set([
        "heartbeat_runs_company_native_issue_created_idx",
        "issue_comments_agent_client_request_uq",
        "issue_comments_client_request_uq",
        "issue_comments_issue_idx",
        "run_identity_contexts_company_run_idx",
        "chat_endpoint_resources_endpoint_idx",
        "company_memberships_company_status_idx",
      ]);

      let totalGenericBuffers = 0;
      const seenIndexes = new Set<string>();
      for (const q of capturedScale.queries) {
        const genericTree = await explainGenericPlanTree(planDb, q);
        totalGenericBuffers +=
          Number(genericTree["Shared Hit Blocks"] ?? 0) + Number(genericTree["Shared Read Blocks"] ?? 0);
        const nodes = flattenRawPlan(genericTree);
        for (const n of nodes) {
          if (typeof n["Index Name"] === "string") seenIndexes.add(n["Index Name"]);
        }
        const offendingSeqScans = nodes.filter(
          (n) => n["Node Type"] === "Seq Scan" && bannedSeqScanRelations.has(String(n["Relation Name"] ?? "")),
        );
        const offendingIndexes = nodes.filter(
          (n) => bannedSecondaryIndexes.has(String(n["Index Name"] ?? "")),
        );
        expect(offendingSeqScans, `Seq Scan in ${q.query.slice(0, 80)}`).toEqual([]);
        expect(offendingIndexes, `Wrong secondary index in ${q.query.slice(0, 80)}`).toEqual([]);
      }

      for (const requiredIdx of [
        "chat_conversations_company_active_issue_idx",
        "status_decisions_company_external_wait_idx",
        "chat_message_links_company_comment_idx",
        "run_identity_contexts_pkey",
      ]) {
        expect(seenIndexes.has(requiredIdx), `expected ${requiredIdx} in ${[...seenIndexes].join(", ")}`).toBe(true);
      }
      expect(
        seenIndexes.has("company_memberships_company_principal_unique_idx") ||
          seenIndexes.has("company_memberships_principal_status_idx"),
      ).toBe(true);
      expect(
        seenIndexes.has("heartbeat_runs_pkey") ||
          seenIndexes.has("heartbeat_runs_company_id_agent_responsible_user_idx"),
      ).toBe(true);
      expect(
        seenIndexes.has("chat_endpoint_resources_pkey") || seenIndexes.has("chat_endpoint_resources_company_id_uq"),
      ).toBe(true);
      expect(
        seenIndexes.has("issue_comments_pkey") || seenIndexes.has("issue_comments_company_id_uq"),
      ).toBe(true);
      // Without indexed lateral probes, 120 nested-loop/hash scans across the
      // populated multi-tenant tables above read ~40,000+ shared buffers.
      expect(totalGenericBuffers).toBeLessThan(5_500);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
