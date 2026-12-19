import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, issues, nativeRunFinalizations } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { currentNativeControllerIdentity } from "../services/native-runtime/native-restart-recovery.js";

// A Stop that reaches native startup aborts it; the executor drains and exits
// with NativeCancellationPendingRecoveryError, and heartbeat then settles the
// Stop for its own run. On an ephemeral server that settle waited for an
// acknowledgement from another controller: none exists, so it timed out after
// 20 s, the run was held as ownership-unverified and later failed with
// execution_finalization_deadline_exceeded instead of ending cancelled.
describe("recovered native cancellation after this controller's startup was stopped", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let cancelNativeSession: typeof import("../services/native-runtime/native-session-executor.js").cancelNativeSession;
  beforeAll(async () => {
    ({ cancelNativeSession } = await import("../services/native-runtime/native-session-executor.js"));
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_NATIVE_CANCELLATION_TEST_DATABASE_URL");
    if (!external) database = await startEmbeddedPostgresTestDatabase("recovered-stop-");
    db = createDb(external ?? database!.connectionString, { maxConnections: 6 });
  }, 90_000);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  async function fixture(controller: { controllerBootId: string; controllerPid: number }) {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Recovered Stop", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Stopped agent" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Stopped task", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running",
      runtimeMode: "native", nativeIssueId: issueId, resultJson: {
        cancelledByActorType: "user", cancelledByUserId: "board-user",
        executionCancellation: { state: "requested", requestedAt: new Date().toISOString() },
      } });
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed", ...controller,
      leaseOwner: "drained-startup-owner", leaseExpiresAt: new Date(Date.now() + 60_000) });
    return { runId };
  }
  const thisController = async () => ({ controllerBootId: (await currentNativeControllerIdentity()).bootId, controllerPid: process.pid });

  it("acknowledges a pending Stop at once instead of waiting for another controller", async () => {
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    const { runId } = await fixture(await thisController());
    const startedAt = Date.now();
    const outcome = await cancelNativeSession(runId, "Recovered durable native run cancellation",
      { db, scope: "run", localExecutorExitedBeforeProviderTurn: true });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(outcome).toMatchObject({ dispatched: false, decision: { reasonCode: "cancellation_run_only" } });
    expect(outcome.auditId).toBeTruthy();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "acknowledged", dispatched: false,
      beforeProviderTurn: true, acknowledgementAuditId: expect.any(String) });
  }, 40_000);

  it("keeps waiting for the owner when another controller holds the run", async () => {
    vi.stubEnv("PAPERCLIP_EPHEMERAL_SERVER", "true");
    const { runId } = await fixture({ controllerBootId: "another-controller", controllerPid: process.pid });
    await expect(cancelNativeSession(runId, "Recovered durable native run cancellation",
      { db, scope: "run", localExecutorExitedBeforeProviderTurn: true })).rejects.toThrow("native_cancellation_pending_recovery");
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run.resultJson?.nativeCancellation).toMatchObject({ dispatchState: "pending" });
  }, 40_000);
});
