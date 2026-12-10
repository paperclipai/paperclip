import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatMessageLinks,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { seedBoundChatAuthorization } from "./helpers/bound-chat-authorization.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { attestReviewedExternalChatRun } from "../services/heartbeat/run-preparation.js";
import { authorizeChatConversationForBoundRun, isExternalChatWaitAuthorizationContention }
  from "../services/native-runtime/chat-attachment-reuse.js";

describe("prepared bound-chat authorization", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let fixture: Awaited<ReturnType<typeof seedBoundChatAuthorization>>;
  let binding: typeof fixture.binding, context: typeof fixture.context;
  let companyId: string, issueId: string, otherIssueId: string, endpointId: string,
    conversationId: string, principalId: string, commentId: string, deliveryId: string, userId: string;
  const authorize = (handle: Db = db, ids = [commentId]) =>
    authorizeChatConversationForBoundRun(handle, binding, { ...context, wakeCommentIds: ids }, "read");
  const denied = "paperclip_runner_chat_attachment_binding_denied";
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("prepared-chat-");
    db = createDb(temporary.connectionString);
    fixture = await seedBoundChatAuthorization(db);
    ({ binding, context, companyId, issueId, otherIssueId, endpointId, conversationId,
      principalId, commentId, deliveryId, userId } = fixture);
  });
  afterAll(async () => {
    try { await db?.$client.end({ timeout: 1 }); }
    finally { await temporary?.cleanup(); }
  });

  it("binds changed values and array arities while reading current authorization", async () => {
    await expect(authorize()).resolves.toEqual({ endpointId, conversationId });
    await expect(authorize(db, [commentId, commentId])).resolves.toEqual({ endpointId, conversationId });
    const secondCommentId = randomUUID(), secondDeliveryId = randomUUID();
    await db.insert(issueComments).values({ id: secondCommentId, companyId, issueId,
      authorType: "user", authorUserId: userId, body: "Another message" });
    await db.insert(chatDeliveries).values({ id: secondDeliveryId, companyId, endpointId,
      conversationId, principalId, providerEventId: secondDeliveryId, deduplicationKey: secondDeliveryId,
      eventKind: "message", normalizedEvent: {}, state: "processed", processedAt: new Date() });
    await db.insert(chatMessageLinks).values({ companyId, endpointId, conversationId,
      deliveryId: secondDeliveryId, commentId: secondCommentId, providerMessageId: secondCommentId, direction: "inbound" });
    await expect(authorize(db, [secondCommentId])).resolves.toEqual({ endpointId, conversationId });
    await expect(authorize(db, [secondCommentId, commentId])).resolves.toEqual({ endpointId, conversationId });
    await expect(authorize(db, [commentId, randomUUID()])).rejects.toThrow(denied);
    await expect(authorize(db, [])).rejects.toThrow(denied);
    for (const changed of [{ companyId: randomUUID() }, { issueId: otherIssueId },
      { agentId: randomUUID() }]) {
      await expect(authorizeChatConversationForBoundRun(db, { ...binding, ...changed }, context, "read"))
        .rejects.toThrow(denied);
    }
    await expect(authorizeChatConversationForBoundRun(db, binding, { ...context, source: "chat:discord" }, "read"))
      .rejects.toThrow(denied);
    await expect(authorize(db, ["invalid-uuid"])).rejects.toThrow();
    await db.update(chatEndpoints).set({ status: "paused" }).where(eq(chatEndpoints.id, endpointId));
    await expect(authorize()).rejects.toThrow(denied);
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpointId));
    await expect(authorize()).resolves.toEqual({ endpointId, conversationId });
  });

  it("rechecks setup generation and credential fences on a reused template", async () => {
    const startedAt = new Date("2026-11-01T00:00:00.000Z");
    await db.update(chatEndpoints).set({ status: "verifying", setup: sql`${JSON.stringify({
      step: "test", testStartedAt: startedAt.toISOString(), runtimeGeneration: 7,
    })}::jsonb` }).where(eq(chatEndpoints.id, endpointId));
    try {
      await expect(authorize()).rejects.toThrow(denied);
      await db.update(chatDeliveries).set({
        receivedAt: new Date(startedAt.getTime() + 1_000),
        processedAt: new Date(startedAt.getTime() + 2_000),
        normalizedEvent: { runtimeContext: {
          generation: 7, credentialFingerprint: "a".repeat(64),
        } },
      }).where(eq(chatDeliveries.id, deliveryId));
      await expect(authorize()).resolves.toEqual({ endpointId, conversationId });
      await db.update(chatDeliveries).set({ normalizedEvent: { runtimeContext: {
        generation: 8, credentialFingerprint: "a".repeat(64),
      } } }).where(eq(chatDeliveries.id, deliveryId));
      await expect(authorize()).rejects.toThrow(denied);
      await db.update(chatDeliveries).set({ normalizedEvent: { runtimeContext: {
        generation: 7, credentialFingerprint: "malformed",
      } } }).where(eq(chatDeliveries.id, deliveryId));
      await expect(authorize()).rejects.toThrow(denied);
    } finally {
      await db.update(chatEndpoints).set({ status: "active", setup: sql`'{}'::jsonb` }).where(eq(chatEndpoints.id, endpointId));
    }
  });

  it("keeps transaction and savepoint sessions separate from a warmed root template", async () => {
    await authorize();
    await expect(db.transaction(async (tx) => {
      await tx.update(chatEndpoints).set({ status: "paused" }).where(eq(chatEndpoints.id, endpointId));
      await expect(authorize(tx as unknown as Db)).rejects.toThrow(denied);
      await expect(authorize()).resolves.toEqual({ endpointId, conversationId });
      await expect(tx.transaction(async (savepoint) => {
        await savepoint.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpointId));
        await expect(authorize(savepoint as unknown as Db)).resolves.toEqual({ endpointId, conversationId });
        throw new Error("rollback-savepoint");
      })).rejects.toThrow("rollback-savepoint");
      await expect(authorize(tx as unknown as Db)).rejects.toThrow(denied);
      throw new Error("rollback-outer");
    })).rejects.toThrow("rollback-outer");
    await expect(authorize()).resolves.toEqual({ endpointId, conversationId });
    await db.transaction(async (tx) => {
      await expect(authorize(tx as unknown as Db)).resolves.toEqual({ endpointId, conversationId });
    });
  });

  it("executes every lock mode on the same transaction handle and PostgreSQL session", async () => {
    await db.transaction(async (tx) => {
      for (const mode of ["read", "blocking", "nonblocking", "read"] as const) {
        await expect(authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, mode))
          .resolves.toEqual({ endpointId, conversationId });
      }
    });
  });

  it("preserves blocking row locks and NOWAIT contention after read templates are warm", async () => {
    await authorize();
    let release!: () => void;
    let acquired!: () => void;
    const acquiredPromise = new Promise<void>((resolve) => { acquired = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const locker = db.transaction(async (tx) => {
      await tx.select({ id: chatMessageLinks.id }).from(chatMessageLinks)
        .where(eq(chatMessageLinks.commentId, commentId)).for("update");
      acquired();
      await held;
    });
    try {
      await acquiredPromise;
      await expect(authorize()).resolves.toEqual({ endpointId, conversationId });
      let contention: unknown;
      try { await db.transaction((tx) => authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, "nonblocking")); }
      catch (error) { contention = error; }
      expect(isExternalChatWaitAuthorizationContention(contention)).toBe(true);
      await expect(db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '100ms'`);
        await authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, "blocking");
      })).rejects.toThrow();
    } finally { release(); await locker; }
    await db.transaction(async (tx) => {
      await expect(authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, "nonblocking"))
        .resolves.toEqual({ endpointId, conversationId });
    });
  });

  it("does not contend with concurrent shared or FK-reference locks during nonblocking authorization and reviewed-chat attestation", async () => {
    const runContext = {
      source: "chat:slack",
      issueId,
      wakeCommentIds: [commentId],
    };
    await db.insert(heartbeatRuns).values({
      id: binding.runId,
      companyId,
      agentId: binding.agentId,
      issueId,
      status: "running",
      invocationSource: "automation",
      triggerDetail: "system",
      contextSnapshot: runContext,
    });
    await db.update(issues).set({ executionRunId: binding.runId }).where(eq(issues.id, issueId));

    let release!: () => void;
    let acquired!: () => void;
    const acquiredPromise = new Promise<void>((resolve) => { acquired = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const sharedHolder = db.transaction(async (tx) => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("key share");
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, binding.runId)).for("key share");
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, binding.agentId)).for("key share");
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(eq(chatEndpoints.id, endpointId)).for("share");
      await tx.select({ id: chatEndpointResources.id }).from(chatEndpointResources).where(eq(chatEndpointResources.endpointId, endpointId)).for("share");
      await tx.select({ id: chatConversations.id }).from(chatConversations).where(eq(chatConversations.id, conversationId)).for("share");
      await tx.select({ id: chatDeliveries.id }).from(chatDeliveries).where(eq(chatDeliveries.id, deliveryId)).for("share");
      await tx.select({ id: chatMessageLinks.id }).from(chatMessageLinks).where(eq(chatMessageLinks.commentId, commentId)).for("share");
      await tx.select({ id: chatExternalPrincipals.id }).from(chatExternalPrincipals).where(eq(chatExternalPrincipals.id, principalId)).for("share");
      await tx.select({ id: chatIdentityLinks.id }).from(chatIdentityLinks).where(eq(chatIdentityLinks.principalId, principalId)).for("share");
      await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(eq(companyMemberships.principalId, userId)).for("share");
      await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${`chat-identity:${companyId}:${principalId}`}, 0))`);
      acquired();
      await held;
    });
    try {
      await acquiredPromise;
      await db.transaction(async (tx) => {
        await expect(authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, "nonblocking"))
          .resolves.toEqual({ endpointId, conversationId });
      });
      await expect(attestReviewedExternalChatRun({
        db,
        companyId,
        agentId: binding.agentId,
        issueId,
        runId: binding.runId,
        contextSnapshot: { ...runContext },
      })).resolves.toBe(true);
    } finally {
      release();
      await sharedHolder;
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, binding.runId));
    }
  });

  it("still detects contention against uncommitted non-key updates and exclusive identity locks", async () => {
    let releaseUpdate!: () => void;
    let updateAcquired!: () => void;
    const updateReady = new Promise<void>((resolve) => { updateAcquired = resolve; });
    const updateHeld = new Promise<void>((resolve) => { releaseUpdate = resolve; });
    const updater = db.transaction(async (tx) => {
      await tx.update(chatEndpoints).set({ status: "paused" }).where(eq(chatEndpoints.id, endpointId));
      updateAcquired();
      await updateHeld;
      throw new Error("rollback-update");
    }).catch(() => undefined);
    try {
      await updateReady;
      let contention: unknown;
      try {
        await db.transaction((tx) => authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, "nonblocking"));
      } catch (error) {
        contention = error;
      }
      expect(isExternalChatWaitAuthorizationContention(contention)).toBe(true);
    } finally {
      releaseUpdate();
      await updater;
    }

    let releaseIdentity!: () => void;
    let identityAcquired!: () => void;
    const identityReady = new Promise<void>((resolve) => { identityAcquired = resolve; });
    const identityHeld = new Promise<void>((resolve) => { releaseIdentity = resolve; });
    const identityLocker = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`chat-identity:${companyId}:${principalId}`}, 0))`);
      identityAcquired();
      await identityHeld;
    });
    try {
      await identityReady;
      let contention: unknown;
      try {
        await db.transaction((tx) => authorizeChatConversationForBoundRun(tx as unknown as Db, binding, context, "nonblocking"));
      } catch (error) {
        contention = error;
      }
      expect(isExternalChatWaitAuthorizationContention(contention)).toBe(true);
    } finally {
      releaseIdentity();
      await identityLocker;
    }
  });
});
