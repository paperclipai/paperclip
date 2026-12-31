import { randomBytes, randomUUID } from "node:crypto";
import { createDb, dotMailboxItems, dotRunnerAssignments, heartbeatRuns, issues, mcpEventDeliveries, nativeRunFinalizations } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import { fixture, setDotRunnerDb } from "./helpers/dot-runner-harness.js";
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

it.each(["already due", "with a later retry"] as const)(
  "materializes a newly committed offer between callbacks (%s)",
  async scenario => {
    const older = await fixture({}, db);
    const newer = await fixture({}, db);
    const retrying = scenario === "with a later retry" ? await fixture({}, db) : undefined;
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
    const recentCalls = [olderBindingId, olderBindingId, newerBindingId];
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
      await events.start(coordinator).ready;
      expect(coordinator.nextWakeAt()).toBeNull();
      if (retryingOffer) {
        await retryingOffer.publish();
        await vi.waitFor(async () => {
          expect(await retryingOffer.deliveries()).toEqual([{ attempts: 1, outcome: "http_503" }]);
        }, { interval: 10, timeout: 3000 });
      }
      now += 100;
      await olderOffer.publish();
      await vi.waitFor(() => expect(olderCallbacks).toHaveLength(1), { interval: 10, timeout: 3000 });

      now += 100;
      await newerOffer.publish();
      expect(await newerOffer.deliveries()).toEqual([]);
      finishFirst();
      await vi.waitFor(() => expect(olderCallbacks).toHaveLength(2), { interval: 10, timeout: 3000 });
      const materializedDuringSecond = await newerOffer.deliveries();

      now = startedAt + 2000;
      finishSecond();
      await vi.waitFor(async () => {
        expect(await olderOffer.deliveries()).toEqual([delivered, delivered]);
        expect(await newerOffer.deliveries()).toEqual([delivered]);
        if (retryingOffer) expect(await retryingOffer.deliveries()).toEqual([{ ...delivered, attempts: 2 }]);
      }, { interval: 10, timeout: 3000 });
      expect(calls).toEqual(expected);
      expect(materializedDuringSecond).toEqual([{ attempts: 0, outcome: null }]);
      if (retryingOffer) {
        expect(retryEvents).toEqual([
          { id: expect.any(String), at: startedAt },
          { id: retryEvents[0]!.id, at: startedAt + 2000 },
        ]);
      }
      expect(new Set(olderCallbacks).size).toBe(2);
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
