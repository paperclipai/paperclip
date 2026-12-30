import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { validatePrpEvent, type PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { nativeSha256 } from "./canonical.js";
import { readPersistedNativeRateLimitReset } from "./native-provider-failure-evidence.js";
import { readNativeUsageLimitReset } from "./provider-limit-resume.js";

const externalTestDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_LIMIT_RESUME_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("native provider limit resume reset evidence", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const sessionId = randomUUID();
  const runnerInstanceId = randomUUID();
  const turnId = randomUUID();

  beforeAll(async () => {
    if (!externalTestDatabaseUrl) temporary = await startEmbeddedPostgresTestDatabase("native-limit-resume-");
    db = createDb(externalTestDatabaseUrl ?? temporary!.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Limit resume", issuePrefix: `LR${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Limited agent" });
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  const prp = (runId: string, fields: Partial<PrpEvent> & Pick<PrpEvent, "eventType" | "sourceEventId" | "sourceSeq" | "payload">): PrpEvent => ({
    schema: "paperclip.prp.event.v1",
    runId,
    normalizedSessionId: sessionId,
    sourceInstanceId: runnerInstanceId,
    sourceKind: "runner",
    schemaVersion: 1,
    priority: 0,
    emittedAt: new Date().toISOString(),
    ...fields,
  } as PrpEvent);

  const insertEvent = async (runId: string, seq: number, event: PrpEvent) => {
    const parsed = validatePrpEvent(event);
    if (!parsed.ok) throw new Error(`fixture event did not validate: ${event.eventType}`);
    await db.insert(heartbeatRunEvents).values({
      companyId, agentId, runId, seq, eventType: event.eventType, stream: "system", level: "info",
      payload: { prpEvent: event },
      sourceInstanceId: event.sourceInstanceId, sourceEventId: event.sourceEventId,
      sourceSeq: event.sourceSeq, sourcePayloadSha256: nativeSha256(parsed.event), protocolSchemaVersion: 1,
    });
  };

  const rateLimitNotice = (runId: string, sourceSeq: number, resetsAt: string, boundTurn: string | null = turnId,
    observedAt: string = new Date().toISOString()) =>
    prp(runId, {
      eventType: "provider.notice.recorded",
      sourceEventId: `rate-${sourceSeq}`,
      sourceSeq,
      ...(boundTurn ? { turnId: boundTurn } : {}),
      payload: {
        schema: "paperclip.provider.notice.v1",
        noticeId: `rate-${sourceSeq}`,
        severity: "warning",
        category: "provider.rate_limits",
        scope: "account",
        recoverable: true,
        userActionable: false,
        summary: "Codex rate limit reached",
        details: [{ name: "rateLimits", value: JSON.stringify({
          schema: "paperclip.provider.rate_limits.v1",
          provider: "openai",
          windows: [{ id: "codex.primary", label: "5-hour window", shortLabel: "5h", windowMinutes: 300, usedPercent: 100, resetsAt, status: null }],
          credits: null,
          limitReached: { windowId: "codex.primary", reason: "rate_limit_reached", resetsAt },
          observedAt,
        }) }],
      },
    });

  const otherNotice = (runId: string, sourceSeq: number) =>
    prp(runId, {
      eventType: "provider.notice.recorded",
      sourceEventId: `other-${sourceSeq}`,
      sourceSeq,
      turnId,
      payload: {
        schema: "paperclip.provider.notice.v1",
        noticeId: `other-${sourceSeq}`,
        severity: "info",
        category: "provider.retry",
        scope: "account",
        recoverable: true,
        userActionable: false,
        summary: "Provider retrying",
        details: [],
      },
    });

  const failedRun = async () => {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, runtimeMode: "native",
      nativeSessionId: sessionId, runnerInstanceId,
      status: "failed", errorCode: "native_provider_usage_limit",
      startedAt: new Date(Date.now() - 10 * 60_000), finishedAt: new Date(),
    });
    return runId;
  };

  it("plans the reset the structured rate-limit report named, not the clock text", async () => {
    const runId = await failedRun();
    const resetsAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    await insertEvent(runId, 1, rateLimitNotice(runId, 1, resetsAt));
    await insertEvent(runId, 2, prp(runId, {
      eventType: "turn.failed",
      sourceEventId: "turn-failed-1",
      sourceSeq: 2,
      turnId,
      payload: { status: "failed", error: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "codex", phase: "turn",
        category: "rate_limit", message: "try again at 10:30 PM.", retryability: "transient",
      } } },
    }));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const reset = await readNativeUsageLimitReset(db, run);
    expect(reset?.resetAt.toISOString()).toBe(resetsAt);
    expect(reset?.estimated).toBeUndefined();
  });

  it("treats a reported reset that already elapsed at the failure as ready for retry", async () => {
    const runId = await failedRun();
    const noticedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const resetsAt = new Date(Date.now() - 4 * 60_000).toISOString();
    await insertEvent(runId, 1, rateLimitNotice(runId, 1, resetsAt, turnId, noticedAt));
    await insertEvent(runId, 2, prp(runId, {
      eventType: "turn.failed",
      sourceEventId: "turn-failed-elapsed",
      sourceSeq: 2,
      turnId,
      payload: { status: "failed", error: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "codex", phase: "turn",
        category: "rate_limit", message: "rate limit reached", retryability: "transient",
      } } },
    }));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const reset = await readNativeUsageLimitReset(db, run);
    expect(reset?.resetAt.getTime()).toBe(reset?.observedAt.getTime());
    expect(reset?.withinAutomaticWait).toBe(true);
  });

  it("keeps the rate-limit report after later non-rate-limit notices fill the page", async () => {
    const runId = await failedRun();
    const resetsAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    await insertEvent(runId, 1, rateLimitNotice(runId, 1, resetsAt));
    for (let seq = 2; seq <= 22; seq += 1) await insertEvent(runId, seq, otherNotice(runId, seq));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const reset = await readPersistedNativeRateLimitReset(db, run, turnId);
    expect(reset?.resetAt.toISOString()).toBe(resetsAt);
  });
});
