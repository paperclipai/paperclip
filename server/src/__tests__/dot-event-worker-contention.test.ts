import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { agents, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments, heartbeatRuns, issueComments, issues, issueThreadInteractions, mcpEventDeliveries, mcpEventSubscriptions, nativeRunFinalizations, scheduledBoardPosts } from "@paperclipai/db";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications, receiveDatabaseWorkNotification, subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeliveryWorkCoordinator, DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";
import { createScheduledBoardPostsWorker } from "../services/headless-events-schedules-interactions.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { insertIssueComment } from "../services/issue-comment-writes.js";
import { webhookSignature } from "../services/public-mcp/event-webhooks.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import { fixture, offeredNativeReview, setDotRunnerDb } from "./helpers/dot-runner-harness.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let local: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  local = await startEmbeddedPostgresTestDatabase("dot-event-worker-contention-");
  db = createDb(local.connectionString);
  setDotRunnerDb(db);
  await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true });
}, 120_000);

beforeEach(() => vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64")));
afterEach(() => vi.unstubAllEnvs());

afterAll(async () => {
  await db?.$client.end({ timeout: 1 });
  await local?.cleanup();
});

const waitingForBinding = (pid: number) => sql`exists (
  select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid)) and query like '%dot_agent_bindings%'
)`;

async function offer(f: Awaited<ReturnType<typeof fixture>>) {
  const { id: companyId } = f.company;
  const { id: agentId } = f.agent;
  const runId = randomUUID();
  const normalizedSessionId = randomUUID();
  const [issue] = await db.insert(issues).values({
    companyId, title: "Synthetic Dot worker contention", status: "in_progress", assigneeAgentId: agentId,
    responsibleUserId: f.userId, executionRunId: null,
  }).returning();
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, status: "running", runtimeMode: "native",
    driverKind: "openai_dot_mcp", nativeIssueId: issue!.id, nativeSessionId: normalizedSessionId,
    nativePhase: "turn_running", responsibleUserId: f.userId,
  });
  await db.update(issues).set({ checkoutRunId: runId, executionRunId: runId }).where(eq(issues.id, issue!.id));
  await db.insert(nativeRunFinalizations).values({
    runId, companyId, issueId: issue!.id, phase: "running", controllerGeneration: 1,
    leaseExpiresAt: new Date(Date.now() + 600_000),
  });
  const port = f.broker.port({
    binding: { companyId, agentId, runId, issueId: issue!.id },
    provider: { kind: "openai_dot", binding: f.snapshot },
  });
  const binding = {
    companyId, agentId, runId, normalizedSessionId, turnId: randomUUID(), assignmentRevision: 1,
    bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration,
  };
  return {
    issueId: issue!.id,
    runId,
    revoke: () => port.dispatch({ sourceEventId: "stop_" + randomUUID(), payload: { kind: "authority_revoked", binding } }),
    publish: () => port.dispatch({ sourceEventId: "offer_" + randomUUID(), payload: {
      kind: "assignment", binding, tools: [], acceptByUnixMs: Date.now() + 600_000,
      expiresAtUnixMs: Date.now() + 3_600_000,
    } }),
    deliveries: () => db.select({ attempts: mcpEventDeliveries.attempts, outcome: mcpEventDeliveries.outcome })
      .from(mcpEventDeliveries)
      .innerJoin(dotMailboxItems, eq(mcpEventDeliveries.mailboxItemId, dotMailboxItems.id))
      .innerJoin(dotRunnerAssignments, eq(dotMailboxItems.assignmentId, dotRunnerAssignments.id))
      .where(eq(dotRunnerAssignments.runId, runId)),
  };
}

it.each(["current", "checkout only", "execution only", "stopped", "Stop requested", "lost checkout", "reassigned",
  "hidden", "expired", "turn_stopping"] as const)(
  "rechecks Dot work before retry after the first callback fails (%s)",
  async state => {
    const f = await fixture({}, db);
    const work = await offer(f);
    let now = Date.now();
    const calls: string[] = [];
    const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
      enableDotRunner: true,
      now: () => now,
      fetch: async (_url, init) => {
        const event = JSON.parse(String(init.body));
        if (event.data.bindingId !== f.snapshot.bindingId) return new Response(null, { status: 204 });
        expect(event.data.kind).toBe("assignment");
        calls.push(event.eventId);
        return new Response(null, { status: calls.length === 1 ? 503 : 204 });
      },
    });
    try {
      await work.publish();
      await worker.tick();
      expect(await work.deliveries()).toEqual([{ attempts: 1, outcome: "http_503" }]);
      expect(calls).toHaveLength(1);

      switch (state) {
        case "checkout only":
          await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, work.issueId));
          break;
        case "execution only":
          await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, work.issueId));
          break;
        case "stopped":
          await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, work.runId));
          break;
        case "Stop requested":
          await db.update(heartbeatRuns).set({ resultJson: { startupCancellation: { reason: "user" } } }).where(eq(heartbeatRuns.id, work.runId));
          break;
        case "lost checkout":
          await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, work.issueId));
          break;
        case "reassigned": {
          const [another] = await db.insert(agents).values({ companyId: f.company.id, name: "New assignee", status: "idle" }).returning();
          await db.update(issues).set({ assigneeAgentId: another!.id }).where(eq(issues.id, work.issueId));
          break;
        }
        case "hidden":
          await db.update(issues).set({ hiddenAt: new Date(now) }).where(eq(issues.id, work.issueId));
          break;
        case "expired":
          await db.update(dotRunnerAssignments).set({ expiresAt: new Date(now + 1_000) }).where(eq(dotRunnerAssignments.runId, work.runId));
          break;
        case "turn_stopping":
          await db.update(heartbeatRuns).set({ nativePhase: "turn_stopping" }).where(eq(heartbeatRuns.id, work.runId));
          break;
      }
      const stillOwned = state === "current" || state === "checkout only" || state === "execution only";
      if (stillOwned || state === "lost checkout" || state === "reassigned") {
        const [assignment] = await db.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments)
          .where(eq(dotRunnerAssignments.runId, work.runId));
        const read = f.broker.read(f.principal, assignment!.id);
        if (stillOwned) await expect(read).resolves.toMatchObject({ assignmentId: assignment!.id });
        else await expect(read).rejects.toThrow("no longer owns this task");
      }

      now += 2_000;
      await worker.tick();

      if (stillOwned) {
        expect(calls).toEqual([calls[0], calls[0]]);
        expect(await work.deliveries()).toEqual([{ attempts: 2, outcome: "delivered_waiting_for_pickup" }]);
      } else {
        expect(await work.deliveries()).toEqual([{ attempts: 2, outcome: "filtered" }]);
        expect(calls).toHaveLength(1);
      }
    } finally {
      await worker.stop();
    }
  },
);

it("filters a queued assignment after Stop while still delivering authority revocation to each Dot callback", async () => {
  const f = await fixture({}, db);
  const work = await offer(f);
  await f.events.subscribe(f.principal, {
    ...f.subscription, delivery: { ...f.subscription.delivery, url: "https://example.com/dot-stop-hook" },
  });
  const receiver = Promise.withResolvers<void>();
  const calls: string[] = [];
  const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    fetch: async (_url, init) => {
      const event = JSON.parse(String(init.body));
      if (event.data.bindingId !== f.snapshot.bindingId) return new Response(null, { status: 204 });
      calls.push(event.data.kind);
      if (calls.length === 1) await receiver.promise;
      return new Response(null, { status: 204 });
    },
  });
  try {
    await work.publish();
    const pass = worker.tick();
    await vi.waitFor(() => expect(calls).toEqual(["assignment"]), { interval: 10, timeout: 3_000 });
    expect(await work.deliveries()).toHaveLength(2);
    await db.update(heartbeatRuns).set({ nativePhase: "turn_stopping" }).where(eq(heartbeatRuns.id, work.runId));
    await work.revoke();
    receiver.resolve();
    await pass;
    await worker.tick();
    expect(calls).toEqual(["assignment", "authority_revoked", "authority_revoked"]);
  } finally {
    receiver.resolve();
    await worker.stop();
  }
});

it("retires the scheduled Dot reminder without adding another mailbox reference once the task is hidden", async () => {
  const f = await fixture({}, db);
  const work = await offer(f);
  let now = Date.now();
  const calls: string[] = [];
  const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    now: () => now,
    fetch: async (_url, init) => {
      const event = JSON.parse(String(init.body));
      if (event.data.bindingId === f.snapshot.bindingId) calls.push(event.data.kind);
      return new Response(null, { status: 204 });
    },
  });
  try {
    await work.publish();
    await worker.tick();
    expect(calls).toEqual(["assignment"]);
    expect(await work.deliveries()).toEqual([{ attempts: 1, outcome: "delivered_waiting_for_pickup" }]);

    await db.update(issues).set({ hiddenAt: new Date(now) }).where(eq(issues.id, work.issueId));
    now += 45_000;
    await worker.tick();
    await worker.tick();

    expect(await work.deliveries()).toEqual([{ attempts: 1, outcome: "delivered" }]);
    expect(calls).toEqual(["assignment"]);
  } finally {
    await worker.stop();
  }
});

it.each([true, false])("sends a tool receipt callback only while its work is open (settled=%s)", async settled => {
  const f = await fixture({}, db);
  const work = await offer(f);
  let now = Date.now();
  const calls: string[] = [];
  const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    now: () => now,
    fetch: async (_url, init) => {
      const event = JSON.parse(String(init.body));
      if (event.data.bindingId === f.snapshot.bindingId) calls.push(event.data.kind);
      return new Response(null, { status: 204 });
    },
  });
  try {
    await work.publish();
    await worker.tick();
    const [assignment] = await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date(now) })
      .where(eq(dotRunnerAssignments.runId, work.runId)).returning();
    const [receipt] = await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment!.id, kind: "operation_result",
      sourceEventId: `receipt-${randomUUID()}`, references: { assignmentId: assignment!.id, requestId: randomUUID() } }).returning();
    now += 1_000;
    await worker.tick();
    expect(calls).toEqual(["assignment"]);
    if (settled) await db.update(dotRunnerAssignments).set({ status: "settled", settledAt: new Date(now) })
      .where(eq(dotRunnerAssignments.id, assignment!.id));
    now += 5_000;
    await worker.tick();
    expect(calls).toEqual(settled ? ["assignment"] : ["assignment", "operation_result"]);
    const [delivery] = await db.select({ outcome: mcpEventDeliveries.outcome }).from(mcpEventDeliveries)
      .where(eq(mcpEventDeliveries.mailboxItemId, receipt!.id));
    expect(delivery).toEqual({ outcome: settled ? "filtered" : "delivered" });
  } finally {
    await worker.stop();
  }
});

it.each([false, true])("only retries a follow-up callback for an unread correction (consumed=%s)", async consumed => {
  const f = await fixture({}, db);
  const work = await offer(f);
  let now = Date.now();
  const callbacks: string[] = [];
  const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    now: () => now,
    fetch: async (_url, init) => {
      const event = JSON.parse(String(init.body));
      if (event.data.bindingId !== f.snapshot.bindingId || event.data.kind !== "follow_up") return new Response(null, { status: 204 });
      callbacks.push(event.eventId);
      return new Response(null, { status: callbacks.length === 1 ? 503 : 204 });
    },
  });
  try {
    await work.publish();
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptBy: new Date(now - 1) }).where(eq(dotRunnerAssignments.runId, work.runId));
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: work.issueId, authorUserId: f.userId, body: "Correction" });
    await worker.tick();
    expect(callbacks).toHaveLength(1);
    const [item] = await db.select().from(dotMailboxItems).where(and(
      eq(dotMailboxItems.bindingId, f.snapshot.bindingId), eq(dotMailboxItems.kind, "follow_up"),
    ));
    if (consumed) await db.update(dotMailboxItems).set({ references: { ...item!.references, consumed: true } }).where(eq(dotMailboxItems.id, item!.id));
    now += 2_000;
    await worker.tick();
    const [delivery] = await db.select({ attempts: mcpEventDeliveries.attempts, outcome: mcpEventDeliveries.outcome })
      .from(mcpEventDeliveries).where(eq(mcpEventDeliveries.mailboxItemId, item!.id));
    expect(delivery).toEqual({ attempts: 2, outcome: consumed ? "filtered" : "delivered" });
    expect(callbacks).toEqual(consumed ? [callbacks[0]] : [callbacks[0], callbacks[0]]);
  } finally {
    await worker.stop();
  }
});

it.each(["pending", "lost review checkout", "changed decision", "resolved by this run"] as const)(
  "checks the current completion review owner before retrying its Dot callback (%s)",
  async state => {
    const { f, run, issueId, assignment, interaction, contextSnapshot } = await offeredNativeReview("openai_dot", db);
    let now = Date.now();
    const calls: string[] = [];
    const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
      enableDotRunner: true,
      now: () => now,
      fetch: async (_url, init) => {
        const event = JSON.parse(String(init.body));
        if (event.data.bindingId !== f.snapshot.bindingId) return new Response(null, { status: 204 });
        expect(event.data.kind).toBe("assignment");
        calls.push(event.eventId);
        return new Response(null, { status: calls.length === 1 ? 503 : 204 });
      },
    });
    try {
      await worker.tick();
      expect(calls).toHaveLength(1);
      if (state === "lost review checkout" || state === "resolved by this run") {
        await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      }
      if (state === "changed decision") {
        await db.update(heartbeatRuns).set({ contextSnapshot: { ...contextSnapshot, nativeReviewDecisionId: randomUUID() } })
          .where(eq(heartbeatRuns.id, run.id));
      }
      if (state === "resolved by this run") {
        await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByAgentId: f.agent.id, resolvedByRunId: run.id })
          .where(eq(issueThreadInteractions.id, interaction!.id));
      }
      now += 2_000;
      await worker.tick();
      const [delivery] = await db.select({ outcome: mcpEventDeliveries.outcome }).from(mcpEventDeliveries)
        .innerJoin(dotMailboxItems, eq(mcpEventDeliveries.mailboxItemId, dotMailboxItems.id))
        .where(eq(dotMailboxItems.assignmentId, assignment.id));
      const valid = state === "pending" || state === "resolved by this run";
      expect(delivery?.outcome).toBe(valid ? "delivered_waiting_for_pickup" : "filtered");
      expect(calls).toEqual(valid ? [calls[0], calls[0]] : [calls[0]]);
    } finally {
      await worker.stop();
    }
  },
);

it.each(["already due", "with a later retry", "during pagination"] as const)(
  "delivers an independent Dot offer while preserving same-binding callback order (%s)",
  async scenario => {
    const older = await fixture({}, db);
    const newer = await fixture({}, db);
    const retrying = scenario === "with a later retry" ? await fixture({}, db) : undefined;
    const bulk = scenario === "during pagination" ? await fixture({}, db) : undefined;
    const received: number[] = [];
    await older.events.subscribe(older.principal, {
      ...older.subscription, delivery: { ...older.subscription.delivery, url: "https://example.com/dot-second-hook" },
    });
    const olderOffer = await offer(older);
    const newerOffer = await offer(newer);
    const retryingOffer = retrying ? await offer(retrying) : undefined;
    const { promise: firstResponse, resolve: finishFirst } = Promise.withResolvers<void>();
    const { promise: secondResponse, resolve: finishSecond } = Promise.withResolvers<void>();
    const olderBindingId = older.snapshot.bindingId;
    const newerBindingId = newer.snapshot.bindingId;
    const retryingBindingId = retrying?.snapshot.bindingId;
    const recentCalls = [olderBindingId, newerBindingId, olderBindingId];
    const expected = retryingBindingId ? [retryingBindingId, ...recentCalls, retryingBindingId] : recentCalls;
    const olderCallbacks: string[] = [];
    const retryEvents: Array<{ id: string; at: number }> = [];
    const calls: string[] = [];
    const workerErrors: unknown[] = [];
    const startedAt = Date.now();
    let now = startedAt;
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => workerErrors.push(error) });
    const events = createPublicMcpEvents(db, older.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
      enableDotRunner: true,
      now: () => now,
      fetch: async (_url, init) => {
        const event = JSON.parse(String(init.body));
        if (bulk && event.data.bindingId === bulk.snapshot.bindingId) {
          received.push(event.data.mailboxItemId);
          return new Response(null, { status: 204 });
        }
        expect(event.data.kind).toBe("assignment");
        const bindingId = event.data.bindingId;
        calls.push(bindingId);
        if (bindingId === retryingBindingId) {
          retryEvents.push({ id: event.eventId, at: now });
          if (retryEvents.length === 1) return new Response(null, { status: 503 });
        }
        if (bindingId === olderBindingId) {
          olderCallbacks.push(event.eventId);
          if (olderCallbacks.length === 1) await firstResponse;
          else if (olderCallbacks.length === 2) await secondResponse;
        }
        return new Response(null, { status: 204 });
      },
    });
    const delivered = { attempts: 1, outcome: "delivered_waiting_for_pickup" };
    try {
      const lastId = "zz_" + randomUUID();
      if (scenario === "during pagination") {
        const spare = await fixture({}, db);
        const [subscription] = await db.select().from(mcpEventSubscriptions)
          .where(eq(mcpEventSubscriptions.bindingId, spare.snapshot.bindingId));
        await db.insert(mcpEventSubscriptions).values([
          ...Array.from({ length: 15 }, () => ({ ...subscription!, id: randomUUID() })),
          { ...subscription!, id: lastId, scannedAt: new Date(0) },
        ]);
      } else {
        await events.start(coordinator).ready;
        expect(coordinator.nextWakeAt()).toBeNull();
      }
      if (retryingOffer) {
        await retryingOffer.publish();
        await vi.waitFor(async () => {
          expect(await retryingOffer.deliveries()).toEqual([{ attempts: 1, outcome: "http_503" }]);
        }, { interval: 10, timeout: 3000 });
      }
      now += 100;
      await olderOffer.publish();
      if (scenario === "during pagination") events.start(coordinator);
      await vi.waitFor(() => expect(olderCallbacks).toHaveLength(1), { interval: 10, timeout: 3000 });

      now += 100;
      await newerOffer.publish();
      await vi.waitFor(async () => {
        expect(await newerOffer.deliveries()).toEqual([delivered]);
      }, { interval: 20, timeout: 1800 });
      expect(olderCallbacks).toHaveLength(1);
      expect(events.reconciliationSnapshot().reconciled).toBe(false);
      const scopedScanTime = now;
      const batch = bulk ? await db.transaction(async tx => {
        now += 100;
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, "binding:" + bulk.snapshot.bindingId);
        return tx.insert(dotMailboxItems).values(Array.from({ length: 101 }, () => ({
          companyId: bulk.company.id, bindingId: bulk.snapshot.bindingId, bindingGeneration: bulk.snapshot.bindingGeneration,
          kind: "authority_revoked" as const, sourceEventId: randomUUID(), references: {},
        }))).returning({ id: dotMailboxItems.id });
      }) : [];
      if (bulk) await vi.waitFor(() => expect(received.length).toBeGreaterThan(0), { interval: 10, timeout: 2000 });
      finishFirst();
      await vi.waitFor(() => expect(olderCallbacks).toHaveLength(2), { interval: 10, timeout: 3000 });

      if (retryingOffer) {
        await vi.waitFor(() => expect(coordinator.nextWakeAt()).toEqual(expect.any(Number)), { interval: 10, timeout: 1000 });
        now = startedAt + 2000;
        await vi.waitFor(async () => {
          expect(await retryingOffer.deliveries()).toEqual([{ ...delivered, attempts: 2 }]);
        }, { interval: 20, timeout: 3000 });
      }
      finishSecond();
      await vi.waitFor(async () => {
        expect(await olderOffer.deliveries()).toEqual([delivered, delivered]);
        expect(await newerOffer.deliveries()).toEqual([delivered]);
        if (retryingOffer) expect(await retryingOffer.deliveries()).toEqual([{ ...delivered, attempts: 2 }]);
      }, { interval: 10, timeout: 3000 });
      expect(calls).toEqual(expected);
      if (retryingOffer) {
        expect(retryEvents).toEqual([
          { id: expect.any(String), at: startedAt },
          { id: retryEvents[0]!.id, at: startedAt + 2000 },
        ]);
      }
      expect(new Set(olderCallbacks).size).toBe(2);
      if (scenario === "during pagination") {
        await vi.waitFor(() => expect(received).toHaveLength(101), { interval: 20, timeout: 6000 });
        expect(received.toSorted()).toEqual(batch.map(item => item.id).toSorted());
        await vi.waitFor(async () => {
          const [last] = await db.select().from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.id, lastId));
          expect(last?.scannedAt?.getTime()).toBeGreaterThan(0);
        }, { interval: 20, timeout: 3000 });
        const [scoped] = await db.select().from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.bindingId, newerBindingId));
        expect(scoped?.scannedAt?.getTime()).toBe(scopedScanTime);
      }
      expect(workerErrors).toEqual([]);
    } finally {
      finishFirst();
      finishSecond();
      await coordinator.stop();
      await events.stop();
    }
  },
  15000,
);

it("uses the free slot for a later page of Dot offers saved before startup", async () => {
  const slow = await fixture({}, db);
  const later = await fixture({}, db);
  const spare = await fixture({}, db);
  const subscriptions = (bindingId: string) => db.select().from(mcpEventSubscriptions)
    .where(eq(mcpEventSubscriptions.bindingId, bindingId));
  const [last] = await subscriptions(later.snapshot.bindingId);
  const [padding] = await subscriptions(spare.snapshot.bindingId);
  await db.update(mcpEventSubscriptions).set({ stoppedAt: new Date() }).where(eq(mcpEventSubscriptions.id, last!.id));
  await db.insert(mcpEventSubscriptions).values([
    ...Array.from({ length: 18 }, () => ({ ...padding!, id: randomUUID() })),
    { ...last!, id: "zz_" + randomUUID() },
  ]);
  const first = await offer(slow);
  const second = await offer(later);
  await first.publish();
  await second.publish();
  const stalled = Promise.withResolvers<void>();
  const calls: string[] = [];
  const onError = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
  const worker = createPublicMcpEvents(db, slow.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    fetch: async (_url, init) => {
      const id = JSON.parse(String(init.body)).data.bindingId;
      calls.push(id);
      if (id === slow.snapshot.bindingId) await stalled.promise;
      return new Response(null, { status: 204 });
    },
  });
  try {
    const { ready } = worker.start(coordinator);
    await vi.waitFor(async () => {
      expect(await second.deliveries()).toEqual([{ attempts: 1, outcome: "delivered_waiting_for_pickup" }]);
    }, { interval: 20, timeout: 3000 });
    expect(calls).toEqual([slow.snapshot.bindingId, later.snapshot.bindingId]);
    stalled.resolve();
    await ready;
    expect(onError).not.toHaveBeenCalled();
  } finally {
    stalled.resolve();
    await coordinator.stop();
    await worker.stop();
  }
}, 15_000);

it("starts a Dot callback before a burst of subscription scans can spend the entire batch", async () => {
  const owner = await fixture({}, db);
  await (await offer(owner)).publish();
  const onError = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  const worker = createPublicMcpEvents(db, owner.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true, fetch,
  });
  const transaction = db.transaction.bind(db);
  let notifications = 0;
  const spy = vi.spyOn(db, "transaction").mockImplementation((work, config) => transaction(async tx => {
    if (!fetch.mock.calls.length && notifications < 40) {
      notifications++;
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, "binding:" + owner.snapshot.bindingId);
    }
    return work(tx);
  }, config));
  try {
    await worker.start(coordinator).ready;
    expect(notifications).toBeGreaterThan(1);
    expect(notifications).toBeLessThan(40);
    expect(fetch).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    await coordinator.stop();
    await worker.stop();
  }
}, 15_000);

it("drains two active Dot callbacks at shutdown and delivers the third after restart", async () => {
  const first = await fixture({}, db);
  const owners = [first, await fixture({}, db), await fixture({}, db)];
  const offers = await Promise.all(owners.map(offer));
  for (const assignment of offers) await assignment.publish();
  const onError = vi.fn();
  const coordinator = () => createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
  const slots = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const calls: string[] = [];
  const service = () => createPublicMcpEvents(db, first.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    fetch: async (_url, init) => {
      const slot = slots[calls.length];
      calls.push(JSON.parse(String(init.body)).data.bindingId);
      if (slot) await slot.promise;
      return new Response(null, { status: 204 });
    },
  });
  const worker = service(), current = coordinator();
  const restarted = service(), next = coordinator();
  try {
    const { ready } = worker.start(current);
    await vi.waitFor(() => expect(calls).toHaveLength(2), { interval: 10, timeout: 3000 });
    let stopped = false;
    const shutdown = current.stop().then(() => { stopped = true; });
    slots[0]!.resolve();
    const completed = owners.findIndex(f => f.snapshot.bindingId === calls[0]);
    const delivered = { attempts: 1, outcome: "delivered_waiting_for_pickup" };
    await vi.waitFor(async () => expect(await offers[completed]!.deliveries()).toEqual([delivered]));
    expect(stopped).toBe(false);
    slots[1]!.resolve();
    await Promise.all([ready, shutdown, worker.stop()]);
    expect(calls).toHaveLength(2);
    const remaining = owners.findIndex(f => !calls.includes(f.snapshot.bindingId));
    expect(await offers[remaining]!.deliveries()).toEqual([{ attempts: 0, outcome: null }]);
    await restarted.start(next).ready;
    expect(calls.toSorted()).toEqual(owners.map(f => f.snapshot.bindingId).toSorted());
    for (const assignment of offers) expect(await assignment.deliveries()).toEqual([delivered]);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    for (const slot of slots) slot.resolve();
    await Promise.all([current.stop(), next.stop(), worker.stop(), restarted.stop()]);
  }
}, 15_000);

it("delivers a committed Dot offer while every shared delivery slot is occupied", async () => {
  const f = await fixture({}, db);
  const assignment = await offer(f);
  const onError = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({
    owner: db,
    canRun: () => true,
    maxConcurrentRuns: DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS,
    onError,
  });
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  const events = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    fetch,
  });
  const personal = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {});
  const sharedQueues = [DELIVERY_QUEUES.mcpClientMirror, DELIVERY_QUEUES.mcpIngressHandoffs,
    DELIVERY_QUEUES.mcpRevocationIndex, DELIVERY_QUEUES.agentLifecycle];
  const shared = sharedQueues.map(queue => ({
    queue,
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  }));

  try {
    await events.start(coordinator).ready;
    expect(coordinator.nextWakeAt()).toBeNull();
    for (const slot of shared) {
      coordinator.register(slot.queue, {
        retryMs: 1_000,
        async run() {
          slot.started.resolve();
          await slot.release.promise;
        },
        hasPending: async () => false,
      });
    }
    await Promise.all(shared.map(slot => slot.started.promise));
    const personalWorker = personal.start(coordinator);

    await assignment.publish();
    await vi.waitFor(async () => {
      expect(await assignment.deliveries()).toEqual([{ attempts: 1, outcome: "delivered_waiting_for_pickup" }]);
    }, { interval: 10, timeout: 2_000 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(personal.reconciliationSnapshot().reconciled).toBe(false);

    shared[0]!.release.resolve();
    await personalWorker.ready;
    expect(personal.reconciliationSnapshot().reconciled).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    for (const slot of shared) slot.release.resolve();
    await coordinator.stop();
    await Promise.all([events.stop(), personal.stop()]);
  }
}, 15_000);

it("materializes a committed Dot callback during an unrelated binding update", async () => {
  const unrelated = await fixture({}, db);
  const page = await offer(unrelated);
  const producer = createDb(local.connectionString);
  const receiver = createServer();
  const release = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<number>();
  const calls: Array<{ bindingId: string; kind: string; signed: boolean }> = [];
  let receivedWake = false;
  const onError = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({
    owner: db, canRun: () => true, maxConcurrentRuns: DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS, onError,
  });
  try {
    const target = await fixture({}, producer);
    const targetOffer = await offer(target);
    enableDatabaseWorkNotifications(producer);
    const queue = DELIVERY_QUEUES.dotEvents;
    const notification = await db.$client.listen(DATABASE_WORK_CHANNEL, payload => receiveDatabaseWorkNotification(db, payload));
    onTestFinished(() => notification.unlisten());
    const unsubscribe = subscribeDatabaseWork(db, queue, (event, hints) => {
      if (event === "settled" && hints?.has(`binding:${target.snapshot.bindingId}`)) receivedWake = true;
    });
    onTestFinished(unsubscribe);
    receiver.on("request", async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const data = JSON.parse(body).data;
      const signature = webhookSignature(target.subscription.delivery.secret, String(req.headers["webhook-id"]),
        Number(req.headers["webhook-timestamp"]), body);
      calls.push({ bindingId: data.bindingId, kind: data.kind, signed: req.headers["webhook-signature"] === signature });
      res.writeHead(204).end();
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("Missing local callback address");
    const events = createPublicMcpEvents(db, target.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
      enableDotRunner: true, fetch: (_url, init) => fetch(`http://127.0.0.1:${address.port}`, init),
    });
    onTestFinished(() => events.stop());
    await events.start(coordinator).ready;
    calls.length = 0;
    const bindingId = unrelated.snapshot.bindingId;
    await db.update(mcpEventSubscriptions).set({ scannedAt: new Date(0) }).where(eq(mcpEventSubscriptions.bindingId, bindingId));
    const overlap = db.transaction(async tx => {
      await tx.update(dotAgentBindings).set({ updatedAt: new Date() }).where(eq(dotAgentBindings.id, bindingId));
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      locked.resolve(backend!.pid);
      await release.promise;
    });
    try {
      const holderPid = await locked.promise;
      await insertIssueComment(producer, { companyId: unrelated.company.id, issueId: page.issueId,
        authorType: "user", authorUserId: unrelated.userId, body: "An unrelated task note" });
      await vi.waitFor(async () => {
        const [observation] = await db.execute<{ started: boolean }>(sql`select ${waitingForBinding(holderPid)} or exists (
          select 1 from ${mcpEventSubscriptions} where binding_id = ${bindingId}::uuid and scanned_at > to_timestamp(0)
        ) as started`);
        expect(observation?.started).toBe(true);
      }, { interval: 10, timeout: 2500 });
      await targetOffer.publish();
      await vi.waitFor(() => expect(receivedWake).toBe(true), { interval: 10, timeout: 1000 });
      await vi.waitFor(async () => {
        expect(await targetOffer.deliveries()).toEqual([{ attempts: 1, outcome: "delivered_waiting_for_pickup" }]);
      }, { interval: 10, timeout: 1000 });
      expect(calls).toEqual([{ bindingId: target.snapshot.bindingId, kind: "assignment", signed: true }]);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await overlap;
    }
  } finally {
    await coordinator.stop();
    if (receiver.listening) await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()));
    await producer.$client.end({ timeout: 1 });
  }
}, 15_000);

it("rechecks a missing Dot follow-up after acquiring the binding lock", async () => {
  const f = await fixture({}, db);
  const work = await offer(f);
  await work.publish();
  const [assignment] = await db.update(dotRunnerAssignments).set({ status: "accepted" })
    .where(eq(dotRunnerAssignments.runId, work.runId)).returning({ id: dotRunnerAssignments.id });
  await insertIssueComment(db, { companyId: f.company.id, issueId: work.issueId,
    authorType: "user", authorUserId: f.userId, body: "A candidate for repair" });
  const locked = Promise.withResolvers<number>();
  const fence = Promise.withResolvers<void>();
  const markStopped = db.transaction(async tx => {
    await tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings)
      .where(eq(dotAgentBindings.id, f.snapshot.bindingId)).for("update");
    const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    locked.resolve(backend!.pid);
    await fence.promise;
    await tx.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignment!.id));
  });
  let scan: Promise<void> | undefined;
  try {
    const holderPid = await locked.promise;
    scan = f.events.tick();
    await vi.waitFor(async () => {
      const [observation] = await db.execute<{ waiting: boolean }>(sql`select ${waitingForBinding(holderPid)} as waiting`);
      expect(observation?.waiting).toBe(true);
    }, { interval: 10, timeout: 2000 });
  } finally {
    fence.resolve();
    await Promise.all([markStopped, scan]);
  }
  expect(await db.select({ id: dotMailboxItems.id }).from(dotMailboxItems).where(and(
    eq(dotMailboxItems.assignmentId, assignment!.id), eq(dotMailboxItems.kind, "follow_up"),
  ))).toEqual([]);
  expect(f.received.some(event => event.data.kind === "follow_up")).toBe(false);
}, 15_000);

it("wakes the Dot worker for a committed scheduled post on an accepted assignment", async () => {
  const f = await fixture({}, db);
  const work = await offer(f);
  await work.publish();
  const [assignment] = await db.update(dotRunnerAssignments).set({ status: "accepted" })
    .where(eq(dotRunnerAssignments.runId, work.runId)).returning({ id: dotRunnerAssignments.id });
  const schedules = await db.insert(scheduledBoardPosts).values(["A scheduled task note", "A second scheduled task note"].map(message => ({
    companyId: f.company.id, issueId: work.issueId, target: work.issueId, nextRunAt: new Date(0),
    postOnly: true, authorUserId: f.userId, message,
  }))).returning({ id: scheduledBoardPosts.id });
  const callbacks: string[] = [];
  const onError = vi.fn();
  const onWakeAssignee = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
  const events = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    fetch: async (_url, init) => {
      const { data, eventId } = JSON.parse(String(init.body));
      if (data.bindingId === f.snapshot.bindingId && data.kind === "follow_up") callbacks.push(eventId);
      return new Response(null, { status: 204 });
    },
  });
  try {
    await events.start(coordinator).ready;
    expect(callbacks).toEqual([]);
    const intents = vi.fn();
    onTestFinished(subscribeDatabaseWork(db, DELIVERY_QUEUES.dotEvents, (event, hints) => {
      if (event === "intent" && hints?.has(`company:${f.company.id}`)) intents();
    }));
    const scheduled = createScheduledBoardPostsWorker(db, { onWakeAssignee });
    await scheduled.runDueScheduledPosts();
    const posted = await db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, work.issueId));
    const states = await db.select({ status: scheduledBoardPosts.status }).from(scheduledBoardPosts)
      .where(inArray(scheduledBoardPosts.id, schedules.map(schedule => schedule.id)));
    expect(posted).toHaveLength(2);
    expect(states).toEqual([{ status: "completed" }, { status: "completed" }]);
    await vi.waitFor(() => expect(callbacks).toHaveLength(2), { interval: 10, timeout: 1200 });
    const followUps = await db.select({ references: dotMailboxItems.references }).from(dotMailboxItems).where(and(
      eq(dotMailboxItems.assignmentId, assignment!.id), eq(dotMailboxItems.kind, "follow_up"),
    ));
    expect(followUps).toHaveLength(2);
    expect(followUps).toEqual(expect.arrayContaining(posted.map(comment => ({
      references: { assignmentId: assignment!.id, commentId: comment.id },
    }))));
    expect(intents).toHaveBeenCalledOnce();
    expect(onWakeAssignee).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await coordinator.stop();
    await events.stop();
  }
}, 15_000);

it.each(["standby", "drain", "worker disabled"] as const)("holds committed Dot offers during %s", async phase => {
  const f = await fixture({}, db);
  const assignment = await offer(f);
  await assignment.publish();
  let open = false;
  const onError = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({
    owner: db,
    canRun: () => open || phase === "worker disabled",
    canReconcile: () => open || phase === "drain",
    maxConcurrentRuns: DEFAULT_DELIVERY_WORK_MAX_CONCURRENT_RUNS,
    onError,
  });
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  const events = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
    enableDotRunner: true,
    isBackgroundWorkEnabled: () => open,
    fetch,
  });

  try {
    const worker = events.start(coordinator);
    await worker.ready;
    expect(await assignment.deliveries()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    open = true;
    worker.wake();
    await vi.waitFor(async () => {
      expect(await assignment.deliveries()).toEqual([{ attempts: 1, outcome: "delivered_waiting_for_pickup" }]);
    }, { interval: 10, timeout: 2_000 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await coordinator.stop();
    await events.stop();
  }
}, 15_000);
