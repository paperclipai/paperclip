import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, assets, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRunEvents, heartbeatRuns, issueAttachments,
  issueComments, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { deliveredQueuedCommentIds, undeliveredLegacyUserCommentIds } from "../queued-comment-delivery.js";
import {
  claimFirstTurnQueuedInput, deferredWakeJoinsFirstTurn, firstTurnClaimedCommentIds, firstTurnQueuedCommentIds, firstTurnTakesAllQueuedComments,
  firstTurnWakeColumns, firstTurnWakeContextFields, firstTurnWakePayloadFields, runAcceptsFirstTurnQueuedInput,
} from "./first-turn-queued-input.js";
import { createQueuedCommentSteeringAdapter } from "../../modules/wake-queue/adapters/queued-comment-board-postgres.js";
import { createSteerQueuedComment } from "../../modules/wake-queue/application/queued-comment-use-cases.js";
import { queuedCommentQueueRevision } from "../issue-queued-comment-queue.js";
import { settleConversationTurnForRun } from "../agent-conversations.js";
import { buildExecutionContinuation } from "../execution-continuation.js";
import * as nativeSession from "./native-session-executor.js";
import { uniqueIssuePrefix } from "../../__tests__/helpers/issue-prefix.js";

const support = await getEmbeddedPostgresTestSupport();
const USER = "first-turn-user";

describe.skipIf(!support.supported)("first-turn queued input", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-first-turn-queued-input-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed() {
    const [company] = await db.insert(companies).values({ name: "First turn", issuePrefix: uniqueIssuePrefix("F") }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Codie", adapterType: "paperclip_runner" }).returning();
    const issueId = randomUUID();
    const runId = await startRun(company!.id, agent!.id, issueId);
    await db.insert(issues).values({ id: issueId, companyId: company!.id, title: "Fix the reports", status: "in_progress",
      assigneeAgentId: agent!.id, executionRunId: runId });
    return { companyId: company!.id, agentId: agent!.id, issueId, runId };
  }

  async function startRun(companyId: string, agentId: string, issueId: string) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", runtimeMode: "native",
      runtimeModeResolvedAt: new Date(), nativeIssueId: issueId, responsibleUserId: USER, startedAt: new Date(),
      contextSnapshot: { issueId } }).returning();
    return run!.id;
  }

  /** A user's comment saved behind the active run, in the shape the previous release writes. */
  async function queueMessage(f: Awaited<ReturnType<typeof seed>>, body: string) {
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: USER, body }).returning();
    const [existing] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.status, "deferred_issue_execution"))
      .then(rows => rows.filter(row => row.companyId === f.companyId));
    const ids = [...((existing?.payload?._paperclipWakeContext as { wakeCommentIds?: string[] } | undefined)?.wakeCommentIds ?? []), comment!.id];
    const payload = { issueId: f.issueId, commentId: comment!.id, _paperclipWakeContext: { issueId: f.issueId, taskId: f.issueId,
      wakeReason: "issue_commented", source: "issue.comment", wakeCommentId: comment!.id, wakeCommentIds: ids } };
    if (existing) await db.update(agentWakeupRequests).set({ payload }).where(eq(agentWakeupRequests.id, existing.id));
    else await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
      triggerDetail: "system", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: USER, payload });
    return comment!.id;
  }

  const binding = (f: { companyId: string; issueId: string; agentId: string }, runId: string) =>
    ({ companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, runId });
  const accept = (f: { companyId: string; agentId: string }, runId: string) => appendHeartbeatRunEvent(db, {
    companyId: f.companyId, runId, agentId: f.agentId, eventType: "turn.accepted", stream: "system", level: "info", message: "turn accepted" });
  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;

  it.each(["on time", "late", "at completion"] as const)("counts a steering receipt arriving %s only for the sent revision", async timing => {
    const f = await seed();
    const build = (previousContextRunId?: string, commentId?: string) => buildExecutionContinuation({
      ...f, db, previousContextRunId, context: { issueId: f.issueId, commentId }, summary: null, exposeLowTrustRaw: false,
    });
    const [opening] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: USER, body: "Start work" }).returning();
    if (timing === "late") await db.update(issues).set({ conversationAgentId: f.agentId, conversationUserId: USER,
      conversationState: "active", originKind: "agent_conversation", originId: `agent:${f.agentId}:user:${USER}` })
      .where(eq(issues.id, f.issueId));
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, executionContinuation: await build(),
      conversationSessionGeneration: 0, wakeCommentId: opening!.id } }).where(eq(heartbeatRuns.id, f.runId));
    await db.insert(heartbeatRunEvents).values({ ...f, seq: 1, eventType: "turn.accepted" });
    const commentId = await queueMessage(f, "Please also push the branch");
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    const [comment] = await db.select().from(issueComments).where(eq(issueComments.id, commentId));
    const revision = queuedCommentQueueRevision({ queueId: wake!.id, comments: [comment!] });
    const receipt = { ...f, eventType: "item.completed", payload: { prpEvent: {
      turnId: "turn", itemId: `turn:steer:${commentId}`, payload: { kind: "steering_acknowledgement" },
    } } };
    const finish = () => db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, f.runId));
    const confirm = () => db.insert(heartbeatRunEvents).values({ ...receipt, seq: 3, sourceEventId: randomUUID() });
    const send = vi.spyOn(nativeSession, "steerNativeSession");
    const steer = () => createSteerQueuedComment(createQueuedCommentSteeringAdapter(db))({
      issue: { id: f.issueId, companyId: f.companyId }, targetRunId: f.runId, queueId: wake!.id, revision, commentId,
      actor: { actorType: "user", actorId: USER, agentId: null, runId: null, agentApiKeyId: null },
    });
    const delivered = () => deliveredQueuedCommentIds(db, { ...f, commentIds: [commentId] });
    try {
      if (timing === "late") {
        send.mockRejectedValueOnce(new nativeSession.NativeSessionSteeringError("steering_timeout", "Timed out"));
        await expect(steer()).rejects.toMatchObject({ code: "steering_timeout" });
        expect(await delivered()).toEqual(new Set());
      } else if (timing === "at completion") {
        send.mockImplementationOnce(async () => {
          await confirm();
          await finish();
          return { turnId: "turn" };
        });
        await expect(steer()).rejects.toMatchObject({ code: "queued_comment_stale_target" });
      } else {
        send.mockResolvedValueOnce({ turnId: "turn" });
        expect((await steer()).queue.entries).toEqual([]);
      }
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ message: comment!.body, correlationId: commentId }));
    } finally {
      send.mockRestore();
    }
    if (timing !== "at completion") await finish();
    if (timing === "late") {
      await db.insert(heartbeatRunEvents).values({ ...receipt, seq: 2 });
      expect(await delivered()).toEqual(new Set());
    }
    if (timing === "late") await confirm();
    expect(await undeliveredLegacyUserCommentIds(db, f.companyId, f.issueId, f.agentId, [commentId])).toEqual([]);
    const settleChat = async () => {
      await settleConversationTurnForRun(db, f.companyId, f.runId);
      return (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.conversationState;
    };
    if (timing === "late") {
      await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorType: "agent",
        authorAgentId: f.agentId, createdByRunId: f.runId, body: "Done." });
      expect(await settleChat()).toBe("waiting");
    }
    const next = await queueMessage(f, "Check the tests too");
    if (timing === "late") expect(await settleChat()).toBe("active");
    const resumed = await build(f.runId, next);
    expect(resumed.messages.map(m => m.id)).toContain(commentId);
    expect(resumed.resumeDelta?.messages.filter(m => !m.createdByRunId).map(m => m.id)).toEqual([next]);
    expect(await delivered()).toEqual(new Set([commentId]));
    expect((await build(f.runId, commentId)).resumeDelta?.messages.map(m => m.id)).toContain(commentId);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.runId));
    expect((await build(f.runId, next)).resumeDelta?.messages.map(m => m.id)).toContain(commentId);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issueComments).set({ body: "Do not push" }).where(eq(issueComments.id, commentId));
    expect(await delivered()).toEqual(new Set());
    expect((await build(f.runId, next)).resumeDelta?.messages.map(m => m.id)).toContain(commentId);
    await db.update(issueComments).set({ body: comment!.body, updatedAt: new Date(comment!.updatedAt.getTime() + 1000) })
      .where(eq(issueComments.id, commentId));
    expect(await delivered()).toEqual(new Set());
    expect((await build(f.runId, next)).resumeDelta?.messages.map(m => m.id)).toContain(commentId);
  });

  it("takes no queued message into a swarm run, whose only instruction is the recorded request", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, antigravitySwarmCommentId: randomUUID() } }).where(eq(heartbeatRuns.id, f.runId));
    await queueMessage(f, "an ordinary message written while the swarm prepares");
    expect(await claimFirstTurnQueuedInput(db, binding(f, f.runId))).toBeNull();
    // Nor does Interrupt treat it as a first turn that will take the message.
    expect(await runAcceptsFirstTurnQueuedInput(db, await readRun(f.runId))).toBe(false);
  });

  // The board's queue view reads a lean projection of the wake. It must decide as
  // the first-turn claim does, or a waiting /swarm looks sent and loses its controls.
  it("keeps a queued /swarm waiting in the board's lean view, as the first-turn claim does", async () => {
    const f = await seed();
    const ordinary = await queueMessage(f, "an ordinary message");
    const lean = async () => (await db.select({ ...firstTurnWakeColumns, status: agentWakeupRequests.status,
      payload: sql<Record<string, unknown>>`jsonb_build_object(${firstTurnWakePayloadFields(agentWakeupRequests.payload)},
        '_paperclipWakeContext', jsonb_build_object(${firstTurnWakeContextFields(agentWakeupRequests.payload)},
          'wakeCommentIds', ${agentWakeupRequests.payload}->'_paperclipWakeContext'->'wakeCommentIds'))` })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))[0]!;
    const view = async () => firstTurnQueuedCommentIds(db, { companyId: f.companyId, issueId: f.issueId, runId: f.runId, wake: await lean() });
    expect(await view()).toEqual([ordinary]);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    await db.update(agentWakeupRequests).set({ payload: { ...wake!.payload,
      _paperclipWakeContext: { ...(wake!.payload!._paperclipWakeContext as object), antigravitySwarmCommentId: ordinary } } }).where(eq(agentWakeupRequests.id, wake!.id));
    expect(await view()).toEqual([]);
    expect(await claimFirstTurnQueuedInput(db, binding(f, f.runId))).toBeNull();
  });

  it("gives a message that arrived during preparation to the first turn, without a stop", async () => {
    const f = await seed();
    const message = await queueMessage(f, "oh i mean each of the ones that appeared within the last 24 hours");
    expect(await runAcceptsFirstTurnQueuedInput(db, await readRun(f.runId))).toBe(true);
    const startedAt = performance.now();
    const firstTurn = await claimFirstTurnQueuedInput(db, binding(f, f.runId));
    const sealMs = performance.now() - startedAt;
    console.info(`first-turn queued input seal took ${sealMs.toFixed(1)}ms before turn.start`);
    expect(firstTurn).toContain("oh i mean each of the ones that appeared within the last 24 hours");
    expect(firstTurn).toContain(`comment ${message}`);
    const run = await readRun(f.runId);
    expect(run.status).toBe("running");
    expect([...firstTurnClaimedCommentIds(run)]).toEqual([message]);
    // Sealed: a later message waits for the turn boundary and Interrupt applies.
    expect(await runAcceptsFirstTurnQueuedInput(db, run)).toBe(false);
    const later = await queueMessage(f, "one more thing");
    expect(await claimFirstTurnQueuedInput(db, binding(f, f.runId))).not.toContain("one more thing");
    expect(firstTurnClaimedCommentIds(await readRun(f.runId)).has(later)).toBe(false);
    expect(sealMs).toBeLessThan(1_000);
  });

  it("delivers two messages from preparation in their queued order", async () => {
    const f = await seed();
    await queueMessage(f, "FIRST follow-up");
    await queueMessage(f, "SECOND follow-up");
    const firstTurn = await claimFirstTurnQueuedInput(db, binding(f, f.runId));
    expect(firstTurn).toMatch(/Message 1 of 2[^\n]*\nFIRST follow-up[\s\S]*Message 2 of 2[^\n]*\nSECOND follow-up/);
  });

  it("keeps the message queued when the run fails before turn.start, then delivers it exactly once", async () => {
    const f = await seed();
    const message = await queueMessage(f, "please include the staging run");
    expect(await claimFirstTurnQueuedInput(db, binding(f, f.runId))).toContain("please include the staging run");
    // A restart before the provider accepted the turn repeats the same input.
    expect(await claimFirstTurnQueuedInput(db, binding(f, f.runId))).toContain("please include the staging run");
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    // Not consumed: release promotion and Send both still deliver it.
    const ids = { companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, commentIds: [message] };
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([]);
    expect(await undeliveredLegacyUserCommentIds(db, f.companyId, f.issueId, f.agentId, [message])).toEqual([message]);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    expect(wake!.status).toBe("deferred_issue_execution");

    // The next run takes it into its own first turn; the provider accepts.
    const nextRunId = await startRun(f.companyId, f.agentId, f.issueId);
    await db.update(issues).set({ executionRunId: nextRunId }).where(eq(issues.id, f.issueId));
    expect(await claimFirstTurnQueuedInput(db, binding(f, nextRunId))).toContain("please include the staging run");
    await accept(f, nextRunId);
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([message]);
    expect(await undeliveredLegacyUserCommentIds(db, f.companyId, f.issueId, f.agentId, [message])).toEqual([]);

    // Exactly once: a later run, and a retry that copied the context, take nothing.
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, nextRunId));
    const thirdRunId = await startRun(f.companyId, f.agentId, f.issueId);
    await db.update(heartbeatRuns).set({ contextSnapshot: (await readRun(nextRunId)).contextSnapshot })
      .where(eq(heartbeatRuns.id, thirdRunId));
    await db.update(issues).set({ executionRunId: thirdRunId }).where(eq(issues.id, f.issueId));
    expect(await claimFirstTurnQueuedInput(db, binding(f, thirdRunId))).toBeNull();
  });

  it("counts a retry's continuation message as delivered only when its bounded native prompt carried it whole", async () => {
    const f = await seed();
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: USER, body: "keep the audit trail" }).returning();
    const ids = { companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, commentIds: [comment!.id] };
    const retry = async (delivered: Record<string, string> | null) => {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "succeeded",
        runtimeMode: "native", runtimeModeResolvedAt: new Date(), nativeIssueId: f.issueId, retryOfRunId: f.runId,
        responsibleUserId: USER, startedAt: new Date(Date.now() + 1_000),
        contextSnapshot: { issueId: f.issueId, executionContinuation: { messages: [{ id: comment!.id, body: "keep the audit trail" }] } },
        runnerProfileJson: { nativeDeliveredContinuationMessages: delivered } });
    };
    // The bounded prompt left the message out; the full envelope on the run is not delivery.
    // Clipped or omitted by the bounded prompt: the full envelope on the run is not delivery.
    await retry({});
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([]);
    await retry({ [comment!.id]: comment!.updatedAt.toISOString() });
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([comment!.id]);
  });

  it("credits the bootstrap history only when a failed resume actually submitted the bootstrap envelope", async () => {
    const f = await seed();
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: USER, body: "older queued request" }).returning();
    const ids = { companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, commentIds: [comment!.id] };
    const retry = async (submittedSchema: string, prompt = "## Current request and continuation context") => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "succeeded",
        runtimeMode: "native", runtimeModeResolvedAt: new Date(), nativeIssueId: f.issueId, retryOfRunId: f.runId,
        responsibleUserId: USER, startedAt: new Date(Date.now() + 1_000),
        contextSnapshot: { issueId: f.issueId, executionContinuation: { messages: [{ id: comment!.id, body: "older queued request" }] } },
        runnerProfileJson: {
          nativeDeliveredContinuationMessages: {},
          nativeBootstrapDeliveredContinuationMessages: { [comment!.id]: comment!.updatedAt.toISOString() },
        } }).returning();
      await appendHeartbeatRunEvent(db, { companyId: f.companyId, runId: run!.id, agentId: f.agentId, eventType: "turn.submitted",
        stream: "system", level: "info", message: "turn submitted",
        payload: { prpEvent: { payload: { text: JSON.stringify({ schema: submittedSchema, task: { prompt } }) } } } });
    };
    // The compact resume delta did not carry the older message.
    await retry("paperclip.native-continuation.v1");
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([]);
    // A recovery turn replaces the task prompt with short instructions and no history.
    await retry("paperclip.native-model-envelope.v3", "Paperclip semantic-result recovery for a prior completed provider turn.");
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([]);
    // The runner replaced the failed resume with the bootstrap envelope, which did.
    await retry("paperclip.native-model-envelope.v3");
    expect([...await deliveredQueuedCommentIds(db, ids)]).toEqual([comment!.id]);
  });

  it("counts a message as delivered once the provider accepted the turn, even if the run later fails", async () => {
    const f = await seed();
    const message = await queueMessage(f, "ship it");
    await claimFirstTurnQueuedInput(db, binding(f, f.runId));
    await accept(f, f.runId);
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    expect([...await deliveredQueuedCommentIds(db, { companyId: f.companyId, issueId: f.issueId, agentId: f.agentId,
      commentIds: [message] })]).toEqual([message]);
  });

  it("treats a run saved by the previous release as started once its provider accepted a turn", async () => {
    const f = await seed();
    await queueMessage(f, "mid-turn message");
    await accept(f, f.runId);
    expect(await runAcceptsFirstTurnQueuedInput(db, await readRun(f.runId))).toBe(false);
  });

  it("leaves another user's message and a run without a responsible user to their own delivery", async () => {
    const f = await seed();
    await queueMessage(f, "mine");
    await db.update(agentWakeupRequests).set({ requestedByActorId: "someone-else" }).where(eq(agentWakeupRequests.companyId, f.companyId));
    expect(await claimFirstTurnQueuedInput(db, binding(f, f.runId))).toBeNull();
  });
  it("seals on a one-connection pool without waiting for a second connection", async () => {
    const f = await seed();
    await queueMessage(f, "secret-free follow-up");
    const single = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const sealed = await Promise.race([
        claimFirstTurnQueuedInput(single, binding(f, f.runId)),
        new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 5_000)),
      ]);
      expect(sealed).toContain("secret-free follow-up");
    } finally {
      await single.$client.end({ timeout: 1 });
    }
  });

  it("leaves a message with files on its own delivery path so the files reach the agent", async () => {
    const f = await seed();
    await queueMessage(f, "text only");
    const withFile = await queueMessage(f, "see the attached screenshot");
    const [asset] = await db.insert(assets).values({ companyId: f.companyId, provider: "local_disk",
      objectKey: `${f.companyId}/screenshot`, originalFilename: "screenshot.png", contentType: "image/png",
      byteSize: 1, sha256: "0".repeat(64) }).returning();
    await db.insert(issueAttachments).values({ companyId: f.companyId, issueId: f.issueId, assetId: asset!.id,
      issueCommentId: withFile });
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
    const queuedIds = (wake!.payload?._paperclipWakeContext as { wakeCommentIds: string[] }).wakeCommentIds;
    // Interrupt keeps its meaning for this queue: the first turn cannot take all of it.
    expect(await firstTurnTakesAllQueuedComments(db, { companyId: f.companyId, issueId: f.issueId, responsibleUserId: USER,
      commentIds: queuedIds })).toBe(false);
    const firstTurn = await claimFirstTurnQueuedInput(db, binding(f, f.runId));
    expect(firstTurn).toContain("text only");
    expect(firstTurn).not.toContain("see the attached screenshot");
    const run = await readRun(f.runId);
    expect(firstTurnClaimedCommentIds(run).has(withFile)).toBe(false);
    await accept(f, f.runId);
    // Still owed after the turn: release promotion delivers it with its file.
    expect([...await deliveredQueuedCommentIds(db, { companyId: f.companyId, issueId: f.issueId, agentId: f.agentId,
      commentIds: [withFile] })]).toEqual([]);
  });
});

describe("a /swarm request never joins another run's first turn", () => {
  const user = "user-1";
  const commentId = "6f1c1b0e-5a52-4b0a-9a51-0d6c9c3b2f11";
  const wake = (context: Record<string, unknown>) => ({
    agentId: "agent-1", status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: user, reason: "issue_commented",
    payload: { issueId: "issue-1", commentId, mutation: "comment", _paperclipWakeContext: { wakeReason: "issue_commented", commentId, wakeCommentId: commentId, wakeCommentIds: [commentId], ...context } },
  });
  it("keeps the swarm request for its own run selection", () => {
    const run = { agentId: "agent-1", responsibleUserId: user };
    expect(deferredWakeJoinsFirstTurn(wake({}), run)).toBe(true);
    expect(deferredWakeJoinsFirstTurn(wake({ antigravitySwarmCommentId: commentId }), run)).toBe(false);
  });
});
