import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";

import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import type { StorageService } from "../../storage/types.js";
import { issueService } from "../issues.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForGateEntry(
  entered: Promise<void>,
  execPromise: Promise<unknown>,
  label: string,
): Promise<void> {
  await Promise.race([
    entered,
    execPromise.then(() => {
      throw new Error(`Execution completed before entering ${label} gate`);
    }),
  ]);
}

describe("native runner storage I/O stays outside FOR UPDATE transactions", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let baseStorage: StorageService;
  let workspaceRoot: string;

  const companyId = "20000000-0000-4000-8000-000000000101";
  const agentId = "20000000-0000-4000-8000-000000000102";
  const issueId = "20000000-0000-4000-8000-000000000103";
  const runId = "20000000-0000-4000-8000-000000000104";
  const endpointId = "20000000-0000-4000-8000-000000000105";
  const conversationId = "20000000-0000-4000-8000-000000000106";
  const resourceId = "20000000-0000-4000-8000-000000000107";
  const principalId = "20000000-0000-4000-8000-000000000108";
  const userId = "storage-out-of-tx-user";

  let sourceCommentId1: string;
  let sourceAttachmentId1: string;
  let sourceCommentId2: string;
  let sourceAttachmentId2: string;

  async function assertRunRowUnlocked(): Promise<void> {
    // Mirrors appendRunEventBatch locking and updating heartbeat_runs on a
    // separate connection while storage I/O is in flight.
    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .for("no key update", { noWait: true });
      expect(locked?.id).toBe(runId);
      await tx.execute(
        sql`update heartbeat_runs set next_event_seq = next_event_seq + 1 where id = ${runId}`,
      );
    });
  }

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("runner-s3-out-of-tx-");
    db = createDb(temporary.connectionString, { maxConnections: 6 });

    const rootDir = await mkdtemp(path.join(tmpdir(), "paperclip-s3-out-of-tx-"));
    const storageRoot = path.join(rootDir, "storage");
    workspaceRoot = path.join(rootDir, "workspace");
    await mkdir(storageRoot, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    baseStorage = createStorageService(createLocalDiskStorageProvider(storageRoot));

    await db.insert(companies).values({
      id: companyId,
      name: "Storage Out Of Tx Co",
      issuePrefix: "SOT",
      issueCounter: 1,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Storage Out Of Tx Agent",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      runtimeConfig: {},
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: "SOT-1",
      title: "Deliver and reuse files without holding run row locks",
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

    // Set up external chat conversation + two historical attachments for reuse_chat_attachment tests.
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:discord:${endpointId}`,
      name: "Discord S3 Out Of Tx",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Discord S3 Out Of Tx",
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
      providerAccountId: "guild-sot",
      allowUnlinkedPeople: false,
    });
    await db.insert(chatEndpointResources).values({
      id: resourceId,
      companyId,
      endpointId,
      type: "channel",
      providerResourceId: "channel-sot",
      label: "#sot-files",
      availability: "available",
      enabled: true,
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      resourceId,
      issueId,
      externalConversationId: "channel-sot",
      externalThreadId: "thread-sot",
      externalLabel: "#sot-files thread",
      state: "active",
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "discord",
      providerAccountId: "guild-sot",
      externalId: "discord-user-sot",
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

    async function seedChatAttachment(filename: string, content: string, eventId: string) {
      const comment = await issueService(db).addComment(issueId, `Upload ${filename}`, { userId });
      const body = Buffer.from(content, "utf8");
      const stored = await baseStorage.putFile({
        companyId,
        namespace: `issues/${issueId}`,
        originalFilename: filename,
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
      const deliveryId = randomUUID();
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId,
        endpointId,
        conversationId,
        principalId,
        providerEventId: eventId,
        deduplicationKey: eventId,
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
        providerMessageId: eventId,
        direction: "inbound",
      });
      return { commentId: comment.id, attachmentId: attachment.id };
    }

    const first = await seedChatAttachment("source-1.txt", "first chat source bytes\n", "evt-1");
    sourceCommentId1 = first.commentId;
    sourceAttachmentId1 = first.attachmentId;

    const second = await seedChatAttachment("source-2.txt", "second chat source bytes\n", "evt-2");
    sourceCommentId2 = second.commentId;
    sourceAttachmentId2 = second.attachmentId;

    const currentComment = await issueService(db).addComment(issueId, "Please resend those files", { userId });
    const currentDeliveryId = randomUUID();
    await db.insert(chatDeliveries).values({
      id: currentDeliveryId,
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: "evt-current",
      deduplicationKey: "evt-current",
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
      commentId: currentComment.id,
      providerMessageId: "evt-current",
      direction: "inbound",
    });

    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          source: "chat:discord",
          paperclipHarnessCheckedOut: true,
          wakeCommentIds: [currentComment.id],
          commentId: currentComment.id,
          paperclipWake: {
            reason: "External chat message received",
            externalChatProvider: "discord",
            checkedOutByHarness: true,
            issue: { id: issueId, workMode: "standard" },
            commentIds: [currentComment.id],
          },
        },
      })
      .where(eq(heartbeatRuns.id, runId));
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  function makeAuthority(storage: StorageService) {
    return new PaperclipRunnerToolAuthority(db, {
      companyId,
      issueId,
      runId,
      agentId,
      workspaceRoot,
      executionTargetKind: "local",
      storage,
    });
  }

  it("register_deliverable does not hold heartbeat_runs row lock during storage.putFile and skips S3 on replay", async () => {
    const body = Buffer.from("deliverable report payload\n", "utf8");
    const sha256 = createHash("sha256").update(body).digest("hex");
    await writeFile(path.join(workspaceRoot, "report.txt"), body);

    const putEntered = deferred<void>();
    const putRelease = deferred<void>();
    let putCalls = 0;

    const storage: StorageService = {
      ...baseStorage,
      putFile: async (input) => {
        putCalls += 1;
        putEntered.resolve();
        await putRelease.promise;
        return baseStorage.putFile(input);
      },
    };

    const authority = makeAuthority(storage);
    const args = {
      idempotencyKey: "deliv-lock-free-1",
      filename: "report.txt",
      contentType: "text/plain",
      byteSize: body.length,
      sha256,
      contentRef: "report.txt",
      title: "Lock-free report",
    };

    const execPromise = authority.execute({
      tool: "register_deliverable",
      callId: "call-deliv-1",
      arguments: args,
    });

    let firstResult: { disposition: string; attachmentId: string };
    try {
      await waitForGateEntry(putEntered.promise, execPromise, "register_deliverable putFile");
      // While storage.putFile is blocked, heartbeat_runs MUST NOT be locked.
      await assertRunRowUnlocked();
    } finally {
      putRelease.resolve();
      await execPromise.catch(() => undefined);
    }

    firstResult = (await execPromise) as { disposition: string; attachmentId: string };
    expect(firstResult.disposition).toBe("applied");
    expect(putCalls).toBe(1);

    // Idempotent replay MUST NOT re-upload to S3.
    const replayResult = (await authority.execute({
      tool: "register_deliverable",
      callId: "call-deliv-1-replay",
      arguments: args,
    })) as { disposition: string; attachmentId: string };
    expect(replayResult.attachmentId).toBe(firstResult.attachmentId);
    expect(putCalls).toBe(1);
  });

  it("register_deliverable cleans up staged S3 object on transaction failure and on concurrent receipt race", async () => {
    // 1. Transaction failure cleanup (run transitions to failed while putFile is in flight)
    const bodyFail = Buffer.from("fail cleanup payload\n", "utf8");
    const shaFail = createHash("sha256").update(bodyFail).digest("hex");
    await writeFile(path.join(workspaceRoot, "fail-cleanup.txt"), bodyFail);

    const putEnteredFail = deferred<void>();
    const putReleaseFail = deferred<void>();
    let uploadedKeyFail: string | null = null;
    const deletedKeys: string[] = [];

    const storageFail: StorageService = {
      ...baseStorage,
      putFile: async (input) => {
        putEnteredFail.resolve();
        await putReleaseFail.promise;
        const stored = await baseStorage.putFile(input);
        uploadedKeyFail = stored.objectKey;
        return stored;
      },
      deleteObject: async (targetCompanyId, objectKey) => {
        deletedKeys.push(objectKey);
        return baseStorage.deleteObject(targetCompanyId, objectKey);
      },
    };

    const authorityFail = makeAuthority(storageFail);
    const failPromise = authorityFail.execute({
      tool: "register_deliverable",
      callId: "call-deliv-fail",
      arguments: {
        idempotencyKey: "deliv-fail-cleanup",
        filename: "fail-cleanup.txt",
        contentType: "text/plain",
        byteSize: bodyFail.length,
        sha256: shaFail,
        contentRef: "fail-cleanup.txt",
        title: "Fail cleanup",
      },
    });

    try {
      try {
        await waitForGateEntry(putEnteredFail.promise, failPromise, "register_deliverable fail putFile");
        await db
          .update(heartbeatRuns)
          .set({ status: "failed" })
          .where(eq(heartbeatRuns.id, runId));
      } finally {
        putReleaseFail.resolve();
        await failPromise.catch(() => undefined);
      }

      await expect(failPromise).rejects.toThrow("paperclip_runner_tool_binding_not_authorized");
      expect(uploadedKeyFail).toBeTruthy();
      expect(deletedKeys).toContain(uploadedKeyFail);
      expect((await baseStorage.headObject(companyId, uploadedKeyFail!)).exists).toBe(false);
    } finally {
      await db
        .update(heartbeatRuns)
        .set({ status: "running" })
        .where(eq(heartbeatRuns.id, runId));
    }

    // 2. Concurrent receipt race cleanup (another call commits the receipt while putFile is in flight)
    const bodyRace = Buffer.from("race cleanup payload\n", "utf8");
    const shaRace = createHash("sha256").update(bodyRace).digest("hex");
    await writeFile(path.join(workspaceRoot, "race-cleanup.txt"), bodyRace);

    const putEnteredRace = deferred<void>();
    const putReleaseRace = deferred<void>();
    let uploadedKeyRace: string | null = null;
    const deletedKeysRace: string[] = [];

    const storageRace: StorageService = {
      ...baseStorage,
      putFile: async (input) => {
        putEnteredRace.resolve();
        await putReleaseRace.promise;
        const stored = await baseStorage.putFile(input);
        uploadedKeyRace = stored.objectKey;
        return stored;
      },
      deleteObject: async (targetCompanyId, objectKey) => {
        deletedKeysRace.push(objectKey);
        return baseStorage.deleteObject(targetCompanyId, objectKey);
      },
    };

    const raceArgs = {
      idempotencyKey: "deliv-race-cleanup",
      filename: "race-cleanup.txt",
      contentType: "text/plain",
      byteSize: bodyRace.length,
      sha256: shaRace,
      contentRef: "race-cleanup.txt",
      title: "Race cleanup",
    };

    const authorityRace = makeAuthority(storageRace);
    const racePromise = authorityRace.execute({
      tool: "register_deliverable",
      callId: "call-deliv-race",
      arguments: raceArgs,
    });

    try {
      await waitForGateEntry(putEnteredRace.promise, racePromise, "register_deliverable race putFile");
      // Simulate a concurrent retry winning the receipt commit while our upload was in flight.
      const [runRow] = await db
        .select({ resultJson: heartbeatRuns.resultJson })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      const prevJson = (runRow?.resultJson ?? {}) as Record<string, unknown>;
      const prevReceipts = (prevJson.semanticToolReceipts ?? {}) as Record<string, unknown>;
      const winnerResult = {
        commandId: "deliverable-prepared:winner",
        disposition: "applied",
        attachmentId: "winner-attachment-id",
        contentPath: "/api/attachments/winner-attachment-id/content",
        downloadPath: "/api/attachments/winner-attachment-id/content?download=1",
        stateRevision: 0,
        entityRefs: ["winner-attachment-id"],
        scheduledWakeIds: [],
      };
      await db
        .update(heartbeatRuns)
        .set({
          resultJson: {
            ...prevJson,
            semanticToolReceipts: {
              ...prevReceipts,
              "deliv-race-cleanup": {
                operationId: "register_deliverable",
                input: raceArgs,
                result: winnerResult,
              },
            },
          },
        })
        .where(eq(heartbeatRuns.id, runId));
    } finally {
      putReleaseRace.resolve();
      await racePromise.catch(() => undefined);
    }

    const racedResult = (await racePromise) as { attachmentId: string };
    expect(racedResult.attachmentId).toBe("winner-attachment-id");
    expect(uploadedKeyRace).toBeTruthy();
    expect(deletedKeysRace).toContain(uploadedKeyRace);
    expect((await baseStorage.headObject(companyId, uploadedKeyRace!)).exists).toBe(false);
  });

  it("reuse_chat_attachment does not hold heartbeat_runs row lock during getObject/putFile, skips S3 on replay, and cleans up on rollback", async () => {
    const getEntered = deferred<void>();
    const getRelease = deferred<void>();
    const putEntered = deferred<void>();
    const putRelease = deferred<void>();
    let getCalls = 0;
    let putCalls = 0;

    const storage: StorageService = {
      ...baseStorage,
      getObject: async (targetCompanyId, objectKey, options) => {
        getCalls += 1;
        getEntered.resolve();
        await getRelease.promise;
        return baseStorage.getObject(targetCompanyId, objectKey, options);
      },
      putFile: async (input) => {
        putCalls += 1;
        putEntered.resolve();
        await putRelease.promise;
        return baseStorage.putFile(input);
      },
    };

    const authority = makeAuthority(storage);
    const reuseArgs = {
      idempotencyKey: "reuse-lock-free-1",
      sourceCommentId: sourceCommentId1,
      attachmentId: sourceAttachmentId1,
      title: "Reused lock-free file",
    };

    const execPromise = authority.execute({
      tool: "reuse_chat_attachment",
      callId: "call-reuse-1",
      arguments: reuseArgs,
    });

    try {
      // While storage.getObject is blocked, heartbeat_runs MUST NOT be locked.
      await waitForGateEntry(getEntered.promise, execPromise, "reuse_chat_attachment getObject");
      await assertRunRowUnlocked();
      getRelease.resolve();

      // While storage.putFile is blocked, heartbeat_runs MUST NOT be locked.
      await waitForGateEntry(putEntered.promise, execPromise, "reuse_chat_attachment putFile");
      await assertRunRowUnlocked();
    } finally {
      getRelease.resolve();
      putRelease.resolve();
      await execPromise.catch(() => undefined);
    }

    const firstResult = (await execPromise) as {
      disposition: string;
      prepared: { attachmentId: string };
    };
    expect(firstResult.disposition).toBe("applied");
    expect(getCalls).toBe(1);
    expect(putCalls).toBe(1);

    // Idempotent replay MUST NOT re-read or re-upload to S3.
    const replayResult = (await authority.execute({
      tool: "reuse_chat_attachment",
      callId: "call-reuse-1-replay",
      arguments: reuseArgs,
    })) as { prepared: { attachmentId: string } };
    expect(replayResult.prepared.attachmentId).toBe(firstResult.prepared.attachmentId);
    expect(getCalls).toBe(1);
    expect(putCalls).toBe(1);

    // Failed transaction MUST clean up staged S3 object.
    const putEnteredFail = deferred<void>();
    const putReleaseFail = deferred<void>();
    let uploadedKeyFail: string | null = null;
    const deletedKeys: string[] = [];

    const storageFail: StorageService = {
      ...baseStorage,
      putFile: async (input) => {
        putEnteredFail.resolve();
        await putReleaseFail.promise;
        const stored = await baseStorage.putFile(input);
        uploadedKeyFail = stored.objectKey;
        return stored;
      },
      deleteObject: async (targetCompanyId, objectKey) => {
        deletedKeys.push(objectKey);
        return baseStorage.deleteObject(targetCompanyId, objectKey);
      },
    };

    const authorityFail = makeAuthority(storageFail);
    const failPromise = authorityFail.execute({
      tool: "reuse_chat_attachment",
      callId: "call-reuse-fail",
      arguments: {
        idempotencyKey: "reuse-fail-cleanup",
        sourceCommentId: sourceCommentId2,
        attachmentId: sourceAttachmentId2,
        title: "Reuse fail cleanup",
      },
    });

    try {
      try {
        await waitForGateEntry(putEnteredFail.promise, failPromise, "reuse_chat_attachment fail putFile");
        await db
          .update(issues)
          .set({ workMode: "ask" })
          .where(eq(issues.id, issueId));
      } finally {
        putReleaseFail.resolve();
        await failPromise.catch(() => undefined);
      }

      await expect(failPromise).rejects.toThrow("paperclip_runner_tool_mode_denied");
      expect(uploadedKeyFail).toBeTruthy();
      expect(deletedKeys).toContain(uploadedKeyFail);
      expect((await baseStorage.headObject(companyId, uploadedKeyFail!)).exists).toBe(false);
    } finally {
      await db
        .update(issues)
        .set({ workMode: "standard" })
        .where(eq(issues.id, issueId));
    }
  });
});
