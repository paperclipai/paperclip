import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { agents, agentWakeupRequests, chatEndpoints, chatIdentityLinks, companies, createDb, environmentLeases, heartbeatRuns, issueComments,
  issueRecoveryActions, issues, nativeRunFinalizations } from "@paperclipai/db";
import { runningProcesses } from "../../adapters/index.js";
import { createPostgresRunDispatchAdapter } from "../../modules/run-dispatch/adapters/postgres.js";
import { extractWakeCommentIds, heartbeatService } from "../../services/heartbeat.js";
import { remoteTerminationReceipt } from "../../services/remote-execution-termination.js";
import { createSystemRecovery } from "../../services/system-recovery-state.js";
import { createChatChannelHarness } from "./harness.js";
import { type TestDb, describeEmbeddedPostgres, makeMessage, makeThread } from "./providers.js";

type Source = "linked person" | "unlinked sender" | "person in an agent's wake" | "linked person in an agent's wake";
const SOURCES: Source[] = ["linked person", "unlinked sender", "person in an agent's wake", "linked person in an agent's wake"];

describeEmbeddedPostgres("a message that a refused run carried after a Stop", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });

  async function stoppedTask() {
    const fixture = await h.seedCompany();
    const { companyId, assignedAgentId: agentId, replacementAgentId } = fixture;
    await db.update(companies).set({ defaultResponsibleUserId: "owner-user" }).where(eq(companies.id, companyId));
    const slack = await h.configuredSlackEndpoint(fixture, { linkedBoardUser: true });
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, slack.endpoint.id));
    const { thread } = makeThread({ channelId: "CSTOP", id: "slack:CSTOP:100.1", name: "stop" });
    const deliver = (id: string, text: string, userId: string, mentioned = false) => h.deliverMessage({ callbacks: slack.callbacks,
      endpointId: slack.endpoint.id, thread, trigger: mentioned ? "mention" : "subscribed_message", message: makeMessage({ id, text, userId, mentioned }) });
    await deliver("100.1", "@maya write the report", "UBOARD", true);
    const [conversation] = await h.readChatConversationsByEndpointId(slack.endpoint.id);
    const issueId = conversation!.issueId!;
    const runId = randomUUID(), leaseId = randomUUID(), providerLeaseId = randomUUID(), capacityRunId = randomUUID();
    await db.update(agents).set({ adapterType: "paperclip_runner", status: "running",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } }).where(eq(agents.id, agentId));
    await db.insert(heartbeatRuns).values({ id: capacityRunId, companyId, agentId, status: "running", contextSnapshot: { issueId: randomUUID() } });
    runningProcesses.set(capacityRunId, { child: {} as never, graceSec: 0, processGroupId: null });
    onTestFinished(() => { runningProcesses.delete(capacityRunId); });
    await db.update(issues).set({ status: "in_progress", executionRunId: null }).where(eq(issues.id, issueId));
    const [first] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    const startedAt = new Date(Date.now() - 60_000);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, status: "cancelled", errorCode: "cancelled", createdAt: startedAt, startedAt,
      finishedAt: new Date(), runtimeMode: "native", nativeIssueId: issueId, nativePhase: "observed",
      contextSnapshot: { issueId, wakeCommentIds: [first!.payload?.wakeCommentId] } });
    await db.update(agentWakeupRequests).set({ status: "completed", runId, finishedAt: new Date() }).where(eq(agentWakeupRequests.id, first!.id));

    const stop = (at = new Date()) => db.update(heartbeatRuns).set({ finishedAt: at, resultJson: { workspaceRestoreFailure: "restore_failed",
      workspaceRestoreRecovery: { leaseIds: [leaseId] }, cancellation: { source: "operator", expected: true,
        initiator: { type: "user", id: "owner-user" }, reason: "Stopped", recordedAt: at.toISOString() } } }).where(eq(heartbeatRuns.id, runId));
    async function hold() {
      const lease = { id: leaseId, companyId, issueId, heartbeatRunId: runId, provider: "daytona", providerLeaseId, status: "expired",
        cleanupStatus: "success", releasedAt: new Date(), leasePolicy: "ephemeral" };
      await db.insert(nativeRunFinalizations).values({ companyId, issueId, runId, phase: "terminal_failure" });
      await db.insert(environmentLeases).values({ ...lease, metadata: {
        remoteExecutionTermination: remoteTerminationReceipt(lease, { providerLeaseId, state: "destroyed" }) } });
      await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "resolved",
        ownerType: "system", outcome: "blocked", cause: "native_continuation_requires_reconciliation", fingerprint: randomUUID(),
        nextAction: "Send a message to continue.", evidence: { runId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
          workspaceRestoreRecovery: { leaseIds: [leaseId] }, workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId,
            status: "recovered", stage: "saving_receipts", attempt: 1, attemptLimit: 6, retryable: true, requestIds: [] },
          systemRecovery: { ...createSystemRecovery(runId), state: "complete", phase: "reconcile_effects" } } });
    }

    const heartbeat = heartbeatService(db);
    slack.wakeup.mockImplementation(heartbeat.wakeup);
    async function comment(author: "owner-user" | "agent") {
      const [row] = await db.insert(issueComments).values({ companyId, issueId, body: "Only the summary, please.",
        ...(author === "agent" ? { authorType: "agent" as const, authorAgentId: replacementAgentId } : { authorType: "user" as const, authorUserId: author }) }).returning();
      await heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
        requestedByActorType: author === "agent" ? "agent" : "user", requestedByActorId: author === "agent" ? replacementAgentId : author,
        payload: { issueId, commentId: row!.id }, contextSnapshot: { issueId, taskId: issueId, commentId: row!.id, wakeCommentId: row!.id, wakeReason: "issue_commented" } });
      return row!;
    }
    async function send(source: Source | "own web message") {
      if (source.endsWith("agent's wake")) await comment("agent");
      if (source === "person in an agent's wake" || source === "own web message") return comment("owner-user");
      const text = `Only the summary, please. ${randomUUID()}`;
      await deliver(`200.${Math.floor(Math.random() * 1e6)}`, text, source === "unlinked sender" ? "UGUEST" : "UBOARD");
      return (await h.readIssueCommentsByIssueId(issueId)).find(row => row.body.includes(text))!;
    }
    const runs = () => db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`, sql`${heartbeatRuns.id} <> ${runId}::uuid`)).orderBy(asc(heartbeatRuns.createdAt));
    async function refuse() {
      const [queued] = await runs();
      expect(queued).toMatchObject({ status: "queued" });
      expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId, runId: queued!.id, expectedStatus: "queued", now: new Date() }))
        .toMatchObject({ outcome: "cancelled", errorCode: "execution_reconciliation_required" });
      return queued!;
    }
    const receiptOf = async (commentId: string) => (await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      sql`coalesce(${agentWakeupRequests.payload}->>'commentId', ${agentWakeupRequests.payload}->>'wakeCommentId') = ${commentId}`)))[0]!;
    async function resume(servers = [db]) {
      await db.update(agentWakeupRequests).set({ updatedAt: new Date(Date.now() - 60_000) }).where(eq(agentWakeupRequests.companyId, companyId));
      await Promise.all(servers.flatMap(server => [heartbeatService(server).resumeDeferredExecutionReceipts({ companyId }),
        heartbeatService(server).resumeDeferredExecutionReceipts({ companyId })]));
    }
    return { companyId, agentId, issueId, runId, slack, stop, hold, send, refuse, runs, receiptOf, resume };
  }

  it.each(SOURCES.filter(source => source !== "unlinked sender"))("starts the agent again once for a message from: %s", async source => {
    const t = await stoppedTask();
    await t.stop();
    const message = await t.send(source);
    const before = await t.receiptOf(message.id);
    await t.hold();
    const refused = await t.refuse();

    expect(await t.receiptOf(message.id)).toMatchObject({ id: before.id, status: "deferred_issue_execution", runId: null, error: null,
      requestedByActorType: before.requestedByActorType, requestedByActorId: before.requestedByActorId, idempotencyKey: before.idempotencyKey });
    const other = createDb(h.connectionString);
    onTestFinished(() => other.$client.end());
    await t.resume([db, other]);
    const next = (await t.runs()).filter(run => run.id !== refused.id);
    expect(next).toHaveLength(1);
    expect(extractWakeCommentIds(next[0]!.contextSnapshot)).toEqual([message.id]);
    expect(next[0]!.responsibleUserId).toBe("owner-user");
    await t.resume([db, other]);
    expect((await t.runs()).filter(run => run.id !== refused.id)).toHaveLength(1);
  }, 60_000);

  it.each(SOURCES)("keeps the task stopped when the Stop came after the message from: %s", async source => {
    const t = await stoppedTask();
    await t.stop(new Date(Date.now() - 30_000));
    const message = await t.send(source);
    await t.stop(new Date(message.createdAt.getTime() + 1));
    await t.hold();
    const refused = await t.refuse();
    await t.resume();
    expect((await t.runs()).map(run => run.id)).toEqual([refused.id]);
  }, 60_000);

  it.each(["linked person", "person in an agent's wake"] as Source[])("lets a later Stop win over a saved message from: %s", async source => {
    const t = await stoppedTask();
    await t.stop();
    const message = await t.send(source);
    await t.hold();
    const refused = await t.refuse();
    expect(await t.receiptOf(message.id)).toMatchObject({ status: "deferred_issue_execution" });
    await t.stop(new Date(message.createdAt.getTime() + 1));
    await t.resume();
    expect((await t.runs()).map(run => run.id)).toEqual([refused.id]);
  }, 60_000);

  it.each(["linked person", "unlinked sender", "person in an agent's wake"] as Source[])("does not save a message another run already received from: %s", async source => {
    const t = await stoppedTask();
    await t.stop();
    const message = await t.send(source);
    const [queued] = await t.runs();
    const received = new Date();
    await db.insert(heartbeatRuns).values({ companyId: t.companyId, agentId: t.agentId, issueId: t.issueId, status: "succeeded", runtimeMode: "native",
      nativeIssueId: t.issueId, createdAt: new Date(queued!.createdAt.getTime() + 1), startedAt: received, finishedAt: received,
      contextSnapshot: { issueId: t.issueId, wakeCommentIds: [message.id] } });
    await t.hold();
    await t.refuse();
    expect((await t.receiptOf(message.id)).status).not.toBe("deferred_issue_execution");
  }, 60_000);

  it("leaves the messages of a failed run that nobody stopped to its automatic follow-up", async () => {
    const t = await stoppedTask();
    await t.stop();
    const message = await t.send("person in an agent's wake");
    await t.hold();
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "setup_failed", resultJson: { workspaceRestoreFailure: "restore_failed" } })
      .where(eq(heartbeatRuns.id, t.runId));
    await db.insert(heartbeatRuns).values({ companyId: t.companyId, agentId: t.agentId, issueId: t.issueId, status: "cancelled", errorCode: "cancelled",
      createdAt: new Date(0), startedAt: new Date(0), finishedAt: new Date(1), contextSnapshot: { issueId: t.issueId },
      resultJson: { cancellation: { source: "operator", expected: true, initiator: { type: "user", id: "owner-user" }, reason: "Stopped", recordedAt: new Date(1).toISOString() } } });
    const [queued] = (await t.runs()).filter(run => run.status === "queued");
    await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId: t.companyId, runId: queued!.id, expectedStatus: "queued", now: new Date() });
    expect((await t.receiptOf(message.id)).status).toBe("coalesced");
  }, 60_000);

  it.each([["own web message", "linked person"], ["linked person", "own web message"], ["own web message", "unlinked sender"],
    ["unlinked sender", "own web message"]] as const)("saves both messages of one refused run: %s, then %s", async (...order) => {
    const t = await stoppedTask();
    await t.stop(new Date(Date.now() - 1_000));
    const ids: string[] = [];
    for (const source of order) ids.push((await t.send(source)).id);
    expect(await t.runs()).toHaveLength(1);
    await t.hold();
    const refused = await t.refuse();
    const receipts = await Promise.all(ids.map(t.receiptOf));
    expect(receipts.map(receipt => [receipt.status, receipt.runId, extractWakeCommentIds(receipt.payload?._paperclipWakeContext as Record<string, unknown>)]))
      .toEqual(ids.map(id => ["deferred_issue_execution", null, [id]]));
    const received: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      await t.resume();
      const [next] = (await t.runs()).filter(run => run.id !== refused.id && run.status === "queued");
      if (!next) break;
      received.push(...extractWakeCommentIds(next.contextSnapshot));
      await db.update(heartbeatRuns).set({ status: "succeeded", startedAt: new Date(), finishedAt: new Date() }).where(eq(heartbeatRuns.id, next.id));
      await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.runId, next.id));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, t.issueId));
    }
    expect(received.sort()).toEqual([...ids].sort());
  }, 60_000);

  it.each(["refused", "sent while the task was held"])("keeps an unlinked sender's message waiting like any other, and delivers it once (%s)", async how => {
    const t = await stoppedTask();
    await t.stop();
    if (how !== "refused") await t.hold();
    const message = await t.send("unlinked sender");
    if (how === "refused") { await t.hold(); await t.refuse(); }
    const earlier = (await t.runs()).map(run => run.id);
    expect(await t.receiptOf(message.id)).toMatchObject({ status: "deferred_issue_execution", runId: null, requestedByActorType: "system" });
    await t.resume();
    expect((await t.runs()).map(run => run.id)).toEqual(earlier);

    const reply = await t.send("linked person");
    await t.resume();
    const [next] = (await t.runs()).filter(run => !earlier.includes(run.id));
    expect(extractWakeCommentIds(next!.contextSnapshot)).toEqual([reply.id]);
    await db.update(heartbeatRuns).set({ status: "succeeded", startedAt: new Date(), finishedAt: new Date() }).where(eq(heartbeatRuns.id, next!.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.runId, next!.id));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, t.issueId));
    await t.resume();
    const own = (await t.runs()).filter(run => ![...earlier, next!.id].includes(run.id));
    expect(own.map(run => extractWakeCommentIds(run.contextSnapshot))).toEqual([[message.id]]);
  }, 60_000);
});
