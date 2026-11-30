import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, issueComments } from "@paperclipai/db";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import {
  MODEL_TIER_ESCALATED_ERROR_CODE,
  MODEL_TIER_ESCALATION_RETRY_REASON,
  MODEL_TIER_ESCALATION_CONTEXT_KEY,
  readModelTierEscalation,
  readModelTierSelection,
  type ModelTierSelection,
} from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getServerAdapter, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { modelTierSummary } from "../services/model-tier-summary.ts";
import { executionFailureRetryCount } from "../services/execution-recovery-attempt.ts";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn(), hashPrivateRef: vi.fn((value: string) => `hashed:${value}`) }) }));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const claudeTiers = {
  low: { model: "claude-sonnet-5-5", effort: "medium" },
  high: { model: "claude-opus-5-5", effort: "high" },
  max: { model: "claude-fable-5-2", effort: "xhigh" },
};

function selection(tier: ModelTierSelection["tier"], escalations = 0): ModelTierSelection {
  return {
    tier,
    source: "rules",
    reasons: tier === "low" ? [] : [{ signal: "sensitive", category: "auth", detail: "1 changed line in 1 file touch sensitive area auth", files: ["src/auth/guard.ts"] }],
    scoredHeadSha: "a".repeat(40),
    scoredBaseSha: null,
    escalations,
    decidedAt: new Date().toISOString(),
  };
}

describeEmbeddedPostgres("model tiers", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const executions: Array<{ runId: string; model: unknown; effort: unknown }> = [];
  let escalateNextRunTo: "high" | "max" | null = null;
  let failAfterEscalation = false;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-model-tiers-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    const claude = getServerAdapter("claude_local");
    registerServerAdapter({
      ...claude,
      execute: async (ctx: AdapterExecutionContext) => {
        executions.push({ runId: ctx.runId, model: ctx.config.model, effort: ctx.config.effort });
        if (escalateNextRunTo) {
          const escalation = { tier: escalateNextRunTo, reason: "The change rewrites tenant scoping in shared repository code.", requestedAt: new Date().toISOString() };
          escalateNextRunTo = null;
          await db.update(heartbeatRuns)
            .set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ [MODEL_TIER_ESCALATION_CONTEXT_KEY]: escalation })}::jsonb` })
            .where(eq(heartbeatRuns.id, ctx.runId));
        }
        if (failAfterEscalation) {
          failAfterEscalation = false;
          return { exitCode: 1, signal: null, timedOut: false, errorMessage: "adapter crashed after escalating", errorCode: "adapter_failed" };
        }
        return { exitCode: 0, signal: null, timedOut: false, summary: "Escalating this review." };
      },
    });
  }, 30_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.status, "scheduled_retry"));
    executions.length = 0;
    escalateNextRunTo = null;
    failAfterEscalation = false;
  });

  afterAll(async () => {
    unregisterServerAdapter("claude_local");
    await tempDb?.cleanup();
  });

  async function seedAgent(modelTiers: Record<string, unknown> | null = { enabled: true, adapters: { claude_local: claudeTiers } }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Tiers",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Review bot",
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: { model: "claude-opus-5-5", effort: "high" },
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 }, ...(modelTiers ? { modelTiers } : {}) },
      permissions: {},
    });
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    return agent!;
  }

  async function waitForRun(runId: string) {
    await expect.poll(async () => (await heartbeat.getRun(runId))?.status, { timeout: 10_000, interval: 50 })
      .not.toMatch(/^(queued|running)$/);
    return (await heartbeat.getRun(runId))!;
  }

  async function retryOf(runId: string) {
    await expect.poll(async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId))).length, { timeout: 10_000, interval: 50 })
      .toBe(1);
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    return retry!;
  }

  async function runRetry(retry: typeof heartbeatRuns.$inferSelect) {
    await heartbeat.promoteDueScheduledRetries(new Date(retry.scheduledRetryAt!.getTime() + 1));
    await heartbeat.resumeQueuedRuns();
    return waitForRun(retry.id);
  }

  it("runs on the model and effort of the run's tier", async () => {
    const agent = await seedAgent();
    const run = await heartbeat.invoke(agent.id, "on_demand", { modelTierSelection: selection("low") }, "manual");
    expect((await waitForRun(run!.id)).status).toBe("succeeded");
    expect(executions).toEqual([{ runId: run!.id, model: "claude-sonnet-5-5", effort: "medium" }]);
  });

  it("keeps the agent's own model when it has no tiers or the run has no tier", async () => {
    const untiered = await seedAgent(null);
    const first = await heartbeat.invoke(untiered.id, "on_demand", { modelTierSelection: selection("max") }, "manual");
    await waitForRun(first!.id);
    const tiered = await seedAgent();
    const second = await heartbeat.invoke(tiered.id, "on_demand", {}, "manual");
    await waitForRun(second!.id);
    expect(executions.map((execution) => execution.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
  });

  it("ends an escalated review without its result and reruns it on the requested tier", async () => {
    const agent = await seedAgent();
    escalateNextRunTo = "max";
    const first = await heartbeat.invoke(agent.id, "on_demand", { modelTierSelection: selection("low") }, "manual");
    const escalated = await waitForRun(first!.id);
    expect(escalated.status).toBe("failed");
    expect(escalated.errorCode).toBe(MODEL_TIER_ESCALATED_ERROR_CODE);
    expect(escalated.error).toContain("max model tier");

    const retry = await retryOf(first!.id);
    expect(readModelTierSelection(retry.contextSnapshot)).toMatchObject({ tier: "max", source: "escalation", escalations: 1 });
    expect(readModelTierEscalation(retry.contextSnapshot)).toBeNull();
    expect(retry.scheduledRetryAt!.getTime() - Date.now()).toBeLessThan(60_000);

    const finished = await runRetry(retry);
    expect(finished.status).toBe("succeeded");
    expect(executions.map((execution) => execution.model)).toEqual(["claude-sonnet-5-5", "claude-fable-5-2"]);
    expect(await db.select().from(issueComments).where(eq(issueComments.companyId, agent.companyId))).toEqual([]);
  });

  it("reruns an escalated review whose turn then failed, without spending a failure retry", async () => {
    const agent = await seedAgent();
    escalateNextRunTo = "high";
    failAfterEscalation = true;
    const first = await heartbeat.invoke(agent.id, "on_demand", { modelTierSelection: selection("low") }, "manual");
    const escalated = await waitForRun(first!.id);
    expect(escalated.errorCode).toBe(MODEL_TIER_ESCALATED_ERROR_CODE);
    const retry = await retryOf(first!.id);
    expect(readModelTierSelection(retry.contextSnapshot)).toMatchObject({ tier: "high", source: "escalation", escalations: 1 });
    expect(readModelTierEscalation(retry.contextSnapshot)).toBeNull();
    expect(retry.scheduledRetryReason).toBe(MODEL_TIER_ESCALATION_RETRY_REASON);
    expect(executionFailureRetryCount(retry)).toBe(0);
    expect((await runRetry(retry)).status).toBe("succeeded");
    expect(executions.map((execution) => execution.model)).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
  });

  it("counts each pull request once on its highest tier, with escalations and tokens per tier", async () => {
    const agent = await seedAgent();
    const from = new Date("2030-01-01T00:00:00.000Z");
    const to = new Date("2030-01-02T00:00:00.000Z");
    const at = (minutes: number) => new Date(from.getTime() + minutes * 60_000);
    const issueA = randomUUID();
    const issueB = randomUUID();
    const runs = [
      { id: randomUUID(), issueId: issueA, tier: selection("low"), errorCode: MODEL_TIER_ESCALATED_ERROR_CODE, startedAt: at(10), tokens: 1_000, model: "claude-sonnet-5-5" },
      { id: randomUUID(), issueId: issueA, tier: { ...selection("high", 1), source: "escalation" as const }, errorCode: null, startedAt: at(20), tokens: 9_000, model: "claude-opus-5-5" },
      { id: randomUUID(), issueId: issueB, tier: selection("low"), errorCode: null, startedAt: at(30), tokens: 2_000, model: "claude-sonnet-5-5" },
      { id: randomUUID(), issueId: null, tier: null, errorCode: null, startedAt: at(40), tokens: 500, model: "claude-opus-5-5" },
    ];
    for (const run of runs) {
      await db.insert(heartbeatRuns).values({
        id: run.id,
        companyId: agent.companyId,
        agentId: agent.id,
        status: run.errorCode ? "failed" : "succeeded",
        errorCode: run.errorCode,
        startedAt: run.startedAt,
        finishedAt: run.startedAt,
        contextSnapshot: { ...(run.issueId ? { issueId: run.issueId } : {}), ...(run.tier ? { modelTierSelection: run.tier } : {}) },
      });
      await db.insert(costEvents).values({
        companyId: agent.companyId,
        agentId: agent.id,
        heartbeatRunId: run.id,
        provider: "anthropic",
        model: run.model,
        inputTokens: run.tokens,
        costCents: 0,
        occurredAt: run.startedAt,
      });
    }
    const outside = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: outside, companyId: agent.companyId, agentId: agent.id, status: "succeeded",
      startedAt: at(24 * 60 + 5), contextSnapshot: { issueId: issueB, modelTierSelection: selection("max") },
    });

    const summary = await modelTierSummary(db, { companyId: agent.companyId, agentId: agent.id, from, to });
    expect(summary.pullRequests).toBe(2);
    expect(summary.byTier).toEqual({
      low: { prs: 1, runs: 2, tokens: 3_000 },
      high: { prs: 1, runs: 1, tokens: 9_000 },
      max: { prs: 0, runs: 0, tokens: 0 },
    });
    expect(summary.escalations).toBe(1);
    expect(summary.untieredRuns).toBe(1);
    expect(summary.untieredTokens).toBe(500);
    expect(summary.tokensByModel).toEqual({ "claude-sonnet-5-5": 3_000, "claude-opus-5-5": 9_500 });
    expect(summary.items.find((item) => item.issueId === issueA)).toMatchObject({ tier: "high", startedOn: "low", escalated: true, runs: 2 });
    expect(summary.items.find((item) => item.issueId === issueB)).toMatchObject({ tier: "low", escalated: false, runs: 1 });
  });
});
