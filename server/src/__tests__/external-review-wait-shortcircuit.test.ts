import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatGitHubReviews,
  chatIdentityLinks,
  chatMessageLinks,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  runIdentityContexts,
  statusDecisions,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { seedBoundChatAuthorization } from "./helpers/bound-chat-authorization.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedGitHubReviewWait } from "./helpers/github-review-wait.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";
import { readInheritedGitHubReviewWait, readInheritedGitHubReviewWaits } from "../services/chat-channels/github/review-wait.js";
import { chatRunSourceMessageIds } from "../services/chat-channels/run-origin.js";
import { loadSharedAttentionLivenessFacts } from "../services/issue-review-attention-queries.js";
import { authorizeChatConversationsForBoundRuns } from "../services/native-runtime/chat-attachment-reuse.js";
import { listActiveChatEndpoints, listExternalReviewWaits } from "../services/native-runtime/external-review-wait.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("external review wait GitHub inheritance short-circuit", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let captured: Array<{ sql: string; params: unknown[] }> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("external-review-wait-sc-");
    db = createDb(temporary.connectionString);
    const client = db.$client as unknown as { unsafe: (query: string, ...rest: unknown[]) => unknown };
    const unsafe = client.unsafe.bind(client);
    client.unsafe = (query: string, ...rest: unknown[]) => {
      captured?.push({ sql: query, params: Array.isArray(rest[0]) ? rest[0] : [] });
      return unsafe(query, ...rest);
    };
  }, 60_000);

  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      await temporary?.cleanup();
    }
  });

  async function withCapturedSql<T>(fn: () => Promise<T>) {
    captured = [];
    try {
      const result = await fn();
      return { result, queries: captured };
    } finally {
      captured = null;
    }
  }

  async function seedExternalWaitDecision(companyId: string, issueId: string, runId: string) {
    const decisionId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(statusDecisions).values({
        id: decisionId,
        companyId,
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
    });
    await db.update(issues).set({ status: "in_review", lastStatusDecisionId: decisionId }).where(eq(issues.id, issueId));
  }

  it("skips GitHub review joins for non-deferred Slack waits while preserving identity-lineage revocation", async () => {
    const f = await seedBoundChatAuthorization(db, {
      issuePrefix: "SLK",
      providerAccountId: "slack-team-1",
      userId: "slack-user-1",
    });
    const ctxId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: f.runId,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: f.issueId,
      responsibleUserId: f.userId,
      activeIdentityContextId: null,
      contextSnapshot: f.context,
    });
    await seedExternalWaitDecision(f.companyId, f.issueId, f.runId);

    const noIdentitySubPhases: string[] = [];
    const noIdentity = await withCapturedSql(() =>
      listExternalReviewWaits(db, f.companyId, [f.issueId], {
        traceSubPhase: async (subPhase, work) => {
          noIdentitySubPhases.push(subPhase);
          return work(() => undefined);
        },
      }),
    );
    expect(noIdentity.result.map((wait) => wait.issueId)).toEqual([f.issueId]);
    expect(noIdentitySubPhases).not.toContain("external_waits.github_inherited");
    expect(noIdentity.queries.filter((q) => /with recursive walk/i.test(q.sql))).toHaveLength(0);
    expect(noIdentity.queries.filter((q) => /inherited_github_endpoints/i.test(q.sql))).toHaveLength(0);

    await db.insert(runIdentityContexts).values({
      id: ctxId,
      companyId: f.companyId,
      runId: f.runId,
      revision: 1,
      responsibleUserId: f.userId,
      messageId: f.commentId,
      cause: "chat",
      correlationId: `slack-ctx-${ctxId}`,
      status: "accepted",
    });
    await db.update(heartbeatRuns).set({ activeIdentityContextId: ctxId }).where(eq(heartbeatRuns.id, f.runId));

    const accepted = await withCapturedSql(() => listExternalReviewWaits(db, f.companyId, [f.issueId]));
    expect(accepted.result.map((wait) => wait.issueId)).toEqual([f.issueId]);
    expect(accepted.queries.filter((q) => /inherited_github_endpoints/i.test(q.sql))).toHaveLength(0);

    await db.update(runIdentityContexts).set({ status: "rejected" }).where(eq(runIdentityContexts.id, ctxId));
    const revoked = await withCapturedSql(() => listExternalReviewWaits(db, f.companyId, [f.issueId]));
    expect(revoked.result).toEqual([]);
    expect(revoked.queries.filter((q) => /inherited_github_endpoints/i.test(q.sql))).toHaveLength(0);
  });

  it("passes only contextDeferred candidates to readInheritedGitHubReviewWaits in mixed Slack and GitHub pages", async () => {
    const slack = await seedBoundChatAuthorization(db, {
      issuePrefix: "MIX",
      providerAccountId: "mix-slack-team",
      userId: "mix-user",
    });
    const slackCtxId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: slack.runId,
      companyId: slack.companyId,
      agentId: slack.agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: slack.issueId,
      responsibleUserId: slack.userId,
      activeIdentityContextId: slackCtxId,
      contextSnapshot: slack.context,
    });
    await db.insert(runIdentityContexts).values({
      id: slackCtxId,
      companyId: slack.companyId,
      runId: slack.runId,
      revision: 1,
      responsibleUserId: slack.userId,
      messageId: slack.commentId,
      cause: "chat",
      correlationId: `mix-slack-${slackCtxId}`,
      status: "accepted",
    });
    await seedExternalWaitDecision(slack.companyId, slack.issueId, slack.runId);

    const activateGitHubWait = async (gh: Awaited<ReturnType<typeof seedGitHubReviewWait>>) => {
      const principalId = randomUUID();
      const deliveryId = randomUUID();
      await db.insert(chatExternalPrincipals).values({
        id: principalId,
        companyId: slack.companyId,
        provider: "github",
        providerAccountId: "",
        externalId: `gh-user-${principalId}`,
      });
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId: slack.companyId,
        endpointId: gh.endpointId,
        conversationId: gh.conversationId,
        principalId,
        providerEventId: deliveryId,
        deduplicationKey: deliveryId,
        eventKind: "message",
        normalizedEvent: {},
        state: "processed",
        processedAt: new Date(),
      });
      await db.update(chatMessageLinks).set({ deliveryId }).where(eq(chatMessageLinks.commentId, gh.commentId));
      await db.update(chatEndpoints).set({ status: "active", allowUnlinkedPeople: true }).where(eq(chatEndpoints.id, gh.endpointId));
      await db.update(chatEndpointResources).set({ enabled: true, availability: "available" }).where(eq(chatEndpointResources.id, gh.resourceId));
      await db.update(heartbeatRuns).set({ status: "succeeded", runtimeMode: "native" }).where(eq(heartbeatRuns.id, gh.run.id));
      await seedExternalWaitDecision(slack.companyId, gh.issueId, gh.run.id);
    };

    const ghPublished = await seedGitHubReviewWait(db, {
      companyId: slack.companyId,
      agentId: slack.agentId,
    });
    await activateGitHubWait(ghPublished);

    const ghRevoked = await seedGitHubReviewWait(db, {
      companyId: slack.companyId,
      agentId: slack.agentId,
    });
    await activateGitHubWait(ghRevoked);
    await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, ghRevoked.connectionId));

    const fallbackConvId = randomUUID();
    const fallbackCommentId = randomUUID();
    const fallbackDeliveryId = randomUUID();
    const fallbackRunId = randomUUID();
    const fallbackCtxId = randomUUID();
    const fallbackGhAppId = randomUUID();
    const fallbackGhConnId = randomUUID();
    const fallbackGhEndpointId = randomUUID();
    const fallbackGhReviewId = randomUUID();
    await db.insert(chatConversations).values({
      id: fallbackConvId,
      companyId: slack.companyId,
      endpointId: slack.endpointId,
      resourceId: slack.resourceId,
      issueId: slack.otherIssueId,
      externalConversationId: "mix-channel",
      externalThreadId: `mix-thread-${fallbackConvId}`,
      externalLabel: "Fallback thread",
      state: "active",
    });
    await db.insert(issueComments).values({
      id: fallbackCommentId,
      companyId: slack.companyId,
      issueId: slack.otherIssueId,
      authorType: "user",
      authorUserId: slack.userId,
      body: "Fallback slack request",
    });
    await db.insert(chatDeliveries).values({
      id: fallbackDeliveryId,
      companyId: slack.companyId,
      endpointId: slack.endpointId,
      conversationId: fallbackConvId,
      principalId: slack.principalId,
      providerEventId: fallbackDeliveryId,
      deduplicationKey: fallbackDeliveryId,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId: slack.companyId,
      endpointId: slack.endpointId,
      conversationId: fallbackConvId,
      deliveryId: fallbackDeliveryId,
      commentId: fallbackCommentId,
      providerMessageId: fallbackCommentId,
      direction: "inbound",
    });
    await db.insert(heartbeatRuns).values({
      id: fallbackRunId,
      companyId: slack.companyId,
      agentId: slack.agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: slack.otherIssueId,
      responsibleUserId: slack.userId,
      activeIdentityContextId: fallbackCtxId,
      contextSnapshot: { ...slack.context, wakeCommentIds: [fallbackCommentId] },
    });
    await db.insert(runIdentityContexts).values({
      id: fallbackCtxId,
      companyId: slack.companyId,
      runId: fallbackRunId,
      revision: 1,
      responsibleUserId: slack.userId,
      messageId: fallbackCommentId,
      cause: "chat",
      correlationId: `mix-fallback-${fallbackCtxId}`,
      status: "accepted",
    });
    await db.insert(toolApplications).values({ id: fallbackGhAppId, companyId: slack.companyId, name: "GH Hist", type: "chat" });
    await db.insert(toolConnections).values({
      id: fallbackGhConnId,
      companyId: slack.companyId,
      applicationId: fallbackGhAppId,
      name: "GH Hist",
      uid: fallbackGhConnId,
      transport: "chat_sdk",
      connectionPurpose: "channel",
      enabled: true,
      status: "active",
    });
    await db.insert(chatEndpoints).values({
      id: fallbackGhEndpointId,
      companyId: slack.companyId,
      connectionId: fallbackGhConnId,
      provider: "github",
      publicId: fallbackGhEndpointId,
      assignedAgentId: slack.agentId,
      status: "paused",
    });
    await db.insert(chatGitHubReviews).values({
      id: fallbackGhReviewId,
      companyId: slack.companyId,
      endpointId: fallbackGhEndpointId,
      issueId: slack.otherIssueId,
      runId: fallbackRunId,
      repositoryId: "1",
      repository: "synthetic/repo",
      pullNumber: 1,
      headSha: "1".repeat(40),
      deliveryId: fallbackGhReviewId,
      configurationRevision: 1,
      state: "completed",
      policySnapshot: defaultGitHubReviewPolicy(),
      event: {
        event: "mention",
        deliveryId: fallbackGhReviewId,
        repositoryId: "1",
        repository: "synthetic/repo",
        pullNumber: 1,
        title: "Historical",
        body: "",
        baseSha: "0".repeat(40),
        headSha: "1".repeat(40),
        baseBranch: "main",
        author: { id: "1", login: "a", isBot: false },
        sender: { id: "1", login: "a" },
        draft: false,
        labels: [],
      },
      assessment: {
        reviewedCommit: "1".repeat(40),
        score: 5,
        complete: true,
        summary: "ok",
        rationale: "ok",
        coverage: { reviewedPaths: [], omittedPaths: [], limitations: [] },
        findings: [],
      },
    });
    await seedExternalWaitDecision(slack.companyId, slack.otherIssueId, fallbackRunId);

    const { result, queries } = await withCapturedSql(() =>
      listExternalReviewWaits(db, slack.companyId, [
        slack.issueId,
        ghPublished.issueId,
        ghRevoked.issueId,
        slack.otherIssueId,
      ]),
    );

    expect(result.map((wait) => wait.issueId).sort()).toEqual(
      [slack.issueId, ghPublished.issueId, slack.otherIssueId].sort(),
    );

    const reviewLookupQueries = queries.filter((q) => /inherited_github_endpoints/i.test(q.sql));
    expect(reviewLookupQueries).toHaveLength(1);
    const reviewLookupParams = JSON.stringify(reviewLookupQueries[0]!.params);
    expect(reviewLookupParams).not.toContain(slack.issueId);
    expect(reviewLookupParams).not.toContain(slack.otherIssueId);
    expect(reviewLookupParams).toContain(ghPublished.issueId);
    expect(reviewLookupParams).toContain(ghRevoked.issueId);
  });

  it("avoids detoasting heartbeat_runs.context_snapshot in loadSharedAttentionLivenessFacts when no active agent-owned recovery actions exist", async () => {
    const companyId = randomUUID();
    const workerId = randomUUID();
    const issueId = randomUUID();
    const recoveryActionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Toast Guard Co", issuePrefix: `TG${companyId.slice(0, 4).toUpperCase()}` });
    await db.insert(agents).values({ id: workerId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process" });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: `TG-${companyId.slice(0, 4)}-1`,
      title: "Live run issue",
      status: "in_review",
      assigneeAgentId: workerId,
    });

    const runCount = 50;
    const runIds = Array.from({ length: runCount }, () => randomUUID());
    await db.insert(heartbeatRuns).values(
      runIds.map((id) => ({
        id,
        companyId,
        agentId: workerId,
        scopeKind: "issue" as const,
        nativeIssueId: issueId,
        status: "running" as const,
        contextSnapshot: { issueId, recoveryActionId, padding: randomBytes(24_576).toString("hex") },
      })),
    );

    const [toastMeta] = await db.$client<{ toastBytes: string }[]>`
      SELECT pg_relation_size(reltoastrelid)::text AS "toastBytes"
      FROM pg_class
      WHERE relname = 'heartbeat_runs'
    `;
    expect(Number(toastMeta?.toastBytes ?? 0)).toBeGreaterThan(0);

    const measureRootBuffers = async (queryText: string, params: unknown[]) => {
      const explainRows = (await db.$client.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
        params as never[],
      )) as Array<{ "QUERY PLAN": Array<{ Plan: { "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number } }> }>;
      const plan = explainRows[0]!["QUERY PLAN"][0]!.Plan;
      return (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
    };

    const withoutCapture = await withCapturedSql(() =>
      loadSharedAttentionLivenessFacts(db, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: false }),
    );
    expect(withoutCapture.result.activeRuns).toHaveLength(runCount);
    expect(withoutCapture.result.activeRuns.every((row) => row.issueId === issueId && row.recoveryActionId === null)).toBe(true);
    const sharedQuery = withoutCapture.queries.find((q) => q.sql.includes("_shared_live_runs as materialized"))!;
    expect(sharedQuery).toBeTruthy();

    const buffersWithoutActiveRecovery = await measureRootBuffers(sharedQuery.sql, sharedQuery.params);
    expect(buffersWithoutActiveRecovery).toBeLessThan(120);

    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: issueId,
      kind: "agent_action",
      status: "active",
      ownerType: "agent",
      ownerAgentId: workerId,
      cause: "workspace_restore",
      fingerprint: `tg:${recoveryActionId}`,
      evidence: {},
      nextAction: "Resume run",
    });

    const withRecovery = await loadSharedAttentionLivenessFacts(db, companyId, {
      loadActiveChatEndpoints: false,
      loadReviewFacts: false,
    });
    expect(withRecovery.activeRuns).toHaveLength(runCount);
    expect(withRecovery.activeRuns.every((row) => row.issueId === issueId && row.recoveryActionId === recoveryActionId)).toBe(true);

    const buffersWithActiveRecovery = await measureRootBuffers(sharedQuery.sql, sharedQuery.params);
    expect(buffersWithActiveRecovery - buffersWithoutActiveRecovery).toBeGreaterThanOrEqual(150);
  });

  it("uses chat_message_links_company_comment_idx under force_generic_plan in single inherited review and recursive walk queries and overlaps non-deferred authorization", async () => {
    const slack = await seedBoundChatAuthorization(db, {
      issuePrefix: "OVL",
      providerAccountId: "ovl-slack-team",
      userId: "ovl-user",
    });
    const slackCtxId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: slack.runId,
      companyId: slack.companyId,
      agentId: slack.agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: slack.issueId,
      responsibleUserId: slack.userId,
      activeIdentityContextId: slackCtxId,
      contextSnapshot: slack.context,
    });
    await db.insert(runIdentityContexts).values({
      id: slackCtxId,
      companyId: slack.companyId,
      runId: slack.runId,
      revision: 1,
      responsibleUserId: slack.userId,
      messageId: slack.commentId,
      cause: "chat",
      correlationId: `ovl-slack-${slackCtxId}`,
      status: "accepted",
    });
    await seedExternalWaitDecision(slack.companyId, slack.issueId, slack.runId);

    const ghRevoked = await seedGitHubReviewWait(db, {
      companyId: slack.companyId,
      agentId: slack.agentId,
    });
    const principalId = randomUUID();
    const deliveryId = randomUUID();
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId: slack.companyId,
      provider: "github",
      providerAccountId: "",
      externalId: `gh-ovl-${principalId}`,
    });
    await db.insert(chatDeliveries).values({
      id: deliveryId,
      companyId: slack.companyId,
      endpointId: ghRevoked.endpointId,
      conversationId: ghRevoked.conversationId,
      principalId,
      providerEventId: deliveryId,
      deduplicationKey: deliveryId,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      processedAt: new Date(),
    });
    await db.update(chatMessageLinks).set({ deliveryId }).where(eq(chatMessageLinks.commentId, ghRevoked.commentId));
    await db.update(chatEndpoints).set({ status: "active", allowUnlinkedPeople: true }).where(eq(chatEndpoints.id, ghRevoked.endpointId));
    await db.update(chatEndpointResources).set({ enabled: true, availability: "available" }).where(eq(chatEndpointResources.id, ghRevoked.resourceId));
    await db.update(heartbeatRuns).set({ status: "succeeded", runtimeMode: "native" }).where(eq(heartbeatRuns.id, ghRevoked.run.id));
    await seedExternalWaitDecision(slack.companyId, ghRevoked.issueId, ghRevoked.run.id);

    await db.$client.unsafe(
      `insert into chat_message_links (company_id, endpoint_id, conversation_id, comment_id, provider_message_id, direction)
       select $1::uuid, $2::uuid, $3::uuid, null, 'ovl-out-' || g, 'outbound'
       from generate_series(1, 800) g`,
      [slack.companyId, ghRevoked.endpointId, ghRevoked.conversationId],
    );
    await db.$client.unsafe("vacuum analyze chat_message_links, chat_conversations, chat_endpoints, chat_github_reviews, run_identity_contexts");

    const planDb = createDb(temporary.connectionString, { maxConnections: 1 });
    try {
      const singleCapture = await captureClientQueries(planDb, () =>
        readInheritedGitHubReviewWait(planDb, ghRevoked.run),
      );
      expect(singleCapture.result?.kind).toBe("published");
      const singleReviewQ = singleCapture.queries.find((q) => q.query.includes('from "chat_message_links"') && q.query.includes('join "chat_github_reviews"'));
      expect(singleReviewQ).toBeDefined();
      const singleNodes = await explainGenericPlan(planDb, singleReviewQ!);
      const singleLinkNodes = singleNodes.filter((n) => n.relation === "chat_message_links" || Boolean(n.index?.startsWith("chat_message_links_")));
      expect(singleLinkNodes.some((n) => n.index === "chat_message_links_company_comment_idx"), `singleNodes: ${JSON.stringify(singleNodes)}`).toBe(true);
      expect(singleLinkNodes.some((n) => n.type === "Seq Scan"), `singleNodes: ${JSON.stringify(singleNodes)}`).toBe(false);

      const walkCapture = await captureClientQueries(planDb, () =>
        chatRunSourceMessageIds(planDb, [ghRevoked.run], { provider: "github" }),
      );
      const walkQ = walkCapture.queries.find((q) => /with recursive walk/i.test(q.query));
      expect(walkQ).toBeDefined();
      const walkNodes = await explainGenericPlan(planDb, walkQ!);
      const walkLinkNodes = walkNodes.filter((n) => n.relation === "chat_message_links" || Boolean(n.index?.startsWith("chat_message_links_")));
      expect(walkLinkNodes.some((n) => n.index === "chat_message_links_company_comment_idx"), `walkNodes: ${JSON.stringify(walkNodes)}`).toBe(true);
      expect(walkLinkNodes.some((n) => n.type === "Seq Scan"), `walkNodes: ${JSON.stringify(walkNodes)}`).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }

    await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, ghRevoked.connectionId));
    const activeEndpoints = await listActiveChatEndpoints(db, slack.companyId);
    const meteredDb = createDb(temporary.connectionString, { maxConnections: 4 });
    const meter = meterDatabaseStatements(meteredDb, temporary.connectionString);
    try {
      const inheritedBefore = meter.read();
      await readInheritedGitHubReviewWaits(
        meteredDb,
        [
          {
            id: slack.runId,
            companyId: slack.companyId,
            agentId: slack.agentId,
            responsibleUserId: slack.userId,
            activeIdentityContextId: slackCtxId,
            nativeIssueId: slack.issueId,
            issueId: slack.issueId,
            contextSnapshot: slack.context,
          },
          ghRevoked.run,
        ],
        { lookupReviewFor: (_run, position) => position === 1 },
      );
      const inheritedAfter = meter.read();
      const inheritedWaitsCount = inheritedAfter.waits - inheritedBefore.waits;
      const inheritedStatementsCount = inheritedAfter.statements - inheritedBefore.statements;

      const authBefore = meter.read();
      await authorizeChatConversationsForBoundRuns(meteredDb, slack.companyId, [
        {
          binding: {
            companyId: slack.companyId,
            issueId: slack.issueId,
            runId: slack.runId,
            agentId: slack.agentId,
          },
          contextSnapshot: slack.context,
        },
      ]);
      const authAfter = meter.read();
      const authWaitsCount = authAfter.waits - authBefore.waits;
      const authStatementsCount = authAfter.statements - authBefore.statements;

      meter.startLog();
      const combinedBefore = meter.read();
      const waits = await listExternalReviewWaits(
        meteredDb,
        slack.companyId,
        [slack.issueId, ghRevoked.issueId],
        { activeEndpoints },
      );
      const combinedAfter = meter.read();
      const recorded = meter.stopLog();
      const combinedWaitsCount = combinedAfter.waits - combinedBefore.waits;
      const combinedStatementsCount = combinedAfter.statements - combinedBefore.statements;

      expect(waits.map((w) => w.issueId)).toEqual([slack.issueId]);
      expect(combinedStatementsCount).toBe(1 + inheritedStatementsCount + authStatementsCount);
      expect(combinedWaitsCount).toBeLessThan(1 + inheritedWaitsCount + authWaitsCount);
      const walkStmt = recorded.find((entry) => /with recursive walk/i.test(entry.sql));
      expect(walkStmt).toBeDefined();
      const sameWaveAsWalk = recorded.filter((entry) => entry.waitIndex === walkStmt!.waitIndex);
      expect(sameWaveAsWalk.length).toBeGreaterThanOrEqual(2);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  });

  it("drives external_waits.candidates from chat_conversations_company_active_issue_idx under auto and force_generic_plan across 1,500 in_review tasks", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const chatAgent1 = randomUUID();
    const chatAgent2 = randomUUID();
    const otherAgent = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Sparse Active Conv Co", issuePrefix: `SAC${companyId.slice(0, 3).toUpperCase()}` },
      { id: otherCompanyId, name: "Sibling Conv Co", issuePrefix: `SBC${otherCompanyId.slice(0, 3).toUpperCase()}` },
    ]);
    await db.insert(agents).values([
      { id: chatAgent1, companyId, name: "Chat Agent 1", role: "engineer", status: "idle", adapterType: "process" },
      { id: chatAgent2, companyId, name: "Chat Agent 2", role: "engineer", status: "idle", adapterType: "process" },
      { id: otherAgent, companyId: otherCompanyId, name: "Other Agent", role: "engineer", status: "idle", adapterType: "process" },
    ]);

    const appId = randomUUID();
    const conn1 = randomUUID();
    const conn2 = randomUUID();
    const ep1 = randomUUID();
    const ep2 = randomUUID();
    const principalId = randomUUID();
    await db.insert(toolApplications).values({ id: appId, companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values([
      { id: conn1, companyId, applicationId: appId, name: "Slack 1", uid: `sac-1-${conn1}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true },
      { id: conn2, companyId, applicationId: appId, name: "Slack 2", uid: `sac-2-${conn2}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true },
    ]);
    await db.insert(chatEndpoints).values([
      { id: ep1, companyId, connectionId: conn1, publicId: `sac-ep1-${ep1}`, assignedAgentId: chatAgent1, provider: "slack", providerAccountId: "T-SAC-1", status: "active", allowDirectMessages: true, allowGroupChats: true, allowUnlinkedPeople: true },
      { id: ep2, companyId, connectionId: conn2, publicId: `sac-ep2-${ep2}`, assignedAgentId: chatAgent2, provider: "slack", providerAccountId: "T-SAC-2", status: "active", allowDirectMessages: true, allowGroupChats: true, allowUnlinkedPeople: true },
    ]);
    await db.insert(chatExternalPrincipals).values({
      id: principalId, companyId, provider: "slack", providerAccountId: "T-SAC-1", externalId: "U-SAC", displayName: "Operator",
    });

    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
        WITH seeded AS (
          SELECT gen_random_uuid() AS issue_id, gen_random_uuid() AS decision_id, gen_random_uuid() AS run_id,
            gen_random_uuid() AS assessment_id,
            CASE WHEN g % 2 = 0 THEN ${chatAgent1}::uuid ELSE ${chatAgent2}::uuid END AS agent_id, g
          FROM generate_series(1, 1500) AS g
        ),
        ins_issues AS (
          INSERT INTO issues (id, company_id, identifier, title, status, assignee_agent_id, last_status_decision_id)
          SELECT issue_id, ${companyId}::uuid, 'SAC-R-' || g, 'Review ' || g, 'in_review', agent_id, decision_id FROM seeded
          RETURNING id
        ),
        ins_completed_convs AS (
          INSERT INTO chat_conversations (id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id, external_label, state)
          SELECT gen_random_uuid(), ${companyId}::uuid, ${ep1}::uuid, issue_id, 'C-HIST', 'ts-hist-' || g, 'Completed thread', 'completed'
          FROM seeded WHERE g <= 500
        )
        INSERT INTO status_decisions (
          id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
          from_status, to_status, reason_code, decision_json, decision_digest, application_state, applied_at
        )
        SELECT decision_id, ${companyId}::uuid, issue_id, run_id, assessment_id, 1, 'v1', 'in_progress', 'in_review',
          CASE WHEN g <= 500 THEN 'external_chat_response_waiting' ELSE 'work_completed' END,
          '{}'::jsonb, 'sac-dig-' || g, 'applied', now()
        FROM seeded
      `);
      await tx.execute(sql`
        WITH other_seeded AS (
          SELECT gen_random_uuid() AS issue_id, gen_random_uuid() AS decision_id, gen_random_uuid() AS run_id,
            gen_random_uuid() AS assessment_id, g
          FROM generate_series(1, 1500) AS g
        ),
        ins_other AS (
          INSERT INTO issues (id, company_id, identifier, title, status, assignee_agent_id, last_status_decision_id)
          SELECT issue_id, ${otherCompanyId}::uuid, 'SBC-D-' || g, 'Done ' || g, 'done', ${otherAgent}::uuid, decision_id FROM other_seeded
        )
        INSERT INTO status_decisions (
          id, company_id, issue_id, run_id, assessment_id, decision_version, policy_version,
          from_status, to_status, reason_code, decision_json, decision_digest, application_state, applied_at
        )
        SELECT decision_id, ${otherCompanyId}::uuid, issue_id, run_id, assessment_id, 1, 'v1', 'in_progress', 'in_review',
          'external_chat_response_waiting', '{}'::jsonb, 'sbc-dig-' || g, 'applied', now()
        FROM other_seeded
      `);
    });

    const expectedIssueIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const issueId = randomUUID();
      const convId = randomUUID();
      const commentId = randomUUID();
      const deliveryId = randomUUID();
      const runId = randomUUID();
      expectedIssueIds.push(issueId);
      await db.insert(issues).values({
        id: issueId, companyId, identifier: `SAC-WAIT-${i + 1}`, title: `Active wait ${i + 1}`, status: "in_review", assigneeAgentId: chatAgent1,
      });
      await db.insert(chatConversations).values({
        id: convId, companyId, endpointId: ep1, issueId, externalConversationId: `C-SAC-${i}`, externalThreadId: `ts-sac-${i}`,
        externalLabel: "Live thread", isDirectMessage: true, state: i === 0 ? "waiting" : "active",
      });
      if (i === 0) {
        const duplicateSameAgentConversation = {
          id: randomUUID(), companyId, endpointId: ep1, issueId, externalConversationId: "C-SAC-DUP",
          externalThreadId: "ts-sac-dup", externalLabel: "Second thread same agent", isDirectMessage: true, state: "active",
        };
        const unassignedAgentConversation = {
          id: randomUUID(), companyId, endpointId: ep2, issueId, externalConversationId: "C-SAC-OTHER-AGENT",
          externalThreadId: "ts-sac-other-agent", externalLabel: "Other agent thread", isDirectMessage: true, state: "waiting",
        };
        await db.insert(chatConversations).values([duplicateSameAgentConversation, unassignedAgentConversation]);
      }
      await db.insert(issueComments).values({
        id: commentId, companyId, issueId, authorType: "user", body: "Waiting on response",
      });
      await db.insert(chatDeliveries).values({
        id: deliveryId, companyId, endpointId: ep1, conversationId: convId, principalId,
        providerEventId: `sac-evt-${i}`, deduplicationKey: `sac-dedup-${i}`, eventKind: "message",
        normalizedEvent: {}, state: "processed", processedAt: new Date(),
      });
      await db.insert(chatMessageLinks).values({
        companyId, endpointId: ep1, conversationId: convId, deliveryId, commentId, direction: "inbound", providerMessageId: `sac-msg-${i}`,
      });
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId: chatAgent1, scopeKind: "issue", nativeIssueId: issueId, status: "succeeded",
        runtimeMode: "native", responsibleUserId: "sac-user",
        contextSnapshot: { source: "chat:slack", paperclipHarnessCheckedOut: true, wakeCommentId: commentId, wakeCommentIds: [commentId] },
      });
      await seedExternalWaitDecision(companyId, issueId, runId);
    }

    await db.$client.unsafe("VACUUM ANALYZE issues, status_decisions, chat_conversations, chat_endpoints, heartbeat_runs");

    const allInReviewRows = await db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId} AND ${issues.status} = 'in_review'`);
    const allInReviewIds = allInReviewRows.map((row) => row.id);
    expect(allInReviewIds).toHaveLength(1502);

    const activeEndpoints = [
      { id: ep1, assignedAgentId: chatAgent1 },
      { id: ep2, assignedAgentId: chatAgent2 },
    ];

    const planDb = createDb(temporary.connectionString, { maxConnections: 1 });
    try {
      const capturedCandidates = await captureClientQueries(planDb, () =>
        listExternalReviewWaits(planDb, companyId, allInReviewIds, { activeEndpoints }),
      );
      expect(capturedCandidates.result.map((row) => row.issueId).sort()).toEqual(expectedIssueIds.slice().sort());
      expect(capturedCandidates.result).toHaveLength(2);

      const candidatesQuery = capturedCandidates.queries[0]!;
      expect(candidatesQuery).toBeDefined();

      const autoPlan = await planDb.$client.begin(async (tx) => {
        await tx.unsafe("SET LOCAL plan_cache_mode = auto");
        const rows = (await tx.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${candidatesQuery.query}`,
          candidatesQuery.params as never[],
        )) as Array<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>;
        return rows[0]!["QUERY PLAN"][0]!.Plan;
      });
      const genericPlan = await explainGenericPlanTree(planDb, candidatesQuery);

      for (const [mode, plan] of [
        ["auto", autoPlan],
        ["force_generic_plan", genericPlan],
      ] as const) {
        const buffers = Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
        const nodes = flattenRawPlan(plan);
        const convNode = nodes.find((n) => n["Index Name"] === "chat_conversations_company_active_issue_idx");
        const issueNodes = nodes.filter(
          (n) => n["Relation Name"] === "issues" || String(n["Index Name"] ?? "").startsWith("issues_"),
        );

        expect(convNode, `${mode} should scan chat_conversations_company_active_issue_idx`).toBeDefined();
        expect(Number(convNode?.["Actual Loops"] ?? 0), `${mode} active conversation scan loops`).toBeLessThanOrEqual(
          activeEndpoints.length,
        );
        expect(
          issueNodes.every((n) => Number(n["Actual Loops"] ?? 0) <= 5 && Number(n["Actual Rows"] ?? 0) <= 5),
          `${mode} should only probe issues for active conversation matches: ${JSON.stringify(issueNodes)}`,
        ).toBe(true);
        expect(buffers, `${mode} shared buffers`).toBeLessThan(60);
      }
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("bounds shared liveness buffer reads without unmatched TOAST detoasts across 1,500 in_review, 700 blocked, and 250 distinct 36KB active wake keys", async () => {
    const companyId = randomUUID();
    const workerId = randomUUID();
    const parentId = randomUUID();
    const coveredReviewId = randomUUID();
    const coveredBlockedId = randomUUID();

    await db.insert(companies).values({
      id: companyId, name: "Dense Wake Co", issuePrefix: `DWK${companyId.slice(0, 3).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: workerId, companyId, name: "Wake Worker", role: "engineer", status: "idle", adapterType: "process",
    });
    await db.insert(issues).values([
      { id: parentId, companyId, identifier: "DWK-PARENT", title: "Active parent", status: "in_progress", assigneeAgentId: workerId },
      { id: coveredReviewId, companyId, identifier: "DWK-REV-COVERED", title: "Covered review task", status: "in_review", assigneeAgentId: workerId },
      { id: coveredBlockedId, companyId, identifier: "DWK-BLK-COVERED", title: "Covered blocked task", status: "blocked", assigneeAgentId: workerId },
    ]);

    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
      SELECT gen_random_uuid(), ${companyId}::uuid, 'DWK-I-' || g, 'Task ' || g,
        CASE WHEN g <= 1500 THEN 'in_review' ELSE 'blocked' END, ${workerId}::uuid
      FROM generate_series(1, 2200) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, parent_id, identifier, title, status, assignee_agent_id)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${parentId}::uuid, 'DWK-C-' || g, 'Child ' || g, 'todo', ${workerId}::uuid
      FROM generate_series(1, 300) AS g
    `);

    const toastBlob = Array.from(
      { length: 4_500 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");

    await db.execute(sql`
      WITH non_candidate_keys AS (
        SELECT g, gen_random_uuid()::text AS issue_key FROM generate_series(1, 248) AS g
      )
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment', 'deferred_issue_execution',
        jsonb_build_object('issueId', k.issue_key, 'seq', rep, 'blob', ${toastBlob}::text)
      FROM non_candidate_keys k
      CROSS JOIN LATERAL generate_series(1, CASE WHEN k.g <= 50 THEN 2 ELSE 1 END) AS rep
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT gen_random_uuid(), ${companyId}::uuid, ${workerId}::uuid, 'assignment', 'completed',
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob}::text)
      FROM generate_series(1, 1500) AS g
    `);

    const coveredReviewWakeId = randomUUID();
    const coveredBlockedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      { id: coveredReviewWakeId, companyId, agentId: workerId, source: "assignment", status: "queued", reason: "issue_assigned", payload: { issueId: coveredReviewId, blob: toastBlob } },
      { id: coveredBlockedWakeId, companyId, agentId: workerId, source: "assignment", status: "deferred_issue_execution", reason: "issue_comment_mentioned", payload: { issueId: coveredBlockedId, blob: toastBlob } },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE issues, issue_relations, agent_wakeup_requests");

    const planDb = createDb(temporary.connectionString, { maxConnections: 1 });
    try {
      const { result, queries } = await captureClientQueries(planDb, () =>
        loadSharedAttentionLivenessFacts(planDb, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true }),
      );
      expect(queries).toHaveLength(1);
      expect(result.activeWakes.map((w) => w.id).sort()).toEqual([coveredBlockedWakeId, coveredReviewWakeId].sort());
      expect(result.activeWakes.find((w) => w.id === coveredReviewWakeId)).toMatchObject({
        issueId: coveredReviewId, payloadIssueId: coveredReviewId, recoveryActionId: null, status: "queued",
      });
      expect(result.activeWakes.find((w) => w.id === coveredBlockedWakeId)).toMatchObject({
        issueId: coveredBlockedId, payloadIssueId: coveredBlockedId, recoveryActionId: null, status: "deferred_issue_execution",
      });

      const measureBuffers = async (queryText: string, params: unknown[], forceGeneric: boolean) => {
        const plan = forceGeneric
          ? await explainGenericPlanTree(planDb, { query: queryText, params })
          : await planDb.$client.begin(async (tx) => {
              await tx.unsafe("SET LOCAL plan_cache_mode = auto");
              const rows = (await tx.unsafe(
                `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
                params as never[],
              )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
              return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
            });
        return Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
      };

      const autoBuffers = await measureBuffers(queries[0]!.query, queries[0]!.params, false);
      const genericBuffers = await measureBuffers(queries[0]!.query, queries[0]!.params, true);
      expect(autoBuffers).toBeLessThan(900);
      expect(genericBuffers).toBeLessThan(900);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("uses indexed lateral lookups across candidates, bound-run authorization, and recursive run-origin checks under force_generic_plan at 120+ active conversations", async () => {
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
        'user',
        'bg-member-' || g,
        'active',
        'member'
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
      {
        id: endpointId,
        companyId,
        connectionId: connId,
        provider: "slack",
        publicId: randomUUID(),
        assignedAgentId: agentId,
        status: "active",
        providerAccountId: "T-GENERIC",
      },
      {
        id: bgEndpointId,
        companyId: bgCompanyId,
        connectionId: bgConnId,
        provider: "slack",
        publicId: randomUUID(),
        assignedAgentId: bgAgentId,
        status: "active",
        providerAccountId: "T-BG",
      },
    ]);
    await db.insert(chatEndpointResources).values({
      id: resourceId,
      companyId,
      endpointId,
      type: "channel",
      providerResourceId: "C-MAIN",
      label: "#eng",
      availability: "available",
      enabled: true,
    });
    await db.execute(sql`
      INSERT INTO ${chatEndpointResources} (id, company_id, endpoint_id, type, provider_resource_id, label, availability, enabled)
      SELECT gen_random_uuid(),
        CASE WHEN g % 2 = 0 THEN ${companyId}::uuid ELSE ${bgCompanyId}::uuid END,
        CASE WHEN g % 2 = 0 THEN ${endpointId}::uuid ELSE ${bgEndpointId}::uuid END,
        'channel',
        'C-NOISE-' || g,
        '#noise-' || g,
        'available',
        true
      FROM generate_series(1, 500) AS g
    `);
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "T-GENERIC",
      externalId: "U-GENERIC",
      kind: "user",
    });
    await db.insert(chatIdentityLinks).values({
      companyId,
      endpointId,
      principalId,
      paperclipUserId: userId,
      status: "linked",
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

        commentRows.push({
          id: commentId,
          companyId,
          issueId,
          authorUserId: userId,
          authorType: "user",
          body: `inbound-${i}`,
        });
        if (useParentHop) {
          runRows.push({
            id: parentRunId,
            companyId,
            agentId,
            scopeKind: "issue",
            issueId,
            nativeIssueId: issueId,
            status: "succeeded",
            runtimeMode: "native",
            responsibleUserId: userId,
            activeIdentityContextId: parentCtxId,
          });
          ctxRows.push({
            id: parentCtxId,
            companyId,
            runId: parentRunId,
            revision: 1,
            cause: "chat_message",
            correlationId: `parent-corr-${i}`,
            status: "accepted",
            responsibleUserId: userId,
            messageId: commentId,
          });
        }
        runRows.push({
          id: runId,
          companyId,
          agentId,
          scopeKind: "issue",
          issueId,
          nativeIssueId: issueId,
          status: "succeeded",
          runtimeMode: "native",
          responsibleUserId: userId,
          activeIdentityContextId: ctxId,
          contextSnapshot: {
            source: "chat:slack",
            issueId,
            wakeCommentId: commentId,
            wakeCommentIds: [commentId],
            paperclipHarnessCheckedOut: true,
            paperclipExternalChatExecutionBound: true,
          },
        });
        ctxRows.push({
          id: ctxId,
          companyId,
          runId,
          revision: 1,
          cause: useParentHop ? "continuation" : "chat_message",
          correlationId: `corr-${i}`,
          status: "accepted",
          responsibleUserId: userId,
          messageId: useParentHop ? null : commentId,
          parentContextId: useParentHop ? parentCtxId : null,
        });
        convRows.push({
          id: convId,
          companyId,
          endpointId,
          resourceId,
          issueId,
          externalConversationId: `C-GEN-${i}`,
          externalThreadId: `T-GEN-${i}`,
          externalLabel: `#eng-${i}`,
          isDirectMessage: false,
          state: i % 2 === 0 ? "waiting" : "active",
        });
        delivRows.push({
          id: delivId,
          companyId,
          endpointId,
          conversationId: convId,
          principalId,
          providerEventId: `gen-ev-${i}`,
          deduplicationKey: `gen-dk-${i}`,
          eventKind: "message",
          normalizedEvent: {},
          state: "processed",
          processedAt: new Date(),
        });
        linkRows.push({
          companyId,
          endpointId,
          conversationId: convId,
          deliveryId: delivId,
          commentId,
          direction: "inbound",
          providerMessageId: `gen-pm-${i}`,
        });
        decisionRows.push({
          id: decId,
          companyId,
          issueId,
          runId,
          assessmentId: randomUUID(),
          decisionVersion: 1,
          policyVersion: "v1",
          fromStatus: "in_progress",
          toStatus: "in_review",
          reasonCode: "external_chat_response_waiting",
          decisionJson: {},
          decisionDigest: `gen-ddig-${i}`,
          applicationState: "applied",
          appliedAt: new Date(),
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
        INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, status, runtime_mode)
        SELECT gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'company', 'succeeded', 'native'
        FROM generate_series(1, 1500) AS g
      `);
      await tx.execute(sql`
        INSERT INTO ${issueComments} (id, company_id, issue_id, author_user_id, author_type, body)
        SELECT gen_random_uuid(), ${companyId}::uuid, ${targetIssues[0]!.id}::uuid, 'bg-commenter', 'user', 'comment noise ' || g
        FROM generate_series(1, 1000) AS g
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
        "status_decisions",
        "chat_conversations",
        "chat_endpoint_resources",
        "company_memberships",
        "chat_message_links",
        "run_identity_contexts",
        "issue_comments",
        "heartbeat_runs",
      ]);

      for (const q of capturedScale.queries) {
        const genericTree = await explainGenericPlanTree(planDb, q);
        const nodes = flattenRawPlan(genericTree);
        const offendingSeqScans = nodes.filter(
          (n) =>
            n["Node Type"] === "Seq Scan" &&
            bannedSeqScanRelations.has(String(n["Relation Name"] ?? "")),
        );
        expect(
          offendingSeqScans,
          `unexpected generic-plan Seq Scan in ${q.query.slice(0, 80)}: ${JSON.stringify(offendingSeqScans)}`,
        ).toEqual([]);
      }
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
