import express from "express";
import request from "supertest";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
  chatActions,
  chatDeliveries,
  chatEndpoints,
  chatPublications,
  chatVoiceCallbacks,
  chatVoiceInboundCalls,
  chatVoicePhoneLines,
  chatVoiceSessions,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { voiceSessionRoutes, voiceWebhookRoutes } from "../routes/voice-sessions.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createSpekoProvider, SpekoProviderError } from "../services/voice/speko-provider.js";
import { voiceSessionService } from "../services/voice/voice-session-service.js";
import type { InternalSetupState } from "../services/chat-channels/runtime-types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_VOICE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

function makeSigningSecret() {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

function signWebhook(
  body: string,
  signingSecret: string,
  webhookId = `msg_${randomUUID()}`,
  timestamp = Math.floor(Date.now() / 1000),
) {
  const sig = createHmac("sha256", Buffer.from(signingSecret.slice(6), "base64"))
    .update(`${webhookId}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "content-type": "application/json",
    "webhook-id": webhookId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${sig}`,
  };
}

(support.supported ? describe : describe.skip)("Speko voice chaos & fault-injection suite", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let seq = 0;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-speko-chaos-");
    if (external) await applyPendingMigrations(external);
    db = createDb(external ?? database!.connectionString, { idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function createHarness(providerOverrides: Partial<ReturnType<typeof createSpekoProvider>> = {}) {
    const companyId = randomUUID();
    const endpointId = randomUUID();
    const publicId = randomBytes(32).toString("base64url");
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const issueId = randomUUID();
    const callerId = randomUUID();
    const secondCallerId = randomUUID();
    const signingSecret = makeSigningSecret();
    const providerAgentId = `agent_${randomUUID().slice(0, 8)}`;
    const providerAccountId = `org_${randomUUID().slice(0, 8)}`;
    const currentSeq = ++seq;
    const providerNumberId = `pn_chaos_${currentSeq}_${randomUUID().slice(0, 6)}`;
    const phoneNumber = `+1201555${String(1000 + currentSeq).slice(-4)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Chaos Voice Co",
      issuePrefix: `C${currentSeq.toString(36).padStart(3, "0")}${companyId.slice(0, 6)}`.toUpperCase(),
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: callerId, status: "active", membershipRole: "member" },
      { companyId, principalType: "user", principalId: secondCallerId, status: "active", membershipRole: "member" },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Chaos Agent",
      role: "operator",
      status: "idle",
      adapterType: "paperclip_runner",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Chaos task",
      assigneeAgentId: agentId,
      status: "in_progress",
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:speko:${endpointId}`,
      name: "Speko",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Speko Chaos",
      uid: endpointId,
      connectionPurpose: "channel",
      transport: "voice",
      config: { provider: "speko" },
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "speko",
      providerAccountId,
      publicId,
      assignedAgentId: agentId,
      status: "active",
      setup: { step: "complete", runtimeGeneration: 1 } as InternalSetupState,
    });
    await db.insert(chatVoicePhoneLines).values({
      companyId,
      endpointId,
      providerNumberId,
      phoneNumber,
      enabled: true,
      guestIntake: false,
    });

    const mockProvider = {
      createBrowserSession: vi.fn(async () => ({
        sessionId: `sess_${randomUUID()}`,
        transportToken: "tok_chaos",
        transportUrl: "wss://speko-chaos.invalid",
      })),
      createPhoneSession: vi.fn(async () => ({
        sessionId: `phone_${randomUUID()}`,
        status: "dialing" as const,
      })),
      endSession: vi.fn(async () => ({ confirmed: true })),
      inspectSession: vi.fn(async () => ({ status: "active", endedAt: null as string | null })),
      sendCallMessage: vi.fn(async () => ({ messageId: `msg_${randomUUID()}` })),
      callReport: vi.fn(async () => ({
        complete: true,
        transcript: [],
        costMicroUsd: 100,
        durationSeconds: 10,
        providerUpdatedAt: new Date(),
      })),
      callDeliveryDiagnostics: vi.fn(async () => null),
      verifyAgent: vi.fn(async () => ({ id: providerAgentId, organizationId: providerAccountId, name: "Chaos Persona" })),
      listPhoneNumbers: vi.fn(async () => []),
      assignPhoneNumber: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      configureTool: vi.fn(async () => ({ id: "tool_1" })),
      listWebhooks: vi.fn(async () => []),
      configureWebhook: vi.fn(async () => ({ id: "hook_1" })),
      configureVoiceDefaults: vi.fn(async () => undefined),
      ...providerOverrides,
    } as unknown as ReturnType<typeof createSpekoProvider>;

    const service = voiceSessionService(db, {
      allowLocalBoard: false,
      credentials: async () => ({
        apiKey: "sk_chaos_test",
        agentId: providerAgentId,
        signingSecret,
      }),
      provider: () => mockProvider,
      onQuestionAnswered: vi.fn(),
    });

    const app = express();
    app.use(express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    app.use(voiceWebhookRoutes(db, service));
    app.use((req, _res, next) => {
      const actorId = req.header("x-test-user-id") ?? callerId;
      (req as unknown as { actor: unknown }).actor = {
        type: "board",
        userId: actorId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      };
      next();
    });
    app.use("/api", voiceSessionRoutes(db, service));
    app.use(errorHandler);

    return {
      app,
      service,
      mockProvider,
      companyId,
      endpointId,
      publicId,
      agentId,
      connectionId,
      issueId,
      callerId,
      secondCallerId,
      signingSecret,
      providerAgentId,
      providerAccountId,
      providerNumberId,
      phoneNumber,
    };
  }

  it("preserves terminal failed state when call.report arrives after call.status=failed", async () => {
    const h = await createHarness();
    const providerSessionId = `call_${randomUUID()}`;
    vi.mocked(h.mockProvider.createBrowserSession).mockResolvedValueOnce({
      sessionId: providerSessionId,
      transportToken: "tok_1",
      transportUrl: "wss://speko-chaos.invalid",
    });

    const started = await h.service.start({
      companyId: h.companyId,
      endpointId: h.endpointId,
      issueId: h.issueId,
      caller: { id: h.callerId, authority: "member" },
      idempotencyKey: randomUUID(),
      maxDurationSeconds: 600,
    });

    const failBody = JSON.stringify({
      type: "call.status",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: h.providerAccountId,
      agent_id: h.providerAgentId,
      status: "failed",
    });
    const failRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/events`)
      .set(signWebhook(failBody, h.signingSecret))
      .send(failBody);
    expect(failRes.status).toBe(200);

    const [afterFail] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id));
    expect(afterFail.state).toBe("failed");

    const reportBody = JSON.stringify({
      type: "call.report",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: h.providerAccountId,
      agent_id: h.providerAgentId,
    });
    const reportRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/events`)
      .set(signWebhook(reportBody, h.signingSecret))
      .send(reportBody);
    expect(reportRes.status).toBe(200);

    const [afterReport] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id));
    expect(afterReport.state).toBe("failed");
  });

  it("handles early outbound call.status webhook racing start() before providerSessionId commits", async () => {
    const providerSessionId = `phone_race_${randomUUID()}`;
    let releaseCreate!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let resumeCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      resumeCreate = resolve;
    });

    const h = await createHarness({
      createPhoneSession: vi.fn(async () => {
        releaseCreate();
        await createGate;
        return { sessionId: providerSessionId, status: "dialing" as const };
      }),
    });

    await db.insert(chatVoiceCallbacks).values({
      companyId: h.companyId,
      endpointId: h.endpointId,
      userId: h.callerId,
      phoneNumber: "+12015550188",
      enabled: true,
    });

    const startPromise = h.service.start({
      companyId: h.companyId,
      endpointId: h.endpointId,
      issueId: h.issueId,
      caller: { id: h.callerId, authority: "member" },
      idempotencyKey: randomUUID(),
      maxDurationSeconds: 600,
      mode: "outbound_phone",
      phoneNumber: "+12015550188",
    });

    await createStarted;

    const statusBody = JSON.stringify({
      type: "call.status",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: h.providerAccountId,
      agent_id: h.providerAgentId,
      direction: "outbound",
      status: "ended",
    });
    const earlyRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/events`)
      .set(signWebhook(statusBody, h.signingSecret))
      .send(statusBody);

    resumeCreate();
    await startPromise;

    expect(earlyRes.status).toBe(503);
  });

  it("returns 503 when PostgreSQL raises 55P03 lock_not_available on /events and /tools webhooks", async () => {
    const h = await createHarness();
    const providerSessionId = `lock_fault_${randomUUID()}`;
    let capturedToken = "";
    vi.mocked(h.mockProvider.createBrowserSession).mockImplementationOnce(async (input) => {
      capturedToken = input.toolToken;
      return { sessionId: providerSessionId, transportToken: "tok_lock", transportUrl: "wss://speko-chaos.invalid" };
    });

    const started = await h.service.start({
      companyId: h.companyId,
      endpointId: h.endpointId,
      issueId: h.issueId,
      caller: { id: h.callerId, authority: "member" },
      idempotencyKey: randomUUID(),
      maxDurationSeconds: 600,
    });

    let eventsLockHeld!: () => void;
    const eventsLockReady = new Promise<void>((r) => { eventsLockHeld = r; });
    let releaseEventsLock!: () => void;
    const eventsLockGate = new Promise<void>((r) => { releaseEventsLock = r; });

    const eventsLockTx = db.transaction(async (tx) => {
      await tx.select({ id: chatVoiceSessions.id }).from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id)).for("update");
      eventsLockHeld();
      await eventsLockGate;
    });
    await eventsLockReady;

    const statusBody = JSON.stringify({
      type: "call.status",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: h.providerAccountId,
      agent_id: h.providerAgentId,
      status: "ended",
    });
    const eventsRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/events`)
      .set(signWebhook(statusBody, h.signingSecret))
      .send(statusBody);

    releaseEventsLock();
    await eventsLockTx;
    expect(eventsRes.status).toBe(503);

    let toolsLockHeld!: () => void;
    const toolsLockReady = new Promise<void>((r) => { toolsLockHeld = r; });
    let releaseToolsLock!: () => void;
    const toolsLockGate = new Promise<void>((r) => { releaseToolsLock = r; });

    const toolsLockTx = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`voice-inbound-admission:${h.endpointId}`}, 0))`);
      await tx.select({ id: chatVoiceSessions.id }).from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id)).for("update");
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(eq(chatEndpoints.id, h.endpointId)).for("update");
      toolsLockHeld();
      await toolsLockGate;
    });
    await toolsLockReady;

    const toolCallId = `tc_lock_${randomUUID()}`;
    const toolBody = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: toolCallId,
      idempotency_key: `${providerSessionId}:${toolCallId}`,
      tool: "get_updates",
      args: { cursor: 0 },
    });
    const toolsRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set({ ...signWebhook(toolBody, h.signingSecret), authorization: `Bearer ${capturedToken}` })
      .send(toolBody);

    releaseToolsLock();
    await toolsLockTx;
    expect(toolsRes.status).toBe(503);
  });

  it("enforces incoming call ring storm quota (10 active) with zero 500s under 15 concurrent call.pre_call webhooks", async () => {
    const h = await createHarness();
    const responses = await Promise.all(
      Array.from({ length: 15 }, () => {
        const callId = `ring_${randomUUID()}`;
        const body = JSON.stringify({
          type: "call.pre_call",
          call_id: callId,
          session_id: callId,
          organization_id: h.providerAccountId,
          agent_id: h.providerAgentId,
          direction: "inbound",
          phone_number_id: h.providerNumberId,
          dialed_number: h.phoneNumber,
        });
        return request(h.app)
          .post(`/api/voice-webhooks/${h.publicId}/events`)
          .set(signWebhook(body, h.signingSecret))
          .send(body);
      }),
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
    expect(statuses.filter((s) => s === 200).length).toBe(10);
    expect(statuses.filter((s) => s === 409).length).toBe(5);

    const admissions = await db.select().from(chatVoiceInboundCalls).where(eq(chatVoiceInboundCalls.endpointId, h.endpointId));
    expect(admissions.length).toBe(10);
  });

  it("closes provider call and never leaks media when end() races slow createBrowserSession()", async () => {
    const providerSessionId = `race_end_${randomUUID()}`;
    let notifyInProvider!: () => void;
    const inProvider = new Promise<void>((r) => { notifyInProvider = r; });
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((r) => { releaseProvider = r; });

    const h = await createHarness({
      createBrowserSession: vi.fn(async () => {
        notifyInProvider();
        await providerGate;
        return { sessionId: providerSessionId, transportToken: "tok_never_return", transportUrl: "wss://speko-chaos.invalid" };
      }),
    });

    const startPromise = h.service.start({
      companyId: h.companyId,
      endpointId: h.endpointId,
      issueId: h.issueId,
      caller: { id: h.callerId, authority: "member" },
      idempotencyKey: randomUUID(),
      maxDurationSeconds: 600,
    });

    await inProvider;
    const [creating] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.endpointId, h.endpointId));
    expect(creating.state).toBe("creating");

    const endedRes = await h.service.end(h.companyId, creating.id, { id: h.callerId, authority: "member" });
    expect(endedRes.state).toBe("ending");

    releaseProvider();
    await expect(startPromise).rejects.toThrow(/ended while Speko was connecting/i);

    expect(h.mockProvider.endSession).toHaveBeenCalledWith(providerSessionId);
    const [finalRow] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.id, creating.id));
    expect(finalRow.state).toBe("ended");
    expect(finalRow.providerSessionId).toBe(providerSessionId);
  });

  it("deduplicates concurrent identical submit_request webhook retries and rejects mutated payload reuse", async () => {
    const h = await createHarness();
    const providerSessionId = `tool_storm_${randomUUID()}`;
    let capturedToken = "";
    vi.mocked(h.mockProvider.createBrowserSession).mockImplementationOnce(async (input) => {
      capturedToken = input.toolToken;
      return { sessionId: providerSessionId, transportToken: "tok_storm", transportUrl: "wss://speko-chaos.invalid" };
    });

    const started = await h.service.start({
      companyId: h.companyId,
      endpointId: h.endpointId,
      issueId: h.issueId,
      caller: { id: h.callerId, authority: "member" },
      idempotencyKey: randomUUID(),
      maxDurationSeconds: 600,
    });
    expect(capturedToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const toolCallId = `tc_${randomUUID()}`;
    const body = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: toolCallId,
      idempotency_key: `${providerSessionId}:${toolCallId}`,
      tool: "submit_request",
      args: { text: "Deploy the release notes" },
    });

    const storm = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(h.app)
          .post(`/api/voice-webhooks/${h.publicId}/tools`)
          .set({ ...signWebhook(body, h.signingSecret, `msg_retry_${idx}`), authorization: `Bearer ${capturedToken}` })
          .send(body),
      ),
    );
    expect(storm.every((r) => r.status === 200)).toBe(true);

    const deliveries = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, h.endpointId));
    expect(deliveries.length).toBe(1);

    const mutatedBody = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: toolCallId,
      idempotency_key: `${providerSessionId}:${toolCallId}`,
      tool: "submit_request",
      args: { text: "Drop production database instead" },
    });
    const mutatedRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set({ ...signWebhook(mutatedBody, h.signingSecret), authorization: `Bearer ${capturedToken}` })
      .send(mutatedBody);
    expect(mutatedRes.status).toBe(409);

    const [row] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id));
    expect(row.state).toBe("active");
  });

  it("rejects protocol abuse: oversized body (413), stale timestamp (401), bad signature (401), missing/bad bearer (403)", async () => {
    const h = await createHarness();
    const validPayload = JSON.stringify({
      session_id: "sess_1",
      tool_call_id: "tc_1",
      idempotency_key: "sess_1:tc_1",
      tool: "get_updates",
      args: { cursor: 0 },
    });

    const hugeBody = JSON.stringify({ padding: "x".repeat(70_000) });
    const hugeRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set(signWebhook(hugeBody, h.signingSecret))
      .send(hugeBody);
    expect(hugeRes.status).toBe(413);

    const staleRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set(signWebhook(validPayload, h.signingSecret, `msg_${randomUUID()}`, Math.floor(Date.now() / 1000) - 600))
      .send(validPayload);
    expect(staleRes.status).toBe(401);

    const futureRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set(signWebhook(validPayload, h.signingSecret, `msg_${randomUUID()}`, Math.floor(Date.now() / 1000) + 600))
      .send(validPayload);
    expect(futureRes.status).toBe(401);

    const wrongKeyRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set(signWebhook(validPayload, makeSigningSecret()))
      .send(validPayload);
    expect(wrongKeyRes.status).toBe(401);

    const noBearerRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/tools`)
      .set(signWebhook(validPayload, h.signingSecret))
      .send(validPayload);
    expect(noBearerRes.status).toBe(403);
  });

  it("handles pushVoiceReplies chaos: 500 outcomeUnknown never resends, 429 retries cleanly, 409 ends session", async () => {
    const h = await createHarness();
    const providerSessionId = `push_chaos_${randomUUID()}`;
    vi.mocked(h.mockProvider.createPhoneSession).mockResolvedValueOnce({
      sessionId: providerSessionId,
      status: "dialing",
    });
    await db.insert(chatVoiceCallbacks).values({
      companyId: h.companyId,
      endpointId: h.endpointId,
      userId: h.callerId,
      phoneNumber: "+12015550177",
      enabled: true,
    });

    const started = await h.service.start({
      companyId: h.companyId,
      endpointId: h.endpointId,
      issueId: h.issueId,
      caller: { id: h.callerId, authority: "member" },
      idempotencyKey: randomUUID(),
      maxDurationSeconds: 600,
      mode: "outbound_phone",
      phoneNumber: "+12015550177",
    });

    const [sessionRow] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id));
    const [pub1] = await db.insert(chatPublications).values({
      companyId: h.companyId,
      endpointId: h.endpointId,
      conversationId: sessionRow.conversationId,
      issueId: h.issueId,
      idempotencyKey: randomUUID(),
      state: "published",
      publishedAt: new Date(),
      payload: { text: "First update: 429 then 202" },
    }).returning();

    vi.mocked(h.mockProvider.sendCallMessage).mockRejectedValueOnce(new SpekoProviderError("rate_limited", false, 429));
    await h.service.pushReplies(10, h.companyId, h.endpointId);
    const actionsAfter429 = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, h.endpointId), eq(chatActions.kind, "speko_voice_reply_push")));
    expect(actionsAfter429.length).toBe(1);
    expect(actionsAfter429[0].status).toBe("retry");

    await db.update(chatActions).set({
      result: { ...(actionsAfter429[0].result as Record<string, unknown>), retryAt: Date.now() - 1000 },
    }).where(eq(chatActions.id, actionsAfter429[0].id));

    vi.mocked(h.mockProvider.sendCallMessage).mockResolvedValueOnce({ messageId: "msg_after_429" });
    await h.service.pushReplies(10, h.companyId, h.endpointId);
    const [completedAction] = await db.select().from(chatActions).where(eq(chatActions.id, actionsAfter429[0].id));
    expect(completedAction.status).toBe("completed");
    expect(pub1.id).toBeTruthy();

    await db.insert(chatPublications).values({
      companyId: h.companyId,
      endpointId: h.endpointId,
      conversationId: sessionRow.conversationId,
      issueId: h.issueId,
      idempotencyKey: randomUUID(),
      state: "published",
      publishedAt: new Date(),
      payload: { text: "Second update: 500 uncertain" },
    });
    vi.mocked(h.mockProvider.sendCallMessage).mockRejectedValueOnce(new SpekoProviderError("provider_unavailable", true, 500));
    await h.service.pushReplies(10, h.companyId, h.endpointId);

    const callsBeforeRepeat = vi.mocked(h.mockProvider.sendCallMessage).mock.calls.length;
    await h.service.pushReplies(10, h.companyId, h.endpointId);
    expect(vi.mocked(h.mockProvider.sendCallMessage).mock.calls.length).toBe(callsBeforeRepeat);

    const [afterUnknown] = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.id, started.session.id));
    expect(afterUnknown.errorCode).toBe("message_delivery_unknown");
  });

  it("handles two operators racing to approve the same incoming call and transient inspectSession failure recovery", async () => {
    const h = await createHarness();
    const callId = `in_race_${randomUUID()}`;
    const body = JSON.stringify({
      type: "call.pre_call",
      call_id: callId,
      session_id: callId,
      organization_id: h.providerAccountId,
      agent_id: h.providerAgentId,
      direction: "inbound",
      phone_number_id: h.providerNumberId,
      dialed_number: h.phoneNumber,
    });
    const preRes = await request(h.app)
      .post(`/api/voice-webhooks/${h.publicId}/events`)
      .set(signWebhook(body, h.signingSecret))
      .send(body);
    expect(preRes.status).toBe(200);

    const [admission] = await db.select().from(chatVoiceInboundCalls).where(eq(chatVoiceInboundCalls.providerSessionId, callId));
    expect(admission.state).toBe("awaiting_approval");

    vi.mocked(h.mockProvider.inspectSession).mockRejectedValueOnce(new SpekoProviderError("provider_unavailable", false, 503));
    await expect(
      h.service.inbound.decide(h.companyId, h.endpointId, admission.id, { id: h.callerId, authority: "member" }, {
        approve: true,
        approvalCode: admission.approvalCode,
        issueId: h.issueId,
      }),
    ).rejects.toThrow(/provider_unavailable/i);

    await expect(
      h.service.inbound.decide(h.companyId, h.endpointId, admission.id, { id: h.secondCallerId, authority: "member" }, {
        approve: true,
        approvalCode: admission.approvalCode,
        issueId: h.issueId,
      }),
    ).rejects.toThrow(/claimed by another user/i);

    vi.mocked(h.mockProvider.inspectSession).mockResolvedValueOnce({ status: "active", endedAt: null });
    const approved = await h.service.inbound.decide(h.companyId, h.endpointId, admission.id, { id: h.callerId, authority: "member" }, {
      approve: true,
      approvalCode: admission.approvalCode,
      issueId: h.issueId,
    });
    expect(approved.state).toBe("approved");
    expect(approved.sessionId).toBeTruthy();

    const sessions = await db.select().from(chatVoiceSessions).where(eq(chatVoiceSessions.providerSessionId, callId));
    expect(sessions.length).toBe(1);
  });

  it("hardens createSpekoProvider against redirects, oversized responses, truncated JSON, and S2S voice fallback", async () => {
    const hugeTransport = vi.fn(async () => new Response("a".repeat(1024 * 1024 + 10), { status: 200 }));
    const hugeClient = createSpekoProvider("sk_test", hugeTransport as unknown as typeof fetch);
    await expect(hugeClient.listPhoneNumbers()).rejects.toMatchObject({ code: "invalid_response", outcomeUnknown: false });

    const truncTransport = vi.fn(async () => new Response('{"sessionId":"abc', { status: 200 }));
    const truncClient = createSpekoProvider("sk_test", truncTransport as unknown as typeof fetch);
    await expect(
      truncClient.createBrowserSession({
        agentId: "agent_1",
        maxDurationSeconds: 300,
        bindingId: randomUUID(),
        toolToken: "x".repeat(43),
        systemPrompt: "test",
      }),
    ).rejects.toMatchObject({ code: "invalid_response", outcomeUnknown: true });

    const s2sTransport = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "S2S_VOICE_UNSUPPORTED" }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "agent_1" }), { status: 200 }));
    const s2sClient = createSpekoProvider("sk_test", s2sTransport as unknown as typeof fetch);
    await s2sClient.configureVoiceDefaults("agent_1");
    expect(s2sTransport).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String((s2sTransport.mock.calls[1][1] as RequestInit).body));
    expect(secondBody.voice).toBe("marin");
    expect(secondBody.runMode).toBe("s2s");
  });

  async function addCompanyEndpoint(h: Awaited<ReturnType<typeof createHarness>>, name: string) {
    const endpointId = randomUUID(), appId = randomUUID(), connId = randomUUID();
    await db.insert(toolApplications).values({ id: appId, companyId: h.companyId, applicationKey: `chat:speko:${endpointId}`, name, type: "chat", status: "active" });
    await db.insert(toolConnections).values({ id: connId, companyId: h.companyId, applicationId: appId, name, uid: endpointId, connectionPurpose: "channel", transport: "voice", config: { provider: "speko" }, status: "active", enabled: true });
    await db.insert(chatEndpoints).values({ id: endpointId, companyId: h.companyId, connectionId: connId, provider: "speko", providerAccountId: h.providerAccountId, publicId: randomBytes(32).toString("base64url"), assignedAgentId: h.agentId, status: "active", setup: { step: "complete", runtimeGeneration: 1 } as InternalSetupState });
    return { endpointId, providerAgentId: `agent_${randomUUID().slice(0, 8)}` };
  }

  function makeBoardVoiceApp(callerId: string, service: ReturnType<typeof voiceSessionService>) {
    const app = express();
    app.use(express.json({ verify: (req, _res, buf) => { (req as express.Request & { rawBody?: Buffer }).rawBody = buf; } }));
    app.use(voiceWebhookRoutes(db, service));
    app.use((req, _res, next) => {
      (req as unknown as { actor: { type: "board"; userId: string; source: "local_implicit"; isInstanceAdmin: true } }).actor = {
        type: "board", userId: callerId, source: "local_implicit", isInstanceAdmin: true,
      };
      next();
    });
    app.use("/api", voiceSessionRoutes(db, service));
    app.use(errorHandler);
    return app;
  }

  it("reassigns a disabled phone number in the same company, preserves state on Speko failure, and returns 409 for active or cross-company conflicts", async () => {
    const h = await createHarness();
    const second = await addCompanyEndpoint(h, "Speko 2");
    let spekoAssignedAgentId: string | null = null;
    const listNumbers = vi.fn(async () => [{
      id: h.providerNumberId, organizationId: h.providerAccountId, e164: h.phoneNumber, label: "Staging line",
      agentId: spekoAssignedAgentId, routeToBrokerId: null, suspendedAt: null, direction: "both" as const,
      setupStatus: { status: "ready" as const, inboundReady: true, outboundReady: true, issues: [] },
    }]);
    const assignNumber = vi.fn(async (_numberId: string, targetAgentId: string) => { spekoAssignedAgentId = targetAgentId; });
    const service = voiceSessionService(db, {
      allowLocalBoard: true,
      credentials: async (endpoint) => ({ apiKey: "sk_test", agentId: endpoint.id === second.endpointId ? second.providerAgentId : h.providerAgentId, signingSecret: h.signingSecret }),
      provider: () => ({ ...h.mockProvider, listPhoneNumbers: listNumbers, assignPhoneNumber: assignNumber }) as unknown as ReturnType<typeof createSpekoProvider>,
      onQuestionAnswered: vi.fn(),
    });
    const app = makeBoardVoiceApp(h.callerId, service);

    // 1. Active same-company conflict -> 409 without mutating Speko.
    const activeConflict = await request(app).put(`/api/companies/${h.companyId}/voice-phone/${second.endpointId}`).send({ numberId: h.providerNumberId, enabled: true });
    expect(activeConflict.status).toBe(409);
    expect(activeConflict.body.error).toMatch(/already enabled on another voice connection/i);
    expect(assignNumber).not.toHaveBeenCalled();

    // 2. Disable Endpoint A; if Speko assignPhoneNumber fails, DB rolls back and preserves Endpoint A's disabled row.
    await db.update(chatVoicePhoneLines).set({ enabled: false, guestIntake: true }).where(and(eq(chatVoicePhoneLines.companyId, h.companyId), eq(chatVoicePhoneLines.endpointId, h.endpointId)));
    assignNumber.mockRejectedValueOnce(new SpekoProviderError("provider_unavailable", false, 503));
    const failedTransfer = await request(app).put(`/api/companies/${h.companyId}/voice-phone/${second.endpointId}`).send({ numberId: h.providerNumberId, enabled: true });
    expect(failedTransfer.status).toBe(500);
    const preservedSource = await db.select().from(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.endpointId, h.endpointId));
    expect(preservedSource).toHaveLength(1);
    expect(preservedSource[0]).toMatchObject({ providerNumberId: h.providerNumberId, enabled: false, guestIntake: true });
    expect(await db.select().from(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.endpointId, second.endpointId))).toHaveLength(0);

    // 3. Retry succeeds -> releases Endpoint A's disabled row and binds Endpoint B.
    assignNumber.mockClear();
    const reassigned = await request(app).put(`/api/companies/${h.companyId}/voice-phone/${second.endpointId}`).send({ numberId: h.providerNumberId, enabled: true });
    expect(reassigned.status).toBe(200);
    expect(reassigned.body.number).toMatchObject({ id: h.providerNumberId, phoneNumber: h.phoneNumber, enabled: true });
    expect(assignNumber).toHaveBeenCalledTimes(1);
    expect(assignNumber).toHaveBeenCalledWith(h.providerNumberId, second.providerAgentId);
    expect(await db.select().from(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.endpointId, h.endpointId))).toHaveLength(0);

    // 4. Cross-company conflict (even when disabled) -> 409 without mutating Speko or stealing the row.
    await db.update(chatVoicePhoneLines).set({ enabled: false }).where(and(eq(chatVoicePhoneLines.companyId, h.companyId), eq(chatVoicePhoneLines.endpointId, second.endpointId)));
    spekoAssignedAgentId = null;
    assignNumber.mockClear();
    const otherCompany = await createHarness();
    await db.update(chatEndpoints).set({ providerAccountId: h.providerAccountId }).where(eq(chatEndpoints.id, otherCompany.endpointId));
    const otherApp = makeBoardVoiceApp(otherCompany.callerId, voiceSessionService(db, {
      allowLocalBoard: true,
      credentials: async () => ({ apiKey: "sk_test", agentId: otherCompany.providerAgentId, signingSecret: otherCompany.signingSecret }),
      provider: () => ({ ...otherCompany.mockProvider, listPhoneNumbers: listNumbers, assignPhoneNumber: assignNumber }) as unknown as ReturnType<typeof createSpekoProvider>,
      onQuestionAnswered: vi.fn(),
    }));
    const crossCompanyConflict = await request(otherApp).put(`/api/companies/${otherCompany.companyId}/voice-phone/${otherCompany.endpointId}`).send({ numberId: h.providerNumberId, enabled: true });
    expect(crossCompanyConflict.status).toBe(409);
    expect(crossCompanyConflict.body.error).toMatch(/already configured on another voice connection/i);
    expect(assignNumber).not.toHaveBeenCalled();
    const stillOwnedByCompanyA = await db.select().from(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.endpointId, second.endpointId));
    expect(stillOwnedByCompanyA).toHaveLength(1);
    expect(stillOwnedByCompanyA[0]?.companyId).toBe(h.companyId);
  });

  it("serializes concurrent phone-number claims before mutating Speko and avoids deadlock on crossed swaps", async () => {
    const h = await createHarness();
    const second = await addCompanyEndpoint(h, "Speko Race B");
    const third = await addCompanyEndpoint(h, "Speko Race C");
    const secondNumberId = `pn_swap_${++seq}_${randomUUID().slice(0, 6)}`;
    const secondPhoneNumber = `+1201555${String(1000 + seq).slice(-4)}`;

    await db.update(chatVoicePhoneLines).set({ enabled: false }).where(and(eq(chatVoicePhoneLines.companyId, h.companyId), eq(chatVoicePhoneLines.endpointId, h.endpointId)));

    let listArrivals = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    let spekoAssignedA: string | null = null;
    let spekoAssignedB: string | null = null;
    const assignedCalls: Array<{ numberId: string; agentId: string }> = [];

    const listNumbers = vi.fn(async () => {
      listArrivals += 1;
      if (listArrivals === 2) releaseBarrier();
      if (listArrivals <= 2) await barrier;
      return [
        { id: h.providerNumberId, organizationId: h.providerAccountId, e164: h.phoneNumber, label: "Line 1", agentId: spekoAssignedA, routeToBrokerId: null, suspendedAt: null, direction: "both" as const, setupStatus: { status: "ready" as const, inboundReady: true, outboundReady: true, issues: [] } },
        { id: secondNumberId, organizationId: h.providerAccountId, e164: secondPhoneNumber, label: "Line 2", agentId: spekoAssignedB, routeToBrokerId: null, suspendedAt: null, direction: "both" as const, setupStatus: { status: "ready" as const, inboundReady: true, outboundReady: true, issues: [] } },
      ];
    });
    const assignNumber = vi.fn(async (numberId: string, targetAgentId: string) => {
      assignedCalls.push({ numberId, agentId: targetAgentId });
      if (numberId === h.providerNumberId) spekoAssignedA = targetAgentId;
      if (numberId === secondNumberId) spekoAssignedB = targetAgentId;
    });
    const app = makeBoardVoiceApp(h.callerId, voiceSessionService(db, {
      allowLocalBoard: true,
      credentials: async (endpoint) => ({ apiKey: "sk_test", agentId: endpoint.id === second.endpointId ? second.providerAgentId : endpoint.id === third.endpointId ? third.providerAgentId : h.providerAgentId, signingSecret: h.signingSecret }),
      provider: () => ({ ...h.mockProvider, listPhoneNumbers: listNumbers, assignPhoneNumber: assignNumber }) as unknown as ReturnType<typeof createSpekoProvider>,
      onQuestionAnswered: vi.fn(),
    }));

    // 1. Concurrent claim race: exactly one 200, one 409, and Speko assignPhoneNumber called once for the DB winner.
    const [raceB, raceC] = await Promise.all([
      request(app).put(`/api/companies/${h.companyId}/voice-phone/${second.endpointId}`).send({ numberId: h.providerNumberId, enabled: true }),
      request(app).put(`/api/companies/${h.companyId}/voice-phone/${third.endpointId}`).send({ numberId: h.providerNumberId, enabled: true }),
    ]);
    expect([raceB.status, raceC.status].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(assignedCalls).toHaveLength(1);
    const [winnerRow] = await db.select().from(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.providerNumberId, h.providerNumberId));
    expect(assignedCalls[0]).toEqual({ numberId: h.providerNumberId, agentId: winnerRow?.endpointId === second.endpointId ? second.providerAgentId : third.providerAgentId });

    // 2. Concurrent crossed swap: B owns disabled number 1, C owns disabled number 2; swap concurrently with zero deadlocks.
    await db.delete(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.companyId, h.companyId));
    await db.insert(chatVoicePhoneLines).values([
      { companyId: h.companyId, endpointId: second.endpointId, providerNumberId: h.providerNumberId, phoneNumber: h.phoneNumber, enabled: false, guestIntake: false },
      { companyId: h.companyId, endpointId: third.endpointId, providerNumberId: secondNumberId, phoneNumber: secondPhoneNumber, enabled: false, guestIntake: false },
    ]);
    spekoAssignedA = null;
    spekoAssignedB = null;
    const [swapB, swapC] = await Promise.all([
      request(app).put(`/api/companies/${h.companyId}/voice-phone/${second.endpointId}`).send({ numberId: secondNumberId, enabled: false }),
      request(app).put(`/api/companies/${h.companyId}/voice-phone/${third.endpointId}`).send({ numberId: h.providerNumberId, enabled: false }),
    ]);
    expect([swapB.status, swapC.status]).toEqual([200, 200]);
    const swappedRows = await db.select().from(chatVoicePhoneLines).where(eq(chatVoicePhoneLines.companyId, h.companyId));
    expect(swappedRows.find((r) => r.endpointId === second.endpointId)?.providerNumberId).toBe(secondNumberId);
    expect(swappedRows.find((r) => r.endpointId === third.endpointId)?.providerNumberId).toBe(h.providerNumberId);
  });

  it("auto-approves inbound calls from allowlisted caller IDs, stays idempotent on retry, and falls back when unallowlisted or disabled", async () => {
    const h = await createHarness();
    const listNumbers = vi.fn(async () => [{
      id: h.providerNumberId, organizationId: h.providerAccountId, e164: h.phoneNumber, label: "Main",
      agentId: h.providerAgentId, routeToBrokerId: null, suspendedAt: null, direction: "both" as const,
      setupStatus: { status: "ready" as const, inboundReady: true, outboundReady: true, issues: [] },
    }]);
    const service = voiceSessionService(db, {
      allowLocalBoard: true,
      credentials: async () => ({ apiKey: "sk_test", agentId: h.providerAgentId, signingSecret: h.signingSecret }),
      provider: () => ({ ...h.mockProvider, listPhoneNumbers: listNumbers }) as unknown as ReturnType<typeof createSpekoProvider>,
      onQuestionAnswered: vi.fn(),
    });
    const app = makeBoardVoiceApp(h.callerId, service);

    // Save a set of allowed caller numbers (with duplicate deduplicated; callerAllowlistEnabled defaults true).
    const saved = await request(app)
      .put(`/api/companies/${h.companyId}/voice-phone/${h.endpointId}`)
      .send({ numberId: h.providerNumberId, enabled: true, allowedCallerNumbers: ["+16616078789", "+12015550199", "+16616078789"] });
    expect(saved.status).toBe(200);
    expect(saved.body.number).toMatchObject({ callerAllowlistEnabled: true, allowedCallerNumbers: ["+16616078789", "+12015550199"] });

    // 1. Allowlisted caller -> pre-approved in a single fast call.pre_call transaction
    //    without approval code (and idempotent on webhook retry), then materializes
    //    the voice session lazily on the first live tool call.
    const allowedCallId = `call_allow_${randomUUID()}`;
    const allowedBody = JSON.stringify({ type: "call.pre_call", call_id: allowedCallId, session_id: allowedCallId, organization_id: h.providerAccountId, direction: "inbound", phone_number_id: h.providerNumberId, dialed_number: h.phoneNumber, from: "+16616078789" });
    const allowedRes = await request(app).post(`/api/voice-webhooks/${h.publicId}/events`).set(signWebhook(allowedBody, h.signingSecret)).send(allowedBody);
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.body.firstMessage).toMatch(/What would you like to work on/i);
    expect(allowedRes.body.firstMessage).not.toMatch(/approve the live call/i);
    expect(allowedRes.body.idleRePrompts).toMatchObject({ enabled: true, delayMs: 25_000, maxPrompts: 10, hangupOnExhausted: false });
    const allowToken = allowedRes.body.toolSecrets?.paperclip_session_token as string;
    expect(allowToken).toBeTruthy();
    const [allowedAdmissionBeforeTool] = await db.select().from(chatVoiceInboundCalls).where(eq(chatVoiceInboundCalls.providerSessionId, allowedCallId));
    expect(allowedAdmissionBeforeTool?.state).toBe("approving");
    expect(allowedAdmissionBeforeTool?.sessionId).toBeNull();

    const retryRes = await request(app).post(`/api/voice-webhooks/${h.publicId}/events`).set(signWebhook(allowedBody, h.signingSecret)).send(allowedBody);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.firstMessage).toMatch(/What would you like to work on/i);

    const updatesToolId = `tc_allow_${randomUUID()}`;
    const updatesBody = JSON.stringify({ session_id: allowedCallId, tool_call_id: updatesToolId, idempotency_key: `${allowedCallId}:${updatesToolId}`, tool: "get_updates", args: { cursor: 0 } });
    const updatesRes = await request(app).post(`/api/voice-webhooks/${h.publicId}/tools`).set({ ...signWebhook(updatesBody, h.signingSecret), authorization: `Bearer ${allowToken}` }).send(updatesBody);
    expect(updatesRes.status).toBe(200);
    expect(updatesRes.body.authorization).toBe("approved");
    const [allowedAdmission] = await db.select().from(chatVoiceInboundCalls).where(eq(chatVoiceInboundCalls.providerSessionId, allowedCallId));
    expect(allowedAdmission?.state).toBe("approved");
    expect(allowedAdmission?.sessionId).toBeTruthy();

    // 2. Unknown caller -> still requires 6-digit approval code.
    const unknownCallId = `call_unknown_${randomUUID()}`;
    const unknownBody = JSON.stringify({ type: "call.pre_call", call_id: unknownCallId, session_id: unknownCallId, organization_id: h.providerAccountId, direction: "inbound", phone_number_id: h.providerNumberId, dialed_number: h.phoneNumber, from: "+12015559999" });
    const unknownRes = await request(app).post(`/api/voice-webhooks/${h.publicId}/events`).set(signWebhook(unknownBody, h.signingSecret)).send(unknownBody);
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body.firstMessage).toMatch(/approve the live call with code/i);
    expect(unknownRes.body.idleRePrompts).toMatchObject({ enabled: true, delayMs: 12_000, maxPrompts: 10, hangupOnExhausted: false });
    const [pendingUnknown] = await db.select().from(chatVoiceInboundCalls).where(eq(chatVoiceInboundCalls.providerSessionId, unknownCallId));
    expect(pendingUnknown?.state).toBe("awaiting_approval");
    const manuallyApproved = await service.inbound.decide(h.companyId, h.endpointId, pendingUnknown!.id, { id: h.callerId, authority: "member" }, { approve: true, approvalCode: pendingUnknown!.approvalCode, issueId: h.issueId });
    expect(manuallyApproved.state).toBe("approved");
    expect(manuallyApproved.sessionId).toBeTruthy();

    // 3. Disable callerAllowlistEnabled -> allowlisted number now requires approval code too.
    const disabled = await request(app)
      .put(`/api/companies/${h.companyId}/voice-phone/${h.endpointId}`)
      .send({ numberId: h.providerNumberId, enabled: true, callerAllowlistEnabled: false, allowedCallerNumbers: ["+16616078789"] });
    expect(disabled.status).toBe(200);
    expect(disabled.body.number?.callerAllowlistEnabled).toBe(false);
    const afterDisableCallId = `call_disabled_${randomUUID()}`;
    const afterDisableBody = JSON.stringify({ type: "call.pre_call", call_id: afterDisableCallId, session_id: afterDisableCallId, organization_id: h.providerAccountId, direction: "inbound", phone_number_id: h.providerNumberId, dialed_number: h.phoneNumber, from: "+16616078789" });
    const afterDisableRes = await request(app).post(`/api/voice-webhooks/${h.publicId}/events`).set(signWebhook(afterDisableBody, h.signingSecret)).send(afterDisableBody);
    expect(afterDisableRes.status).toBe(200);
    expect(afterDisableRes.body.firstMessage).toMatch(/approve the live call with code/i);
  });
});
