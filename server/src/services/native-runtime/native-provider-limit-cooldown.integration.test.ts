import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, connectionGrants, createDb, heartbeatRuns, heartbeatRunEvents, issues, issueRecoveryActions, toolApplications, toolConnections } from "@paperclipai/db";
import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { boundNativeFailedTurnEvent, readPersistedNativeTerminalUsageLimit } from "./native-provider-failure-evidence.js";
import { nativeSha256 } from "./canonical.js";
import { and, eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { agentProviderLimitCooldown, planNativeStartupRetry } from "./native-startup-retry.js";
import { PROVIDER_LIMIT_RESUME_KEY_PREFIX, readNativeUsageLimitReset, requestProviderLimitResumeRetry } from "./provider-limit-resume.js";
import { requestTaskRetry } from "../task-retry.js";
import { ELAPSED_RATE_LIMIT_BACKOFF_MS } from "./provider-rate-limit-deadline.js";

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

  it.each(["turn.submitted", "turn.started", "turn.accepted", "turn.completed", "turn.interrupted", "turn.cancelled", "turn.failed"] as const)(
    "does not reuse an earlier 429 after a later %s", async eventType => {
      const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
      const [run] = await db.update(heartbeatRuns).set({
        runnerInstanceId: randomUUID(), nativeSessionId: randomUUID(),
      }).where(eq(heartbeatRuns.agentId, agentId)).returning();
      const failure: PrpEvent = {
        schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceKind: "runner",
        runId: run.id, normalizedSessionId: run.nativeSessionId!, sourceInstanceId: run.runnerInstanceId!,
        turnId: "first-turn", sourceEventId: randomUUID(), sourceSeq: 1, eventType: "turn.failed",
        priority: 0, emittedAt: new Date().toISOString(),
        payload: { status: "failed", error: { providerFailure: {
          schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "rate_limit",
          httpStatus: 429, retryability: "unknown", message: "Fixture gateway rate limit.",
        } } },
      };
      const persist = (event: PrpEvent, digest = nativeSha256(event)) => db.insert(heartbeatRunEvents).values({
        companyId, agentId, runId: run.id, seq: event.sourceSeq, eventType: event.eventType,
        sourceInstanceId: event.sourceInstanceId, sourceEventId: event.sourceEventId, sourceSeq: event.sourceSeq,
        sourcePayloadSha256: digest, protocolSchemaVersion: 1, payload: { prpEvent: event },
      });
      await persist(failure);
      expect(await readPersistedNativeTerminalUsageLimit(db, run)).toBe(true);
      expect(await readNativeUsageLimitReset(db, run)).not.toBeNull();
      await persist({ ...failure, sourceEventId: randomUUID(), sourceSeq: 2, turnId: "next-turn", eventType,
        payload: eventType === "turn.failed" ? { status: "failed", error: { code: "duplex_channel_lost" } } : {} });
      expect(await readPersistedNativeTerminalUsageLimit(db, run)).toBe(false);
      expect(await readNativeUsageLimitReset(db, run)).toBeNull();
      // A genuinely new, committed limit is still authoritative.
      const nextLimit = { ...failure, sourceEventId: randomUUID(), sourceSeq: 3, turnId: "third-turn" };
      await persist(nextLimit);
      expect(await readPersistedNativeTerminalUsageLimit(db, run)).toBe(true);
      expect(await readNativeUsageLimitReset(db, run)).not.toBeNull();
      // A mismatched receipt must not be classified as a quota/rate-limit failure.
      await persist({ ...nextLimit, sourceEventId: randomUUID(), sourceSeq: 4 }, "invalid-digest");
      expect(await readPersistedNativeTerminalUsageLimit(db, run)).toBe(false);
      expect(await readNativeUsageLimitReset(db, run)).toBeNull();
    });

  it.each([0, -1000, 30_000])("keeps a settled gateway 429 recoverable when the reset offset is %s ms", async offset => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    const observedAt = new Date(Date.now() - 1000);
    const [run] = await db.update(heartbeatRuns).set({ finishedAt: observedAt,
      nativeSessionId: randomUUID(), runnerInstanceId: randomUUID(),
    }).where(eq(heartbeatRuns.agentId, agentId)).returning();
    const failure = {
      schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn", category: "rate_limit",
      message: "Fixture gateway rate limit.", httpStatus: 429, retryability: "transient",
      retryAt: new Date(observedAt.getTime() + offset).toISOString(),
    };
    const event: PrpEvent = {
      schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceKind: "runner",
      runId: run.id, normalizedSessionId: run.nativeSessionId!, sourceInstanceId: run.runnerInstanceId!,
      turnId: "gateway-turn", sourceEventId: randomUUID(), sourceSeq: 1, eventType: "turn.failed",
      priority: 0, emittedAt: observedAt.toISOString(),
      payload: { status: "failed", error: { providerFailure: failure } },
    };
    await db.insert(heartbeatRunEvents).values({
      companyId, agentId, runId: run.id, seq: 1, eventType: event.eventType,
      sourceInstanceId: event.sourceInstanceId, sourceEventId: event.sourceEventId, sourceSeq: event.sourceSeq,
      sourcePayloadSha256: nativeSha256(event), protocolSchemaVersion: 1, payload: { prpEvent: event }, createdAt: observedAt,
    });
    await db.update(heartbeatRuns).set({ resultJson: { providerFailure: failure } }).where(eq(heartbeatRuns.id, run.id));
    const expected = new Date(observedAt.getTime() + (offset > 0 ? offset : ELAPSED_RATE_LIMIT_BACKOFF_MS));
    const reset = await readNativeUsageLimitReset(db, run);
    expect(reset).toMatchObject({ resetAt: expected, observedAt, withinAutomaticWait: true });
    expect(Boolean(reset?.estimated)).toBe(offset <= 0);
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() }))
      .toMatchObject({ resetAt: expected, resetReported: offset > 0 });
    const lost: PrpEvent = { ...event, sourceEventId: randomUUID(), sourceSeq: 2,
      payload: { ...event.payload, providerTerminalObserved: false } };
    await db.insert(heartbeatRunEvents).values({
      companyId, agentId, runId: run.id, seq: 2, eventType: lost.eventType,
      sourceInstanceId: lost.sourceInstanceId, sourceEventId: lost.sourceEventId, sourceSeq: lost.sourceSeq,
      sourcePayloadSha256: nativeSha256(lost), protocolSchemaVersion: 1, payload: { prpEvent: lost }, createdAt: observedAt,
    });
    expect(await readNativeUsageLimitReset(db, run)).toBeNull();
    const row = {
      companyId, runId: run.id, eventType: lost.eventType, payload: { prpEvent: lost },
      sourceInstanceId: lost.sourceInstanceId, sourceEventId: lost.sourceEventId, sourceSeq: lost.sourceSeq,
      sourcePayloadSha256: nativeSha256(lost),
    };
    expect(boundNativeFailedTurnEvent(run, row)?.payload.providerTerminalObserved).toBe(false);
    expect(boundNativeFailedTurnEvent(run, { ...row, sourcePayloadSha256: "sha256:invalid" })).toBeNull();
    expect(boundNativeFailedTurnEvent(run, { ...row, payload: { providerTerminalObserved: false } })).toBeNull();
    expect(boundNativeFailedTurnEvent({ ...run, nativeSessionId: randomUUID() }, row)).toBeNull();
    expect(boundNativeFailedTurnEvent({ ...run, runnerInstanceId: randomUUID() }, row)).toBeNull();
  });

  it.each(["wrong-session", "wrong-runner", "wrong-phase", "outer-only", "outer-override"] as const)(
    "only uses canonical turn-phase retry evidence (%s)", async scenario => {
      const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
      const [run] = await db.update(heartbeatRuns).set({
        nativeSessionId: randomUUID(), runnerInstanceId: randomUUID(),
      }).where(eq(heartbeatRuns.agentId, agentId)).returning();
      const observedAt = new Date();
      const failure = {
        schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn",
        category: "rate_limit", message: "Fixture gateway rate limit.", httpStatus: 429,
        retryability: "transient", retryAt: new Date(observedAt.getTime() + HOUR_MS).toISOString(),
      };
      const event: PrpEvent = {
        schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceKind: "runner",
        runId: run.id, normalizedSessionId: scenario === "wrong-session" ? randomUUID() : run.nativeSessionId!,
        sourceInstanceId: scenario === "wrong-runner" ? randomUUID() : run.runnerInstanceId!,
        turnId: "gateway-turn", sourceEventId: randomUUID(), sourceSeq: 1, eventType: "turn.failed",
        priority: 0, emittedAt: observedAt.toISOString(),
        payload: { status: "failed", error: { providerFailure: {
          ...failure, phase: scenario === "wrong-phase" ? "startup" : "turn",
        } } },
      };
      const outer = { error: { providerFailure: { ...failure, retryAt: new Date(observedAt.getTime() + 2 * HOUR_MS).toISOString() } } };
      await db.insert(heartbeatRunEvents).values({
        companyId, agentId, runId: run.id, seq: 1, eventType: event.eventType,
        sourceInstanceId: event.sourceInstanceId, sourceEventId: event.sourceEventId, sourceSeq: event.sourceSeq,
        sourcePayloadSha256: nativeSha256(event), protocolSchemaVersion: 1, createdAt: observedAt,
        payload: scenario === "outer-only" ? outer : scenario === "outer-override" ? { ...outer, prpEvent: event } : { prpEvent: event },
      });
      const reset = await readNativeUsageLimitReset(db, run);
      expect(await readPersistedNativeTerminalUsageLimit(db, run)).toBe(scenario === "outer-override");
      if (scenario === "outer-override") {
        expect(reset?.resetAt).toEqual(new Date(failure.retryAt));
      } else expect(reset).toBeNull();
    },
  );

  it("keeps an elapsed quota reset out of automatic recovery, but retains a short startup 429", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const observedAt = new Date();
    const failure = {
      schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup", category: "rate_limit",
      message: "Fixture gateway rate limit.", httpStatus: 429, retryability: "transient",
      retryAt: observedAt.toISOString(),
    } as const;
    expect(await readNativeUsageLimitReset(db, run, { failure, observedAt })).toMatchObject({
      resetAt: new Date(observedAt.getTime() + ELAPSED_RATE_LIMIT_BACKOFF_MS), estimated: true,
    });
    expect(await readNativeUsageLimitReset(db, run, { failure: { ...failure, category: "quota_exhausted", retryability: "requires_action" }, observedAt })).toBeNull();
  });

  it.each(["recover_third", "refuse_fourth"] as const)(
    "keeps the provider-limit Retry budget across restart: %s", async scenario => {
      const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
      const issueId = randomUUID(), actionId = randomUUID();
      const now = new Date(), observedAt = new Date(now.getTime() - 120_000);
      const resetAt = new Date(now.getTime() - 60_000);
      const actorId = "local-board";
      await db.insert(issues).values({ id: issueId, companyId, title: "Recover limited execution",
        status: "blocked", assigneeAgentId: agentId });
      const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "anthropic",
        phase: "startup", category: "rate_limit", retryability: "transient",
        httpStatus: 429, message: "Fixture rate limit.", retryAt: resetAt.toISOString() };
      const [run] = await db.update(heartbeatRuns).set({ issueId, responsibleUserId: actorId,
        contextSnapshot: { issueId }, finishedAt: observedAt, resultJson: { providerFailure } })
        .where(eq(heartbeatRuns.agentId, agentId)).returning();
      await db.insert(issueRecoveryActions).values({ id: actionId, companyId, sourceIssueId: issueId,
        kind: "active_run_watchdog", status: "active", ownerType: "system",
        cause: "native_provider_usage_limit", fingerprint: randomUUID(), nextAction: "Wait for usage reset.",
        evidence: { runId: run.id, providerLimitResetAt: resetAt.toISOString() } });
      const historicalCount = scenario === "recover_third" ? 2 : 3;
      for (let i = 0; i < historicalCount; i++) {
        const id = randomUUID(), oldRunId = randomUUID();
        await db.insert(agentWakeupRequests).values({ id, companyId, agentId,
          source: "on_demand", triggerDetail: "manual", reason: "task_retry", status: "failed",
          requestedByActorType: "user", requestedByActorId: actorId,
          idempotencyKey: `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${oldRunId}`,
          payload: { issueId, taskRetry: { schema: "paperclip.task-retry.v1", generationId: id,
            sourceRunId: oldRunId, actorId, actorSource: "local_implicit", strategy: "evaluate",
            initiatedBy: "provider_limit_reset" } } });
      }
      let expectedRequestId: string | null = null;
      if (scenario === "recover_third") {
        // Simulate process loss after the third durable Retry admission and
        // before providerLimitResume settlement. The hold is still active.
        const admitted = await requestTaskRetry({ db, companyId, issueId, actorId, actorSource: "local_implicit",
          observedRunId: run.id, idempotencyKey: `${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${run.id}`,
          initiatedBy: "provider_limit_reset" });
        expect(admitted.accepted).toBe(true);
        expectedRequestId = admitted.requestId;
        expect(expectedRequestId).toEqual(expect.any(String));
      }
      const outcome = await requestProviderLimitResumeRetry(db, { companyId, actionId }, now);
      expect(outcome).toEqual(scenario === "recover_third"
        ? { requested: true, requestId: expectedRequestId }
        : { requested: false, reason: "automatic_retry_budget_used" });
      const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId));
      expect(hold.evidence?.providerLimitResume).toMatchObject(scenario === "recover_third"
        ? { state: "requested", requestId: expectedRequestId }
        : { state: "not_requested", reason: "automatic_retry_budget_used" });
      expect(await requestProviderLimitResumeRetry(db, { companyId, actionId }, now))
        .toEqual({ requested: false, reason: "not_waiting" });
      const receipts = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
        eq(agentWakeupRequests.reason, "task_retry")));
      expect(receipts).toHaveLength(3);
    });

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
});
