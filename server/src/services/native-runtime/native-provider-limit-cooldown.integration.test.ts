import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, connectionGrants, createDb, heartbeatRuns, toolApplications, toolConnections } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { agentProviderLimitCooldown, planNativeStartupRetry } from "./native-startup-retry.js";
import { agentService } from "../agents.js";

const HOUR_MS = 60 * 60_000;
/** These agents sign in with the host's own account. */
const HOST = { kind: "host" } as const;
const DAY_MS = 24 * HOUR_MS;

/** Claude ACP wording for an exhausted weekly allowance, such as "resets Nov 10, 3pm (UTC)". */
function weeklyLimitMessage(at: Date) {
  const month = at.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const hour = at.getUTCHours();
  return `ACP agent reported a terminal limit failure.\nYou've hit your weekly limit · resets ${month} ${at.getUTCDate()}, ${
    hour % 12 || 12}${hour < 12 ? "am" : "pm"} (UTC)`;
}

describe("native provider limit cooldown", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-provider-limit-cooldown-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Native provider limit", issuePrefix: "NPL" });
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  /** An agent whose latest native run failed on an exhausted weekly allowance. */
  async function limitedAgent(resetAt: Date) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Limited agent ${agentId.slice(0, 8)}`,
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", agent: "claude" },
    });
    const limitedAt = new Date(Date.now() - 5 * 60_000);
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      runtimeMode: "native",
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      startedAt: new Date(limitedAt.getTime() - 60_000),
      finishedAt: limitedAt,
      errorCode: "native_provider_usage_limit",
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "anthropic",
          phase: "turn",
          category: "quota_exhausted",
          message: weeklyLimitMessage(resetAt),
          retryability: "requires_action",
        },
      },
    });
    return agentId;
  }

  it("holds an agent until a dated weekly-limit reset instead of the one-hour default", async () => {
    const resetAt = new Date(Math.ceil((Date.now() + 20 * HOUR_MS) / HOUR_MS) * HOUR_MS);
    const agentId = await limitedAgent(resetAt);
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() }))
      .toMatchObject({ resetAt, resetReported: true, category: "quota_exhausted" });
  });

  it("does not invent a reset for an account quota that needs billing action", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    const [prior] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    // A prior weekly reset must not resurrect a wait after a newer billing refusal.
    await db.insert(heartbeatRuns).values({ ...prior, id: randomUUID(), startedAt: new Date(), finishedAt: new Date(),
      resultJson: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "openai", phase: "turn",
        category: "quota_exhausted", providerCode: "insufficient_quota",
        message: "Check your plan and billing details.", retryability: "requires_action",
      } } });
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() })).toBeNull();
  });

  it("keeps the default cooldown for a rate limit without a reset", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    await db.update(heartbeatRuns).set({ resultJson: { providerFailure: {
      schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup",
      category: "rate_limit", message: "Try again later.", retryability: "unknown",
    } } }).where(eq(heartbeatRuns.agentId, agentId));
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() }))
      .toMatchObject({ resetReported: false, category: "rate_limit" });
  });

  it("never plans a startup retry for a billing refusal even when the caller allows retries", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    const plan = await planNativeStartupRetry({ db, binding: { companyId, agentId, runId: randomUUID() },
      attempt: 1, retryable: true, now: new Date(), failure: {
        schema: "paperclip.provider-failure.v1", provider: "openai", phase: "startup",
        category: "quota_exhausted", message: "Check your billing details.", retryability: "requires_action",
      } });
    expect(plan).toEqual({ nextAttemptAt: null, providerCooldownAt: null });
  });

  it("re-checks a dated reset days away within one day", async () => {
    const agentId = await limitedAgent(new Date(Math.ceil((Date.now() + 3 * DAY_MS) / HOUR_MS) * HOUR_MS));
    const now = new Date();
    const cooldown = await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now });
    expect(cooldown).toMatchObject({ resetReported: true });
    expect(cooldown!.resetAt.getTime()).toBe(now.getTime() + DAY_MS);
  });

  it("clears prior quota-exhaustion cooldown on a grant after paid credits are enabled", async () => {
    const now = new Date();
    const failedAt = new Date(now.getTime() - 60_000);
    const resetAt = new Date(now.getTime() + 4 * HOUR_MS);
    const agentId = randomUUID();
    const appId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: `agent-${agentId.slice(0, 6)}`, role: "engineer" });
    await db.insert(toolApplications).values({ id: appId, companyId, applicationKey: `app-${appId}`, name: "Google Antigravity", type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId: appId,
      name: "Google Antigravity",
      uid: `ai-${connectionId}`,
      connectionPurpose: "ai",
      transport: "runtime_auth",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { ai: { provider: "google", method: "subscription", usePaidCredits: false } },
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectUserId: "user-1",
      status: "active",
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      startedAt: failedAt,
      finishedAt: failedAt,
      contextSnapshot: { aiConnection: { connectionId, grantId, provider: "google", method: "subscription" } },
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "antigravity",
          phase: "turn",
          category: "quota_exhausted",
          message: "Google Antigravity reached its quota limit.",
          retryAt: resetAt.toISOString(),
          retryability: "requires_action",
        },
      },
    });
    const credential = { kind: "grants" as const, grantIds: [grantId] };
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential, now })).toMatchObject({
      category: "quota_exhausted",
      grantId,
    });
    await db.update(toolConnections).set({
      config: {
        ai: { provider: "google", method: "subscription", usePaidCredits: true },
        aiPaidCreditsEnabledAt: now.toISOString(),
      },
    }).where(eq(toolConnections.id, connectionId));
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential, now })).toBeNull();
    await db.update(toolConnections).set({
      config: {
        ai: { provider: "google", method: "subscription", usePaidCredits: false },
        aiPaidCreditsEnabledAt: now.toISOString(),
      },
    }).where(eq(toolConnections.id, connectionId));
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential, now })).toMatchObject({
      category: "quota_exhausted",
      grantId,
    });
  });

  async function heldRetry(adapterType: string, adapterConfig: Record<string, unknown> = {}) {
    const [agent] = await db.insert(agents).values({
      companyId, name: "Held agent", adapterType, adapterConfig, runtimeConfig: {},
    }).returning();
    const [held] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "cancelled", errorCode: "provider_limit_wait",
      resultJson: { providerLimitWait: {} },
    }).returning();
    const resetAt = new Date(Date.now() + HOUR_MS);
    const [retry] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, status: "scheduled_retry", retryOfRunId: held.id,
      scheduledRetryAt: resetAt, scheduledRetryReason: "provider_limit_wait", contextSnapshot: {},
    }).returning();
    return { agent, retry, resetAt };
  }

  it("rechecks a parked run when the agent changes harness on the host sign-in", async () => {
    const { agent, retry, resetAt } = await heldRetry("codex_local");
    await agentService(db).update(agent.id, { adapterType: "claude_local" });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime());
    expect(after.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("rechecks when a runner agent changes provider harness", async () => {
    const { agent, retry, resetAt } = await heldRetry("paperclip_runner", { provider: "codex", model: "gpt-5.6-sol" });
    await agentService(db).update(agent.id, { adapterConfig: { provider: "claude", model: "claude-sonnet-4-5" } });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime());
  });

  it("rechecks when a runner agent switches between acpx harnesses", async () => {
    const { agent, retry, resetAt } = await heldRetry("paperclip_runner", { provider: "acpx", acpxAgent: "cursor" });
    await agentService(db).update(agent.id, { adapterConfig: { provider: "acpx", acpxAgent: "kimi" } });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBeLessThan(resetAt.getTime());
  });

  it("keeps the wait when only the model changes on the same harness", async () => {
    const { agent, retry, resetAt } = await heldRetry("paperclip_runner", { provider: "codex", model: "gpt-5.6-sol" });
    await agentService(db).update(agent.id, { adapterConfig: { provider: "codex", model: "gpt-5.6-luna" } });
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(after.scheduledRetryAt!.getTime()).toBe(resetAt.getTime());
  });

  it("does not hold a changed harness for the previous harness's host limit at dispatch", async () => {
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Switched agent",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {} });
    const resetAt = new Date(Date.now() + HOUR_MS);
    await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "failed", startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
      errorCode: "native_provider_usage_limit",
      resultJson: { retryNotBefore: resetAt.toISOString(), providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "openai", phase: "turn",
        category: "quota_exhausted", message: "Usage limit reached.", retryability: "requires_action",
        retryAt: resetAt.toISOString(),
      } },
    });
    const now = new Date();
    // The Codex host account is out of allowance; the Claude host account is not.
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, now,
      credential: { kind: "host", harness: "claude_local" } })).toBeNull();
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, now,
      credential: { kind: "host", harness: "codex_local" } })).toMatchObject({ resetAt });
  });
});
