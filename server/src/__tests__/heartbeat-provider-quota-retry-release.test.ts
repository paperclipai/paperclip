import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { agentService } from "../services/agents.js";
import { releaseProviderLimitWaits } from "../services/heartbeat/provider-limit-wait.js";
import { agentProviderLimitCooldown } from "../services/native-runtime/native-startup-retry.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider quota retry release tests: ${recoveryPostgresSupport.reason}`);

/**
 * A run that fails with provider_quota schedules a transient retry at the
 * exhausted account's reset. Moving the agent to another AI connection, or
 * revoking that account, must make the retry due now instead of leaving it
 * (and its issue lock) parked until the old reset.
 */
describePostgres("provider quota retry release on AI connection change", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "provider_quota_release_test";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-provider-quota-release-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-provider-quota-release-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false, resultJson: {} }),
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `quota-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Quota user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Provider quota fixture", issuePrefix: `Q${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Quota agent", adapterType, status: "idle", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Triage the next alert", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    return { companyId, agentId, issueId, userId };
  }

  /** A provider quota failure, and the transient retry held until that account's reset. */
  async function quotaRetry(f: Awaited<ReturnType<typeof seed>>, grantId: string | null, scheduledRetryReason = "transient_failure") {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const [source] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "failed",
      invocationSource: "automation", triggerDetail: "system", errorCode: "provider_quota",
      startedAt: new Date(Date.now() - 6 * 60_000), finishedAt: new Date(Date.now() - 5 * 60_000),
      resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt },
      contextSnapshot: { issueId: f.issueId, ...(grantId ? { aiConnection: { grantId } } : {}) } }).returning();
    const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "scheduled_retry",
      invocationSource: "automation", triggerDetail: "system", retryOfRunId: source.id, scheduledRetryAttempt: 1,
      scheduledRetryReason, scheduledRetryAt: new Date(resetAt),
      contextSnapshot: { issueId: f.issueId, errorFamily: "provider_quota", scheduledRetryAt: resetAt,
        transientRetryNotBefore: resetAt, providerQuotaRetryNotBefore: resetAt } }).returning();
    return retry;
  }

  it("releases a provider quota retry when the agent moves to another AI connection, and the gate lets it run", async () => {
    // The agent ran on the host's own sign-in, which reported its quota reset hours away.
    const f = await seed();
    const retry = await quotaRetry(f, null);
    await db.update(issues).set({ status: "in_progress", executionRunId: retry.id, executionLockedAt: new Date() }).where(eq(issues.id, f.issueId));
    const cooldown = () => agentProviderLimitCooldown(db, { companyId: f.companyId, agentId: f.agentId, credential: { kind: "host" }, now: new Date() });
    expect(await cooldown()).toMatchObject({ category: "quota_exhausted" });
    // Another agent's retry for the same kind of failure is left alone.
    const other = await seed();
    const otherRetry = await quotaRetry(other, null);
    // A connection pool wait rechecks only on a reply, as before.
    const [poolSource] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "cancelled",
      invocationSource: "automation", triggerDetail: "system", errorCode: "ai_connection_pool_exhausted",
      contextSnapshot: { issueId: f.issueId } }).returning();
    const [poolWait] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "scheduled_retry",
      invocationSource: "automation", triggerDetail: "system", retryOfRunId: poolSource.id,
      scheduledRetryReason: "ai_connection_pool_wait", scheduledRetryAt: new Date(Date.now() + 60 * 60_000),
      contextSnapshot: { issueId: f.issueId } }).returning();
    // A reply does not release the quota retry.
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, agentId: f.agentId, reason: "user_reply", runId: retry.id })).toEqual([]);
    expect((await heartbeat.promoteDueScheduledRetries(new Date())).runIds).not.toContain(retry.id);

    const before = Date.now();
    const newGrantId = randomUUID();
    await agentService(db).update(f.agentId, { runtimeConfig: { aiConnection: { mode: "shared", provider: "anthropic", grantId: newGrantId } } },
      { recordRevision: { createdByUserId: f.userId } });

    const [released] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(released.status).toBe("scheduled_retry");
    expect(released.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(released.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(released.contextSnapshot).not.toHaveProperty("providerQuotaRetryNotBefore");
    expect(released.contextSnapshot).not.toHaveProperty("transientRetryNotBefore");
    expect(released.contextSnapshot).toMatchObject({ issueId: f.issueId, providerLimitRecheck: { reason: "ai_connection_changed" } });
    const activity = await db.select().from(activityLog).where(eq(activityLog.runId, retry.id));
    expect(activity).toEqual([expect.objectContaining({ action: "issue.scheduled_retry_retry_now", entityId: f.issueId,
      details: expect.objectContaining({ source: "provider_limit_recheck", reason: "ai_connection_changed" }) })]);
    const [untouched] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, otherRetry.id));
    expect(untouched.scheduledRetryAt!.getTime()).toBe(otherRetry.scheduledRetryAt!.getTime());
    expect(untouched.contextSnapshot).toHaveProperty("providerQuotaRetryNotBefore");
    const [heldPool] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, poolWait.id));
    expect(heldPool.scheduledRetryAt!.getTime()).toBe(poolWait.scheduledRetryAt!.getTime());
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, agentId: f.agentId, reason: "user_reply" })).toEqual([poolWait.id]);

    // The retry is due now, and the old account's limit does not hold the new connection.
    expect(await agentProviderLimitCooldown(db, { companyId: f.companyId, agentId: f.agentId,
      credential: { kind: "grants", grantIds: [newGrantId] }, now: new Date() })).toBeNull();
    expect((await heartbeat.promoteDueScheduledRetries(new Date())).runIds).toContain(retry.id);
    const [promoted] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(promoted.status).toBe("queued");
  }, 60_000);

  it("leaves later waits whose copied snapshot still names a provider quota failure, and logs each release once", async () => {
    const f = await seed();
    const later = new Date(Date.now() + 60 * 60_000);
    // Each later retry copied a snapshot that still says provider_quota from an earlier failure.
    async function laterRetry(errorCode: string, scheduledRetryReason: string, resultJson: Record<string, unknown> = {}) {
      const [source] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "failed",
        invocationSource: "automation", triggerDetail: "system", errorCode, resultJson,
        contextSnapshot: { issueId: f.issueId, errorFamily: "provider_quota" } }).returning();
      const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "scheduled_retry",
        invocationSource: "automation", triggerDetail: "system", retryOfRunId: source.id, scheduledRetryReason, scheduledRetryAt: later,
        contextSnapshot: { issueId: f.issueId, errorFamily: "provider_quota" } }).returning();
      return retry;
    }
    const busy = await laterRetry("ai_connection_busy", "ai_connection_busy");
    const otherFailure = await laterRetry("adapter_failed", "transient_failure");
    const limitWait = await laterRetry("provider_limit_wait", "provider_limit_wait",
      { errorFamily: "provider_quota", providerLimitWait: { sourceRunId: null } });
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, agentId: f.agentId, reason: "ai_connection_changed" }))
      .toEqual([limitWait.id]);
    for (const held of [busy, otherFailure]) {
      const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, held.id));
      expect(row.scheduledRetryAt!.getTime()).toBe(later.getTime());
    }
    expect(await db.select().from(activityLog).where(eq(activityLog.runId, limitWait.id))).toHaveLength(1);
  }, 60_000);

  it("releases the recovery monitor's provider quota retry on a connection change", async () => {
    const f = await seed();
    const retry = await quotaRetry(f, null, "provider_quota_recovery");
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, agentId: f.agentId, reason: "ai_connection_changed" }))
      .toEqual([retry.id]);
    const [released] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry.id));
    expect(released.scheduledRetryAt!.getTime()).toBeLessThanOrEqual(Date.now());
  }, 60_000);

  it("releases a provider quota retry when the account it failed on is revoked, and only that account's", async () => {
    const revoked = randomUUID(), kept = randomUUID();
    const f = await seed();
    const onRevoked = await quotaRetry(f, revoked);
    const onKept = await quotaRetry(f, kept);
    expect(await releaseProviderLimitWaits(db, { companyId: f.companyId, reason: "ai_connection_revoked", grantIds: [revoked] }))
      .toEqual([onRevoked.id]);
    const [held] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, onKept.id));
    expect(held.scheduledRetryAt!.getTime()).toBe(onKept.scheduledRetryAt!.getTime());
  }, 60_000);
});
