import express from "express";
import request from "supertest";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatMessageLinks,
  chatPublications,
  chatVoiceInboundCalls,
  chatVoicePhoneLines,
  chatVoiceSessions,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { voiceSessionRoutes, voiceWebhookRoutes } from "../routes/voice-sessions.js";
import { chatChannelService } from "../services/chat-channels.js";
import { heartbeatService } from "../services/heartbeat.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON } from "../services/heartbeat-run-summary.js";
import { resolveChatRunPresentationAuthorizationReason } from "../services/chat-run-publications.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService, resolveChatOriginPublicationBindings } from "../services/issues.js";
import { awaitingFirstUserInputSql } from "../services/recovery/onboarding-first-task-wait.js";
import { createSpekoProvider } from "../services/voice/speko-provider.js";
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

(support.supported ? describe : describe.skip)("Speko live-call report_progress end-to-end delivery", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let seq = 0;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-speko-live-progress-");
    if (external) await applyPendingMigrations(external);
    db = createDb(external ?? database!.connectionString, { idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function setupActiveInboundCall() {
    const companyId = randomUUID();
    const endpointId = randomUUID();
    const publicId = randomBytes(32).toString("base64url");
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const callerId = randomUUID();
    const signingSecret = makeSigningSecret();
    const providerAgentId = `agent_${randomUUID().slice(0, 8)}`;
    const providerAccountId = `org_${randomUUID().slice(0, 8)}`;
    const currentSeq = ++seq;
    const providerNumberId = `pn_prog_${currentSeq}_${randomUUID().slice(0, 6)}`;
    const phoneNumber = `+1201555${String(2000 + currentSeq).slice(-4)}`;
    const callerPhone = `+1661607${String(8000 + currentSeq).slice(-4)}`;
    const providerSessionId = `call_${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Live Progress Co",
      issuePrefix: `LP${currentSeq.toString(36).padStart(2, "0")}${companyId.slice(0, 4)}`.toUpperCase(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: callerId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Speko Live Agent",
      role: "operator",
      status: "idle",
      adapterType: "paperclip_runner",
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
      name: "Speko Live",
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
      callerAllowlistEnabled: true,
      allowedCallerNumbers: [callerPhone],
      configuredByUserId: callerId,
      configuredByAuthority: "member",
    });

    const mockProvider = {
      createBrowserSession: vi.fn(async () => ({
        sessionId: `sess_${randomUUID()}`,
        transportToken: "tok_prog",
        transportUrl: "wss://speko-prog.invalid",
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
        durationSeconds: 30,
        providerUpdatedAt: new Date(),
      })),
      callDeliveryDiagnostics: vi.fn(async () => null),
      verifyAgent: vi.fn(async () => ({ id: providerAgentId, organizationId: providerAccountId, name: "Speko Live Persona" })),
      listPhoneNumbers: vi.fn(async () => []),
      assignPhoneNumber: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      configureTool: vi.fn(async () => ({ id: "tool_1" })),
      listWebhooks: vi.fn(async () => []),
      configureWebhook: vi.fn(async () => ({ id: "hook_1" })),
      configureVoiceDefaults: vi.fn(async () => undefined),
    } as unknown as ReturnType<typeof createSpekoProvider>;

    const voiceService = voiceSessionService(db, {
      allowLocalBoard: false,
      credentials: async () => ({
        apiKey: "sk_live_prog_test",
        agentId: providerAgentId,
        signingSecret,
      }),
      provider: () => mockProvider,
      onQuestionAnswered: vi.fn(),
    });
    const wakeupCalls: Array<{ agentId: string; opts?: Record<string, unknown> }> = [];
    const chatChannels = chatChannelService(db, {
      allowLocalVoiceBoard: false,
      heartbeat: {
        wakeup: vi.fn(async (targetAgentId: string, opts?: Record<string, unknown>) => {
          wakeupCalls.push({ agentId: targetAgentId, opts });
          return null;
        }),
      },
      publicBaseUrl: "https://paperclip.test",
    });

    const app = express();
    app.use(express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    app.use(voiceWebhookRoutes(db, voiceService));
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = {
        type: "board",
        userId: callerId,
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
      };
      next();
    });
    app.use(voiceSessionRoutes(db, voiceService));
    app.use(errorHandler);

    // 1. Start allowlisted inbound call -> auto-approved, active voice session.
    const preCallBody = JSON.stringify({
      type: "call.pre_call",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: providerAccountId,
      agent_id: providerAgentId,
      direction: "inbound",
      phone_number_id: providerNumberId,
      dialed_number: phoneNumber,
      caller_number: callerPhone,
    });
    const startedRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/events`)
      .set(signWebhook(preCallBody, signingSecret))
      .send(preCallBody);
    expect(startedRes.status).toBe(200);
    const toolToken = startedRes.body?.toolSecrets?.paperclip_session_token as string | undefined;
    expect(toolToken).toBeTruthy();

    // 2. Caller speaks a request -> Speko tool webhook submit_request creates issue + delivery + wakeup.
    const toolCallId = `tc_submit_${randomUUID()}`;
    const submitBody = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: toolCallId,
      idempotency_key: `${providerSessionId}:${toolCallId}`,
      tool: "submit_request",
      args: { text: "Check my open pull requests and give me updates while you work." },
    });
    const submitRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/tools`)
      .set({
        ...signWebhook(submitBody, signingSecret),
        authorization: `Bearer ${toolToken}`,
      })
      .send(submitBody);
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.status).toBe("accepted");

    // Process the staged inbound delivery through the real chat delivery worker.
    await chatChannels.processPendingDeliveries(25, undefined, false);

    const [session] = await db
      .select()
      .from(chatVoiceSessions)
      .where(and(eq(chatVoiceSessions.companyId, companyId), eq(chatVoiceSessions.providerSessionId, providerSessionId)));
    expect(session?.state).toBe("active");
    expect(session?.issueId).toBeTruthy();

    const [delivery] = await db
      .select()
      .from(chatDeliveries)
      .where(and(eq(chatDeliveries.companyId, companyId), eq(chatDeliveries.conversationId, session!.conversationId)));
    expect(delivery?.id).toBeTruthy();

    const [wakeComment] = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, session!.issueId)))
      .orderBy(asc(issueComments.createdAt));
    expect(wakeComment?.id).toBeTruthy();

    // 3. Create the running heartbeat run carrying the exact production contextSnapshot.
    const runId = randomUUID();
    const wakeupContext = (wakeupCalls[0]?.opts?.contextSnapshot as Record<string, unknown> | undefined) ?? {};
    expect(wakeupContext.source).toBe("chat:speko");
    const runContextSnapshot = {
      ...wakeupContext,
      issueId: session!.issueId,
      endpointId,
      wakeCommentId: wakeComment!.id,
      chatDeliveryId: delivery!.id,
    };
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: runContextSnapshot,
      startedAt: new Date(),
    });

    return {
      app,
      companyId,
      endpointId,
      publicId,
      agentId,
      callerId,
      signingSecret,
      providerAgentId,
      providerSessionId,
      sessionId: session!.id,
      issueId: session!.issueId,
      runId,
      mockProvider,
      voiceService,
      chatChannels,
    };
  }

  it("speaks mid-run report_progress updates and the final answer on an active Speko call", async () => {
    const h = await setupActiveInboundCall();
    const issuesSvc = issueService(db);

    // Agent calls report_progress twice while the run is still active.
    const first = await issuesSvc.addComment(
      h.issueId,
      "I am checking your connected repositories now.",
      { agentId: h.agentId, runId: h.runId },
      { authorizationReason: "paperclip_runner_protocol" },
    );
    const second = await issuesSvc.addComment(
      h.issueId,
      "Found two open pull requests, checking their status now.",
      { agentId: h.agentId, runId: h.runId },
      { authorizationReason: "paperclip_runner_protocol" },
    );

    // Run real publication worker + voice reply pusher.
    await h.chatChannels.processPendingPublications();
    await h.voiceService.pushReplies(10, h.companyId, h.endpointId);

    const progressPublications = await db
      .select()
      .from(chatPublications)
      .where(and(eq(chatPublications.companyId, h.companyId), eq(chatPublications.issueId, h.issueId)))
      .orderBy(asc(chatPublications.createdAt));

    expect(progressPublications.map((p) => p.commentId)).toEqual([first.id, second.id]);
    expect(progressPublications.every((p) => p.state === "published")).toBe(true);

    const [sessionAfterProgress] = await db
      .select()
      .from(chatVoiceSessions)
      .where(eq(chatVoiceSessions.id, h.sessionId));
    expect(sessionAfterProgress?.replyCursor).toBe(2);

    expect(h.mockProvider.sendCallMessage).toHaveBeenCalledTimes(2);
    expect(h.mockProvider.sendCallMessage).toHaveBeenNthCalledWith(
      1,
      h.providerSessionId,
      "I am checking your connected repositories now.",
      "respond",
    );
    expect(h.mockProvider.sendCallMessage).toHaveBeenNthCalledWith(
      2,
      h.providerSessionId,
      "Found two open pull requests, checking their status now.",
      "respond",
    );

    // Final run presentation still authorizes and speaks after mid-run report_progress updates.
    const finalReason = await resolveChatRunPresentationAuthorizationReason(db, {
      companyId: h.companyId,
      issueId: h.issueId,
      runId: h.runId,
    });
    expect(finalReason).toBe(CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON);

    await issuesSvc.addComment(
      h.issueId,
      "All done. Both pull requests are green and ready to merge.",
      { agentId: h.agentId, runId: h.runId },
      { authorizationReason: finalReason },
    );
    await h.chatChannels.processPendingPublications();
    await h.voiceService.pushReplies(10, h.companyId, h.endpointId);

    const [sessionAfterFinal] = await db
      .select()
      .from(chatVoiceSessions)
      .where(eq(chatVoiceSessions.id, h.sessionId));
    expect(sessionAfterFinal?.replyCursor).toBe(3);
    expect(h.mockProvider.sendCallMessage).toHaveBeenCalledTimes(3);
    expect(h.mockProvider.sendCallMessage).toHaveBeenNthCalledWith(
      3,
      h.providerSessionId,
      "All done. Both pull requests are green and ready to merge.",
      "respond",
    );
  });

  it("does not speak file-preparation comments during an active Speko call", async () => {
    const h = await setupActiveInboundCall();
    const issuesSvc = issueService(db);

    const prepComment = await issuesSvc.addComment(
      h.issueId,
      "Prepared report.pdf for this response.",
      { agentId: h.agentId, runId: h.runId },
      {
        authorizationReason: "paperclip_runner_protocol",
        metadata: {
          version: 1,
          sections: [],
          attachmentPreparation: { attachmentId: randomUUID() },
        },
      },
    );

    const publications = await db
      .select()
      .from(chatPublications)
      .where(and(eq(chatPublications.companyId, h.companyId), eq(chatPublications.commentId, prepComment.id)));
    expect(publications).toHaveLength(0);
    expect(h.mockProvider.sendCallMessage).not.toHaveBeenCalled();
  });

  it("does not publish report_progress after the Speko call has ended", async () => {
    const h = await setupActiveInboundCall();
    const issuesSvc = issueService(db);

    await db
      .update(chatVoiceSessions)
      .set({ state: "ended", endedAt: new Date(), updatedAt: new Date() })
      .where(eq(chatVoiceSessions.id, h.sessionId));

    const comment = await issuesSvc.addComment(
      h.issueId,
      "Post-hangup internal progress note.",
      { agentId: h.agentId, runId: h.runId },
      { authorizationReason: "paperclip_runner_protocol" },
    );

    const publications = await db
      .select()
      .from(chatPublications)
      .where(and(eq(chatPublications.companyId, h.companyId), eq(chatPublications.commentId, comment.id)));
    expect(publications).toHaveLength(0);
  });

  it("keeps report_progress internal for non-Speko external chat runs (e.g. Slack)", async () => {
    const companyId = randomUUID();
    const endpointId = randomUUID();
    const publicId = randomBytes(32).toString("base64url");
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const issueId = randomUUID();
    const conversationId = randomUUID();
    const principalId = randomUUID();
    const wakeCommentId = randomUUID();
    const runId = randomUUID();
    const currentSeq = ++seq;

    await db.insert(companies).values({
      id: companyId,
      name: "Slack Guard Co",
      issuePrefix: `SG${currentSeq.toString(36).padStart(2, "0")}${companyId.slice(0, 4)}`.toUpperCase(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Slack Agent",
      role: "operator",
      status: "idle",
      adapterType: "paperclip_runner",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Slack request",
      assigneeAgentId: agentId,
      status: "in_progress",
    });
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:slack:${endpointId}`,
      name: "Slack",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack Guard",
      uid: endpointId,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      config: { provider: "slack" },
      status: "active",
      enabled: true,
    });
    const slackAccountId = `T_${randomUUID().slice(0, 8)}`;
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "slack",
      providerAccountId: slackAccountId,
      publicId,
      assignedAgentId: agentId,
      status: "active",
      setup: { step: "complete", runtimeGeneration: 1 } as InternalSetupState,
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: slackAccountId,
      externalId: "U_SLACK_1",
      displayName: "Slack User",
    });
    await db.insert(chatConversations).values({
      id: conversationId,
      companyId,
      endpointId,
      externalConversationId: "C_1:1700000000.000100",
      externalThreadId: "C_1:1700000000.000100",
      externalLabel: "Slack thread",
      issueId,
      state: "active",
    });
    await db.insert(issueComments).values({
      id: wakeCommentId,
      companyId,
      issueId,
      body: "Check my PRs in Slack",
    });
    const slackDeliveryId = randomUUID();
    await db.insert(chatDeliveries).values({
      id: slackDeliveryId,
      companyId,
      endpointId,
      conversationId,
      principalId,
      providerEventId: `evt_${randomUUID()}`,
      deduplicationKey: `dedup_${randomUUID()}`,
      eventKind: "message",
      normalizedEvent: { kind: "message", text: "Check my PRs in Slack" },
      state: "processed",
    });
    await db.insert(chatMessageLinks).values({
      companyId,
      endpointId,
      conversationId,
      commentId: wakeCommentId,
      providerMessageId: "1700000000.000100",
      direction: "inbound",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: {
        source: "chat:slack",
        issueId,
        endpointId,
        wakeCommentId,
        chatDeliveryId: slackDeliveryId,
      },
      startedAt: new Date(),
    });

    // Prove the Slack run has a valid origin binding so we know chatFinalOwnsProviderReply blocked it.
    const slackBindings = await resolveChatOriginPublicationBindings(db, companyId, issueId, runId);
    expect(slackBindings).toHaveLength(1);

    const comment = await issueService(db).addComment(
      issueId,
      "Mid-run internal Slack progress note.",
      { agentId, runId },
      { authorizationReason: "paperclip_runner_protocol" },
    );

    const publications = await db
      .select()
      .from(chatPublications)
      .where(and(eq(chatPublications.companyId, companyId), eq(chatPublications.commentId, comment.id)));
    expect(publications).toHaveLength(0);
  });

  it("does not prematurely dispatch a voice conversation issue before the caller speaks", async () => {
    const companyId = randomUUID();
    const endpointId = randomUUID();
    const publicId = randomBytes(32).toString("base64url");
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const callerId = randomUUID();
    const signingSecret = makeSigningSecret();
    const providerAgentId = `agent_${randomUUID().slice(0, 8)}`;
    const providerAccountId = `org_${randomUUID().slice(0, 8)}`;
    const currentSeq = ++seq;
    const providerNumberId = `pn_idle_${currentSeq}_${randomUUID().slice(0, 6)}`;
    const phoneNumber = `+1201555${String(3000 + currentSeq).slice(-4)}`;
    const callerPhone = `+1661607${String(9000 + currentSeq).slice(-4)}`;
    const providerSessionId = `call_${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Voice Wait Co",
      issuePrefix: `VW${currentSeq.toString(36).padStart(2, "0")}${companyId.slice(0, 4)}`.toUpperCase(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: callerId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Speko Idle Agent",
      role: "operator",
      status: "idle",
      adapterType: "paperclip_runner",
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
      name: "Speko Wait",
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
      callerAllowlistEnabled: true,
      allowedCallerNumbers: [callerPhone],
      configuredByUserId: callerId,
      configuredByAuthority: "member",
    });

    const voiceService = voiceSessionService(db, {
      allowLocalBoard: false,
      credentials: async () => ({
        apiKey: "sk_wait_test",
        agentId: providerAgentId,
        signingSecret,
      }),
      provider: () => ({
        sendCallMessage: vi.fn(async () => ({ messageId: `msg_${randomUUID()}` })),
      }) as unknown as ReturnType<typeof createSpekoProvider>,
      onQuestionAnswered: vi.fn(),
    });

    const app = express();
    app.use(express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    app.use(voiceWebhookRoutes(db, voiceService));
    app.use(errorHandler);

    // 1. Inbound allowlisted call connects -> creates "Voice conversation" issue (status: "todo"),
    //    but the caller has NOT spoken or called submit_request yet.
    const preCallBody = JSON.stringify({
      type: "call.pre_call",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: providerAccountId,
      agent_id: providerAgentId,
      direction: "inbound",
      phone_number_id: providerNumberId,
      dialed_number: phoneNumber,
      caller_number: callerPhone,
    });
    const startedRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/events`)
      .set(signWebhook(preCallBody, signingSecret))
      .send(preCallBody);
    expect(startedRes.status).toBe(200);
    const waitToken = startedRes.body?.toolSecrets?.paperclip_session_token as string;
    expect(waitToken).toBeTruthy();

    // Materialize the voice session via get_updates (before caller speaks submit_request).
    const checkToolId = `tc_wait_${randomUUID()}`;
    const checkBody = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: checkToolId,
      idempotency_key: `${providerSessionId}:${checkToolId}`,
      tool: "get_updates",
      args: { cursor: 0 },
    });
    const checkRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/tools`)
      .set({ ...signWebhook(checkBody, signingSecret), authorization: `Bearer ${waitToken}` })
      .send(checkBody);
    expect(checkRes.status).toBe(200);

    const [session] = await db
      .select()
      .from(chatVoiceSessions)
      .where(and(eq(chatVoiceSessions.companyId, companyId), eq(chatVoiceSessions.providerSessionId, providerSessionId)));
    expect(session?.issueId).toBeTruthy();

    // 2. Recovery liveness sweep runs BEFORE submit_request arrives.
    //    It must NOT dispatch an empty issue_assigned run that would steal the
    //    conversation, drop chat:speko publication origin, and queue the caller's first turn.
    //    Also verify awaitingFirstUserInputSql stays company-scoped inside Drizzle and().
    const crossCompanyMatches = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, randomUUID()),
          awaitingFirstUserInputSql(issues.companyId, issues.id, issues.originKind),
        ),
      );
    expect(crossCompanyMatches).toHaveLength(0);

    const heartbeat = heartbeatService(db);
    const sweepBeforeSpeech = await heartbeat.reconcileStrandedAssignedIssues();
    expect(sweepBeforeSpeech.issueIds).not.toContain(session!.issueId);

    const runsBeforeSpeech = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    expect(runsBeforeSpeech).toHaveLength(0);

    // 3. Guest-intake voice tasks (whose spoken request lands as a system comment)
    //    must NOT be exempted from recovery.
    await db
      .update(chatVoiceSessions)
      .set({ callerAuthority: "guest_intake" })
      .where(eq(chatVoiceSessions.id, session!.id));
    const sweepForGuest = await heartbeat.reconcileStrandedAssignedIssues();
    expect(sweepForGuest.issueIds).toContain(session!.issueId);
    const guestRuns = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
    for (const run of guestRuns) {
      await heartbeat.cancelRun(run.id).catch(() => {});
    }
  });

  it("bounds first allowlisted tool call under membership lock contention and returns approvalCode on revoked-caller fallback", async () => {
    const companyId = randomUUID();
    const endpointId = randomUUID();
    const publicId = randomBytes(32).toString("base64url");
    const agentId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const callerId = randomUUID();
    const signingSecret = makeSigningSecret();
    const providerAgentId = `agent_${randomUUID().slice(0, 8)}`;
    const providerAccountId = `org_${randomUUID().slice(0, 8)}`;
    const currentSeq = ++seq;
    const providerNumberId = `pn_lock_${currentSeq}_${randomUUID().slice(0, 6)}`;
    const phoneNumber = `+1201555${String(4000 + currentSeq).slice(-4)}`;
    const callerPhone = `+1661607${String(7000 + currentSeq).slice(-4)}`;
    const providerSessionId = `call_${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Allowlist Lock Co",
      issuePrefix: `AL${currentSeq.toString(36).padStart(2, "0")}${companyId.slice(0, 4)}`.toUpperCase(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: callerId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Speko Lock Agent",
      role: "operator",
      status: "idle",
      adapterType: "paperclip_runner",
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
      name: "Speko Lock",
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
      callerAllowlistEnabled: true,
      allowedCallerNumbers: [callerPhone],
      configuredByUserId: callerId,
      configuredByAuthority: "member",
    });

    const voiceService = voiceSessionService(db, {
      allowLocalBoard: false,
      credentials: async () => ({
        apiKey: "sk_lock_test",
        agentId: providerAgentId,
        signingSecret,
      }),
      provider: () => ({
        sendCallMessage: vi.fn(async () => ({ messageId: `msg_${randomUUID()}` })),
      }) as unknown as ReturnType<typeof createSpekoProvider>,
      onQuestionAnswered: vi.fn(),
    });
    const app = express();
    app.use(express.json({
      limit: "256kb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }));
    app.use(voiceWebhookRoutes(db, voiceService));
    app.use(errorHandler);

    const preCallBody = JSON.stringify({
      type: "call.pre_call",
      call_id: providerSessionId,
      session_id: providerSessionId,
      organization_id: providerAccountId,
      agent_id: providerAgentId,
      direction: "inbound",
      phone_number_id: providerNumberId,
      dialed_number: phoneNumber,
      caller_number: callerPhone,
    });
    const preCallRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/events`)
      .set(signWebhook(preCallBody, signingSecret))
      .send(preCallBody);
    expect(preCallRes.status).toBe(200);
    const toolToken = preCallRes.body?.toolSecrets?.paperclip_session_token as string;
    expect(toolToken).toBeTruthy();

    // 1. Hold an exclusive lock on the caller's membership row while the first
    //    allowlisted tool call attempts to reserve the session -> must fail fast
    //    with 503 inside the 500ms lock_timeout and keep admission in "approving".
    let notifyLockHeld!: () => void;
    const lockHeld = new Promise<void>((r) => { notifyLockHeld = r; });
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((r) => { releaseLock = r; });
    const lockTx = db.transaction(async (tx) => {
      await tx
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, callerId)))
        .for("update");
      notifyLockHeld();
      await lockGate;
    });
    await lockHeld;

    const busyToolId = `tc_busy_${randomUUID()}`;
    const busyBody = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: busyToolId,
      idempotency_key: `${providerSessionId}:${busyToolId}`,
      tool: "submit_request",
      args: { text: "Check status while membership row is locked" },
    });
    const busyRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/tools`)
      .set({ ...signWebhook(busyBody, signingSecret), authorization: `Bearer ${toolToken}` })
      .send(busyBody);
    releaseLock();
    await lockTx;

    expect(busyRes.status).toBe(503);
    const [admissionAfterLock] = await db
      .select()
      .from(chatVoiceInboundCalls)
      .where(eq(chatVoiceInboundCalls.providerSessionId, providerSessionId));
    expect(admissionAfterLock?.state).toBe("approving");

    // 2. Revoke caller membership before the next tool call -> falls back to
    //    awaiting_approval and returns the approvalCode + instructions for the phone agent.
    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, callerId)));

    const revokedToolId = `tc_revoked_${randomUUID()}`;
    const revokedBody = JSON.stringify({
      session_id: providerSessionId,
      tool_call_id: revokedToolId,
      idempotency_key: `${providerSessionId}:${revokedToolId}`,
      tool: "submit_request",
      args: { text: "Request after membership suspended" },
    });
    const revokedRes = await request(app)
      .post(`/api/voice-webhooks/${publicId}/tools`)
      .set({ ...signWebhook(revokedBody, signingSecret), authorization: `Bearer ${toolToken}` })
      .send(revokedBody);
    expect(revokedRes.status).toBe(200);
    expect(revokedRes.body).toMatchObject({
      authorization: "awaiting_approval",
      requestAccepted: false,
      approvalCode: admissionAfterLock!.approvalCode,
    });
    expect(revokedRes.body.message).toContain(admissionAfterLock!.approvalCode.split("").join(" "));
  });
});
