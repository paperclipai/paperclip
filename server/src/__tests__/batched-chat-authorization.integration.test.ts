import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatConversations, chatDeliveries, chatEndpointResources, chatEndpoints, chatExternalPrincipals,
  chatIdentityLinks, chatMessageLinks, companyMemberships, createDb, issueComments, toolApplications, toolConnections, type Db } from "@paperclipai/db";
import { seedBoundChatAuthorization } from "./helpers/bound-chat-authorization.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { authorizeChatConversationForBoundRun, authorizeChatConversationsForBoundRuns,
  isBoundChatAuthorizationDenial, type ChatReuseBinding } from "../services/native-runtime/chat-attachment-reuse.js";

type Run = { binding: ChatReuseBinding; contextSnapshot: unknown };

describe("batched bound-chat authorization", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let f: Awaited<ReturnType<typeof seedBoundChatAuthorization>>;
  // A second conversation of the same company and endpoint, on another issue,
  // from another person who has no identity link.
  let other: { conversationId: string; commentId: string; principalId: string };

  // The outcome of one separate read-mode call: the conversation, null for a
  // policy denial, or the thrown error.
  const single = (run: Run) => authorizeChatConversationForBoundRun(db, run.binding, run.contextSnapshot, "read")
    .catch((error: unknown) => {
      if (isBoundChatAuthorizationDenial(error)) return null;
      throw error;
    });
  const expectSameOutcomes = async (runs: Run[]) => {
    const separate = await Promise.all(runs.map(single));
    const batched = await authorizeChatConversationsForBoundRuns(db, f.companyId, runs);
    expect(batched).toEqual(separate);
    return batched;
  };
  const run = (overrides: { binding?: Partial<ChatReuseBinding>; context?: Record<string, unknown> } = {}): Run => ({
    binding: { ...f.binding, ...overrides.binding },
    contextSnapshot: { ...f.context, ...overrides.context },
  });
  const otherRun = (context: Record<string, unknown> = {}) =>
    run({ binding: { issueId: f.otherIssueId, runId: randomUUID() }, context: { wakeCommentIds: [other.commentId], ...context } });

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("batched-chat-");
    db = createDb(temporary.connectionString);
    f = await seedBoundChatAuthorization(db);
    other = { conversationId: randomUUID(), commentId: randomUUID(), principalId: randomUUID() };
    const deliveryId = randomUUID();
    await db.insert(chatConversations).values({ id: other.conversationId, companyId: f.companyId,
      endpointId: f.endpointId, resourceId: f.resourceId, issueId: f.otherIssueId,
      externalConversationId: "channel-1", externalThreadId: "thread-2", externalLabel: "Other thread", state: "waiting" });
    await db.insert(chatExternalPrincipals).values({ id: other.principalId, companyId: f.companyId,
      provider: "slack", providerAccountId: "guild-1", externalId: "user-2", kind: "user" });
    await db.insert(issueComments).values({ id: other.commentId, companyId: f.companyId, issueId: f.otherIssueId,
      authorType: "user", authorUserId: "other-user", body: "Another request" });
    await db.insert(chatDeliveries).values({ id: deliveryId, companyId: f.companyId, endpointId: f.endpointId,
      conversationId: other.conversationId, principalId: other.principalId, providerEventId: deliveryId,
      deduplicationKey: deliveryId, eventKind: "message", normalizedEvent: {}, state: "processed", processedAt: new Date() });
    await db.insert(chatMessageLinks).values({ companyId: f.companyId, endpointId: f.endpointId,
      conversationId: other.conversationId, deliveryId, commentId: other.commentId,
      providerMessageId: other.commentId, direction: "inbound" });
  });
  afterAll(async () => {
    try { await db?.$client.end({ timeout: 1 }); }
    finally { await temporary?.cleanup(); }
  });

  it("gives every run the outcome of a separate read, including each denial", async () => {
    const authorized = { conversationId: f.conversationId, endpointId: f.endpointId };
    const runs = [
      run(),
      run({ context: { wakeCommentIds: [f.commentId, f.commentId] } }),
      run({ context: { wakeCommentIds: [f.commentId, randomUUID()] } }),
      run({ context: { wakeCommentIds: [] } }),
      run({ context: { paperclipHarnessCheckedOut: false } }),
      run({ context: { paperclipHarnessCheckedOut: false, paperclipExternalChatExecutionBound: true } }),
      run({ context: { source: "chat:discord" } }),
      run({ context: { source: "not-a-chat" } }),
      run({ binding: { agentId: randomUUID() } }),
      run({ binding: { issueId: f.otherIssueId } }),
      // The comment of one run never authorizes another run's issue.
      run({ context: { wakeCommentIds: [other.commentId] } }),
      run({ context: { wakeCommentIds: [f.commentId, other.commentId] } }),
      // The other person has no identity link and the endpoint does not
      // allow unlinked people.
      otherRun(),
    ];
    const outcomes = await expectSameOutcomes(runs);
    expect(outcomes).toEqual([authorized, authorized, null, null, null, authorized,
      null, null, null, null, null, null, null]);
    expect(await expectSameOutcomes([])).toEqual([]);
  });

  it("does not share a principal decision between the people of different runs", async () => {
    await db.insert(chatIdentityLinks).values({ companyId: f.companyId, endpointId: f.endpointId,
      principalId: other.principalId, paperclipUserId: "other-user", status: "linked" });
    const otherAuthorized = { conversationId: other.conversationId, endpointId: f.endpointId };
    try {
      // No membership yet: the first person is authorized and the second is not.
      expect(await expectSameOutcomes([run(), otherRun(), run()]))
        .toEqual([{ conversationId: f.conversationId, endpointId: f.endpointId }, null,
          { conversationId: f.conversationId, endpointId: f.endpointId }]);
      await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user",
        principalId: "other-user", status: "active", membershipRole: "viewer" });
      expect((await expectSameOutcomes([otherRun(), run()]))[0]).toBeNull();
      await db.update(companyMemberships).set({ membershipRole: "member" })
        .where(and(eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, "other-user")));
      expect(await expectSameOutcomes([otherRun(), run()]))
        .toEqual([otherAuthorized, { conversationId: f.conversationId, endpointId: f.endpointId }]);
      await db.update(chatIdentityLinks).set({ status: "revoked" })
        .where(eq(chatIdentityLinks.principalId, f.principalId));
      expect(await expectSameOutcomes([run(), otherRun()])).toEqual([null, otherAuthorized]);
    } finally {
      await db.update(chatIdentityLinks).set({ status: "linked" }).where(eq(chatIdentityLinks.principalId, f.principalId));
      await db.delete(chatIdentityLinks).where(eq(chatIdentityLinks.principalId, other.principalId));
      await db.delete(companyMemberships).where(eq(companyMemberships.principalId, "other-user"));
    }
  });

  it("applies current destination, endpoint and delivery policy to every run", async () => {
    const both = () => [run(), otherRun()];
    const restore = async () => {
      await db.update(chatEndpointResources).set({ enabled: true, availability: "available" })
        .where(eq(chatEndpointResources.id, f.resourceId));
      await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, f.endpointId));
      await db.update(chatConversations).set({ state: "active" }).where(eq(chatConversations.id, f.conversationId));
      await db.update(chatDeliveries).set({ state: "processed" }).where(eq(chatDeliveries.id, f.deliveryId));
    };
    try {
      await db.update(chatEndpointResources).set({ enabled: false }).where(eq(chatEndpointResources.id, f.resourceId));
      expect(await expectSameOutcomes(both())).toEqual([null, null]);
      await restore();
      await db.update(chatEndpointResources).set({ availability: "unavailable" }).where(eq(chatEndpointResources.id, f.resourceId));
      expect(await expectSameOutcomes(both())).toEqual([null, null]);
      await restore();
      await db.update(chatEndpoints).set({ status: "paused" }).where(eq(chatEndpoints.id, f.endpointId));
      expect(await expectSameOutcomes(both())).toEqual([null, null]);
      await restore();
      await db.update(chatConversations).set({ state: "completed" }).where(eq(chatConversations.id, f.conversationId));
      expect((await expectSameOutcomes(both()))[0]).toBeNull();
      await restore();
      await db.update(chatDeliveries).set({ state: "failed" }).where(eq(chatDeliveries.id, f.deliveryId));
      expect((await expectSameOutcomes(both()))[0]).toBeNull();
      await restore();
      // A delivery without a person is never authorized.
      await db.update(chatDeliveries).set({ principalId: null }).where(eq(chatDeliveries.id, f.deliveryId));
      expect((await expectSameOutcomes(both()))[0]).toBeNull();
      await db.update(chatDeliveries).set({ principalId: f.principalId }).where(eq(chatDeliveries.id, f.deliveryId));
      // A verifying endpoint authorizes only deliveries from its current test.
      await db.update(chatEndpoints).set({ status: "verifying", setup: sql`${JSON.stringify({ step: "test",
        testStartedAt: new Date(Date.now() - 60_000).toISOString(), runtimeGeneration: 3 })}::jsonb` })
        .where(eq(chatEndpoints.id, f.endpointId));
      expect(await expectSameOutcomes(both())).toEqual([null, null]);
    } finally {
      await db.update(chatEndpoints).set({ setup: sql`'{}'::jsonb` }).where(eq(chatEndpoints.id, f.endpointId));
      await restore();
    }
  });

  it("throws the errors that a separate read throws", async () => {
    const invalid = run({ context: { wakeCommentIds: ["not-a-uuid"] } });
    await expect(single(invalid)).rejects.toThrow();
    await expect(authorizeChatConversationsForBoundRuns(db, f.companyId, [run(), invalid])).rejects.toThrow();
    await expect(authorizeChatConversationsForBoundRuns(db, randomUUID(), [run()]))
      .rejects.toThrow("paperclip_runner_chat_authorization_batch_company_mismatch");
  });

  it("batches inbound-link and policy reads across multiple resources, endpoints, and principals", async () => {
    const statements: string[] = [];
    const counting = new Proxy(db, { get(target, key) {
      if (key !== "select") return Reflect.get(target, key);
      return (...fields: Parameters<Db["select"]>) => {
        const builder = target.select(...fields), from = builder.from.bind(builder);
        builder.from = ((table: Parameters<typeof from>[0]) => {
          statements.push((table as unknown as Record<symbol, string>)[Symbol.for("drizzle:Name")]);
          return from(table);
        }) as typeof builder.from;
        return builder;
      };
    } }) as Db;

    // Seed a second resource on the endpoint plus a direct-message conversation
    // and an unlinked-people endpoint with sponsor membership so every batched
    // policy branch is exercised in one pass and matched against single-run reads.
    const secondResourceId = randomUUID();
    const dmConversationId = randomUUID();
    const dmCommentId = randomUUID();
    const dmDeliveryId = randomUUID();
    const sponsorApplicationId = randomUUID();
    const sponsorConnectionId = randomUUID();
    const sponsorEndpointId = randomUUID();
    const sponsorResourceId = randomUUID();
    const sponsorConversationId = randomUUID();
    const sponsorPrincipalId = randomUUID();
    const sponsorCommentId = randomUUID();
    const sponsorDeliveryId = randomUUID();

    await db.insert(chatEndpointResources).values({
      id: secondResourceId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      providerResourceId: "channel-2",
      label: "#second-channel",
      type: "channel",
      enabled: true,
      availability: "available",
    });
    await db.update(chatConversations).set({ resourceId: secondResourceId })
      .where(eq(chatConversations.id, other.conversationId));
    await db.insert(chatIdentityLinks).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      principalId: other.principalId,
      paperclipUserId: f.userId,
      status: "linked",
    });
    await db.insert(chatConversations).values({
      id: dmConversationId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      resourceId: null,
      issueId: f.issueId,
      externalConversationId: "dm-1",
      externalThreadId: "dm-thread-1",
      externalLabel: "Direct message",
      isDirectMessage: true,
      state: "waiting",
    });
    await db.insert(issueComments).values({
      id: dmCommentId,
      companyId: f.companyId,
      issueId: f.issueId,
      authorType: "user",
      authorUserId: f.userId,
      body: "DM request",
    });
    await db.insert(chatDeliveries).values({
      id: dmDeliveryId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: dmConversationId,
      principalId: f.principalId,
      providerEventId: dmDeliveryId,
      deduplicationKey: dmDeliveryId,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: dmConversationId,
      deliveryId: dmDeliveryId,
      commentId: dmCommentId,
      providerMessageId: dmCommentId,
      direction: "inbound",
    });
    await db.insert(toolApplications).values({
      id: sponsorApplicationId,
      companyId: f.companyId,
      applicationKey: `chat:discord:${sponsorEndpointId}`,
      name: "Sponsored Discord",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: sponsorConnectionId,
      companyId: f.companyId,
      applicationId: sponsorApplicationId,
      name: "Sponsored Discord",
      uid: `chat-discord-${sponsorEndpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: sponsorEndpointId,
      companyId: f.companyId,
      connectionId: sponsorConnectionId,
      provider: "discord",
      publicId: randomUUID(),
      providerAccountId: "guild-2",
      status: "active",
      assignedAgentId: f.binding.agentId,
      allowDirectMessages: true,
      allowGroupChats: true,
      allowUnlinkedPeople: true,
      sponsorUserId: f.userId,
    });
    await db.insert(chatEndpointResources).values({
      id: sponsorResourceId,
      companyId: f.companyId,
      endpointId: sponsorEndpointId,
      providerResourceId: "discord-ch-1",
      label: "#discord-channel",
      type: "channel",
      enabled: true,
      availability: "available",
    });
    await db.insert(chatExternalPrincipals).values({
      id: sponsorPrincipalId,
      companyId: f.companyId,
      provider: "discord",
      providerAccountId: "guild-2",
      externalId: "discord-user-1",
      kind: "user",
    });
    await db.insert(chatConversations).values({
      id: sponsorConversationId,
      companyId: f.companyId,
      endpointId: sponsorEndpointId,
      resourceId: sponsorResourceId,
      issueId: f.otherIssueId,
      externalConversationId: "discord-ch-1",
      externalThreadId: "discord-thread-1",
      externalLabel: "Sponsored thread",
      state: "waiting",
    });
    await db.insert(issueComments).values({
      id: sponsorCommentId,
      companyId: f.companyId,
      issueId: f.otherIssueId,
      authorType: "user",
      authorUserId: f.userId,
      body: "Sponsored request",
    });
    await db.insert(chatDeliveries).values({
      id: sponsorDeliveryId,
      companyId: f.companyId,
      endpointId: sponsorEndpointId,
      conversationId: sponsorConversationId,
      principalId: sponsorPrincipalId,
      providerEventId: sponsorDeliveryId,
      deduplicationKey: sponsorDeliveryId,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId: f.companyId,
      endpointId: sponsorEndpointId,
      conversationId: sponsorConversationId,
      deliveryId: sponsorDeliveryId,
      commentId: sponsorCommentId,
      providerMessageId: sponsorCommentId,
      direction: "inbound",
    });

    try {
      const dmRun = run({ context: { wakeCommentIds: [dmCommentId] } });
      const sponsoredRun = run({
        binding: { issueId: f.otherIssueId, runId: randomUUID() },
        context: { source: "chat:discord", wakeCommentIds: [sponsorCommentId] },
      });
      const runs = [run(), otherRun(), dmRun, sponsoredRun, run(), otherRun()];
      const separate = await Promise.all(runs.map(single));
      const outcomes = await authorizeChatConversationsForBoundRuns(counting, f.companyId, runs);
      expect(outcomes).toEqual(separate);
      expect(outcomes[0]).toEqual({ conversationId: f.conversationId, endpointId: f.endpointId });
      expect(outcomes[1]).toEqual({ conversationId: other.conversationId, endpointId: f.endpointId });
      expect(outcomes[3]).toEqual({ conversationId: sponsorConversationId, endpointId: sponsorEndpointId });
      // Inbound links and every 1:1 policy table (resources, principals,
      // identity links, memberships) are read in a single consolidated SQL
      // statement regardless of distinct resources, endpoints, or principals.
      expect(statements).toEqual(["chat_message_links"]);
    } finally {
      await db.update(chatConversations).set({ resourceId: f.resourceId })
        .where(eq(chatConversations.id, other.conversationId));
      await db.delete(chatMessageLinks).where(eq(chatMessageLinks.commentId, dmCommentId));
      await db.delete(chatDeliveries).where(eq(chatDeliveries.id, dmDeliveryId));
      await db.delete(chatConversations).where(eq(chatConversations.id, dmConversationId));
      await db.delete(issueComments).where(eq(issueComments.id, dmCommentId));
      await db.delete(chatMessageLinks).where(eq(chatMessageLinks.commentId, sponsorCommentId));
      await db.delete(chatDeliveries).where(eq(chatDeliveries.id, sponsorDeliveryId));
      await db.delete(chatConversations).where(eq(chatConversations.id, sponsorConversationId));
      await db.delete(issueComments).where(eq(issueComments.id, sponsorCommentId));
      await db.delete(chatExternalPrincipals).where(eq(chatExternalPrincipals.id, sponsorPrincipalId));
      await db.delete(chatEndpointResources).where(eq(chatEndpointResources.id, sponsorResourceId));
      await db.delete(chatEndpoints).where(eq(chatEndpoints.id, sponsorEndpointId));
      await db.delete(toolConnections).where(eq(toolConnections.id, sponsorConnectionId));
      await db.delete(toolApplications).where(eq(toolApplications.id, sponsorApplicationId));
      await db.delete(chatEndpointResources).where(eq(chatEndpointResources.id, secondResourceId));
      await db.delete(chatIdentityLinks).where(eq(chatIdentityLinks.principalId, other.principalId));
    }
  });

  it("verifies setup-test deliveries only when verifying and uses comment index despite conversation history", async () => {
    const startedAt = new Date(Date.now() - 60_000);
    const receivedAt = new Date(Date.now() - 30_000);
    const processedAt = new Date(Date.now() - 10_000);
    const validFingerprint = "a".repeat(64);
    const extraDeliveryIds = Array.from({ length: 40 }, () => randomUUID());
    const extraMessageIds = extraDeliveryIds.map((id, idx) => `extra-hist-${idx}-${id}`);
    await db.insert(chatDeliveries).values(extraDeliveryIds.map((deliveryId) => ({
      id: deliveryId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      principalId: f.principalId,
      providerEventId: deliveryId,
      deduplicationKey: deliveryId,
      eventKind: "message" as const,
      normalizedEvent: {},
      state: "processed" as const,
      processedAt,
    })));
    await db.insert(chatMessageLinks).values(extraDeliveryIds.map((deliveryId, idx) => ({
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      deliveryId,
      commentId: null,
      providerMessageId: extraMessageIds[idx]!,
      direction: "inbound" as const,
    })));
    await db.$client.unsafe("analyze chat_message_links, chat_deliveries, chat_conversations, chat_endpoints");

    try {
      // Valid setup-test delivery on verifying endpoint must authorize identically.
      await db.update(chatEndpoints).set({
        status: "verifying",
        setup: sql`${JSON.stringify({ step: "test", testStartedAt: startedAt.toISOString(), runtimeGeneration: 7 })}::jsonb`,
      }).where(eq(chatEndpoints.id, f.endpointId));
      await db.update(chatDeliveries).set({
        receivedAt,
        processedAt,
        normalizedEvent: sql`${JSON.stringify({ runtimeContext: { generation: 7, credentialFingerprint: validFingerprint } })}::jsonb`,
      }).where(eq(chatDeliveries.id, f.deliveryId));
      expect(await expectSameOutcomes([run(), otherRun()])).toEqual([
        { conversationId: f.conversationId, endpointId: f.endpointId },
        null,
      ]);

      // Wrong generation on verifying endpoint must still be denied.
      await db.update(chatDeliveries).set({
        normalizedEvent: sql`${JSON.stringify({ runtimeContext: { generation: 6, credentialFingerprint: validFingerprint } })}::jsonb`,
      }).where(eq(chatDeliveries.id, f.deliveryId));
      expect(await expectSameOutcomes([run()])).toEqual([null]);

      // Restore active endpoint and confirm the batched statement uses
      // `chat_message_links_company_comment_idx` instead of scanning every
      // message in the conversation via `chat_message_links_provider_message_uq`.
      await db.update(chatEndpoints).set({ status: "active", setup: sql`'{}'::jsonb` })
        .where(eq(chatEndpoints.id, f.endpointId));
      await db.update(chatDeliveries).set({ normalizedEvent: sql`'{}'::jsonb` })
        .where(eq(chatDeliveries.id, f.deliveryId));

      const client = db.$client as unknown as { unsafe: (q: string, ...rest: unknown[]) => unknown };
      const origUnsafe = client.unsafe.bind(client);
      let captured: { sql: string; params: unknown[] } | null = null;
      client.unsafe = (query: string, ...rest: unknown[]) => {
        if (/from "chat_message_links"/i.test(query)) {
          captured = { sql: query, params: Array.isArray(rest[0]) ? rest[0] : [] };
        }
        return origUnsafe(query, ...rest);
      };
      try {
        expect(await authorizeChatConversationsForBoundRuns(db, f.companyId, [run()])).toEqual([
          { conversationId: f.conversationId, endpointId: f.endpointId },
        ]);
      } finally {
        client.unsafe = origUnsafe;
      }
      expect(captured).not.toBeNull();
      const [plan] = await db.$client.begin(async (tx) => {
        await tx.unsafe("set local enable_seqscan = off");
        const [row] = await tx.unsafe(
          `explain (analyze, format json) ${captured!.sql}`,
          captured!.params as never[],
        );
        return row!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>;
      });
      const linkIndexes: string[] = [];
      const walk = (node: Record<string, unknown>) => {
        if (node["Relation Name"] === "chat_message_links" && node["Index Name"]) {
          linkIndexes.push(String(node["Index Name"]));
        }
        for (const child of (node["Plans"] as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk(plan!.Plan);
      expect(linkIndexes).toEqual(["chat_message_links_company_comment_idx"]);
    } finally {
      await db.update(chatEndpoints).set({ status: "active", setup: sql`'{}'::jsonb` })
        .where(eq(chatEndpoints.id, f.endpointId));
      await db.update(chatDeliveries).set({ normalizedEvent: sql`'{}'::jsonb` })
        .where(eq(chatDeliveries.id, f.deliveryId));
      for (const providerMessageId of extraMessageIds) {
        await db.delete(chatMessageLinks).where(and(
          eq(chatMessageLinks.companyId, f.companyId),
          eq(chatMessageLinks.providerMessageId, providerMessageId),
        ));
      }
      for (const deliveryId of extraDeliveryIds) {
        await db.delete(chatDeliveries).where(and(
          eq(chatDeliveries.companyId, f.companyId),
          eq(chatDeliveries.id, deliveryId),
        ));
      }
    }
  });

  it("preserves exact parity for null roles, teams group chats, multi-comment runs, and reuses the prepared template", async () => {
    const secondCommentId = randomUUID();
    const secondDeliveryId = randomUUID();
    const teamsAppId = randomUUID();
    const teamsConnId = randomUUID();
    const teamsEndpointId = randomUUID();
    const teamsGroupResourceId = randomUUID();
    const teamsConvId = randomUUID();
    const teamsPrincipalId = randomUUID();
    const teamsCommentId = randomUUID();
    const teamsDeliveryId = randomUUID();

    await db.insert(issueComments).values({
      id: secondCommentId,
      companyId: f.companyId,
      issueId: f.issueId,
      authorType: "user",
      authorUserId: f.userId,
      body: "Second comment on same conversation",
    });
    await db.insert(chatDeliveries).values({
      id: secondDeliveryId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      principalId: f.principalId,
      providerEventId: secondDeliveryId,
      deduplicationKey: secondDeliveryId,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      deliveryId: secondDeliveryId,
      commentId: secondCommentId,
      providerMessageId: secondCommentId,
      direction: "inbound",
    });
    await db.insert(toolApplications).values({
      id: teamsAppId,
      companyId: f.companyId,
      applicationKey: `chat:microsoft-teams:${teamsEndpointId}`,
      name: "Teams",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: teamsConnId,
      companyId: f.companyId,
      applicationId: teamsAppId,
      name: "Teams",
      uid: `chat-teams-${teamsEndpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: teamsEndpointId,
      companyId: f.companyId,
      connectionId: teamsConnId,
      provider: "microsoft-teams",
      publicId: randomUUID(),
      providerAccountId: "tenant-1",
      status: "active",
      assignedAgentId: f.binding.agentId,
      allowDirectMessages: false,
      allowGroupChats: false,
      allowUnlinkedPeople: true,
      sponsorUserId: null,
    });
    await db.insert(chatEndpointResources).values({
      id: teamsGroupResourceId,
      companyId: f.companyId,
      endpointId: teamsEndpointId,
      providerResourceId: "teams-group-1",
      label: "Teams Group",
      type: "group_chat",
      enabled: true,
      availability: "available",
    });
    await db.insert(chatExternalPrincipals).values({
      id: teamsPrincipalId,
      companyId: f.companyId,
      provider: "microsoft-teams",
      providerAccountId: "tenant-1",
      externalId: "teams-user-1",
      kind: "user",
    });
    await db.insert(chatConversations).values({
      id: teamsConvId,
      companyId: f.companyId,
      endpointId: teamsEndpointId,
      resourceId: teamsGroupResourceId,
      issueId: f.otherIssueId,
      externalConversationId: "teams-group-1",
      externalThreadId: "teams-thread-1",
      externalLabel: "Teams group thread",
      state: "active",
    });
    await db.insert(issueComments).values({
      id: teamsCommentId,
      companyId: f.companyId,
      issueId: f.otherIssueId,
      authorType: "user",
      authorUserId: f.userId,
      body: "Teams group message",
    });
    await db.insert(chatDeliveries).values({
      id: teamsDeliveryId,
      companyId: f.companyId,
      endpointId: teamsEndpointId,
      conversationId: teamsConvId,
      principalId: teamsPrincipalId,
      providerEventId: teamsDeliveryId,
      deduplicationKey: teamsDeliveryId,
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId: f.companyId,
      endpointId: teamsEndpointId,
      conversationId: teamsConvId,
      deliveryId: teamsDeliveryId,
      commentId: teamsCommentId,
      providerMessageId: teamsCommentId,
      direction: "inbound",
    });

    const preparedDb = createDb(temporary.connectionString, { prepare: true, maxConnections: 1 });
    try {
      await db.update(companyMemberships).set({ membershipRole: null })
        .where(and(eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.userId)));

      const multiCommentRun = run({ context: { wakeCommentIds: [f.commentId, secondCommentId] } });
      const teamsRun = run({
        binding: { issueId: f.otherIssueId, runId: randomUUID() },
        context: { source: "chat:microsoft-teams", wakeCommentIds: [teamsCommentId] },
      });

      expect(await expectSameOutcomes([run(), multiCommentRun, teamsRun])).toEqual([
        { conversationId: f.conversationId, endpointId: f.endpointId },
        { conversationId: f.conversationId, endpointId: f.endpointId },
        null,
      ]);

      await db.update(chatEndpoints).set({ allowGroupChats: true }).where(eq(chatEndpoints.id, teamsEndpointId));
      expect(await expectSameOutcomes([teamsRun])).toEqual([
        { conversationId: teamsConvId, endpointId: teamsEndpointId },
      ]);

      await db.update(chatIdentityLinks).set({ paperclipUserId: null })
        .where(eq(chatIdentityLinks.principalId, f.principalId));
      expect(await expectSameOutcomes([run(), multiCommentRun])).toEqual([null, null]);

      await db.update(chatIdentityLinks).set({ paperclipUserId: f.userId })
        .where(eq(chatIdentityLinks.principalId, f.principalId));

      let selectCalls = 0;
      const countingPrepared = new Proxy(preparedDb, {
        get(target, key) {
          if (key !== "select") return Reflect.get(target, key);
          return (...fields: Parameters<Db["select"]>) => {
            selectCalls += 1;
            return target.select(...fields);
          };
        },
      }) as Db;

      for (let i = 0; i < 6; i += 1) {
        const res = await authorizeChatConversationsForBoundRuns(countingPrepared, f.companyId, [
          run(),
          multiCommentRun,
          teamsRun,
        ]);
        expect(res).toEqual([
          { conversationId: f.conversationId, endpointId: f.endpointId },
          { conversationId: f.conversationId, endpointId: f.endpointId },
          { conversationId: teamsConvId, endpointId: teamsEndpointId },
        ]);
      }
      expect(selectCalls).toBe(1);
    } finally {
      await preparedDb.$client.end({ timeout: 1 }).catch(() => {});
      await db.update(companyMemberships).set({ membershipRole: "member" })
        .where(and(eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.userId)));
      await db.update(chatIdentityLinks).set({ paperclipUserId: f.userId })
        .where(eq(chatIdentityLinks.principalId, f.principalId));
      await db.delete(chatMessageLinks).where(eq(chatMessageLinks.commentId, secondCommentId));
      await db.delete(chatDeliveries).where(eq(chatDeliveries.id, secondDeliveryId));
      await db.delete(issueComments).where(eq(issueComments.id, secondCommentId));
      await db.delete(chatMessageLinks).where(eq(chatMessageLinks.commentId, teamsCommentId));
      await db.delete(chatDeliveries).where(eq(chatDeliveries.id, teamsDeliveryId));
      await db.delete(chatConversations).where(eq(chatConversations.id, teamsConvId));
      await db.delete(issueComments).where(eq(issueComments.id, teamsCommentId));
      await db.delete(chatExternalPrincipals).where(eq(chatExternalPrincipals.id, teamsPrincipalId));
      await db.delete(chatEndpointResources).where(eq(chatEndpointResources.id, teamsGroupResourceId));
      await db.delete(chatEndpoints).where(eq(chatEndpoints.id, teamsEndpointId));
      await db.delete(toolConnections).where(eq(toolConnections.id, teamsConnId));
      await db.delete(toolApplications).where(eq(toolApplications.id, teamsAppId));
    }
  });
});
