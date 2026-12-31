import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatMessageLinks,
  chatPublications,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { seedBoundChatAuthorization } from "../__tests__/helpers/bound-chat-authorization.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { readChatControlRecoveryStop } from "./chat-control-recovery-stop.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("readChatControlRecoveryStop corrupted native ancestor handling", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("chat-control-recovery-stop-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedBase() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueAId = randomUUID();
    const issueBId = randomUUID();
    const suffix = companyId.slice(0, 6).toUpperCase();

    await db.insert(companies).values({
      id: companyId,
      name: `Recovery Stop Co ${suffix}`,
      issuePrefix: `R${suffix}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Recovery Agent",
      role: "engineer",
      adapterType: "process",
      status: "idle",
    });
    await db.insert(issues).values([
      {
        id: issueAId,
        companyId,
        title: "Primary Issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: `R${suffix}-1`,
      },
      {
        id: issueBId,
        companyId,
        title: "Other Issue",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        issueNumber: 2,
        identifier: `R${suffix}-2`,
      },
    ]);
    return { companyId, agentId, issueAId, issueBId };
  }

  it("returns clear when a historical ancestor has authoritative nativeIssueId matching scope despite mismatched contextSnapshot.issueId", async () => {
    const { companyId, agentId, issueAId, issueBId } = await seedBase();
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    const ancestorWakeId = randomUUID();
    const ancestorRunId = randomUUID();
    const queuedWakeId = randomUUID();
    const queuedRunId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: ancestorWakeId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: issueAId },
      status: "completed",
      requestedByActorType: "user",
      requestedByActorId: "user-1",
      runId: ancestorRunId,
      requestedAt: t0,
    });
    await db.insert(heartbeatRuns).values({
      id: ancestorRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      wakeupRequestId: ancestorWakeId,
      nativeIssueId: issueAId,
      contextSnapshot: { issueId: issueBId, taskId: issueBId },
      createdAt: t0,
      updatedAt: t0,
      finishedAt: t0,
    });

    await db.insert(agentWakeupRequests).values({
      id: queuedWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: issueAId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId: queuedRunId,
      requestedAt: t1,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeId,
      nativeIssueId: null,
      contextSnapshot: {
        issueId: issueAId,
        taskId: issueAId,
        wakeReason: "issue_continuation_needed",
      },
      createdAt: t1,
      updatedAt: t1,
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId,
      issueId: issueAId,
      agentId,
      sourceRunId: queuedRunId,
    });
    expect(result).toEqual({ kind: "clear" });
  });

  it("still returns stopped when a corrupted historical native ancestor belongs to a closed chat conversation", async () => {
    const f = await seedBoundChatAuthorization(db, { issuePrefix: "RCS" });
    const t0 = new Date(Date.now() - 180_000);
    const t1 = new Date(Date.now() - 120_000);
    const t2 = new Date(Date.now() - 60_000);
    const ancestorWakeId = randomUUID();
    const ancestorRunId = randomUUID();
    const controlDeliveryId = randomUUID();
    const publicationId = randomUUID();
    const queuedWakeId = randomUUID();
    const queuedRunId = randomUUID();

    const [conversation] = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.id, f.conversationId));

    await db.insert(chatDeliveries).values({
      id: controlDeliveryId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      principalId: f.principalId,
      providerEventId: `control-event-${controlDeliveryId}`,
      deduplicationKey: `control-event-${controlDeliveryId}`,
      eventKind: "message",
      normalizedEvent: {
        providerEventId: `control-event-${controlDeliveryId}`,
        kind: "message",
        runtimeContext: {
          generation: 1,
          credentialFingerprint: "fixture-fingerprint",
        },
        conversation: {
          externalConversationId: conversation!.externalConversationId,
          externalThreadId: conversation!.externalThreadId,
        },
        message: {
          providerMessageId: `control-event-${controlDeliveryId}`,
          text: "/close",
        },
      },
      state: "processed",
      receivedAt: t1,
      processedAt: t1,
      createdAt: t1,
      updatedAt: t1,
    });

    await db.insert(agentWakeupRequests).values({
      id: ancestorWakeId,
      companyId: f.companyId,
      agentId: f.agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "External chat message received",
      payload: { issueId: f.issueId, commentId: f.commentId },
      status: "claimed",
      requestedByActorType: "user",
      requestedByActorId: f.userId,
      runId: ancestorRunId,
      requestedAt: t0,
      createdAt: t0,
      updatedAt: t0,
    });
    await db.insert(chatActions).values([
      {
        id: ancestorWakeId,
        companyId: f.companyId,
        endpointId: f.endpointId,
        conversationId: f.conversationId,
        deliveryId: f.deliveryId,
        principalId: f.principalId,
        kind: "inbound_wakeup",
        providerActionId: `inbound_wakeup:${f.deliveryId}`,
        status: "processed",
        payload: {
          version: 1,
          issueId: f.issueId,
          agentId: f.agentId,
          commentId: f.commentId,
          sessionGeneration: 1,
          requestedByActorType: "user",
          requestedByActorId: f.userId,
        },
        createdAt: t0,
        updatedAt: t0,
      },
      {
        companyId: f.companyId,
        endpointId: f.endpointId,
        conversationId: f.conversationId,
        principalId: f.principalId,
        kind: "task_control_authorization",
        providerActionId: `task-control-authorization:${publicationId}`,
        status: "processed",
        payload: { publicationId },
        result: { code: "task_control_authorized_and_sent" },
        createdAt: t1,
        updatedAt: t1,
      },
    ]);
    await db.insert(chatPublications).values({
      id: publicationId,
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      issueId: f.issueId,
      idempotencyKey: `control:close:${controlDeliveryId}`,
      payload: { text: "Conversation closed." },
      state: "published",
      providerMessageId: "confirmed-close-receipt",
      attempts: 1,
      publishedAt: t1,
      createdAt: t1,
      updatedAt: t1,
    });
    await db.insert(chatMessageLinks).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      conversationId: f.conversationId,
      publicationId,
      providerMessageId: "confirmed-close-receipt",
      direction: "outbound",
      createdAt: t1,
    });
    await db.insert(heartbeatRuns).values({
      id: ancestorRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      wakeupRequestId: ancestorWakeId,
      nativeIssueId: f.issueId,
      // Historically corrupted mutable snapshot pointing at another issue.
      contextSnapshot: { issueId: f.otherIssueId, taskId: f.otherIssueId },
      createdAt: t0,
      updatedAt: t0,
      finishedAt: t0,
    });

    await db.insert(agentWakeupRequests).values({
      id: queuedWakeId,
      companyId: f.companyId,
      agentId: f.agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: f.issueId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId: queuedRunId,
      requestedAt: t2,
      createdAt: t2,
      updatedAt: t2,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeId,
      nativeIssueId: null,
      contextSnapshot: {
        issueId: f.issueId,
        taskId: f.issueId,
        wakeReason: "issue_continuation_needed",
      },
      createdAt: t2,
      updatedAt: t2,
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId: f.companyId,
      issueId: f.issueId,
      agentId: f.agentId,
      sourceRunId: queuedRunId,
    });
    expect(result).toEqual({
      kind: "stopped",
      sourceRunId: ancestorRunId,
      conversationId: f.conversationId,
      publicationId,
    });
  });

  it("still returns unresolved when the claimed run itself (depth 0) has a mismatched contextSnapshot.issueId", async () => {
    const { companyId, agentId, issueAId, issueBId } = await seedBase();
    const wakeId = randomUUID();
    const runId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: issueAId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: wakeId,
      nativeIssueId: issueAId,
      contextSnapshot: { issueId: issueBId, taskId: issueBId },
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId,
      issueId: issueAId,
      agentId,
      sourceRunId: runId,
    });
    expect(result).toEqual({ kind: "unresolved" });
  });

  it("still returns unresolved when a historical ancestor has a different nativeIssueId", async () => {
    const { companyId, agentId, issueAId, issueBId } = await seedBase();
    const t0 = new Date(Date.now() - 120_000);
    const t1 = new Date(Date.now() - 60_000);
    const ancestorRunId = randomUUID();
    const queuedWakeId = randomUUID();
    const queuedRunId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: ancestorRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      nativeIssueId: issueBId,
      contextSnapshot: { issueId: issueAId, taskId: issueAId },
      createdAt: t0,
      updatedAt: t0,
      finishedAt: t0,
    });
    await db.insert(agentWakeupRequests).values({
      id: queuedWakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      payload: { issueId: issueAId },
      status: "queued",
      requestedByActorType: "system",
      requestedByActorId: null,
      runId: queuedRunId,
      requestedAt: t1,
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId: queuedWakeId,
      retryOfRunId: ancestorRunId,
      contextSnapshot: { issueId: issueAId, taskId: issueAId },
      createdAt: t1,
      updatedAt: t1,
    });

    const result = await readChatControlRecoveryStop(db, {
      companyId,
      issueId: issueAId,
      agentId,
      sourceRunId: queuedRunId,
    });
    expect(result).toEqual({ kind: "unresolved" });
  });
});
