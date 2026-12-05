import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { isFailedTurnContinuationRun } from "./native-failed-turn-continuation.js";
import { NATIVE_RUN_FAILED_RETRY_CAUSE } from "./status-arbiter.js";

describe("failed-turn continuation proof", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-failed-turn-continuation-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Failed turn continuation", issuePrefix: "FTC" });
    await db.insert(agents).values({ id: agentId, companyId, name: "OpenCode agent", status: "active", adapterType: "paperclip_runner",
      adapterConfig: { provider: "opencode", model: "openrouter/test-model" } });
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function committerIntent(retryCause: string) {
    const [intent] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", triggerDetail: "system",
      reason: "issue_status_changed", status: "completed", requestedByActorType: "system", requestedByActorId: "native-status-committer",
      payload: { issueId, retryCause } }).returning();
    return intent!.id;
  }

  async function dispatchedRun(intentId: string | null) {
    const runId = randomUUID();
    const [receipt] = intentId ? await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation",
      triggerDetail: "system", reason: "issue_status_changed", status: "claimed", requestedByActorType: "system",
      requestedByActorId: `native-status-wake-dispatch:${intentId}`, payload: { issueId } }).returning() : [];
    const [run] = await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", runtimeMode: "native",
      nativeIssueId: issueId, invocationSource: "automation", triggerDetail: "system", wakeupRequestId: receipt?.id ?? null,
      contextSnapshot: { issueId, ...(intentId ? { nativeStatusWakeIntentId: intentId } : {}) } }).returning();
    if (receipt) await db.update(agentWakeupRequests).set({ runId }).where(eq(agentWakeupRequests.id, receipt.id));
    return run!;
  }

  it("proves the used continuation only for a run dispatched from a native_run_failed retry intent", async () => {
    const intentId = await committerIntent(NATIVE_RUN_FAILED_RETRY_CAUSE);
    const continuation = await dispatchedRun(intentId);
    expect(await isFailedTurnContinuationRun(db, continuation, issueId)).toBe(true);
    expect(await isFailedTurnContinuationRun(db, continuation, randomUUID())).toBe(false);

    const firstAttempt = await dispatchedRun(null);
    expect(await isFailedTurnContinuationRun(db, firstAttempt, issueId)).toBe(false);

    const otherCause = await dispatchedRun(await committerIntent("native_provider_overloaded"));
    expect(await isFailedTurnContinuationRun(db, otherCause, issueId)).toBe(false);

    const copiedIntent = { ...firstAttempt, contextSnapshot: { issueId, nativeStatusWakeIntentId: intentId } };
    expect(await isFailedTurnContinuationRun(db, copiedIntent, issueId)).toBe(false);
  });
});
