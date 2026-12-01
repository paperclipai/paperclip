import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { agentProviderLimitCooldown, planNativeStartupRetry } from "./native-startup-retry.js";
import { nativeProviderUsageLimitFromEvent } from "./native-provider-failure.js";
import { planProviderLimitResume } from "./provider-limit-resume.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../system-recovery-state.js";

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

  it.each([true, false])("waits to retry a settled ACP usage limit with a reported reset: %s", async (reported) => {
    const observedAt = new Date("2026-12-01T21:00:00.000Z");
    const resetAt = reported ? new Date("2026-12-01T23:00:00.000Z")
      : new Date(observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS);
    const agentId = await limitedAgent(resetAt);
    const message = "ACP agent reported a terminal limit failure.";
    const event = {
      sourceKind: "runner" as const, eventType: "turn.failed" as const,
      payload: { status: "failed", error: { code: "RUNTIME", message, providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn",
        category: "quota_exhausted", providerCode: "acpx_session_limit", message, retryability: "requires_action",
        ...(reported ? { retryAt: resetAt.toISOString() } : {}),
      } } },
    };
    expect(nativeProviderUsageLimitFromEvent(event)).toBe(true);
    const [run] = await db.update(heartbeatRuns).set({ responsibleUserId: "local-board",
      startedAt: new Date(observedAt.getTime() - 60_000), finishedAt: observedAt,
      resultJson: { providerFailure: event.payload.error.providerFailure },
    }).where(eq(heartbeatRuns.agentId, agentId)).returning({ id: heartbeatRuns.id });
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId: run.id,
      seq: 1, eventType: event.eventType, payload: { prpEvent: event }, createdAt: observedAt });
    expect(await planProviderLimitResume(db, run.id)).toEqual({
      automatic: true, actorId: "local-board", resetAt, ...(!reported ? { estimated: true } : {}),
    });
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: observedAt }))
      .toMatchObject({ resetAt, resetReported: reported, category: "quota_exhausted" });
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
});
