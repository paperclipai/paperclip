import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatGitHubReviews,
  chatMessageLinks,
  companies,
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
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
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
});
