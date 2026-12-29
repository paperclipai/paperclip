import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, connectionGrants, createDb, heartbeatRuns, toolApplications, toolConnections } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import {
  PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY,
  agentProviderLimitCooldown,
  buildHostCredentialFingerprint,
  planNativeStartupRetry,
} from "./native-startup-retry.js";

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

  it("clears a shared host sign-in limit when another agent on the same fingerprint succeeds", async () => {
    const now = new Date();
    const limitedAt = new Date(now.getTime() - 10 * 60_000);
    const succeededAt = new Date(now.getTime() - 2 * 60_000);
    const resetAt = new Date(now.getTime() + 3 * DAY_MS);
    const sharedFingerprint = buildHostCredentialFingerprint({
      harness: "codex_local",
      effectiveHome: "/var/lib/paperclip/codex-shared",
      sharedHome: true,
    });
    const otherHomeFingerprint = buildHostCredentialFingerprint({
      harness: "codex_local",
      effectiveHome: "/home/custom/codex-b",
      sharedHome: false,
    });
    expect(sharedFingerprint).toBe("host:codex_local:shared:subscription");
    expect(otherHomeFingerprint).toMatch(/^host:codex_local:[a-f0-9]{16}:subscription$/);
    expect(otherHomeFingerprint).not.toContain("/home/custom");
    expect(buildHostCredentialFingerprint({
      harness: "codex_local",
      effectiveHome: "/var/lib/paperclip/codex-shared",
      sharedHome: true,
      hasApiKey: true,
    })).toBeNull();

    const agentA = randomUUID();
    const agentB = randomUUID();
    const agentC = randomUUID();
    await db.insert(agents).values([
      { id: agentA, companyId, name: `codex-a-${agentA.slice(0, 6)}`, status: "active", adapterType: "codex_local" },
      { id: agentB, companyId, name: `codex-b-${agentB.slice(0, 6)}`, status: "active", adapterType: "codex_local" },
      { id: agentC, companyId, name: `codex-c-${agentC.slice(0, 6)}`, status: "active", adapterType: "codex_local" },
    ]);

    const limitRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: limitRunId,
      companyId,
      agentId: agentA,
      invocationSource: "assignment",
      status: "failed",
      startedAt: new Date(limitedAt.getTime() - 60_000),
      finishedAt: limitedAt,
      errorCode: "native_provider_usage_limit",
      contextSnapshot: { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: sharedFingerprint },
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "openai",
          phase: "turn",
          category: "quota_exhausted",
          message: "Usage limit reached.",
          retryAt: resetAt.toISOString(),
          retryability: "retryable_later",
        },
      },
    });

    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: { kind: "host", fingerprint: sharedFingerprint },
      now,
    })).toMatchObject({ category: "quota_exhausted", sourceRunId: limitRunId });
    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: HOST,
      now,
    })).toMatchObject({ category: "quota_exhausted", sourceRunId: limitRunId });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: agentC,
      invocationSource: "assignment",
      status: "succeeded",
      startedAt: new Date(succeededAt.getTime() - 90_000),
      finishedAt: new Date(succeededAt.getTime() - 30_000),
      contextSnapshot: { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: otherHomeFingerprint },
    });
    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: { kind: "host", fingerprint: sharedFingerprint },
      now,
    })).toMatchObject({ category: "quota_exhausted", sourceRunId: limitRunId });
    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: HOST,
      now,
    })).toMatchObject({ category: "quota_exhausted", sourceRunId: limitRunId });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: agentB,
      invocationSource: "assignment",
      status: "succeeded",
      startedAt: new Date(succeededAt.getTime() - 60_000),
      finishedAt: succeededAt,
      contextSnapshot: { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: sharedFingerprint },
    });
    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: { kind: "host", fingerprint: sharedFingerprint },
      now,
    })).toBeNull();
    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: HOST,
      now,
    })).toBeNull();
  });

  it("keeps the cooldown when a newer shorter limit failure follows an intervening sibling success", async () => {
    const sharedFingerprint = buildHostCredentialFingerprint({
      harness: "codex_local",
      effectiveHome: "/tmp/shared-codex",
      sharedHome: true,
    });
    expect(sharedFingerprint).toBeTruthy();

    const now = new Date();
    const firstFailureAt = new Date(now.getTime() - 20 * 60_000);
    const siblingSuccessAt = new Date(now.getTime() - 10 * 60_000);
    const secondFailureAt = new Date(now.getTime() - 2 * 60_000);
    const longResetAt = new Date(now.getTime() + 60 * 60_000);
    const shortResetAt = new Date(now.getTime() + 15 * 60_000);

    const agentA = randomUUID();
    const agentB = randomUUID();
    await db.insert(agents).values([
      { id: agentA, companyId, name: `codex-a-${agentA.slice(0, 6)}`, status: "active", adapterType: "codex_local" },
      { id: agentB, companyId, name: `codex-b-${agentB.slice(0, 6)}`, status: "active", adapterType: "codex_local" },
    ]);

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: agentA,
      invocationSource: "assignment",
      status: "failed",
      startedAt: new Date(firstFailureAt.getTime() - 60_000),
      finishedAt: firstFailureAt,
      errorCode: "native_provider_usage_limit",
      contextSnapshot: { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: sharedFingerprint },
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "openai",
          phase: "turn",
          category: "quota_exhausted",
          message: "Usage limit reached.",
          retryAt: longResetAt.toISOString(),
          retryability: "retryable_later",
        },
      },
    });

    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: agentB,
      invocationSource: "assignment",
      status: "succeeded",
      startedAt: new Date(siblingSuccessAt.getTime() - 60_000),
      finishedAt: siblingSuccessAt,
      contextSnapshot: { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: sharedFingerprint },
    });

    const newerLimitRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: newerLimitRunId,
      companyId,
      agentId: agentA,
      invocationSource: "assignment",
      status: "failed",
      startedAt: new Date(secondFailureAt.getTime() - 60_000),
      finishedAt: secondFailureAt,
      errorCode: "native_provider_usage_limit",
      contextSnapshot: { [PROVIDER_CREDENTIAL_FINGERPRINT_CONTEXT_KEY]: sharedFingerprint },
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "openai",
          phase: "turn",
          category: "quota_exhausted",
          message: "Usage limit reached again.",
          retryAt: shortResetAt.toISOString(),
          retryability: "retryable_later",
        },
      },
    });

    expect(await agentProviderLimitCooldown(db, {
      companyId,
      agentId: agentA,
      credential: HOST,
      now,
    })).toMatchObject({ category: "quota_exhausted" });
  });
});
