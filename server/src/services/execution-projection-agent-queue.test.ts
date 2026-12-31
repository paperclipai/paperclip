import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, chatActions, chatDeliveries, chatEndpoints, companies, createDb, heartbeatRuns, issues, toolApplications, toolConnections } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import { agentQueuedRunLine, clearAgentQueueLineCache, queuedRunDispatchFacts, worktreeExecutionCutoff } from "./heartbeat/queued-run-line.js";
import { queuedRunDispatchClass } from "./heartbeat/queued-run-dispatch-order.js";
import { issueService } from "./issues.js";

const support = await getEmbeddedPostgresTestSupport();
const now = new Date("2026-11-13T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

(support.supported ? describe : describe.skip)("execution projection: waiting behind the agent's limit", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-queue-projection-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });
  beforeEach(() => clearAgentQueueLineCache());

  async function fixture(options: { maxConcurrentRuns: number; running: number }) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Queue test", issuePrefix: `Q${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Codie", adapterType: "claude_local",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: options.maxConcurrentRuns } } });
    for (let index = 0; index < options.running; index += 1) {
      await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running",
        startedAt: minutesAgo(90), createdAt: minutesAgo(90) });
    }
    async function queue(input: { priority: "critical" | "high" | "medium" | "low"; createdMinutesAgo: number; wakeReason?: string }) {
      const issueId = randomUUID(), runId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: `Task ${input.priority}`, assigneeAgentId: agentId,
        status: "in_progress", priority: input.priority });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "queued", issueId,
        createdAt: minutesAgo(input.createdMinutesAgo),
        contextSnapshot: { issueId, ...(input.wakeReason ? { wakeReason: input.wakeReason } : {}) } });
      return runId;
    }
    return { companyId, agentId, queue };
  }

  it("names the agent, its limit and each run's place in the order dispatch starts them", async () => {
    const f = await fixture({ maxConcurrentRuns: 2, running: 2 });
    // Created oldest first, but dispatch starts a person's retry first, then by priority.
    const lowOld = await f.queue({ priority: "low", createdMinutesAgo: 30 });
    const medium = await f.queue({ priority: "medium", createdMinutesAgo: 20 });
    const critical = await f.queue({ priority: "critical", createdMinutesAgo: 10 });
    const personRetry = await f.queue({ priority: "low", createdMinutesAgo: 5, wakeReason: "task_retry" });

    const projections = await executionProjectionsForRuns(db, f.companyId, [lowOld, medium, critical, personRetry], now);
    const queueOf = (runId: string) => projections.get(runId)?.agentQueue;
    expect(projections.get(critical)).toMatchObject({
      phase: "queued",
      label: "Waiting for Codie",
      cause: "agent_at_capacity",
      agentQueue: { agentId: f.agentId, agentName: "Codie", maxConcurrentRuns: 2, runningCount: 2, position: 2, queuedCount: 4 },
    });
    expect([personRetry, critical, medium, lowOld].map(runId => queueOf(runId)?.position)).toEqual([1, 2, 3, 4]);

    // The position is the dispatch line itself, not a client-side sort.
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([personRetry, critical, medium, lowOld]);
  });

  it("does not claim a run waits on the limit while the agent has a free slot", async () => {
    const f = await fixture({ maxConcurrentRuns: 3, running: 2 });
    const runId = await f.queue({ priority: "high", createdMinutesAgo: 5 });
    const projection = (await executionProjectionsForRuns(db, f.companyId, [runId], now)).get(runId);
    expect(projection).toMatchObject({ phase: "queued", label: "Queued", cause: null });
    expect(projection?.agentQueue).toBeUndefined();

    // Once the limit is full the same run explains the wait.
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } } }).where(eq(agents.id, f.agentId));
    expect((await executionProjectionsForRuns(db, f.companyId, [runId], now)).get(runId)).toMatchObject({
      label: "Waiting for Codie",
      agentQueue: { maxConcurrentRuns: 2, concurrencyConfigurable: true, runningCount: 2, position: 1, queuedCount: 1 },
    });
  });

  it("reports the provider's fixed limit for a queued Dot run", async () => {
    const f = await fixture({ maxConcurrentRuns: 20, running: 1 });
    await db.update(agents).set({ name: "Dot", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } })
      .where(eq(agents.id, f.agentId));
    const runId = await f.queue({ priority: "medium", createdMinutesAgo: 1 });

    const projection = (await executionProjectionsForRuns(db, f.companyId, [runId], now)).get(runId);
    expect(projection?.agentQueue).toMatchObject({ maxConcurrentRuns: 1, concurrencyConfigurable: false, position: 1 });
  });

  it("names the routine's open execution that holds a queued routine task, before the agent's limit", async () => {
    const f = await fixture({ maxConcurrentRuns: 20, running: 0 });
    const routineId = randomUUID();
    const holderIssueId = randomUUID(), holderRunId = randomUUID();
    const waitingIssueId = randomUUID(), waitingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: holderRunId, companyId: f.companyId, agentId: f.agentId, status: "running",
      startedAt: minutesAgo(18), createdAt: minutesAgo(30), issueId: holderIssueId, contextSnapshot: { issueId: holderIssueId } });
    await db.insert(issues).values([
      { id: holderIssueId, companyId: f.companyId, identifier: "Q-3093", title: "Nightly test gardening", status: "in_progress",
        assigneeAgentId: f.agentId, originKind: "routine_execution", originId: routineId, executionRunId: holderRunId },
      { id: waitingIssueId, companyId: f.companyId, identifier: "Q-3636", title: "Nightly test gardening", status: "in_progress",
        assigneeAgentId: f.agentId, originKind: "routine_execution", originId: routineId },
    ]);
    await db.insert(heartbeatRuns).values({ id: waitingRunId, companyId: f.companyId, agentId: f.agentId, status: "queued",
      createdAt: minutesAgo(8), issueId: waitingIssueId, contextSnapshot: { issueId: waitingIssueId } });

    expect((await executionProjectionsForRuns(db, f.companyId, [waitingRunId], now)).get(waitingRunId)).toMatchObject({
      phase: "queued",
      label: "Waiting for Q-3093 to finish",
      cause: "routine_execution_in_progress",
    });
    // The holder's own run is not waiting on itself.
    expect((await executionProjectionsForRuns(db, f.companyId, [holderRunId], now)).get(holderRunId)?.cause).not.toBe("routine_execution_in_progress");

    // A private holder is not named to readers of the waiting task.
    await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, holderIssueId));
    const privateHold = (await executionProjectionsForRuns(db, f.companyId, [waitingRunId], now)).get(waitingRunId);
    expect(privateHold).toMatchObject({ label: "Waiting for another task in this routine to finish", cause: "routine_execution_in_progress" });
    expect(JSON.stringify(privateHold)).not.toContain("Q-3093");
    await db.update(issues).set({ visibility: "open" }).where(eq(issues.id, holderIssueId));

    // Once the holder closes, the routine slot is free and the run is plainly queued.
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, holderIssueId));
    expect((await executionProjectionsForRuns(db, f.companyId, [waitingRunId], now)).get(waitingRunId)).toMatchObject({
      label: "Queued", cause: null,
    });
  });

  it("leaves out queued runs that a preview worktree's cutoff keeps from starting", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const copiedOld = await f.queue({ priority: "critical", createdMinutesAgo: 120 });
    const fresh = await f.queue({ priority: "low", createdMinutesAgo: 5 });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now, { cutoff: null })).toEqual([copiedOld, fresh]);
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now, { cutoff: minutesAgo(60) })).toEqual([fresh]);
    // Outside a worktree there is no cutoff and no settings read.
    expect(await worktreeExecutionCutoff(db, {})).toBeNull();
  });

  it("keeps a deep queue's place in line to a few reads, not one per run", async () => {
    const f = await fixture({ maxConcurrentRuns: 20, running: 20 });
    const runIds: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      runIds.push(await f.queue({ priority: (["critical", "high", "medium", "low"] as const)[index % 4], createdMinutesAgo: 300 - index,
        ...(index % 9 === 0 ? { wakeReason: "issue_continuation_needed" } : {}) }));
    }
    const started = performance.now();
    const projections = await executionProjectionsForRuns(db, f.companyId, runIds, now);
    const elapsedMs = performance.now() - started;
    const positions = runIds.map(runId => projections.get(runId)?.agentQueue?.position).sort((a, b) => a! - b!);
    expect(positions).toEqual(runIds.map((_, index) => index + 1));
    expect(projections.get(runIds[0]!)?.agentQueue?.queuedCount).toBe(300);
    // Generous bound for slow CI; the ordering itself is O(n log n).
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("starts a direct person assignment before inherited task-tree work, and keeps the person's tree ahead of agent work", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const task = async (input: { createdByUserId?: string; parentId?: string }) => {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Task", assigneeAgentId: f.agentId, status: "todo",
        priority: "medium", parentId: input.parentId ?? null, createdByUserId: input.createdByUserId ?? null,
        createdByAgentId: input.createdByUserId ? null : f.agentId });
      return issueId;
    };
    const queueOn = async (issueId: string, wakeReason: string, createdMinutesAgo: number, byPerson = false) => {
      const runId = randomUUID();
      const wakeupRequestId = byPerson ? randomUUID() : null;
      if (wakeupRequestId) await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: f.companyId,
        agentId: f.agentId, source: "assignment", reason: wakeReason, requestedByActorType: "user", requestedByActorId: "board-user" });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status: "queued", issueId,
        wakeupRequestId, createdAt: minutesAgo(createdMinutesAgo), contextSnapshot: { issueId, wakeReason } });
      return runId;
    };
    const personRoot = await task({ createdByUserId: "board-user" });
    const child = await task({ parentId: personRoot });
    const grandchild = await task({ parentId: child });
    const agentRoot = await task({});
    const agentChild = await task({ parentId: agentRoot });
    const agentTreeWork = await queueOn(agentChild, "issue_assigned", 50);
    const subtask = await queueOn(grandchild, "issue_assigned", 40);
    const parentResume = await queueOn(personRoot, "issue_children_completed", 30);
    const newAssignment = await queueOn(await task({ createdByUserId: "board-user" }), "issue_assigned", 5, true);

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([newAssignment, subtask, parentResume, agentTreeWork]);
  });

  it("keeps a clean task continuation in the person tier behind direct requests and ahead of failure recovery", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const personTask = async (status: "todo" | "in_progress") => {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Task", assigneeAgentId: f.agentId, status,
        priority: "medium", createdByUserId: "board-user" });
      return issueId;
    };
    const sourceRun = async (issueId: string, status: "succeeded" | "failed", context: Record<string, unknown> = {}) => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status, issueId,
        createdAt: minutesAgo(80), startedAt: minutesAgo(80), finishedAt: minutesAgo(70),
        contextSnapshot: { issueId, wakeReason: "issue_assigned", ...context } });
      return runId;
    };
    const queued = async (issueId: string, createdMinutesAgo: number, context: Record<string, unknown>,
      input: { retryOfRunId?: string; byPerson?: boolean } = {}) => {
      const runId = randomUUID();
      const wakeupRequestId = input.byPerson ? randomUUID() : null;
      if (wakeupRequestId) await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: f.companyId,
        agentId: f.agentId, source: "assignment", reason: "issue_assigned", requestedByActorType: "user", requestedByActorId: "board-user" });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: f.agentId, status: "queued", issueId,
        wakeupRequestId, retryOfRunId: input.retryOfRunId ?? null, createdAt: minutesAgo(createdMinutesAgo),
        contextSnapshot: { issueId, ...context } });
      return runId;
    };
    const loopContinuation = (sourceRunId: string) => ({ wakeReason: "issue_continuation_needed",
      livenessContinuationReason: "agent_tool_call_loop", livenessContinuationSourceRunId: sourceRunId });

    const loopTask = await personTask("in_progress");
    const continuation = await queued(loopTask, 10, loopContinuation((await sourceRun(loopTask, "succeeded")).toUpperCase()));
    const [alone] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, continuation));
    const { facts: [aloneFacts] } = await queuedRunDispatchFacts(db, { agent: { id: f.agentId, companyId: f.companyId },
      queuedRuns: [alone!], dependencyReadiness: new Map(), issueById: new Map([[loopTask, { status: "in_progress", priority: "medium",
        createdByUserId: "board-user" }]]), now });
    expect(aloneFacts!.cleanContinuation).toBe(true);
    expect(queuedRunDispatchClass(aloneFacts!, now)).toBe("person");
    const retryTask = await personTask("in_progress");
    const failedRun = await sourceRun(retryTask, "failed");
    const failureRetry = await queued(retryTask, 20, { ...loopContinuation(failedRun), retryReason: "issue_continuation_needed" },
      { retryOfRunId: failedRun });
    const chainTask = await personTask("in_progress");
    const chained = await queued(chainTask, 15, loopContinuation(await sourceRun(chainTask, "succeeded",
      { wakeReason: "issue_continuation_needed", livenessContinuationReason: "agent_tool_call_loop" })));
    const failedSourceTask = await personTask("in_progress");
    const afterFailure = await queued(failedSourceTask, 12, loopContinuation(await sourceRun(failedSourceTask, "failed")));
    const people = [await queued(await personTask("todo"), 2, { wakeReason: "issue_assigned" }, { byPerson: true }),
      await queued(await personTask("todo"), 1, { wakeReason: "issue_assigned" }, { byPerson: true })];

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const line = await agentQueuedRunLine(db, issueService(db), agent!, now);
    expect(line.slice(0, 3)).toEqual([...people, continuation]);
    expect(line.slice(3).sort()).toEqual([failureRetry, chained, afterFailure].sort());
  });

  it("leaves running runs and other companies' runs out of the line", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const mine = await f.queue({ priority: "medium", createdMinutesAgo: 5 });
    const other = await fixture({ maxConcurrentRuns: 1, running: 1 });
    await other.queue({ priority: "critical", createdMinutesAgo: 50 });
    const projection = (await executionProjectionsForRuns(db, f.companyId, [mine], now)).get(mine);
    expect(projection?.agentQueue).toMatchObject({ position: 1, queuedCount: 1, runningCount: 1 });
  });
  it("dispatches and displays an in-review user reply before background work on a person's task", async () => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const background = await f.queue({ priority: "high", createdMinutesAgo: 20 });
    const reply = await f.queue({ priority: "low", createdMinutesAgo: 1, wakeReason: "issue_commented" });
    const [backgroundRun, replyRun] = await Promise.all([background, reply].map(async id =>
      (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!));
    await db.update(issues).set({ createdByUserId: "user-1" }).where(eq(issues.id, backgroundRun!.issueId!));
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, replyRun!.issueId!));
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId,
      runId: reply, source: "automation", status: "coalesced", requestedByActorType: "user", requestedByActorId: "user-1" });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual([reply, background]);
    const projections = await executionProjectionsForRuns(db, f.companyId, [background, reply], now);
    expect(projections.get(reply)?.agentQueue?.position).toBe(1);
    expect(projections.get(background)?.agentQueue?.position).toBe(2);
  });

  it.each([
    { message: "a guest's chat message", kind: "inbound_wakeup", event: {}, actor: "system", joined: false, first: true },
    { message: "a guest's chat message that joined a queued run", kind: "inbound_wakeup", event: {}, actor: "system", joined: true, first: true },
    { message: "a retry of a guest's chat run", kind: "failed_run_retry", event: {}, actor: "system", joined: false, first: false },
    { message: "a chat message saved without an actor", kind: "inbound_wakeup", event: {}, actor: null, joined: false, first: false },
    { message: "a joined chat message saved under an agent actor", kind: "inbound_wakeup", event: {}, actor: "agent", joined: true, first: false },
    { message: "a member's GitHub mention", kind: "inbound_wakeup", event: { githubManual: {} }, actor: "user", joined: false, first: true },
    { message: "a guest's GitHub mention", kind: "inbound_wakeup", event: { githubManual: {} }, actor: "system", joined: false, first: true },
    ...["githubAutomatic", "githubIssue"].flatMap(marker => ["system", "user"].flatMap(actor => [false, true].map(joined => ({
      message: `a ${marker} event saved under a ${actor} actor${joined ? " that joined a queued run" : ""}`,
      kind: "inbound_wakeup", event: { [marker]: {} }, actor, joined, first: false })))),
  ])("counts $message as a direct request: $first", async ({ kind, event, actor, joined, first }) => {
    const f = await fixture({ maxConcurrentRuns: 1, running: 1 });
    const chat = await f.queue({ priority: "high", createdMinutesAgo: 10, wakeReason: "External chat message received" });
    const assignment = await f.queue({ priority: "low", createdMinutesAgo: 5, wakeReason: "issue_assigned" });
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, runId: assignment,
      source: "assignment", status: "queued", requestedByActorType: "user", requestedByActorId: "board-user" });
    const [application] = await db.insert(toolApplications).values({ companyId: f.companyId, name: "Chat", type: "chat" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: f.companyId, applicationId: application!.id,
      name: "Chat", uid: randomUUID(), transport: "chat_sdk", connectionPurpose: "channel" }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({ companyId: f.companyId, connectionId: connection!.id,
      assignedAgentId: f.agentId, provider: "slack", publicId: randomUUID(), status: "active" }).returning();
    const [delivery] = await db.insert(chatDeliveries).values({ companyId: f.companyId, endpointId: endpoint!.id,
      providerEventId: chat, deduplicationKey: chat, eventKind: "message", normalizedEvent: event, state: "processed" }).returning();
    const [action] = await db.insert(chatActions).values({ companyId: f.companyId, endpointId: endpoint!.id,
      deliveryId: delivery!.id, kind, providerActionId: chat, status: "processed" }).returning();
    await db.insert(agentWakeupRequests).values({ id: action!.id, companyId: f.companyId, agentId: f.agentId,
      runId: joined ? chat : null, source: "assignment", status: joined ? "coalesced" : "queued",
      requestedByActorType: actor, requestedByActorId: "chat-author" });
    if (!joined) await db.update(heartbeatRuns).set({ wakeupRequestId: action!.id }).where(eq(heartbeatRuns.id, chat));

    const expected = first ? [chat, assignment] : [assignment, chat];
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(await agentQueuedRunLine(db, issueService(db), agent!, now)).toEqual(expected);
    const projections = await executionProjectionsForRuns(db, f.companyId, [chat, assignment], now);
    expect(expected.map(id => projections.get(id)?.agentQueue?.position)).toEqual([1, 2]);
    const queuedRuns = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.id, [chat, assignment]));
    const { facts } = await queuedRunDispatchFacts(db, { agent: agent!, queuedRuns, dependencyReadiness: new Map(), issueById: new Map(), now });
    expect(new Map(facts.map(fact => [fact.id, fact.askedDirectly]))).toEqual(new Map([[chat, first], [assignment, true]]));
  });
});
