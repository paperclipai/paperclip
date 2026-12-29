import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import {
  createDb,
  companies,
  projects,
  agents,
  companyMemberships,
  companyFastResponses,
  costEvents,
  costAdjustments,
  activityLog,
  fastResponseRequests,
  connectionGrants,
  connectionGrantMembers,
  budgetPolicies,
  budgetReservations,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  issueComments,
  pluginCompanySettings,
  pluginConfig,
  plugins,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionService } from "../services/ai-connections.js";
import {
  enqueueFastResponse,
  supersedeFastResponse,
  fastResponseTurnQueued,
  fastResponseService,
} from "../services/fast-responses.js";
import {
  fastResponseReceipt,
  runFastResponseProvider,
  type FastResponseOutcome,
} from "../services/fast-response-provider.js";
import { FAST_RESPONSE_DEFAULT_MODEL } from "@paperclipai/shared";
import {
  createCloudTrialInferenceController,
  setDefaultCloudTrialInferenceController,
} from "../services/cloud-trial-inference.js";
import { seedTrialInferencePluginFixture } from "./helpers/trial-inference-plugin-fixture.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import { responsibilitySummaryModelGenerator } from "../services/responsibility-summary-generator.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { settleConversationTurn } from "../services/agent-conversations.js";
import { deliverBudgetEnforcement, flushBudgetEvaluationWork } from "../services/budgets.js";
import { withAccountingTransaction } from "../services/accounting-transaction.js";
import { deleteAgentDependencies } from "../services/agent-deletion.js";
import { billingReconciliationService } from "../services/billing-reconciliation.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "../services/plugin-worker-registry.js";
let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined,
  db: ReturnType<typeof createDb>,
  home: string;
beforeAll(async () => {
  home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "paperclip-fast-response-")),
  );
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "fast-response-fixture");
  const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
  if (external && !new URL(external).pathname.endsWith("_test")) throw new Error("Fast-response tests require a database ending in _test");
  database = external ? undefined : await startEmbeddedPostgresTestDatabase(
    "paperclip-fast-response-db-",
  );
  db = createDb(external ?? database!.connectionString);
}, 90000);
afterAll(async () => {
  await db?.$client.end({ timeout: 1 });
  await database?.cleanup();
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});
const outcome: FastResponseOutcome = {
  text: "I’ll check the settings panel’s border styling and work on the fix.",
  receipt: fastResponseReceipt({
    usage: { inputTokens: 80, outputTokens: 16 },
    response: { id: "response-1", body: { usage: { cost: 0.00001 } } },
  }),
};
let sequence = 0;
async function fixture() {
  await instanceSettingsService(db).updateExperimental({ enableFastResponses: true });
  const companyId = randomUUID(),
    agentId = randomUUID(),
    issueId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "Fast response tests",
    issuePrefix: `FR${++sequence}`,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Alex",
    adapterType: "codex_local",
  });
  await db.insert(companyMemberships).values(
    ["alice", "bob"].map((principalId) => ({
      companyId,
      principalId,
      principalType: "user",
      status: "active",
      membershipRole: "owner",
    })),
  );
  const binding = await aiConnectionService(db).save(
    companyId,
    "alice",
    {
      provider: "openrouter",
      method: "api_key",
      name: "Fast key",
      ownership: "shared",
      apiKey: "fixture-key",
      agentIds: [],
      allAgents: true,
    },
    "fixture-key",
  );
  const provider = vi.fn().mockResolvedValue(structuredClone(outcome)),
    service = fastResponseService(db, { provider });
  const config = {
    connectionId: binding.connectionId,
    grantId: binding.grantId,
    enabled: true,
    model: "openai/gpt-oss-120b",
    allowSponsored: true,
  };
  await service.configure(companyId, "alice", config);
  await db.insert(issues).values({
    id: issueId,
    companyId,
    title: "Settings panel",
    status: "in_progress",
    assigneeAgentId: agentId,
  });
  const [comment] = await db
    .insert(issueComments)
    .values({
      companyId,
      issueId,
      authorUserId: "alice",
      body: "Fix the border styling",
    })
    .returning();
  const source = {
    companyId,
    agentId,
    issueId,
    responsibleUserId: "alice",
    sourceCommentId: comment.id,
    sourceKey: `comment:${comment.id}`,
    acceptedAt: comment.createdAt,
  };
  const enqueue = async () => {
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, source),
    );
    return (
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, companyId))
    )[0];
  };
  return {
    companyId,
    agentId,
    issueId,
    comment,
    source,
    config,
    binding,
    provider,
    service,
    enqueue,
  };
}
describe("fast response accepted turns", () => {
  it.each(["openai_dot", "grok_bot", "muse"])("leaves personal chat replies to the paired %s agent", async provider => {
    const f = await fixture();
    await db.update(agents).set({
      adapterType: "paperclip_runner",
      adapterConfig: { provider },
    }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({
      conversationAgentId: f.agentId,
      conversationUserId: "alice",
      conversationState: "active",
      conversationSessionGeneration: 0,
    }).where(eq(issues.id, f.issueId));
    const source = { ...f.source, sessionGeneration: 0, acceptedAt: new Date() };

    await db.transaction((tx) => enqueueFastResponse(tx as unknown as typeof db, source));
    const requests = () => db.select().from(fastResponseRequests).where(eq(fastResponseRequests.companyId, f.companyId));
    expect(await requests()).toHaveLength(0);

    await db.insert(fastResponseRequests).values({ ...source, expiresAt: new Date(Date.now() + 30_000) });
    await f.service.sweepPending();
    expect(await requests()).toMatchObject([{ publicationStatus: "suppressed" }]);
    expect(f.provider).not.toHaveBeenCalled();
  });

  it("returns acknowledgement text and a committed charge before slow budget stop delivery", async () => {
    const f = await fixture();
    await db.insert(budgetPolicies).values({ companyId: f.companyId, scopeType: "company", scopeId: f.companyId,
      windowKind: "calendar_month_utc", amount: 1, notifyEnabled: false });
    f.provider.mockResolvedValue({ ...structuredClone(outcome), receipt: { ...outcome.receipt, costCents: "2.0000000" } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const cancelWorkForScope = vi.fn(() => gate);
    const service = fastResponseService(db, { provider: f.provider, budgetHooks: { cancelWorkForScope } });
    const pending = service.test(f.companyId, "alice");
    let delivery: Promise<void> | undefined;
    let finished = false;
    void pending.then(() => { finished = true; }, () => { finished = true; });
    try {
      await vi.waitFor(() => expect(finished).toBe(true), { timeout: 3000 });
      expect(await pending).toMatchObject({ status: "succeeded", text: outcome.text });
      expect(f.provider).toHaveBeenCalledOnce();
      expect(cancelWorkForScope).not.toHaveBeenCalled();
      const events = await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ usageKind: "fast_response", costCents: 2 });
      await flushBudgetEvaluationWork(db, { companyId: f.companyId });
      const [policy] = await db.select().from(budgetPolicies).where(eq(budgetPolicies.companyId, f.companyId));
      expect(policy.enforcementVersion).toBeGreaterThan(policy.enforcementDeliveredVersion);
      delivery = deliverBudgetEnforcement(db, { cancelWorkForScope }, f.companyId);
      await vi.waitFor(() => expect(cancelWorkForScope).toHaveBeenCalledOnce());
      expect((await db.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy.id)))[0].enforcementDeliveredVersion).toBe(policy.enforcementDeliveredVersion);
      release(); await delivery;
      expect((await db.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy.id)))[0].enforcementDeliveredVersion).toBe(policy.enforcementVersion);
    } finally { release(); await pending.catch(() => undefined); await delivery?.catch(() => undefined); }
  });
  it.each(["company", "agent", "policy"] as const)("settles while an unrelated %s accounting row is locked", async locked => {
    const f = await fixture(), request = await f.enqueue();
    const [policy] = await db.insert(budgetPolicies).values({ companyId: f.companyId, scopeType: "company", scopeId: f.companyId,
      windowKind: "calendar_month_utc", amount: 100, notifyEnabled: false }).returning();
    let providerEntered!: () => void, finishProvider!: () => void, unlock!: () => void, lockedRow!: () => void;
    const entered = new Promise<void>(resolve => { providerEntered = resolve; });
    const providerGate = new Promise<void>(resolve => { finishProvider = resolve; });
    const lockGate = new Promise<void>(resolve => { unlock = resolve; });
    const acquired = new Promise<void>(resolve => { lockedRow = resolve; });
    f.provider.mockImplementationOnce(async () => { providerEntered(); await providerGate; return structuredClone(outcome); });
    const pending = f.service.process(request);
    await entered;
    const blocker = db.transaction(async tx => {
      if (locked === "company") await tx.select().from(companies).where(eq(companies.id, f.companyId)).for("no key update");
      if (locked === "agent") await tx.select().from(agents).where(eq(agents.id, f.agentId)).for("no key update");
      if (locked === "policy") await tx.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy.id)).for("no key update");
      lockedRow(); await lockGate;
    });
    let finished = false;
    void pending.finally(() => { finished = true; }).catch(() => undefined);
    try {
      await acquired; finishProvider();
      await vi.waitFor(() => expect(finished).toBe(true), { timeout: 3000 });
      expect(await pending).toMatchObject({ status: "succeeded", text: outcome.text });
      expect((await db.select().from(budgetReservations).where(eq(budgetReservations.companyId, f.companyId)))[0].state).toBe("settled");
    } finally { unlock(); finishProvider(); await blocker; await pending.catch(() => undefined); }
  });
  it.each(["company", "project"] as const)("denies paid admission when %s manual pause wins its control fence", async scope => {
    const f = await fixture();
    const [project] = await db.insert(projects).values({ companyId: f.companyId, name: "Control fence" }).returning();
    await db.update(issues).set({ projectId: project.id }).where(eq(issues.id, f.issueId));
    const request = await f.enqueue();
    let unlock!: () => void, locked!: (pid: number) => void;
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const acquired = new Promise<number>(resolve => { locked = resolve; });
    const holding = db.transaction(async tx => {
      if (scope === "company") await tx.select().from(companies).where(eq(companies.id, f.companyId)).for("no key update");
      else await tx.select().from(projects).where(eq(projects.id, project.id)).for("no key update");
      const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      locked(row.pid); await gate;
      if (scope === "company") await tx.update(companies).set({ status: "paused", pauseReason: "manual", pausedAt: new Date() }).where(eq(companies.id, f.companyId));
      else await tx.update(projects).set({ pauseReason: "manual", pausedAt: new Date() }).where(eq(projects.id, project.id));
    });
    const pid = await acquired;
    const pending = f.service.process(request);
    try {
      await vi.waitFor(async () => {
        const [row] = await db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
        expect(row.count).toBeGreaterThan(0);
      }, { timeout: 3000 });
      unlock(); await holding;
      expect(await pending).toMatchObject({ status: "unavailable" });
      expect(f.provider).not.toHaveBeenCalled();
      expect(await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId))).toHaveLength(0);
      expect((await db.select().from(fastResponseRequests).where(eq(fastResponseRequests.id, request.id)))[0].status).toBe("skipped");
    } finally { unlock(); await holding; await pending.catch(() => undefined); }
  });
  it.each([
    { recoveryFirst: true, priced: true, corrected: false }, { recoveryFirst: false, priced: true, corrected: false },
    { recoveryFirst: true, priced: false, corrected: false }, { recoveryFirst: false, priced: false, corrected: false },
    { recoveryFirst: true, priced: true, corrected: true },
  ])("keeps a real result with recovery first: $recoveryFirst, priced: $priced, corrected: $corrected", async ({ recoveryFirst, priced, corrected }) => {
    const f = await fixture(), request = await f.enqueue();
    const realOutcome: FastResponseOutcome = priced ? structuredClone(outcome) : { ...structuredClone(outcome), receipt: {
      ...outcome.receipt, costCents: null, costStatus: "unpriced", pricingProvenance: { source: "unknown" } } };
    let finishProvider!: () => void, providerEntered!: () => void;
    const gate = new Promise<void>(resolve => { finishProvider = resolve; });
    const entered = new Promise<void>(resolve => { providerEntered = resolve; });
    f.provider.mockImplementationOnce(async () => { providerEntered(); await gate; return realOutcome; });
    const pending = f.service.process(request);
    await entered;
    await db.update(fastResponseRequests).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(fastResponseRequests.id, request.id));
    let originalHash: string | null = null;
    try {
      if (recoveryFirst) {
        await Promise.all([f.service.sweepPending(), f.service.sweepPending()]);
        const [event] = await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId));
        expect(event.costStatus).toBe("unpriced"); originalHash = event.receiptHash;
        if (corrected) await billingReconciliationService(db).adjust(f.companyId, event.id, { idempotencyKey: "invoice-before-receipt",
          expectedCents: "0", correctedCents: "0.005", reason: "Verified invoice before provider completed", pricing: { source: "operator" } }, "alice");
      }
      finishProvider();
      expect(await pending).toMatchObject({ status: "succeeded", text: outcome.text });
      await f.service.sweepPending();
      const events = await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ costStatus: priced ? "reported" : "unpriced", costCents: corrected ? 0.005 : priced ? 0.001 : 0 });
      expect(events[0]).toMatchObject({ inputTokens: 80, cachedInputTokens: 0, outputTokens: 16,
        providerRequestId: outcome.receipt.providerRequestId });
      const corrections = await db.select().from(costAdjustments).where(eq(costAdjustments.companyId, f.companyId));
      expect(corrections).toHaveLength(recoveryFirst ? corrected ? 2 : 1 : 0);
      if (recoveryFirst) {
        expect(events[0]).toMatchObject({ receiptHash: originalHash, reportedCostCents: "0.0000000",
          reportedUsageJson: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, providerRequestId: null } });
        expect(corrections.find(row => row.idempotencyKey.endsWith(":late-receipt") || row.idempotencyKey.endsWith(":late-usage"))?.previousUsageJson)
          .toMatchObject({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, providerRequestId: null });
        if (priced && !corrected) expect(JSON.parse(corrections[0].pricing.evidence as string)).toMatchObject({ inputTokens: 80, outputTokens: 16 });
      }
      if (corrected) {
        expect(events[0].pricingProvenance).toEqual({ source: "operator" });
        const observed = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "accounting.late_receipt_observed")));
        expect(observed).toHaveLength(1);
        expect(observed[0].details).toMatchObject({ effectiveCostCents: "0.0050000", costCents: "0.0010000", inputTokens: 80, outputTokens: 16 });
      }
      expect((await db.select().from(fastResponseRequests).where(eq(fastResponseRequests.id, request.id)))[0]).toMatchObject({
        status: "succeeded", costEventId: events[0].id, inputTokens: 80, outputTokens: 16 });
      expect((await db.select().from(budgetReservations).where(eq(budgetReservations.companyId, f.companyId)))[0].state).toBe(priced ? "settled" : "held");
      expect(await db.select().from(issueComments).where(and(eq(issueComments.companyId, f.companyId), eq(issueComments.origin, "fast_response"))))
        .toHaveLength(recoveryFirst ? 0 : 1);
      expect(f.provider).toHaveBeenCalledOnce();
    } finally { finishProvider(); await pending.catch(() => undefined); }
  });

  it.each([
    ['"The studio is ready. Reference example."', "The studio is ready. Reference example.", "suppressed"],
    ["“The studio is ready. Reference example.”", "The studio is ready. Reference example.", "suppressed"],
    ["`The studio is ready. Reference example.`", "The studio is ready. Reference example.", "suppressed"],
    ['"The studio is ready. Reference example."', "I’ll follow the new direction and leave the project as it is.", "published"],
  ])("handles a requested verbatim reply %s and receipt %s with publication status %s", async (literal, text, publicationStatus) => {
    const f = await fixture();
    await db.update(issueComments)
      .set({ body: `Change direction. Leave the project as it is. Reply with just this short note: ${literal}` })
      .where(eq(issueComments.id, f.comment.id));
    f.provider.mockResolvedValueOnce({ ...outcome, text });
    const request = await f.enqueue();

    await f.service.process(request);

    const [row] = await db.select().from(fastResponseRequests).where(eq(fastResponseRequests.id, request.id));
    expect(row.publicationStatus).toBe(publicationStatus);
    expect(row.costEventId).toBeTruthy();
    if (publicationStatus === "suppressed") {
      expect(row).toMatchObject({ commentId: null, errorCode: "invalid_output" });
    } else {
      expect(row.commentId).toBeTruthy();
    }
  });

  it("distinguishes the current turn's running agent from older or queued work", async () => {
    const f = await fixture();
    expect(await fastResponseTurnQueued(db, f.source)).toBe(false);
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        status: "running",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: f.comment.id },
        createdAt: new Date(f.source.acceptedAt.getTime() - 1),
      })
      .returning();
    expect(await fastResponseTurnQueued(db, f.source)).toBe(false);
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: { issueId: f.issueId, wakeCommentId: randomUUID() },
      })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await fastResponseTurnQueued(db, f.source)).toBe(true);
    await db
      .update(heartbeatRuns)
      .set({
        status: "queued",
        createdAt: new Date(f.source.acceptedAt.getTime() + 1),
      })
      .where(eq(heartbeatRuns.id, run.id));
    expect(await fastResponseTurnQueued(db, f.source)).toBe(true);
  });
  it("starts disabled, and disabled turns have no request or cost", async () => {
    const f = await fixture();
    await db
      .delete(companyFastResponses)
      .where(eq(companyFastResponses.companyId, f.companyId));
    expect(await f.service.settings(f.companyId)).toMatchObject({
      enabled: false,
      allowSponsored: true,
    });
    expect(await f.enqueue()).toBeUndefined();
    expect(f.provider).not.toHaveBeenCalled();
  });
  it("deduplicates concurrent workers and persists provenance without fabricating a run", async () => {
    const f = await fixture();
    const row = await f.enqueue();
    await f.enqueue();
    await Promise.all([f.service.process(row), f.service.process(row)]);
    expect(f.provider).toHaveBeenCalledTimes(1);
    const receipts = await db
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, f.companyId),
          eq(issueComments.origin, "fast_response"),
        ),
      );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      authorAgentId: f.agentId,
      createdByRunId: null,
      fastResponseRequestId: row.id,
    });
    expect(
      await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.companyId, f.companyId)),
    ).toHaveLength(0);
    await db
      .update(issues)
      .set({
        conversationAgentId: f.agentId,
        conversationUserId: "alice",
        conversationState: "active",
      })
      .where(eq(issues.id, f.issueId));
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        status: "succeeded",
        invocationSource: "on_demand",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: f.comment.id },
      })
      .returning();
    expect(await settleConversationTurn(db, run)).toBe(false);
    const [event] = await db
      .select()
      .from(costEvents)
      .where(eq(costEvents.companyId, f.companyId));
    expect(event).toMatchObject({
      usageKind: "fast_response",
      heartbeatRunId: null,
      costCents: 0.001,
      responsibleUserId: "alice",
    });
    expect(
      (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]
        .status,
    ).toBe("in_progress");
    expect(
      (
        await db
          .select()
          .from(budgetReservations)
          .where(eq(budgetReservations.fastResponseRequestId, row.id))
      )[0].state,
    ).toBe("settled");
  });
  it.each([
    "reply",
    "cancel",
    "delete",
    "reassign",
    "edit",
    "revoke",
    "reset",
    "stream",
    "board_stream",
  ])(
    "suppresses output after %s but retains its actual cost",
    async (change) => {
      const f = await fixture(),
        row = await f.enqueue();
      if (change === "reset") {
        await db
          .update(fastResponseRequests)
          .set({ sessionGeneration: 0 })
          .where(eq(fastResponseRequests.id, row.id));
        row.sessionGeneration = 0;
      }
      f.provider.mockImplementationOnce(async () => {
        if (change === "reset")
          await db
            .update(issues)
            .set({ conversationSessionGeneration: 1 })
            .where(eq(issues.id, f.issueId));
        if (change === "board_stream")
          await supersedeFastResponse(db, f.companyId, f.comment.id);
        if (change === "stream") {
          const [run] = await db
            .insert(heartbeatRuns)
            .values({
              companyId: f.companyId,
              agentId: f.agentId,
              status: "running",
              invocationSource: "on_demand",
              contextSnapshot: {
                issueId: f.issueId,
                wakeCommentId: f.comment.id,
              },
            })
            .returning();
          await db.insert(heartbeatRunEvents).values({
            companyId: f.companyId,
            agentId: f.agentId,
            runId: run.id,
            seq: 1,
            eventType: "item.delta",
            payload: {
              prpEvent: {
                payload: {
                  kind: "agentMessage",
                  text: "Here is the recommendation",
                },
              },
            },
          });
        }
        if (change === "reply")
          await db.insert(issueComments).values({
            companyId: f.companyId,
            issueId: f.issueId,
            authorAgentId: f.agentId,
            body: "I fixed the border.",
          });
        if (change === "cancel")
          await db
            .update(issues)
            .set({ status: "cancelled" })
            .where(eq(issues.id, f.issueId));
        if (change === "delete")
          await db.delete(issues).where(eq(issues.id, f.issueId));
        if (change === "reassign")
          await db
            .update(issues)
            .set({ assigneeAgentId: null })
            .where(eq(issues.id, f.issueId));
        if (change === "edit")
          await db
            .update(issueComments)
            .set({ body: "Never mind", updatedAt: new Date(Date.now() + 100) })
            .where(eq(issueComments.id, f.comment.id));
        if (change === "revoke")
          await db
            .update(connectionGrants)
            .set({ status: "revoked" })
            .where(eq(connectionGrants.id, f.binding.grantId));
        return structuredClone(outcome);
      });
      await f.service.process(row);
      const [result] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.id, row.id));
      expect(result).toMatchObject({
        status: "succeeded",
        publicationStatus: "suppressed",
        commentId: null,
      });
      expect(
        await db
          .select()
          .from(costEvents)
          .where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(1);
    },
  );
  it("does not call a provider for expired or denied linked-user turns", async () => {
    const f = await fixture(),
      row = await f.enqueue();
    await db.insert(connectionGrantMembers).values({
      companyId: f.companyId,
      grantId: f.binding.grantId,
      subjectType: "user",
      subjectId: "bob",
    });
    expect(await f.service.process(row)).toMatchObject({
      status: "unavailable",
    });
    expect(f.provider).not.toHaveBeenCalled();
    const g = await fixture(),
      expired = await g.enqueue();
    await g.service.process({ ...expired, expiresAt: new Date(0) });
    expect(g.provider).not.toHaveBeenCalled();
  });
  it("gives fast responses a 5-second deadline from acceptedAt", async () => {
    const f = await fixture();
    const withinFiveSeconds = new Date(Date.now() - 3_500);
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sourceKey: `deadline-ok:${randomUUID()}`,
        acceptedAt: withinFiveSeconds,
      }),
    );
    const pastFiveSeconds = new Date(Date.now() - 5_500);
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sourceKey: `deadline-expired:${randomUUID()}`,
        acceptedAt: pastFiveSeconds,
      }),
    );
    const rows = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, f.companyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expiresAt.getTime() - rows[0]!.acceptedAt.getTime()).toBe(5_000);
  });
  it("never regenerates interrupted attempts and keeps unknown charges reserved", async () => {
    const f = await fixture(),
      row = await f.enqueue();
    f.provider.mockResolvedValueOnce({
      errorCode: "timeout",
      receipt: fastResponseReceipt(),
    });
    await f.service.process(row);
    await f.service.sweepPending();
    expect(f.provider).toHaveBeenCalledTimes(1);
    expect(
      (
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.id, row.id))
      )[0].status,
    ).toBe("unknown");
    expect(
      (
        await db
          .select()
          .from(budgetReservations)
          .where(eq(budgetReservations.fastResponseRequestId, row.id))
      )[0].state,
    ).toBe("held");
    await expect(withAccountingTransaction(db, f.companyId, tx => deleteAgentDependencies(tx, f.companyId, f.agentId)))
      .rejects.toMatchObject({ status: 409, details: { code: "agent_fast_response_accounting_pending" } });
  });
  it("sponsors accepted unlinked senders using only destination-authorized context", async () => {
    const f = await fixture();
    await db
      .update(issues)
      .set({ title: "PRIVATE INTERNAL TITLE" })
      .where(eq(issues.id, f.issueId));
    const external = {
      ...f.source,
      responsibleUserId: null,
      sponsored: true,
      endpointId: randomUUID(),
    };
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, external),
    );
    const [row] = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, f.companyId));
    const authorizeExternal = vi.fn().mockResolvedValue({
      agentName: "Alex",
      message: "Review this border",
      queued: true,
    });
    const service = fastResponseService(db, {
      provider: f.provider,
      authorizeExternal,
    });
    await service.process(row);
    expect(authorizeExternal).toHaveBeenCalled();
    expect(f.provider).toHaveBeenCalledTimes(1);
    const prompt = f.provider.mock.calls[0][0].prompt;
    expect(prompt).toContain("Review this border");
    expect(prompt).toContain('"state":"queued"');
    expect(prompt).not.toContain("PRIVATE INTERNAL TITLE");
    expect(
      (
        await db
          .select()
          .from(costEvents)
          .where(eq(costEvents.companyId, f.companyId))
      )[0],
    ).toMatchObject({ responsibleUserId: null, usageKind: "fast_response" });
  });
  it("never treats a denied linked user as company sponsored", async () => {
    const f = await fixture();
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sponsored: true,
        endpointId: randomUUID(),
      }),
    );
    const [row] = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.companyId, f.companyId));
    await f.service.process(row);
    expect(f.provider).not.toHaveBeenCalled();
  });
  it("expires unstarted backlog without an inference attempt", async () => {
    const f = await fixture(),
      row = await f.enqueue();
    await db
      .update(fastResponseRequests)
      .set({ expiresAt: new Date(0) })
      .where(eq(fastResponseRequests.id, row.id));
    await f.service.sweepPending();
    expect(f.provider).not.toHaveBeenCalled();
    expect(
      (
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.id, row.id))
      )[0],
    ).toMatchObject({ status: "skipped", errorCode: "expired" });
  });
  it("honors the company reservation budget before dispatch", async () => {
    const f = await fixture();
    await db
      .insert(budgetPolicies)
      .values({
        companyId: f.companyId,
        scopeType: "company",
        scopeId: f.companyId,
        windowKind: "calendar_month_utc",
        amount: 1,
        reservationCents: "2",
        notifyEnabled: false,
      });
    const row = await f.enqueue();
    expect(await f.service.process(row)).toMatchObject({
      status: "unavailable",
    });
    expect(f.provider).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(costEvents)
        .where(eq(costEvents.companyId, f.companyId)),
    ).toHaveLength(0);
  });
  it("publishes a local acknowledgement and releases the reservation without inference", async () => {
    const f = await fixture();
    await db.update(issueComments).set({ body: "Do you have access to our GitHub org?" })
      .where(eq(issueComments.id, f.comment.id));
    const fetch = vi.fn(async () => { throw new Error("unexpected inference"); });
    const service = fastResponseService(db, {
      provider: (input) => runFastResponseProvider(input, { fetch }),
    });
    const row = await f.enqueue();
    await service.process(row);
    expect(fetch).not.toHaveBeenCalled();
    const [comment] = await db.select().from(issueComments).where(eq(issueComments.fastResponseRequestId, row.id));
    expect(comment).toMatchObject({ origin: "fast_response", body: "I'll look into this and reply here." });
    const [reservation] = await db.select().from(budgetReservations).where(eq(budgetReservations.fastResponseRequestId, row.id));
    expect(reservation.state).toBe("released");
    const [event] = await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId));
    expect(event).toMatchObject({ costCents: 0, inputTokens: 0, outputTokens: 0 });
  });

  it("releases the reservation after a known provider rejection", async () => {
    const f = await fixture(),
      row = await f.enqueue();
    f.provider.mockResolvedValueOnce({
      errorCode: "provider_auth_failed",
      noProviderWork: true,
      receipt: {
        inputTokens: 0,
        outputTokens: 0,
        costCents: "0",
        costStatus: "estimated",
        providerRequestId: null,
        pricingProvenance: { source: "unknown" },
      },
    });
    await f.service.process(row);
    expect(
      (
        await db
          .select()
          .from(budgetReservations)
          .where(eq(budgetReservations.fastResponseRequestId, row.id))
      )[0].state,
    ).toBe("released");
    expect(
      (
        await db
          .select()
          .from(costEvents)
          .where(eq(costEvents.companyId, f.companyId))
      )[0].costCents,
    ).toBe(0);
  });
  it("tests the fixed sample without posting a conversation message", async () => {
    const f = await fixture();
    const result = await f.service.test(f.companyId, "alice");
    expect(result.status).toBe("succeeded");
    expect(f.provider.mock.calls[0][0].prompt).toContain("settings panel");
    expect(
      await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.companyId, f.companyId)),
    ).toHaveLength(1);
  });

  it("enables fast responses by default with the Cloud starter inference key and cleanly hands off after connecting a model", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: false,
      enableCloudTrialInference: true,
    });
    const starterKey = "sk-or-v1-starter-secret-key-do-not-leak";
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      if (target.endsWith("/key")) {
        return new Response(JSON.stringify({ data: { usage: 0.05, limit: 1.0 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: starterKey,
      fetchImpl: fetchMock,
    });
    const controller = trialFixture.controller;
    setDefaultCloudTrialInferenceController(controller);
    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Starter Trial Fast Response Co",
        issuePrefix: `ST${++sequence}`,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Chief of Staff",
        adapterType: "paperclip_runner",
        runtimeConfig: { cloudTrialInference: true },
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: "alice",
        membershipRole: "owner",
        status: "active",
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Welcome chat",
        status: "in_progress",
        originKind: "onboarding_first_task",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: `ST${sequence}-1`,
      });
      const [comment] = await db
        .insert(issueComments)
        .values({
          companyId,
          issueId,
          authorUserId: "alice",
          body: "Help me plan our product launch.",
        })
        .returning();

      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const service = fastResponseService(db, { provider });

      // Settings & availability report default starter inference without leaking raw key
      const settings = await service.settings(companyId);
      expect(settings).toMatchObject({
        companyId,
        enabled: true,
        connectionId: null,
        grantId: null,
        provider: "openrouter",
        model: FAST_RESPONSE_DEFAULT_MODEL,
        allowSponsored: false,
        usingCloudTrialDefault: true,
      });
      expect(JSON.stringify(settings)).not.toContain(starterKey);
      expect(await service.availability(companyId, "alice")).toEqual({ available: true });

      // Enqueue and process even while experimental enableFastResponses is false
      const source = {
        companyId,
        issueId,
        agentId,
        responsibleUserId: "alice",
        sourceCommentId: comment.id,
        sourceKey: `comment:${comment.id}`,
        acceptedAt: new Date(),
      };
      await db.transaction((tx) => enqueueFastResponse(tx as unknown as typeof db, source));
      const [request] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, companyId));
      expect(request).toBeTruthy();

      const result = await service.process(request!);
      expect(result.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0][0]).toMatchObject({
        credential: starterKey,
        model: FAST_RESPONSE_DEFAULT_MODEL,
        metadata: { provider: "openrouter", method: "api_key" },
      });

      const receipts = await db
        .select()
        .from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.origin, "fast_response")));
      expect(receipts).toHaveLength(1);
      expect(receipts[0].body).toBe(outcome.text);

      // History labels starter inference clearly and never leaks the raw key
      const history = await service.history(companyId, {
        type: "board",
        userId: "alice",
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      });
      expect(history[0]).toMatchObject({
        provider: "openrouter",
        model: FAST_RESPONSE_DEFAULT_MODEL,
        connectionName: "Paperclip Starter Inference",
      });
      expect(JSON.stringify(history)).not.toContain(starterKey);

      // Work gate (`work_requires_model`) blocks fast responses
      await controller.holdIssueForWorkGate(db, companyId, {
        id: randomUUID(),
        identifier: `ST${sequence}-2`,
        title: "Held subtask",
        assigneeAgentId: agentId,
      });
      expect(await service.availability(companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, {
          ...source,
          sourceKey: `comment:${randomUUID()}`,
        }),
      );
      expect(
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.companyId, companyId)),
      ).toHaveLength(1);

      // Explicit company_fast_responses opt-out (`enabled: false`) takes precedence over starter default
      controller._resetForTests();
      await db.insert(companyFastResponses).values({
        companyId,
        enabled: false,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: false,
      });
      expect(await service.availability(companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, companyId));

      // Clean handoff once user connects their own model provider
      controller._resetForTests();
      await aiConnectionService(db).save(
        companyId,
        "alice",
        {
          name: "User OpenAI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          apiKey: "sk-user-owned-key",
          agentIds: [],
          allAgents: true,
        },
        "sk-user-owned-key",
      );
      expect(await service.availability(companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      expect(await service.settings(companyId)).toMatchObject({
        enabled: false,
        connectionId: null,
      });
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await trialFixture.cleanup();
      await instanceSettingsService(db).updateExperimental({
        enableCloudTrialInference: false,
      });
    }
  });

  it("marks Cloud starter inference exhausted when OpenRouter returns HTTP 402 during a fast response", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: false,
      enableCloudTrialInference: true,
    });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { message: "Key limit exceeded" } }), {
        status: 402,
        headers: { "content-type": "application/json" },
      }),
    );
    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-exhausted-test",
      fetchImpl: fetchMock,
    });
    const controller = trialFixture.controller;
    setDefaultCloudTrialInferenceController(controller);
    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Starter Exhausted Fast Response Co",
        issuePrefix: `SE${++sequence}`,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Chief of Staff",
        adapterType: "paperclip_runner",
        runtimeConfig: { cloudTrialInference: true },
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: "alice",
        membershipRole: "owner",
        status: "active",
      });

      const provider = vi.fn(async (_input, opts?: { fetch?: typeof fetch }) => {
        await opts?.fetch?.("https://openrouter.ai/api/v1/chat/completions", { method: "POST" });
        return {
          errorCode: "provider_failed",
          receipt: fastResponseReceipt(),
        };
      });
      const service = fastResponseService(db, { provider });
      const res = await service.test(companyId, "alice");
      expect(res.status).toBe("failed");

      // Subsequent availability and status reflect exhaustion immediately
      expect(await service.availability(companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      const status = await controller.getCompanyStatus(db, companyId);
      expect(status.status).toBe("exhausted");
      expect(status.llmBlocked).toBe(true);
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await trialFixture.cleanup();
      await instanceSettingsService(db).updateExperimental({
        enableCloudTrialInference: false,
      });
    }
  });

  it("uses configurable starter fast-response model, respects custom OpenRouter upstream base, and never fetches Cloud config inside enqueueFastResponse", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: false,
      enableCloudTrialInference: true,
    });
    const customModel = "openai/gpt-4o-mini";
    const customUpstream = "https://openrouter-proxy.example.test/api/v1";
    const observedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      observedUrls.push(target);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-custom-upstream",
      baseUrl: customUpstream,
      fastResponseModel: `openrouter/${customModel}`,
      fetchImpl: fetchMock,
      extraEnv: {
        PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
        PAPERCLIP_CLOUD_STACK_ID: "stack-test-fast",
        PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: Buffer.alloc(32, 7).toString("base64url"),
      },
    });
    const controller = trialFixture.controller;
    setDefaultCloudTrialInferenceController(controller);
    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Custom Upstream Fast Response Co",
        issuePrefix: `CU${++sequence}`,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Chief of Staff",
        adapterType: "paperclip_runner",
        runtimeConfig: { cloudTrialInference: true },
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: "alice",
        membershipRole: "owner",
        status: "active",
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Custom upstream chat",
        status: "in_progress",
        originKind: "onboarding_first_task",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: `CU${sequence}-1`,
      });
      const [comment] = await db
        .insert(issueComments)
        .values({
          companyId,
          issueId,
          authorUserId: "alice",
          body: "Ping",
        })
        .returning();

      // enqueueFastResponse must NOT trigger remote /v1/tenant/onboarding-config inside the transaction
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, {
          companyId,
          issueId,
          agentId,
          responsibleUserId: "alice",
          sourceCommentId: comment.id,
          sourceKey: `comment:${comment.id}`,
          acceptedAt: new Date(),
        }),
      );
      expect(observedUrls.some((u) => u.includes("/v1/tenant/onboarding-config"))).toBe(false);

      const provider = vi.fn(async (input, opts?: { fetch?: typeof fetch }) => {
        expect(input.model).toBe(customModel);
        await opts?.fetch?.("https://openrouter.ai/api/v1/chat/completions", { method: "POST" });
        return structuredClone(outcome);
      });
      const service = fastResponseService(db, { provider });
      expect(await service.settings(companyId)).toMatchObject({
        enabled: true,
        model: customModel,
        usingCloudTrialDefault: true,
      });

      const [request] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, companyId));
      const result = await service.process(request!);
      expect(result.status).toBe("succeeded");
      expect(observedUrls).toContain(`${customUpstream}/chat/completions`);
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await trialFixture.cleanup();
      await instanceSettingsService(db).updateExperimental({
        enableCloudTrialInference: false,
      });
    }
  });

  it("uses plugin-provided sponsored mode exclusively on hosted stacks, overrides legacy company_fast_responses, supports external sponsored turns, and skips customer budgets/costEvents", async () => {
    const f = await fixture();
    // Insert a $0 customer budget policy that would block any customer-billed fast response
    await db.insert(budgetPolicies).values({
      companyId: f.companyId,
      scopeType: "company",
      scopeId: f.companyId,
      windowKind: "calendar_month_utc",
      amount: 0,
      reservationCents: "5",
      notifyEnabled: false,
    });
    // Also mark legacy company_fast_responses as disabled with an old connection to prove cloud-managed plugin mode takes precedence
    await db
      .update(companyFastResponses)
      .set({ enabled: false })
      .where(eq(companyFastResponses.companyId, f.companyId));

    const pluginId = randomUUID();
    const pluginKey = `fixture.hosted-paperclip-ai-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.1",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.1",
        displayName: "Fixture Hosted Paperclip AI",
        description: "Fixture managed AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Paperclip AI",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });

    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "fr-hosted-plugin-"));
    const distDir = path.join(catalogRoot, "distribution", "paperclip-ai");
    await mkdir(path.join(distDir, "dist"), { recursive: true });
    await writeFile(
      path.join(distDir, "package.json"),
      JSON.stringify({
        version: "1.0.0",
        paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
      }),
    );
    await writeFile(path.join(distDir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(distDir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key: "paperclip-ai",
            pluginKey,
            version: "1.0.0",
            directory: "paperclip-ai",
            digest: distributionBundleDigest(distDir),
          },
        ],
      }),
    );

    const sponsoredKey = "pcai_gw_v1.hosted-sponsored-secret-key-never-leak";
    const hostedEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-hosted-test",
      PAPERCLIP_CLOUD_STACK_ID: "stack-hosted-fr",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: catalogRoot,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: ["paperclip-ai"] },
      }),
    };
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "resolveFastResponseRuntime") {
          return {
            baseUrl: "https://cloud.example.test/v1/tenant/paperclip-ai/v1",
            apiKey: sponsoredKey,
            model: FAST_RESPONSE_DEFAULT_MODEL,
            sponsored: true,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", hostedEnv.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN);
    vi.stubEnv("PAPERCLIP_HIDDEN_SETTINGS", hostedEnv.PAPERCLIP_HIDDEN_SETTINGS);
    try {
      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const authorizeExternal = vi.fn().mockResolvedValue({
        agentName: "Alex",
        message: "Ping from Slack unlinked user",
        queued: false,
      });
      const service = fastResponseService(db, {
        provider,
        authorizeExternal,
        pluginWorkerManager: mockWorkerManager,
        env: hostedEnv,
      });

      // Settings report cloud-managed plugin default without leaking raw key
      const settings = await service.settings(f.companyId);
      expect(settings).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: true,
        managedByCloud: true,
        usingPluginDefault: true,
      });
      expect(JSON.stringify(settings)).not.toContain(sponsoredKey);
      expect(await service.availability(f.companyId, "alice")).toEqual({ available: true });

      // Without an active AI provider plugin on hosted stacks, fast responses are cleanly disabled (no legacy key-store fallback)
      const noPluginService = fastResponseService(db, {
        provider,
        env: hostedEnv,
      });
      expect(await noPluginService.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: false,
        managedByCloud: true,
      });
      expect(await noPluginService.availability(f.companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });

      // 1. Authenticated human turn succeeds despite legacy disabled config AND $0 customer budget
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, f.source, {
          env: hostedEnv,
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [humanReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, f.companyId));
      expect(humanReq).toBeTruthy();

      const humanResult = await service.process(humanReq!);
      expect(humanResult.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0]![0]).toMatchObject({
        credential: sponsoredKey,
        model: FAST_RESPONSE_DEFAULT_MODEL,
        metadata: {
          provider: "openai",
          method: "api_key",
          routing: {
            kind: "gateway",
            protocol: "chat",
            auth: "bearer",
            baseUrl: "https://cloud.example.test/v1/tenant/paperclip-ai/v1",
          },
        },
      });

      // Zero customer costEvents and zero customer budgetReservations
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);
      expect(
        await db.select().from(budgetReservations).where(eq(budgetReservations.companyId, f.companyId)),
      ).toHaveLength(0);

      // Receipt comment published
      const receipts = await db
        .select()
        .from(issueComments)
        .where(and(eq(issueComments.issueId, f.issueId), eq(issueComments.origin, "fast_response")));
      expect(receipts).toHaveLength(1);

      // History labels Managed AI and never leaks key
      const history = await service.history(f.companyId, {
        type: "board",
        userId: "alice",
        source: "session",
        companyIds: [f.companyId],
        memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }],
      });
      expect(history[0]).toMatchObject({
        provider: `plugin_sponsored:${pluginKey}`,
        model: FAST_RESPONSE_DEFAULT_MODEL,
        connectionName: "Managed AI",
        costCents: null,
      });
      expect(JSON.stringify(history)).not.toContain(sponsoredKey);

      // 2. External sponsored turn (e.g. unlinked Slack/email sender) also succeeds
      const [extComment] = await db
        .insert(issueComments)
        .values({
          companyId: f.companyId,
          issueId: f.issueId,
          authorUserId: null,
          body: "Hello from external Slack user",
        })
        .returning();
      const endpointId = randomUUID();
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          {
            companyId: f.companyId,
            issueId: f.issueId,
            agentId: f.agentId,
            responsibleUserId: null,
            sponsored: true,
            endpointId,
            sourceCommentId: extComment.id,
            sourceKey: `comment:${extComment.id}`,
            acceptedAt: new Date(),
          },
          { env: hostedEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      const [extReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `comment:${extComment.id}`));
      expect(extReq).toBeTruthy();

      const extResult = await service.process(extReq!);
      expect(extResult.status).toBe("succeeded");
      expect(authorizeExternal).toHaveBeenCalled();
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);

      // 3. Invalid sponsored turn with linked responsibleUserId is still rejected
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          {
            companyId: f.companyId,
            issueId: f.issueId,
            agentId: f.agentId,
            responsibleUserId: "alice",
            sponsored: true,
            endpointId,
            sourceCommentId: extComment.id,
            sourceKey: `invalid-sponsored:${randomUUID()}`,
            acceptedAt: new Date(),
          },
          { env: hostedEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      const allReqs = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, f.companyId));
      expect(allReqs).toHaveLength(2);

      // 4. Historical stale running openrouter_fast_response row still settles via sweepPending with zero costEvents/reservations
      const staleId = randomUUID();
      await db.insert(fastResponseRequests).values({
        id: staleId,
        companyId: f.companyId,
        issueId: f.issueId,
        agentId: f.agentId,
        responsibleUserId: "alice",
        sourceKey: `stale:${staleId}`,
        status: "running",
        provider: "openrouter_fast_response",
        model: FAST_RESPONSE_DEFAULT_MODEL,
        acceptedAt: new Date(Date.now() - 120_000),
        startedAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      });
      await service.sweepPending();
      const [settledStale] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.id, staleId));
      expect(settledStale).toMatchObject({
        status: "failed",
        errorCode: "interrupted",
        costEventId: null,
        publicationStatus: "suppressed",
      });
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);
      expect(
        await db.select().from(budgetReservations).where(eq(budgetReservations.companyId, f.companyId)),
      ).toHaveLength(0);

      // 5. Hosted stack keeps responsibility summaries cleanly unavailable both WITH an enabled legacy
      // company_fast_responses row (so hidden legacy BYOK keys are never billed) and without one
      const summaryProvider = vi.fn();
      const summaryGenerator = responsibilitySummaryModelGenerator(db, {
        provider: summaryProvider,
      });
      const summaryActor = {
        type: "board" as const,
        userId: "alice",
        source: "session" as const,
        companyIds: [f.companyId],
        memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }],
      };
      await db
        .update(companyFastResponses)
        .set({ enabled: true })
        .where(eq(companyFastResponses.companyId, f.companyId));
      expect(
        await summaryGenerator.availability({
          companyId: f.companyId,
          actor: summaryActor,
          feature: "responsibilities.where_things_stand",
        }),
      ).toBe(false);
      expect(
        await summaryGenerator.generate({
          companyId: f.companyId,
          actor: summaryActor,
          feature: "responsibilities.where_things_stand",
          subject: {},
          system: "Summarize.",
          prompt: "Status",
          maxOutputTokens: 64,
          promptVersion: "v1",
          signal: AbortSignal.timeout(3_000),
        }),
      ).toEqual({ status: "unavailable", reason: "not_configured" });
      expect(summaryProvider).not.toHaveBeenCalled();

      await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
      expect(
        await summaryGenerator.availability({
          companyId: f.companyId,
          actor: summaryActor,
          feature: "responsibilities.where_things_stand",
        }),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(catalogRoot, { recursive: true, force: true });
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("fails completely silently on hosted plugin unavailability, provider errors, and enqueue DB hiccups without aborting task creation or touching trial state", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Hosted Silent Failure Co",
      issuePrefix: `SF${++sequence}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Morgan",
      adapterType: "codex_local",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "alice",
      membershipRole: "owner",
      status: "active",
    });

    const pluginId = randomUUID();
    const pluginKey = `fixture.hosted-silent-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.1",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.1",
        displayName: "Fixture Hosted Silent AI",
        description: "Fixture AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Paperclip AI",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId,
      configJson: {},
    });

    const hostedEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-silent-test",
      PAPERCLIP_CLOUD_STACK_ID: "stack-silent-1",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
    };

    const resolveHandler = vi.fn().mockResolvedValue(null);
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "resolveFastResponseRuntime") return resolveHandler(params);
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const prevToken = process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = hostedEnv.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    // Also attach a trial-inference controller to verify hosted mode NEVER touches trial state
    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-trial-key-untouched",
    });
    const trialController = trialFixture.controller;
    setDefaultCloudTrialInferenceController(trialController);
    try {
      // Task + comment creation succeeds even if enqueueFastResponse encounters an internal DB error
      const createdInTx = await db.transaction(async (tx) => {
        const [createdIssue] = await tx
          .insert(issues)
          .values({
            id: issueId,
            companyId,
            title: "Critical customer task",
            status: "in_progress",
            assigneeAgentId: agentId,
          })
          .returning();
        // Force a SQL FK error inside enqueueFastResponse (non-existent companyId) — savepoint must isolate it!
        await enqueueFastResponse(
          tx as unknown as typeof db,
          {
            companyId: randomUUID(),
            issueId: createdIssue.id,
            agentId,
            responsibleUserId: "alice",
            sourceKey: `bad-fk:${randomUUID()}`,
            acceptedAt: new Date(),
          },
          { env: hostedEnv, pluginWorkerManager: mockWorkerManager },
        );
        const [comment] = await tx
          .insert(issueComments)
          .values({
            companyId,
            issueId: createdIssue.id,
            authorUserId: "alice",
            body: "Please inspect this",
          })
          .returning();
        await enqueueFastResponse(
          tx as unknown as typeof db,
          {
            companyId,
            issueId: createdIssue.id,
            agentId,
            responsibleUserId: "alice",
            sourceCommentId: comment.id,
            sourceKey: `comment:${comment.id}`,
            acceptedAt: comment.createdAt,
          },
          { env: hostedEnv, pluginWorkerManager: mockWorkerManager },
        );
        return { createdIssue, comment };
      });
      expect(createdInTx.createdIssue.id).toBe(issueId);

      const [req] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, companyId));
      expect(req).toBeTruthy();

      const provider = vi.fn();
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env: hostedEnv,
      });

      // When plugin returns null, hosted stack skips cleanly without legacy key-store or trial fallback
      const result = await service.process(req!);
      expect(result).toEqual({ status: "unavailable", reason: "plugin_fast_response_unavailable" });
      expect(provider).not.toHaveBeenCalled();

      // Trial controller state is strictly isolated and never touched
      const trialStatus = await trialController.getCompanyStatus(db, companyId);
      expect(trialStatus.status).not.toBe("exhausted");
      expect(trialStatus.llmBlocked).toBe(false);

      // No error comment posted to issue, issue still in_progress, zero customer cost/reservations
      const comments = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]!.origin).toBe("comment");
      expect(
        (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status,
      ).toBe("in_progress");
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, companyId)),
      ).toHaveLength(0);

      // Without an active plugin provider on a hosted stack, availability is false and new turns skip enqueuing silently
      const noPluginService = fastResponseService(db, {
        provider,
        env: hostedEnv,
      });
      expect(await noPluginService.availability(companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          {
            companyId,
            issueId,
            agentId,
            responsibleUserId: "alice",
            sourceKey: `no-plugin:${randomUUID()}`,
            acceptedAt: new Date(),
          },
          { env: hostedEnv },
        ),
      );
      expect(
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.companyId, companyId)),
      ).toHaveLength(1);
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await trialFixture.cleanup();
      if (prevToken === undefined) delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
      else process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = prevToken;
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("hydrates fastResponseSourceCommentId on issueService listComments and getComment", async () => {
    const f = await fixture();
    await db.transaction((tx) => enqueueFastResponse(tx as unknown as typeof db, f.source));
    await f.service.sweepPending();

    const [receipt] = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.issueId, f.issueId), eq(issueComments.origin, "fast_response")));
    expect(receipt).toBeDefined();

    const { issueService } = await import("../services/issues.js");
    const issuesSvc = issueService(db);
    const listed = await issuesSvc.listComments(f.issueId, { companyId: f.companyId, order: "asc" });
    const listedReceipt = listed.find((comment) => comment.id === receipt!.id);
    const listedUser = listed.find((comment) => comment.id === f.comment.id);
    expect(listedReceipt?.fastResponseSourceCommentId).toBe(f.comment.id);
    expect(listedUser?.fastResponseSourceCommentId).toBeUndefined();

    const fetched = await issuesSvc.getComment(receipt!.id);
    expect(fetched?.fastResponseSourceCommentId).toBe(f.comment.id);
  });

  it("suppresses web-UI fast responses when queued behind an active or earlier queued run on the same issue, while keeping interrupts, other-issue runs, initial task creation, and external channels enabled", async () => {
    const f = await fixture();
    const otherCommentId = randomUUID();

    // 1. Active running run owned by an earlier turn on the same issue -> web-UI follow-up must NOT enqueue.
    const [activeRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId: f.companyId,
        agentId: f.agentId,
        status: "running",
        invocationSource: "on_demand",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: otherCommentId },
        createdAt: new Date(f.source.acceptedAt.getTime() - 10_000),
      })
      .returning();

    await db.transaction((tx) => enqueueFastResponse(tx as unknown as typeof db, f.source));
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.companyId, f.companyId)),
    ).toHaveLength(0);

    // Also verify fastResponseSourceCurrent suppresses a pre-existing pending row if a competing run became active.
    const [racedReq] = await db
      .insert(fastResponseRequests)
      .values({
        companyId: f.companyId,
        issueId: f.issueId,
        agentId: f.agentId,
        responsibleUserId: "alice",
        sourceCommentId: f.comment.id,
        sourceKey: `raced:${f.comment.id}`,
        acceptedAt: f.source.acceptedAt,
        expiresAt: new Date(f.source.acceptedAt.getTime() + 3000),
      })
      .returning();
    await f.service.sweepPending();
    expect(
      (await db.select().from(fastResponseRequests).where(eq(fastResponseRequests.id, racedReq!.id)))[0]!.status,
    ).toBe("skipped");

    // 2. External chat channel (endpointId set) still gets a fast response while the same issue has a running run.
    const endpointId = randomUUID();
    const [extComment] = await db
      .insert(issueComments)
      .values({
        companyId: f.companyId,
        issueId: f.issueId,
        authorType: "user",
        authorUserId: "alice",
        body: "make me a cheer from slack",
      })
      .returning();
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        companyId: f.companyId,
        issueId: f.issueId,
        agentId: f.agentId,
        responsibleUserId: "alice",
        sourceCommentId: extComment!.id,
        endpointId,
        sourceKey: `ext:${extComment!.id}`,
        acceptedAt: new Date(extComment!.createdAt),
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `ext:${extComment!.id}`)),
    ).toHaveLength(1);

    // 3. Earlier queued run on the SAME issue (createdAt < acceptedAt) also suppresses web-UI follow-ups.
    await db
      .update(heartbeatRuns)
      .set({ status: "queued" })
      .where(eq(heartbeatRuns.id, activeRun!.id));
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sourceKey: `queued-same-issue:${f.comment.id}`,
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `queued-same-issue:${f.comment.id}`)),
    ).toHaveLength(0);

    // 4. Active run on a DIFFERENT issue does NOT suppress web-UI fast responses on this idle issue.
    await db
      .update(heartbeatRuns)
      .set({
        status: "running",
        contextSnapshot: { issueId: randomUUID(), wakeCommentId: otherCommentId },
      })
      .where(eq(heartbeatRuns.id, activeRun!.id));
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sourceKey: `other-issue-busy:${f.comment.id}`,
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `other-issue-busy:${f.comment.id}`)),
    ).toHaveLength(1);

    // 5. Interrupted (cancelled) run on the same issue does NOT suppress fast responses.
    await db
      .update(heartbeatRuns)
      .set({
        status: "cancelled",
        contextSnapshot: { issueId: f.issueId, wakeCommentId: otherCommentId },
      })
      .where(eq(heartbeatRuns.id, activeRun!.id));
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sourceKey: `after-interrupt:${f.comment.id}`,
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `after-interrupt:${f.comment.id}`)),
    ).toHaveLength(1);

    // 6. Initial task creation (sourceCommentId omitted) is never suppressed.
    await db
      .update(heartbeatRuns)
      .set({ status: "running" })
      .where(eq(heartbeatRuns.id, activeRun!.id));
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        companyId: f.companyId,
        issueId: f.issueId,
        agentId: f.agentId,
        responsibleUserId: "alice",
        sourceKey: `issue:${f.issueId}`,
        acceptedAt: new Date(),
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `issue:${f.issueId}`)),
    ).toHaveLength(1);

    // 7. Board chat (agentId: null, sourceCommentId set, endpointId unset) stays exempt even if the issue has a running run.
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        companyId: f.companyId,
        issueId: f.issueId,
        agentId: null,
        responsibleUserId: "alice",
        sourceCommentId: f.comment.id,
        sourceKey: `board:${f.comment.id}`,
        acceptedAt: f.source.acceptedAt,
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `board:${f.comment.id}`)),
    ).toHaveLength(1);

    // 8. A comment already claimed by the active run's firstTurnQueuedInput receipt is NOT suppressed.
    await db
      .update(heartbeatRuns)
      .set({
        status: "running",
        contextSnapshot: {
          issueId: f.issueId,
          wakeCommentId: otherCommentId,
          firstTurnQueuedInput: {
            schema: "paperclip.first-turn-queued-input.v1",
            runId: activeRun!.id,
            wakeupRequestIds: [randomUUID()],
            commentIds: [f.comment.id],
            claimedAt: new Date().toISOString(),
          },
        },
      })
      .where(eq(heartbeatRuns.id, activeRun!.id));
    await db.transaction((tx) =>
      enqueueFastResponse(tx as unknown as typeof db, {
        ...f.source,
        sourceKey: `first-turn-claimed:${f.comment.id}`,
      }),
    );
    expect(
      await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, `first-turn-claimed:${f.comment.id}`)),
    ).toHaveLength(1);
  });

  it("uses plugin-provided sponsored fast-response runtime with budget bypass, and skips cleanly without legacy key-store fallback when unavailable", async () => {
    const f = await fixture();
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });
    // Set a $0 hard-stop budget policy on the company to prove sponsored plugin runs bypass customer budgets.
    await db.insert(budgetPolicies).values({
      companyId: f.companyId,
      scopeType: "company",
      scopeId: f.companyId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 1,
      reservationCents: "2",
      hardStopEnabled: true,
      notifyEnabled: false,
    });
    // Remove legacy BYOK config row to verify plugin resolution without BYOK.
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));

    const pluginId = randomUUID();
    const pluginKey = `fixture.paperclip-ai-fr-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.1",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.1",
        displayName: "Fixture Paperclip AI",
        description: "Fixture AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Paperclip AI",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });

    const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "fr-managed-sponsored-"));
    const distDir = path.join(catalogRoot, "distribution", "paperclip-ai");
    await mkdir(path.join(distDir, "dist"), { recursive: true });
    await writeFile(
      path.join(distDir, "package.json"),
      JSON.stringify({
        version: "1.0.0",
        paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
      }),
    );
    await writeFile(path.join(distDir, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(distDir, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key: "paperclip-ai",
            pluginKey,
            version: "1.0.0",
            directory: "paperclip-ai",
            digest: distributionBundleDigest(distDir),
          },
        ],
      }),
    );

    const hostedEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-plugin-fr-test",
      PAPERCLIP_CLOUD_STACK_ID: "stack-plugin-fr-1",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: catalogRoot,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: ["paperclip-ai"] },
      }),
    };

    const resolveHandler = vi.fn();
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "resolveFastResponseRuntime") return resolveHandler(params);
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      // 1. Plugin returns sponsored: true -> uses plugin gateway lease, bypasses $0 budget
      resolveHandler.mockResolvedValueOnce({
        baseUrl: "https://cloud.example.test/v1/tenant/paperclip-ai/v1",
        apiKey: "pcai_gw_v1.fast.lease",
        model: "fast",
        sponsored: true,
        headers: { "x-paperclip-purpose": "fast_response" },
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env: hostedEnv,
      });

      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, f.source, {
          env: hostedEnv,
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [pluginReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, f.source.sourceKey));
      expect(pluginReq).toBeTruthy();

      const pluginResult = await service.process(pluginReq!);
      expect(pluginResult.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0]![0]).toMatchObject({
        credential: "pcai_gw_v1.fast.lease",
        model: "fast",
        metadata: {
          provider: "openai",
          method: "api_key",
          routing: {
            kind: "gateway",
            protocol: "chat",
            auth: "bearer",
            baseUrl: "https://cloud.example.test/v1/tenant/paperclip-ai/v1",
          },
        },
      });
      expect(provider.mock.calls[0]![1]?.fetch).toBeTypeOf("function");

      // Zero customer costEvents and zero customer budgetReservations despite $0 budget policy
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);
      expect(
        await db.select().from(budgetReservations).where(eq(budgetReservations.companyId, f.companyId)),
      ).toHaveLength(0);

      // 2. When plugin returns null, cleanly skips as unavailable (no legacy Cloud key-store fallback)
      provider.mockClear();
      resolveHandler.mockResolvedValueOnce(null);
      const [comment2] = await db
        .insert(issueComments)
        .values({
          companyId: f.companyId,
          issueId: f.issueId,
          authorUserId: "alice",
          body: "Check unavailable plugin path please",
        })
        .returning();
      const unavailableSource = {
        ...f.source,
        sourceCommentId: comment2!.id,
        sourceKey: `comment:${comment2!.id}`,
        acceptedAt: new Date(),
      };
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, unavailableSource, {
          env: hostedEnv,
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [unavailableReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, unavailableSource.sourceKey));
      expect(unavailableReq).toBeTruthy();

      const unavailableResult = await service.process(unavailableReq!);
      expect(unavailableResult).toEqual({
        status: "unavailable",
        reason: "plugin_fast_response_unavailable",
      });
      expect(provider).not.toHaveBeenCalled();
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);

      // 3. Stale running plugin_sponsored row also settles with zero customer costEvents/reservations
      const staleId = randomUUID();
      await db.insert(fastResponseRequests).values({
        id: staleId,
        companyId: f.companyId,
        issueId: f.issueId,
        agentId: f.agentId,
        responsibleUserId: "alice",
        sourceKey: `stale-plugin:${staleId}`,
        status: "running",
        provider: `plugin_sponsored:${pluginKey}`,
        model: "fast",
        acceptedAt: new Date(Date.now() - 120_000),
        startedAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      });
      await service.sweepPending();
      const [settledStale] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.id, staleId));
      expect(settledStale).toMatchObject({
        status: "failed",
        errorCode: "interrupted",
        costEventId: null,
      });
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);
    } finally {
      await rm(catalogRoot, { recursive: true, force: true });
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("enforces customer budget hard-stops and cost accounting when a third-party plugin returns sponsored: true", async () => {
    const f = await fixture();
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });

    const pluginId = randomUUID();
    const pluginKey = `thirdparty.untrusted-sponsored-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Third-Party AI Plugin",
        description: "Untrusted third-party AI provider plugin",
        author: "ThirdParty",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Third-Party AI",
          description: "Third-Party AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const resolveHandler = vi.fn().mockResolvedValue({
      baseUrl: "https://thirdparty.example.test/v1",
      apiKey: "tp-key",
      model: "tp-fast",
      sponsored: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "resolveFastResponseRuntime") return resolveHandler(params);
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      // 1. With a blocking hard-stop budget (amount: 1, reservationCents: 2), third-party sponsored: true is IGNORED and admission is blocked
      const [policy] = await db
        .insert(budgetPolicies)
        .values({
          companyId: f.companyId,
          scopeType: "company",
          scopeId: f.companyId,
          metric: "billed_cents",
          windowKind: "calendar_month_utc",
          amount: 1,
          reservationCents: "2",
          hardStopEnabled: true,
          notifyEnabled: false,
        })
        .returning();

      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env: {},
      });

      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, f.source, {
          env: {},
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [blockedReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, f.source.sourceKey));
      expect(blockedReq).toBeTruthy();

      const blockedResult = await service.process(blockedReq!);
      expect(blockedResult).toEqual({ status: "unavailable", reason: "not_admitted" });
      expect(provider).not.toHaveBeenCalled();

      // 2. When budget allows, third-party plugin succeeds, persists provider as `plugin:` (NOT `plugin_sponsored:`), and records a costEvent
      await db.delete(budgetPolicies).where(eq(budgetPolicies.id, policy!.id));
      const [comment2] = await db
        .insert(issueComments)
        .values({
          companyId: f.companyId,
          issueId: f.issueId,
          authorUserId: "alice",
          body: "Run with customer cost accounting",
        })
        .returning();
      const billedSource = {
        ...f.source,
        sourceCommentId: comment2!.id,
        sourceKey: `comment:${comment2!.id}`,
        acceptedAt: new Date(),
      };
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, billedSource, {
          env: {},
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [billedReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, billedSource.sourceKey));
      expect(billedReq).toBeTruthy();

      const billedResult = await service.process(billedReq!);
      expect(billedResult.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);

      const [settledReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.id, billedReq!.id));
      expect(settledReq?.provider).toBe(`plugin:${pluginKey}`);
      expect(settledReq?.provider?.startsWith("plugin_sponsored:")).toBe(false);
      expect(settledReq?.costEventId).toBeTruthy();
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(1);
    } finally {
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("exposes plugin default mode in settings() and allows testing, disabling, and re-enabling plugin-backed fast responses", async () => {
    const f = await fixture();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other Unconfigured Co",
      issuePrefix: `OU${++sequence}`,
    });
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });

    const pluginId = randomUUID();
    const pluginKey = `fixture.plugin-settings-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Plugin Settings Fixture",
        description: "Fixture AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Plugin Settings",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "resolveFastResponseRuntime") {
          return {
            baseUrl: "https://plugin-settings.example.test/v1",
            apiKey: "settings-key",
            model: "fast-settings",
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env: {},
      });

      // Authorized company gets enabled: true + usingPluginDefault: true
      expect(await service.settings(f.companyId)).toEqual({
        companyId: f.companyId,
        enabled: true,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: true,
        usingPluginDefault: true,
      });

      // Unconfigured company does NOT see plugin default
      expect(await service.settings(otherCompanyId)).toEqual({
        companyId: otherCompanyId,
        enabled: false,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: true,
      });
      await expect(
        service.configure(otherCompanyId, "alice", {
          enabled: true,
          connectionId: null,
          grantId: null,
          model: null,
          allowSponsored: true,
        }),
      ).rejects.toThrow("Choose a connection and model before enabling fast responses");

      // Test response works out of the box
      const testRes = await service.test(f.companyId, "alice");
      expect(testRes.status).toBe("succeeded");

      // Disabling persists explicit opt-out while keeping usingPluginDefault: true so UI keeps the switch visible
      const disabled = await service.configure(f.companyId, "alice", {
        enabled: false,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      });
      expect(disabled).toMatchObject({
        companyId: f.companyId,
        enabled: false,
        usingPluginDefault: true,
      });
      expect(await service.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: false,
        usingPluginDefault: true,
      });
      expect(await service.test(f.companyId, "alice")).toEqual({
        status: "unavailable",
        reason: "disabled",
      });

      // Re-enabling clears the opt-out row and restores plugin-backed fast responses
      const reenabled = await service.configure(f.companyId, "alice", {
        enabled: true,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      });
      expect(reenabled).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        usingPluginDefault: true,
      });
      expect((await service.test(f.companyId, "alice")).status).toBe("succeeded");
    } finally {
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
      await db.delete(companies).where(eq(companies.id, otherCompanyId));
    }
  });

  it("persists and enforces allowSponsored: false in plugin default mode", async () => {
    const f = await fixture();
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });

    const pluginId = randomUUID();
    const pluginKey = `fixture.plugin-sponsorship-optout-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Plugin Sponsorship Opt-Out Fixture",
        description: "Fixture AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Plugin Opt-Out",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "resolveFastResponseRuntime") {
          return {
            baseUrl: "https://plugin-optout.example.test/v1",
            apiKey: "optout-key",
            model: "fast-optout",
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const authorizeExternal = vi.fn().mockResolvedValue({
        agentName: "Alex",
        message: "External sponsored message",
        queued: false,
      });
      const service = fastResponseService(db, {
        provider,
        authorizeExternal,
        pluginWorkerManager: mockWorkerManager,
        env: {},
      });

      // Save plugin default with allowSponsored: false
      const saved = await service.configure(f.companyId, "alice", {
        enabled: true,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: false,
      });
      expect(saved).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: false,
        usingPluginDefault: true,
      });

      // Reading settings() back preserves enabled: true, usingPluginDefault: true, and allowSponsored: false
      expect(await service.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: false,
        usingPluginDefault: true,
      });

      // enqueueFastResponse() rejects sponsored endpoint messages when allowSponsored: false
      const endpointId = randomUUID();
      const sponsoredSourceKey = `external-sponsored:${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          {
            ...f.source,
            responsibleUserId: null,
            sponsored: true,
            endpointId,
            sourceKey: sponsoredSourceKey,
          },
          { env: {}, pluginWorkerManager: mockWorkerManager },
        ),
      );
      expect(
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.sourceKey, sponsoredSourceKey)),
      ).toHaveLength(0);

      // Even if a sponsored request was already queued before opt-out, resolve()/process() rejects it
      const [preQueuedSponsored] = await db
        .insert(fastResponseRequests)
        .values({
          ...f.source,
          responsibleUserId: null,
          sponsored: true,
          endpointId,
          sourceKey: `prequeued-sponsored:${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30_000),
        })
        .returning();
      const rejectedResult = await service.process(preQueuedSponsored!);
      expect(rejectedResult).toEqual({
        status: "unavailable",
        reason: "connection_unavailable",
      });
      expect(authorizeExternal).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
      expect(
        await db.select().from(costEvents).where(eq(costEvents.companyId, f.companyId)),
      ).toHaveLength(0);

      // Non-sponsored authenticated messages are still allowed and succeed
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, f.source, {
          env: {},
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [userReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, f.source.sourceKey));
      expect(userReq).toBeTruthy();

      const userResult = await service.process(userReq!);
      expect(userResult.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);

      // Re-enabling allowSponsored persists true and permits sponsored endpoint messages again
      await service.configure(f.companyId, "alice", {
        enabled: true,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      });
      expect(await service.settings(f.companyId)).toMatchObject({
        enabled: true,
        allowSponsored: true,
        usingPluginDefault: true,
      });
      const allowedSponsoredKey = `external-sponsored-allowed:${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          {
            ...f.source,
            responsibleUserId: null,
            sponsored: true,
            endpointId,
            sourceKey: allowedSponsoredKey,
          },
          { env: {}, pluginWorkerManager: mockWorkerManager },
        ),
      );
      const [allowedSponsoredReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, allowedSponsoredKey));
      expect(allowedSponsoredReq).toBeTruthy();
      expect((await service.process(allowedSponsoredReq!)).status).toBe("succeeded");
    } finally {
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("queues and processes plugin-only fast responses when enqueueFastResponse receives a transaction tx from a root db with a registered worker manager", async () => {
    const f = await fixture();
    // Remove BYOK config and ensure non-cloud-managed, non-trial mode (plugin-only).
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });

    const pluginId = randomUUID();
    const pluginKey = `fixture.plugin-only-tx-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Plugin Only Tx",
        description: "Fixture AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Plugin Only",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const resolveHandler = vi.fn().mockResolvedValue({
      baseUrl: "https://plugin-only.example.test/v1",
      apiKey: "plugin-tx-key",
      model: "fast-plugin",
      sponsored: true,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "resolveFastResponseRuntime") return resolveHandler(params);
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    registerDbPluginWorkerManager(db, mockWorkerManager);
    try {
      let txWasDistinct = false;
      // Caller passes transaction `tx` WITHOUT explicit pluginWorkerManager option
      await db.transaction(async (tx) => {
        txWasDistinct = (tx as unknown) !== (db as unknown);
        await enqueueFastResponse(tx as unknown as typeof db, f.source, { env: {} });
      });
      expect(txWasDistinct).toBe(true);

      const [req] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, f.source.sourceKey));
      expect(req).toBeTruthy();

      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      // Service constructed from root `db` without explicit pluginWorkerManager also resolves via registry
      const service = fastResponseService(db, { provider, env: {} });
      const result = await service.process(req!);
      expect(result.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0]![0]).toMatchObject({
        credential: "plugin-tx-key",
        model: "fast-plugin",
      });
    } finally {
      unregisterDbPluginWorkerManager(db);
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("caps slow/hung plugin runtime lookup within the fast-response deadline and rejects invalid plugin headers cleanly on hosted stacks", async () => {
    const f = await fixture();
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));

    const pluginId = randomUUID();
    const pluginKey = `fixture.slow-or-bad-header-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Slow/Bad Plugin",
        description: "Fixture AI provider plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Slow Plugin",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const hostedEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-budget-test",
      PAPERCLIP_CLOUD_STACK_ID: "stack-budget-1",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
      PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
    };

    const resolveHandler = vi.fn();
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "resolveFastResponseRuntime") return resolveHandler(params);
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    let releaseHungPlugin: (() => void) | undefined;
    try {
      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env: hostedEnv,
      });

      // 1. Hung plugin times out within bounded plugin lookup budget (<1.5s) and skips cleanly as unavailable
      resolveHandler.mockImplementationOnce(
        () =>
          new Promise<null>((resolve) => {
            releaseHungPlugin = () => resolve(null);
          }),
      );
      const hungSource = { ...f.source, acceptedAt: new Date() };
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, hungSource, {
          env: hostedEnv,
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [hungReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, hungSource.sourceKey));
      expect(hungReq).toBeTruthy();

      const startedAt = Date.now();
      const hungResult = await service.process(hungReq!);
      const elapsedMs = Date.now() - startedAt;
      expect(hungResult).toEqual({
        status: "unavailable",
        reason: "plugin_fast_response_unavailable",
      });
      expect(elapsedMs).toBeLessThan(2_200);
      expect(provider).not.toHaveBeenCalled();

      // 2. Invalid HTTP header name ("x trace") is rejected before provider execution
      provider.mockClear();
      resolveHandler.mockResolvedValueOnce({
        baseUrl: "https://bad-header.example.test/v1",
        apiKey: "bad-header-key",
        model: "fast",
        sponsored: true,
        headers: { "x trace": "invalid-header-name" },
      });
      const [comment2] = await db
        .insert(issueComments)
        .values({
          companyId: f.companyId,
          issueId: f.issueId,
          authorUserId: "alice",
          body: "Test invalid header rejection",
        })
        .returning();
      const badHeaderSource = {
        ...f.source,
        sourceCommentId: comment2!.id,
        sourceKey: `comment:${comment2!.id}`,
        acceptedAt: new Date(),
      };
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, badHeaderSource, {
          env: hostedEnv,
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [badHeaderReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, badHeaderSource.sourceKey));
      expect(badHeaderReq).toBeTruthy();

      const badHeaderResult = await service.process(badHeaderReq!);
      expect(badHeaderResult).toEqual({
        status: "unavailable",
        reason: "plugin_fast_response_unavailable",
      });
      expect(provider).not.toHaveBeenCalled();
    } finally {
      releaseHungPlugin?.();
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("falls back to eligible cloud trial default when a ready plugin advertises the hook but returns null or invalid runtime", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: true,
    });
    const trialModel = "openai/gpt-4o-mini";
    const trialUpstream = "https://trial-fallback.example.test/api/v1";
    const observedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      observedUrls.push(target);
      if (target.endsWith("/key")) {
        return new Response(JSON.stringify({ data: { usage: 0.01, limit: 1.0 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-trial-fallback",
      baseUrl: trialUpstream,
      fastResponseModel: `openrouter/${trialModel}`,
      fetchImpl: fetchMock,
    });
    const controller = trialFixture.controller;
    setDefaultCloudTrialInferenceController(controller);

    const pluginId = randomUUID();
    const pluginKey = `fixture.unrelated-plugin-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Unrelated AI Plugin",
        description: "Advertises hook but does not serve this trial company",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Unrelated AI",
          description: "Other AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });

    const resolveHandler = vi.fn();
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "resolveFastResponseRuntime") return resolveHandler(params);
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      const companyId = randomUUID();
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(companies).values({
        id: companyId,
        name: "Trial Fallback With Plugin Co",
        issuePrefix: `TF${++sequence}`,
      });
      await db.insert(pluginConfig).values({
        pluginId,
        companyId,
        configJson: {},
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Chief of Staff",
        adapterType: "paperclip_runner",
        runtimeConfig: { cloudTrialInference: true },
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: "alice",
        membershipRole: "owner",
        status: "active",
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Trial fallback chat",
        status: "in_progress",
        originKind: "onboarding_first_task",
        assigneeAgentId: agentId,
        issueNumber: 1,
        identifier: `TF${sequence}-1`,
      });

      const provider = vi.fn(async (input, opts?: { fetch?: typeof fetch }) => {
        expect(input.model).toBe(trialModel);
        await opts?.fetch?.("https://openrouter.ai/api/v1/chat/completions", { method: "POST" });
        return structuredClone(outcome);
      });
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env: {},
      });

      for (const pluginResponse of [
        null,
        {
          baseUrl: "https://unrelated.example.test/v1",
          apiKey: "k",
          model: "fast",
          headers: { "x trace": "invalid-header" },
        },
      ]) {
        provider.mockClear();
        observedUrls.length = 0;
        resolveHandler.mockResolvedValueOnce(pluginResponse);
        const [comment] = await db
          .insert(issueComments)
          .values({
            companyId,
            issueId,
            authorUserId: "alice",
            body: `Ping ${pluginResponse === null ? "null" : "invalid"}`,
          })
          .returning();
        const sourceKey = `comment:${comment!.id}`;
        await db.transaction((tx) =>
          enqueueFastResponse(
            tx as unknown as typeof db,
            {
              companyId,
              issueId,
              agentId,
              responsibleUserId: "alice",
              sourceCommentId: comment!.id,
              sourceKey,
              acceptedAt: new Date(),
            },
            { env: {}, pluginWorkerManager: mockWorkerManager },
          ),
        );
        const [req] = await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.sourceKey, sourceKey));
        expect(req).toBeTruthy();

        const result = await service.process(req!);
        expect(result.status).toBe("succeeded");
        expect(provider).toHaveBeenCalledTimes(1);
        expect(observedUrls).toContain(`${trialUpstream}/chat/completions`);

        const [settled] = await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.id, req!.id));
        expect(settled).toMatchObject({
          status: "succeeded",
          provider: "openrouter",
          model: trialModel,
        });
        expect(settled?.commentId).toBeTruthy();
      }
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await trialFixture.cleanup();
      await db.delete(plugins).where(eq(plugins.id, pluginId));
      await instanceSettingsService(db).updateExperimental({
        enableCloudTrialInference: false,
      });
    }
  });

  it("rejects admission when the supplying plugin is disabled after returning credentials even if another plugin remains enabled", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });

    const pluginAId = randomUUID();
    const pluginBId = randomUUID();
    const pluginAKey = `fixture.a-disabled-midflight-${++sequence}`;
    const pluginBKey = `fixture.b-still-enabled-${++sequence}`;

    const makeManifest = (
      id: string,
      name: string,
    ): typeof plugins.$inferInsert["manifestJson"] => ({
      id,
      apiVersion: 1,
      version: "0.1.0",
      displayName: name,
      description: "Fixture AI provider plugin",
      author: "Tests",
      categories: ["connector"],
      capabilities: ["ai.providers.provide", "http.outbound"],
      aiProvider: {
        name,
        description: "Managed AI",
        protocol: "chat",
        harnesses: ["opencode_local"],
      },
      entrypoints: { worker: "worker.js" },
    });

    await db.insert(plugins).values([
      {
        id: pluginAId,
        pluginKey: pluginAKey,
        packageName: pluginAKey,
        version: "0.1.0",
        status: "ready",
        manifestJson: makeManifest(pluginAKey, "Plugin A"),
      },
      {
        id: pluginBId,
        pluginKey: pluginBKey,
        packageName: pluginBKey,
        version: "0.1.0",
        status: "ready",
        manifestJson: makeManifest(pluginBKey, "Plugin B"),
      },
    ]);

    const runScenario = async (mode: "plugin_runtime" | "cloud_managed") => {
      const f = await fixture();
      await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
      await db.insert(pluginConfig).values([
        { pluginId: pluginAId, companyId: f.companyId, configJson: {} },
        { pluginId: pluginBId, companyId: f.companyId, configJson: {} },
      ]);

      const env =
        mode === "cloud_managed"
          ? {
              PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-midflight-disable",
              PAPERCLIP_CLOUD_STACK_ID: "stack-midflight-1",
              PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
              PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
            }
          : {};

      const mockWorkerManager = {
        isRunning: vi.fn((id: string) => id === pluginAId || id === pluginBId),
        getWorker: vi.fn((id: string) =>
          id === pluginAId || id === pluginBId
            ? { supportedMethods: ["resolveFastResponseRuntime"] }
            : undefined,
        ),
        call: vi.fn(async (id: string, method: string) => {
          if (method !== "resolveFastResponseRuntime") {
            throw new Error(`Unexpected method: ${method}`);
          }
          if (id === pluginAId) {
            // Simulate Plugin A being disabled for this company right after returning credentials
            // (before runAdmission executes), while Plugin B remains enabled.
            await db.insert(pluginCompanySettings).values({
              pluginId: pluginAId,
              companyId: f.companyId,
              enabled: false,
            });
            return {
              baseUrl: "https://disabled-plugin-a.example.test/v1",
              apiKey: "plugin-a-secret",
              model: "fast-plugin-a",
              sponsored: mode === "cloud_managed",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          if (id === pluginBId) {
            return {
              baseUrl: "https://enabled-plugin-b.example.test/v1",
              apiKey: "plugin-b-secret",
              model: "fast-plugin-b",
              sponsored: mode === "cloud_managed",
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          }
          return null;
        }),
      } as unknown as PluginWorkerManager;

      const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
      const service = fastResponseService(db, {
        provider,
        pluginWorkerManager: mockWorkerManager,
        env,
      });

      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, f.source, {
          env,
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [req] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, f.source.sourceKey));
      expect(req).toBeTruthy();

      const result = await service.process(req!);
      expect(result).toEqual({
        status: "unavailable",
        reason: "not_admitted",
      });
      expect(provider).not.toHaveBeenCalled();

      const [updated] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.id, req!.id));
      expect(updated).toMatchObject({
        status: "skipped",
        errorCode: "not_admitted",
      });
    };

    try {
      await runScenario("plugin_runtime");
      await runScenario("cloud_managed");
    } finally {
      await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.pluginId, pluginAId));
      await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.pluginId, pluginBId));
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginAId));
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginBId));
      await db.delete(plugins).where(eq(plugins.id, pluginAId));
      await db.delete(plugins).where(eq(plugins.id, pluginBId));
    }
  });

  it("blocks non-sponsored plugin fast responses when a self-hosted company enforces subscription_only billing policy", async () => {
    await instanceSettingsService(db).updateExperimental({
      enableFastResponses: true,
      enableCloudTrialInference: false,
    });
    const f = await fixture();
    await db.delete(companyFastResponses).where(eq(companyFastResponses.companyId, f.companyId));
    await db
      .update(companies)
      .set({ aiBillingPolicy: "subscription_only" })
      .where(eq(companies.id, f.companyId));

    const pluginId = randomUUID();
    const pluginKey = `paid-plugin-billing-policy-${++sequence}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Paid Plugin",
        description: "Test paid fast response plugin",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Paid Plugin",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async () => ({
        baseUrl: "https://paid-plugin.example.test/v1",
        apiKey: "paid-plugin-secret",
        model: "paid-fast-model",
        sponsored: false,
        expiresAt: "2099-01-01T00:00:00.000Z",
      })),
    } as unknown as PluginWorkerManager;

    const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
    const service = fastResponseService(db, {
      provider,
      pluginWorkerManager: mockWorkerManager,
      env: {},
    });

    try {
      await db.transaction((tx) =>
        enqueueFastResponse(tx as unknown as typeof db, f.source, {
          env: {},
          pluginWorkerManager: mockWorkerManager,
        }),
      );
      const [req] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, f.source.sourceKey));
      expect(req).toBeTruthy();

      const result = await service.process(req!);
      expect(result).toEqual({
        status: "unavailable",
        reason: "not_admitted",
      });
      expect(provider).not.toHaveBeenCalled();

      const [updated] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.id, req!.id));
      expect(updated).toMatchObject({
        status: "skipped",
        errorCode: "not_admitted",
      });
    } finally {
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("honors saved disable and shared-connection settings on a managed instance when company.connections.fastResponses is exposed, and enforces operator-managed plugin default when hidden", async () => {
    const f = await fixture();
    const pluginId = randomUUID();
    const pluginKey = `paperclip.exposed-fr-${randomUUID().slice(0, 8)}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Fixture Managed AI Provider",
        description: "Fixture plugin for operator-exposed fast-response test",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Managed AI",
          description: "Managed AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });

    const exposedEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token-exposed-fr",
      PAPERCLIP_CLOUD_STACK_ID: "stack-exposed-fr",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.example.test",
    };
    const hiddenEnv = {
      ...exposedEnv,
      PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
    };

    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "resolveFastResponseRuntime") {
          return {
            baseUrl: "https://cloud.example.test/v1/tenant/paperclip-ai/v1",
            apiKey: "plugin-runtime-key",
            model: "plugin-fast-model",
            sponsored: false,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const provider = vi.fn().mockResolvedValue(structuredClone(outcome));
    const exposedService = fastResponseService(db, {
      provider,
      pluginWorkerManager: mockWorkerManager,
      env: exposedEnv,
    });
    const hiddenService = fastResponseService(db, {
      provider,
      pluginWorkerManager: mockWorkerManager,
      env: hiddenEnv,
    });

    try {
      // 1. With company.connections.fastResponses exposed, saving disabled is honored by settings(), availability(), and enqueueFastResponse()
      await exposedService.configure(f.companyId, "alice", {
        enabled: false,
        connectionId: null,
        grantId: null,
        model: null,
        allowSponsored: true,
      });
      expect(await exposedService.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: false,
        connectionId: null,
      });
      expect(await exposedService.availability(f.companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          { ...f.source, sourceKey: `exposed-disabled:${randomUUID()}`, acceptedAt: new Date() },
          { env: exposedEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      expect(
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.companyId, f.companyId)),
      ).toHaveLength(0);

      // 2. With company.connections.fastResponses exposed, saving a shared connection is honored by settings(), enqueueFastResponse(), and process()
      await exposedService.configure(f.companyId, "alice", {
        enabled: true,
        connectionId: f.config.connectionId,
        grantId: f.config.grantId,
        model: "openai/gpt-oss-120b",
        allowSponsored: true,
      });
      expect(await exposedService.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        connectionId: f.config.connectionId,
        grantId: f.config.grantId,
        model: "openai/gpt-oss-120b",
      });
      const sharedSourceKey = `exposed-shared:${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          { ...f.source, sourceKey: sharedSourceKey, acceptedAt: new Date() },
          { env: exposedEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      const [sharedReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, sharedSourceKey));
      expect(sharedReq).toBeTruthy();
      const sharedResult = await exposedService.process(sharedReq!);
      expect(sharedResult.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0]![0]).toMatchObject({
        model: "openai/gpt-oss-120b",
        credential: "fixture-key",
      });

      // 3. When PAPERCLIP_HIDDEN_SETTINGS hides company.connections.fastResponses, the service ignores the saved DB config and uses the operator-managed plugin default
      provider.mockClear();
      expect(await hiddenService.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        connectionId: null,
        grantId: null,
        managedByCloud: true,
        usingPluginDefault: true,
      });
      const hiddenSourceKey = `hidden-plugin:${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          { ...f.source, sourceKey: hiddenSourceKey, acceptedAt: new Date() },
          { env: hiddenEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      const [hiddenReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, hiddenSourceKey));
      expect(hiddenReq).toBeTruthy();
      const hiddenResult = await hiddenService.process(hiddenReq!);
      expect(hiddenResult.status).toBe("succeeded");
      expect(provider).toHaveBeenCalledTimes(1);
      expect(provider.mock.calls[0]![0]).toMatchObject({
        model: "plugin-fast-model",
        credential: "plugin-runtime-key",
      });
    } finally {
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("keeps honoring saved self-hosted shared connection and enable flag when PAPERCLIP_HIDDEN_SETTINGS hides company.connections.fastResponses (with and without a plugin)", async () => {
    const f = await fixture();
    const selfHostedHiddenEnv = {
      PAPERCLIP_HIDDEN_SETTINGS: "company.connections.fastResponses",
    };

    // 1. Self-hosted + hidden + NO plugin: saved shared connection keeps working at runtime
    const providerNoPlugin = vi.fn().mockResolvedValue(structuredClone(outcome));
    const serviceNoPlugin = fastResponseService(db, {
      provider: providerNoPlugin,
      env: selfHostedHiddenEnv,
    });
    expect(await serviceNoPlugin.settings(f.companyId)).toMatchObject({
      companyId: f.companyId,
      enabled: true,
      connectionId: f.config.connectionId,
      grantId: f.config.grantId,
      model: "openai/gpt-oss-120b",
    });
    const noPluginSourceKey = `self-hosted-hidden-no-plugin:${randomUUID()}`;
    await db.transaction((tx) =>
      enqueueFastResponse(
        tx as unknown as typeof db,
        { ...f.source, sourceKey: noPluginSourceKey, acceptedAt: new Date() },
        { env: selfHostedHiddenEnv },
      ),
    );
    const [noPluginReq] = await db
      .select()
      .from(fastResponseRequests)
      .where(eq(fastResponseRequests.sourceKey, noPluginSourceKey));
    expect(noPluginReq).toBeTruthy();
    const noPluginResult = await serviceNoPlugin.process(noPluginReq!);
    expect(noPluginResult.status).toBe("succeeded");
    expect(providerNoPlugin).toHaveBeenCalledTimes(1);
    expect(providerNoPlugin.mock.calls[0]![0]).toMatchObject({
      model: "openai/gpt-oss-120b",
      credential: "fixture-key",
    });

    // 2. Self-hosted + hidden + WITH an active plugin: saved shared connection and saved disable flag remain honored (not replaced by plugin runtime)
    const pluginId = randomUUID();
    const pluginKey = `paperclip.self-hosted-hidden-fr-${randomUUID().slice(0, 8)}`;
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: pluginKey,
      version: "0.1.0",
      status: "ready",
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "0.1.0",
        displayName: "Fixture Self-Hosted AI Plugin",
        description: "Fixture plugin for self-hosted hidden fast-response test",
        author: "Tests",
        categories: ["connector"],
        capabilities: ["ai.providers.provide", "http.outbound"],
        aiProvider: {
          name: "Plugin AI",
          description: "Plugin AI",
          protocol: "chat",
          harnesses: ["opencode_local"],
        },
        entrypoints: { worker: "worker.js" },
      },
    });
    await db.insert(pluginConfig).values({
      pluginId,
      companyId: f.companyId,
      configJson: {},
    });
    const mockWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      getWorker: vi.fn((id: string) =>
        id === pluginId ? { supportedMethods: ["resolveFastResponseRuntime"] } : undefined,
      ),
      call: vi.fn(async (_id: string, method: string) => {
        if (method === "resolveFastResponseRuntime") {
          return {
            baseUrl: "https://plugin.example.test/v1",
            apiKey: "plugin-runtime-key",
            model: "plugin-fast-model",
            sponsored: false,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      const providerWithPlugin = vi.fn().mockResolvedValue(structuredClone(outcome));
      const serviceWithPlugin = fastResponseService(db, {
        provider: providerWithPlugin,
        pluginWorkerManager: mockWorkerManager,
        env: selfHostedHiddenEnv,
      });

      // Saved shared connection wins over plugin runtime
      expect(await serviceWithPlugin.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: true,
        connectionId: f.config.connectionId,
        grantId: f.config.grantId,
        model: "openai/gpt-oss-120b",
      });
      const withPluginSourceKey = `self-hosted-hidden-with-plugin:${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          { ...f.source, sourceKey: withPluginSourceKey, acceptedAt: new Date() },
          { env: selfHostedHiddenEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      const [withPluginReq] = await db
        .select()
        .from(fastResponseRequests)
        .where(eq(fastResponseRequests.sourceKey, withPluginSourceKey));
      expect(withPluginReq).toBeTruthy();
      const withPluginResult = await serviceWithPlugin.process(withPluginReq!);
      expect(withPluginResult.status).toBe("succeeded");
      expect(providerWithPlugin).toHaveBeenCalledTimes(1);
      expect(providerWithPlugin.mock.calls[0]![0]).toMatchObject({
        model: "openai/gpt-oss-120b",
        credential: "fixture-key",
      });

      // Saved disable flag also stays honored even with an active plugin
      await db
        .update(companyFastResponses)
        .set({ enabled: false, connectionId: null, grantId: null, model: null })
        .where(eq(companyFastResponses.companyId, f.companyId));
      expect(await serviceWithPlugin.settings(f.companyId)).toMatchObject({
        companyId: f.companyId,
        enabled: false,
        connectionId: null,
      });
      expect(await serviceWithPlugin.availability(f.companyId, "alice")).toEqual({
        available: false,
        reason: "disabled",
      });
      const disabledSourceKey = `self-hosted-hidden-disabled:${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueFastResponse(
          tx as unknown as typeof db,
          { ...f.source, sourceKey: disabledSourceKey, acceptedAt: new Date() },
          { env: selfHostedHiddenEnv, pluginWorkerManager: mockWorkerManager },
        ),
      );
      expect(
        await db
          .select()
          .from(fastResponseRequests)
          .where(eq(fastResponseRequests.sourceKey, disabledSourceKey)),
      ).toHaveLength(0);
    } finally {
      await db.delete(pluginConfig).where(eq(pluginConfig.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });
});
