import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatGitHubReviews,
  chatMessageLinks,
  chatPublications,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issues,
  toolApplications,
  toolConnections,
  subscribeDatabaseWork,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createChatPublicationAuthorization } from "../services/chat-channels/publications/authorization.js";
import { registerGitHubReviewCheckWork } from "../services/chat-channels/github/review-check-work.js";
import { registerGitHubTerminalResponseWork } from "../services/chat-channels/github/terminal-response-work.js";
import { registerGitHubAcknowledgementWork } from "../services/chat-channels/github/acknowledgement-work.js";
import { notifyChatRunMilestones } from "../services/chat-run-milestone-notifications.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";

type ExplainNode = Record<string, unknown>;

function collectPlanScans(root: ExplainNode): string[] {
  const scans: string[] = [];
  const walk = (node: ExplainNode) => {
    const nodeType = String(node["Node Type"] ?? "");
    const relation =
      typeof node["Relation Name"] === "string" ? node["Relation Name"] : "";
    const indexName =
      typeof node["Index Name"] === "string" ? node["Index Name"] : "";
    if (relation) {
      scans.push(
        indexName
          ? `${relation}:${nodeType}:${indexName}`
          : `${relation}:${nodeType}`,
      );
    }
    for (const child of (node.Plans as ExplainNode[] | undefined) ?? []) {
      walk(child);
    }
  };
  walk(root);
  return scans;
}

async function explainScans(db: Db, query: ReturnType<typeof sql>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    const rows = await tx.execute<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    );
    const plan = rows[0]!["QUERY PLAN"][0]!.Plan;
    return collectPlanScans(plan);
  });
}

async function readTableScans(db: Db, tables: string[]) {
  const rows = await db.$client.unsafe<Array<{ relname: string; scans: string }>>(
    `SELECT relname, (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::text AS scans
     FROM pg_stat_user_tables
     WHERE relname = ANY($1::text[])`,
    [tables],
  );
  return new Map(rows.map((r) => [r.relname, Number(r.scans)]));
}

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("upstream chat amplification and row-lock contention", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;

  let companyId!: string;
  let agentId!: string;
  let userId!: string;
  let connectionId!: string;
  let endpointId!: string;
  let resourceId!: string;
  let githubIssueId!: string;
  let nonGithubIssueId!: string;
  let conversationId!: string;
  let deliveryId!: string;
  let commentId!: string;
  let principalId!: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("chat-amplification-");
    db = createDb(temporary.connectionString);

    companyId = randomUUID();
    agentId = randomUUID();
    userId = `user-${randomUUID()}`;
    connectionId = randomUUID();
    endpointId = randomUUID();
    resourceId = randomUUID();
    githubIssueId = randomUUID();
    nonGithubIssueId = randomUUID();
    conversationId = randomUUID();
    deliveryId = randomUUID();
    commentId = randomUUID();
    principalId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Chat Amplification Co",
      issuePrefix: "CHA",
      issueCounter: 2,
    });
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Test User",
      email: `test-${randomUUID()}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Chat Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    const applicationId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      name: "GitHub",
      type: "chat",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "GitHub Connection",
      uid: `github-${endpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
      healthStatus: "healthy",
      config: { provider: "github" },
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "github",
      publicId: `pub-${randomUUID()}`,
      assignedAgentId: agentId,
      status: "active",
      healthMessage: "Connected",
      activatedAt: new Date(),
      allowDirectMessages: true,
      allowGroupChats: true,
      allowUnlinkedPeople: true,
      sponsorUserId: userId,
      setup: { step: "done", runtimeGeneration: 1 } as never,
    });
    await db.insert(chatEndpointResources).values({
      id: resourceId,
      companyId,
      endpointId,
      type: "repository",
      providerResourceId: "paperclipai/paperclip",
      label: "paperclipai/paperclip",
      enabled: true,
      availability: "available",
      metadata: { providerRepositoryId: "repo-123" },
    });
    await db.insert(issues).values([
      {
        id: githubIssueId,
        companyId,
        title: "GitHub PR issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: "CHA-1",
      },
      {
        id: nonGithubIssueId,
        companyId,
        title: "Internal non-chat issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 2,
        identifier: "CHA-2",
      },
    ]);
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      resourceId,
      issueId: githubIssueId,
      externalConversationId: "paperclipai/paperclip",
      externalThreadId: "github:paperclipai/paperclip:42",
      sessionGeneration: 1,
      externalLabel: "paperclipai/paperclip",
      isDirectMessage: false,
      state: "active",
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "github",
      providerAccountId: "acct-1",
      externalId: "gh-user-1",
      displayName: "GH User",
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId: githubIssueId,
      authorUserId: userId,
      authorType: "user",
      body: "Please review PR #42",
    });
    await db.insert(chatDeliveries).values({
      id: deliveryId,
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: `evt-${randomUUID()}`,
      deduplicationKey: `dedupe-${randomUUID()}`,
      eventKind: "mention",
      state: "processed",
      normalizedEvent: {
        kind: "mention",
        message: { providerMessageId: "msg-root-1" },
      },
    });
    await db.insert(chatMessageLinks).values({
      companyId,
      endpointId,
      conversationId,
      deliveryId,
      commentId,
      providerMessageId: "msg-root-1",
      direction: "inbound",
    });
  }, 120_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 }).catch(() => undefined);
    await temporary?.cleanup();
  });

  it("claimPublicationTransportAuthorization uses FOR SHARE on chat_endpoint_resources (non-blocking against concurrent FOR SHARE, still serializes behind FOR UPDATE)", async () => {
    const publicationId = randomUUID();
    await db.insert(chatPublications).values({
      id: publicationId,
      companyId,
      endpointId,
      conversationId,
      issueId: githubIssueId,
      idempotencyKey: `pub-lock-test-${randomUUID()}`,
      state: "streaming",
      attempts: 1,
      payload: { classification: "external", source: "safe_milestone", text: "hello", progressState: "working" } as never,
    });

    const [endpoint] = await db
      .select()
      .from(chatEndpoints)
      .where(eq(chatEndpoints.id, endpointId));
    const [publication] = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.id, publicationId));

    const auth = createChatPublicationAuthorization(db, {
      authorizeInboundWakePublication: async () => true,
      authorizeRetainedChatSourcePublication: async () => true,
      fetchImpl: globalThis.fetch,
      githubCurrentOmissionPreparedText: async () => null,
      hasCommittedTaskControlCompletion: async () => false,
      lockCurrentPrincipalAuthorization: async () => ({ allowed: true, userId }),
      nonDirectDestinationAllowed: () => true,
      resolveCredentials: async () => ({}),
      runtimeCallbackEndpoint: async (tx, id, _ctx, _statuses, lockOptions) => {
        const [ep] = await tx
          .select()
          .from(chatEndpoints)
          .where(eq(chatEndpoints.id, id))
          .for(lockOptions?.lockMode ?? "no key update");
        return ep ?? null;
      },
      FailedChatRetryPublicationReadError: class extends Error {},
    });

    const fakeLease = {
      assertOwned: async () => undefined,
    } as never;
    const runtimeContext = {
      generation: 1,
      credentialFingerprint: "fp",
      connectionId,
    } as never;

    // 1. Concurrent FOR SHARE on chat_endpoint_resources must NOT block claimPublicationTransportAuthorization.
    let shareEntered!: () => void;
    const shareEnteredPromise = new Promise<void>((r) => { shareEntered = r; });
    let releaseShare!: () => void;
    const holdShare = new Promise<void>((r) => { releaseShare = r; });
    const shareHolder = db.transaction(async (tx) => {
      await tx
        .select({ id: chatEndpointResources.id })
        .from(chatEndpointResources)
        .where(eq(chatEndpointResources.id, resourceId))
        .for("share");
      shareEntered();
      await holdShare;
    });
    await shareEnteredPromise;
    try {
      const result = await Promise.race([
        auth.claimPublicationTransportAuthorization({
          credentialLease: fakeLease,
          endpoint: endpoint!,
          publication: { ...publication!, attempts: 0 },
          runtimeContext,
        }),
        new Promise<"timed_out">((r) => setTimeout(() => r("timed_out"), 500)),
      ]);
      expect(result).not.toBe("timed_out");
      expect(result && result !== "timed_out" && result.conversation.id).toBe(conversationId);
    } finally {
      releaseShare();
      await shareHolder;
    }

    // 2. Concurrent FOR UPDATE (reach revocation) on chat_endpoint_resources MUST still serialize.
    let updateEntered!: () => void;
    const updateEnteredPromise = new Promise<void>((r) => { updateEntered = r; });
    let releaseUpdate!: () => void;
    const holdUpdate = new Promise<void>((r) => { releaseUpdate = r; });
    const updateHolder = db.transaction(async (tx) => {
      await tx
        .select({ id: chatEndpointResources.id })
        .from(chatEndpointResources)
        .where(eq(chatEndpointResources.id, resourceId))
        .for("update");
      updateEntered();
      await holdUpdate;
    });
    await updateEnteredPromise;
    let blockedClaim: Promise<unknown> | null = null;
    try {
      blockedClaim = auth.claimPublicationTransportAuthorization({
        credentialLease: fakeLease,
        endpoint: endpoint!,
        publication: { ...publication!, attempts: 0 },
        runtimeContext,
      });
      const race = await Promise.race([
        blockedClaim.then(() => "completed"),
        new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 150)),
      ]);
      expect(race).toBe("blocked");
    } finally {
      releaseUpdate();
      await updateHolder;
      await blockedClaim;
    }
  });

  it("notifyChatRunMilestones notifies chatGitHubTerminalResponses once with the issue scope", async () => {
    let settledCount = 0;
    const receivedHints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(
      db,
      DELIVERY_QUEUES.chatGitHubTerminalResponses,
      (event, hints) => {
        if (event === "settled") {
          settledCount += 1;
          for (const hint of hints ?? []) receivedHints.push(hint);
        }
      },
    );
    try {
      await db.transaction(async (tx) => {
        await notifyChatRunMilestones(tx, { companyId, issueId: nonGithubIssueId });
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(settledCount).toBe(1);
      expect(receivedHints).toEqual([
        JSON.stringify({ companyId, issueId: nonGithubIssueId }),
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("GitHub review-check, terminal-response, and acknowledgement workers short-circuit on non-GitHub issues without scanning open chat_actions or chat_deliveries", async () => {
    // Seed open GitHub actions and a GitHub review on githubIssueId
    await db.insert(chatGitHubReviews).values({
      companyId,
      endpointId,
      issueId: githubIssueId,
      repositoryId: "repo-123",
      repository: "paperclipai/paperclip",
      pullNumber: 42,
      headSha: "abc123def456",
      deliveryId: randomUUID(),
      configurationRevision: 1,
      policySnapshot: {} as never,
      event: {
        event: "pull_request",
        deliveryId: "gh-del-1",
        repository: "paperclipai/paperclip",
        repositoryId: "repo-123",
        pullNumber: 42,
        headSha: "abc123def456",
      } as never,
      state: "queued",
    });
    const reviewCheckActionId = randomUUID();
    const terminalActionId = randomUUID();
    const ackActionId = randomUUID();
    await db.insert(chatActions).values([
      {
        id: reviewCheckActionId,
        companyId,
        endpointId,
        kind: "github_review_check",
        providerActionId: `check-${randomUUID()}`,
        status: "received",
        payload: {
          runtimeGeneration: 1,
          admitted: true,
          event: {
            repository: "paperclipai/paperclip",
            repositoryId: "repo-123",
            pullNumber: 42,
            headSha: "abc123def456",
            deliveryId: "gh-del-1",
          },
        },
      },
      {
        id: terminalActionId,
        companyId,
        endpointId,
        conversationId,
        deliveryId,
        kind: "github_response_comment",
        providerActionId: `term-${randomUUID()}`,
        status: "processed",
        payload: {},
        result: { final: false },
      },
      {
        id: ackActionId,
        companyId,
        endpointId,
        conversationId,
        deliveryId,
        kind: "github_response_comment",
        providerActionId: `ack-${randomUUID()}`,
        status: "received",
        payload: {},
        result: { final: false },
      },
    ]);

    const dispatchedChecks: string[] = [];
    const acknowledgedDeliveries: string[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: () => undefined,
    });
    const reviewWork = registerGitHubReviewCheckWork(
      db,
      coordinator,
      async (id) => { dispatchedChecks.push(id); },
      () => true,
    );
    const terminalWork = registerGitHubTerminalResponseWork(
      db,
      coordinator,
      async (id) => { acknowledgedDeliveries.push(id); },
      () => true,
    );
    const ackWork = registerGitHubAcknowledgementWork(
      db,
      coordinator,
      async (id) => { acknowledgedDeliveries.push(id); },
      () => true,
    );
    await Promise.all([reviewWork.ready, terminalWork.ready, ackWork.ready]);

    try {
      // Wait for initial startup scans to settle, then snapshot table scan stats
      await new Promise((r) => setTimeout(r, 150));
      const before = await readTableScans(db, [
        "chat_actions",
        "chat_deliveries",
        "chat_message_links",
      ]);

      // Invalidate all three workers 5 times with a non-GitHub issue scope
      const hint = JSON.stringify({ companyId, issueId: nonGithubIssueId });
      for (let i = 0; i < 5; i++) {
        reviewWork.invalidate(hint);
        terminalWork.invalidate(hint);
        ackWork.invalidate(hint);
        await new Promise((r) => setTimeout(r, 40));
      }
      await new Promise((r) => setTimeout(r, 150));

      const after = await readTableScans(db, [
        "chat_actions",
        "chat_deliveries",
        "chat_message_links",
      ]);
      // None of the three workers should have touched chat_actions, chat_deliveries,
      // or chat_message_links for a non-GitHub issue!
      expect((after.get("chat_actions") ?? 0) - (before.get("chat_actions") ?? 0)).toBe(0);
      expect((after.get("chat_deliveries") ?? 0) - (before.get("chat_deliveries") ?? 0)).toBe(0);
      expect((after.get("chat_message_links") ?? 0) - (before.get("chat_message_links") ?? 0)).toBe(0);
    } finally {
      await coordinator.stop();
    }
  });

  it("chat_deliveries lifecycle providerMessageId lookup uses chat_deliveries_lifecycle_provider_message_idx instead of scanning all conversation deliveries", async () => {
    // Seed 60 processed ordinary deliveries + 30 unrelated lifecycle edits in the same conversation
    // plus 1 target lifecycle edit so only chat_deliveries_lifecycle_provider_message_idx pinpoints it.
    const bulk = Array.from({ length: 60 }, (_, idx) => ({
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: `bulk-evt-${idx}-${randomUUID()}`,
      deduplicationKey: `bulk-dedupe-${idx}-${randomUUID()}`,
      eventKind: "message" as const,
      state: "processed" as const,
      normalizedEvent: { message: { providerMessageId: `bulk-msg-${idx}` } },
    }));
    const otherEdits = Array.from({ length: 30 }, (_, idx) => ({
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: `other-edit-evt-${idx}-${randomUUID()}`,
      deduplicationKey: `other-edit-dedupe-${idx}-${randomUUID()}`,
      eventKind: "message_updated" as const,
      state: "processed" as const,
      normalizedEvent: { message: { providerMessageId: `other-pub-msg-${idx}` } },
    }));
    await db.insert(chatDeliveries).values([
      ...bulk,
      ...otherEdits,
      {
        companyId,
        endpointId,
        conversationId,
        principalId,
        providerEventId: `lifecycle-evt-${randomUUID()}`,
        deduplicationKey: `lifecycle-dedupe-${randomUUID()}`,
        eventKind: "message_updated",
        state: "processed",
        normalizedEvent: { message: { providerMessageId: "pub-msg-target-42" } },
      },
    ]);
    await db.execute(sql`ANALYZE chat_deliveries`);

    const scans = await explainScans(
      db,
      sql`SELECT id
       FROM chat_deliveries
       WHERE company_id = ${companyId}::uuid
         AND endpoint_id = ${endpointId}::uuid
         AND conversation_id = ${conversationId}::uuid
         AND state = 'processed'
         AND event_kind IN ('message_updated', 'message_deleted', 'message_restored')
         AND (normalized_event->'message'->>'providerMessageId') = ${"pub-msg-target-42"}
       LIMIT 1`,
    );
    expect(scans.join(",")).toContain("chat_deliveries_lifecycle_provider_message_idx");
  });
});
