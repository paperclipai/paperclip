import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatConversations, chatDeliveries, chatEndpoints, chatGitHubReviews, chatMessageLinks, createDb,
  heartbeatRuns, issueComments, issues, runIdentityContexts, statusDecisions, toolApplications, toolConnections,
  type Db } from "@paperclipai/db";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { seedBoundChatAuthorization } from "./helpers/bound-chat-authorization.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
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
});
