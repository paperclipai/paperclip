import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  assets,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatMessageLinks,
  chatPublications,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
  issueWorkProducts,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "../../__tests__/helpers/full-database-response-capture.js";

import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import type { StorageService } from "../../storage/types.js";
import { issueService } from "../issues.js";
import { mergeHeartbeatRunResultJson } from "../heartbeat-run-summary.js";
import {
  authorizeChatConversationForBoundRun,
  isBoundChatAuthorizationDenial,
  isChatAttachmentPreDispatchDenial,
  prepareReusedChatAttachment,
  resolveExternalChatResponseWaitAuthorization,
  type ChatAttachmentReuseSource,
} from "./chat-attachment-reuse.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { validateNativeDeliverableEvidence } from "./native-deliverable-feedback.js";

describe("native same-conversation chat attachment reuse", () => {
  it("classifies only known pre-dispatch attachment denial codes", () => {
    expect(isChatAttachmentPreDispatchDenial(new Error("paperclip_runner_chat_attachment_binding_denied"))).toBe(true);
    expect(isChatAttachmentPreDispatchDenial(new Error("paperclip_runner_chat_attachment_source_denied"))).toBe(true);
    expect(isChatAttachmentPreDispatchDenial(new Error("paperclip_runner_chat_attachment_read_not_authorized"))).toBe(true);
    expect(isBoundChatAuthorizationDenial(new Error("paperclip_runner_chat_attachment_source_denied"))).toBe(false);
    expect(isChatAttachmentPreDispatchDenial(new Error("paperclip_runner_tool_binding_not_authorized"))).toBe(false);
    expect(isChatAttachmentPreDispatchDenial(new Error("paperclip_runner_chat_attachment_read_scope_closed"))).toBe(false);
  });
  let temporary: Awaited<
    ReturnType<typeof startEmbeddedPostgresTestDatabase>
  > | null = null;
  let db: ReturnType<typeof createDb>;
  let storage: ReturnType<typeof createStorageService>;

  const companyId = "10000000-0000-4000-8000-000000000101";
  const agentId = "10000000-0000-4000-8000-000000000102";
  const issueId = "10000000-0000-4000-8000-000000000103";
  const runId = "10000000-0000-4000-8000-000000000104";
  const endpointId = "10000000-0000-4000-8000-000000000105";
  const conversationId = "10000000-0000-4000-8000-000000000106";
  const resourceId = "10000000-0000-4000-8000-000000000107";
  const principalId = "10000000-0000-4000-8000-000000000108";
  const userId = "chat-user-1";
  let currentCommentId: string;
  let sourceCommentId: string;
  let sourceAttachmentId: string;
  const sourceBody = Buffer.from(
    "same-conversation historical bytes\n",
    "utf8",
  );

  beforeAll(async () => {
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CHAT_REUSE_TEST_DATABASE_URL");
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("native-chat-reuse-");
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6 });
    const storageRoot = await mkdtemp(
      path.join(tmpdir(), "paperclip-chat-reuse-"),
    );
    await mkdir(storageRoot, { recursive: true });
    storage = createStorageService(createLocalDiskStorageProvider(storageRoot));
    await db.insert(companies).values({
      id: companyId,
      name: "Native chat attachment reuse",
      issuePrefix: "NCR",
      issueCounter: 1,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native chat agent",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "NCR-1",
      title: "Reuse the earlier file",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: {},
    });
    await db
      .update(issues)
      .set({ executionRunId: runId })
      .where(eq(issues.id, issueId));

    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:discord:${endpointId}`,
      name: "Discord reuse",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Discord reuse",
      uid: `chat-discord-${endpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "discord",
      publicId: randomUUID(),
      assignedAgentId: agentId,
      status: "active",
      providerAccountId: "guild-1",
      allowUnlinkedPeople: false,
    });
    await db.insert(chatEndpointResources).values({
      id: resourceId,
      companyId,
      endpointId,
      type: "channel",
      providerResourceId: "channel-1",
      label: "#files",
      availability: "available",
      enabled: true,
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      resourceId,
      issueId,
      externalConversationId: "channel-1",
      externalThreadId: "thread-1",
      externalLabel: "#files thread",
      state: "active",
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "discord",
      providerAccountId: "guild-1",
      externalId: "discord-user-1",
      kind: "user",
    });
    await db.insert(chatIdentityLinks).values({
      companyId,
      endpointId,
      principalId,
      paperclipUserId: userId,
      status: "linked",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });

    const sourceComment = await issueService(db).addComment(
      issueId,
      "The earlier upload",
      { userId },
    );
    sourceCommentId = sourceComment.id;
    const stored = await storage.putFile({
      companyId,
      namespace: `issues/${issueId}`,
      originalFilename: "earlier.txt",
      contentType: "text/plain",
      body: sourceBody,
    });
    const sourceAttachment = await issueService(db).createAttachment({
      issueId,
      issueCommentId: sourceCommentId,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByUserId: userId,
    });
    sourceAttachmentId = sourceAttachment.id;
    const sourceDeliveryId = randomUUID();
    await db.insert(chatDeliveries).values({
      id: sourceDeliveryId,
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: "source-event",
      deduplicationKey: "source-event",
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      attempts: 1,
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId,
      endpointId,
      conversationId,
      deliveryId: sourceDeliveryId,
      commentId: sourceCommentId,
      providerMessageId: "source-message",
      direction: "inbound",
    });

    const currentComment = await issueService(db).addComment(
      issueId,
      "Please send that earlier file again",
      { userId },
    );
    currentCommentId = currentComment.id;
    const currentDeliveryId = randomUUID();
    await db.insert(chatDeliveries).values({
      id: currentDeliveryId,
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: "current-event",
      deduplicationKey: "current-event",
      eventKind: "message",
      normalizedEvent: {},
      state: "processed",
      attempts: 1,
      processedAt: new Date(),
    });
    await db.insert(chatMessageLinks).values({
      companyId,
      endpointId,
      conversationId,
      deliveryId: currentDeliveryId,
      commentId: currentCommentId,
      providerMessageId: "current-message",
      direction: "inbound",
    });
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          source: "chat:discord",
          paperclipHarnessCheckedOut: true,
          wakeCommentIds: [currentCommentId],
          commentId: currentCommentId,
          paperclipWake: {
            reason: "External chat message received",
            externalChatProvider: "discord",
            checkedOutByHarness: true,
            issue: { id: issueId, workMode: "standard" },
            commentIds: [currentCommentId],
          },
        },
      })
      .where(eq(heartbeatRuns.id, runId));
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  function authority() {
    return new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      executionTargetKind: "remote",
      storage,
    });
  }

  it("bounds current authorization reads without loading unrelated chat content", async () => {
    const binding = { companyId, agentId, issueId, runId };
    const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [endpoint] = await db.select().from(chatEndpoints).where(eq(chatEndpoints.id, endpointId));
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, conversationId));
    const [resource] = await db.select().from(chatEndpointResources).where(eq(chatEndpointResources.id, resourceId));
    const deliveries = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, endpointId));
    const bulk = randomBytes(64 * 1024).toString("base64");
    const events: Array<Record<string, unknown>> = [];
    let capture: ReturnType<typeof createFullDatabaseResponseCapture> | undefined;
    try {
      await db.update(chatEndpoints).set({ communicationInstructions: bulk,
        setup: { ...endpoint.setup, unusedContent: bulk } as typeof endpoint.setup,
      }).where(eq(chatEndpoints.id, endpointId));
      await db.update(chatConversations).set({ communicationGuidance: bulk }).where(eq(chatConversations.id, conversationId));
      await db.update(chatEndpointResources).set({ metadata: { ...resource.metadata, unusedContent: bulk } })
        .where(eq(chatEndpointResources.id, resourceId));
      for (const delivery of deliveries) {
        await db.update(chatDeliveries).set({ normalizedEvent: { ...delivery.normalizedEvent, unusedContent: bulk } })
          .where(eq(chatDeliveries.id, delivery.id));
      }
      const now = Date.now();
      capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
      installDatabaseResponseCapture(db, { chatMessageLinks, chatDeliveries, chatConversations, chatEndpoints,
        chatEndpointResources, chatExternalPrincipals, chatIdentityLinks, companyMemberships }, capture);
      for (const lockMode of ["read", "blocking", "nonblocking"] as const) {
        await expect(db.transaction(tx => authorizeChatConversationForBoundRun(tx as unknown as typeof db,
          binding, run.contextSnapshot, lockMode))).resolves.toEqual({ conversationId, endpointId });
      }
      capture.flush();
      expect(Number(events.at(-1)?.responseValueBytes)).toBeLessThan(12_000);
      expect(Number(events.at(-1)?.completedQueries)).toBeGreaterThan(12);
      expect(events.filter(event => event.queryErrors !== undefined).every(event => event.queryErrors === 0)).toBe(true);
      expect((await db.select({ setup: chatEndpoints.setup }).from(chatEndpoints)
        .where(eq(chatEndpoints.id, endpointId)))[0].setup).toEqual({ ...endpoint.setup, unusedContent: bulk });
      expect((await db.select({ normalizedEvent: chatDeliveries.normalizedEvent }).from(chatDeliveries)
        .where(eq(chatDeliveries.id, deliveries[0].id)))[0].normalizedEvent)
        .toEqual({ ...deliveries[0].normalizedEvent, unusedContent: bulk });
    } finally {
      capture?.flush();
      await db.update(chatEndpoints).set({ communicationInstructions: endpoint.communicationInstructions, setup: endpoint.setup })
        .where(eq(chatEndpoints.id, endpointId));
      await db.update(chatConversations).set({ communicationGuidance: conversation.communicationGuidance })
        .where(eq(chatConversations.id, conversationId));
      await db.update(chatEndpointResources).set({ metadata: resource.metadata }).where(eq(chatEndpointResources.id, resourceId));
      for (const delivery of deliveries) {
        await db.update(chatDeliveries).set({ normalizedEvent: delivery.normalizedEvent }).where(eq(chatDeliveries.id, delivery.id));
      }
    }
  });

  it.each([
    { label: "matching numeric generation", generation: 7, fingerprint: "a".repeat(64), allowed: true },
    { label: "string generation", generation: "7", fingerprint: "a".repeat(64), allowed: false },
    { label: "wrong generation", generation: 8, fingerprint: "a".repeat(64), allowed: false },
    { label: "missing generation", generation: undefined, fingerprint: "a".repeat(64), allowed: false },
    { label: "invalid fingerprint", generation: 7, fingerprint: "not-a-fingerprint", allowed: false },
    { label: "numeric fingerprint", generation: 7, fingerprint: 7, allowed: false },
  ])("preserves setup-test authorization for $label", async ({ generation, fingerprint, allowed }) => {
    const [endpoint] = await db.select().from(chatEndpoints).where(eq(chatEndpoints.id, endpointId));
    const deliveries = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, endpointId));
    const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    try {
      const setup = { step: "test" as const, testStartedAt: "2000-01-01T00:00:00.000Z", runtimeGeneration: 7 };
      await db.update(chatEndpoints).set({ status: "verifying", setup }).where(eq(chatEndpoints.id, endpointId));
      for (const delivery of deliveries) {
        await db.update(chatDeliveries).set({
          normalizedEvent: { runtimeContext: { generation, credentialFingerprint: fingerprint } },
          receivedAt: new Date("2000-01-01T00:00:01.000Z"),
          processedAt: new Date("2000-01-01T00:00:02.000Z"),
        })
          .where(eq(chatDeliveries.id, delivery.id));
      }
      const result = db.transaction(tx => authorizeChatConversationForBoundRun(tx as unknown as typeof db,
        { companyId, agentId, issueId, runId }, run.contextSnapshot));
      if (allowed) await expect(result).resolves.toEqual({ conversationId, endpointId });
      else await expect(result).rejects.toThrow("paperclip_runner_chat_attachment_binding_denied");
    } finally {
      await db.update(chatEndpoints).set({ status: endpoint.status, setup: endpoint.setup }).where(eq(chatEndpoints.id, endpointId));
      for (const delivery of deliveries) {
        await db.update(chatDeliveries).set({ normalizedEvent: delivery.normalizedEvent,
          receivedAt: delivery.receivedAt, processedAt: delivery.processedAt,
        }).where(eq(chatDeliveries.id, delivery.id));
      }
    }
  });

  it("authorizes an external-chat response wait only from current durable policy", async () => {
    const binding = { companyId, agentId, issueId, runId };
    const alternateRunId = randomUUID();
    const [run] = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    await db.insert(heartbeatRuns).values({
      id: alternateRunId,
      companyId,
      agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      triggerDetail: "system",
      contextSnapshot: {},
    });
    try {
      await expect(
        resolveExternalChatResponseWaitAuthorization({ db, binding }),
      ).resolves.toBe("authorized");

      await db
        .update(issues)
        .set({ assigneeAgentId: null })
        .where(eq(issues.id, issueId));
      await expect(
        resolveExternalChatResponseWaitAuthorization({ db, binding }),
      ).resolves.toBe("revoked");
      await db
        .update(issues)
        .set({ assigneeAgentId: agentId, executionRunId: alternateRunId })
        .where(eq(issues.id, issueId));
      await expect(
        resolveExternalChatResponseWaitAuthorization({ db, binding }),
      ).resolves.toBe("revoked");
      await db
        .update(issues)
        .set({ executionRunId: runId })
        .where(eq(issues.id, issueId));
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", updatedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));
      await expect(
        resolveExternalChatResponseWaitAuthorization({ db, binding }),
      ).resolves.toBe("revoked");
      await db
        .update(heartbeatRuns)
        .set({ status: "running", updatedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));

      await db
        .update(companyMemberships)
        .set({ status: "suspended", updatedAt: new Date() })
        .where(eq(companyMemberships.principalId, userId));
      await expect(
        resolveExternalChatResponseWaitAuthorization({ db, binding }),
      ).resolves.toBe("revoked");
      await db
        .update(companyMemberships)
        .set({ status: "active", updatedAt: new Date() })
        .where(eq(companyMemberships.principalId, userId));

      const spoofedContext = {
        ...((run?.contextSnapshot as Record<string, unknown> | null) ?? {}),
      };
      delete spoofedContext.paperclipWake;
      await db
        .update(heartbeatRuns)
        .set({
          contextSnapshot: spoofedContext,
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, runId));
      await expect(
        resolveExternalChatResponseWaitAuthorization({ db, binding }),
      ).resolves.toBe("not_applicable");
    } finally {
      await db
        .update(issues)
        .set({ assigneeAgentId: agentId, executionRunId: runId })
        .where(eq(issues.id, issueId));
      await db
        .update(heartbeatRuns)
        .set({
          status: "running",
          contextSnapshot: run?.contextSnapshot ?? {},
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, runId));
      await db
        .update(companyMemberships)
        .set({ status: "active", updatedAt: new Date() })
        .where(eq(companyMemberships.principalId, userId));
      await db
        .delete(heartbeatRuns)
        .where(eq(heartbeatRuns.id, alternateRunId));
    }
  });

  it("lists metadata only and clones exact bytes once into current-run provenance", async () => {
    const runner = authority();
    const listed = await runner.execute({
      tool: "list_chat_attachments",
      callId: "list",
      arguments: { sourceCommentId, limit: 10 },
    });
    expect(listed).toEqual({
      attachments: [
        {
          sourceCommentId,
          attachmentId: sourceAttachmentId,
          filename: "earlier.txt",
          contentType: "text/plain",
          byteSize: sourceBody.length,
          sha256: createHash("sha256").update(sourceBody).digest("hex"),
          createdAt: expect.any(String),
          contentAccess: "metadata_only",
        },
      ],
      nextCursor: null,
      complete: true,
    });
    expect(JSON.stringify(listed)).not.toContain("objectKey");
    expect(JSON.stringify(listed)).not.toContain("/api/attachments/");

    const call = {
      tool: "reuse_chat_attachment",
      callId: "reuse",
      arguments: {
        idempotencyKey: "reuse-earlier-v1",
        sourceCommentId,
        attachmentId: sourceAttachmentId,
        title: "Earlier requested file",
      },
    };
    const first = (await runner.execute(call)) as Record<string, unknown>;
    const replay = await runner.execute({ ...call, callId: "reuse-replay" });
    const duplicate = (await runner.execute({
      ...call,
      callId: "reuse-new-key",
      arguments: { ...call.arguments, idempotencyKey: "reuse-earlier-v2" },
    })) as Record<string, unknown>;
    expect(first).toMatchObject({
      disposition: "applied",
      source: { commentId: sourceCommentId, attachmentId: sourceAttachmentId },
      prepared: {
        attachmentId: expect.any(String),
        workProductId: expect.any(String),
        commentId: expect.any(String),
        filename: "earlier.txt",
        byteSize: sourceBody.length,
        sha256: createHash("sha256").update(sourceBody).digest("hex"),
      },
    });
    expect(replay).toEqual(first);
    expect(duplicate).toMatchObject({
      disposition: "duplicate",
      prepared: (first as { prepared: unknown }).prepared,
    });
    const preparedId = (first as { prepared: { attachmentId: string } })
      .prepared.attachmentId;
    const [preparationComment] = await db.select().from(issueComments)
      .where(eq(issueComments.id, (first as { prepared: { commentId: string } }).prepared.commentId));
    expect(preparationComment.metadata).toMatchObject({ attachmentPreparation: { attachmentId: preparedId } });
    const attachments = await db
      .select({
        id: issueAttachments.id,
        originatingRunId: issueAttachments.originatingRunId,
        objectKey: assets.objectKey,
        sha256: assets.sha256,
      })
      .from(issueAttachments)
      .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
      .where(eq(issueAttachments.issueId, issueId));
    expect(attachments).toHaveLength(2);
    expect(attachments.find((row) => row.id === preparedId)).toMatchObject({
      originatingRunId: runId,
      sha256: createHash("sha256").update(sourceBody).digest("hex"),
    });
    const prepared = attachments.find((row) => row.id === preparedId)!;
    const object = await storage.getObject(companyId, prepared.objectKey);
    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(sourceBody);
    const [workProduct] = await db
      .select()
      .from(issueWorkProducts)
      .where(eq(issueWorkProducts.externalId, preparedId));
    expect(workProduct).toMatchObject({
      createdByRunId: runId,
      metadata: expect.objectContaining({
        contentPath: `/api/attachments/${preparedId}/content`,
        reusedFromAttachmentId: sourceAttachmentId,
        reusedFromCommentId: sourceCommentId,
      }),
    });
    const [run] = await db
      .select({ resultJson: heartbeatRuns.resultJson })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    const receipts = (
      run.resultJson as {
        semanticToolReceipts: Record<
          string,
          {
            operationId: string;
            input: unknown;
            result: unknown;
          }
        >;
      }
    ).semanticToolReceipts;
    expect(receipts["reuse-earlier-v1"]).toMatchObject({
      operationId: "reuse_chat_attachment",
      input: call.arguments,
    });
    expect(receipts["reuse-earlier-v1"]?.result).toEqual(first);
    expect(receipts["reuse-earlier-v2"]?.result).toEqual(duplicate);
    const verifyReceipt = (semanticToolReceipts: unknown) => validateNativeDeliverableEvidence(db, {
      companyId, issueId, runId, objective: "Send me that file again.", semanticToolReceipts,
    }, {
      schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Prepared the requested existing file.",
      completionClaim: { contractRevision: "test", objectiveSatisfied: true, criteria: [], remainingWork: [] },
      evidence: [{ ref: `deliverable:${preparedId}` }], verification: [], attentionRequests: [], artifacts: [],
    });
    await expect(verifyReceipt(receipts)).resolves.toBeUndefined();
    for (const field of ["filename", "byteSize"]) {
      const corrupted = structuredClone(receipts);
      for (const receipt of Object.values(corrupted)) {
        const prepared = (receipt.result as { prepared?: Record<string, unknown> }).prepared;
        if (prepared) prepared[field] = field === "filename" ? "different.txt" : sourceBody.length + 1;
      }
      await expect(verifyReceipt(corrupted)).rejects.toThrow("this run's requested output");
    }
    const legacy = structuredClone(receipts);
    for (const receipt of Object.values(legacy)) {
      const prepared = (receipt.result as { prepared?: Record<string, unknown> }).prepared;
      if (prepared) { delete prepared.filename; delete prepared.byteSize; }
    }
    await expect(verifyReceipt(legacy)).resolves.toBeUndefined();
    const [sourceRow] = await db.select({ attachment: issueAttachments, asset: assets }).from(issueAttachments)
      .innerJoin(assets, eq(assets.id, issueAttachments.assetId)).where(eq(issueAttachments.id, sourceAttachmentId));
    const foreignCompanyId = randomUUID();
    await db.insert(companies).values({ id: foreignCompanyId, name: "Unrelated receipt source" });
    try {
      for (const mutation of ["missing", "filename", "size", "hash", "foreign company"]) {
        if (mutation === "missing") await db.delete(issueAttachments).where(eq(issueAttachments.id, sourceAttachmentId));
        if (mutation === "filename") await db.update(assets).set({ originalFilename: "different.txt" }).where(eq(assets.id, sourceRow.asset.id));
        if (mutation === "size") await db.update(assets).set({ byteSize: sourceBody.length + 1 }).where(eq(assets.id, sourceRow.asset.id));
        if (mutation === "hash") await db.update(assets).set({ sha256: "0".repeat(64) }).where(eq(assets.id, sourceRow.asset.id));
        if (mutation === "foreign company") await db.update(issueAttachments).set({ companyId: foreignCompanyId }).where(eq(issueAttachments.id, sourceAttachmentId));
        try {
          await expect(verifyReceipt(legacy)).rejects.toThrow("this run's requested output");
          // New receipts preserve the verified tuple even after the source is removed.
          await expect(verifyReceipt(receipts)).resolves.toBeUndefined();
        } finally {
          if (mutation === "missing") await db.insert(issueAttachments).values(sourceRow.attachment);
          else await db.update(issueAttachments).set({ companyId }).where(eq(issueAttachments.id, sourceAttachmentId));
          await db.update(assets).set({ originalFilename: sourceRow.asset.originalFilename,
            byteSize: sourceRow.asset.byteSize, sha256: sourceRow.asset.sha256 }).where(eq(assets.id, sourceRow.asset.id));
        }
      }
    } finally {
      await db.delete(companies).where(eq(companies.id, foreignCompanyId));
    }
    const completedResult = mergeHeartbeatRunResultJson(
      {
        ...(run.resultJson ?? {}),
        nativeResult: {
          schema: "paperclip.run_result.v1",
          summary: "Prepared the earlier file again.",
        },
      },
      "Prepared the earlier file again.",
    );
    await db
      .update(heartbeatRuns)
      .set({ resultJson: completedResult })
      .where(eq(heartbeatRuns.id, runId));
    const persistedCompletion = (
      await db
        .select({ resultJson: heartbeatRuns.resultJson })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
    )[0]?.resultJson as {
      semanticToolReceipts: typeof receipts;
      nativeResult: { summary: string };
    };
    expect(persistedCompletion.semanticToolReceipts).toEqual(receipts);
    expect(persistedCompletion.nativeResult.summary).toBe(
      "Prepared the earlier file again.",
    );
    const reuseActivity = (
      await db.select().from(activityLog).where(eq(activityLog.runId, runId))
    ).find(
      (row) => row.details?.source === "paperclip_runner_chat_attachment_reuse",
    );
    expect(reuseActivity?.details).toMatchObject({
      sourceAttachmentId,
      sourceCommentId,
      attachmentId: preparedId,
    });
  });

  it("bounds a stalled storage write and removes the late object without creating rows", async () => {
    const [source] = await db
      .select({
        sourceCommentId: issueAttachments.issueCommentId,
        attachmentId: issueAttachments.id,
        filename: assets.originalFilename,
        contentType: assets.contentType,
        byteSize: assets.byteSize,
        sha256: assets.sha256,
        objectKey: assets.objectKey,
        createdAt: issueAttachments.createdAt,
      })
      .from(issueAttachments)
      .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
      .where(eq(issueAttachments.id, sourceAttachmentId));
    if (!source?.sourceCommentId || !source.filename) {
      throw new Error("source fixture missing");
    }
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let resolveDeleted!: (objectKey: string) => void;
    const deleted = new Promise<string>((resolve) => {
      resolveDeleted = resolve;
    });
    const delayedStorage: StorageService = {
      ...storage,
      putFile: async (input) => {
        const stored = await storage.putFile(input);
        await writeGate;
        return stored;
      },
      deleteObject: async (targetCompanyId, objectKey) => {
        await storage.deleteObject(targetCompanyId, objectKey);
        resolveDeleted(objectKey);
      },
    };
    const before = await db
      .select({ id: issueAttachments.id })
      .from(issueAttachments)
      .where(eq(issueAttachments.issueId, issueId));
    await expect(
      prepareReusedChatAttachment({
        db,
        binding: { companyId, issueId, runId, agentId },
        source: source as ChatAttachmentReuseSource,
        title: "Must time out",
        storage: delayedStorage,
        storageTimeoutMs: 20,
      }),
    ).rejects.toThrow(
      "paperclip_runner_chat_attachment_storage_write_timed_out",
    );
    releaseWrite();
    const deletedObjectKey = await Promise.race([
      deleted,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("late object was not removed")), 500),
      ),
    ]);
    expect((await storage.headObject(companyId, deletedObjectKey)).exists).toBe(
      false,
    );
    expect(
      await db
        .select({ id: issueAttachments.id })
        .from(issueAttachments)
        .where(eq(issueAttachments.issueId, issueId)),
    ).toEqual(before);
  });

  it("pages a stable deduplicated attachment history with equal timestamps", async () => {
    const equalCreatedAt = new Date("2026-09-07T18:00:00.000Z");
    const newAttachmentIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const comment = await issueService(db).addComment(
        issueId,
        `Historical upload ${index}`,
        { userId },
      );
      const body = Buffer.from(`historical-${index}\n`, "utf8");
      const stored = await storage.putFile({
        companyId,
        namespace: `issues/${issueId}`,
        originalFilename: `historical-${index}.txt`,
        contentType: "text/plain",
        body,
      });
      const attachment = await issueService(db).createAttachment({
        issueId,
        issueCommentId: comment.id,
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByUserId: userId,
      });
      newAttachmentIds.push(attachment.id);
      await db
        .update(issueAttachments)
        .set({ createdAt: equalCreatedAt })
        .where(eq(issueAttachments.id, attachment.id));
      const deliveryId = randomUUID();
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId,
        endpointId,
        conversationId,
        principalId,
        providerEventId: `historical-event-${index}`,
        deduplicationKey: `historical-event-${index}`,
        eventKind: "message",
        normalizedEvent: {},
        state: "processed",
        attempts: 1,
        processedAt: new Date(),
      });
      await db.insert(chatMessageLinks).values({
        companyId,
        endpointId,
        conversationId,
        deliveryId,
        commentId: comment.id,
        providerMessageId: `historical-message-${index}`,
        direction: "inbound",
      });
    }
    const [publicationCommentA, publicationCommentB] = await Promise.all([
      issueService(db).addComment(issueId, "Published file A", { userId }),
      issueService(db).addComment(issueId, "Published file B", { userId }),
    ]);
    for (const [index, comment] of [
      publicationCommentA,
      publicationCommentB,
    ].entries()) {
      await db.insert(chatPublications).values({
        companyId,
        endpointId,
        conversationId,
        issueId,
        commentId: comment.id,
        idempotencyKey: `published-duplicate-${index}`,
        payload: {
          text: "Shared the earlier file.",
          attachmentIds: [sourceAttachmentId],
        },
        state: "published",
        providerMessageId: `published-message-${index}`,
        publishedAt: new Date(),
      });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let pageNumber = 0; pageNumber < 4; pageNumber += 1) {
      const page = (await authority().execute({
        tool: "list_chat_attachments",
        callId: `page-${pageNumber}`,
        arguments: { limit: 2, cursor },
      })) as {
        attachments: Array<{ attachmentId: string }>;
        nextCursor: string | null;
        complete: boolean;
      };
      seen.push(
        ...page.attachments.map((attachment) => attachment.attachmentId),
      );
      cursor = page.nextCursor;
      if (page.complete) break;
    }
    expect(new Set(seen)).toEqual(
      new Set([sourceAttachmentId, ...newAttachmentIds]),
    );
    expect(seen).toHaveLength(4);
    const invalidCursor = Buffer.from(
      JSON.stringify({
        schema: "paperclip.chat-attachment-list-cursor.v1",
        conversationId,
        sourceCommentId: null,
        createdAt: equalCreatedAt.toISOString(),
        attachmentId: "not-a-uuid",
        sourceCommentIdTieBreak: "also-not-a-uuid",
      }),
      "utf8",
    ).toString("base64url");
    await expect(
      authority().execute({
        tool: "list_chat_attachments",
        callId: "malformed-cursor",
        arguments: { cursor: invalidCursor },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_cursor_invalid");
  });

  it("keeps an older confirmed lineage when a newer publication was deleted", async () => {
    const stored = await storage.putFile({
      companyId,
      namespace: `issues/${issueId}`,
      originalFilename: "published-twice.txt",
      contentType: "text/plain",
      body: Buffer.from("published twice\n", "utf8"),
    });
    const parent = await issueService(db).addComment(
      issueId,
      "Internal preparation parent",
      { userId },
    );
    const attachment = await issueService(db).createAttachment({
      issueId,
      issueCommentId: parent.id,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByUserId: userId,
    });
    const olderCommentId = "20000000-0000-4000-8000-000000000111";
    const newerCommentId = "20000000-0000-4000-8000-000000000222";
    await db.insert(issueComments).values([
      {
        id: olderCommentId,
        companyId,
        issueId,
        authorType: "user",
        authorUserId: userId,
        body: "First confirmed publication",
      },
      {
        id: newerCommentId,
        companyId,
        issueId,
        authorType: "user",
        authorUserId: userId,
        body: "Later deleted publication",
      },
    ]);
    await db.insert(chatPublications).values([
      {
        companyId,
        endpointId,
        conversationId,
        issueId,
        commentId: olderCommentId,
        idempotencyKey: "confirmed-published-older",
        payload: { text: "First send", attachmentIds: [attachment.id] },
        state: "published",
        providerMessageId: "confirmed-older",
        publishedAt: new Date("2026-09-07T18:01:00.000Z"),
      },
      {
        companyId,
        endpointId,
        conversationId,
        issueId,
        commentId: newerCommentId,
        idempotencyKey: "confirmed-published-newer",
        payload: { text: "Second send", attachmentIds: [attachment.id] },
        state: "published",
        providerMessageId: "confirmed-newer",
        publishedAt: new Date("2026-09-07T18:02:00.000Z"),
      },
    ]);
    await db.insert(chatDeliveries).values({
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: "delete-newer-publication",
      deduplicationKey: "delete-newer-publication",
      eventKind: "message_deleted",
      normalizedEvent: {
        message: { providerMessageId: "confirmed-newer" },
      },
      state: "processed",
      attempts: 1,
      processedAt: new Date(),
    });

    const page = (await authority().execute({
      tool: "list_chat_attachments",
      callId: "multi-lineage-list",
      arguments: { limit: 50 },
    })) as {
      attachments: Array<{ attachmentId: string; sourceCommentId: string }>;
    };
    expect(
      page.attachments.find(
        (candidate) => candidate.attachmentId === attachment.id,
      ),
    ).toMatchObject({ sourceCommentId: olderCommentId });
    await expect(
      authority().execute({
        tool: "reuse_chat_attachment",
        callId: "deleted-newer-lineage",
        arguments: {
          idempotencyKey: "deleted-newer-lineage",
          sourceCommentId: newerCommentId,
          attachmentId: attachment.id,
          title: "Deleted newer copy",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");
    await expect(
      authority().execute({
        tool: "reuse_chat_attachment",
        callId: "confirmed-older-lineage",
        arguments: {
          idempotencyKey: "confirmed-older-lineage",
          sourceCommentId: olderCommentId,
          attachmentId: attachment.id,
          title: "Still confirmed older copy",
        },
      }),
    ).resolves.toMatchObject({ disposition: "applied" });

    const unconfirmedStored = await storage.putFile({
      companyId,
      namespace: `issues/${issueId}`,
      originalFilename: "unconfirmed.txt",
      contentType: "text/plain",
      body: Buffer.from("never confirmed\n", "utf8"),
    });
    const unconfirmedParent = await issueService(db).addComment(
      issueId,
      "Unconfirmed preparation parent",
      { userId },
    );
    const unconfirmedAttachment = await issueService(db).createAttachment({
      issueId,
      issueCommentId: unconfirmedParent.id,
      provider: unconfirmedStored.provider,
      objectKey: unconfirmedStored.objectKey,
      contentType: unconfirmedStored.contentType,
      byteSize: unconfirmedStored.byteSize,
      sha256: unconfirmedStored.sha256,
      originalFilename: unconfirmedStored.originalFilename,
      createdByUserId: userId,
    });
    const unconfirmedComment = await issueService(db).addComment(
      issueId,
      "Publication row without provider confirmation",
      { userId },
    );
    await db.insert(chatPublications).values({
      companyId,
      endpointId,
      conversationId,
      issueId,
      commentId: unconfirmedComment.id,
      idempotencyKey: "unconfirmed-publication",
      payload: {
        text: "Not actually sent",
        attachmentIds: [unconfirmedAttachment.id],
      },
      state: "published",
      providerMessageId: null,
      publishedAt: null,
    });
    expect(
      await authority().execute({
        tool: "list_chat_attachments",
        callId: "unconfirmed-list",
        arguments: { sourceCommentId: unconfirmedComment.id },
      }),
    ).toEqual({ attachments: [], nextCursor: null, complete: true });
    await expect(
      authority().execute({
        tool: "reuse_chat_attachment",
        callId: "unconfirmed-reuse",
        arguments: {
          idempotencyKey: "unconfirmed-reuse",
          sourceCommentId: unconfirmedComment.id,
          attachmentId: unconfirmedAttachment.id,
          title: "Must remain internal",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");
  });

  it("rejects forged source pairs, stale reach, and deleted historical sources", async () => {
    const runner = authority();
    const stored = await storage.putFile({
      companyId,
      namespace: `issues/${issueId}`,
      originalFilename: "internal-only.txt",
      contentType: "text/plain",
      body: Buffer.from("internal only"),
    });
    const internalComment = await issueService(db).addComment(
      issueId,
      "Internal-only file",
      { userId: "internal-user" },
    );
    const internal = await issueService(db).createAttachment({
      issueId,
      issueCommentId: internalComment.id,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByUserId: "internal-user",
    });
    await expect(
      runner.execute({
        tool: "reuse_chat_attachment",
        callId: "forged-pair",
        arguments: {
          idempotencyKey: "forged-pair",
          sourceCommentId,
          attachmentId: internal.id,
          title: "Must not escape",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");

    await db
      .update(issues)
      .set({ assigneeAgentId: null })
      .where(eq(issues.id, issueId));
    await expect(
      runner.execute({
        tool: "list_chat_attachments",
        callId: "reassigned-list",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
    await db
      .update(issues)
      .set({ assigneeAgentId: agentId })
      .where(eq(issues.id, issueId));

    await db
      .update(chatEndpoints)
      .set({ status: "paused" })
      .where(eq(chatEndpoints.id, endpointId));
    await expect(
      runner.execute({
        tool: "list_chat_attachments",
        callId: "paused-endpoint-list",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_binding_denied");
    await db
      .update(chatEndpoints)
      .set({ status: "active" })
      .where(eq(chatEndpoints.id, endpointId));

    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, userId));
    await expect(
      runner.execute({
        tool: "reuse_chat_attachment",
        callId: "revoked-principal-replay",
        arguments: {
          idempotencyKey: "reuse-earlier-v1",
          sourceCommentId,
          attachmentId: sourceAttachmentId,
          title: "Earlier requested file",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_principal_denied");
    await db
      .update(companyMemberships)
      .set({ status: "active" })
      .where(eq(companyMemberships.principalId, userId));

    await db
      .update(issues)
      .set({ workMode: "ask" })
      .where(eq(issues.id, issueId));
    await expect(
      runner.execute({
        tool: "reuse_chat_attachment",
        callId: "ask-mode-reuse",
        arguments: {
          idempotencyKey: "ask-mode-reuse",
          sourceCommentId,
          attachmentId: sourceAttachmentId,
          title: "Earlier requested file",
        },
      }),
    ).rejects.toThrow("paperclip_runner_tool_mode_denied");
    await db
      .update(issues)
      .set({ workMode: "standard" })
      .where(eq(issues.id, issueId));

    await db
      .update(chatEndpointResources)
      .set({ enabled: false })
      .where(eq(chatEndpointResources.id, resourceId));
    await expect(
      runner.execute({
        tool: "list_chat_attachments",
        callId: "disabled-reach",
        arguments: {},
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_destination_denied");
    await db
      .update(chatEndpointResources)
      .set({ enabled: true })
      .where(eq(chatEndpointResources.id, resourceId));

    await db
      .update(issueComments)
      .set({ deletedAt: new Date() })
      .where(eq(issueComments.id, sourceCommentId));
    await expect(
      runner.execute({
        tool: "reuse_chat_attachment",
        callId: "deleted-source-replay",
        arguments: {
          idempotencyKey: "reuse-earlier-v1",
          sourceCommentId,
          attachmentId: sourceAttachmentId,
          title: "Earlier requested file",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");
    expect(
      await runner.execute({
        tool: "list_chat_attachments",
        callId: "deleted-source-list",
        arguments: { sourceCommentId },
      }),
    ).toEqual({ attachments: [], nextCursor: null, complete: true });

    await db
      .update(issueComments)
      .set({ deletedAt: null })
      .where(eq(issueComments.id, sourceCommentId));
    await db.insert(chatDeliveries).values({
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: "source-edit-event",
      deduplicationKey: "source-edit-event",
      eventKind: "message_updated",
      normalizedEvent: {
        message: { targetProviderEventId: "source-event" },
      },
      state: "processed",
      attempts: 1,
      processedAt: new Date(),
    });
    await expect(
      runner.execute({
        tool: "reuse_chat_attachment",
        callId: "edited-source-replay",
        arguments: {
          idempotencyKey: "reuse-earlier-v1",
          sourceCommentId,
          attachmentId: sourceAttachmentId,
          title: "Earlier requested file",
        },
      }),
    ).rejects.toThrow("paperclip_runner_chat_attachment_source_denied");
  });
});
