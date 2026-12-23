import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { agents, companies, issues, heartbeatRuns, nativeRunFinalizations, createDb } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { deploymentNotifications } from "../services/deployment-notifications.js";
import { nativeCancellationHasUnsettledOwner, notifyNativeCancellation, registerNativeCancellationDelivery, waitForNativeCancellation } from "../services/native-runtime/native-cancellation-delivery.js";
import { currentNativeControllerIdentity } from "../services/native-runtime/native-restart-recovery.js";
import { setNativeExecutionActive } from "../services/native-runtime/native-active-runs.js";
const provider = vi.hoisted(() => ({ stop: vi.fn() }));
vi.mock("../services/native-runtime/native-session-executor.js", () => ({ cancelNativeSession: (...args: unknown[]) => provider.stop(...args) }));
let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let a: ReturnType<typeof createDb>, b: ReturnType<typeof createDb>;
let companyId: string, runId: string, intentId: string;
let bridgeA: ReturnType<typeof deploymentNotifications>, bridgeB: ReturnType<typeof deploymentNotifications>;
let coordinatorA: ReturnType<typeof createDeliveryWorkCoordinator>, coordinatorB: ReturnType<typeof createDeliveryWorkCoordinator>;
let worker: ReturnType<typeof registerNativeCancellationDelivery>;
const errors: unknown[] = [];
beforeAll(async () => {
  database = await startEmbeddedPostgresTestDatabase("cancellation-delivery-");
  a = createDb(database.connectionString); b = createDb(database.connectionString);
  companyId = randomUUID(); runId = randomUUID(); intentId = `native-cancellation:${randomUUID()}`;
  const agentId = randomUUID(), issueId = randomUUID(), identity = await currentNativeControllerIdentity();
  await a.insert(companies).values({ id: companyId, name: "Cancellation fixture", issuePrefix: "STOP" });
  await a.insert(agents).values({ id: agentId, companyId, name: "Remote fixture" });
  await a.insert(issues).values({ id: issueId, companyId, title: "Stop fixture", status: "in_progress" });
  await a.insert(heartbeatRuns).values({ id: runId, companyId, agentId, runtimeMode: "native", status: "running", nativeIssueId: issueId });
  await a.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "executing", controllerBootId: identity.bootId,
    leaseOwner: "fixture-owner", leaseExpiresAt: new Date(Date.now() + 60_000) });
  coordinatorA = createDeliveryWorkCoordinator({ owner: a, canRun: () => true, onError: error => errors.push(error) });
  coordinatorB = createDeliveryWorkCoordinator({ owner: b, canRun: () => true, onError: error => errors.push(error) });
  bridgeA = deploymentNotifications(a, coordinatorA, { directDatabaseUrl: database.connectionString });
  bridgeB = deploymentNotifications(b, coordinatorB, { directDatabaseUrl: database.connectionString });
  await Promise.all([bridgeA.ready(), bridgeB.ready()]);
  setNativeExecutionActive(runId, true);
  provider.stop.mockImplementation(async (id: string, _reason: string, options: { db: typeof a }) => {
    expect(id).toBe(runId); expect(options.db).toBe(a);
    // Simulated provider edge; the production consumer, PG transport, owner
    // selection, intent and accepting-server ACK wait are exercised for real.
    await a.transaction(async tx => {
      await notifyNativeCancellation(tx);
      await tx.update(heartbeatRuns).set({ resultJson: { nativeCancellation: { intentId, dispatchState: "acknowledged", dispatched: true,
        acknowledgementAuditId: "fixture-audit" } } }).where(eq(heartbeatRuns.id, runId));
    });
  });
  worker = registerNativeCancellationDelivery(a, coordinatorA); await worker.ready;
}, 90_000);
beforeEach(() => { provider.stop.mockClear(); });
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  setNativeExecutionActive(runId, false); await worker?.stop();
  await Promise.all([bridgeA?.stop(), bridgeB?.stop()]);
  await Promise.all([coordinatorA?.stop(), coordinatorB?.stop()]);
  await Promise.all([a?.$client.end({ timeout: 1 }), b?.$client.end({ timeout: 1 })]); await database?.cleanup();
});
it("routes a committed Stop from B to its live owner A and returns only A's acknowledgement", async () => {
  await b.transaction(async tx => {
    await notifyNativeCancellation(tx);
    await tx.update(heartbeatRuns).set({ resultJson: { nativeCancellation: { schema: "paperclip.native-cancellation.v1", intentId,
      scope: "run", dispatchState: "pending" } } }).where(eq(heartbeatRuns.id, runId));
  });
  await expect(waitForNativeCancellation(b, { companyId, runId, intentId })).resolves.toEqual({ dispatched: true, decisionId: null, auditId: "fixture-audit" });
  expect(provider.stop).toHaveBeenCalledTimes(1); expect(errors).toEqual([]);
});
it("fails closed on a different intent and never accepts a no-op acknowledgement", async () => {
  await expect(waitForNativeCancellation(b, { companyId, runId, intentId: "wrong-intent" })).rejects.toThrow("intent_conflict");
  await b.update(heartbeatRuns).set({ resultJson: { nativeCancellation: { intentId, dispatchState: "acknowledged", dispatched: false,
    acknowledgementAuditId: "not-dispatched" } } }).where(eq(heartbeatRuns.id, runId));
  await expect(waitForNativeCancellation(b, { companyId, runId, intentId }, 50)).rejects.toThrow("pending_recovery");
});
it("keeps Stop pending across lease release and delivers after normal ownership resumes", async () => {
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
  expect(await nativeCancellationHasUnsettledOwner(b, runId)).toBe(true);
  await b.update(nativeRunFinalizations).set({ controllerBootId: "another-controller" }).where(eq(nativeRunFinalizations.runId, runId));
  expect(await nativeCancellationHasUnsettledOwner(b, runId)).toBe(true);
  await b.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) }).where(eq(nativeRunFinalizations.runId, runId));
  expect(await nativeCancellationHasUnsettledOwner(b, runId)).toBe(true);
  await b.update(heartbeatRuns).set({ resultJson: { nativeCancellation: { schema: "paperclip.native-cancellation.v1", intentId,
    scope: "run", dispatchState: "pending" } } }).where(eq(heartbeatRuns.id, runId));
  const acknowledged = waitForNativeCancellation(b, { companyId, runId, intentId });
  const identity = await currentNativeControllerIdentity();
  // Simulate only the normal recovery owner's claim; no test-owned dispatch or
  // acknowledgement. Production delivery must consume the durable pending Stop.
  await a.transaction(async tx => {
    await notifyNativeCancellation(tx);
    await tx.update(nativeRunFinalizations).set({ controllerBootId: identity.bootId, leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(nativeRunFinalizations.runId, runId));
  });
  await expect(acknowledged).resolves.toMatchObject({ dispatched: true, auditId: "fixture-audit" });
  expect(provider.stop).toHaveBeenCalledTimes(1);
  await a.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, runId));
  expect(await nativeCancellationHasUnsettledOwner(b, runId)).toBe(false);
  vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "false");
  expect(await nativeCancellationHasUnsettledOwner(b, runId)).toBe(false);
});
// Production (PAPERCLIP-BACKEND-BJ): the remote owner finished the run with a
// result snapshot read before this Stop's intent committed. The terminal write
// erased the intent, and the waiting Stop answered HTTP 500 as a conflict.
it("reports a run that finished before its owner received the Stop, not an intent conflict", async () => {
  await b.update(heartbeatRuns).set({ status: "running", resultJson: { summary: "still working" } }).where(eq(heartbeatRuns.id, runId));
  // A live run that lost its intent is still a hard conflict.
  await expect(waitForNativeCancellation(b, { companyId, runId, intentId }, 50)).rejects.toThrow("native_cancellation_intent_conflict");
  await b.update(heartbeatRuns).set({ status: "succeeded", resultJson: { summary: "finished" } }).where(eq(heartbeatRuns.id, runId));
  await expect(waitForNativeCancellation(b, { companyId, runId, intentId }, 50)).rejects.toThrow("native_cancellation_run_settled");
  expect(provider.stop).not.toHaveBeenCalled();
});
it("reports a run that finished after the waiter first read the pending Stop", async () => {
  // No schema: the live delivery worker skips this intent, so only completion can settle the wait.
  await b.update(heartbeatRuns).set({ status: "running", resultJson: { nativeCancellation: { intentId, dispatchState: "pending" } } })
    .where(eq(heartbeatRuns.id, runId));
  const waiting = waitForNativeCancellation(b, { companyId, runId, intentId }, 1_000);
  await new Promise(resolve => setTimeout(resolve, 150));
  // Completion commits without a nativeCancellation notification.
  await b.update(heartbeatRuns).set({ status: "succeeded", resultJson: { summary: "finished" } }).where(eq(heartbeatRuns.id, runId));
  await expect(waiting).rejects.toThrow("native_cancellation_run_settled");
  expect(provider.stop).not.toHaveBeenCalled();
});
it("answers Stop as pending at its deadline even when the final read cannot finish", async () => {
  await b.update(heartbeatRuns).set({ status: "running", resultJson: { nativeCancellation: { intentId, dispatchState: "pending" } } })
    .where(eq(heartbeatRuns.id, runId));
  const select = b.select.bind(b);
  let reads = 0;
  // The first read is real; every later read stalls like an exhausted pool.
  const stalled = vi.spyOn(b, "select").mockImplementation(((...args: Parameters<typeof select>) => reads++ === 0 ? select(...args)
    : { from: () => ({ where: () => ({ limit: () => new Promise(() => {}) }) }) }) as never);
  try {
    const waiting = waitForNativeCancellation(b, { companyId, runId, intentId }, 200);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    // Five times the 200 ms deadline: a wait that is still open here is hung.
    const hung = new Promise(resolve => { watchdog = setTimeout(() => resolve("still waiting"), 1_000); });
    try {
      await expect(Promise.race([waiting, hung])).rejects.toThrow("native_cancellation_pending_recovery");
    } finally { clearTimeout(watchdog); }
    expect(reads).toBe(2);
  } finally { stalled.mockRestore(); }
});
