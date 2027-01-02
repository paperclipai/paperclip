import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, completionContracts, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issues, nativeRunFinalizations, nativeRunResults, issueThreadInteractions, chatTaskHandoffs, chatCompletionDeliveries, agentWakeupRequests, statusDecisions, issueWorkProducts, type Db, approvals, issueApprovals } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { NativeRunCoordinatorStore } from "./native-run-coordinator-store.js";
import { finalizeNativeRun, recoverCommittedNativeChatResponse } from "./native-run-finalizer.js";
import { readPendingGovernedWaitInteraction } from "./native-session-executor.js";
import { nativeStatusReassessmentWork } from "./native-status-reassessment-work.js";
import { reconcileNativeFinalizations } from "./native-finalization-reconciler.js";
import { nativeResponsePresentationWork } from "./native-response-presentation-work.js";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { idleWorkSnapshot } from "../task-admission.js";
import { chatCompletionDeliveryService, existingChatCompletionReply } from "../chat-completion-delivery.js";
import { instanceSettingsService } from "../instance-settings.js";
import { issueService } from "../issues.js";
import * as nativeResponseNotifications from "../native-response-presentation-notifications.js";
import { compactRunLogChunk } from "../heartbeat/run-log.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON } from "../heartbeat-run-summary.js";

const runLogReads = vi.hoisted(() => [] as unknown[]);
const presentationAuthorization = vi.hoisted(() => ({ override: null as string | null }));
vi.mock("../chat-run-publications.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat-run-publications.js")>();
  return { ...actual, resolveChatRunPresentationAuthorizationReason: (async (...args: Parameters<typeof actual.resolveChatRunPresentationAuthorizationReason>) =>
    presentationAuthorization.override ?? actual.resolveChatRunPresentationAuthorizationReason(...args)) as typeof actual.resolveChatRunPresentationAuthorizationReason };
});
vi.mock("../run-log-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-log-store.js")>();
  return { ...actual, getRunLogStore: () => {
    const store = actual.getRunLogStore();
    return { ...store, read: (...args: Parameters<typeof store.read>) => { runLogReads.push(args[0]); return store.read(...args); } };
  } };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_CHAT_RESPONSE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("committed Agent Chat reply recovery", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("agent-chat-response-");
    db = createDb(external ?? database!.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("checks terminal sources before loading evidence and reuses both prepared reads", async () => {
    const prepared = createDb(external ?? database!.connectionString, { prepare: true, maxConnections: 1 });
    try {
      const f = await fixture(true, { succeed: false });
      const worker = nativeResponsePresentationWork(prepared);
      const reads = () => prepared.$client.unsafe<{ evidence: boolean; binds: number; executions: number }[]>(
        `select position('status_decision_effects' in statement) > 0 as evidence, cardinality(parameter_types) as binds,
          (generic_plans + custom_plans)::int as executions from pg_prepared_statements
          where position($1 in statement) > 0 order by evidence`, ["native_run_finalizations"], { prepare: false });
      expect(await worker.load(f.input)).toEqual([]);
      expect(await worker.load({ ...f.input, runId: randomUUID() })).toEqual([]);
      expect(await reads()).toEqual([{ evidence: false, binds: 3, executions: 2 }]);

      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      const [found] = await worker.load(f.input);
      expect(found?.id).toBe(f.runId);
      expect(await worker.check(found)).toBeNull();
      expect(await worker.load(f.input)).toEqual([]);
      expect(await reads()).toEqual(expect.arrayContaining([
        { evidence: false, binds: 3, executions: 4 }, { evidence: true, binds: 5, executions: 2 },
      ]));
      expect(await comments(f.runId)).toHaveLength(1);
    } finally {
      await prepared.$client.end();
    }
  });

  it("recovers the persisted assistant_message alias through the final-message query", async () => {
    const f = await fixture(false);
    await db.update(heartbeatRunEvents).set({ payload: { prpEvent: { ...f.prpEvent,
      payload: { ...f.prpEvent.payload, kind: "assistant_message" },
    } } }).where(and(eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.eventType, "item.completed")));
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply })]);
  });

  it.each([false, true])("recovers nested accepted final prose once from an exhausted receipt (conversation=%s)", async conversation => {
    const f = await fixture(conversation);
    const failed = { schema: "paperclip.native_response_publication.v1", state: "failed", attempts: 6,
      firstAttemptAt: "2020-01-01T00:00:00.000Z", lastAttemptAt: "2020-01-01T00:01:00.000Z",
      nextAttemptAt: null, lastReason: "publication_refused" };
    await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ responsePublication: failed })}::jsonb` })
      .where(eq(heartbeatRuns.id, f.runId));
    await db.update(heartbeatRunEvents).set({ payload: { prpEvent: { ...f.prpEvent,
      payload: { item: { id: "nested-final", type: "agentMessage", phase: "final_answer", text: f.reply } },
    } } }).where(and(eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.eventType, "item.completed")));
    expect(await nativeResponsePresentationWork(db).load(f.input)).toEqual([]);
    await reconcileNativeFinalizations(db, [f.runId]);
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId })]);
    const result = (await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson;
    expect(result).toMatchObject({ responsePublication: { state: "resolved", attempts: 6, lastReason: "publication_refused" } });
    expect(result).toMatchObject({ responsePublication: { resolvedAt: expect.any(String) } });
    await reconcileNativeFinalizations(db, [f.runId]);
    expect(await comments(f.runId)).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
  });

  it.each(["digest", "generation", "skip", "company"])(
    "nested exhausted reply guard: rejects %s without changing receipt or task", async fault => {
      const f = await fixture();
      await db.update(heartbeatRunEvents).set({ payload: { prpEvent: { ...f.prpEvent,
        payload: { item: { id: "nested-final", type: "agentMessage", phase: "final_answer", text: f.reply } },
      } } }).where(and(eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.eventType, "item.completed")));
      const receipt = { schema: "paperclip.native_response_publication.v1", state: "failed", attempts: 6,
        firstAttemptAt: "2020-01-01T00:00:00.000Z", lastAttemptAt: "2020-01-01T00:01:00.000Z",
        nextAttemptAt: null, lastReason: "publication_refused" };
      await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ responsePublication: receipt })}::jsonb` })
        .where(eq(heartbeatRuns.id, f.runId));
      if (fault === "digest") await db.update(nativeRunResults).set({ canonicalSha256: "invalid-digest" }).where(eq(nativeRunResults.runId, f.runId));
      if (["generation", "skip"].includes(fault)) await db.update(heartbeatRuns).set({ contextSnapshot: {
        issueId: f.issueId, source: "issue.comment", wakeCommentId: f.wakeId,
        conversationSessionGeneration: fault === "generation" ? 1 : 0,
        ...(fault === "skip" ? { skipIssueComment: true } : {}),
      } }).where(eq(heartbeatRuns.id, f.runId));
      const before = await issue(f.issueId);
      const resultBefore = (await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson;
      await expect(recoverCommittedNativeChatResponse(db, fault === "company" ? { ...f.input, companyId: randomUUID() } : f.input)).resolves.toBe(false);
      expect(await comments(f.runId)).toEqual([]);
      expect(await issue(f.issueId)).toEqual(before);
      expect((await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson).toEqual(resultBefore);
    },
  );

  it("nested exhausted reply guard: concurrent recoveries publish the original answer once", async () => {
    const f = await fixture(false);
    await db.update(heartbeatRunEvents).set({ payload: { prpEvent: { ...f.prpEvent,
      payload: { item: { id: "nested-final", type: "agentMessage", phase: "final_answer", text: f.reply } },
    } } }).where(and(eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.eventType, "item.completed")));
    await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
      responsePublication: { schema: "paperclip.native_response_publication.v1", state: "failed", attempts: 6,
        firstAttemptAt: "2020-01-01T00:00:00.000Z", lastAttemptAt: "2020-01-01T00:01:00.000Z", nextAttemptAt: null,
        lastReason: "publication_refused" },
    })}::jsonb` }).where(eq(heartbeatRuns.id, f.runId));
    expect((await Promise.all([recoverCommittedNativeChatResponse(db, f.input), recoverCommittedNativeChatResponse(db, f.input)])).sort()).toEqual([false, true]);
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId })]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
  });


  async function fixture(conversation = true, options: { succeed?: boolean; disposition?: "done" | "needs_review" | "yielded"; channel?: "final" | "unknown";
    beforeFinalize?: (ids: { companyId: string; issueId: string; runId: string; agentId: string }) => Promise<void>;
    reply?: string; logRef?: string } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const sessionId = randomUUID(), runnerId = randomUUID(), userId = `fixture-${randomUUID()}`, wakeId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Conversation owner", email: `${userId}@example.test`,
      createdAt: new Date("2020-01-01T00:00:00Z"), updatedAt: new Date("2020-01-01T00:00:00Z") });
    await db.insert(companies).values({ id: companyId, name: "Reply recovery fixture", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Conversation agent", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Conversation reply", status: "in_progress", assigneeAgentId: agentId,
      ...(conversation ? { conversationAgentId: agentId, conversationUserId: userId, conversationState: "active", conversationSessionGeneration: 0 } : {}) });
    await db.insert(issueComments).values({ id: wakeId, companyId, issueId, authorUserId: userId, body: "Hire one teammate and tell me when ready.",
      createdAt: new Date("2020-01-01T00:00:00Z") });
    const [contract] = await db.insert(completionContracts).values({ companyId, issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard", completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal", contractJson: { revision: "test", objective: "Answer the user", criteria: [] },
      canonicalSha256: "fixture-conversation-contract", createdByActorType: "system", createdByActorId: "test" }).returning();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, nativeSessionId: sessionId,
      runnerInstanceId: runnerId, completionContractId: contract.id, completionContractSha256: contract.canonicalSha256,
      status: "running", runtimeMode: "native", responsibleUserId: userId,
      ...(options.logRef ? { logStore: "local_file", logRef: options.logRef } : {}),
      contextSnapshot: { issueId, source: "issue.comment", wakeCommentId: wakeId, ...(conversation ? { conversationSessionGeneration: 0 } : {}) } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const port = new NativeRunCoordinatorStore(db, { companyId, issueId, runId, agentId, normalizedSessionId: sessionId,
      runnerSourceInstanceId: runnerId, completionContractId: contract.id, completionContractSha256: contract.canonicalSha256,
      completionContractRevision: "test", completionContractCriterionIds: [] });
    const reply = options.reply ?? "The teammate is hired and ready for your next instruction.";
    const prpEvent = { runId, normalizedSessionId: sessionId, turnId: "hire-turn", sourceEventId: "fixture-final-answer",
      payload: { kind: "agentMessage", channel: "final", providerPhase: "final", text: reply } };
    if (options.channel) prpEvent.payload.channel = options.channel;
    await db.insert(heartbeatRunEvents).values({ companyId, runId, agentId, seq: 170, eventType: "item.completed", payload: { prpEvent } });
    const disposition = options.disposition ?? "done";
    await options.beforeFinalize?.({ companyId, issueId, runId, agentId });
    await port.completeRun({ result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: disposition,
      summary: "A completed hire, with its final message preserved separately.",
      ...(disposition === "yielded" ? { continuation: { kind: "response_wake" as const, summary: "Wait for the next human message", idempotencyKey: "conversation-next-message" } } : {}),
      completionClaim: { contractRevision: "test",
        objectiveSatisfied: true, criteria: [], remainingWork: [] }, evidence: [], verification: [],
      attentionRequests: disposition === "needs_review" ? [{ kind: "review", ownerClass: "human", summary: "Review the completed work." }] : [], artifacts: [] },
      terminal: { schema: "paperclip.prp.terminal.v1", runTerminalState: "succeeded", turnTerminalState: "completed", reportedWorkDisposition: disposition }, turnId: "hire-turn" });
    await finalizeNativeRun({ db, runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: false });
    expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId)))[0].phase).toBe("committed");
    if (options.succeed !== false) await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date("2020-01-01T00:02:00Z") }).where(eq(heartbeatRuns.id, runId));
    const input = { companyId, issueId, runId };
    return { ...input, input, agentId, userId, wakeId, prpEvent, reply };
  }
  it("settles the exact claimed wake when recovery projects a committed native run", async () => {
    // The provider and result are already committed. Recovery owns terminal
    // projection because the live executor will not return to completeRun.
    const f = await fixture(false, { succeed: false });
    const sourceWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: sourceWakeId, companyId: f.companyId,
      agentId: f.agentId, source: "issue", reason: "issue_assigned", status: "claimed",
      runId: f.runId, claimedAt: new Date(), payload: { issueId: f.issueId } });
    await db.update(heartbeatRuns).set({ wakeupRequestId: sourceWakeId }).where(eq(heartbeatRuns.id, f.runId));

    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, sourceWakeId));
    expect(run).toMatchObject({ status: "succeeded", nativePhase: "committed" });
    expect(run.finishedAt).not.toBeNull();
    expect(wake).toMatchObject({ status: "completed", runId: f.runId });
    expect(wake.finishedAt).not.toBeNull();
  });

  const comments = (runId: string) => db.select().from(issueComments).where(eq(issueComments.createdByRunId, runId));
  const issue = async (issueId: string) => (await db.select().from(issues).where(eq(issues.id, issueId)))[0];

  async function completion(f: Awaited<ReturnType<typeof fixture>>) {
    const taskId = randomUUID(), deliveryId = randomUUID();
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true });
    await db.insert(issues).values({ id: taskId, companyId: f.companyId, title: "Completed review", status: "done", statusVersion: 2 });
    await db.insert(chatTaskHandoffs).values({ companyId: f.companyId, taskId, conversationId: f.issueId,
      agentId: f.agentId, sessionGeneration: 0 });
    await db.insert(chatCompletionDeliveries).values({ id: deliveryId, companyId: f.companyId, taskId,
      statusVersion: 2, status: "queued", targetRunId: f.runId, nextAttemptAt: new Date(0) });
    await db.update(heartbeatRuns).set({ finishedAt: new Date() }).where(and(eq(heartbeatRuns.id, f.runId), eq(heartbeatRuns.status, "succeeded")));
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, source: "automation", wakeReason: "chat_task_completed",
      conversationMode: true, conversationSessionGeneration: 0, chatCompletionDeliveryIds: [deliveryId], chatCompletionUpdates: [{ taskId }] } })
      .where(eq(heartbeatRuns.id, f.runId));
    const wakeup = vi.fn(async (_agentId: string, options: { idempotencyKey: string }) => {
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
        status: "skipped", reason: "heartbeat.daily_run_limit", idempotencyKey: options.idempotencyKey });
      return null;
    });
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
      status: "completed", reason: "chat_task_completed", idempotencyKey: `chat-completion:${deliveryId}:0`, runId: f.runId });
    const delivery = async () => (await db.select().from(chatCompletionDeliveries).where(eq(chatCompletionDeliveries.id, deliveryId)))[0];
    return { taskId, deliveryId, wakeup, delivery, service: chatCompletionDeliveryService(db, { wakeup }) };
  }

  it("preserves accepted native callback presentation when outbox retry runs first at the daily cap", async () => {
    const f = await fixture(), outbox = await completion(f);
    const work = nativeResponsePresentationWork(db);
    const [entry] = await work.load(f.input);
    expect(entry).toMatchObject({ id: f.runId });


    await outbox.service.deliver(outbox.deliveryId);
    await expect(work.check(entry)).resolves.toBeNull();
    const [comment] = await comments(f.runId);
    expect(comment).toMatchObject({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId });
    expect(await comments(f.runId)).toHaveLength(1);
    expect(await issue(f.issueId)).toMatchObject({ status: "in_review", conversationState: "waiting" });
    expect(await outbox.delivery()).toMatchObject({ status: "delivered", targetRunId: f.runId, attempts: 0, responseCommentId: comment.id });
    expect(outbox.wakeup).not.toHaveBeenCalled();
  });

  it.each([false, true])("wakes the real reply worker only after outer commit, becomes idle and persists once (rollback=%s)", async rollback => {
    const f = await fixture(true, { succeed: false }), outbox = await completion(f);
    let queries = 0;
    const debug = db.$client.options.debug;
    db.$client.options.debug = () => { queries++; };
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeResponsePresentationWork(db).register(coordinator, () => true);
    const quiet = () => vi.waitFor(() => {
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(idleWorkSnapshot().active).toBe(0);
    }, { timeout: 5000 });
    const projectAndDefer = async (abort: boolean) => db.transaction(async tx => {
      await tx.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await chatCompletionDeliveryService(tx as unknown as Db, { wakeup: outbox.wakeup }).deliver(outbox.deliveryId);
      expect(await comments(f.runId)).toEqual([]);
      if (abort) throw new Error("fixture-outbox-rollback");
    });
    try {
      await worker.ready; await quiet();
      if (rollback) {
        await expect(projectAndDefer(true)).rejects.toThrow("fixture-outbox-rollback");
        await quiet();
        expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].status).toBe("running");
        expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0, nextAttemptAt: new Date(0) });
        expect(await comments(f.runId)).toEqual([]);
      }
      await projectAndDefer(false);
      await vi.waitFor(async () => expect(await comments(f.runId)).toHaveLength(1), { timeout: 5000 });
      await quiet();
      const [comment] = await comments(f.runId);
      expect(comment).toMatchObject({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId });
      expect(await issue(f.issueId)).toMatchObject({ status: "in_review", conversationState: "waiting" });
      expect(await outbox.delivery()).toMatchObject({ status: "delivered", targetRunId: f.runId, attempts: 0, responseCommentId: comment.id });
      const settledQueries = queries;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(queries).toBe(settledQueries);
      expect(coordinator.nextWakeAt()).toBeNull();
      vi.useRealTimers();
      await outbox.service.deliver(outbox.deliveryId);
      expect(await comments(f.runId)).toHaveLength(1);
      expect(outbox.wakeup).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    } finally {
      vi.useRealTimers(); worker.stop(); await coordinator.stop(); db.$client.options.debug = debug;
    }
  });

  it.each(["failed", "cancelled", "missing-final", "no-accepted", "old-generation", "foreign-company", "foreign-agent"])(
    "keeps the existing retry path for %s targets", async fault => {
      const f = await fixture(), outbox = await completion(f);
      if (fault === "failed" || fault === "cancelled") await db.update(heartbeatRuns).set({ status: fault }).where(eq(heartbeatRuns.id, f.runId));
      if (fault === "missing-final") await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.runId));
      if (fault === "no-accepted") await db.update(nativeRunResults).set({ schemaStatus: "rejected" }).where(eq(nativeRunResults.runId, f.runId));
      if (fault === "old-generation") {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        await db.update(heartbeatRuns).set({ contextSnapshot: { ...run.contextSnapshot, conversationSessionGeneration: 1 } }).where(eq(heartbeatRuns.id, f.runId));
      }
      let foreign: Awaited<ReturnType<typeof fixture>> | undefined;
      if (fault === "foreign-company") {
        foreign = await fixture();
        await db.update(chatCompletionDeliveries).set({ targetRunId: foreign.runId }).where(eq(chatCompletionDeliveries.id, outbox.deliveryId));
      }
      if (fault === "foreign-agent") {
        const otherAgent = randomUUID();
        await db.insert(agents).values({ id: otherAgent, companyId: f.companyId, name: "Other agent", adapterType: "paperclip_runner" });
        await db.update(heartbeatRuns).set({ agentId: otherAgent }).where(eq(heartbeatRuns.id, f.runId));
      }
      await outbox.service.deliver(outbox.deliveryId);
      expect(outbox.wakeup).toHaveBeenCalledTimes(1);
      expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1, responseCommentId: null });
      expect(await comments(f.runId)).toEqual([]);
      if (foreign) expect(await comments(foreign.runId)).toEqual([]);
    },
  );

  it("reports a finished task in the new session after the chat was reset", async () => {
    const f = await fixture(), outbox = await completion(f);
    await db.update(issues).set({ conversationSessionGeneration: 1 }).where(eq(issues.id, f.issueId));
    await outbox.service.deliver(outbox.deliveryId);
    expect(await outbox.delivery()).toMatchObject({ status: "pending", attempts: 1, responseCommentId: null });
    expect(outbox.wakeup).toHaveBeenCalledExactlyOnceWith(f.agentId, expect.objectContaining({
      contextSnapshot: expect.objectContaining({ issueId: f.issueId, conversationSessionGeneration: 1 }) }));
    expect(await comments(f.runId)).toEqual([]);
  });

  it("keeps reopened-task delivery supersession", async () => {
    const f = await fixture(), outbox = await completion(f);
    await issueService(db).update(outbox.taskId, { status: "todo" });
    await issueService(db).update(outbox.taskId, { status: "done" });
    expect(await issue(outbox.taskId)).toMatchObject({ status: "done", statusVersion: 4 });
    await outbox.service.deliver(outbox.deliveryId);
    expect(await outbox.delivery()).toMatchObject({ status: "superseded", attempts: 0, responseCommentId: null });
    expect(outbox.wakeup).not.toHaveBeenCalled();
    expect(await comments(f.runId)).toEqual([]);
  });

  it("lets an in-flight presentation acknowledge before expiry can retarget the delivery", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    const f = await fixture(), outbox = await completion(f);
    const suffix = randomUUID().replaceAll("-", ""), lockId = Number.parseInt(suffix.slice(0, 6), 16) + 1;
    const trigger = `completion_reply_hold_${suffix}`;
    let release!: () => void, acquired!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    let blocker: Promise<unknown> | undefined, presentation: Promise<unknown> | undefined, expiry: Promise<unknown> | undefined;
    try {
      await db.execute(sql.raw(`create function ${trigger}() returns trigger language plpgsql as $$
        begin
          if NEW.created_by_run_id = '${f.runId}'::uuid then perform pg_advisory_xact_lock(${lockId}); end if;
          return NEW;
        end $$`));
      await db.execute(sql.raw(`create trigger ${trigger} before insert on issue_comments for each row execute function ${trigger}()`));
      blocker = db.transaction(async tx => { await tx.execute(sql`select pg_advisory_xact_lock(${lockId}::bigint)`); acquired(); await hold; });
      await Promise.race([locked, blocker]);
      const work = nativeResponsePresentationWork(db), [entry] = await work.load(f.input);
      presentation = work.check(entry); void presentation.catch(() => undefined);


      await vi.waitFor(async () => {
        const [row] = await db.execute(sql`select exists (select 1 from pg_locks
          where locktype = 'advisory' and classid = 0 and objid = ${lockId}::oid and not granted
            and database = (select oid from pg_database where datname = current_database())) as waiting`);
        expect(row.waiting).toBe(true);
      }, { timeout: 5000 });
      vi.setSystemTime(started + 300_000);
      let expirySettled = false;
      expiry = outbox.service.deliver(outbox.deliveryId).then(() => { expirySettled = true; });
      void expiry.catch(() => undefined);
      await vi.waitFor(async () => {
        const [row] = await db.execute(sql`select exists (select 1 from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'
            and query like '%from "issues"%' and query like '%for update%') as waiting`);
        expect(expirySettled || row.waiting).toBe(true);
      }, { timeout: 5000 });
      expect(expirySettled).toBe(false);
      expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0, responseCommentId: null });
      release(); await blocker; await presentation; await expiry;
      const [comment] = await comments(f.runId);
      expect(comment).toMatchObject({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId });
      expect(await comments(f.runId)).toHaveLength(1);
      expect(await outbox.delivery()).toMatchObject({ status: "delivered", targetRunId: f.runId, attempts: 0, responseCommentId: comment.id });
      expect(outbox.wakeup).not.toHaveBeenCalled();
      expect(await issue(f.issueId)).toMatchObject({ status: "in_review", conversationState: "waiting" });
    } finally {
      release?.(); await Promise.allSettled([blocker, presentation, expiry].filter((value): value is Promise<unknown> => Boolean(value)));
      await db.execute(sql.raw(`drop trigger if exists ${trigger} on issue_comments`));
      await db.execute(sql.raw(`drop function if exists ${trigger}()`));
      vi.useRealTimers();
    }
  });

  it("lets expiry win before presentation and releases the child lock before wake admission", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    try {
      const f = await fixture(), outbox = await completion(f), lockErrors: unknown[] = [];
      const work = nativeResponsePresentationWork(db), [entry] = await work.load(f.input);
      vi.setSystemTime(started + 300_000);
      const wakeup = vi.fn(async (agentId: string, options: { idempotencyKey: string }) => {
        try {
          await db.transaction(async tx => {
            await tx.execute(sql`set local lock_timeout = '500ms'`);
            await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, f.issueId)).for("update");
            await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, outbox.taskId)).for("update");
          });
        } catch (error) { lockErrors.push(error); throw error; }
        return outbox.wakeup(agentId, options);
      });
      await chatCompletionDeliveryService(db, { wakeup }).deliver(outbox.deliveryId);
      expect(lockErrors).toEqual([]);
      expect(wakeup).toHaveBeenCalledTimes(1);
      expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1, responseCommentId: null });
      await expect(work.check(entry)).rejects.toThrow("chat_completion_superseded");
      expect(await comments(f.runId)).toEqual([]);
      expect(await issue(outbox.taskId)).toMatchObject({ status: "done", statusVersion: 2 });
    } finally { vi.useRealTimers(); }
  });

  it("rolls back an expiry transition without waking or losing the original target", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    try {
      const f = await fixture(), outbox = await completion(f);
      vi.setSystemTime(started + 300_000);
      const rollback = new Error("fixture-expiry-rollback");
      const connection = new Proxy(db, { get(target, key) {
        return key === "transaction" ? async (callback: Parameters<Db["transaction"]>[0]) => target.transaction(async tx => {
          await callback(tx); throw rollback;
        }) : Reflect.get(target, key);
      } });
      await chatCompletionDeliveryService(connection, { wakeup: outbox.wakeup }).deliver(outbox.deliveryId);
      expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0, responseCommentId: null,
        error: rollback.message });
      expect(outbox.wakeup).not.toHaveBeenCalled();
      expect(await comments(f.runId)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["new-claim", "delivered", "retargeted", "superseded"])("respects a %s winner while expiry waits for the child lock", async winner => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    const f = await fixture(), outbox = await completion(f);
    const replacementId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: replacementId, companyId: f.companyId, agentId: f.agentId, status: "queued" });
    let release!: () => void, acquired!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
    const blocker = db.transaction(async tx => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, outbox.taskId)).for("update"); acquired(); await hold;
      if (winner === "delivered") await tx.update(chatCompletionDeliveries).set({ status: "delivered" }).where(eq(chatCompletionDeliveries.id, outbox.deliveryId));
      if (winner === "retargeted") await tx.update(chatCompletionDeliveries).set({ targetRunId: replacementId, attempts: 1 })
        .where(eq(chatCompletionDeliveries.id, outbox.deliveryId));
      if (winner === "superseded") {
        await tx.update(issues).set({ status: "todo", statusVersion: 3 }).where(eq(issues.id, outbox.taskId));
        await tx.update(chatCompletionDeliveries).set({ status: "superseded" }).where(eq(chatCompletionDeliveries.id, outbox.deliveryId));
      }
    });
    const waiting = async (count: number) => vi.waitFor(async () => {
      const [row] = await db.execute(sql`select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'
          and query like '%from "issues"%' and query like '%for update%'`);
      expect(row.waiting).toBeGreaterThanOrEqual(count);
    }, { timeout: 5000 });
    try {
      await Promise.race([locked, blocker]);
      vi.setSystemTime(started + 300_000);
      first = outbox.service.deliver(outbox.deliveryId); void first.catch(() => undefined);
      await waiting(1);
      if (winner === "new-claim") {
        vi.setSystemTime(started + 360_000);
        second = outbox.service.deliver(outbox.deliveryId); void second.catch(() => undefined);
        await waiting(2);
      }
      release(); await blocker; await first; await second;
      if (winner === "new-claim") {
        expect(outbox.wakeup).toHaveBeenCalledTimes(1);
        expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1 });
      } else {
        expect(outbox.wakeup).not.toHaveBeenCalled();
        if (winner === "delivered") expect((await outbox.delivery()).status).toBe("delivered");
        if (winner === "retargeted") expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: replacementId, attempts: 1 });
        if (winner === "superseded") expect((await outbox.delivery()).status).toBe("superseded");
      }
      expect(await comments(f.runId)).toEqual([]);
    } finally {
      release?.(); await Promise.allSettled([blocker, first, second].filter((value): value is Promise<unknown> => Boolean(value)));
      vi.useRealTimers();
    }
  });

  it("rechecks the fresh delivery when retry holds the child lock before presentation reads", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    const f = await fixture(), outbox = await completion(f);
    const suffix = randomUUID().replaceAll("-", ""), lockId = Number.parseInt(suffix.slice(0, 6), 16) + 1;
    const trigger = `completion_retry_hold_${suffix}`;
    let release!: () => void, acquired!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    let blocker: Promise<unknown> | undefined, presentation: Promise<unknown> | undefined, expiry: Promise<unknown> | undefined;
    try {
      await db.execute(sql.raw(`create function ${trigger}() returns trigger language plpgsql as $$
        begin
          if OLD.id = '${outbox.deliveryId}'::uuid and NEW.target_run_id is null then perform pg_advisory_xact_lock(${lockId}); end if;
          return NEW;
        end $$`));
      await db.execute(sql.raw(`create trigger ${trigger} before update of target_run_id on chat_completion_deliveries for each row execute function ${trigger}()`));
      blocker = db.transaction(async tx => { await tx.execute(sql`select pg_advisory_xact_lock(${lockId}::bigint)`); acquired(); await hold; });
      await Promise.race([locked, blocker]);
      const work = nativeResponsePresentationWork(db), [entry] = await work.load(f.input);
      vi.setSystemTime(started + 300_000);
      expiry = outbox.service.deliver(outbox.deliveryId); void expiry.catch(() => undefined);


      await vi.waitFor(async () => {
        const [row] = await db.execute(sql`select exists (select 1 from pg_locks
          where locktype = 'advisory' and classid = 0 and objid = ${lockId}::oid and not granted
            and database = (select oid from pg_database where datname = current_database())) as waiting`);
        expect(row.waiting).toBe(true);
      }, { timeout: 5000 });
      presentation = work.check(entry); void presentation.catch(() => undefined);
      await vi.waitFor(async () => {
        const [row] = await db.execute(sql`select exists (select 1 from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'
            and query like '%from "issues"%' and query like '%for update%') as waiting`);
        expect(row.waiting).toBe(true);
      }, { timeout: 5000 });
      release(); await blocker; await expiry;
      const [outcome] = await Promise.allSettled([presentation]);
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") expect(outcome.reason.message).toBe("chat_completion_superseded");
      expect(await comments(f.runId)).toEqual([]);
      expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1, responseCommentId: null });
      expect(outbox.wakeup).toHaveBeenCalledTimes(1);
    } finally {
      release?.(); await Promise.allSettled([blocker, presentation, expiry].filter((value): value is Promise<unknown> => Boolean(value)));
      await db.execute(sql.raw(`drop trigger if exists ${trigger} on chat_completion_deliveries`));
      await db.execute(sql.raw(`drop function if exists ${trigger}()`));
      vi.useRealTimers();
    }
  });

  it.each(["within-grace", "at-expiry"])("preserves a Done reassignment's completion event %s and still retries at expiry", async when => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    try {
      const f = await fixture(), outbox = await completion(f), reassignedAgent = randomUUID();
      await db.insert(agents).values({ id: reassignedAgent, companyId: f.companyId, name: "New task owner", adapterType: "paperclip_runner" });
      await db.update(nativeRunResults).set({ canonicalSha256: "invalid-digest" }).where(eq(nativeRunResults.runId, f.runId));
      await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(started + 120_000) }).where(eq(nativeRunFinalizations.runId, f.runId));
      const updated = await issueService(db).update(outbox.taskId, { assigneeAgentId: reassignedAgent });
      expect(updated).toMatchObject({ status: "done", statusVersion: 3, assigneeAgentId: reassignedAgent });
      expect(await outbox.delivery()).toMatchObject({ status: "queued", statusVersion: 2, targetRunId: f.runId, attempts: 0 });
      if (when === "within-grace") {
        await outbox.service.deliver(outbox.deliveryId);
        expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0,
          nextAttemptAt: new Date(started + 120_000) });
        expect(outbox.wakeup).not.toHaveBeenCalled();
      }
      vi.setSystemTime(started + 300_000);
      await outbox.service.deliver(outbox.deliveryId);
      expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1, statusVersion: 2 });
      expect(await comments(f.runId)).toEqual([]);
      expect(outbox.wakeup).toHaveBeenCalledTimes(1);
      expect(await issue(outbox.taskId)).toMatchObject({ status: "done", statusVersion: 3, assigneeAgentId: reassignedAgent });
    } finally { vi.useRealTimers(); }
  });

  it("returns the fresh saved reply receipt after waiting for the child lock", async () => {
    const f = await fixture(), outbox = await completion(f);
    const [saved] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorAgentId: f.agentId, createdByRunId: f.runId, body: f.reply }).returning();
    let release!: () => void, acquired!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const blocker = db.transaction(async tx => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, outbox.taskId)).for("update"); acquired(); await hold;
      await tx.update(chatCompletionDeliveries).set({ status: "delivered", responseCommentId: saved.id })
        .where(eq(chatCompletionDeliveries.id, outbox.deliveryId));
    });
    let reader: Promise<Awaited<ReturnType<typeof existingChatCompletionReply>>> | undefined;
    try {
      await Promise.race([locked, blocker]);
      reader = db.transaction(tx => existingChatCompletionReply(tx, f.runId, f.issueId)); void reader.catch(() => undefined);
      await vi.waitFor(async () => {
        const [row] = await db.execute(sql`select exists (select 1 from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'
            and query like '%from "issues"%' and query like '%for update%') as waiting`);
        expect(row.waiting).toBe(true);
      }, { timeout: 5000 });
      release(); await blocker;
      expect(await reader).toMatchObject({ id: saved.id, body: f.reply, createdByRunId: f.runId });
      expect(await comments(f.runId)).toHaveLength(1);
    } finally { release?.(); await Promise.allSettled([blocker, reader]); }
  });

  it("does not let an old hold shorten a newer claim's lease", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    const f = await fixture(), outbox = await completion(f);
    const notify = nativeResponseNotifications.notifyNativeResponsePresentation;
    let release!: () => void, notified!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { notified = resolve; });
    const spy = vi.spyOn(nativeResponseNotifications, "notifyNativeResponsePresentation").mockImplementationOnce(async (tx, scope) => {
      await notify(tx, scope); notified(); await hold;
    });
    let old: Promise<unknown> | undefined;
    try {


      old = outbox.service.deliver(outbox.deliveryId); void old.catch(() => undefined);
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1), { timeout: 5000 }); await ready;
      vi.setSystemTime(started + 60_000);
      await outbox.service.deliver(outbox.deliveryId);
      expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0,
        nextAttemptAt: new Date(started + 120_000) });
      release(); await old;
      expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0,
        nextAttemptAt: new Date(started + 120_000) });
      expect(outbox.wakeup).not.toHaveBeenCalled();
      expect(await comments(f.runId)).toEqual([]);
    } finally { release?.(); await Promise.allSettled(old ? [old] : []); spy.mockRestore(); vi.useRealTimers(); }
  });

  it("saves a legitimate delayed reply before the fixed limit without another model run", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    try {
      const f = await fixture(), outbox = await completion(f);
      for (const elapsed of [0, 60_000, 120_000, 240_000]) {
        vi.setSystemTime(started + elapsed);
        await outbox.service.deliver(outbox.deliveryId);
        expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0, responseCommentId: null });
        expect(outbox.wakeup).not.toHaveBeenCalled();
      }
      vi.setSystemTime(started + 299_999);
      const work = nativeResponsePresentationWork(db), [entry] = await work.load(f.input);
      await expect(work.check(entry)).resolves.toBeNull();
      const [comment] = await comments(f.runId);
      expect(comment).toMatchObject({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId });
      expect(await issue(f.issueId)).toMatchObject({ status: "in_review", conversationState: "waiting" });
      expect(await outbox.delivery()).toMatchObject({ status: "delivered", targetRunId: f.runId, attempts: 0, responseCommentId: comment.id });
      vi.setSystemTime(started + 300_000);
      await outbox.service.deliver(outbox.deliveryId);
      expect(await comments(f.runId)).toHaveLength(1);
      expect(outbox.wakeup).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("clamps an external native retry deadline to the immutable five-lease presentation limit", async () => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    try {
      const f = await fixture(), outbox = await completion(f);
      await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(started + 86_400_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      await outbox.service.deliver(outbox.deliveryId);
      expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0,
        nextAttemptAt: new Date(started + 300_000) });
      expect(outbox.wakeup).not.toHaveBeenCalled();
      expect(await comments(f.runId)).toEqual([]);
      vi.setSystemTime(started + 300_000);
      await outbox.service.deliver(outbox.deliveryId);
      expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1 });
      expect(outbox.wakeup).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(["digest", "external-context"])("bounds permanent %s declines without sliding, publishing or changing accepted work", async fault => {
    const started = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(started);
    try {
      const f = await fixture(), outbox = await completion(f);
      if (fault === "digest") await db.update(nativeRunResults).set({ canonicalSha256: "invalid-digest" }).where(eq(nativeRunResults.runId, f.runId));
      else {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
        await db.update(heartbeatRuns).set({ contextSnapshot: { ...run.contextSnapshot, externalChatContinuation: true } }).where(eq(heartbeatRuns.id, f.runId));
      }
      const [acceptedBefore] = await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId));
      const work = nativeResponsePresentationWork(db), [entry] = await work.load(f.input);
      for (const elapsed of [0, 60_000, 120_000, 240_000]) {
        vi.setSystemTime(started + elapsed);
        await outbox.service.deliver(outbox.deliveryId);
        await expect(work.check(entry)).resolves.toBeNull();
        expect(await comments(f.runId)).toEqual([]);
        expect(await outbox.delivery()).toMatchObject({ status: "queued", targetRunId: f.runId, attempts: 0,
          responseCommentId: null, nextAttemptAt: new Date(started + Math.min(elapsed + 60_000, 300_000)) });
        expect(outbox.wakeup).not.toHaveBeenCalled();
      }
      vi.setSystemTime(started + 299_999);
      await outbox.service.deliver(outbox.deliveryId);
      expect((await outbox.delivery()).nextAttemptAt).toEqual(new Date(started + 300_000));
      vi.setSystemTime(started + 300_000);
      await outbox.service.deliver(outbox.deliveryId);
      expect(await outbox.delivery()).toMatchObject({ status: "pending", targetRunId: null, attempts: 1, responseCommentId: null });
      expect(outbox.wakeup).toHaveBeenCalledTimes(1);
      expect(await comments(f.runId)).toEqual([]);
      expect((await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, f.runId)))[0]).toEqual(acceptedBefore);
      expect(await issue(outbox.taskId)).toMatchObject({ status: "done", statusVersion: 2 });
    } finally { vi.useRealTimers(); }
  });

  it("finds a committed final Agent Chat turn, persists the exact reply once and only then settles waiting", async () => {
    const f = await fixture();
    expect(await comments(f.runId)).toEqual([]);
    expect(await issue(f.issueId)).toMatchObject({ status: "in_progress", conversationState: "active" });
    const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
    expect(entries).toEqual([expect.objectContaining({ id: f.runId })]);
    await expect(work.check(entries[0])).resolves.toBeNull();
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId })]);
    expect(await issue(f.issueId)).toMatchObject({ status: "in_review", conversationState: "waiting" });
    expect(await work.load(f.input)).toEqual([]);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toHaveLength(1);
  });
  it.each([false, true])("keeps answered turns settled across later chat status versions (previously reassessed=%s)", async historical => {
    const f = await fixture();
    const work = nativeStatusReassessmentWork(db);
    const scope = { companyId: f.companyId, issueId: f.issueId };
    const decisions = () => db.select({ reason: statusDecisions.reasonCode }).from(statusDecisions)
      .where(eq(statusDecisions.runId, f.runId)).orderBy(statusDecisions.decisionVersion);
    const advance = (status: string, conversationState: "active" | "waiting") => db.update(issues)
      .set({ status, conversationState, statusVersion: sql`${issues.statusVersion} + 1` }).where(eq(issues.id, f.issueId));
    await advance("in_progress", "active");
    const [pending] = await work.load(scope);
    expect(pending?.id).toBe(f.runId); // The accepted response is still missing.
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    const [reply] = await comments(f.runId);
    if (historical) {
      // Reproduce the pre-fix audit history with a temporarily missing reply.
      await db.update(issueComments).set({ deletedAt: new Date() }).where(eq(issueComments.id, reply.id));
      await work.check(pending);
      await db.update(issueComments).set({ deletedAt: null }).where(eq(issueComments.id, reply.id));
    } else {
      const receipt = (id: string) => db.update(heartbeatRuns).set({
        resultJson: sql`jsonb_set(${heartbeatRuns.resultJson}, '{presentationDecision,commentId}', to_jsonb(${id}::text))`,
      }).where(eq(heartbeatRuns.id, f.runId));
      for (const invalid of ["malformed-id", f.wakeId]) {
        await receipt(invalid);
        expect(await work.load(scope)).toEqual([expect.objectContaining({ id: f.runId })]);
      }
      await receipt(reply.id);
    }
    const history = await decisions();
    expect(history.map(row => row.reason)).toEqual(historical
      ? ["conversation_turn_finished", "prior_status_terminal_preserved"] : ["conversation_turn_finished"]);
    for (let i = 0; i < 3; i++) {
      await advance("in_progress", "active");
      expect(await work.load(scope)).toEqual([]);
      await advance("in_review", "waiting");
      expect(await work.load(f.input)).toEqual([]);
    }
    await work.check(pending); // A wake that was already queued rechecks eligibility.
    await reconcileNativeFinalizations(db, [f.runId]);
    expect(await decisions()).toEqual(history);
    expect(await comments(f.runId)).toHaveLength(1);

    await advance("blocked", "waiting");
    expect(await work.load(scope)).toEqual([expect.objectContaining({ id: f.runId })]);
    await advance("in_progress", "active");
    await db.insert(issueWorkProducts).values({ ...scope, type: "pull_request", provider: "git",
      title: "New evidence", status: "open" });
    expect(await work.load(scope)).toEqual([expect.objectContaining({ id: f.runId })]);
  });

  it("recovers a server-finished yielded conversation from its completed unknown-channel reply", async () => {
    const f = await fixture(true, { disposition: "yielded", channel: "unknown" });
    expect((await db.select().from(statusDecisions).where(eq(statusDecisions.runId, f.runId)))[0])
      .toMatchObject({ reasonCode: "conversation_turn_finished" });
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, createdByRunId: f.runId })]);
    expect(await issue(f.issueId)).toMatchObject({ status: "in_review", conversationState: "waiting" });
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toHaveLength(1);
  });

  it("presents an invite join link from database run events, never from the redacted run log", async () => {
    // The run log redacts invitation tokens; the person must still receive the
    // working join link, so the reply must come from the stored run events.
    const token = "pcp_invite_FixtureInviteToken-0123456789_abcdefghijklmnopqrstu";
    const reply = `Created the invite.\n\n**Invite link:** [Join Company](http://127.0.0.1:3100/invite/${token})`;
    expect(compactRunLogChunk(reply)).not.toContain(token);
    const f = await fixture(true, { reply, logRef: `${randomUUID()}/${randomUUID()}/redacted-run.ndjson` });
    runLogReads.length = 0;
    const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
    await expect(work.check(entries[0])).resolves.toBeNull();
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: reply, createdByRunId: f.runId })]);
    expect(runLogReads).toEqual([]);
  });
  it("keeps a later user message actionable after recovering the earlier exact reply", async () => {
    const f = await fixture();
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorUserId: f.userId, body: "Another instruction",
      createdAt: new Date("2020-01-01T00:01:00Z") });
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    expect(await comments(f.runId)).toHaveLength(1);
    expect(await issue(f.issueId)).toMatchObject({ status: "in_progress", conversationState: "active" });
  });
  it.each([
    ["failed at setup", "failed", "yielded"], ["running", "running", "yielded"], ["finished", "succeeded", "yielded"],
    ["failed at setup", "failed", "done"], ["failed at setup", "failed", "pending approval"],
  ] as const)(
    "never posts an earlier turn's reply after a later turn of the conversation started (later turn %s, %s)", async (_, status, turn) => {
      // The earlier turn ended without a presented reply. A later turn of the
      // same conversation then started and no longer holds the execution run.
      const f = turn === "pending approval" ? await heldTurn(turn) : await fixture(true, { disposition: turn });
      const [earlier] = await db.select({ createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
      const laterAt = new Date(earlier.createdAt.getTime() + 60_000);
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status, runtimeMode: "native",
        nativeIssueId: f.issueId, responsibleUserId: f.userId, createdAt: laterAt,
        ...(status === "failed" ? { errorCode: "setup_failed", finishedAt: laterAt } : { startedAt: laterAt }),
        ...(status === "succeeded" ? { finishedAt: laterAt } : {}),
        contextSnapshot: { issueId: f.issueId, source: "issue.comment", conversationSessionGeneration: 0 } });
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
      const work = nativeResponsePresentationWork(db);
      for (const entry of await work.load(f.input)) await expect(work.check(entry)).resolves.toBeNull();
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
      expect(await comments(f.runId)).toEqual([]);
    },
  );
  it.each([
    ["a queued wake that has not started", { status: "queued" }, {}],
    ["a discarded queued message", { status: "cancelled", errorCode: "queued_comment_discarded" }, {}],
    ["a context compaction run", { status: "succeeded" }, { contextCompactionRequestId: "compaction-request" }],
  ] as const)("still posts the reply when the only later run is %s", async (_, run, context) => {
    const f = await fixture();
    const [earlier] = await db.select({ createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const laterAt = new Date(earlier.createdAt.getTime() + 60_000);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...run, runtimeMode: "native",
      responsibleUserId: f.userId, createdAt: laterAt,
      ...(run.status === "cancelled" ? { finishedAt: laterAt } : {}),
      ...(run.status === "succeeded" ? { startedAt: laterAt, finishedAt: laterAt } : {}),
      contextSnapshot: { issueId: f.issueId, source: "issue.comment", conversationSessionGeneration: 0, ...context } });
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply })]);
  });
  it("does not duplicate a reply under concurrent recovery", async () => {
    const f = await fixture();
    expect((await Promise.all([recoverCommittedNativeChatResponse(db, f.input), recoverCommittedNativeChatResponse(db, f.input)])).sort())
      .toEqual([false, true]);
    expect(await comments(f.runId)).toHaveLength(1);
  });
  it.each(["skip", "generation", "agent", "user", "execution", "waiting", "turn", "event-run", "session", "channel", "kind", "digest", "partial"])(
    "keeps %s mismatches unchanged instead of publishing an unauthorized or incomplete reply", async fault => {
      const f = await fixture();
      if (["skip", "generation"].includes(fault)) await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId,
        source: "issue.comment", wakeCommentId: f.wakeId, conversationSessionGeneration: fault === "generation" ? 1 : 0,
        ...(fault === "skip" ? { skipIssueComment: true } : {}) } }).where(eq(heartbeatRuns.id, f.runId));
      if (fault === "user") await db.update(heartbeatRuns).set({ responsibleUserId: "another-user" }).where(eq(heartbeatRuns.id, f.runId));
      if (fault === "agent") {
        const other = randomUUID(); await db.insert(agents).values({ id: other, companyId: f.companyId, name: "Other agent" });
        await db.update(issues).set({ conversationAgentId: other, assigneeAgentId: other }).where(eq(issues.id, f.issueId));
      }
      if (fault === "execution") {
        const other = randomUUID(); await db.insert(heartbeatRuns).values({ id: other, companyId: f.companyId, agentId: f.agentId });
        await db.update(issues).set({ executionRunId: other }).where(eq(issues.id, f.issueId));
      }
      if (fault === "waiting") await db.update(issues).set({ executionRunId: null, status: "in_review", conversationState: "waiting" }).where(eq(issues.id, f.issueId));
      if (["turn", "event-run", "session", "channel", "kind"].includes(fault)) {
        const event = structuredClone(f.prpEvent);
        if (fault === "turn") event.turnId = "foreign-turn";
        if (fault === "event-run") event.runId = randomUUID();
        if (fault === "session") event.normalizedSessionId = randomUUID();
        if (fault === "channel") event.payload.channel = "analysis";
        if (fault === "kind") event.payload.kind = "reasoning";
        await db.update(heartbeatRunEvents).set({ payload: { prpEvent: event } }).where(and(eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.seq, 170)));
      }
      if (fault === "digest") await db.update(nativeRunResults).set({ canonicalSha256: "invalid-digest" }).where(eq(nativeRunResults.runId, f.runId));
      if (fault === "partial") await db.update(nativeRunFinalizations).set({ phase: "copying_back" }).where(eq(nativeRunFinalizations.runId, f.runId));
      const before = await issue(f.issueId);
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
      expect(await comments(f.runId)).toEqual([]); expect(await issue(f.issueId)).toEqual(before);
    },
  );
  it.each([false, true])("preserves a selected reply without replacing or resurrecting it (deleted=%s)", async deleted => {
    const f = await fixture();
    const [saved] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
      createdByRunId: f.runId, body: "Already selected", ...(deleted ? { deletedAt: new Date("2020-01-01T00:03:00Z") } : {}) }).returning();
    await db.update(heartbeatRuns).set({ resultJson: { presentationDecision: { commentId: saved.id, commentAction: "create" } } }).where(eq(heartbeatRuns.id, f.runId));
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([saved]);
  });
  it("never crosses company scope and keeps ordinary internal task response recovery intact", async () => {
    const f = await fixture(false);
    await expect(recoverCommittedNativeChatResponse(db, { ...f.input, companyId: randomUUID() })).resolves.toBe(false);
    const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
    expect(entries).toHaveLength(1); await expect(work.check(entries[0])).resolves.toBeNull();
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply })]);
    expect((await issue(f.issueId)).conversationAgentId).toBeNull();
  });
  it.each([
    ["done", { source: "chat:github" }],
    ["needs_review", { source: "chat:github" }],
    ["done", { source: "automation", externalChatContinuation: true }],
  ] as const)("publishes an external-chat task's %s reply when copy-back failure skipped the live path (%j)", async (disposition, context) => {
    // A run woken by an external chat message reaches its accepted final reply,
    // then workspace copy-back fails, so the live completion path never posts
    // it. Presentation recovery must still put that reply on the task.
    const f = await fixture(false, { disposition });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, wakeCommentId: f.wakeId, ...context } })
      .where(eq(heartbeatRuns.id, f.runId));
    const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
    expect(entries).toEqual([expect.objectContaining({ id: f.runId })]);
    await expect(work.check(entries[0])).resolves.toBeNull();
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, createdByRunId: f.runId })]);
    const [run] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.resultJson).toMatchObject({ presentationDecision: { reasonCodes: expect.arrayContaining(["committed_task_response_recovered"]) } });
    expect((run.resultJson as Record<string, unknown>).responsePublication).not.toMatchObject({ state: "failed" });
    expect(await work.load(f.input)).toEqual([]);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toHaveLength(1);
  });
  it("posts a non-GitHub external-chat task reply once with the provider presentation authorization", async () => {
    const f = await fixture(false);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, wakeCommentId: f.wakeId, source: "chat:slack" } })
      .where(eq(heartbeatRuns.id, f.runId));
    presentationAuthorization.override = CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON;
    try {
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    } finally { presentationAuthorization.override = null; }
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply,
      metadata: expect.objectContaining({ authorizationReason: CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON }) })]);
  });
  it.each([false, true])("reuses an external-chat task reply the live path saved without recording it (deleted=%s)", async deleted => {
    const f = await fixture(false);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, wakeCommentId: f.wakeId, source: "chat:github" } })
      .where(eq(heartbeatRuns.id, f.runId));
    const [saved] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
      createdByRunId: f.runId, body: f.reply, ...(deleted ? { deletedAt: new Date("2020-01-01T00:03:00Z") } : {}) }).returning();
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([saved]);
    const [run] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.resultJson).toMatchObject({ presentationDecision: { commentAction: "reuse", commentId: saved.id } });
    expect(await nativeResponsePresentationWork(db).load(f.input)).toEqual([]);
  });
  it.each([false, true])("posts an external-chat task's final answer after an earlier progress comment (deleted=%s)", async deleted => {
    const f = await fixture(false);
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, wakeCommentId: f.wakeId, source: "chat:github" } })
      .where(eq(heartbeatRuns.id, f.runId));
    const [progress] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
      createdByRunId: f.runId, body: "Looking into the review comment now.",
      ...(deleted ? { deletedAt: new Date("2020-01-01T00:03:00Z") } : {}) }).returning();
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    const saved = await comments(f.runId);
    expect(saved).toHaveLength(2);
    expect(saved).toEqual(expect.arrayContaining([progress, expect.objectContaining({ body: f.reply, deletedAt: null })]));
  });
  it("reuses the summary the live path saved when the final message is a structured result", async () => {
    const summary = "A completed hire, with its final message preserved separately.";
    const reply = JSON.stringify({ schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary });
    const f = await fixture(false, { reply });
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, wakeCommentId: f.wakeId, source: "chat:github" } })
      .where(eq(heartbeatRuns.id, f.runId));
    const [saved] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
      createdByRunId: f.runId, body: summary }).returning();
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([saved]);
    const [run] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.resultJson).toMatchObject({ presentationDecision: { commentAction: "reuse", commentId: saved.id } });
  });
  it("recovers a deferred review reply once without resolving the review or rerunning work", async () => {
    const f = await fixture(false, { disposition: "needs_review" });
    const before = await issue(f.issueId);
    const reviews = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId));
    expect(before.status).toBe("in_review");
    expect(reviews).toEqual([expect.objectContaining({ status: "pending" })]);
    expect(await comments(f.runId)).toEqual([]);
    const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
    expect(entries).toHaveLength(1);
    await expect(work.check(entries[0])).resolves.toBeNull();
    expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, createdByRunId: f.runId })]);
    expect(await issue(f.issueId)).toEqual({ ...before, updatedAt: expect.any(Date) });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId))).toEqual(reviews);
    expect(await work.load(f.input)).toEqual([]);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issueId))).toHaveLength(1);
  });
  it.each(["missing-final", "wrong-turn", "digest", "skip-comment"])(
    "keeps deferred review response recovery closed for %s", async fault => {
      const f = await fixture(false, { disposition: "needs_review" });
      if (fault === "missing-final") await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.runId));
      if (fault === "wrong-turn") await db.update(heartbeatRunEvents).set({ payload: { prpEvent: { ...f.prpEvent, turnId: "another-turn" } } })
        .where(and(eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.seq, 170)));
      if (fault === "digest") await db.update(nativeRunResults).set({ canonicalSha256: "invalid-digest" }).where(eq(nativeRunResults.runId, f.runId));
      if (fault === "skip-comment") await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, skipIssueComment: true } }).where(eq(heartbeatRuns.id, f.runId));
      const before = await issue(f.issueId);
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
      expect(await comments(f.runId)).toEqual([]);
      expect(await issue(f.issueId)).toEqual(before);
    },
  );
  it("rolls back a partial reply write without changing the waiting state or consuming recovery", async () => {
    const f = await fixture(), abort = new Error("fixture-commit-aborted");
    const failing = new Proxy(db, { get(target, key) { return key === "transaction"
      ? (callback: Parameters<Db["transaction"]>[0]) => db.transaction(async tx => { await callback(tx); throw abort; })
      : Reflect.get(target, key); } });
    await expect(recoverCommittedNativeChatResponse(failing, f.input)).rejects.toBe(abort);
    expect(await comments(f.runId)).toEqual([]);
    expect(await issue(f.issueId)).toMatchObject({ status: "in_progress", conversationState: "active" });
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
    expect(await comments(f.runId)).toHaveLength(1);
  });

  // A chat turn can end while its task stays held: a resubmitted approval or
  // an execution stage keeps the status, but the turn still answered the
  // person. A restart between the status commit and the live presentation
  // must not lose that answer. The run is saved exactly as the previous
  // release's finalizer saves it, with no presentation recorded yet.
  type Hold = "pending approval" | "approval sent back for revision" | "execution stage" | "own question card"
    | "someone else's confirmation card" | "own connection card";
  async function heldTurn(hold: Hold, disposition: "yielded" | "done" = "yielded") {
    return fixture(true, { disposition, beforeFinalize: async ({ companyId, issueId, runId, agentId }) => {
      if (hold.includes("approval")) {
        const [approval] = await db.insert(approvals).values({ companyId, type: "hire_agent",
          status: hold === "pending approval" ? "pending" : "revision_requested", payload: { name: "Researcher" } }).returning();
        await db.insert(issueApprovals).values({ companyId, issueId, approvalId: approval.id });
      }
      if (hold === "execution stage") await db.update(issues).set({ executionState: { status: "pending" } }).where(eq(issues.id, issueId));
      if (hold === "own question card") {
        await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions", status: "pending",
          sourceRunId: runId, createdByAgentId: agentId, payload: { version: 1, questions: [{ id: "model", prompt: "Which model?",
            selectionMode: "single", required: true, options: [{ id: "flash", label: "Flash" }] }] } });
      }
      // The turn asked for access with a card and also wrote its reply.
      if (hold === "own connection card") await insertConnectionCard({ companyId, issueId, runId, agentId });
      // The board addressed this card to another person; the run did not create it.
      if (hold === "someone else's confirmation card") {
        await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation", status: "pending",
          continuationPolicy: "none", title: "Riley's website proposal", requestedResolverPolicy: "human_only",
          effectiveResolverPolicy: "human_only", resolverPolicyProvenance: "explicit", addresseeUserId: "riley",
          createdByUserId: "local-board", payload: { version: 1, prompt: "Riley: approve creating the website implementation task?" } });
      }
    } });
  }
  it.each([
    ["pending approval", "yielded"], ["approval sent back for revision", "yielded"], ["execution stage", "yielded"],
    ["pending approval", "done"], ["someone else's confirmation card", "yielded"],
    ["own connection card", "yielded"], ["own connection card", "done"],
  ] as const)(
    "recovers a held conversation turn's answer exactly once after a restart: %s (%s)", async (hold, disposition) => {
      const f = await heldTurn(hold, disposition);
      const [decision] = await db.select().from(statusDecisions).where(eq(statusDecisions.runId, f.runId));
      expect(decision.reasonCode).not.toBe("conversation_turn_finished");
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson)
        .not.toHaveProperty("presentationDecision");
      expect(await comments(f.runId)).toEqual([]);
      const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
      expect(entries).toEqual([expect.objectContaining({ id: f.runId })]);
      await expect(work.check(entries[0])).resolves.toBeNull();
      expect(await comments(f.runId)).toEqual([expect.objectContaining({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId })]);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson).toMatchObject({
        presentationDecision: { chosenSource: "final_agent_message", commentAction: "create", commentId: expect.any(String) } });
      expect(await issue(f.issueId)).toMatchObject({ conversationState: "waiting" });
      expect(await work.load(f.input)).toEqual([]);
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
      expect(await comments(f.runId)).toHaveLength(1);
    },
  );
  it("does not repost a held conversation turn's answer that the live path already presented", async () => {
    const f = await heldTurn("pending approval");
    const [saved] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
      createdByRunId: f.runId, body: f.reply }).returning();
    await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
      presentationDecision: { chosenSource: "final_agent_message", commentAction: "create", commentId: saved.id, reasonCodes: [] } })}::jsonb` })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await nativeResponsePresentationWork(db).load(f.input)).toEqual([]);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([saved]);
  });
  it("keeps a held turn's presentation that the previous release's live path already recorded", async () => {
    // Before the live answered rule, a held yielded turn was recorded as a
    // control-plane wait. That decision stands; recovery never re-presents it.
    const f = await heldTurn("pending approval");
    await db.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({
      presentationDecision: { chosenSource: "none", commentAction: "none", reasonCodes: ["yielded_control_plane_wait"] } })}::jsonb` })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await nativeResponsePresentationWork(db).load(f.input)).toEqual([]);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([]);
  });
  it("settles a held conversation turn presented by its own question card without posting its prose", async () => {
    const f = await heldTurn("own question card");
    const cards = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId));
    expect(cards).toEqual([expect.objectContaining({ kind: "ask_user_questions", status: "pending", sourceRunId: f.runId })]);
    const work = nativeResponsePresentationWork(db), entries = await work.load(f.input);
    expect(entries).toEqual([expect.objectContaining({ id: f.runId })]);
    await expect(work.check(entries[0])).resolves.toBeNull();
    expect(await comments(f.runId)).toEqual([]);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson).toMatchObject({
      presentationDecision: { chosenSource: "none", commentAction: "none" } });
    // Settled like the live path: the card is the turn's response.
    expect(await issue(f.issueId)).toMatchObject({ conversationState: "waiting" });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId))).toEqual(cards);
    expect(await work.load(f.input)).toEqual([]);
    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([]);
  });

  async function insertConnectionCard(ids: { companyId: string; issueId: string; runId: string; agentId: string }) {
    const [card] = await db.insert(issueThreadInteractions).values({
      companyId: ids.companyId, issueId: ids.issueId, sourceRunId: ids.runId, createdByAgentId: ids.agentId,
      kind: "connection_intent", status: "pending", effectiveResolverPolicy: "human_only",
      continuationPolicy: "wake_assignee", title: "Connect AWS",
      payload: { version: 1, serviceSlug: "aws", serviceName: "AWS", requestingAgentId: ids.agentId,
        requestingAgentName: "Conversation agent", phase: "requested" },
    }).returning();
    return card;
  }
  // The turn that sends a connection card keeps running so its reply reaches the
  // person. Only the end of the turn parks on the card; questions park at once.
  it("parks a turn on its connection card only when the turn ends", async () => {
    const f = await fixture();
    const card = await insertConnectionCard(f);
    const lookup = { ...f, continuingInteractionIds: [] as string[] };
    expect(await readPendingGovernedWaitInteraction(db, { ...lookup, midTurn: true })).toBeNull();
    expect(await readPendingGovernedWaitInteraction(db, { ...lookup, midTurn: false }))
      .toMatchObject({ id: card.id, title: "Connect AWS" });
    const [question] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      sourceRunId: f.runId, createdByAgentId: f.agentId, kind: "ask_user_questions", status: "pending",
      effectiveResolverPolicy: "human_only", continuationPolicy: "wake_assignee", title: "Choose a region",
      payload: { version: 1, questions: [{ id: "region", prompt: "Which region?", selectionMode: "single",
        required: true, options: [{ id: "us", label: "US" }] }] } }).returning();
    expect(await readPendingGovernedWaitInteraction(db, { ...lookup, midTurn: true })).toMatchObject({ id: question.id });
  });

  async function boardCommentYieldedTurn(scenario: "in_review_prior_card" | "in_progress_wait" | "prior_approval_hold" | "own_question_card") {
    const reply = "Yes — both the blog and docs are live in production.";
    const f = await fixture(false, {
      disposition: "yielded",
      channel: "unknown",
      reply,
      beforeFinalize: async ({ companyId, issueId, runId, agentId }) => {
        const wakeReqId = randomUUID();
        const [comment] = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
        await db.update(issueComments)
          .set({ authorType: "user", updatedAt: comment!.createdAt })
          .where(eq(issueComments.id, comment!.id));
        await db.insert(agentWakeupRequests).values({
          id: wakeReqId,
          companyId,
          agentId,
          source: "automation",
          reason: "issue_commented",
          status: "claimed",
          requestedByActorType: "user",
          requestedByActorId: comment!.authorUserId!,
          runId,
          claimedAt: new Date("2020-01-01T00:01:00Z"),
          payload: { issueId, commentId: comment!.id },
        });
        await db.update(heartbeatRuns)
          .set({ startedAt: new Date("2020-01-01T00:01:00Z"), wakeupRequestId: wakeReqId })
          .where(eq(heartbeatRuns.id, runId));
        if (scenario === "in_review_prior_card") {
          const priorRunId = randomUUID();
          await db.insert(heartbeatRuns).values({
            id: priorRunId, companyId, agentId, nativeIssueId: issueId, status: "succeeded",
            runtimeMode: "native", createdAt: new Date("2019-12-31T23:50:00Z"),
            finishedAt: new Date("2019-12-31T23:55:00Z"),
          });
          await db.insert(issueThreadInteractions).values({
            companyId, issueId, kind: "ask_user_questions", status: "pending",
            sourceRunId: priorRunId, createdByAgentId: agentId,
            createdAt: new Date("2019-12-31T23:54:00Z"),
            payload: {
              version: 1,
              title: "Approve Wave 1 Distribution Go-Live",
              supersedeOnUserComment: false,
              questions: [{ id: "go_live", prompt: "Publish Wave 1?", selectionMode: "single", required: true, options: [{ id: "yes", label: "Yes" }] }],
            },
          });
          await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
        }
        if (scenario === "prior_approval_hold") {
          const [approval] = await db.insert(approvals).values({
            companyId, type: "hire_agent", status: "pending", payload: { name: "Publisher" },
          }).returning();
          await db.insert(issueApprovals).values({ companyId, issueId, approvalId: approval.id });
        }
        if (scenario === "own_question_card") {
          await db.insert(issueThreadInteractions).values({
            companyId, issueId, kind: "ask_user_questions", status: "pending",
            sourceRunId: runId, createdByAgentId: agentId,
            payload: {
              version: 1,
              title: "Choose an output format",
              questions: [{ id: "format", prompt: "Which format?", selectionMode: "single", required: true, options: [{ id: "md", label: "Markdown" }] }],
            },
          });
        }
      },
    });
    return f;
  }

  it.each([
    ["in_review_prior_card", "board_response_wait_superseded", "in_review"],
    ["prior_approval_hold", "governed_response_waiting", "in_review"],
  ] as const)(
    "presents a yielded Board comment answer on an ordinary task when this run created no card (%s)",
    async (scenario, expectedReasonCode, expectedStatus) => {
      const f = await boardCommentYieldedTurn(scenario);
      const [decision] = await db.select().from(statusDecisions).where(eq(statusDecisions.runId, f.runId));
      expect(decision?.reasonCode).toBe(expectedReasonCode);

      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(true);
      expect(await comments(f.runId)).toEqual([
        expect.objectContaining({ body: f.reply, authorAgentId: f.agentId, createdByRunId: f.runId }),
      ]);
      expect(await issue(f.issueId)).toMatchObject({ status: expectedStatus });
      // Idempotent: a second pass must never duplicate the comment.
      await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
      expect(await comments(f.runId)).toHaveLength(1);
    },
  );

  it("reuses the committed comment on an in_progress Board response wait without duplicating", async () => {
    const f = await boardCommentYieldedTurn("in_progress_wait");
    const [decision] = await db.select().from(statusDecisions).where(eq(statusDecisions.runId, f.runId));
    expect(decision?.reasonCode).toBe("board_response_waiting");
    const committed = await comments(f.runId);
    expect(committed).toHaveLength(1);

    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual(committed);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0].resultJson).toMatchObject({
      presentationDecision: { commentAction: "reuse", commentId: committed[0]!.id },
    });
  });

  it("keeps a yielded Board comment run silent when this run created its own pending question card", async () => {
    const f = await boardCommentYieldedTurn("own_question_card");
    const [decision] = await db.select().from(statusDecisions).where(eq(statusDecisions.runId, f.runId));
    expect(decision?.reasonCode).toBe("governed_response_waiting");

    await expect(recoverCommittedNativeChatResponse(db, f.input)).resolves.toBe(false);
    expect(await comments(f.runId)).toEqual([]);
  });
});
