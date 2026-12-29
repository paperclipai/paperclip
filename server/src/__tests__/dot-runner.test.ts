import { applyPendingMigrations } from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createGrokRoutineDispatcher } from "../services/grok-bot/dispatcher.js";
import { grokRoutineService } from "../services/grok-bot/routine.js";
import { assertNoExternalOverlap, withExternalAdmissionGuard } from "../modules/external-agents/admission.js";
import { accessService } from "../services/access.js";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createPublicMcpTransfers } from "../services/public-mcp/file-transfers.js";
import { externalObjectService } from "../services/external-objects.js";
import { issueService } from "../services/issues.js";
import { issueReferenceService } from "../services/issue-references.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { connect, type Socket } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, aroundEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { assets, budgetPolicies, costEvents, grokBotRoutines, grokBotDispatches, agents, authUsers, companies, companyMemberships, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments, dotRunnerOperations,
  heartbeatRunEvents, heartbeatRuns, mcpOauthGrants, mcpOauthTokens, issueAttachments, activityLog, agentWakeupRequests, issueComments, issueRecoveryActions, issues, nativeRunResults, nativeRunFinalizations, completionContracts, mcpEventDeliveries, mcpEventSubscriptions, workspaceOperations, workAssessments, statusDecisions, issueThreadInteractions } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createPublicMcpOAuth, DEVICE_GRANT, type McpPrincipal } from "../services/public-mcp/oauth.js";
import { createPublicMcpExecutor } from "../services/public-mcp/capabilities.js";
import { publicMcpIngressRoutes, publicMcpManagementRoutes } from "../routes/public-mcp.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import type { EventFetch } from "../services/public-mcp/event-webhooks.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { canonicalNativeRuntimeContextDigest, type StrictCompletionContractInput } from "../vendor/paperclip-runner/index.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "../services/dot-runner-broker.js";
import { grokIntakeOfferSignals } from "../modules/external-agents/grok-intake-offer-wait.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { prepareNativeHeartbeatRun } from "../services/native-runtime/prepare-native-run.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { executePaperclipNativeSession } from "../services/native-runtime/native-session-executor.js";
import { getAssignedMcpGateway, registerAssignedMcpGateway } from "../services/native-runtime/assigned-mcp-tools.js";
import { createToolGatewayService, type ToolGatewayService } from "../services/tool-gateway.js";
import { documentService } from "../services/documents.js";
import { setupRunnerPrpWebSocketServer } from "../realtime/runner-prp-ws.js";
import { resolveLocalRuntimeApiUrl } from "../runtime-api.js";
import { explicitlyRequestsFileOutput } from "../services/native-runtime/native-deliverable-feedback.js";
import { finalizeNativeRun } from "../services/native-runtime/native-run-finalizer.js";
import { deliverConversationComments } from "../services/agent-conversations.js";
import { readGrokOutboxCarryover } from "../services/grok-bot/outbox.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { resolveHeartbeatNativeRuntimeMode, resolveNativeRuntimeMode } from "../services/native-runtime/runtime-mode.js";
import { heartbeatService } from "../services/heartbeat.js";
import { coordinationRoutes } from "../routes/coordination.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { consumeDotHistoryReceipt, publishActiveDotComment } from "../services/dot-assignment-follow-up.js";
import * as dotFeedback from "../services/dot-assignment-follow-up.js";
import { createQueuedCommentQueue } from "../modules/wake-queue/index.js";
import { createPostgresWakeQueueAdapter } from "../modules/wake-queue/adapters/postgres.js";
import { createReleaseIssueExecution } from "../modules/wake-queue/application/use-cases.js";
import { classifyAdapterFailureForRecovery, classifyContinuationFailure } from "../services/recovery/service.js";
import { continuesAutomatically } from "../services/continuation-cause.js";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";
import { meterDatabaseStatements, type MeteredStatement } from "./helpers/database-statement-meter.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_DOT_RUNNER_TEST_DATABASE_URL");
type DotBroker = ReturnType<typeof dotRunnerBroker>;

function startRunnerTestServer(handler?: RequestListener) {
  const server = createServer(handler);
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  setupRunnerPrpWebSocketServer(server);
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    await listening.catch(() => {});
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  })();
  return { server, listening, close };
}

function uploadGrantUrl(grant: { url: string } | { attachment: unknown }) {
  if (!("url" in grant)) throw new Error("Expected an upload grant");
  return new URL(grant.url);
}

describe("durable Dot Runner integration", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let root: string;
  beforeAll(async () => {
    const runnerRoot = fileURLToPath(new URL("../../../packages/paperclip-runner/", import.meta.url));
    execFileSync("cargo", ["build", "--release", "--locked", "--manifest-path", join(runnerRoot, "runner/Cargo.toml"), "-p", "paperclip-runner-core", "--bin", "paperclip-runnerd"], { cwd: runnerRoot, stdio: "inherit", timeout: 300000 });
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else temporary = await startEmbeddedPostgresTestDatabase("paperclip-dot-runner-");
    db = createDb(externalUrl ?? temporary.connectionString);
    root = await mkdtemp(join(tmpdir(), "paperclip-dot-state-"));
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    vi.stubEnv("PAPERCLIP_RUNNER_BINARY", join(runnerRoot, "runner/target/release", process.platform === "win32" ? "paperclip-runnerd.exe" : "paperclip-runnerd"));
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "runner-state"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true, enableNativeRunner: false });
  }, 360000);
  aroundEach(async runTest => {
    try {
      await runTest();
    } finally {
      dotRunnerBroker(db, { heartbeat: heartbeatService(db) });
      await instanceSettingsService(db).updateExperimental({ enableGrokBot: false, enableClaudeDuet: false, enableNativeRunner: false });
    }
  });
  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
      await temporary?.cleanup();
    } finally {
      try {
        if (root) await rm(root, { recursive: true, force: true });
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it("releases a runtime listener with an open upgraded socket before the next test", async () => {
    const listener = startRunnerTestServer();
    onTestFinished(listener.close);
    listener.server.on("upgrade", (_request, socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n");
    });
    await listener.listening;
    const origin = new URL(resolveLocalRuntimeApiUrl());
    const socket = connect(Number(origin.port), origin.hostname);
    try {
      await once(socket, "connect");
      socket.write("GET /fixture HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n");
      const [response] = await once(socket, "data");
      expect(String(response)).toContain("101 Switching Protocols");
      const disconnected = once(socket, "close");
      await listener.close();
      await disconnected;
      expect(() => resolveLocalRuntimeApiUrl()).toThrow("local_runtime_api_listener_unavailable");
    } finally {
      socket.destroy();
    }
  });

  it("requires each persisted prerequisite for pairing and new work without relying on the retired environment flag", async () => {
    const settings = instanceSettingsService(db);
    const broker = dotRunnerBroker(db);
    for (const key of ["enableOpenAiDot"] as const) {
      await settings.updateExperimental({ [key]: false });
      try {
        vi.stubEnv("PAPERCLIP_ENABLE_OPENAI_DOT", "1");
        expect(await broker.enabled()).toBe(false);
        await expect(broker.createPairing({ companyId: randomUUID(), agentId: randomUUID(), operatorId: randomUUID() })).rejects.toThrow("experimental settings");
      } finally { await settings.updateExperimental({ [key]: true }); }
    }
    vi.stubEnv("PAPERCLIP_ENABLE_OPENAI_DOT", "0");
    expect(await broker.enabled()).toBe(true);
  });

  it("gates fresh Dot runtime selection while preserving the existing run recovery path", () => {
    const input = {
      enabled: true,
      runtimeConfig: {},
      adapterConfig: { provider: "openai_dot", dotBindingId: randomUUID(), allowUnmeteredProvider: true },
      agent: { status: "active", adapterType: "paperclip_runner" },
      issue: { id: randomUUID(), workMode: "standard" },
      target: { kind: "local" },
      workspaceId: null,
    };
    expect(() => resolveNativeRuntimeMode(input)).toThrow("experimental settings");
    expect(resolveNativeRuntimeMode({ ...input, enabled: false, dotEnabled: true })).toMatchObject({ kind: "native", profile: { backend: "openai_dot_mcp" } });
    expect(() => resolveNativeRuntimeMode({ ...input, enabled: false, dotEnabled: true,
      adapterConfig: { provider: "acpx", acpxAgent: "codex", model: "gpt-5.6-sol" },
    })).toThrow("Paperclip Runner is experimental and disabled");
    expect(resolveHeartbeatNativeRuntimeMode({ ...input, enabled: false, dotEnabled: false,
      persisted: { runtimeMode: "native", runtimeModeReason: null, runtimeModeResolvedAt: new Date(), driverKind: "openai_dot_mcp" },
    })).toMatchObject({ kind: "native", profile: { backend: "openai_dot_mcp" } });
  });

  function removeDotFixtureSubscriptions(principal: McpPrincipal, bindingId: string) {
    return db.delete(mcpEventSubscriptions).where(and(
      eq(mcpEventSubscriptions.companyId, principal.grant.companyId),
      eq(mcpEventSubscriptions.grantId, principal.grant.id),
      eq(mcpEventSubscriptions.bindingId, bindingId),
      eq(mcpEventSubscriptions.name, "paperclip.dot.mailbox_updated"),
    ));
  }

  async function fixture(options: { cloudOrigin?: string; provider?: "openai_dot" | "grok_bot" | "claude_duet"; now?: () => number } = {}, database = db) {
    const db = database;
    const provider = options.provider ?? "openai_dot";
    let fixtureFinished = false;
    let closeDotEvents: (() => Promise<void>) | undefined;
    if (provider === "openai_dot") {
      onTestFinished(async () => {
        fixtureFinished = true;
        await closeDotEvents?.();
      });
    }
    if (provider === "grok_bot") await instanceSettingsService(db).updateExperimental({ enableGrokBot: true, enableNativeRunner: true });
    if (provider === "claude_duet") await instanceSettingsService(db).updateExperimental({ enableClaudeDuet: true, enableNativeRunner: true });
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Dot operator", email: userId + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "Dot test", issuePrefix: uniqueIssuePrefix("DT") }).returning();
    await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    await accessService(db).setPrincipalPermission(company!.id, "user", userId, "agents:create", true, userId);
    if (provider === "claude_duet") await accessService(db).setPrincipalPermission(company!.id, "user", userId, "agents:configure", true, userId);
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: provider === "claude_duet" ? "Leo" : provider === "grok_bot" ? "Grok Bot" : "Dot", adapterType: "paperclip_runner", status: "active", adapterConfig: { provider, allowUnmeteredProvider: true } }).returning();
    const config = { origin: "https://paperclip.example", resource: "https://paperclip.example/mcp/runner" };
    const oauth = createPublicMcpOAuth(db, config);
    const callback = provider === "claude_duet" ? "https://claude.ai/api/mcp/auth_callback" : "https://chatgpt.com/connector_platform/oauth/callback";
    const client = await oauth.register({ client_name: "Dedicated agent", redirect_uris: [callback] }, randomUUID());
    const verifier = randomBytes(32).toString("base64url");
    const input = { client_id: client.client_id, redirect_uri: callback, response_type: "code", resource: config.resource,
      scope: "paperclip:agent offline_access", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
    const requestId = (await oauth.authorize(input)).split("/").at(-1)!;
    const broker = dotRunnerBroker(db);
    const pairing = await broker.createPairing({ companyId: company!.id, agentId: agent!.id, operatorId: userId, provider });
    const consent = provider === "claude_duet" ? await oauth.consentDotPairing(requestId, pairing.pairingCode)
      : await oauth.consent(requestId, { type: "board", source: "session", userId }, { decision: "approve", companyId: company!.id, allowWrites: false });
    const tokens = await oauth.token({ grant_type: "authorization_code", client_id: client.client_id, redirect_uri: input.redirect_uri,
      resource: config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: verifier });
    if (provider !== "claude_duet") {
      const unpaired = await oauth.authenticate(tokens.access_token);
      expect(unpaired.actor.type).toBe("none");
      await broker.pair(unpaired, pairing.pairingCode);
      expect((await db.select().from(agents).where(eq(agents.id, agent!.id)))[0]!.adapterConfig[provider === "grok_bot" ? "externalBindingId" : "dotBindingId"]).toBe(pairing.bindingId);
      await expect(broker.pair(unpaired, pairing.pairingCode)).rejects.toThrow();
    }
    const principal = await oauth.authenticate(tokens.access_token);
    expect(principal.actor).toMatchObject({ type: "agent", agentId: agent!.id, companyId: company!.id });
    const personal = createPublicMcpOAuth(db, { ...config, resource: config.origin + "/mcp/paperclip" });
    await expect(personal.authenticate(tokens.access_token)).rejects.toThrow();
    const secret = "whsec_" + randomBytes(32).toString("base64");
    const received: Array<Record<string, any>> = [];
    let verifications = 0;
    const fetcher: EventFetch = async (_url, init) => {
      const headers = new Headers(init.headers); const bytes = String(init.body); const body = JSON.parse(bytes);
      const signature = "v1," + createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
        .update(`${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${bytes}`).digest("base64");
      expect(headers.get("webhook-signature")).toContain(signature);
      if (body.type === "verification") { verifications++; return Response.json({ challenge: body.challenge }); }
      received.push(body); return new Response(null, { status: 204 });
    };
    const events = createPublicMcpEvents(db, oauth, async () => { throw new Error("personal API dispatch forbidden"); }, { enableDotRunner: true, fetch: fetcher, ...options });
    const subscription = { name: "paperclip.dot.mailbox_updated", arguments: { companyId: company!.id, bindingId: pairing.bindingId }, delivery: { mode: "webhook", url: "https://example.com/dot-hook", secret } };
    const tickDotEvents = () => events.tick({ after: null, ids: [`binding:${pairing.bindingId}`] });
    if (provider === "claude_duet") {
      await createDotRunnerMcpTools(db).callTool(principal, "paperclip_duet_connect", { companyId: company!.id, agentId: agent!.id });
      const snapshot = await broker.snapshot(company!.id, agent!.id, pairing.bindingId, provider);
      const [fresh] = await db.select().from(agents).where(eq(agents.id, agent!.id));
      return { db, company: company!, agent: fresh!, userId, broker, principal, oauth, events, subscription, received, snapshot, tokens, client, tickDotEvents, verifications: () => verifications };
    }
    if (provider === "grok_bot") {
      const routines = grokRoutineService(db, async () => ({ delivery: "accepted", httpStatus: 200 }));
      await routines.configure({ companyId: company!.id, agentId: agent!.id, bindingId: pairing.bindingId, operatorId: userId,
        expectedRevision: 0, botName: "Synthetic Grok", webhookUrl: "https://bot.example.test/routine", webhookKey: "synthetic-key" });
      const wake = await routines.reserve({ companyId: company!.id, agentId: agent!.id, bindingId: pairing.bindingId, sourceEventId: randomUUID(), kind: "verify" });
      await routines.send(company!.id, agent!.id, wake.id);
      await routines.acknowledge(principal, { correlationId: wake.id, bindingId: wake.bindingId, bindingGeneration: wake.bindingGeneration, challenge: String(wake.payload.challenge) });
      const snapshot = await broker.snapshot(company!.id, agent!.id, pairing.bindingId);
      const [fresh] = await db.select().from(agents).where(eq(agents.id, agent!.id));
      return { db, company: company!, agent: fresh!, userId, broker, principal, oauth, events, subscription, received, snapshot, tokens, client, tickDotEvents, verifications: () => verifications };
    }
    if (fixtureFinished) throw new Error("Dot fixture closed before event subscription");
    const subscribing = events.subscribe(principal, subscription);
    closeDotEvents = async () => {
      try {
        await subscribing.catch(() => {});
        await events.stop();
      } finally {
        await removeDotFixtureSubscriptions(principal, pairing.bindingId);
      }
    };
    const { id: subscriptionId } = await subscribing;
    await tickDotEvents();
    if (fixtureFinished) throw new Error("Dot fixture closed before readiness delivery");
    if (!received.length) throw new Error("Dot readiness delivery missing: " + JSON.stringify(await db.select({
      outcome: mcpEventDeliveries.outcome, event: mcpEventDeliveries.event,
    }).from(mcpEventDeliveries).where(eq(mcpEventDeliveries.subscriptionId, subscriptionId))));
    expect(received.at(-1)?.data.kind).toBe("readiness_challenge");
    expect(received.at(-1)?.data).not.toHaveProperty("challenge");
    const challenge = (await broker.mailbox(principal)).items.find(i => i.kind === "readiness_challenge")!;
    await broker.confirmChallenge(principal, String(challenge.references.challenge));
    const snapshot = await broker.snapshot(company!.id, agent!.id, pairing.bindingId);
    await db.update(agents).set({ adapterConfig: { provider: "openai_dot", dotBindingId: pairing.bindingId, allowUnmeteredProvider: true, lifecycleMode: "per_turn" } }).where(eq(agents.id, agent!.id));
    return { db, company: company!, agent: agent!, userId, broker, principal, oauth, events, subscription, received, snapshot, tokens, client, tickDotEvents, verifications: () => verifications };
  }

  it("keeps scoped Dot events on tenant OAuth when the Cloud personal broker is configured", async () => {
    const f = await fixture({ cloudOrigin: "https://cloud-broker.example" });
    expect(f.verifications()).toBe(1);
    expect(f.received.at(-1)?.data.kind).toBe("readiness_challenge");
    await f.broker.revoke(f.company.id, f.agent.id, f.userId);
    await expect(f.events.subscribe(f.principal, f.subscription)).rejects.toThrow();
  }, 30000);

  it("delivers a Dot readiness challenge past the first page of other subscriptions", async () => {
    const other = await fixture();
    const [subscription] = await db.select().from(mcpEventSubscriptions).where(and(
      eq(mcpEventSubscriptions.companyId, other.company.id),
      eq(mcpEventSubscriptions.bindingId, other.snapshot.bindingId)));
    await db.insert(mcpEventSubscriptions).values(Array.from({ length: 20 }, () => ({
      ...subscription!, id: `000-${randomUUID()}`,
    })));
    const target = await fixture();
    expect(target.received).toHaveLength(1);
    expect(target.received[0]?.data).toMatchObject({ kind: "readiness_challenge", bindingId: target.snapshot.bindingId });
  }, 30_000);

  async function offeredWork(f: Awaited<ReturnType<typeof fixture>>, includeMailboxItem = true) {
    const { db } = f;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
      status: "queued", invocationSource: "assignment", triggerDetail: "system" }).returning();
    const [assignment] = await db.insert(dotRunnerAssignments).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, runId: run!.id, agentId: f.agent.id, normalizedSessionId: randomUUID(),
      turnId: randomUUID(), controllerGeneration: 1, catalogDigest: "test", status: "offered", projection: {},
      acceptBy: new Date(Date.now() + 10 * 60_000), expiresAt: new Date(Date.now() + 2 * 60 * 60_000) }).returning();
    if (includeMailboxItem) await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment!.id, kind: "assignment", sourceEventId: randomUUID(),
      references: { assignmentId: assignment!.id, runId: run!.id, revision: 1 } });
    return { run: run!, assignment: assignment! };
  }

  it("anchors Grok assignment inbox checks at the first correction without advancing the binding-wide cursor", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const old = await offeredWork(f);
    await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, old.assignment.id));
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: old.assignment.id, kind: "authority_revoked",
      sourceEventId: `old-fence-${randomUUID()}`, references: { assignmentId: old.assignment.id } });
    for (let batch = 0; batch < 10; batch += 1) {
      await db.insert(dotMailboxItems).values(Array.from({ length: 1_000 }, (_, index) => ({
        companyId: f.company.id,
        bindingId: f.snapshot.bindingId,
        bindingGeneration: f.snapshot.bindingGeneration,
        assignmentId: old.assignment.id,
        kind: "operation_result" as const,
        sourceEventId: `old-mail-${batch * 1_000 + index}-${randomUUID()}`,
        references: { requestId: randomUUID() },
      })));
    }
    const { run, assignment } = await offeredWork(f, false);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Current anchored task",
      assigneeAgentId: f.agent.id, executionRunId: run.id, status: "in_progress" }).returning({ id: issues.id });
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issue!.id,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: issue!.id,
      phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    const earlyCorrectionId = randomUUID();
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment.id, kind: "follow_up",
      sourceEventId: `early-correction-${earlyCorrectionId}`, references: { assignmentId: assignment.id, commentId: earlyCorrectionId } });
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment.id, kind: "assignment",
      sourceEventId: randomUUID(), references: { assignmentId: assignment.id, runId: run.id, revision: 1 } });
    const [assignmentItem] = await db.select().from(dotMailboxItems).where(and(
      eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "assignment")));
    const [earlyCorrection] = await db.select().from(dotMailboxItems).where(and(
      eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "follow_up"),
      eq(dotMailboxItems.sourceEventId, `early-correction-${earlyCorrectionId}`)));
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: null, kind: "readiness_challenge",
      sourceEventId: `interleaved-mail-${randomUUID()}`, references: { challenge: "opaque" } });
    const correctionId = randomUUID();
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment.id, kind: "follow_up",
      sourceEventId: `current-correction-${correctionId}`, references: { assignmentId: assignment.id, commentId: correctionId } });

    await db.execute(sql`ANALYZE dot_mailbox_items`);
    const anchorPlan = await db.execute(sql`EXPLAIN (FORMAT JSON)
      SELECT id FROM dot_mailbox_items
      WHERE company_id = ${f.company.id}::uuid AND binding_id = ${f.snapshot.bindingId}::uuid
        AND binding_generation = ${f.snapshot.bindingGeneration} AND assignment_id = ${assignment.id}::uuid
      ORDER BY id ASC LIMIT 1`);
    expect(JSON.stringify(anchorPlan)).toContain("dot_mailbox_assignment_cursor_idx");

    const work = await f.broker.read(f.principal, assignment.id) as Awaited<ReturnType<typeof f.broker.read>> & {
      assignmentInboxAfter?: number;
    };
    expect(work.assignmentInboxAfter).toBe(earlyCorrection!.id - 1);
    const scopedCheck = await f.broker.mailbox(f.principal, work.assignmentInboxAfter);
    expect(scopedCheck.items.map(item => item.id)).toEqual(expect.arrayContaining([assignmentItem!.id]));
    expect(scopedCheck.items).toContainEqual(expect.objectContaining({ assignmentId: assignment.id, kind: "follow_up" }));
    expect(scopedCheck.items).toContainEqual(expect.objectContaining({ assignmentId: null, kind: "readiness_challenge" }));
    expect(scopedCheck.items).toHaveLength(4);
    expect(work.assignmentInstructions).toContain("keep your binding-wide cursor separate");

    const dispatcher = grokRoutineService(db, async () => ({ delivery: "accepted" as const, httpStatus: 200 }));
    const wake = await dispatcher.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.snapshot.bindingId,
      sourceEventId: randomUUID(), kind: "mailbox_updated", assignmentId: assignment.id });
    await dispatcher.send(f.company.id, f.agent.id, wake.id);
    const inlineAck = await grokTestClient(f)("paperclip_grok_ack_wake", {
      bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration,
      correlationId: wake.id, includeAssignment: true,
    });
    expect(inlineAck.assignment).toMatchObject({ assignmentId: assignment.id,
      assignmentInboxAfter: earlyCorrection!.id - 1 });

    await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
    await expect(f.broker.read(f.principal, assignment.id)).resolves.toMatchObject({
      status: "accepted", assignmentInboxAfter: earlyCorrection!.id - 1,
    });

    // The hint is a separate starting point for this assignment. The normal
    // binding-wide cursor still exposes the older references, including fences.
    const globalPage = await f.broker.mailbox(f.principal, 0);
    expect(globalPage.items).toHaveLength(50);
    expect(globalPage.items.some(item => item.kind === "authority_revoked")).toBe(true);
    await db.delete(dotMailboxItems).where(eq(dotMailboxItems.assignmentId, assignment.id));
    const withoutAnchor = await f.broker.read(f.principal, assignment.id);
    expect(withoutAnchor).not.toHaveProperty("assignmentInboxAfter");
    await f.events.stop();
  }, 30000);

  it("does not add an assignment inbox anchor to Dot reads", async () => {
    const f = await fixture();
    const { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Dot task",
      assigneeAgentId: f.agent.id, executionRunId: run.id, status: "in_progress" }).returning({ id: issues.id });
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issue!.id,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: issue!.id,
      phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    const work = await f.broker.read(f.principal, assignment.id);
    expect(work).not.toHaveProperty("assignmentInboxAfter");
    await f.events.stop();
  }, 30000);

  it("waits for a concurrent earlier assignment correction before choosing the Grok inbox anchor", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const { run, assignment } = await offeredWork(f, false);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Contended anchored task",
      assigneeAgentId: f.agent.id, executionRunId: run.id, status: "in_progress" }).returning({ id: issues.id });
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issue!.id,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: issue!.id,
      phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });

    const [reservedId] = await db.execute<{ id: number }>(sql`select nextval(pg_get_serial_sequence('dot_mailbox_items', 'id'))::integer as id`);
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment.id, kind: "assignment",
      sourceEventId: randomUUID(), references: { assignmentId: assignment.id, runId: run.id, revision: 1 } });

    let allowCommit!: () => void;
    let notifyInserted!: () => void;
    const commitGate = new Promise<void>(resolve => { allowCommit = resolve; });
    const inserted = new Promise<void>(resolve => { notifyInserted = resolve; });
    const correctionId = randomUUID();
    const correctionTransaction = db.transaction(async tx => {
      await tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings).where(and(
        eq(dotAgentBindings.id, f.snapshot.bindingId), eq(dotAgentBindings.companyId, f.company.id),
        eq(dotAgentBindings.generation, f.snapshot.bindingGeneration),
      )).for("update");
      await tx.insert(dotMailboxItems).values({ id: reservedId!.id, companyId: f.company.id,
        bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration, assignmentId: assignment.id,
        kind: "follow_up", sourceEventId: `concurrent-correction-${correctionId}`,
        references: { assignmentId: assignment.id, commentId: correctionId } });
      notifyInserted();
      await commitGate;
    });
    await inserted;

    let readSettled = false;
    const readPromise = f.broker.read(f.principal, assignment.id).then(work => {
      readSettled = true;
      return work as typeof work & { assignmentInboxAfter?: number };
    });
    await delay(25);
    const waitedForCorrection = !readSettled;
    allowCommit();
    await correctionTransaction;

    const work = await readPromise;
    expect(waitedForCorrection).toBe(true);
    expect(work.assignmentInboxAfter).toBe(reservedId!.id - 1);
    const page = await f.broker.mailbox(f.principal, work.assignmentInboxAfter);
    expect(page.items).toContainEqual(expect.objectContaining({ assignmentId: assignment.id,
      kind: "follow_up", sourceEventId: `concurrent-correction-${correctionId}` }));
    await f.events.stop();
  }, 30000);

  it.each([
    ["openai_dot", "paperclip"], ["openai_dot", "dot_conversation"],
    ["grok_bot", "paperclip"], ["grok_bot", "grok_conversation"],
  ] as const)("labels a current %s assignment from %s before acceptance", async (provider, requestOrigin) => {
    const f = await fixture({ provider }), { run, assignment } = await offeredWork(f);
    // A person can assign a former Grok intake. Grok can also request an existing Paperclip task.
    const originId = requestOrigin === "dot_conversation" || (provider === "grok_bot" && requestOrigin === "paperclip")
      ? `dot-intake:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${randomUUID()}`
      : undefined;
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Current assignment",
      assigneeAgentId: f.agent.id, executionRunId: run.id, status: "in_progress", originId }).returning();
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: task!.id,
      nativeSessionId: assignment.normalizedSessionId,
      contextSnapshot: requestOrigin === "grok_conversation" ? { grokProactiveRequest: {
        bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration, requestId: randomUUID(),
      } } : {},
    }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: task!.id,
      phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    try {
      const catalog = [{ operationId: "search_api" }, { operationId: "call_api" }];
      await db.update(dotRunnerAssignments).set({ projection: { tools: catalog } }).where(eq(dotRunnerAssignments.id, assignment.id));
      const work = await f.broker.read(f.principal, assignment.id);
      expect(work).toMatchObject({ status: "offered", requestOrigin,
        assignmentInstructions: requestOrigin === "paperclip"
          ? expect.stringContaining("Accepting an offer starts work on the current assignment")
          : expect.stringContaining(provider === "grok_bot" ? "request from your Grok Bot conversation" : "request from your Dot conversation"),
      });
      const lookup = "GET /api/issues/{id}/comments";
      if (requestOrigin === "grok_conversation") {
        expect(work.toolUsageInstructions).toContain(lookup);
        await db.update(dotRunnerAssignments).set({ projection: { tools: catalog.slice(0, 1) } }).where(eq(dotRunnerAssignments.id, assignment.id));
        expect((await f.broker.read(f.principal, assignment.id)).toolUsageInstructions).not.toContain(lookup);
      } else {
        expect(work.toolUsageInstructions ?? "").not.toContain(lookup);
      }
      await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, task!.id));
      await expect(f.broker.read(f.principal, assignment.id)).rejects.toThrow("execution authority");
    } finally { if (provider === "openai_dot") await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop(); }
  }, 30000);

  it("retains the projected Grok wake reader when an external chat needs fallback", async () => {
    const f = await fixture({ provider: "grok_bot" }), { run, assignment } = await offeredWork(f);
    try {
      const [task] = await db.insert(issues).values({
        companyId: f.company.id, title: "External chat task", status: "in_progress",
        assigneeAgentId: f.agent.id, executionRunId: run.id,
      }).returning();
      const [comment] = await db.insert(issueComments).values({
        companyId: f.company.id, issueId: task!.id, authorType: "user", authorUserId: f.userId,
        body: "Read this complete external chat message.",
      }).returning();
      await db.update(heartbeatRuns).set({
        status: "running", runtimeMode: "native", nativeIssueId: task!.id, nativeSessionId: assignment.normalizedSessionId,
      }).where(eq(heartbeatRuns.id, run.id));
      await db.insert(nativeRunFinalizations).values({
        runId: run.id, companyId: f.company.id, issueId: task!.id, phase: "observed",
        controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const finish = { operationId: "paperclip_finish" };
      const reader = { operationId: "read_current_wake_comments" };
      await db.update(dotRunnerAssignments).set({ projection: { tools: [finish, reader] } })
        .where(eq(dotRunnerAssignments.id, assignment.id));

      for (const fallbackFetchNeeded of [false, true]) {
        await db.update(heartbeatRuns).set({
          contextSnapshot: { paperclipWake: {
            externalChatProvider: "slack", checkedOutByHarness: true, fallbackFetchNeeded,
            commentIds: [comment!.id], latestCommentId: comment!.id, commentWindow: { requestedCount: 1 },
          } },
        }).where(eq(heartbeatRuns.id, run.id));
        expect(await f.broker.read(f.principal, assignment.id)).toMatchObject({
          tools: fallbackFetchNeeded ? [finish, reader] : [finish],
        });
      }
    } finally {
      await f.events.stop();
    }
  }, 30_000);

  it.each(["openai_dot", "grok_bot"] as const)("verifies %s same-chat reply authority only for the pairing operator's direct message", async provider => {
    const f = await fixture({ provider }), { run, assignment } = await offeredWork(f);
    const [chat] = await db.insert(issues).values({
      companyId: f.company.id, title: "Personal chat", status: "in_progress",
      assigneeAgentId: f.agent.id, conversationAgentId: f.agent.id, conversationUserId: f.userId,
      conversationState: "active", executionRunId: run.id,
    }).returning();
    const [message] = await db.insert(issueComments).values({
      companyId: f.company.id, issueId: chat!.id, authorType: "user", authorUserId: f.userId,
      body: "Can you summarize the handoff?",
    }).returning();
    await db.update(heartbeatRuns).set({
      status: "running", invocationSource: "on_demand", runtimeMode: "native", nativeIssueId: chat!.id,
      nativeSessionId: assignment.normalizedSessionId, contextSnapshot: {
        conversationMode: true, conversationSessionGeneration: chat!.conversationSessionGeneration,
        wakeCommentId: message!.id, wakeCommentIds: [message!.id],
      },
    }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({
      runId: run.id, companyId: f.company.id, issueId: chat!.id, phase: "observed",
      controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    try {
      const read = () => f.broker.read(f.principal, assignment.id);
      const direct = await read();
      expect(direct).toMatchObject({
        requestOrigin: "paperclip",
        directChatReply: { sender: "pairing_operator", destination: "same_paperclip_chat" },
        assignmentInstructions: expect.stringContaining("without asking the sender again"),
      });
      if (provider === "grok_bot") {
        expect(direct.assignmentInstructions).toContain("Do not post a separate reply");
      } else {
        expect(direct.assignmentInstructions).not.toMatch(/read_current_wake_comments|get_task_history/);
      }
      await db.update(issueComments).set({ authorUserId: randomUUID() }).where(eq(issueComments.id, message!.id));
      const otherSender = await read();
      expect(otherSender).not.toHaveProperty("directChatReply");
      expect(otherSender.assignmentInstructions).not.toMatch(/read_current_wake_comments|get_task_history/);
      await db.update(issueComments).set({ authorUserId: f.userId, deletedAt: new Date() }).where(eq(issueComments.id, message!.id));
      expect(await read()).not.toHaveProperty("directChatReply");
      await db.update(issueComments).set({
        deletedAt: null, conversationSessionGeneration: chat!.conversationSessionGeneration + 1,
      }).where(eq(issueComments.id, message!.id));
      expect(await read()).not.toHaveProperty("directChatReply");
      await db.update(issueComments).set({
        conversationSessionGeneration: chat!.conversationSessionGeneration,
      }).where(eq(issueComments.id, message!.id));
      const [asset] = await db.insert(assets).values({
        companyId: f.company.id, provider: "local", objectKey: randomUUID(), contentType: "text/plain",
        byteSize: 0, sha256: "0".repeat(64),
      }).returning();
      await db.insert(issueAttachments).values({
        companyId: f.company.id, issueId: chat!.id, assetId: asset!.id, issueCommentId: message!.id,
      });
      expect(await read()).not.toHaveProperty("directChatReply");
    } finally { if (provider === "openai_dot") await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop(); }
  }, 30000);

  function gateway(oauth: ReturnType<typeof createPublicMcpOAuth>, actor: Request["actor"]) {
    const personal = createPublicMcpOAuth(db, { ...oauth.config, resource: oauth.config.origin + "/mcp/paperclip" });
    const dispatch = async () => { throw new Error("Personal API dispatch forbidden"); };
    const app = express();
    app.use(express.json());
    app.use(publicMcpIngressRoutes(personal, createPublicMcpExecutor(db, personal, dispatch)));
    app.use(publicMcpIngressRoutes(oauth, createPublicMcpExecutor(db, oauth, dispatch)));
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", publicMcpManagementRoutes(personal, oauth));
    return { app, personal };
  }

  it.each(["grok_bot_mcp", "codex_app_server"] as const)("fences a running Grok overlap before assignment materialization with %s", async driverKind => {
    const f = await fixture({ provider: "grok_bot" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
      status: "running", runtimeMode: "native", nativePhase: "preparing", driverKind,
      invocationSource: "assignment", triggerDetail: "system" }).returning();
    expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, run!.id))).toHaveLength(0);
    await expect(db.transaction(tx => assertNoExternalOverlap(tx, f.company.id, f.agent.id))).rejects.toThrow("External work is live or unresolved");
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run!.id));
    await expect(db.transaction(tx => assertNoExternalOverlap(tx, f.company.id, f.agent.id))).resolves.toBeUndefined();
  });

  it.each(["openai_dot", "grok_bot"] as const)("requires a matching %s descriptor for a V6 authority fence", async provider => {
    const f = await fixture({ provider }), { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Owned descriptor fence", assigneeAgentId: f.agent.id, checkoutRunId: run.id, executionRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id }).where(eq(heartbeatRuns.id, run.id));
    const binding = { companyId: f.company.id, agentId: f.agent.id, runId: run.id };
    const event = { sourceEventId: randomUUID(), payload: { kind: "authority_revoked" as const, binding: {
      ...f.snapshot, runId: run.id, normalizedSessionId: assignment.normalizedSessionId,
      turnId: assignment.turnId, assignmentRevision: assignment.revision,
    } } };
    const foreign = provider === "openai_dot" ? "grok_bot" as const : "openai_dot" as const;
    await expect(f.broker.port({ binding, provider: { kind: foreign, binding: f.snapshot } }).dispatch(event)).rejects.toThrow("binding unavailable");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]!.status).toBe("offered");
    await f.broker.port({ binding, provider: { kind: provider, binding: f.snapshot } }).dispatch(event);
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]!.status).toBe("fenced");
  });

  it("admits a native Grok operation while an actual upload waits for its task lock", async () => {
    const f = await fixture({ provider: "grok_bot" }), { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Concurrent Grok publication", assigneeAgentId: f.agent.id,
      checkoutRunId: run.id, executionRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativePhase: "running", driverKind: "grok_bot_mcp",
      nativeIssueId: issue!.id, nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date() }).where(eq(dotRunnerAssignments.id, assignment.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: issue!.id, phase: "running",
      controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    const files = new Map<string, Buffer>();
    const transfers = createPublicMcpTransfers(db, f.oauth, async () => { throw new Error("Personal API dispatch forbidden"); }, {
      provider: "local_disk", putFile: async input => {
        const chunks: Buffer[] = [];
        const data = Buffer.isBuffer(input.body)
          ? input.body
          : await (async () => {
              for await (const chunk of input.body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              return Buffer.concat(chunks);
            })();
        files.set(input.objectKey!, data);
        return { provider: "local_disk", objectKey: input.objectKey!, contentType: input.contentType, originalFilename: input.originalFilename,
          byteSize: data.length, sha256: createHash("sha256").update(data).digest("hex") };
      }, getObject: async (_company, key) => ({ stream: Readable.from(files.get(key)!) }),
      headObject: async () => ({ exists: true }), deleteObject: async (_company, key) => { files.delete(key); },
    }, { pathPrefix: "/mcp/runner/files", agentSession: { authorize: (principal, sessionId, taskId, write, database) => dotRunnerBroker(database ?? db).authorizeFileSession(principal, sessionId, taskId, write) } });
    const body = Buffer.from("Authenticated concurrent deliverable"), uploadRequestId = randomUUID(), operationId = randomUUID();
    const upload = await transfers.getUploadUrl(f.principal, { companyId: f.company.id, taskId: issue!.id, requestId: uploadRequestId,
      filename: "concurrent.txt", contentType: "text/plain", byteSize: body.length, sha256: createHash("sha256").update(body).digest("hex") }, assignment.id);
    const url = uploadGrantUrl(upload), api = express(); api.use(transfers.router);
    let uploading: Promise<request.Response> | undefined, uploaded: request.Response | undefined, uploadError: unknown;
    try {
      await db.transaction(async tx => {
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issue!.id)).for("update");
        const [holder] = await tx.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
        uploading = request(api).put(url.pathname + url.search).set("Content-Type", "text/plain").send(body).then(response => response);
        await vi.waitFor(async () => {
          const [state] = await db.execute(sql`select exists (
            select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'
              and query ilike '%issues%' and ${holder!.pid}=any(pg_blocking_pids(pid))
          ) as waiting`) as unknown as Array<{ waiting: boolean }>;
          expect(state!.waiting).toBe(true);
        }, { timeout: 5000, interval: 20 });
        const operationDb = Object.assign(Object.create(tx), {
          transaction: async (effect: (database: typeof db) => Promise<unknown>) => effect(tx as unknown as typeof db),
        }) as typeof db;
        await expect(dotRunnerBroker(operationDb).operation(f.principal, assignment.id, operationId, "progress", { text: "Concurrent progress" }))
          .resolves.toMatchObject({ status: "pending", assignmentId: assignment.id, requestId: operationId });
      });
    } finally {
      try { uploaded = await uploading; } catch (error) { uploadError = error; }
    }
    expect(uploadError).toBeUndefined(); expect(uploaded?.status).toBe(200);
    expect((await db.select().from(dotRunnerOperations).where(and(eq(dotRunnerOperations.assignmentId, assignment.id), eq(dotRunnerOperations.requestId, operationId))))).toHaveLength(1);
    const attachments = await db.select().from(issueAttachments).where(eq(issueAttachments.issueId, issue!.id));
    expect(attachments).toHaveLength(1);
    const attachment = await issueService(db).getAttachmentById(attachments[0]!.id);
    expect(attachment).toMatchObject({ companyId: f.company.id, issueId: issue!.id, assetId: attachments[0]!.assetId,
      createdByAgentId: f.agent.id, originatingRunId: run.id, createdByUserId: null });
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.action, "issue.attachment_added"), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue!.id),
      sql`${activityLog.details}->>'attachmentId' = ${attachments[0]!.id}`));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "agent", actorId: f.agent.id, details: { attachmentId: attachments[0]!.id,
      authorizingPersonId: f.userId, workSessionId: assignment.id, mcpConnectionId: f.principal.grant.id } });
    expect(uploaded!.body.attachment).toEqual({ id: attachments[0]!.id, issueId: issue!.id, originalFilename: "concurrent.txt",
      contentType: "text/plain", byteSize: body.length, sha256: createHash("sha256").update(body).digest("hex"),
      createdAt: attachment!.createdAt.toISOString() });
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]!.status).toBe("accepted");
  }, 30000);

  it.each(["openai_dot", "grok_bot"] as const)("keeps %s assignment authority after a rejected finish receipt until a completed finish", async provider => {
    const f = await fixture({ provider }), { run, assignment } = await offeredWork(f);
    const acceptedAt = new Date("2026-10-01T00:00:00.000Z");
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt }).where(eq(dotRunnerAssignments.id, assignment.id));
    const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id },
      provider: { kind: provider, binding: f.snapshot } });
    const binding = { ...f.snapshot, runId: run.id, normalizedSessionId: assignment.normalizedSessionId,
      turnId: assignment.turnId, assignmentRevision: assignment.revision };
    const rejectedId = randomUUID();
    await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: assignment.id,
      requestId: rejectedId, digest: "rejected-finish", command: { action: "finish" }, status: "admitted" });
    const rejection = { sourceEventId: randomUUID(), payload: { binding, requestId: rejectedId,
      outcome: { status: "rejected", message: "Completion evidence was not accepted" } } };
    await port.settle(rejection);
    const [rejected] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id));
    expect(rejected).toMatchObject({ status: "accepted", acceptedAt, settledAt: null });
    const [receipt] = await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, rejectedId));
    expect(receipt!.outcome).toEqual(rejection.payload.outcome);
    await port.settle(rejection);
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]).toEqual(rejected);
    const completedId = randomUUID();
    await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: assignment.id,
      requestId: completedId, digest: "completed-finish", command: { action: "finish" }, status: "admitted" });
    await port.settle({ sourceEventId: randomUUID(), payload: { binding, requestId: completedId,
      outcome: { status: "completed" } } });
    const [completed] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id));
    expect(completed).toMatchObject({ status: "settled", acceptedAt });
    expect(completed!.settledAt).toBeInstanceOf(Date);
  });

  it("reapplies the Dot-only migration after the merged gateway schema", async () => {
    const migration = await readFile(new URL("../../../packages/db/src/migrations/0317_messy_famine.sql", import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await db.execute(sql.raw(statement));
    }
  });

  it("names an expired event subscription and recovers by subscribing again without pairing", async () => {
    const f = await fixture();
    try {
      const pairing = await f.broker.createPairing({ companyId: f.company.id, agentId: (await db.insert(agents).values({
        companyId: f.company.id, name: "Dot Renewal Check", adapterType: "paperclip_runner", status: "active",
        adapterConfig: { provider: "openai_dot", allowUnmeteredProvider: true },
      }).returning())[0]!.id, operatorId: f.userId });
      const freshVerifier = randomBytes(32).toString("base64url");
      const freshReq = (await f.oauth.authorize({ client_id: f.client.client_id, redirect_uri: "https://chatgpt.com/connector_platform/oauth/callback",
        response_type: "code", resource: f.oauth.config.resource, code_challenge: createHash("sha256").update(freshVerifier).digest("base64url"), code_challenge_method: "S256" })).split("/").at(-1)!;
      const freshConsent = await f.oauth.consent(freshReq, { type: "board", source: "session", userId: f.userId }, { decision: "approve", companyId: f.company.id, allowWrites: false });
      const freshTokens = await f.oauth.token({ grant_type: "authorization_code", client_id: f.client.client_id, redirect_uri: "https://chatgpt.com/connector_platform/oauth/callback",
        resource: f.oauth.config.resource, code: new URL(freshConsent.redirectUrl).searchParams.get("code"), code_verifier: freshVerifier });
      const paired = await f.broker.pair(await f.oauth.authenticate(freshTokens.access_token), pairing.pairingCode);
      expect(paired.eventInstructions).toContain("refreshBefore");

      await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId));
      await expect(f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId)).rejects.toThrow("event subscription expired");
      expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ status: "ready", subscriptionVerified: false, subscriptionExpired: true });
      await f.events.subscribe(f.principal, f.subscription);
      await expect(f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId)).resolves.toMatchObject({ bindingId: f.snapshot.bindingId });
      expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ subscriptionVerified: true, subscriptionExpired: false });
    } finally {
      await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
    }
  }, 30000);

  it("marks expired or unpaired Dot runs as non-retryable configuration_incomplete instead of looping", async () => {
    const f = await fixture();
    const hb = heartbeatService(db);
    try {
      const waitForSettledRun = async (runId: string, issueId: string, agentId: string) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
          const [issueRow] = await db.select({ executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, issueId));
          const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
          if (row && ["succeeded", "failed", "cancelled", "timed_out"].includes(row.status)
              && issueRow?.executionRunId !== runId && agentRow?.status !== "running") return row;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error(`Run ${runId} did not settle`);
      };

      // Case 1: event subscription expired after 24h
      await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId));
      const expiredIssue = await issueService(db).create(f.company.id, {
        title: "Expired Dot subscription task",
        status: "todo",
        assigneeAgentId: f.agent.id,
        responsibleUserId: f.userId,
        trustExplicitResponsibleUserId: true,
      });
      const expiredWake = await hb.wakeup(f.agent.id, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: expiredIssue.id },
        contextSnapshot: { issueId: expiredIssue.id, taskId: expiredIssue.id },
      });
      expect(expiredWake?.id).toBeTruthy();
      const expiredRun = await waitForSettledRun(expiredWake!.id, expiredIssue.id, f.agent.id);
      expect(expiredRun).toMatchObject({
        status: "failed",
        errorCode: "configuration_incomplete",
        error: expect.stringContaining("event subscription expired"),
        resultJson: expect.objectContaining({
          configurationIncomplete: expect.objectContaining({ reason: "dot_subscription_expired" }),
        }),
      });
      expect(classifyContinuationFailure(expiredRun as never)).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
      expect(continuesAutomatically(expiredRun)).toBe(false);
      const [blockedExpiredIssue] = await db.select().from(issues).where(eq(issues.id, expiredIssue.id));
      expect(blockedExpiredIssue?.status).toBe("blocked");
      const [expiredAction] = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, f.company.id),
        eq(issueRecoveryActions.sourceIssueId, expiredIssue.id),
        eq(issueRecoveryActions.status, "active"),
      ));
      expect(expiredAction).toMatchObject({
        kind: "configuration_validation",
        cause: "configuration_incomplete",
        ownerType: "board",
        nextAction: expect.stringContaining("paperclip.dot.mailbox_updated"),
      });
      expect(expiredAction?.nextAction).not.toContain("secret");
      const expiredComments = await db.select().from(issueComments).where(eq(issueComments.issueId, expiredIssue.id));
      expect(expiredComments.some(c => c.body.includes("event subscription expired") || c.body.includes("paperclip.dot.mailbox_updated"))).toBe(true);

      const sweepWake = vi.fn().mockResolvedValue(null);
      const sweep = assignedWorkSweep(db, { enqueueWakeup: sweepWake, now: () => new Date(Date.now() + 20 * 60_000) });
      const expiredCheck = await sweep.checkIssue({ companyId: f.company.id, issueId: expiredIssue.id });
      expect(expiredCheck).toMatchObject({ verdict: { kind: "ok", clause: "waiting", reason: "credential" }, outcome: "ok" });
      expect(sweepWake).not.toHaveBeenCalled();

      // Case 2: paired Dot with invalid agent configuration (e.g. unmetered provider not acknowledged)
      const [pairedAgentRow] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, f.agent.id));
      const originalAdapterConfig = pairedAgentRow!.adapterConfig;
      await db.update(agents).set({ adapterConfig: { ...originalAdapterConfig, allowUnmeteredProvider: false } }).where(eq(agents.id, f.agent.id));
      const invalidConfigIssue = await issueService(db).create(f.company.id, {
        title: "Invalid Dot config task",
        status: "todo",
        assigneeAgentId: f.agent.id,
        responsibleUserId: f.userId,
        trustExplicitResponsibleUserId: true,
      });
      const invalidConfigWake = await hb.wakeup(f.agent.id, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: invalidConfigIssue.id },
        contextSnapshot: { issueId: invalidConfigIssue.id, taskId: invalidConfigIssue.id },
      });
      expect(invalidConfigWake?.id).toBeTruthy();
      const invalidConfigRun = await waitForSettledRun(invalidConfigWake!.id, invalidConfigIssue.id, f.agent.id);
      expect(invalidConfigRun).toMatchObject({
        status: "failed",
        errorCode: "configuration_incomplete",
        resultJson: expect.objectContaining({
          configurationIncomplete: expect.objectContaining({ reason: "dot_config_invalid" }),
        }),
      });
      const [invalidConfigAction] = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, f.company.id),
        eq(issueRecoveryActions.sourceIssueId, invalidConfigIssue.id),
        eq(issueRecoveryActions.status, "active"),
      ));
      expect(invalidConfigAction).toMatchObject({
        kind: "configuration_validation",
        cause: "configuration_incomplete",
        ownerType: "board",
        nextAction: expect.stringContaining("configuration"),
      });
      expect(invalidConfigAction?.nextAction).not.toContain("Pair the Dot");
      expect(invalidConfigAction?.nextAction).not.toContain("secret");
      expect(await sweep.checkIssue({ companyId: f.company.id, issueId: invalidConfigIssue.id }))
        .toMatchObject({ verdict: { kind: "ok", clause: "waiting", reason: "credential" }, outcome: "ok" });
      await db.update(agents).set({ adapterConfig: originalAdapterConfig }).where(eq(agents.id, f.agent.id));

      // Case 3: OpenAI Dot disabled in experimental settings
      await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: false });
      try {
        const disabledIssue = await issueService(db).create(f.company.id, {
          title: "Disabled Dot task",
          status: "todo",
          assigneeAgentId: f.agent.id,
          responsibleUserId: f.userId,
          trustExplicitResponsibleUserId: true,
        });
        const disabledWake = await hb.wakeup(f.agent.id, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { issueId: disabledIssue.id },
          contextSnapshot: { issueId: disabledIssue.id, taskId: disabledIssue.id },
        });
        expect(disabledWake?.id).toBeTruthy();
        const disabledRun = await waitForSettledRun(disabledWake!.id, disabledIssue.id, f.agent.id);
        expect(disabledRun).toMatchObject({
          status: "failed",
          errorCode: "configuration_incomplete",
          resultJson: expect.objectContaining({
            configurationIncomplete: expect.objectContaining({
              reason: "dot_disabled",
              actionUrl: "/instance/settings/experimental",
            }),
          }),
        });
        const [disabledAction] = await db.select().from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, f.company.id),
          eq(issueRecoveryActions.sourceIssueId, disabledIssue.id),
          eq(issueRecoveryActions.status, "active"),
        ));
        expect(disabledAction).toMatchObject({
          kind: "configuration_validation",
          cause: "configuration_incomplete",
          ownerType: "board",
          nextAction: expect.stringContaining("Enable OpenAI Dot"),
        });
        expect(disabledAction?.nextAction).not.toContain("Pair the Dot");
        expect(disabledAction?.nextAction).not.toContain("secret");
        expect(await sweep.checkIssue({ companyId: f.company.id, issueId: disabledIssue.id }))
          .toMatchObject({ verdict: { kind: "ok", clause: "waiting", reason: "credential" }, outcome: "ok" });
      } finally {
        await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: true });
      }

      // Case 4: unpaired / revoked Dot
      await f.broker.revoke(f.company.id, f.agent.id, f.userId);
      const unpairedIssue = await issueService(db).create(f.company.id, {
        title: "Unpaired Dot task",
        status: "todo",
        assigneeAgentId: f.agent.id,
        responsibleUserId: f.userId,
        trustExplicitResponsibleUserId: true,
      });
      const unpairedWake = await hb.wakeup(f.agent.id, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: unpairedIssue.id },
        contextSnapshot: { issueId: unpairedIssue.id, taskId: unpairedIssue.id },
      });
      expect(unpairedWake?.id).toBeTruthy();
      const unpairedRun = await waitForSettledRun(unpairedWake!.id, unpairedIssue.id, f.agent.id);
      expect(unpairedRun).toMatchObject({
        status: "failed",
        errorCode: "configuration_incomplete",
        resultJson: expect.objectContaining({
          configurationIncomplete: expect.objectContaining({ reason: "dot_pairing_required" }),
        }),
      });
      const [blockedUnpairedIssue] = await db.select().from(issues).where(eq(issues.id, unpairedIssue.id));
      expect(blockedUnpairedIssue?.status).toBe("blocked");
      const [unpairedAction] = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, f.company.id),
        eq(issueRecoveryActions.sourceIssueId, unpairedIssue.id),
        eq(issueRecoveryActions.status, "active"),
      ));
      expect(unpairedAction).toMatchObject({
        kind: "configuration_validation",
        cause: "configuration_incomplete",
        ownerType: "board",
        nextAction: expect.stringContaining("Pair the Dot"),
      });
      expect(unpairedAction?.nextAction).not.toContain("secret");
      const unpairedCheck = await sweep.checkIssue({ companyId: f.company.id, issueId: unpairedIssue.id });
      expect(unpairedCheck).toMatchObject({ verdict: { kind: "ok", clause: "waiting", reason: "credential" }, outcome: "ok" });
      expect(sweepWake).not.toHaveBeenCalled();

      // Case 5: missing Grok Bot binding stays on the Grok error path without Dot pairing wording
      await expect(f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId, "grok_bot"))
        .rejects.toMatchObject({ message: expect.stringContaining("External provider is disabled"), reason: undefined });
      await instanceSettingsService(db).updateExperimental({ enableGrokBot: true, enableNativeRunner: true });
      try {
        await expect(f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId, "grok_bot"))
          .rejects.toMatchObject({ message: expect.stringContaining("Grok Bot"), reason: undefined });
      } finally {
        await instanceSettingsService(db).updateExperimental({ enableGrokBot: false, enableNativeRunner: false });
      }

      // Case 6: legacy pre-fix adapter_failed runs still classify as configuration_incomplete
      expect(classifyAdapterFailureForRecovery({
        errorCode: "adapter_failed",
        error: "Dot must be paired with a verified event subscription and a completed event test.",
        resultJson: null,
      })).toEqual({ kind: "configuration_incomplete" });
      expect(classifyAdapterFailureForRecovery({
        errorCode: "adapter_failed",
        error: "Dot's event subscription expired. Ask the Dot to subscribe to paperclip.dot.mailbox_updated again; it does not need a new pairing.",
        resultJson: null,
      })).toEqual({ kind: "configuration_incomplete" });
    } finally {
      await f.events.stop();
    }
  }, 30000);

  it.each(["revoked binding", "removed subscription"])("handles an automatic event-test race with a %s", async change => {
    const f = await fixture();
    await db.update(dotAgentBindings).set({ readyAt: null, status: "connected" }).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
    const readBinding = f.broker.bindingForAgent.bind(f.broker);
    const read = vi.spyOn(f.broker, "bindingForAgent").mockImplementationOnce(async (companyId, agentId) => {
      const state = await readBinding(companyId, agentId);
      if (change === "revoked binding") await db.update(dotAgentBindings).set({ revokedAt: new Date() }).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
      else await db.update(mcpEventSubscriptions).set({ stoppedAt: new Date() }).where(eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId));
      return state;
    });
    try {
      await expect(f.broker.challenge(f.company.id, f.agent.id, { automatic: true, bindingId: f.snapshot.bindingId })).resolves.toEqual({ status: "unavailable" });
      await expect(f.broker.challenge(f.company.id, f.agent.id)).rejects.toThrow("Connect and subscribe");
    } finally {
      read.mockRestore();
      await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
    }
  });

  it.each(["openai_dot", "grok_bot"] as const)("admits one durable %s idle intake without requiring a preassigned task", async provider => {
    const f = await fixture({ provider });
    await db.update(companies).set({ defaultResponsibleUserId: f.userId }).where(eq(companies.id, f.company.id));
    const holding = await offeredWork(f);
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
    const requestId = randomUUID();
    const prompt = "Create one Todo titled Audit sample and assign it to the bound agent.";
    const childInstructions = "Generate and attach sample-A412.csv to this task.";
    const toolPrefix = provider === "grok_bot" ? "paperclip_grok" : "paperclip_dot";
    const tools = createDotRunnerMcpTools(db);
    try {
      const definitions = await tools.listTools(f.principal);
      const requestTool = definitions.find(tool => tool.name === `${toolPrefix}_request_turn`);
      const workTool = definitions.find(tool => tool.name === `${toolPrefix}_request_work`);
      for (const tool of [requestTool, workTool]) {
        expect(tool).toBeDefined();
        expect(Object.hasOwn(tool?.inputSchema.properties ?? {}, "includeAssignment")).toBe(provider === "grok_bot");
      }
      const finishTool = definitions.find(tool => tool.name === `${toolPrefix}_finish`);
      const capabilities = await f.broker.capabilities(f.principal);
      if (provider === "grok_bot") {
        expect(requestTool?.description).toContain(prompt);
        expect(requestTool?.description).toContain("new task's description");
        expect(capabilities.idle.instruction).toContain("when an existing routine asks you to pass the full request");
        expect(finishTool?.description).toContain("accepted blocked report");
        expect(finishTool?.inputSchema.properties).toHaveProperty("reportRequestId");
        expect(explicitlyRequestsFileOutput(prompt)).toBe(false);
        expect(explicitlyRequestsFileOutput(`${prompt}\n${childInstructions}`)).toBe(true);
      } else {
        expect(requestTool?.description).not.toContain("new task's description");
        expect(capabilities.idle.instruction).not.toContain("new task's description");
        expect(finishTool?.description).not.toContain("accepted blocked report");
        expect(finishTool?.inputSchema.properties).not.toHaveProperty("reportRequestId");
      }
      const requests = await Promise.all([1, 2, 3].map(async () => (
        await tools.callTool(f.principal, `${toolPrefix}_request_turn`, { prompt, requestId })
      ).result as Awaited<ReturnType<typeof f.broker.requestTurn>>));
      expect(requests[1]).toEqual(requests[0]); expect(requests[2]).toEqual(requests[0]);
      expect(requests[0]!.instruction).toContain(provider === "grok_bot"
        ? "Queued admission does not start another Grok routine"
        : "Events also notify queued work");
      const intake = await db.select().from(issues).where(eq(issues.id, requests[0]!.issueId));
      expect(intake).toHaveLength(1);
      expect(intake[0]).toMatchObject({ assigneeAgentId: f.agent.id, createdByAgentId: f.agent.id, responsibleUserId: f.userId, description: prompt });
      expect(await f.broker.capabilities(f.principal)).toMatchObject({ agentId: f.agent.id, responsibleUser: { id: f.userId }, idle: { start: provider === "grok_bot" ? "paperclip_grok_request_turn" : "paperclip_dot_request_turn" } });
      await expect(f.broker.requestTurn(f.principal, "Different request", requestId)).rejects.toThrow("reused");
      const [budget] = await db.insert(budgetPolicies).values({ companyId: f.company.id, scopeType: "company", scopeId: f.company.id,
        windowKind: "calendar_month_utc", amount: 1 }).returning();
      await db.insert(costEvents).values({ companyId: f.company.id, agentId: f.agent.id, provider: "test", model: "test", costCents: 1, occurredAt: new Date() });
      await expect(f.broker.requestTurn(f.principal, "Spend more", randomUUID())).rejects.toThrow("budget");
      await db.delete(budgetPolicies).where(eq(budgetPolicies.id, budget.id));
      await f.broker.revoke(f.company.id, f.agent.id, f.userId);
      expect((await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0]!.adapterConfig).not.toHaveProperty(provider === "grok_bot" ? "externalBindingId" : "dotBindingId");
      await expect(f.broker.requestTurn(f.principal, "After revoke", randomUUID())).rejects.toThrow();
    } finally { await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, holding.run.id)); }
  });

  it.each(["offered", "revoked", "queued"])("checks the original Grok intake when pickup is %s", async pickupState => {
    const f = await fixture({ provider: "grok_bot" }), holding = await offeredWork(f);
    await db.update(companies).set({ defaultResponsibleUserId: f.userId }).where(eq(companies.id, f.company.id));
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
    const tools = createDotRunnerMcpTools(db);
    const input = { requestId: randomUUID(), prompt: "Record the handoff" };
    const requestTurn = () => tools.callTool(f.principal, "paperclip_grok_request_turn", input);
    const signals = grokIntakeOfferSignals(db);
    const observeOffer = vi.spyOn(signals, "observe");
    const commitOffer = vi.spyOn(signals, "committed");
    try {
      const initial = (await requestTurn()).result as { runId: string; issueId: string };
      expect(initial).toMatchObject({ status: "requested", runId: expect.any(String), assignment: null });
      await db.update(dotRunnerAssignments).set({ status: "settled" }).where(eq(dotRunnerAssignments.id, holding.assignment.id));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
      if (pickupState === "queued") {
        await expect(requestTurn()).resolves.toMatchObject({ result: { runId: initial.runId,
          status: "requested", admissionStatus: "queued", assignment: null,
        } });
        return;
      }
      const normalizedSessionId = randomUUID();
      await db.update(issues).set({ executionRunId: initial.runId }).where(eq(issues.id, initial.issueId));
      await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), runtimeMode: "native", driverKind: "grok_bot_mcp",
        nativeIssueId: initial.issueId, nativeSessionId: normalizedSessionId, nativePhase: "observed" }).where(eq(heartbeatRuns.id, initial.runId));
      await db.insert(nativeRunFinalizations).values({ runId: initial.runId, companyId: f.company.id,
        issueId: initial.issueId, phase: "running", controllerGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000) });
      const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: initial.runId },
        provider: { kind: "grok_bot", binding: f.snapshot } });
      const pickup = tools.callTool(f.principal, "paperclip_grok_request_turn", { ...input, includeAssignment: true });
      let pickupSettled = false;
      void pickup.then(() => { pickupSettled = true; }, () => { pickupSettled = true; });
      await vi.waitFor(() => expect(observeOffer.mock.calls).toEqual([[initial.runId]]), { timeout: 10_000 });
      await delay(2_000); // test-budget:allow-sleep: Exercise the running startup wait beyond the real 1.5-second admission grace.
      if (pickupState === "revoked") {
        expect(pickupSettled).toBe(false);
        await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        await expect(pickup).rejects.toThrow("Agent connection authority is unavailable");
        return;
      }
      await port.dispatch({ sourceEventId: randomUUID(), payload: {
        binding: { ...f.snapshot, runId: initial.runId, normalizedSessionId, turnId: randomUUID(), assignmentRevision: 1 },
        tools: [], acceptByUnixMs: Date.now() + 60_000, expiresAtUnixMs: Date.now() + 120_000,
      } });
      expect(commitOffer.mock.calls).toEqual([[initial.runId]]);
      const [assignment] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, initial.runId));
      expect(assignment?.status).toBe("offered");
      expect(await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.assignmentId, assignment!.id))).toHaveLength(0);
      await expect(pickup).resolves.toMatchObject({ result: { runId: initial.runId, issueId: initial.issueId,
        assignment: { id: assignment!.id, status: "offered" },
        offer: await f.broker.read(f.principal, assignment!.id),
      } });
      const requestWork = () => tools.callTool(f.principal, "paperclip_grok_request_work", { requestId: input.requestId, issueId: initial.issueId });
      await expect(requestWork()).resolves.toMatchObject({ result: { runId: initial.runId,
        assignment: { id: assignment!.id, status: "offered" },
      } });
      expect((await requestWork()).result).not.toHaveProperty("offer");
      const readWork = () => tools.callTool(f.principal, "paperclip_grok_request_work", {
        requestId: input.requestId, issueId: initial.issueId, includeAssignment: true,
      });
      expect((await readWork()).result).toMatchObject({
        assignment: { id: assignment!.id, status: "offered" },
        offer: await f.broker.read(f.principal, assignment!.id),
      });
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, initial.issueId));
      const released = (await readWork()).result;
      expect(released).toMatchObject({ assignment: null, offerAvailable: false });
      expect(released).not.toHaveProperty("offer");
      await db.update(dotRunnerAssignments).set({ status: "settled" }).where(eq(dotRunnerAssignments.id, assignment!.id));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, initial.runId));
      await expect(requestTurn()).resolves.toMatchObject({ result: { runId: initial.runId,
        status: "admission_completed", admissionStatus: "succeeded", assignment: null,
      } });
      expect(await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id),
        eq(agentWakeupRequests.idempotencyKey, `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${input.requestId}`)))).toHaveLength(1);
    } finally {
      observeOffer.mockRestore();
      commitOffer.mockRestore();
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
        .where(and(eq(heartbeatRuns.agentId, f.agent.id), inArray(heartbeatRuns.status, ["queued", "running"])));
    }
  }, 30000);

  it("returns a terminal receipt when deferred Grok intake is cancelled before a run exists", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Cancelled intake",
      status: "cancelled", assigneeAgentId: f.agent.id }).returning();
    const requestId = randomUUID();
    await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id, source: "assignment",
      status: "cancelled", payload: { issueId: task!.id, dotRequestId: requestId },
      idempotencyKey: `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${requestId}`,
      finishedAt: new Date(), error: "issue_closed_before_start" });
    await expect(createDotRunnerMcpTools(db).callTool(f.principal, "paperclip_grok_request_work", { issueId: task!.id, requestId }))
      .resolves.toMatchObject({ result: { runId: null, status: "admission_failed", admissionStatus: "cancelled", assignment: null } });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(0);
  });

  it("keeps competing Dot assignments queued and replays durable work requests", async () => {
    const f = await fixture();
    await db.update(companies).set({ defaultResponsibleUserId: f.userId }).where(eq(companies.id, f.company.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 20, wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const holding = await offeredWork(f);
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
    const task = async (title: string) => (await db.insert(issues).values({ companyId: f.company.id, title, status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.userId }).returning())[0]!;
    const first = await task("First queued task");
    const second = await task("Second queued task");
    try {
      const id = randomUUID();
      const responses = await Promise.all(Array.from({ length: 3 }, () => f.broker.requestWork(f.principal, first.id, id)));
      expect(responses[0]?.runId).toBeTruthy();
      expect(responses).toEqual([responses[0], responses[0], responses[0]]);
      const wakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id), eq(agentWakeupRequests.idempotencyKey, `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${id}`)));
      expect(wakes).toHaveLength(1);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, responses[0]!.runId!)))[0]?.status).toBe("queued");
      await heartbeatService(db).resumeQueuedRuns();
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, responses[0]!.runId!)))[0]?.status).toBe("queued");
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, responses[0]!.runId!));
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, first.id));
      expect(await f.broker.requestWork(f.principal, first.id, id)).toEqual(responses[0]);
      await expect(f.broker.requestWork(f.principal, second.id, id)).rejects.toThrow("another task");
      const third = await task("Third queued task");
      const raceId = randomUUID();
      const race = await Promise.allSettled([f.broker.requestWork(f.principal, second.id, raceId), f.broker.requestWork(f.principal, third.id, raceId)]);
      expect(race.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(race.filter(r => r.status === "rejected")).toHaveLength(1);
      const raceWakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id), eq(agentWakeupRequests.idempotencyKey, `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${raceId}`)));
      expect(raceWakes).toHaveLength(1);
      const allRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id));
      expect(allRuns).toHaveLength(3); // Holding turn plus one admitted run per unique request.
      expect(allRuns.filter(r => r.status === "queued")).toHaveLength(1);
    } finally {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.agentId, f.agent.id));
      await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
    }
  }, 30000);

  it.each(["offered", "accepted", "fenced", "expired"] as const)("sends one pickup reminder only for a current unaccepted Dot offer (%s)", async state => {
    let now = Date.now();
    const f = await fixture({ now: () => now });
    const extraSubscription = { ...f.subscription, delivery: { ...f.subscription.delivery, url: "https://example.com/dot-secondary-hook" } };
    if (state === "offered") await f.events.subscribe(f.principal, extraSubscription);
    const initialDeliveryCount = state === "offered" ? 2 : 1;
    const { run, assignment } = await offeredWork(f);
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
    const notifications = () => f.received.filter(event => event.data?.kind === "assignment");
    const wake = vi.fn();
    const unsubscribeWork = subscribeDatabaseWork(db, DELIVERY_QUEUES.dotEvents, (event, hints) => {
      if (event === "settled" && hints?.has(`binding:${f.snapshot.bindingId}`)) wake();
    });
    try {
      await f.tickDotEvents();
      expect(notifications()).toHaveLength(initialDeliveryCount);
      const first = await f.broker.mailbox(f.principal);
      const original = first.items.find(item => item.assignmentId === assignment.id)!;

      if (state === "accepted" || state === "fenced") {
        await db.update(dotRunnerAssignments).set({ status: state }).where(eq(dotRunnerAssignments.id, assignment.id));
      } else if (state === "expired") {
        await db.update(dotRunnerAssignments).set({ acceptBy: new Date(now) }).where(eq(dotRunnerAssignments.id, assignment.id));
      }
      now += 60_000;
      await f.events.tick(null);
      expect(wake).toHaveBeenCalledTimes(state === "offered" ? 1 : 0);
      if (wake.mock.calls.length) await f.tickDotEvents();
      const pending = (await f.broker.mailbox(f.principal, first.nextCursor)).items;
      if (state === "offered") {
        expect(pending).toMatchObject([{ kind: "assignment", assignmentId: assignment.id, references: original.references }]);
        expect(notifications()).toHaveLength(4);
        for (const notification of notifications().slice(2)) {
          expect(notification.data.mailboxItemId).toBe(pending[0]?.id);
          expect(notification.eventId).not.toBe(notifications()[0]?.eventId);
        }
      } else {
        expect(pending).toEqual([]);
        expect(notifications()).toHaveLength(1);
      }
      now += 60_000;
      await f.tickDotEvents();
      expect(notifications()).toHaveLength(state === "offered" ? 4 : 1);
      expect(await db.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments).where(eq(dotRunnerAssignments.bindingId, f.snapshot.bindingId))).toEqual([{ id: assignment.id }]);
    } finally {
      unsubscribeWork();
      if (state === "offered") await f.events.unsubscribe(f.principal, extraSubscription);
      await f.events.unsubscribe(f.principal, f.subscription);
      await f.events.stop();
    }
  });

  it("delivers deduplicated follow-up references only for the accepted current assignment", async () => {
    const f = await fixture(), { run, assignment } = await offeredWork(f);
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Follow-up fixture", assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: task!.id, status: "running" }).where(eq(heartbeatRuns.id, run.id));
    await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
    const [incoming] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: task!.id, authorUserId: f.userId, body: "Synthetic comment body must not be in webhook data" }).returning();
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: task!.id, authorAgentId: f.agent.id, body: "Dot's own output" });
    try {
      await f.tickDotEvents(); await f.tickDotEvents();
      const rows = await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "follow_up")));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.references).toEqual({ assignmentId: assignment.id, commentId: incoming!.id });
      const delivered = f.received.filter(event => event.data?.kind === "follow_up");
      expect(delivered).toHaveLength(1);
      expect(JSON.stringify(delivered)).not.toContain("Synthetic comment body");
      expect(JSON.stringify(delivered)).not.toContain("commentId");
      await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignment.id));
      await db.insert(issueComments).values({ companyId: f.company.id, issueId: task!.id, authorUserId: f.userId, body: "Too late" });
      await f.tickDotEvents();
      expect(await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "follow_up")))).toHaveLength(1);
    } finally { await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop(); }
  });

  it("coalesces a normal comment wake into the accepted Dot mailbox without a second run", async () => {
    const f = await fixture(), { run, assignment } = await offeredWork(f);
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Active Dot comment",
      status: "in_progress", assigneeAgentId: f.agent.id, executionRunId: run.id, checkoutRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: task!.id, issueId: task!.id, status: "running",
      runtimeMode: "native", nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
    const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: task!.id,
      authorUserId: f.userId, body: "Continue the same assignment" }).returning();
    try {
      const admitted = await heartbeatService(db).wakeup(f.agent.id, { source: "assignment", triggerDetail: "system",
        reason: "issue_commented", payload: { issueId: task!.id, commentId: comment!.id },
        requestedByActorType: "user", requestedByActorId: f.userId,
        contextSnapshot: { issueId: task!.id, wakeCommentId: comment!.id, wakeReason: "issue_commented" } });
      expect(admitted?.id).toBe(run.id);
      await f.tickDotEvents(); await f.tickDotEvents();
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(1);
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ status: "deferred_issue_execution", runId: null, finishedAt: null });
      const mailbox = await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "follow_up")));
      expect(mailbox).toHaveLength(1);
      expect(mailbox[0]!.references).toEqual({ assignmentId: assignment.id, commentId: comment!.id });
      expect(f.received.filter(event => event.data?.kind === "follow_up")).toHaveLength(1);
      await f.broker.mailbox(f.principal);
      expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakes[0]!.id)))[0]?.status).toBe("deferred_issue_execution");
      const [receipt] = await db.insert(dotRunnerOperations).values({ companyId: f.company.id,
        assignmentId: assignment.id, requestId: randomUUID(), digest: "history", status: "completed",
        command: { action: "tool", input: { name: "get_task_history", arguments: {} } },
        outcome: { status: "completed", isError: false, result: { comments: [{ id: comment!.id }] } } }).returning();
      await consumeDotHistoryReceipt(db, receipt!);
      await consumeDotHistoryReceipt(db, receipt!);
      expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakes[0]!.id)))[0]).toMatchObject({ status: "coalesced", runId: run.id });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(1);
    } finally {
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
      await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignment.id));
      await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
    }
  }, 30000);

  it.each([
    ["openai_dot", "finish before delivery"], ["openai_dot", "read before wake admission"],
    ["openai_dot", "partial history"], ["openai_dot", "failed history"],
    ["grok_bot", "finish before delivery"], ["grok_bot", "partial history"],
  ] as const)("preserves %s comment delivery when %s", async (provider, scenario) => {
      const f = await fixture({ provider }), { run, assignment } = await offeredWork(f);
      await db.update(companies).set({ defaultResponsibleUserId: f.userId }).where(eq(companies.id, f.company.id));
      const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "External agent comment race",
        status: "in_progress", assigneeAgentId: f.agent.id, responsibleUserId: f.userId,
        executionRunId: run.id, checkoutRunId: run.id }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: task!.id, issueId: task!.id, status: "running",
        contextSnapshot: { issueId: task!.id }, runtimeMode: "native", nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
      await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
      await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: task!.id,
        phase: "running", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
      const comments = await db.insert(issueComments).values([1, 2].map(index => ({ companyId: f.company.id,
        issueId: task!.id, authorUserId: f.userId, body: "Input " + index }))).returning();
      const [history] = await db.insert(dotRunnerOperations).values({ companyId: f.company.id,
        assignmentId: assignment.id, requestId: randomUUID(), digest: "history", status: "completed",
        command: { action: "tool", input: { name: "get_task_history", arguments: {} } },
        outcome: { status: "completed", isError: scenario === "failed history",
          result: { comments: [{ id: comments[0]!.id }] } } }).returning();
      const tools = createDotRunnerMcpTools(db);
      const readHistoryReceipt = async () => {
        const tool = provider === "openai_dot" ? "paperclip_dot_operation_status" : "paperclip_grok_operation_status";
        await expect(tools.callTool(f.principal, tool, { assignmentId: assignment.id, requestId: history!.requestId }))
          .resolves.toEqual({ outcome: "completed", result: history!.outcome });
      };
      try {
        if (scenario === "read before wake admission") await readHistoryReceipt();
        for (const comment of comments) await heartbeatService(db).wakeup(f.agent.id, {
          source: "assignment", triggerDetail: "system", reason: "issue_commented",
          payload: { issueId: task!.id, commentId: comment.id }, requestedByActorType: "user", requestedByActorId: f.userId,
          contextSnapshot: { issueId: task!.id, wakeCommentId: comment.id, wakeReason: "issue_commented" },
        });
        if (scenario === "finish before delivery") {
          const requestId = randomUUID();
          await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: assignment.id,
            requestId, digest: "finish", command: { action: "finish" }, status: "admitted" });
          const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id }, provider: { binding: f.snapshot } });
          await port.settle({ sourceEventId: randomUUID(), payload: { requestId,
            binding: { ...f.snapshot, runId: run.id, normalizedSessionId: assignment.normalizedSessionId,
              turnId: assignment.turnId, assignmentRevision: assignment.revision }, outcome: { status: "completed" } } } as Parameters<typeof port.settle>[0]);
          if (provider === "openai_dot") {
            await f.tickDotEvents();
            expect(f.received.filter(event => event.data?.kind === "follow_up")).toHaveLength(0);
          }
        }
        await readHistoryReceipt();
        let wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id));
        expect(wakes).toHaveLength(scenario === "read before wake admission" ? 2 : 1);
        const pending = wakes.find(wake => wake.status === "deferred_issue_execution")!;
        expect(pending.payload?._paperclipWakeContext).toMatchObject({ wakeCommentIds:
          ["finish before delivery", "failed history"].includes(scenario)
            ? comments.map(comment => comment.id) : [comments[1]!.id] });
        if (scenario === "read before wake admission") expect(wakes.find(wake => wake.payload?.commentId === comments[0]!.id)?.status).toBe("coalesced");
        if (scenario === "finish before delivery") {
          await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
          await db.update(issues).set({ status: "done" }).where(eq(issues.id, task!.id));
          const release = createReleaseIssueExecution({ issueLock: createPostgresWakeQueueAdapter(db, {
            resolveResponsibleUserId: async () => f.userId,
            getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
            resolveSessionBeforeForWakeup: async () => null,
          }), recovery: {
            escalateStrandedAssignedIssue: async () => { throw new Error("unexpected escalation"); },
            escalateStrandedRecoveryIssueInPlace: async () => { throw new Error("unexpected escalation"); },
          } });
          await release({ companyId: f.company.id, runId: run.id, now: new Date(), suppressImmediateRecovery: true });
          await release({ companyId: f.company.id, runId: run.id, now: new Date(), suppressImmediateRecovery: true });
          const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id));
          expect(runs).toHaveLength(2);
          expect(runs.find(row => row.id !== run.id)).toMatchObject({ status: "queued",
            contextSnapshot: { wakeCommentIds: comments.map(comment => comment.id) } });
          wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id));
          expect(wakes).toHaveLength(1);
          expect(wakes[0]).toMatchObject({ status: "queued", runId: runs.find(row => row.id !== run.id)!.id });
        }
      } finally {
        await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.agentId, f.agent.id));
        await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignment.id));
        if (provider === "openai_dot") await f.events.unsubscribe(f.principal, f.subscription);
        await f.events.stop();
      }
    }, 30000);

  it.each(["foreign comment", "self comment", "revoked binding", "fenced assignment", "expired assignment", "prior generation"])(
    "refuses active comment delivery for %s", async kind => {
      const f = await fixture(), { run, assignment } = await offeredWork(f);
      const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Bounded follow-up", assigneeAgentId: f.agent.id }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: task!.id, status: "running", runtimeMode: "native",
        nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
      await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
      const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: task!.id,
        ...(kind === "self comment" ? { authorAgentId: f.agent.id } : { authorUserId: f.userId }), body: "Bounded input" }).returning();
      if (kind === "revoked binding") await db.update(dotAgentBindings).set({ revokedAt: new Date() }).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
      if (kind === "fenced assignment") await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignment.id));
      if (kind === "expired assignment") await db.update(dotRunnerAssignments).set({ expiresAt: new Date(0) }).where(eq(dotRunnerAssignments.id, assignment.id));
      if (kind === "prior generation") await db.update(dotAgentBindings).set({ generation: f.snapshot.bindingGeneration + 1 }).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
      try {
        expect(await db.transaction(tx => publishActiveDotComment(tx as unknown as typeof db, {
          companyId: f.company.id, agentId: f.agent.id, bindingId: f.snapshot.bindingId, runId: run.id,
          issueId: task!.id, commentId: kind === "foreign comment" ? randomUUID() : comment!.id }))).toBe(false);
        expect(await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "follow_up")))).toHaveLength(0);
      } finally { await f.events.stop(); }
    }, 30000);

  it("does not authorize a failed Grok bootstrap retry without an external assignment", async () => {
    const f = await fixture({ provider: "grok_bot" });
    try {
      const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Bootstrap retry", assigneeAgentId: f.agent.id }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
        nativeIssueId: task.id, runtimeMode: "native", driverKind: "grok_bot_mcp", status: "failed", invocationSource: "assignment" }).returning();
      await db.insert(nativeRunFinalizations).values({ companyId: f.company.id, issueId: task.id, runId: run.id, phase: "retryable_failure" });
      const cancelRun = vi.fn().mockResolvedValue(null);
      const broker = dotRunnerBroker(db, { heartbeat: { wakeup: vi.fn(), cancelRun } });
      await expect(broker.stopGrokWork(f.company.id, f.agent.id, f.userId, run.id)).rejects.toThrow("changed");
      expect(cancelRun).not.toHaveBeenCalled();
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, run.id))).toHaveLength(0);
    } finally { await f.events.stop(); }
  });

  it("fences a failed Grok run's remaining external assignment without stopping a successor", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const old = await offeredWork(f);
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, old.run.id));
    expect(await f.broker.stopGrokWork(f.company.id, f.agent.id, f.userId, old.run.id))
      .toMatchObject({ stopped: true, remoteTerminationConfirmed: false });
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, old.run.id)))[0]?.status).toBe("fenced");
    expect(await grokRoutineService(db).recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
    await expect(f.broker.read(f.principal, old.assignment.id)).rejects.toThrow();
    const current = await offeredWork(f);
    await expect(f.broker.stopGrokWork(f.company.id, f.agent.id, f.userId, old.run.id)).rejects.toThrow("changed");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, current.assignment.id)))[0]?.status).toBe("offered");
    await f.events.stop();
  });

  it.each(["queued", "running"] as const)("stops a %s Grok run before an external assignment exists", async status => {
    const f = await fixture({ provider: "grok_bot" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status, invocationSource: "assignment", triggerDetail: "system" }).returning();
    const cancelRun = vi.fn().mockResolvedValue(null);
    const broker = dotRunnerBroker(db, { heartbeat: { wakeup: vi.fn(), cancelRun } });
    expect(await broker.stopGrokWork(f.company.id, f.agent.id, f.userId, run!.id)).toMatchObject({ stopped: true, remoteTerminationConfirmed: false });
    expect(cancelRun).toHaveBeenCalledWith(run!.id, "Paperclip work stopped; Grok execution unconfirmed", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: f.userId },
    });
    expect(await grokRoutineService(db).recoveryNeeded(f.company.id, f.agent.id)).toBe(status === "running");
    expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, run!.id))).toHaveLength(0);
    const other = await fixture({ provider: "grok_bot" });
    await expect(broker.stopGrokWork(other.company.id, other.agent.id, other.userId, run!.id)).rejects.toThrow("changed");
    expect(cancelRun).toHaveBeenCalledTimes(1);
    await f.events.stop(); await other.events.stop();
  });

  it("cancels queued Grok work without fencing another active assignment", async () => {
    const f = await fixture({ provider: "grok_bot" }), active = await offeredWork(f);
    const [queued] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "queued", invocationSource: "assignment", triggerDetail: "system" }).returning();
    const cancelRun = vi.fn().mockResolvedValue(null);
    const broker = dotRunnerBroker(db, { heartbeat: { wakeup: vi.fn(), cancelRun } });
    await broker.stopGrokWork(f.company.id, f.agent.id, f.userId, queued!.id);
    expect(cancelRun).toHaveBeenCalledTimes(1);
    expect(cancelRun).toHaveBeenCalledWith(queued!.id, "Paperclip work stopped; Grok execution unconfirmed", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: f.userId },
    });
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, active.assignment.id)))[0]!.status).toBe("offered");
    expect(await grokRoutineService(db).recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
    await f.events.stop();
  });

  it("rejects a stale Grok Stop click without fencing the newly displayed work", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const old = await offeredWork(f);
    await db.update(dotRunnerAssignments).set({ status: "settled" }).where(eq(dotRunnerAssignments.id, old.assignment.id));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, old.run.id));
    const current = await offeredWork(f);
    await expect(f.broker.stopGrokWork(f.company.id, f.agent.id, f.userId, old.run.id)).rejects.toThrow("changed");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, current.assignment.id)))[0]!.status).toBe("offered");
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, current.run.id)))[0]!.status).toBe("queued");
    await f.events.stop();
  });

  it("does not automatically restart a Todo Grok intake after the user stops its queued retry", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Stopped Grok retry",
      status: "todo", assigneeAgentId: f.agent.id, executionRunId: run.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue!.id }).where(eq(heartbeatRuns.id, run.id));
    dotRunnerBroker(db, { heartbeat: heartbeatService(db) });
    await f.broker.stopGrokWork(f.company.id, f.agent.id, f.userId, run.id);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: run.id, status: "cancelled",
      resultJson: { cancelledByActorType: "user", cancelledByUserId: f.userId } });
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]!.status).toBe("fenced");
    await f.events.stop();
  });

  it("preserves Grok feedback and its deferred wake while routine recovery blocks notification", async () => {
    const f = await fixture({ provider: "grok_bot" }), { run, assignment } = await offeredWork(f);
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Grok feedback", assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: task!.id, status: "running", runtimeMode: "native", nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
    await db.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "dispatch" }).where(eq(grokBotRoutines.bindingId, f.snapshot.bindingId));
    const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: task!.id, authorUserId: f.userId, body: "Please include the source dates." }).returning();
    await db.transaction(async tx => {
      expect(await publishActiveDotComment(tx as unknown as typeof db, { companyId: f.company.id, agentId: f.agent.id,
        bindingId: f.snapshot.bindingId, runId: run.id, issueId: task!.id, commentId: comment!.id })).toMatchObject({ consumed: false });
      await tx.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id, source: "assignment", triggerDetail: "system",
        reason: "issue_comment", status: "deferred_issue_execution", payload: { issueId: task!.id, commentId: comment!.id } });
    });
    const delivery = vi.fn().mockResolvedValue({ delivery: "accepted", httpStatus: 200 });
    const dispatcher = createGrokRoutineDispatcher(db, () => true, delivery);
    await dispatcher.tick();
    expect(delivery).not.toHaveBeenCalled();
    expect(await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.assignmentId, assignment.id), eq(dotMailboxItems.kind, "follow_up")))).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id), eq(agentWakeupRequests.status, "deferred_issue_execution")))).toHaveLength(1);
    await f.events.stop();
  });

  it("serializes tool-result writes and cursor reads with the binding mailbox lock", async () => {
    const f = await fixture();
    const { run, assignment } = await offeredWork(f);
    const requestId = randomUUID();
    await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: assignment.id, requestId,
      digest: "test", command: { action: "tool" }, status: "admitted" });
    let release!: () => void;
    let held!: () => void;
    const locked = new Promise<void>(resolve => { held = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const firstEvent = randomUUID();
    const transaction = db.transaction(async tx => {
      await tx.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.snapshot.bindingId)).for("update");
      await tx.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
        bindingGeneration: f.snapshot.bindingGeneration, kind: "operation_result", sourceEventId: firstEvent, references: {} });
      held(); await gate;
    });
    await locked;
    const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id }, provider: { binding: f.snapshot } });
    let written = false, read = false;
    const secondEvent = randomUUID();
    const writer = port.settle({ sourceEventId: secondEvent, payload: { requestId, binding: { ...f.snapshot, runId: run.id,
      normalizedSessionId: assignment.normalizedSessionId, turnId: assignment.turnId, assignmentRevision: assignment.revision }, outcome: { status: "completed", result: {} } } } as Parameters<typeof port.settle>[0]).then(() => { written = true; });
    const reader = f.broker.mailbox(f.principal).then(value => { read = true; return value; });
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(written).toBe(false); expect(read).toBe(false);
    } finally { release(); }
    await Promise.all([transaction, writer]);
    const initial = await reader;
    const next = await f.broker.mailbox(f.principal, initial.nextCursor);
    expect([...initial.items, ...next.items].map(i => i.sourceEventId)).toEqual(expect.arrayContaining([firstEvent, secondEvent]));
    await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
  }, 30000);

  it.each(["accept", "finish"] as const)("settles %s under the admission guard without waiting on a run that admission holds", async action => {
    const f = await fixture();
    const { run, assignment } = await offeredWork(f);
    const requestId = randomUUID();
    await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: assignment.id, requestId,
      digest: "test", command: { action }, status: "admitted" });
    let release!: () => void;
    let held!: () => void;
    const locked = new Promise<void>(resolve => { held = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Execution admission locks the run before it takes the guard. A settle
    // that holds the guard must not then need that run row, or the two
    // transactions wait on each other.
    const admission = db.transaction(async tx => {
      await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).for("update");
      held(); await gate;
      await withExternalAdmissionGuard(tx, f.company.id, f.agent.id, async () => {});
    });
    await locked;
    const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id }, provider: { binding: f.snapshot } });
    // Capture each outcome now so a failure surfaces as itself, not as the wait timeout.
    let settled = false;
    let settleError: unknown;
    const settle = port.settle({ sourceEventId: randomUUID(), payload: { requestId, binding: { ...f.snapshot, runId: run.id,
      normalizedSessionId: assignment.normalizedSessionId, turnId: assignment.turnId, assignmentRevision: assignment.revision },
      outcome: { status: action === "accept" ? "accepted" : "completed" } } } as Parameters<typeof port.settle>[0])
      .then(() => { settled = true; }, error => { settleError = error; });
    const admitted = admission.then(() => undefined, error => error as unknown);
    try {
      await vi.waitFor(() => { if (settleError) throw settleError; expect(settled).toBe(true); }, { timeout: 5000, interval: 20 });
    } finally {
      release();
      await settle;
      const admissionError = await admitted;
      if (settleError) throw settleError;
      if (admissionError) throw admissionError;
    }
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]?.status)
      .toBe(action === "accept" ? "accepted" : "settled");
    await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
  }, 30000);

  it.each(["succeeded", "failed", "cancelled", "timed_out"] as const)("fences a stranded %s assignment before new admission without claiming external stop", async status => {
    const f = await fixture();
    const { run, assignment } = await offeredWork(f);
    try {
      await expect(f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId)).rejects.toThrow("active assignment");
      await db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, run.id));
      await f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId);
      await f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId);
      expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]?.status).toBe("fenced");
      const inbox = await f.broker.mailbox(f.principal);
      const fences = inbox.items.filter(item => item.assignmentId === assignment.id && item.kind === "authority_revoked");
      expect(fences).toHaveLength(1);
      expect(fences[0]?.references).toMatchObject({ assignmentId: assignment.id, runId: run.id, externalStopConfirmed: false });
      await expect(createDotRunnerMcpTools(db).callTool(f.principal, "paperclip_dot_accept", { assignmentId: assignment.id, requestId: randomUUID() })).rejects.toThrow("revoked");
    } finally { await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop(); }
  }, 30000);

  it("allows paused Dot fence delivery and acknowledgements without task authority", async () => {
    const f = await fixture();
    const { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Work paused before inbox read", assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId: issue!.id, phase: "observed" });
    const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id }, provider: { binding: f.snapshot } });
    await port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: {
      ...f.snapshot, runId: run.id, normalizedSessionId: assignment.normalizedSessionId,
      turnId: assignment.turnId, assignmentRevision: assignment.revision,
    } } });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    const principal = await f.oauth.authenticate(f.tokens.access_token);
    const tools = createDotRunnerMcpTools(db);
    await f.tickDotEvents();
    expect(f.received.at(-1)?.data.kind).toBe("authority_revoked");
    const inbox = await tools.callTool(principal, "paperclip_dot_inbox", { after: 0 });
    expect(inbox).toMatchObject({ result: { nextCursor: 0, items: [{ kind: "authority_revoked", assignmentId: assignment.id, references: { assignmentId: assignment.id } }] } });
    const fencedAssignmentId = (inbox!.result as { items: Array<{ references: { assignmentId: string } }> }).items[0]!.references.assignmentId;
    await expect(tools.callTool(principal, "paperclip_dot_tasks", {})).rejects.toThrow("authority");
    await expect(tools.callTool(principal, "paperclip_dot_read", { assignmentId: assignment.id })).rejects.toThrow("authority");
    await expect(tools.callTool(principal, "paperclip_dot_accept", { assignmentId: assignment.id, requestId: randomUUID() })).rejects.toThrow("authority");
    expect(await tools.callTool(principal, "paperclip_dot_control_ack", { assignmentId: fencedAssignmentId, requestId: randomUUID() })).toMatchObject({ result: { status: "acknowledged", externalStopConfirmed: false } });
    await f.events.unsubscribe(principal, f.subscription); await f.events.stop();
  }, 30000);

  it("authorizes admitted Dot reviews while preserving the worker and rejecting stale review authority", async () => {
    const f = await fixture();
    const companyId = f.company.id;
    const [worker] = await db.insert(agents).values({ companyId, name: "Original worker", status: "active", adapterType: "paperclip_runner" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Review another agent's work", status: "in_review", statusVersion: 3, assigneeAgentId: worker!.id }).returning();
    const issueId = issue!.id;
    const [contract] = await db.insert(completionContracts).values({ companyId, issueId, revision: 1, schemaVersion: "paperclip.completion-contract.v1", policyVersion: "fixture",
      risk: "low", completionAuthority: "agent", incompleteCriteriaPolicy: "block", contractJson: {}, canonicalSha256: randomUUID(), createdByActorType: "user", createdByActorId: f.userId }).returning();
    const [source] = await db.insert(heartbeatRuns).values({ companyId, agentId: worker!.id, nativeIssueId: issueId, runtimeMode: "native", status: "succeeded",
      completionContractId: contract!.id, completionContractSha256: contract!.canonicalSha256 }).returning();
    const [result] = await db.insert(nativeRunResults).values({ companyId, issueId, runId: source!.id, completionContractId: contract!.id,
      serverFingerprint: randomUUID(), schemaStatus: "accepted", resultJson: {}, canonicalSha256: randomUUID() }).returning();
    const [assessment] = await db.insert(workAssessments).values({ companyId, issueId, runId: source!.id, contractId: contract!.id, resultId: result!.id,
      triggerKind: "native_result", triggerActorCompanyId: companyId, priorIssueStatus: "in_progress", priorStatusVersion: 2, policyVersion: "fixture", assessmentJson: {}, inputDigest: randomUUID() }).returning();
    const [decision] = await db.insert(statusDecisions).values({ companyId, issueId, runId: source!.id, assessmentId: assessment!.id, decisionVersion: 1,
      policyVersion: "fixture", fromStatus: "in_progress", toStatus: "in_review", reasonCode: "explicit_review", decisionJson: { projectedStatusVersion: 3 }, decisionDigest: randomUUID(), applicationState: "applied" }).returning();
    const [interaction] = await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation", sourceRunId: source!.id,
      addresseeAgentId: f.agent.id, createdByAgentId: worker!.id,
      payload: { version: 1, prompt: "Review the completed work.", target: { type: "custom", key: "native_completion_review", revisionId: decision!.id } } }).returning();
    const { run, assignment } = await offeredWork(f);
    const contextSnapshot = { issueId, nativeReviewInteractionId: interaction!.id, nativeReviewDecisionId: decision!.id };
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issueId, nativeSessionId: assignment.normalizedSessionId, contextSnapshot }).where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({ lastStatusDecisionId: decision!.id, executionRunId: run.id, checkoutRunId: source!.id }).where(eq(issues.id, issueId));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId, issueId, phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    await expect(f.broker.read(f.principal, assignment.id)).resolves.toMatchObject({ assignmentId: assignment.id });
    const databaseUrl = externalUrl ?? temporary.connectionString;
    const meteredDb = createDb(databaseUrl);
    const meter = meterDatabaseStatements(meteredDb, databaseUrl);
    let statements: MeteredStatement[];
    meter.startLog();
    try {
      await expect(dotRunnerBroker(meteredDb).operation(f.principal, assignment.id, randomUUID(), "accept", {})).resolves.toMatchObject({ status: "pending" });
    } finally {
      statements = meter.stopLog();
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
    const admissionStatements = statements.filter(statement => statement.inTransaction);
    const grantRead = admissionStatements.findIndex(statement => statement.sql.includes('from "mcp_oauth_grants"'));
    expect(grantRead).toBeGreaterThan(0);
    const authorityReads = admissionStatements.slice(0, grantRead).filter(statement =>
      /\bfrom "(?:agents|companies|user|company_memberships)"/.test(statement.sql));
    expect(authorityReads).toHaveLength(1);
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    await expect(f.broker.read(f.principal, assignment.id)).rejects.toThrow("execution authority");
    await db.update(issues).set({ executionRunId: run.id }).where(eq(issues.id, issueId));
    await db.update(issueThreadInteractions).set({ addresseeAgentId: worker!.id }).where(eq(issueThreadInteractions.id, interaction!.id));
    await expect(f.broker.read(f.principal, assignment.id)).rejects.toThrow("execution authority");
    await db.update(issueThreadInteractions).set({ addresseeAgentId: f.agent.id, status: "accepted", resolvedByAgentId: f.agent.id, resolvedByRunId: run.id }).where(eq(issueThreadInteractions.id, interaction!.id));
    await db.update(issues).set({ status: "done", executionRunId: null }).where(eq(issues.id, issueId));
    await expect(f.broker.read(f.principal, assignment.id)).resolves.toMatchObject({ assignmentId: assignment.id });
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.assigneeAgentId).toBe(worker!.id);
    await db.update(heartbeatRuns).set({ contextSnapshot: { ...contextSnapshot, nativeReviewDecisionId: randomUUID() } }).where(eq(heartbeatRuns.id, run.id));
    await expect(f.broker.read(f.principal, assignment.id)).rejects.toThrow("execution authority");
    await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop();
  }, 30000);

  it("checks the Grok controller in one read and rechecks the lease after waiting for the issue lock", async () => {
    const f = await fixture({ provider: "grok_bot" }), { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Current controller task",
      assigneeAgentId: f.agent.id, executionRunId: run.id, status: "in_progress" }).returning({ id: issues.id });
    const issueId = issue!.id;
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issueId,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId,
      phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    const databaseUrl = externalUrl ?? temporary.connectionString;
    const meteredDb = createDb(databaseUrl);
    const meter = meterDatabaseStatements(meteredDb, databaseUrl);
    const requestId = randomUUID();
    try {
      meter.startLog();
      await expect(dotRunnerBroker(meteredDb).operation(f.principal, assignment.id, requestId, "accept", {}))
        .resolves.toMatchObject({ status: "pending", requestId });
      const admission = meter.stopLog().filter(statement => statement.inTransaction);

      const expiredRequestId = randomUUID();
      let expiredOperation: Promise<unknown> | undefined;
      await db.transaction(async tx => {
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
        const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        expiredOperation = f.broker.operation(f.principal, assignment.id, expiredRequestId, "accept", {})
          .then(result => ({ result }), error => ({ error }));
        await vi.waitFor(async () => {
          const [state] = await db.execute<{ waiting: boolean }>(sql`select exists (
            select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'
              and query ilike '%issues%' and ${holder!.pid}=any(pg_blocking_pids(pid))
          ) as waiting`);
          expect(state?.waiting).toBe(true);
        }, { timeout: 5_000, interval: 20 });
        await tx.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) }).where(eq(nativeRunFinalizations.runId, run.id));
      });
      expect(await expiredOperation).toMatchObject({ error: { message: "Native controller no longer owns this exact assignment." } });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignment.id))).toEqual([{ requestId }]);

      const assignmentLock = admission.findIndex(statement => /from "?dot_runner_assignments"?\s+where.*for update/i.test(statement.sql));
      expect(assignmentLock).toBeGreaterThanOrEqual(0);
      const receiptLookup = admission.findIndex(statement => /from "?dot_runner_operations"?\s+where.*request_id/i.test(statement.sql));
      expect(receiptLookup).toBeGreaterThan(assignmentLock);
      const controllerReads = admission.slice(assignmentLock + 1, receiptLookup).map(statement => statement.sql);
      expect(controllerReads).toHaveLength(1);
      expect(controllerReads[0]).toMatch(/from "heartbeat_runs" inner join "native_run_finalizations".*left join "issues"/i);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
      await f.events.stop();
    }
  }, 30_000);

  it("verifies reconnects and wakes the same outstanding assignment after exhausted delivery", async () => {
    const f = await fixture();
    const { assignment } = await offeredWork(f);
    await f.tickDotEvents();
    const previousEventId = f.received.at(-1)?.eventId;
    const before = await f.broker.mailbox(f.principal);
    const oldItem = before.items.find(item => item.assignmentId === assignment.id)!;
    await db.update(mcpEventDeliveries).set({ attempts: 6, finishedAt: new Date(), outcome: "delivery_exhausted" })
      .where(eq(mcpEventDeliveries.mailboxItemId, oldItem.id));
    const failedReconnect = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("personal dispatch forbidden"); },
      { enableDotRunner: true, fetch: async () => Response.json({ challenge: "wrong" }) });
    await expect(failedReconnect.subscribe(f.principal, f.subscription)).rejects.toThrow();
    expect((await f.broker.mailbox(f.principal, before.nextCursor)).items).toEqual([]);
    const verificationCount = f.verifications();
    await f.events.subscribe(f.principal, f.subscription);
    expect(f.verifications()).toBe(verificationCount + 1);
    const after = await f.broker.mailbox(f.principal, before.nextCursor);
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({ kind: "assignment", assignmentId: assignment.id });
    expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.bindingId, f.snapshot.bindingId))).toHaveLength(1);
    await f.tickDotEvents();
    expect(f.received.at(-1)?.data.mailboxItemId).toBe(after.items[0]!.id);
    expect(f.received.at(-1)?.eventId).not.toBe(previousEventId);
  }, 30000);

  it.each(["OAuth revocation", "refresh-token replay"])("%s fences Dot and cancels waiting work", async reason => {
    const f = await fixture();
    const { run, assignment } = await offeredWork(f);
    const { app, personal } = gateway(f.oauth, { type: "board", source: "session", userId: f.userId });
    // A token submitted to the other resource's revocation endpoint has no effect.
    await personal.revokeToken(f.tokens.access_token, f.client.client_id);
    expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).not.toBeNull();
    if (reason === "OAuth revocation") {
      expect((await request(app).post("/mcp/runner/oauth/revoke").send({ token: f.tokens.access_token, client_id: f.client.client_id })).status).toBe(200);
    } else {
      const refresh = { grant_type: "refresh_token", refresh_token: f.tokens.refresh_token, client_id: f.client.client_id, resource: f.oauth.config.resource };
      await f.oauth.token(refresh);
      await expect(f.oauth.token(refresh)).rejects.toThrow();
    }
    expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).toBeNull();
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0]?.status).toBe("fenced");
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0]?.status).toBe("cancelled");
    await expect(f.oauth.authenticate(f.tokens.access_token)).rejects.toThrow();
    const next = await f.broker.createPairing({ companyId: f.company.id, agentId: f.agent.id, operatorId: f.userId });
    await f.oauth.revokeToken(f.tokens.access_token, f.client.client_id);
    expect((await f.broker.bindingForAgent(f.company.id, f.agent.id))?.id).toBe(next.bindingId);
  }, 30000);

  it.each(["OAuth revocation", "refresh-token replay"] as const)(
    "renews Grok access after 62 idle days and fences the grant on %s",
    async (reason) => {
      const f = await fixture({ provider: "grok_bot" });
      const { app, personal } = gateway(f.oauth, { type: "board", source: "session", userId: f.userId });
      const originalRefresh = f.tokens.refresh_token;
      if (!originalRefresh) throw new Error("The scoped Grok grant did not issue a refresh token");
      expect(f.tokens.expires_in).toBe(15 * 60);
      const grantId = f.principal.grant.id;
      const refreshExpiryRows = () => db.select({ expiresAt: mcpOauthTokens.expiresAt, usedAt: mcpOauthTokens.usedAt })
        .from(mcpOauthTokens).where(and(eq(mcpOauthTokens.grantId, grantId), eq(mcpOauthTokens.kind, "refresh")));
      expect(await refreshExpiryRows()).toEqual([{ expiresAt: null, usedAt: null }]);
      const refresh = {
        grant_type: "refresh_token", client_id: f.client.client_id,
        resource: f.oauth.config.resource, refresh_token: originalRefresh,
      };
      const exchange = (input: Record<string, unknown>) => request(app).post("/mcp/runner/oauth/token").type("form").send(input);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + 62 * 24 * 60 * 60_000);
        await expect(f.oauth.authenticate(f.tokens.access_token)).rejects.toMatchObject({ code: "invalid_token" });
        await expect(f.broker.canStartNewWork(f.company.id, f.agent.id, f.snapshot.bindingId)).resolves.toBe(true);
        const foreignResource = await request(app).post("/mcp/oauth/token").type("form")
          .send({ ...refresh, resource: personal.config.resource });
        expect(foreignResource.status).toBe(400);
        expect(foreignResource.body.error).toBe("invalid_grant");

        const renewed = await exchange(refresh);
        expect(renewed.status).toBe(200);
        expect(renewed.body.expires_in).toBe(15 * 60);
        const { access_token: newAccess, refresh_token: newRefresh } = renewed.body;
        if (typeof newAccess !== "string" || typeof newRefresh !== "string") {
          throw new Error("The scoped Grok refresh did not return both credentials");
        }
        expect(newRefresh !== originalRefresh).toBe(true);
        const expiryRows = await refreshExpiryRows();
        expect(expiryRows).toHaveLength(2);
        expect(expiryRows.filter(row => row.usedAt === null)).toEqual([{ expiresAt: null, usedAt: null }]);
        const principal = await f.oauth.authenticate(newAccess);
        expect(principal).toMatchObject({
          grant: { id: grantId, scopes: ["paperclip:agent", "offline_access"] },
          actor: { type: "agent", companyId: f.company.id, agentId: f.agent.id },
        });
        await expect(f.broker.capabilities(principal)).resolves.toMatchObject({
          agentId: f.agent.id, idle: { start: "paperclip_grok_request_turn" },
        });
        await expect(personal.authenticate(newAccess)).rejects.toMatchObject({ code: "invalid_token" });

        const { run, assignment } = await offeredWork(f);
        if (reason === "OAuth revocation") {
          const revoked = await request(app).post("/mcp/runner/oauth/revoke").type("form")
            .send({ token: newAccess, client_id: f.client.client_id });
          expect(revoked.status).toBe(200);
        } else {
          const replay = await exchange(refresh);
          expect(replay.status).toBe(400);
          expect(replay.body.error).toBe("invalid_grant");
        }
        await expect(f.oauth.authenticate(newAccess)).rejects.toMatchObject({ code: "invalid_token" });
        const denied = await exchange({ ...refresh, refresh_token: newRefresh });
        expect(denied.status).toBe(400);
        expect(denied.body.error).toBe("invalid_grant");
        expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).toBeNull();
        expect((await db.select({ status: dotRunnerAssignments.status }).from(dotRunnerAssignments)
          .where(eq(dotRunnerAssignments.id, assignment.id)))[0]?.status).toBe("fenced");
        expect((await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, run.id)))[0]?.status).toBe("cancelled");
      } finally {
        vi.useRealTimers();
        await f.events.stop();
      }
    },
    30_000,
  );

  it("uses merged client metadata and scoped browser consent with a distinct Dot issuer", async () => {
    const f = await fixture();
    const clientId = `https://dot-${randomUUID()}.example/oauth.json`;
    const redirectUri = "https://chatgpt.com/connector_platform/oauth/callback";
    const oauth = createPublicMcpOAuth(db, f.oauth.config, { metadataFetch: async () => Response.json({
      client_id: clientId, client_name: "Dot metadata client", redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT],
    }) });
    const { app, personal } = gateway(oauth, { type: "board", source: "session", userId: f.userId });
    const metadata = await request(app).get("/.well-known/oauth-protected-resource/mcp/runner");
    expect(metadata.body.authorization_servers).toEqual([oauth.config.origin + "/mcp/runner/oauth"]);
    const issuer = await request(app).get("/.well-known/oauth-authorization-server/mcp/runner/oauth");
    expect(issuer.body).toMatchObject({ issuer: oauth.config.origin + "/mcp/runner/oauth", client_id_metadata_document_supported: true,
      scopes_supported: ["paperclip:agent", "offline_access"], device_authorization_endpoint: oauth.config.origin + "/mcp/runner/oauth/device_authorization" });
    expect((await request(app).get("/.well-known/oauth-authorization-server")).body.issuer).toBe(oauth.config.origin);
    // A client that follows the 401 challenge must ask for renewable access.
    const challenge = await request(app).post("/mcp/runner").send({});
    expect(challenge.status).toBe(401);
    expect(challenge.headers["www-authenticate"]).toContain('scope="paperclip:agent offline_access"');
    const verifier = randomBytes(32).toString("base64url");
    const input = { client_id: clientId, redirect_uri: redirectUri, response_type: "code", resource: oauth.config.resource,
      company_id: f.company.id, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
    const id = (await oauth.authorize(input)).split("/").at(-1)!;
    await expect(personal.describeRequest(id, { type: "board", source: "session", userId: f.userId }, null)).rejects.toThrow();
    const description = await request(app).get("/api/mcp/requests/" + id);
    expect(description.body).toMatchObject({ agentConnection: true, requestedCompanyId: f.company.id, clientOrigin: new URL(clientId).origin });
    expect(description.body.companies.map((c: { id: string }) => c.id)).toEqual([f.company.id]);
    expect((await request(app).post(`/api/mcp/requests/${id}/consent`).set("Origin", oauth.config.origin)
      .send({ decision: "approve", companyId: randomUUID(), allowWrites: false })).status).toBe(403);
    const consent = await request(app).post(`/api/mcp/requests/${id}/consent`).set("Origin", oauth.config.origin)
      .send({ decision: "approve", companyId: f.company.id, allowWrites: false });
    expect(consent.status).toBe(200);
    const redirect = new URL(consent.body.redirectUrl);
    expect(redirect.searchParams.get("iss")).toBe(issuer.body.issuer);
    const tokens = await oauth.token({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri,
      resource: oauth.config.resource, code: redirect.searchParams.get("code"), code_verifier: verifier });
    expect((await oauth.authenticate(tokens.access_token)).grant).toMatchObject({ purpose: "agent", agentId: null, scopes: ["paperclip:agent", "offline_access"] });
    // Omitted scope: the client still gets a refresh token and renews past the 15-minute access token.
    expect(tokens.refresh_token).toEqual(expect.any(String));
    const renewed = await oauth.token({ grant_type: "refresh_token", client_id: clientId, resource: oauth.config.resource, refresh_token: tokens.refresh_token });
    expect(renewed.refresh_token).toEqual(expect.any(String));
    expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
    await expect(personal.authenticate(tokens.access_token)).rejects.toThrow();
    await expect(oauth.authorize({ ...input, scope: "paperclip:read" })).rejects.toMatchObject({ code: "invalid_scope" });
    await f.events.unsubscribe(f.principal, f.subscription);
  }, 30000);

  it("routes merged device consent to Dot without granting personal or cross-company access", async () => {
    const f = await fixture();
    const { app, personal } = gateway(f.oauth, { type: "board", source: "session", userId: f.userId });
    const client = await f.oauth.register({ client_name: "Dot device", redirect_uris: [], response_types: [], grant_types: [DEVICE_GRANT, "refresh_token"] }, randomUUID());
    const started = await request(app).post("/mcp/runner/oauth/device_authorization")
      .send({ client_id: client.client_id, resource: f.oauth.config.resource, scope: "paperclip:agent offline_access", company_id: f.company.id });
    expect(started.status).toBe(200);
    const codes = started.body;
    expect(await f.oauth.ownsDevice(codes.user_code)).toBe(true);
    await expect(personal.describeDevice(codes.user_code, { type: "none" })).rejects.toThrow();
    const description = await request(app).get("/api/mcp/device").query({ user_code: codes.user_code });
    expect(description.body).toMatchObject({ agentConnection: true, requestedCompanyId: f.company.id });
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(eq(companyMemberships.principalId, f.userId));
    expect((await request(app).post("/api/mcp/device/consent").set("Origin", f.oauth.config.origin)
      .send({ userCode: codes.user_code, decision: "approve", companyId: f.company.id, allowWrites: false })).status).toBe(403);
    await db.update(companyMemberships).set({ membershipRole: "owner" }).where(eq(companyMemberships.principalId, f.userId));
    const approved = await request(app).post("/api/mcp/device/consent").set("Origin", f.oauth.config.origin)
      .send({ userCode: codes.user_code, decision: "approve", companyId: f.company.id, allowWrites: false });
    expect(approved.body).toEqual({ status: "approved" });
    const exchange = { grant_type: DEVICE_GRANT, client_id: client.client_id, resource: f.oauth.config.resource, device_code: codes.device_code };
    const tokens = (await request(app).post("/mcp/runner/oauth/token").send(exchange)).body;
    expect((await f.oauth.authenticate(tokens.access_token)).actor.type).toBe("none");
    await expect(personal.authenticate(tokens.access_token)).rejects.toThrow();
    const renewed = await f.oauth.token({ grant_type: "refresh_token", client_id: client.client_id, resource: f.oauth.config.resource, refresh_token: tokens.refresh_token });
    expect((await f.oauth.authenticate(renewed.access_token)).grant.purpose).toBe("agent");
    await expect(f.oauth.token(exchange)).rejects.toMatchObject({ code: "invalid_grant" });
    await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: false });
    try {
      expect((await request(app).get("/.well-known/oauth-protected-resource/mcp/runner")).status).toBe(503);
      expect((await request(app).get("/.well-known/oauth-protected-resource/mcp/paperclip")).status).toBe(200);
    } finally { await instanceSettingsService(db).updateExperimental({ enableOpenAiDot: true }); }
    await f.events.unsubscribe(f.principal, f.subscription);
  }, 30000);

  // Drive the real agent ingress. The only simulated provider here is the
  // webhook receiver, which can lose responses and replay an authenticated ACK.
  function grokTestClient(f: Awaited<ReturnType<typeof fixture>>, app = express(), baseUrl?: string) {
    app.use(express.json());
    app.use((req, res, next) => {
      if (req.headers["x-test-drop-response"] === "1") {
        // The authenticated MCP transport has the outcome before ending HTTP.
        res.end = () => {
          res.destroy();
          return res;
        };
      }
      next();
    });
    const dispatch = async () => { throw new Error("Personal API dispatch forbidden"); };
    app.use(publicMcpIngressRoutes(f.oauth, createPublicMcpExecutor(f.db, f.oauth, dispatch), undefined, createDotRunnerMcpTools(f.db)));
    const send = (name: string, args: Record<string, unknown>) => request(baseUrl ?? app).post("/mcp/runner")
      .set("Authorization", `Bearer ${f.tokens.access_token}`).set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await send(name, args);
      expect(response.status).toBe(200);
      expect(response.body.result?.structuredContent?.outcome).toBe("completed");
      return response.body.result.structuredContent.result;
    };
    return Object.assign(call, { send });
  }

  function holdGrokOperation(requestId: string) {
    let disconnected = false;
    const forwarded = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();
    const wrapPort = (port: ReturnType<DotBroker["port"]>): ReturnType<DotBroker["port"]> => ({
      ...port,
      attach: async (send, revoke, checkpoint, isRunnerConnected) => port.attach(async operation => {
        if (operation.requestId === requestId) {
          forwarded.resolve(true);
          await release.promise;
        }
        return send(operation);
      }, revoke, checkpoint, () => !disconnected && isRunnerConnected?.() === true),
    });
    return {
      wrapPort,
      install: (broker: DotBroker) => {
        const originalPort = broker.port;
        if (vi.isMockFunction(originalPort)) throw new Error("Grok Runner port already has a test barrier");
        const barrier = vi.spyOn(broker, "port").mockImplementation(execution => wrapPort(originalPort(execution)));
        return () => {
          forwarded.resolve(false);
          disconnected = false;
          release.resolve();
          if (broker.port === barrier) barrier.mockRestore();
        };
      },
      waitForForward: async (timeout = 4_000) => {
        const timer = new AbortController();
        try {
          const reached = await Promise.race([forwarded.promise, delay(timeout, false, { signal: timer.signal })]);
          expect(reached, `Runner did not reach operation ${requestId}`).toBe(true);
        } finally {
          timer.abort();
        }
      },
      setDisconnected: (value: boolean) => { disconnected = value; },
      release: release.resolve,
    };
  }

  async function receiveGrokOffer(f: Awaited<ReturnType<typeof fixture>>, assignmentId: string, call: ReturnType<typeof grokTestClient>, includeAssignment: boolean | "default" = false) {
    const { db } = f;
    const wakes: Array<{ bindingId: string; bindingGeneration: number; correlationId: string }> = [];
    const sender = grokRoutineService(db, async (_credentials, wake) => {
      if (wake.kind !== "mailbox_updated") throw new Error("Unexpected wake");
      wakes.push(wake);
      return { delivery: "accepted", httpStatus: 200 };
    });
    const [intent] = await db.select().from(grokBotDispatches).where(and(
      eq(grokBotDispatches.assignmentId, assignmentId), eq(grokBotDispatches.kind, "mailbox_updated")));
    expect(intent?.status).toBe("prepared");
    const send = () => sender.send(f.company.id, f.agent.id, intent!.id);
    await Promise.all([send(), send()]);
    expect(wakes).toHaveLength(1);
    expect(JSON.stringify(wakes)).not.toContain("17 + 25");
    const { bindingId, bindingGeneration, correlationId } = wakes[0]!;
    const ackArgs = { bindingId, bindingGeneration, correlationId };
    const acknowledge = () => call("paperclip_grok_ack_wake", {
      ...ackArgs, ...(includeAssignment === true ? { includeAssignment } : {}),
    });
    const firstAck = await acknowledge(); // Lose the first response before reading any work.
    const ack = await acknowledge();
    expect(ack).toMatchObject({ status: "acknowledged", offerAvailable: true, assignmentId });
    if (includeAssignment) expect(ack.assignment).toEqual(firstAck.assignment);
    if (includeAssignment === "default") {
      expect((await call("paperclip_grok_ack_wake", { ...ackArgs, includeAssignment: true })).assignment).toEqual(ack.assignment);
      const reference = await call("paperclip_grok_ack_wake", { ...ackArgs, includeAssignment: false });
      expect(reference).toMatchObject({ assignmentId, offerAvailable: true });
      expect(reference).not.toHaveProperty("assignment");
    }
    const work = includeAssignment ? ack.assignment : await call("paperclip_grok_read", { assignmentId: ack.assignmentId });
    return { work, acknowledge };
  }

  type ExternalChatOrigin = "paperclip" | "grok" | "task" | "duet";
  type GrokChatAssignmentOptions = {
    origin?: ExternalChatOrigin;
    acceptId?: ReturnType<typeof randomUUID>;
    includeAssignment?: boolean | "default";
    accept?: boolean;
    install?: (broker: DotBroker) => () => void;
  };

  function startGrokChatAssignment(
    prompt: string,
    { origin, acceptId, includeAssignment, accept, install }: GrokChatAssignmentOptions = {},
  ) {
    return startExternalChatAssignment("grok_bot", prompt, origin, acceptId, includeAssignment, accept, undefined, install);
  }

  function startExternalChatAssignment(
    provider: "grok_bot" | "openai_dot" | "claude_duet", prompt: string,
    origin: ExternalChatOrigin = "paperclip", acceptId = randomUUID(),
    includeAssignment: boolean | "default" = false, accept = true, offerTimeoutMs = 25_000,
    install?: GrokChatAssignmentOptions["install"],
  ) {
    const prefix = provider === "claude_duet" ? "paperclip_duet" : provider === "grok_bot" ? "paperclip_grok" : "paperclip_dot";
    const providerName = provider === "claude_duet" ? "Claude Duet" : provider === "grok_bot" ? "Grok Bot" : "Dot";
    const dotDb = provider === "openai_dot" ? createDb(externalUrl ?? temporary.connectionString) : undefined;
    const fixtureDb = dotDb ?? db;
    const heartbeat = heartbeatService(fixtureDb);
    const shutdown = new AbortController();
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    let listener: ReturnType<typeof startRunnerTestServer> | undefined;
    let restoreSecret: (() => void) | undefined;
    let restorePort: (() => void) | undefined;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      shutdown.abort(new Error(`${providerName} chat fixture is closing`));
      restorePort?.();
      await opening.catch(() => {});
      const runs = () => fixtureDb.select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
        .from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f!.company.id));
      try {
        const active = f ? await runs() : [];
        for (const status of ["queued", "running"] as const) {
          for (const run of active.filter(run => run.status === status)) {
            await heartbeat.cancelRun(run.id, "Test complete", { terminationGraceMs: 1_000, suppressImmediateRecovery: true });
          }
        }
        for (const run of f ? await runs() : []) {
          await heartbeat.waitForRunExecutionDrain(run.id, { timeoutMs: 15_000 });
        }
        if (provider === "claude_duet") await heartbeat.drainActiveRunExecutions();
      } finally {
        try {
          await Promise.all([listener?.close(), f?.events.stop()]);
        } finally {
          restoreSecret?.();
          if (dotDb) {
            await dotDb.$client.end({ timeout: 1 });
            expect(() => getAssignedMcpGateway(db)).toThrow("assigned_mcp_gateway_unavailable");
          }
        }
      }
    })();
    onTestFinished(async ({ signal }) => {
      if (signal.aborted) await listener?.close();
      await close();
    }, 45_000);
    const opening = open();
    return opening.catch(async error => {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `${providerName} chat setup and cleanup failed`);
      }
      throw error;
    });

    async function open() {
      const fixtureState = await fixture({ provider }, fixtureDb);
      f = fixtureState;
      shutdown.signal.throwIfAborted();
      if (dotDb) {
        const gateway = createToolGatewayService(dotDb);
        registerAssignedMcpGateway(dotDb, gateway);
        expect(getAssignedMcpGateway(dotDb)).toBe(gateway);
      }
      const broker = dotRunnerBroker(fixtureDb, { heartbeat });
      restorePort = install?.(broker);
      const app = express();
      listener = startRunnerTestServer(app);
      await listener.listening;
      shutdown.signal.throwIfAborted();
      const call = grokTestClient(fixtureState, app, resolveLocalRuntimeApiUrl());
      app.use(actorMiddleware(fixtureDb, { deploymentMode: "authenticated" }));
      app.use("/api", coordinationRoutes(fixtureDb, { heartbeat }));
      app.use(errorHandler);
      const previousSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
      const fixtureSecret = randomBytes(32).toString("hex");
      process.env.PAPERCLIP_AGENT_JWT_SECRET = fixtureSecret;
      restoreSecret = () => {
        if (process.env.PAPERCLIP_AGENT_JWT_SECRET !== fixtureSecret) return;
        if (previousSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
        else process.env.PAPERCLIP_AGENT_JWT_SECRET = previousSecret;
      };
      const submitted = performance.now();
      let collected: number | undefined;
      let issueId: string;
      let wakeCommentId: string | undefined;
      if (origin === "grok" || origin === "duet") {
        const request = { prompt, requestId: randomUUID() };
        const intake = await call(`${prefix}_request_turn`, request);
        if (origin === "duet") {
          expect(await call(`${prefix}_request_turn`, request)).toMatchObject({ issueId: intake.issueId, runId: intake.runId });
        }
        issueId = intake.issueId;
      } else if (origin === "task") {
        const service = issueService(fixtureDb);
        const task = await service.create(fixtureState.company.id, {
          title: "Publish arithmetic result", assigneeAgentId: fixtureState.agent.id,
          createdByUserId: fixtureState.userId, status: "todo",
        });
        const message = await service.addComment(task.id, prompt, { userId: fixtureState.userId }, { clientRequestId: randomUUID() });
        issueId = task.id;
        wakeCommentId = message.id;
        shutdown.signal.throwIfAborted();
        await queueIssueAssignmentWakeup({ heartbeat, issue: task, reason: "issue_assigned", mutation: "update",
          contextSource: "issue.update", requestedByActorType: "user", requestedByActorId: fixtureState.userId,
          requestedByActorCompanyId: fixtureState.company.id, wakeCommentId: message.id, wakeCommentIds: [message.id],
          rethrowOnError: true,
        });
      } else {
        const service = issueService(fixtureDb);
        const chat = await service.create(fixtureState.company.id, {
          title: `Chat with ${providerName}`, assigneeAgentId: fixtureState.agent.id, conversationAgentId: fixtureState.agent.id,
          conversationUserId: fixtureState.userId, createdByUserId: fixtureState.userId, conversationState: "waiting", status: "in_review",
        });
        const message = await service.addComment(chat.id, prompt, { userId: fixtureState.userId }, { clientRequestId: randomUUID() });
        shutdown.signal.throwIfAborted();
        await deliverConversationComments(fixtureDb, chat, heartbeat.wakeup);
        issueId = chat.id;
        wakeCommentId = message.id;
      }
      if (provider === "claude_duet" && origin !== "duet") {
        const inbox = await call("paperclip_duet_inbox", {});
        expect(inbox.pendingPickup).toMatchObject({ runId: expect.any(String) });
        const runId: string = inbox.pendingPickup.runId;
        expect(await heartbeat.getRun(runId)).toMatchObject({ status: "queued", startedAt: null });
        expect(inbox.items).toEqual([]);
        const pickup = () => call("paperclip_duet_pick_up", { runId });
        collected = performance.now();
        await Promise.all([pickup(), pickup()]);
        expect(await fixtureDb.select({ id: dotMailboxItems.id }).from(dotMailboxItems).where(and(
          eq(dotMailboxItems.bindingId, fixtureState.snapshot.bindingId), eq(dotMailboxItems.kind, "pickup")))).toHaveLength(1);
      }
      const assignment = await vi.waitFor(async () => {
        if (shutdown.signal.aborted) return null;
        const [run] = await fixtureDb.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, fixtureState.company.id), eq(heartbeatRuns.agentId, fixtureState.agent.id)));
        if (run && ["failed", "cancelled", "timed_out"].includes(run.status)) {
          return new Error(`${providerName} chat startup failed with ${run.errorCode ?? run.status} (run ${run.id})`);
        }
        const [offered] = await fixtureDb.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.bindingId, fixtureState.snapshot.bindingId));
        expect(offered?.status).toBe("offered");
        return offered!;
      }, { timeout: offerTimeoutMs, interval: 100 });
      shutdown.signal.throwIfAborted();
      if (assignment instanceof Error) throw assignment;
      if (!assignment) throw new Error(`${providerName} chat offer unavailable`);
      if (provider === "openai_dot") {
        await fixtureState.tickDotEvents();
        expect(fixtureState.received.some(event => event.data?.kind === "assignment")).toBe(true);
        expect(JSON.stringify(fixtureState.received)).not.toContain(prompt);
        expect((await call("paperclip_dot_inbox", { after: 0 })).items).toContainEqual(expect.objectContaining({ kind: "assignment", assignmentId: assignment.id }));
      }
      const work = origin === "grok" || provider !== "grok_bot"
        ? await call(`${prefix}_read`, { assignmentId: assignment.id })
        : (await receiveGrokOffer(fixtureState, assignment.id, call, includeAssignment)).work;
      expect(work).toMatchObject({
        text: expect.stringContaining(prompt),
      });
      if (origin === "grok" || origin === "duet") {
        expect(work.requestOrigin).toBe(`${origin}_conversation`);
      } else {
        expect((await heartbeat.getRun(assignment.runId))?.contextSnapshot?.wakeCommentId).toBe(wakeCommentId);
        if (origin === "task") expect(work).not.toHaveProperty("directChatReply");
        else expect(work.directChatReply).toMatchObject({ sender: "pairing_operator", destination: "same_paperclip_chat" });
      }
      const assignmentId = assignment.id;
      const status = (requestId: string) => call(`${prefix}_operation_status`, { assignmentId, requestId });
      shutdown.signal.throwIfAborted();
      const acceptance = accept
        ? await call(`${prefix}_accept`, { assignmentId, requestId: acceptId })
        : { status: "offered" };
      if (accept && acceptance.status !== "accepted") {
        await vi.waitFor(async () => expect(await status(acceptId)).toMatchObject({ status: "accepted" }));
      }

      const readAt = performance.now();
      const recordTiming = () => {
        if (provider !== "claude_duet" || !process.env.PAPERCLIP_DUET_TEST_TIMING) return;
        console.info("Duet synthetic client", { origin, pickupMs: collected && Math.round(collected - submitted),
          offerAndInitialCallsMs: Math.round(readAt - submitted), savedResultMs: Math.round(performance.now() - submitted) });
      };
      shutdown.signal.throwIfAborted();
      return { f: fixtureState, heartbeat, issueId, assignment, assignmentId, acceptance, call, status, work, close, recordTiming };
    }
  }

  it.each([
    ["openai_dot", "targeted"], ["openai_dot", "paged"], ["claude_duet", "paged"],
  ] as const)("returns one %s chat reply after corrections on both sides of acceptance (%s)", async (provider, delivery) => {
    const prefix = provider === "claude_duet" ? "paperclip_duet" : "paperclip_dot";
    const acceptId = randomUUID();
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close, status, recordTiming } =
      await startExternalChatAssignment(provider, "What is ten plus one?", "paperclip", acceptId, false, false, 25_000);
    const { db } = f;
    const service = issueService(db);
    const send = async (body: string) => {
      const issue = (await service.getById(issueId))!;
      const comment = await service.addComment(issueId, body, { userId: f.userId }, { clientRequestId: randomUUID() });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      return comment;
    };
    try {
      const first = await send("Use ten plus two.");
      const accepted = await call(`${prefix}_accept`, { assignmentId, requestId: acceptId });
      if (accepted.status !== "accepted") await vi.waitFor(async () => expect(await status(acceptId)).toMatchObject({ status: "accepted" }));
      const reportId = randomUUID();
      const report = (summary: string, feedbackReceipts: string[] = []) => call(`${prefix}_tool`, {
        assignmentId, requestId: reportId, name: "paperclip_finish", feedbackReceipts,
        arguments: {
          reportedWorkDisposition: "completed", summary,
          completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
            remainingWork: [] }, evidence: [], verification: [],
        },
      });
      const early = await report("Eleven.");
      expect(early).toMatchObject({ status: "feedback_required", comments: [{ id: first.id, body: first.body, receipt: expect.any(String) }] });
      const received = await f.broker.mailbox(f.principal, 0);
      expect(received.items).toContainEqual(expect.objectContaining({ kind: "follow_up", references: { assignmentId, commentId: first.id } }));
      expect(await report("Still eleven.")).toEqual(early);

      const second = await send(delivery === "paged"
        ? `Use ten plus three. ${"Follow-up context 🌿. ".repeat(920)}Final qualifier: use base ten.`
        : `Use ten plus three. ${"Additional context. ".repeat(230)}`);
      const stale = await report("Twelve.", [early.comments[0].receipt]);
      expect(stale).toMatchObject({ status: "feedback_required", commentIds: [first.id, second.id] });
      const read = (cursor?: string) => call(`${prefix}_read_feedback`, {
        assignmentId, commentId: second.id, ...(cursor ? { cursor } : {}),
      });
      let targeted = await read();
      let exactText = targeted.comment.body;
      if (delivery === "paged") {
        expect(targeted).toMatchObject({ comment: { offset: 0 }, nextCursor: expect.any(String) });
        expect(targeted.comment).not.toHaveProperty("receipt");
        expect(await report("Still twelve.", [early.comments[0].receipt])).toEqual(stale);
        for (let page = 0; targeted.nextCursor && page < 20; page++) {
          targeted = await read(targeted.nextCursor);
          expect(targeted.comment.offset).toBe(exactText.length);
          expect(Buffer.byteLength(targeted.comment.body)).toBeLessThanOrEqual(8192);
          exactText += targeted.comment.body;
        }
        expect(targeted.nextCursor).toBeNull();
      }
      expect(exactText).toBe(second.body);
      expect(targeted).toMatchObject({ comment: { id: second.id, updatedAt: expect.any(String), receipt: expect.any(String) } });
      const latest = await report("Thirteen.", [early.comments[0].receipt, targeted.comment.receipt]);
      const reported = latest.status === "pending" ? await vi.waitFor(async () => {
        const receipt = await status(reportId);
        expect(receipt.status).toBe("completed");
        return receipt;
      }) : latest;
      expect(reported).toMatchObject({ status: "completed", isError: false, result: { completionReport: { summary: "Thirteen." } } });
      const finishId = randomUUID();
      await call(`${prefix}_finish`, { assignmentId, requestId: finishId, result: reported.result.completionReport });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await status(reportId)).toMatchObject({ status: "completed", result: reported.result });
      await deliverConversationComments(db, (await service.getById(issueId))!, heartbeat.wakeup);
      expect(await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toEqual([{ status: "succeeded" }]);
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)))).toEqual([{ body: "Thirteen." }]);
      recordTiming();
      const receipts = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, f.agent.id), inArray(agentWakeupRequests.idempotencyKey,
          [first, second].map(comment => `conversation-comment:${comment.id}`))));
      expect(receipts).toEqual(Array(2).fill({ status: "coalesced", runId: assignment.runId }));
      const operations = await db.select({ command: dotRunnerOperations.command }).from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignmentId));
      expect(operations).toHaveLength(3);
      expect(operations.some(row => (row.command.input as { name?: string }).name === "get_task_history")).toBe(false);
    } finally { await close(); }
  }, 70_000);

  it("keeps a queued Duet message dormant across dispatch and cancels it on revoke", async () => {
    const f = await fixture({ provider: "claude_duet" });
    const heartbeat = heartbeatService(db);
    const broker = dotRunnerBroker(db, { heartbeat });
    try {
      const task = await issueService(db).create(f.company.id, {
        title: "Wait for manual pickup", assigneeAgentId: f.agent.id, createdByUserId: f.userId, status: "todo",
      });
      // A warm chat or task comment can claim a run before the normal queue dispatches it.
      const prefetch = await heartbeat.prefetchInteractiveCommentWake({
        companyId: f.company.id, agentId: f.agent.id, issueId: task.id, projectId: null, actorUserId: f.userId,
      });
      expect(prefetch).toMatchObject({ eligible: false, agent: { id: f.agent.id } });
      await queueIssueAssignmentWakeup({ heartbeat, issue: task, reason: "issue_assigned", mutation: "update",
        contextSource: "issue.update", requestedByActorType: "user", requestedByActorId: f.userId,
        requestedByActorCompanyId: f.company.id, rethrowOnError: true });
      const call = grokTestClient(f);
      const { pendingPickup } = await call("paperclip_duet_inbox", {});
      expect(pendingPickup).toMatchObject({ runId: expect.any(String) });
      const { runId } = pendingPickup;
      await heartbeat.resumeQueuedRunsForAgent(f.company.id, f.agent.id);
      expect(await heartbeat.getRun(runId)).toMatchObject({ status: "queued", startedAt: null });
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, runId))).toHaveLength(0);
      await expect(broker.collectDuetWork(f.principal, randomUUID())).rejects.toThrow();
      const [retry] = await db.insert(heartbeatRuns).values({
        companyId: f.company.id, agentId: f.agent.id, scopeKind: "issue", issueId: task.id, invocationSource: "assignment",
        status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 60_000),
        scheduledRetryReason: "runner_revision_wait", scheduledRetryAttempt: 1,
      }).returning({ id: heartbeatRuns.id });
      await broker.revoke(f.company.id, f.agent.id, f.userId, undefined, f.snapshot.bindingId, "claude_duet");
      expect(await heartbeat.getRun(retry!.id)).toMatchObject({ status: "cancelled", startedAt: null });
      await expect(broker.collectDuetWork(f.principal, runId)).rejects.toThrow();
      expect(await heartbeat.getRun(runId)).toMatchObject({ status: "cancelled", startedAt: null });
      await expect(f.oauth.authorizeGrant(f.principal.grant.id)).rejects.toThrow();
    } finally {
      await heartbeat.drainActiveRunExecutions();
      await f.events.stop();
    }
  }, 30_000);

  it.each(["Stop requested", "private task"] as const)("denies late Duet reads and writes on an accepted assignment after %s", async change => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, close } =
      await startExternalChatAssignment("claude_duet", "Return a synthetic progress note.", "task", undefined, false, true, 25_000);
    try {
      expect(await f.broker.read(f.principal, assignmentId)).toMatchObject({ text: expect.stringContaining("synthetic") });
      if (change === "Stop requested") {
        // Stop has durably fenced execution, but its controller is still draining.
        const run = await heartbeat.getRun(assignment.runId);
        await db.update(heartbeatRuns).set({ resultJson: { ...run?.resultJson,
          executionCancellation: { state: "requested", requestedAt: new Date().toISOString() } } })
          .where(eq(heartbeatRuns.id, assignment.runId));
      } else {
        const id = randomUUID();
        await db.insert(authUsers).values({ id, name: "Private owner", email: id + "@example.test", createdAt: new Date(), updatedAt: new Date() });
        await db.insert(companyMemberships).values({ companyId: f.company.id, principalType: "user", principalId: id, membershipRole: "owner", status: "active" });
        await db.update(companyMemberships).set({ membershipRole: "member" }).where(eq(companyMemberships.principalId, f.userId));
        await db.update(issues).set({ visibility: "private", privacyRootIssueId: issueId, createdByUserId: id, responsibleUserId: id })
          .where(eq(issues.id, issueId));
        expect(await f.broker.tasks(f.principal)).toEqual([]);
      }
      await expect(f.broker.read(f.principal, assignmentId)).rejects.toThrow();
      await expect(f.broker.collectDuetWork(f.principal, assignment.runId)).rejects.toThrow();
      const requestId = randomUUID();
      const late = await call.send("paperclip_duet_progress", { assignmentId, requestId, text: "Late update" });
      expect(late.body.result?.isError).toBe(true);
      expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, requestId))).toHaveLength(0);
    } finally { await close(); }
  }, 70_000);

  it.each(["task", "duet"] as const)("saves a Duet report through one Rust Runner and a replayable request (%s)", async origin => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close, status, recordTiming } =
      await startExternalChatAssignment("claude_duet", "Save 17 + 25 = 42 as a task document.", origin, undefined, false, true, 25_000);
    try {
      expect(work.accounting).toEqual({ usage: null, cost: null });
      expect(f.received).toEqual([]);
      expect(work.tools.map((tool: { operationId: string }) => tool.operationId)).not.toContain("call_api");
      const invoke = async (requestId: string, name: string, input: Record<string, unknown>) => {
        const receipt = await call("paperclip_duet_tool", { assignmentId, requestId, name, arguments: input });
        if (receipt.status !== "pending") return receipt;
        return vi.waitFor(async () => {
          const value = await status(requestId);
          expect(value.status).toBe("completed");
          return value;
        }, { timeout: 10_000 });
      };
      const writeId = randomUUID();
      const args = { key: "report", title: "Arithmetic", body: "17 + 25 = 42.", baseRevisionId: null, idempotencyKey: writeId };
      const written = await invoke(writeId, "write_document", args);
      expect(written).toMatchObject({ status: "completed", isError: false });
      expect(await invoke(writeId, "write_document", args)).toEqual(written);
      const report = await invoke(randomUUID(), "paperclip_finish", {
        reportedWorkDisposition: "completed", summary: "Saved the arithmetic report.",
        completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
          remainingWork: [] }, evidence: [], verification: [{ commandOrCheck: "17 + 25", status: "pass" }],
      });
      expect(report).toMatchObject({ status: "completed", isError: false });
      await call("paperclip_duet_finish", { assignmentId, requestId: randomUUID(), result: report.result.completionReport });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ status: heartbeatRuns.status, driver: heartbeatRuns.driverKind }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, f.agent.id))).toEqual([{ status: "succeeded", driver: "claude_duet_mcp" }]);
      expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.company.id))).toEqual([{ id: issueId }]);
      expect((await documentService(db).getIssueDocumentByKey(issueId, "report"))?.body).toBe(args.body);
      recordTiming();
      expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).toMatchObject({ wakeVerified: false, assignment: null });
    } finally { await close(); }
  }, 70_000);

  it.each(["structured correction", "mailbox before wake"] as const)("withholds a stale Dot reply (%s)", async (scenario) => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close, status } =
      await startExternalChatAssignment("openai_dot", "Answer ten plus one.", "paperclip", undefined, false, true, 25_000);
    const { db } = f;
    let successorRunId: string | undefined;
    try {
      const service = issueService(db);
      const sendCorrection = () => service.addComment(issueId, "Correction: answer ten plus four.", { userId: f.userId },
        { clientRequestId: randomUUID(), ...(scenario === "structured correction" ? { kvLabels: { qa: "structured-correction" } } : {}) });
      const deliver = async () => deliverConversationComments(db, (await service.getById(issueId))!, heartbeat.wakeup);
      let correction;
      if (scenario === "structured correction") {
        correction = await sendCorrection();
        await deliver();
      }
      const reportId = randomUUID();
      const initial = await call("paperclip_dot_tool", {
        assignmentId, requestId: reportId, name: "paperclip_finish",
        arguments: { reportedWorkDisposition: "completed", summary: "Eleven.",
          completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
            remainingWork: [] }, evidence: [], verification: [] },
      });
      const reported = initial.status === "pending" ? await vi.waitFor(async () => {
        const receipt = await status(reportId);
        expect(receipt.status).toBe("completed");
        return receipt;
      }) : initial;
      expect(reported).toMatchObject({ status: "completed", isError: false });
      const finishInput = { assignmentId, requestId: randomUUID(), result: reported.result.completionReport };
      if (!correction) {
        correction = await sendCorrection();
        expect(await call("paperclip_dot_finish", finishInput)).toMatchObject({ status: "follow_up_pending" });
        await f.tickDotEvents();
        expect((await f.broker.mailbox(f.principal)).items).toContainEqual(expect.objectContaining({
          assignmentId, kind: "follow_up", references: { assignmentId, commentId: correction.id },
        }));
        expect(await call("paperclip_dot_finish", finishInput)).toMatchObject({ status: "follow_up_pending" });
        expect(await db.select({ id: dotRunnerOperations.id }).from(dotRunnerOperations)
          .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), eq(dotRunnerOperations.requestId, finishInput.requestId)))).toEqual([]);
        await deliver();
      }
      await call("paperclip_dot_finish", finishInput);
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ id: issueComments.id }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)))).toEqual([]);
      const nextId = await vi.waitFor(async () => {
        const next = await db.select({ id: heartbeatRuns.id, context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.nativeIssueId, issueId), eq(heartbeatRuns.agentId, f.agent.id), sql`${heartbeatRuns.id} <> ${assignment.runId}`));
        successorRunId = next[0]?.id;
        expect(next).toEqual([{ id: expect.any(String), context: expect.objectContaining({ wakeCommentId: correction!.id }) }]);
        const [offer] = await db.select({ id: dotRunnerAssignments.id, status: dotRunnerAssignments.status }).from(dotRunnerAssignments)
          .where(eq(dotRunnerAssignments.runId, next[0]!.id));
        expect(offer?.status).toBe("offered");
        return offer!.id;
      }, { timeout: 25_000 });
      expect((await call("paperclip_dot_read", { assignmentId: nextId })).text).toContain(correction.body);
      const references = await db.select({ references: dotMailboxItems.references }).from(dotMailboxItems)
        .where(and(eq(dotMailboxItems.assignmentId, assignmentId), eq(dotMailboxItems.kind, "follow_up")));
      expect(references).toEqual([{ references: { assignmentId, commentId: correction.id } }]);
    } finally {
      try {
        if (successorRunId) {
          await heartbeat.cancelRun(successorRunId, "Test complete");
          await heartbeat.waitForRunExecutionDrain(successorRunId);
        }
      } finally { await close(); }
    }
  }, 70_000);

  it("returns a delayed Grok acceptance in one connected call without a pending receipt", async () => {
    const acceptId = randomUUID();
    const held = holdGrokOperation(acceptId);
    const chat = await startGrokChatAssignment("What is 31 plus 14?", { accept: false, install: held.install });
    try {
      const [acceptance] = await Promise.all([
        chat.call("paperclip_grok_accept", { assignmentId: chat.assignmentId, requestId: acceptId }),
        (async () => {
          try {
            await held.waitForForward();
            await delay(2_000); // test-budget:allow-sleep: Keep the real Runner beyond the short operation deadline.
          } finally {
            held.release();
          }
        })(),
      ]);
      expect(acceptance).toMatchObject({ status: "accepted" });
      expect(await db.select({ pending: dotRunnerOperations.pendingReturnedAt })
        .from(dotRunnerOperations).where(and(eq(dotRunnerOperations.assignmentId, chat.assignmentId),
          eq(dotRunnerOperations.requestId, acceptId)))).toEqual([{ pending: null }]);
    } finally {
      await chat.close();
    }
  }, 70_000);

  it("returns Grok split-report and task-context receipts from their connected tool calls", async () => {
    const requestId = randomUUID();
    const held = holdGrokOperation(requestId);
    const { issueId, assignmentId, call, work, close } =
      await startGrokChatAssignment("What is thirteen plus twenty-nine?", { install: held.install });
    try {
      const context = await call("paperclip_grok_tool", { assignmentId, requestId: randomUUID(), name: "get_task_context", arguments: {} });
      expect(context).toMatchObject({ status: "completed", isError: false, result: { activeTask: { id: issueId } } });
      const summary = "Thirteen plus twenty-nine is forty-two.";
      const report = { assignmentId, requestId, name: "paperclip_finish", arguments: {
        reportedWorkDisposition: "completed", summary, completionClaim: {
          contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
          remainingWork: [],
        }, evidence: [], verification: [],
      } };
      const [reported] = await Promise.all([
        call("paperclip_grok_tool", report),
        (async () => {
          try {
            await held.waitForForward();
            await delay(1_800); // test-budget:allow-sleep: Hold the real Runner past the short receipt deadline.
          } finally {
            held.release();
          }
        })(),
      ]);
      expect(reported).toMatchObject({ status: "completed", isError: false,
        result: { accepted: true, completionReport: { summary } } });
      expect(await db.select({ pending: dotRunnerOperations.pendingReturnedAt, observed: dotRunnerOperations.observedAt })
        .from(dotRunnerOperations).where(and(eq(dotRunnerOperations.assignmentId, assignmentId),
          eq(dotRunnerOperations.requestId, requestId)))).toEqual([{ pending: null, observed: expect.any(Date) }]);
      expect(await call("paperclip_grok_tool", report)).toEqual(reported);
    } finally {
      await close();
    }
  }, 30_000);

  function grokChatReplyInput(assignmentId: string, requestId: string, reportRequestId: string,
    work: Awaited<ReturnType<typeof startGrokChatAssignment>>["work"], summary: string) {
    return { assignmentId, requestId, name: "paperclip_grok_report_and_finish", arguments: { reportRequestId, report: {
      name: "paperclip_finish", arguments: {
        reportedWorkDisposition: "completed", summary, completionClaim: {
          contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
          remainingWork: [],
        }, evidence: [], verification: [],
      },
    } } };
  }

  it("accepts an explicit short Grok contract claim without a model-authored report or operation IDs", async () => {
    const { heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment("What is 58 minus 16?", { includeAssignment: "default", accept: false });
    try {
      const answer = "42";
      expect(work.replyCall).toEqual({
        assignmentId, requestId: assignmentId, name: "paperclip_grok_accept_and_reply",
        arguments: { summary: "", satisfiedContract: work.completionContract.revision },
      });
      const input = { ...work.replyCall, arguments: { ...work.replyCall.arguments, summary: answer } };
      for (const invalid of [
        { summary: answer }, { ...input.arguments, satisfiedContract: "wrong" },
        { ...input.arguments, evidence: ["unverified"] }, { ...input.arguments, summary: " " },
      ]) {
        expect((await call.send("paperclip_grok_tool", { ...input, arguments: invalid })).body.result).toMatchObject({ isError: true });
      }
      const operations = () => db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId));
      expect(await operations()).toEqual([]);
      expect(await call("paperclip_grok_tool", input)).toMatchObject({ phase: "finish", status: "completed" });
      expect(await status(assignmentId)).toMatchObject({ status: "completed" });
      const receipts = await operations();
      expect(receipts).toHaveLength(3);
      expect(new Set(receipts.map(row => row.id)).size).toBe(3);
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: answer }]);
    } finally {
      await close();
    }
  }, 30_000);

  it("accepts and publishes one compact Grok direct-chat reply through the existing tool envelope", async () => {
    const acceptRequestId = randomUUID(), finishRequestId = randomUUID(), reportRequestId = randomUUID();
    const { heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment("What is twenty-one plus twenty-one?", { acceptId: acceptRequestId, includeAssignment: "default", accept: false });
    try {
      expect(work).toMatchObject({ offerView: "compact_direct_chat", replyReport: { name: "paperclip_finish" } });
      const answer = "Twenty-one plus twenty-one is forty-two.";
      const reply = grokChatReplyInput(assignmentId, finishRequestId, reportRequestId, work, answer);
      const input = { ...reply, name: "paperclip_grok_accept_and_reply", arguments: { ...reply.arguments, acceptRequestId } };
      const invalid = { ...input, arguments: { ...input.arguments, report: {
        ...input.arguments.report, arguments: { ...input.arguments.report.arguments, evidence: [{ id: "must-not-be-evidence" }] },
      } } };
      expect((await call.send("paperclip_grok_tool", invalid)).body.result).toMatchObject({ isError: true });
      const stale = structuredClone(input);
      stale.arguments.report.arguments.completionClaim.contractRevision = "stale-revision";
      expect((await call.send("paperclip_grok_tool", stale)).body.result).toMatchObject({ isError: true });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), inArray(dotRunnerOperations.requestId,
          [acceptRequestId, reportRequestId, finishRequestId])))).toEqual([]);
      const result = await call("paperclip_grok_tool", input);
      expect(result).toMatchObject({ phase: "finish", status: "completed" });
      expect(await status(acceptRequestId)).toMatchObject({ status: "accepted" });
      expect(await status(reportRequestId)).toMatchObject({ status: "completed", isError: false,
        result: { completionReport: { summary: answer } } });
      expect(await status(finishRequestId)).toMatchObject({ status: "completed" });
      const altered = { ...input, arguments: { ...input.arguments, report: {
        ...input.arguments.report, arguments: { ...input.arguments.report.arguments, summary: "A conflicting answer." },
      } } };
      expect((await call.send("paperclip_grok_tool", altered)).body.result).toMatchObject({ isError: true });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: answer }]);
      expect(await status(finishRequestId)).toMatchObject({ status: "completed" });
    } finally { await close(); }
  }, 30_000);

  it("rejects the accept-and-reply shortcut for an already accepted assigned task", async () => {
    const acceptId = randomUUID();
    const { assignmentId, call, work, close } =
      await startGrokChatAssignment("What is nineteen plus twenty-three?", { origin: "task", acceptId, accept: false });
    try {
      expect(await call("paperclip_grok_accept", { assignmentId, requestId: acceptId })).toMatchObject({ status: "accepted" });
      expect(work.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ operationId: "search_tasks" }),
        expect.objectContaining({ operationId: "get_task" }),
      ]));
      const acceptRequestId = acceptId, finishRequestId = randomUUID(), reportRequestId = randomUUID();
      const reply = grokChatReplyInput(assignmentId, finishRequestId, reportRequestId, work, "Forty-two.");
      const input = { ...reply, name: "paperclip_grok_accept_and_reply", arguments: { ...reply.arguments, acceptRequestId } };
      const denied = await call.send("paperclip_grok_tool", input);
      expect(denied.body.result).toMatchObject({ isError: true });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), inArray(dotRunnerOperations.requestId,
          [acceptRequestId, reportRequestId, finishRequestId])))).toEqual([{ requestId: acceptId }]);
    } finally { await close(); }
  }, 30_000);

  it("returns the governed Grok report and finish through the existing tool envelope", async () => {
    const requestId = randomUUID(), reportRequestId = randomUUID();
    const held = holdGrokOperation(requestId);
    const { assignmentId, assignment, issueId, acceptance, call, status, work, heartbeat, close } =
      await startGrokChatAssignment("What is three times fifteen?", { includeAssignment: true, install: held.install });
    try {
      expect(acceptance).toMatchObject({ status: "accepted", feedback: { status: "clear" },
        completionInstructions: expect.stringContaining('name: "paperclip_grok_report_and_finish"') });
      expect(acceptance.completionInstructions).toContain("If the offer supplies replyReport, verify the completion criteria");
      expect(acceptance.completionInstructions).toContain("set its arguments.summary to your exact reply, and fill in its completion claim");
      const summary = "Forty-five.";
      const input = grokChatReplyInput(assignmentId, requestId, reportRequestId, work, summary);
      const invalid = await call.send("paperclip_grok_tool", {
        ...input, arguments: { ...input.arguments, reportRequestId: requestId },
      });
      expect(invalid.body.result).toMatchObject({ isError: true });
      const [finished] = await Promise.all([
        call("paperclip_grok_tool", input),
        (async () => {
          try {
            await held.waitForForward();
            await delay(1_800); // test-budget:allow-sleep: Exercise the connected finish wait past the short operation deadline.
          } finally { held.release(); }
        })(),
      ]);
      expect(finished).toMatchObject({ phase: "finish", status: "completed" });
      expect(await status(reportRequestId)).toMatchObject({ status: "completed", isError: false,
        result: { completionReport: { summary } } });
      expect(await status(requestId)).toMatchObject({ status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: summary }]);
    } finally {
      await close();
    }
  }, 30_000);

  it("requires the current feedback receipt for the short Grok reply", async () => {
    const { f, heartbeat, issueId, assignmentId, assignment, call, work, close } =
      await startGrokChatAssignment("What is ten plus one?", { includeAssignment: "default", accept: false });
    try {
      const issue = (await issueService(db).getById(issueId))!;
      const correction = await issueService(db).addComment(issueId, "Use ten plus two.",
        { userId: f.userId }, { clientRequestId: randomUUID() });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      expect(work.replyCall).toMatchObject({ assignmentId, name: "paperclip_grok_accept_and_reply" });
      const reply = (summary: string, feedbackReceipt?: string) => ({
        ...work.replyCall, arguments: { ...work.replyCall.arguments, summary, feedbackReceipt },
      });
      const stale = await call("paperclip_grok_tool", reply("Eleven."));
      expect(stale).toMatchObject({ phase: "feedback", status: "feedback_required", feedbackReceipt: expect.any(String),
        comments: [{ id: correction.id, body: correction.body }],
      });
      const canary = "compact-test-canary";
      await db.update(issueComments).set({ body: `Authorization: Bearer ${canary}` })
        .where(eq(issueComments.id, correction.id));
      const protectedFeedback = await call("paperclip_grok_tool", reply("Twelve.", stale.feedbackReceipt));
      expect(protectedFeedback).toMatchObject({ phase: "feedback", status: "feedback_required" });
      expect(protectedFeedback).not.toHaveProperty("comments");
      expect(protectedFeedback).not.toHaveProperty("feedbackReceipt");
      expect(JSON.stringify(protectedFeedback)).not.toContain(canary);

      const registered = "staging-private-value";
      await createRunSecretRedactionRegistry(db).register(f.company.id, assignment.runId, registered);
      await db.update(issueComments).set({ body: "a".repeat(3995) + registered + "b".repeat(5200) })
        .where(eq(issueComments.id, correction.id));
      const protectedPage = await call("paperclip_grok_tool", reply("Twelve.", stale.feedbackReceipt));
      expect(protectedPage).toMatchObject({ status: "feedback_required", message: expect.stringContaining("protected text") });
      expect(protectedPage).not.toHaveProperty("chunk");
      expect(protectedPage).not.toHaveProperty("nextCursor");
      expect(protectedPage).not.toHaveProperty("feedbackReceipt");
      await db.update(issueComments).set({ body: registered }).where(eq(issueComments.id, correction.id));
      const protectedInline = await call("paperclip_grok_tool", reply("Twelve.", stale.feedbackReceipt));
      expect(protectedInline).not.toHaveProperty("comments");
      expect(JSON.stringify(protectedInline)).not.toContain(registered);

      const references = issueReferenceService(db);
      const externalObjects = externalObjectService(db);
      const queuedComments = createQueuedCommentQueue(db, {
        syncCommentReferences: references.syncComment,
        deleteCommentReferenceSource: references.deleteCommentSource,
        syncCommentExternalObjectsSafely: externalObjects.syncCommentSafely,
      });
      const actor = { actorType: "user" as const, actorId: f.userId, agentId: null, runId: null, agentApiKeyId: null };
      const queue = await queuedComments.readBoardQueue({ executor: db, issue, actor,
        resolveActiveRun: () => heartbeat.getRun(assignment.runId),
      });
      expect(queue.entries).toContainEqual(expect.objectContaining({ canEdit: true,
        comment: expect.objectContaining({ id: correction.id }),
      }));
      if (!queue.queueId) throw new Error("Expected a pending correction queue");
      const editedBody = "Use ten plus three.";
      const editedAt = new Date(Math.max(Date.now(), correction.updatedAt.getTime() + 1));
      const { queue: editedQueue } = await queuedComments.editQueuedComment({
        issue, actor, queueId: queue.queueId, revision: queue.revision,
        commentId: correction.id, body: editedBody, now: editedAt,
      });
      expect(editedQueue.entries).toContainEqual(expect.objectContaining({
        comment: expect.objectContaining({ id: correction.id, body: editedBody, updatedAt: editedAt }),
      }));
      const current = await call("paperclip_grok_tool", reply("Twelve.", stale.feedbackReceipt));
      expect(current).toMatchObject({ phase: "feedback", status: "feedback_required", feedbackReceipt: expect.any(String),
        comments: [{ id: correction.id, body: editedBody, updatedAt: editedAt.toISOString() }],
      });
      expect(current.feedbackReceipt).not.toBe(stale.feedbackReceipt);
      const finished = await call("paperclip_grok_tool", reply("Thirteen.", current.feedbackReceipt));
      expect(finished).toMatchObject({ phase: "finish", status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(eq(issueComments.createdByRunId, assignment.runId))).toEqual([{ body: "Thirteen." }]);
      const commands = await db.select({ command: dotRunnerOperations.command }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId));
      expect(commands).toHaveLength(3);
      expect(commands).toEqual(expect.arrayContaining([
          { command: expect.objectContaining({ action: "accept" }) },
          { command: expect.objectContaining({ action: "tool", input: expect.objectContaining({ name: "paperclip_finish" }) }) },
          { command: expect.objectContaining({ action: "finish" }) },
        ]));
    } finally { await close(); }
  }, 30_000);

  it.each(["short", "5000-character"])("does not replay Grok chat corrections delivered on both sides of acceptance (%s)", async (size) => {
    const { f, heartbeat, issueId, assignment, call, work, close } =
      await startGrokChatAssignment("What is ten plus one?", { includeAssignment: "default", accept: false });
    const service = issueService(db);
    const runs = () => db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.agentId, f.agent.id)));
    try {
      const send = async (body: string) => {
        const issue = (await service.getById(issueId))!;
        const comment = await service.addComment(issueId, body, { userId: f.userId }, { clientRequestId: randomUUID() });
        await deliverConversationComments(db, issue, heartbeat.wakeup);
        return comment;
      };
      const reply = (summary: string, feedbackReceipt?: string) => call("paperclip_grok_tool", {
        ...work.replyCall, arguments: { ...work.replyCall.arguments, summary, feedbackReceipt },
      });

      const first = await send("Use ten plus two.");
      const initialFeedback = await reply("Eleven.");
      expect(initialFeedback).toMatchObject({ phase: "feedback", status: "feedback_required",
        feedbackReceipt: expect.any(String), comments: [{ id: first.id, body: first.body }] });
      const [accepted] = await db.select({ status: dotRunnerAssignments.status }).from(dotRunnerAssignments)
        .where(eq(dotRunnerAssignments.id, assignment.id));
      expect(accepted?.status).toBe("accepted");

      const finalInstruction = "Use ten plus three.";
      const body = size === "short" ? finalInstruction
        : "Notes ☃ ".repeat(625).slice(0, 5000 - finalInstruction.length) + finalInstruction;
      const second = await send(body);
      const latestFeedback = await reply("Twelve.", initialFeedback.feedbackReceipt);
      expect(latestFeedback).toMatchObject({ phase: "feedback", status: "feedback_required",
        feedbackReceipt: expect.any(String), comments: [{ id: first.id, body: first.body }, { id: second.id, body }] });
      expect(latestFeedback.feedbackReceipt).not.toBe(initialFeedback.feedbackReceipt);
      expect(await reply("Thirteen.", latestFeedback.feedbackReceipt)).toMatchObject({ phase: "finish", status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });

      await deliverConversationComments(db, (await service.getById(issueId))!, heartbeat.wakeup);

      expect(await runs()).toEqual([{ id: assignment.runId, status: "succeeded" }]);
      const keys = [first, second].map(({ id }) => `conversation-comment:${id}`).sort();
      expect(await db.select({ idempotencyKey: agentWakeupRequests.idempotencyKey,
        status: agentWakeupRequests.status, runId: agentWakeupRequests.runId }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.companyId, f.company.id), inArray(agentWakeupRequests.idempotencyKey, keys)))
        .orderBy(agentWakeupRequests.idempotencyKey)).toEqual(keys.map(idempotencyKey => ({
        idempotencyKey, status: "coalesced", runId: assignment.runId,
      })));
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id))))
        .toEqual([{ body: "Thirteen." }]);
    } finally {
      try {
        for (const run of await runs()) {
          if (run.id === assignment.runId) continue;
          if (["queued", "running"].includes(run.status)) await heartbeat.cancelRun(run.id, "Test complete");
          await heartbeat.waitForRunExecutionDrain(run.id);
        }
      } finally { await close(); }
    }
  }, 30_000);

  it.each([
    { kind: "batch beyond the inline limit", bodies: ["Use eleven plus two.", "Here are more details.", "The final note."], size: 3000, completeHistory: true },
    { kind: "single oversized comment", bodies: ["Use eleven plus two."], size: 9000, completeHistory: false },
    { kind: "multibyte comment beyond the history byte limit", bodies: ["Use eleven plus two."], size: 3000, completeHistory: false },
  ])("leaves a $kind unread until the bot has the exact feedback", async ({ bodies, size, completeHistory }) => {
    const { f, heartbeat, issueId, assignmentId, assignment, call, work, close } =
      await startGrokChatAssignment("What is eleven plus one?");
    try {
      const issue = (await issueService(db).getById(issueId))!;
      const corrections = [];
      for (const [index, body] of bodies.entries()) {
        const text = completeHistory ? `${body} ${String(index).repeat(size)}`
          : size < 4000 ? "雪".repeat(size) + body : "a".repeat(3999) + "🌙" + "b".repeat(size - 4001) + body;
        corrections.push(await issueService(db).addComment(issueId, text,
          { userId: f.userId }, { clientRequestId: randomUUID() }));
      }
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      const requestId = randomUUID(), reportRequestId = randomUUID();
      const blocked = await call("paperclip_grok_tool", grokChatReplyInput(assignmentId, requestId, reportRequestId, work, "Twelve."));
      expect(blocked).toMatchObject({ phase: "feedback", status: "feedback_required" });
      if (completeHistory) expect(blocked.message).toContain("Read get_task_history once");
      else expect(blocked.nextCursor).toEqual(expect.any(String));
      expect(blocked).not.toHaveProperty("comments");
      expect(blocked).not.toHaveProperty("feedbackReceipt");
      const wakes = () => db.select({ idempotencyKey: agentWakeupRequests.idempotencyKey,
        status: agentWakeupRequests.status, runId: agentWakeupRequests.runId }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.companyId, f.company.id),
          sql`${agentWakeupRequests.payload}->>'dotAssignmentFollowUp' = ${assignmentId}`))
        .orderBy(agentWakeupRequests.idempotencyKey);
      const keys = corrections.map(({ id }) => `conversation-comment:${id}`).sort();
      const pending = keys.map(idempotencyKey => ({ idempotencyKey, status: "deferred_issue_execution", runId: null }));
      expect(await wakes()).toEqual(pending);
      const history = await call("paperclip_grok_tool", { assignmentId, requestId: randomUUID(), name: "get_task_history", arguments: {} });
      expect(history).toMatchObject({ status: "completed", isError: false, result: {
        comments: expect.arrayContaining(corrections.map(({ id, body }) => expect.objectContaining({
          id, body: completeHistory ? body : expect.stringContaining("…[truncated]"),
        }))),
      } });
      const revised = grokChatReplyInput(assignmentId, requestId, reportRequestId, work, "Thirteen.");
      if (!completeHistory) {
        expect(await wakes()).toEqual(pending);
        const readPage = (feedbackCursor: string) => call("paperclip_grok_tool", {
          ...revised, arguments: { ...revised.arguments, feedbackCursor },
        });
        const edited = corrections[0]!.body.replace("Use eleven", "Updated. Use eleven");
        await db.update(issueComments).set({ body: edited }).where(eq(issueComments.id, corrections[0]!.id));
        let page = await readPage(blocked.nextCursor);
        expect(page).toMatchObject({ message: expect.stringContaining("Discard"), chunk: { offset: 0 } });
        expect(page.nextCursor).not.toBe(blocked.nextCursor);
        expect(page.nextCursor).toEqual(expect.any(String));
        let text = "";
        for (let i = 0; i < 10; i++) {
          expect(page.chunk).toMatchObject({ id: corrections[0]!.id, offset: text.length });
          expect(page.chunk.body.isWellFormed()).toBe(true);
          text += page.chunk.body;
          if (!page.nextCursor) break;
          expect(page).not.toHaveProperty("feedbackReceipt");
          const next = await readPage(page.nextCursor);
          if (i === 0) expect(await readPage(page.nextCursor)).toEqual(next);
          page = next;
        }
        expect(text).toBe(edited);
        expect(page.feedbackReceipt).toEqual(expect.any(String));
        expect(await wakes()).toEqual(pending);
        expect(await call("paperclip_grok_tool", { ...revised, arguments: {
          ...revised.arguments, feedbackReceipt: page.feedbackReceipt,
        } })).toMatchObject({ phase: "finish", status: "completed" });
      } else {
        expect(await call("paperclip_grok_tool", revised)).toMatchObject({ phase: "finish", status: "completed" });
      }
      expect(await wakes()).toEqual(keys.map(idempotencyKey => ({ idempotencyKey, status: "coalesced", runId: assignment.runId })));
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(eq(issueComments.createdByRunId, assignment.runId))).toEqual([{ body: "Thirteen." }]);
    } finally { await close(); }
  }, 30_000);

  it.each(["compact", "separately accepted", "standalone receipt"] as const)(
    "withholds a stale Grok reply after a pending report when finishing via %s",
    async (finishPath) => {
    const acceptId = randomUUID(), requestId = randomUUID(), reportRequestId = randomUUID();
    const held = holdGrokOperation(reportRequestId);
    const separatelyAccepted = finishPath === "separately accepted";
    const { f, heartbeat, issueId, assignmentId, assignment, acceptance, call, status, work, close } =
      await startGrokChatAssignment("What is twenty-six plus six?", {
        acceptId, includeAssignment: "default", accept: separatelyAccepted, install: held.install,
      });
    const combinedReply = (summary: string, feedbackReceipt?: string) => {
      const reply = grokChatReplyInput(assignmentId, requestId, reportRequestId, work, summary);
      if (separatelyAccepted) return { ...reply, arguments: { ...reply.arguments, feedbackReceipt } };
      return { ...reply, name: "paperclip_grok_accept_and_reply",
        arguments: { ...reply.arguments, acceptRequestId: acceptId, feedbackReceipt } };
    };
    let successorId: string | undefined;
    try {
      expect(acceptance).toMatchObject({ status: separatelyAccepted ? "accepted" : "offered" });
      const issue = (await issueService(db).getById(issueId))!;
      const resume = Promise.withResolvers<void>();
      const reachedCheckpoint = Promise.withResolvers<void>();
      let checkpointReached = false;
      const publish = dotFeedback.publishDeferredGrokChatFeedback;
      const checkpoint = vi.spyOn(dotFeedback, "publishDeferredGrokChatFeedback").mockImplementation(async (...args) => {
        await publish(...args);
        if (args[3] !== assignmentId || checkpointReached) return;
        checkpointReached = true;
        reachedCheckpoint.resolve();
        await resume.promise;
      });
      const releaseCheckpoint = () => {
        resume.resolve();
        if (dotFeedback.publishDeferredGrokChatFeedback === checkpoint) checkpoint.mockRestore();
      };
      onTestFinished(releaseCheckpoint);
      const operations = () => db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), inArray(dotRunnerOperations.requestId, [requestId, reportRequestId])));
      const stale = combinedReply("Twenty-six plus six is thirty-two.");
      const [blocked, correction] = await Promise.all([
        call("paperclip_grok_tool", stale),
        (async () => {
          try {
            await Promise.race([reachedCheckpoint.promise, resume.promise]);
            expect(checkpointReached).toBe(true);
            const comment = await issueService(db).addComment(issueId, "Correction: use twenty-seven plus six.",
              { userId: f.userId }, { clientRequestId: randomUUID() });
            await deliverConversationComments(db, issue, heartbeat.wakeup);
            expect((await f.broker.mailbox(f.principal)).items).toContainEqual(expect.objectContaining({
              assignmentId, kind: "follow_up", references: expect.objectContaining({ commentId: comment.id }),
            }));
            return comment;
          } finally { resume.resolve(); }
        })(),
      ]).finally(releaseCheckpoint);
      expect(blocked).toMatchObject({ phase: "feedback", status: "feedback_required",
        feedbackReceipt: expect.any(String), comments: [{ id: correction.id, body: correction.body, updatedAt: expect.any(String) }],
        message: expect.stringContaining("feedbackReceipt"),
      });
      expect(await operations()).toEqual([]);
      expect(await status(acceptId)).toMatchObject({ status: "accepted" });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), sql`${dotRunnerOperations.command}->>'action' = 'accept'`)))
        .toEqual([{ requestId: acceptId }]);
      const wake = async () => (await db.select().from(agentWakeupRequests).where(
        eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${correction.id}`)))[0];
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });

      const lostFeedback = await call.send("paperclip_grok_tool", stale).set("X-Test-Drop-Response", "1")
        .then(() => null, (error: NodeJS.ErrnoException) => error.code);
      expect(lostFeedback).toBe("ECONNRESET");
      expect(await call("paperclip_grok_tool", stale)).toEqual(blocked);
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });

      const midCorrection = await issueService(db).addComment(issueId,
        "Correction: use twenty-eight plus six.", { userId: f.userId }, { clientRequestId: randomUUID() });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      const updated = await call("paperclip_grok_tool",
        combinedReply("Twenty-seven plus six is thirty-three.", blocked.feedbackReceipt));
      expect(updated).toMatchObject({ phase: "feedback", status: "feedback_required", feedbackReceipt: expect.any(String),
        comments: [
          { id: correction.id, body: correction.body },
          { id: midCorrection.id, body: midCorrection.body },
        ],
      });
      expect(updated.feedbackReceipt).not.toBe(blocked.feedbackReceipt);
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });
      expect(await operations()).toEqual([]);

      const input = combinedReply("Twenty-eight plus six is thirty-four.", updated.feedbackReceipt);
      try {
        const [pending] = await Promise.all([
          call("paperclip_grok_tool", input),
          held.waitForForward().then(() => held.setDisconnected(true)),
        ]);
        expect(pending).toMatchObject({ phase: "report", status: "pending", requestId: reportRequestId, finishRequestId: requestId });
        expect(await wake()).toMatchObject({ status: "coalesced", runId: assignment.runId });
        expect(await operations()).toEqual([{ requestId: reportRequestId }]);
      } finally {
        held.setDisconnected(false);
        held.release();
      }
      await vi.waitFor(async () => expect(await status(reportRequestId)).toMatchObject({ status: "completed", isError: false }),
        { timeout: 8_000 });
      const issueAfterReport = (await issueService(db).getById(issueId))!;
      const lateCorrection = await issueService(db).addComment(issueId,
        "Correction: use twenty-nine plus six.", { userId: f.userId }, { clientRequestId: randomUUID() });
      if (finishPath === "standalone receipt") {
        const finish = () => call("paperclip_grok_finish", { assignmentId, requestId, reportRequestId });
        expect(await finish()).toMatchObject({ status: "follow_up_pending" });
        await f.events.tick();
        expect(await finish()).toMatchObject({ status: "follow_up_pending" });
        expect(await operations()).toEqual([{ requestId: reportRequestId }]);
      }
      await deliverConversationComments(db, issueAfterReport, heartbeat.wakeup);
      expect((await f.broker.mailbox(f.principal)).items).toContainEqual(expect.objectContaining({
        assignmentId, kind: "follow_up", references: expect.objectContaining({ commentId: lateCorrection.id }),
      }));

      const finish = finishPath === "standalone receipt"
        ? call.send("paperclip_grok_finish", { assignmentId, requestId, reportRequestId })
        : call.send("paperclip_grok_tool", input);
      const lost = await finish.set("X-Test-Drop-Response", "1")
        .then(() => null, (error: NodeJS.ErrnoException) => error.code);
      expect(lost).toBe("ECONNRESET");
      await vi.waitFor(async () => expect(await status(requestId)).toMatchObject({ status: "completed" }), { timeout: 8_000 });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ id: issueComments.id, body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([]);
      const repeated = finishPath === "standalone receipt";
      const nextOffer = async (commentId: string) => vi.waitFor(async () => {
        const [next] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.agentId, f.agent.id),
          eq(heartbeatRuns.nativeIssueId, issueId), sql`${heartbeatRuns.contextSnapshot}->>'wakeCommentId' = ${commentId}`));
        successorId = next?.id;
        const [offer] = next ? await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, next.id)) : [];
        expect(offer?.status).toBe("offered");
        return offer!;
      }, { timeout: 18_000 });
      const acceptRecovery = async (id: string) => {
        const offer = await call("paperclip_grok_read", { assignmentId: id });
        expect(offer).not.toHaveProperty("directChatReply");
        expect(offer.text).toContain("What is twenty-six plus six?");
        expect(offer.text).toContain("Correction: use twenty-seven plus six.");
        expect(offer.text).toContain("Correction: use twenty-nine plus six.");
        expect(await call("paperclip_grok_accept", { assignmentId: id, requestId: randomUUID() }))
          .toMatchObject({ status: "accepted" });
        return offer;
      };
      let successor = await nextOffer(lateCorrection.id);
      let successorWork = await acceptRecovery(successor.id);
      let finalSummary = "Twenty-nine plus six is thirty-five.";
      if (repeated) {
        const reportId = randomUUID(), finishId = randomUUID();
        const report = grokChatReplyInput(successor.id, finishId, reportId, successorWork, finalSummary).arguments.report;
        await call("paperclip_grok_tool", { assignmentId: successor.id, requestId: reportId, ...report });
        await vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", {
          assignmentId: successor.id, requestId: reportId,
        })).toMatchObject({ status: "completed", isError: false }), { timeout: 8_000 });
        const last = await issueService(db).addComment(issueId, "Final correction: use thirty plus six.",
          { userId: f.userId }, { clientRequestId: randomUUID() });
        const finishAgain = () => call("paperclip_grok_finish", {
          assignmentId: successor.id, requestId: finishId, reportRequestId: reportId,
        });
        expect(await finishAgain()).toMatchObject({ status: "follow_up_pending" });
        await deliverConversationComments(db, (await issueService(db).getById(issueId))!, heartbeat.wakeup);
        const pendingWake = () => db.select({ payload: agentWakeupRequests.payload, status: agentWakeupRequests.status })
          .from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${last.id}`));
        expect(await pendingWake()).toMatchObject([{ status: "deferred_issue_execution" }]);
        await finishAgain();
        await heartbeat.waitForRunExecutionDrain(successor.runId, { timeoutMs: 8_000 });
        expect((await heartbeat.getRun(successor.runId))?.contextSnapshot).toMatchObject({ skipIssueComment: true });
        expect(await pendingWake()).toMatchObject([{ payload: { _paperclipWakeContext:
          { wakeCommentIds: expect.arrayContaining([lateCorrection.id, last.id]) } } }]);
        successor = await nextOffer(last.id);
        successorWork = await acceptRecovery(successor.id);
        expect(successorWork.text).toContain(last.body);
        finalSummary = "Thirty plus six is thirty-six.";
      }
      const successorFinishId = randomUUID(), successorReportId = randomUUID();
      const correctedReply = grokChatReplyInput(successor.id, successorFinishId, successorReportId, successorWork, finalSummary);
      expect(await call("paperclip_grok_finish", { assignmentId: successor.id, requestId: successorFinishId,
        reportRequestId: successorReportId, report: correctedReply.arguments.report }))
        .toMatchObject({ phase: "finish", status: "completed" });
      await heartbeat.waitForRunExecutionDrain(successor.runId, { timeoutMs: 8_000 });
      expect(await db.select({ body: issueComments.body, runId: issueComments.createdByRunId }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id))))
        .toEqual([{ body: finalSummary, runId: successor.runId }]);
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.agentId, f.agent.id),
        eq(heartbeatRuns.nativeIssueId, issueId), sql`${heartbeatRuns.id} <> ${assignment.runId}`))).toHaveLength(repeated ? 2 : 1);
      expect(await operations()).toHaveLength(2);
    } finally {
      held.release();
      try {
        if (successorId) {
          const run = await heartbeat.getRun(successorId);
          if (run?.status === "running") await heartbeat.cancelRun(successorId, "Test complete");
          await heartbeat.waitForRunExecutionDrain(successorId);
        }
      } finally { await close(); }
    }
  }, 70_000);

  it("settles silently while the daily limit holds a Grok correction, then replies once after release", async () => {
    const original = "What is twenty-six plus six?";
    const corrected = "Correction: use twenty-nine instead of twenty-six.";
    const { f, heartbeat, issueId, assignmentId, assignment, call, status, work, close } =
      await startGrokChatAssignment(original);
    try {
      await db.update(agents).set({
        runtimeConfig: { ...f.agent.runtimeConfig, heartbeat: { maxDailyRuns: 1 } },
      }).where(and(eq(agents.companyId, f.company.id), eq(agents.id, f.agent.id)));
      const issue = (await issueService(db).getById(issueId))!;
      const correction = await issueService(db).addComment(issueId, corrected, { userId: f.userId }, { clientRequestId: randomUUID() });
      const wakeReceipts = () => db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.company.id),
        eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${correction.id}`)));
      const replies = () => db.select({ body: issueComments.body }).from(issueComments).where(and(
        eq(issueComments.companyId, f.company.id), eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)));
      expect(await deliverConversationComments(db, issue, heartbeat.wakeup)).toBe("deferred");
      expect(await wakeReceipts()).toEqual([]);

      const firstFinishId = randomUUID();
      const firstReply = grokChatReplyInput(assignmentId, firstFinishId, randomUUID(), work, "Thirty-two.");
      expect(await call("paperclip_grok_tool", firstReply)).toMatchObject({ phase: "finish", status: "completed" });
      expect(await status(firstFinishId)).toMatchObject({ status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" });
      expect(await replies()).toEqual([]);
      expect(await deliverConversationComments(db, issue, heartbeat.wakeup)).toBe("deferred");
      expect(await wakeReceipts()).toEqual([]);

      const [opening] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
        eq(issueComments.companyId, f.company.id), eq(issueComments.issueId, issueId), eq(issueComments.body, original)));
      const batch = await readGrokOutboxCarryover(db, issue, f.agent.id, [opening!.id, correction.id]);
      expect([...batch]).toEqual([[correction.id, [opening!.id]]]);

      await db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - 86_400_000) }).where(and(
        eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.id, assignment.runId)));
      expect(await deliverConversationComments(db, issue, heartbeat.wakeup)).toBe("delivered");
      const successor = await vi.waitFor(async () => {
        const [wake] = await wakeReceipts();
        expect(wake?.runId).toEqual(expect.any(String));
        const [offer] = await db.select().from(dotRunnerAssignments).where(and(
          eq(dotRunnerAssignments.companyId, f.company.id), eq(dotRunnerAssignments.runId, wake!.runId!)));
        expect(offer?.status).toBe("offered");
        return offer!;
      }, { timeout: 18_000 });
      const next = await call("paperclip_grok_read", { assignmentId: successor.id });
      expect(next.text).toContain(original);
      expect(next.text).toContain(corrected);
      const acceptId = randomUUID();
      await call("paperclip_grok_accept", { assignmentId: successor.id, requestId: acceptId });
      await vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", {
        assignmentId: successor.id, requestId: acceptId,
      })).toMatchObject({ status: "accepted" }));

      const finishId = randomUUID(), reportRequestId = randomUUID();
      const { report } = grokChatReplyInput(successor.id, finishId, reportRequestId, next, "Thirty-five.").arguments;
      const finish = { assignmentId: successor.id, requestId: finishId, reportRequestId };
      const outcome = await call("paperclip_grok_finish", { ...finish, report });
      if (outcome.phase === "report" && outcome.status === "pending") {
        await vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", {
          assignmentId: successor.id, requestId: reportRequestId,
        })).toMatchObject({ status: "completed", isError: false }), { timeout: 8_000 });
        await call("paperclip_grok_finish", finish);
      }
      await vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", {
        assignmentId: successor.id, requestId: finishId,
      })).toMatchObject({ status: "completed" }), { timeout: 8_000 });
      await heartbeat.waitForRunExecutionDrain(successor.runId, { timeoutMs: 20_000 });
      expect(await wakeReceipts()).toHaveLength(1);
      expect(await replies()).toEqual([{ body: "Thirty-five." }]);
    } finally { await close(); }
  }, 70_000);

  it("finishes an accepted Grok chat while preserving a follow-up with an attachment for its own assignment", async () => {
    const { f, heartbeat, issueId, assignmentId, assignment, call, work, close } =
      await startGrokChatAssignment("What is six times seven?");
    let successorId: string | undefined;
    try {
      const message = "Use the attached file for my next question.";
      const issue = (await issueService(db).getById(issueId))!;
      const comment = await issueService(db).addComment(issueId, message, { userId: f.userId }, { clientRequestId: randomUUID() });
      const [asset] = await db.insert(assets).values({ companyId: f.company.id, provider: "local",
        objectKey: randomUUID(), contentType: "text/plain", byteSize: 0, sha256: "0".repeat(64) }).returning();
      await db.insert(issueAttachments).values({ companyId: f.company.id, issueId, issueCommentId: comment.id, assetId: asset!.id });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      expect((await f.broker.mailbox(f.principal)).items).toContainEqual(expect.objectContaining({
        assignmentId, kind: "follow_up", references: expect.objectContaining({ commentId: comment.id }),
      }));
      const wake = async () => (await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${comment.id}`)))[0];
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });
      const history = await call("paperclip_grok_tool", {
        assignmentId, requestId: randomUUID(), name: "get_task_history", arguments: {},
      });
      expect(history).toMatchObject({ status: "completed", isError: false, result: {
        comments: expect.arrayContaining([expect.objectContaining({ id: comment.id })]),
      } });
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });

      const reply = grokChatReplyInput(assignmentId, randomUUID(), randomUUID(), work, "Forty-two.");
      expect(await call("paperclip_grok_tool", reply)).toMatchObject({ phase: "finish", status: "completed" });
      const successor = await vi.waitFor(async () => {
        const [next] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.agentId, f.agent.id),
          eq(heartbeatRuns.nativeIssueId, issueId), sql`${heartbeatRuns.id} <> ${assignment.runId}`));
        successorId = next?.id;
        expect(next).toMatchObject({ contextSnapshot: { wakeCommentId: comment.id } });
        const [offer] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, next!.id));
        expect(offer?.status).toBe("offered");
        return offer!;
      }, { timeout: 18_000 });
      const next = await call("paperclip_grok_read", { assignmentId: successor.id });
      expect(next.text).toContain(message);
      expect(next.tools).toContainEqual(expect.objectContaining({ operationId: "list_chat_attachments" }));
    } finally {
      try {
        if (successorId) {
          const run = await heartbeat.getRun(successorId);
          if (run?.status === "running") await heartbeat.cancelRun(successorId, "Test cleanup");
          await heartbeat.waitForRunExecutionDrain(successorId);
        }
      } finally { await close(); }
    }
  }, 70_000);

  it("publishes one exact ordinary task comment from the accepted Grok finish summary", async () => {
    const answer = "17 + 25 = 42";
    const prompt = `Post exactly one task comment with this one line: ${answer}. Mark the task Done.`;
    const reportId = randomUUID();
    const heldReport = holdGrokOperation(reportId);
    const { f, heartbeat, issueId, assignment, assignmentId, acceptance, call, status, work, close } =
      await startGrokChatAssignment(prompt, { origin: "task", install: heldReport.install });
    try {
      expect(work.assignmentInstructions).toMatch(/one exact task comment.*paperclip_finish summary/i);
      expect(work.assignmentInstructions).toMatch(/report_progress.*earlier comment/i);
      const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.issueId, issueId));
      expect(contract).toMatchObject({ risk: "low", completionAuthority: "agent_claim_policy",
        contractJson: { criteria: [{ id: "objective", requirement: prompt }] },
      });
      const comments = () => db.select({ id: issueComments.id, body: issueComments.body, runId: issueComments.createdByRunId })
        .from(issueComments).where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)));
      expect(await comments()).toEqual([]);
      expect(await issueService(db).getById(issueId)).toMatchObject({ conversationAgentId: null, conversationUserId: null });
      const report = {
        reportedWorkDisposition: "done", summary: answer,
        completionClaim: {
          contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({
            criterionId, status: "passed", evidenceRefs: [],
          })),
          remainingWork: [],
        },
        evidence: [], verification: [],
      };
      const finishId = randomUUID();
      expect(acceptance).not.toHaveProperty("feedback");
      expect(acceptance).not.toHaveProperty("completionInstructions");
      const denied = await call.send("paperclip_grok_tool", grokChatReplyInput(assignmentId, finishId, reportId, work, answer));
      expect(denied.body.result).toMatchObject({ isError: true });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), inArray(dotRunnerOperations.requestId, [finishId, reportId]))))
        .toEqual([]);

      const [inlineResult] = await Promise.all([
        call("paperclip_grok_finish", { assignmentId, requestId: finishId, reportRequestId: reportId,
          report: { name: "paperclip_finish", arguments: report },
        }),
        (async () => {
          try {
            await heldReport.waitForForward();
            await delay(2_000); // test-budget:allow-sleep: Cross the old real broker deadline while the Runner report stays in flight.
            expect(await comments()).toEqual([]);
            expect((await issueService(db).getById(issueId))?.status).not.toBe("done");
          } finally {
            heldReport.release();
          }
        })(),
      ]);
      expect(inlineResult).toMatchObject({ phase: "finish" });
      await vi.waitFor(async () => {
        expect(await issueService(db).getById(issueId)).toMatchObject({ status: "done" });
        expect(await comments()).toMatchObject([{ body: answer, runId: assignment.runId }]);
      }, { timeout: 8_000 });
      expect(await status(reportId)).toMatchObject({ status: "completed", isError: false,
        result: { completionReport: { summary: answer, evidence: [] } },
      });
      expect(await status(finishId)).toMatchObject({ status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId);
      const published = await comments();
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded", resultJson: {
        presentationDecision: { commentId: published[0]!.id },
      } });
      expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, assignment.runId))).toMatchObject([
        { schemaStatus: "accepted", resultJson: { result: { summary: answer, evidence: [] } } },
      ]);
      await finalizeNativeRun({ db, runId: assignment.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
      expect(await comments()).toEqual(published);
    } finally {
      await close();
    }
  }, 30_000);

  it("publishes exactly one Grok personal-chat reply after a lost finish response and finalizer replay", async () => {
    const prompt = "What is seventeen plus twenty-five?";
    const answer = "Seventeen plus twenty-five is forty-two.";
    const { f, heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment(prompt, { includeAssignment: "default" });
    try {
      expect(work).toMatchObject({ offerView: "compact_direct_chat", replyReport: { name: "paperclip_finish" } });
      expect(work.instructions).toEqual(assignment.projection.instructions);
      expect(JSON.parse(work.text).completionContract).toEqual(JSON.parse(String(assignment.projection.text)).completionContract);
      expect(Buffer.byteLength(JSON.stringify(work))).toBeLessThan(16_000);
      expect(work.completionInstructions).toContain("paperclip_grok_accept_and_reply");
      expect(work.completionInstructions).toContain("no other actions");
      expect(work.assignmentInstructions).not.toMatch(/one exact task comment/i);
      expect(work.tools).not.toContainEqual(expect.objectContaining({ operationId: "read_current_wake_comments" }));
      expect(work.deferredToolIds).toContain("create_coordinated_tasks");
      expect(work.tools).toEqual([
        "get_task_context", "get_task_history",
      ].map(operationId => expect.objectContaining({ operationId, inputSchema: expect.any(Object) })));
      const toolIds = (assignment.projection.tools as Array<{ operationId: string }>)
        .map(tool => tool.operationId).filter(id => id !== "read_current_wake_comments");
      expect(toolIds).toEqual(expect.arrayContaining(["search_tasks", "get_task"]));
      const immediateToolIds = work.tools.map((tool: { operationId: string }) => tool.operationId);
      expect([...immediateToolIds, ...work.deferredToolIds].sort()).toEqual(toolIds.sort());
      const inbox = await call("paperclip_grok_inbox", {});
      expect(inbox.items).not.toContainEqual(expect.objectContaining({ assignmentId, kind: "follow_up" }));
      const template = work.replyReport.arguments;
      const rejectedId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId: rejectedId, name: "paperclip_finish",
        arguments: { ...template, summary: answer },
      });
      await vi.waitFor(async () => expect(await status(rejectedId)).toMatchObject({ status: "rejected" }));
      expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, assignment.runId))).toEqual([]);
      expect(await db.select().from(issueComments).where(and(
        eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id),
      ))).toEqual([]);
      const report = { ...template, reportedWorkDisposition: "completed", summary: answer,
        completionClaim: { ...template.completionClaim, objectiveSatisfied: true,
          criteria: template.completionClaim.criteria.map((criterion: { criterionId: string; evidenceRefs: string[] }) => ({ ...criterion, status: "satisfied" })),
        },
      };
      const reportId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId: reportId, name: "paperclip_finish", arguments: report });
      const receipt = await vi.waitFor(async () => {
        const result = await status(reportId);
        expect(result).toMatchObject({ status: "completed", isError: false });
        return result;
      });
      const finishId = randomUUID();
      const finish = { assignmentId, requestId: finishId, result: receipt.result.completionReport };
      const finishError = await call.send("paperclip_grok_finish", finish).set("X-Test-Drop-Response", "1")
        .then(() => null, (error: NodeJS.ErrnoException) => error.code);
      expect(finishError).toBe("ECONNRESET");
      await vi.waitFor(async () => expect(await status(finishId)).toMatchObject({ status: "completed" }), { timeout: 3_000 });

      const replies = () => db.select({ id: issueComments.id, body: issueComments.body, authorAgentId: issueComments.authorAgentId })
        .from(issueComments).where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId)));
      await vi.waitFor(async () => {
        expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded", driverKind: "grok_bot_mcp" });
        expect(await replies()).toMatchObject([{ body: answer, authorAgentId: f.agent.id }]);
      }, { timeout: 8_000 });
      await heartbeat.waitForRunExecutionDrain(assignment.runId);
      const published = await replies();
      const duplicate = await call.send("paperclip_grok_finish", finish);
      expect(duplicate.status).toBe(200);
      expect(duplicate.body.result).toMatchObject({
        isError: true, content: [{ type: "text", text: expect.stringContaining("Assignment authority") }],
      });
      expect(await status(finishId)).toMatchObject({ status: "completed" });
      await finalizeNativeRun({ db, runId: assignment.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
      expect(await replies()).toEqual(published);
      expect(await db.select({ id: dotRunnerOperations.id }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.requestId, finishId))).toHaveLength(1);
      const finalEvents = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents)
        .where(and(eq(heartbeatRunEvents.runId, assignment.runId), eq(heartbeatRunEvents.eventType, "item.completed"),
          sql`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,channel}' = 'final'`));
      expect(finalEvents).toMatchObject([{ payload: { prpEvent: { payload: { kind: "agentMessage", text: answer } } } }]);
      expect(await issueService(db).getById(issueId)).toMatchObject({ conversationState: "waiting", executionRunId: null });
    } finally {
      await close();
    }
  }, 30_000);

  it("reports an inline Grok tool as pending until its accepted receipt is available", async () => {
    const f = await fixture({ provider: "grok_bot" }), { run, assignment } = await offeredWork(f);
    try {
      const [task] = await db.insert(issues).values({
        companyId: f.company.id, title: "Pending completion", status: "in_progress",
        assigneeAgentId: f.agent.id, executionRunId: run.id,
      }).returning();
      await db.update(heartbeatRuns).set({
        status: "running", runtimeMode: "native", nativeIssueId: task!.id, nativeSessionId: assignment.normalizedSessionId,
      }).where(eq(heartbeatRuns.id, run.id));
      await db.insert(nativeRunFinalizations).values({
        runId: run.id, companyId: f.company.id, issueId: task!.id, phase: "observed",
        controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const call = grokTestClient(f);
      const requestId = randomUUID();
      const reportRequestId = randomUUID();
      const args = { assignmentId: assignment.id, requestId, reportRequestId, report: { name: "paperclip_block", arguments: {} } };
      const receipts = () => db.select({ requestId: dotRunnerOperations.requestId, command: dotRunnerOperations.command })
        .from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignment.id));
      const unaccepted = await call.send("paperclip_grok_finish", args);
      expect(unaccepted.body.result).toMatchObject({ isError: true });
      expect(await receipts()).toEqual([]);
      await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date() }).where(eq(dotRunnerAssignments.id, assignment.id));

      expect(await call("paperclip_grok_finish", args)).toMatchObject({
        phase: "report", status: "pending", assignmentId: assignment.id,
        requestId: reportRequestId, finishRequestId: requestId,
        message: expect.stringContaining("paperclip_grok_operation_status"),
      });
      expect(await call("paperclip_grok_operation_status", { assignmentId: assignment.id, requestId: reportRequestId }))
        .toMatchObject({ status: "reserved", requestId: reportRequestId });
      const earlyResume = await call.send("paperclip_grok_finish", { assignmentId: assignment.id, reportRequestId, requestId });
      expect(earlyResume.body.result).toMatchObject({ isError: true });
      expect(await receipts()).toMatchObject([{ requestId: reportRequestId, command: { action: "tool", input: args.report } }]);
    } finally {
      await f.events.stop();
    }
  }, 30_000);

  it.each(["read", "unread", "attachment", "edited-after-read", "pending acceptance without inbox"] as const)("preserves a pre-offer Grok correction until its own delivery (%s)", async mode => {
    const firstMessage = "What is 23 multiplied by 7? Reply with just the product.";
    const correction = "Correction: use 29 multiplied by 9 instead. Reply with just the product.";
    const editedCorrection = "Edited correction: use 29 multiplied by 9 instead. Reply with just the product.";
    const initialAcceptId = randomUUID();
    const heldAcceptance = mode === "pending acceptance without inbox" ? holdGrokOperation(initialAcceptId) : undefined;
    let correctionId: string | undefined;
    const install = (broker: DotBroker) => {
      const originalPort = broker.port;
      if (vi.isMockFunction(originalPort)) throw new Error("Grok Runner port already has a test barrier");
      const stub = vi.spyOn(broker, "port").mockImplementation(execution => {
        const original = originalPort(execution);
        const port = heldAcceptance?.wrapPort(original) ?? original;
        return { ...port, dispatch: async event => {
          if (!correctionId && typeof event.payload.text === "string" && event.payload.text.includes(firstMessage)) {
            const [chat] = await db.select().from(issues).where(eq(issues.executionRunId, execution.binding.runId));
            expect(chat?.conversationUserId).toEqual(expect.any(String));
            expect(await db.select().from(dotRunnerAssignments)
              .where(eq(dotRunnerAssignments.runId, execution.binding.runId))).toEqual([]);
            const comment = await issueService(db).addComment(chat!.id, correction, { userId: chat!.conversationUserId! },
              { clientRequestId: randomUUID() });
            correctionId = comment.id;
            if (mode === "attachment") {
              const [asset] = await db.insert(assets).values({ companyId: chat!.companyId, provider: "local",
                objectKey: randomUUID(), contentType: "text/plain", byteSize: 0, sha256: "0".repeat(64) }).returning();
              await db.insert(issueAttachments).values({ companyId: chat!.companyId, issueId: chat!.id,
                issueCommentId: comment.id, assetId: asset!.id });
            }
            await deliverConversationComments(db, chat!, heartbeatService(db).wakeup);
          }
          return port.dispatch(event);
        } };
      });
      return () => {
        heldAcceptance?.release();
        if (broker.port === stub) stub.mockRestore();
      };
    };
    const { f, heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment(firstMessage, { accept: !heldAcceptance, install });
    let successorId: string | undefined;
    const runs = () => db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.company.id),
      eq(heartbeatRuns.agentId, f.agent.id), eq(heartbeatRuns.nativeIssueId, issueId)));
    const finishReply = async (id: string, offer: typeof work, answer: string) => {
      const requestId = randomUUID();
      const reportRequestId = randomUUID();
      const { report } = grokChatReplyInput(id, requestId, reportRequestId, offer, answer).arguments;
      const finish = { assignmentId: id, requestId, reportRequestId };
      const waitForReport = () => vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", {
        assignmentId: id, requestId: reportRequestId,
      })).toMatchObject({ status: "completed", isError: false }), { timeout: 6_000 });
      if (heldAcceptance && id === assignmentId) {
        await call("paperclip_grok_tool", { assignmentId: id, requestId: reportRequestId, ...report });
        await waitForReport();
        await call("paperclip_grok_finish", finish);
      } else {
        const result = await call("paperclip_grok_finish", { ...finish, report });
        if (result.phase === "report" && result.status === "pending") {
          await waitForReport();
          await call("paperclip_grok_finish", finish);
        }
      }
      await vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", { assignmentId: id, requestId }))
        .toMatchObject({ status: "completed" }), { timeout: 6_000 });
    };
    try {
      expect(correctionId).toEqual(expect.any(String));
      expect(work.text).not.toContain(correction);
      const [comment] = await db.select().from(issueComments).where(eq(issueComments.id, correctionId!));
      expect(comment!.createdAt.getTime()).toBeLessThan(assignment.createdAt.getTime());
      const wake = async () => (await db.select().from(agentWakeupRequests).where(
        eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${correctionId}`)))[0];
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });
      if (mode === "read") {
        const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
        const authorize = vi.fn(async () => true);
        await dotFeedback.publishDeferredGrokChatFeedback(db, binding!, authorize, randomUUID());
        expect(authorize).not.toHaveBeenCalled();
      }
      if (heldAcceptance) {
        try {
          const [pending] = await Promise.all([
            call("paperclip_grok_accept", { assignmentId, requestId: initialAcceptId }),
            heldAcceptance.waitForForward().then(() => heldAcceptance.setDisconnected(true)),
          ]);
          expect(pending).toMatchObject({ status: "pending", requestId: initialAcceptId });
        } finally {
          heldAcceptance.setDisconnected(false);
          heldAcceptance.release();
        }
        await vi.waitFor(async () => expect(await status(initialAcceptId)).toMatchObject({ status: "accepted" }),
          { timeout: 8_000 });
        const deferred = await wake();
        expect(deferred?.payload?.grokChatFollowUpRunId).toBe(assignment.runId);
        expect(deferred?.payload).not.toHaveProperty("dotAssignmentFollowUp");
        expect(await db.select({ id: dotMailboxItems.id }).from(dotMailboxItems).where(and(
          eq(dotMailboxItems.assignmentId, assignmentId), eq(dotMailboxItems.kind, "follow_up")))).toEqual([]);
      } else {
        const inbox = await call("paperclip_grok_inbox", { after: 0 });
        const refs = inbox.items.filter((item: { kind: string; assignmentId: string }) => item.kind === "follow_up" && item.assignmentId === assignmentId);
        expect(refs).toHaveLength(mode === "attachment" ? 0 : 1);
        if (mode !== "attachment") expect(refs[0].references).toMatchObject({ commentId: correctionId });
      }
      expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });

      if (mode === "read" || mode === "edited-after-read") {
        const historyId = randomUUID();
        let editedAt: Date | undefined;
        const edit = async () => {
          const [reserved] = await db.select({ createdAt: dotRunnerOperations.createdAt }).from(dotRunnerOperations)
            .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), eq(dotRunnerOperations.requestId, historyId)));
          const [edited] = await db.update(issueComments).set({ body: editedCorrection,
            updatedAt: sql`greatest(clock_timestamp(), ${reserved!.createdAt.toISOString()}::timestamptz + interval '1 millisecond')`,
          }).where(eq(issueComments.id, correctionId!)).returning({ updatedAt: issueComments.updatedAt });
          editedAt = edited!.updatedAt;
        };
        const execute = PaperclipRunnerToolAuthority.prototype.execute;
        const history = vi.spyOn(PaperclipRunnerToolAuthority.prototype, "execute").mockImplementation(async function (this: PaperclipRunnerToolAuthority, input) {
          if (input.tool !== "get_task_history") return execute.call(this, input);
          if (mode === "read") await edit();
          const result = await execute.call(this, input);
          if (mode === "edited-after-read") await edit();
          return result;
        });
        const restoreHistory = () => {
          if (PaperclipRunnerToolAuthority.prototype.execute === history) history.mockRestore();
        };
        onTestFinished(restoreHistory);
        try {
          await call("paperclip_grok_tool", { assignmentId, requestId: historyId, name: "get_task_history", arguments: {} });
          await vi.waitFor(async () => {
            expect(editedAt).toBeInstanceOf(Date);
            expect(await status(historyId)).toMatchObject({ status: "completed", isError: false, result: {
              comments: expect.arrayContaining([expect.objectContaining({ id: correctionId,
                body: mode === "read" ? editedCorrection : correction,
                updatedAt: (mode === "read" ? editedAt! : comment!.updatedAt).toISOString() })]),
            } });
          });
        } finally {
          restoreHistory();
        }
      }
      if (mode === "read") {
        expect(await wake()).toMatchObject({ status: "coalesced", runId: assignment.runId });
        await finishReply(assignmentId, work, "261");
        await heartbeat.waitForRunExecutionDrain(assignment.runId);
        expect(await runs()).toMatchObject([{ id: assignment.runId, status: "succeeded" }]);
      } else {
        expect(await wake()).toMatchObject({ status: "deferred_issue_execution", runId: null });
        await finishReply(assignmentId, work, "161");
        const successor = await vi.waitFor(async () => {
          const next = (await runs()).find(run => run.id !== assignment.runId);
          expect(next).toMatchObject({ contextSnapshot: { wakeCommentId: correctionId } });
          successorId = next!.id;
          const [offer] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, next!.id));
          expect(offer?.status).toBe("offered");
          return offer!;
        }, { timeout: 18_000 });
        const second = await call("paperclip_grok_read", { assignmentId: successor.id });
        expect(second.text).toContain(mode === "edited-after-read" ? editedCorrection : correction);
        if (mode === "attachment") {
          expect(second).not.toHaveProperty("deferredToolIds");
          expect(second.tools).toContainEqual(expect.objectContaining({ operationId: "list_chat_attachments", inputSchema: expect.any(Object) }));
        }
        const acceptId = randomUUID();
        await call("paperclip_grok_accept", { assignmentId: successor.id, requestId: acceptId });
        await vi.waitFor(async () => expect(await call("paperclip_grok_operation_status", { assignmentId: successor.id, requestId: acceptId }))
          .toMatchObject({ status: "accepted" }));
        await finishReply(successor.id, second, "261");
        await heartbeat.waitForRunExecutionDrain(successor.runId);
        expect((await runs()).map(run => run.status)).toEqual(["succeeded", "succeeded"]);
      }
      expect(await db.select({ body: issueComments.body }).from(issueComments).where(and(
        eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id))).orderBy(issueComments.createdAt))
        .toEqual(mode === "attachment" ? [{ body: "161" }, { body: "261" }] : [{ body: "261" }]);
    } finally {
      try {
        if (successorId) {
          const run = await heartbeat.getRun(successorId);
          if (run?.status === "running") await heartbeat.cancelRun(successorId, "Test cleanup");
          await heartbeat.waitForRunExecutionDrain(successorId);
        }
      } finally { await close(); }
    }
  }, 75_000);

  it.each(["deadline elapsed", "Runner disconnected"] as const)(
    "recovers one Grok reply after losing the inline finish response while the report is pending (%s)", async (reason) => {
    const answer = "The square root of sixty-four is eight.";
    const requestId = randomUUID();
    const reportRequestId = randomUUID();
    const heldReport = holdGrokOperation(reportRequestId);
    const { heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment("What is the square root of sixty-four?", { install: heldReport.install });
    try {
      const report = {
        name: "paperclip_finish",
        arguments: {
          reportedWorkDisposition: "completed", summary: answer,
          completionClaim: {
            contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({
              criterionId, status: "passed", evidenceRefs: [],
            })),
            remainingWork: [],
          },
          evidence: [], verification: [],
        },
      };
      const finishReference = { assignmentId, requestId, reportRequestId };
      const finish = { ...finishReference, report };
      const receipts = () => db.select({ requestId: dotRunnerOperations.requestId })
        .from(dotRunnerOperations).where(and(eq(dotRunnerOperations.assignmentId, assignmentId),
          inArray(dotRunnerOperations.requestId, [requestId, reportRequestId])));
      for (const input of [
        { ...finish, reportRequestId: requestId },
        { ...finish, report: { ...report, name: "get_task_history" } },
        { ...finish, result: {} },
        { assignmentId, requestId, result: {}, report },
      ]) {
        const invalid = await call.send("paperclip_grok_finish", input);
        expect(invalid.body.result?.isError ?? Boolean(invalid.body.error)).toBe(true);
      }
      expect(await receipts()).toEqual([]);

      const rejectedId = randomUUID();
      const rejected = await call("paperclip_grok_finish", {
        ...finish, reportRequestId: rejectedId,
        report: { ...report, arguments: { ...report.arguments, completionClaim: { ...report.arguments.completionClaim, criteria: [] } } },
      });
      expect(rejected).toMatchObject({ phase: "report", requestId: rejectedId });
      const rejection = await vi.waitFor(async () => {
        const outcome = await status(rejectedId);
        expect(outcome).toMatchObject({ status: "completed", isError: true });
        return outcome;
      });
      expect(await receipts()).toEqual([]);
      const reused = await call.send("paperclip_grok_finish", { ...finish, reportRequestId: rejectedId });
      expect(reused.body.result).toMatchObject({ isError: true });
      expect(await status(rejectedId)).toEqual(rejection);
      expect(await receipts()).toEqual([]);

      let responseEnded = false;
      const dropped = call.send("paperclip_grok_finish", finish).set("X-Test-Drop-Response", "1")
        .then(() => null, (error: NodeJS.ErrnoException) => error.code)
        .finally(() => { responseEnded = true; });
      if (reason === "Runner disconnected") {
        await heldReport.waitForForward();
        heldReport.setDisconnected(true);
        await vi.waitFor(() => expect(responseEnded).toBe(true), { timeout: 4_000 });
        heldReport.setDisconnected(false);
      }
      expect(await dropped).toBe("ECONNRESET");
      const missingFinish = await call.send("paperclip_grok_operation_status", { assignmentId, requestId });
      expect(missingFinish.status).toBe(200);
      expect(missingFinish.body.result).toMatchObject({ isError: true });
      expect(["reserved", "admitted"]).toContain((await status(reportRequestId)).status);
      const earlyResume = await call.send("paperclip_grok_finish", finishReference);
      expect(earlyResume.body.result).toMatchObject({ isError: true });
      expect(await receipts()).toEqual([{ requestId: reportRequestId }]);

      heldReport.release();
      await vi.waitFor(async () => expect(await status(reportRequestId)).toMatchObject({
        status: "completed", isError: false, result: { accepted: true },
      }), { timeout: 5_000 });
      expect(await receipts()).toEqual([{ requestId: reportRequestId }]);
      const droppedFinish = await call.send("paperclip_grok_finish", finishReference).set("X-Test-Drop-Response", "1")
        .then(() => null, (error: NodeJS.ErrnoException) => error.code);
      expect(droppedFinish).toBe("ECONNRESET");
      await vi.waitFor(async () => expect(await status(requestId)).toMatchObject({ status: "completed" }), { timeout: 5_000 });

      await heartbeat.waitForRunExecutionDrain(assignment.runId);
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" });
      await finalizeNativeRun({ db, runId: assignment.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId)))).toEqual([{ body: answer }]);
      expect(await receipts()).toEqual(expect.arrayContaining([{ requestId: reportRequestId }, { requestId }]));
      expect(await receipts()).toHaveLength(2);
    } finally {
      await close();
    }
  }, 30_000);

  it("settles denied Grok attachment reads so the same assignment can finish", async () => {
    const { assignment, heartbeat, assignmentId, call, status, work, close } = await startGrokChatAssignment("Check the available file sources.");
    try {
      for (const tool of [
        { name: "call_api", arguments: { operationId: "GET /api/attachments/{attachmentId}/content", pathParams: { attachmentId: randomUUID() } } },
        { name: "list_chat_attachments", arguments: {} },
        { name: "read_chat_attachment", arguments: { sourceCommentId: randomUUID(), attachmentId: randomUUID() } },
        { name: "reuse_chat_attachment", arguments: {
          idempotencyKey: randomUUID(), sourceCommentId: randomUUID(), attachmentId: randomUUID(), title: "Unavailable source",
        } },
      ]) {
        const requestId = randomUUID();
        await call("paperclip_grok_tool", { assignmentId, requestId, ...tool });
        await vi.waitFor(async () => expect(await status(requestId)).toMatchObject({
          status: "completed", isError: true, result: { outcome: "failed", code: "grok_attachment_scope_unavailable" },
        }), { timeout: 3_000 });
      }
      const reportId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId: reportId, name: "paperclip_finish", arguments: {
        reportedWorkDisposition: "completed", summary: "These file sources are unavailable.",
        completionClaim: {
          contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
          remainingWork: [],
        },
        evidence: [], verification: [],
      } });
      const result = await vi.waitFor(async () => {
        const receipt = await status(reportId);
        expect(receipt).toMatchObject({ status: "completed", isError: false });
        return receipt.result.completionReport;
      });
      const finishId = randomUUID();
      await call("paperclip_grok_finish", { assignmentId, requestId: finishId, result });
      await vi.waitFor(async () => expect(await status(finishId)).toMatchObject({ status: "completed" }), { timeout: 3_000 });
      await vi.waitFor(async () => expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" }), { timeout: 8_000 });
      await heartbeat.waitForRunExecutionDrain(assignment.runId);
    } finally {
      await close();
    }
  }, 30_000);

  it("creates one unassigned Todo through an accepted Grok chat assignment", async () => {
    const title = "Review synthetic backlog";
    const { f, assignment, assignmentId, call, status, work, close } = await startGrokChatAssignment(
      `Create exactly one unassigned Todo named ${title}.`,
    );
    try {
      expect((await f.broker.capabilities(f.principal)).toolUsageInstructions).not.toContain("create_coordinated_tasks");
      expect(work.toolUsageInstructions).toContain("name create_coordinated_tasks");
      expect(work.toolUsageInstructions).toContain('"status":"todo","assigneeAgentId":null');
      expect(work.taskLinkBaseUrl).toBe(`${f.oauth.config.origin}/${f.company.issuePrefix}/issues/`);
      expect(work.deferredToolIds).toContain("create_coordinated_tasks");
      const expanded = await call("paperclip_grok_read", { assignmentId });
      expect(expanded).toMatchObject({
        status: "accepted", text: work.text, instructions: work.instructions, completionContract: work.completionContract,
      });
      expect(expanded).not.toHaveProperty("deferredToolIds");
      const catalog = (assignment.projection.tools as Array<{ operationId: string }>).filter(
        tool => tool.operationId !== "read_current_wake_comments",
      );
      expect(expanded.tools).toEqual(catalog);
      const offeredTools = work.tools.map((tool: { operationId: string }) => tool.operationId);
      expect([...offeredTools, ...work.deferredToolIds].sort()).toEqual(catalog.map(tool => tool.operationId).sort());
      expect(expanded.tools).toContainEqual(expect.objectContaining({
        operationId: "create_coordinated_tasks", inputSchema: expect.any(Object), responseSchema: expect.any(Object),
      }));

      const requestId = randomUUID();
      const payload = { assignmentId, requestId, name: "create_coordinated_tasks", arguments: {
        tasks: [{ title, status: "todo", assigneeAgentId: null }],
      } };
      await call("paperclip_grok_tool", payload);
      const receipt = await vi.waitFor(async () => {
        const result = await status(requestId);
        expect(result).toMatchObject({ status: "completed", isError: false, result: {
          tasks: [{ title, status: "todo", assigneeAgentId: null }],
        } });
        return result;
      });
      await call("paperclip_grok_tool", payload);
      expect(await status(requestId)).toEqual(receipt);
      const tasks = await db.select().from(issues).where(and(eq(issues.companyId, f.company.id), eq(issues.title, title)));
      expect(tasks).toMatchObject([{ status: "todo", assigneeAgentId: null, assigneeUserId: null, createdByAgentId: f.agent.id }]);
      expect(new URL(receipt.result.tasks[0].identifier, work.taskLinkBaseUrl).href)
        .toBe(`${f.oauth.config.origin}/${f.company.issuePrefix}/issues/${tasks[0]!.identifier}`);
      expect(await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.company.id),
        sql`${agentWakeupRequests.payload} ->> 'issueId' = ${tasks[0]!.id}`))).toHaveLength(0);
    } finally {
      await close();
    }
  }, 30_000);

  it("finishes Grok intake after creating an assigned Todo with its file instructions", async () => {
    const title = "Audit sample";
    const description = "Generate and attach sample-A412.csv to this task.";
    const prompt = `Create one Todo titled ${title} and assign it to the bound agent.`;
    const { f, heartbeat, assignment, assignmentId, call, status, work, close } = await startGrokChatAssignment(prompt, { origin: "grok" });
    let childId: string | undefined;
    try {
      expect(work).not.toHaveProperty("deferredToolIds");
      expect(work.tools).toContainEqual(expect.objectContaining({ operationId: "create_task", inputSchema: expect.any(Object) }));
      const requestId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId, name: "create_task", arguments: {
        idempotencyKey: requestId, title, description, assigneeActorId: f.agent.id, status: "todo",
      } });
      const created = await vi.waitFor(async () => {
        const result = await status(requestId);
        expect(result).toMatchObject({ status: "completed", isError: false, result: {
          task: { id: expect.any(String), status: "todo", assigneeActorId: f.agent.id },
        } });
        return result;
      });
      childId = created.result.task.id;
      const children = await db.select().from(issues).where(and(eq(issues.companyId, f.company.id), eq(issues.title, title)));
      expect(children).toMatchObject([{ id: childId, description, status: "todo", assigneeAgentId: f.agent.id }]);

      const reportId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId: reportId, name: "paperclip_finish", arguments: {
        reportedWorkDisposition: "completed", summary: "Created the assigned Todo.",
        completionClaim: {
          contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
          remainingWork: [],
        },
        evidence: [], verification: [],
      } });
      const receipt = await vi.waitFor(async () => {
        const result = await status(reportId);
        expect(result).toMatchObject({ status: "completed", isError: false, result: {
          feedback: expect.stringContaining("paperclip_grok_finish"),
          completionReport: { reportedWorkDisposition: "done", evidence: [] },
        } });
        return result;
      });
      const finishId = randomUUID();
      await call("paperclip_grok_finish", { assignmentId, requestId: finishId, result: receipt.result.completionReport });
      await vi.waitFor(async () => {
        expect(await status(finishId)).toMatchObject({ status: "completed" });
        const [settled] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignmentId));
        expect(settled?.status).toBe("settled");
      });
      await vi.waitFor(async () => expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" }), { timeout: 8_000 });
      await heartbeat.waitForRunExecutionDrain(assignment.runId);
    } finally {
      try {
        if (childId) {
          const childRuns = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.companyId, f.company.id), inArray(heartbeatRuns.status, ["queued", "running"]),
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${childId}`));
          for (const childRun of childRuns) {
            await f.broker.stopGrokWork(f.company.id, f.agent.id, f.userId, childRun.id);
            await heartbeat.waitForRunExecutionDrain(childRun.id);
          }
        }
      } finally { await close(); }
    }
  }, 30_000);

  it("settles a blocked Grok assignment after file evidence is missing", async () => {
    const prompt = "Generate and attach sample-A412.csv to this task.";
    expect(explicitlyRequestsFileOutput(prompt)).toBe(true);
    const { f, assignment, assignmentId, call, status, work, close } = await startGrokChatAssignment(prompt, { origin: "grok" });
    try {
      expect(work.completionInstructions).toContain("accepted blocked report");
      const nonReportId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId: nonReportId, name: "get_task_context", arguments: {} });
      await vi.waitFor(async () => expect(await status(nonReportId)).toMatchObject({ status: "completed", isError: false }));
      const contractRevision = work.completionContract.revision;
      const criterionIds: string[] = work.completionContract.criterionIds;
      const report = {
        reportedWorkDisposition: "completed", summary: "Prepared the requested file.",
        completionClaim: { contractRevision, objectiveSatisfied: true,
          criteria: criterionIds.map(criterionId => ({ criterionId, status: "passed", evidenceRefs: [] })), remainingWork: [] },
        evidence: [], verification: [],
      };
      const finishReportId = randomUUID();
      await call("paperclip_grok_tool", { assignmentId, requestId: finishReportId, name: "paperclip_finish", arguments: report });
      await vi.waitFor(async () => expect(await status(finishReportId)).toMatchObject({
        status: "completed", isError: true, result: { error: expect.stringContaining("requested file") },
      }), { timeout: 10_000 });

      const blocked = {
        reportedWorkDisposition: "blocked", summary: "The source needed for the CSV is unavailable.",
        completionClaim: { contractRevision, objectiveSatisfied: false,
          criteria: criterionIds.map(criterionId => ({ criterionId, status: "not_satisfied", evidenceRefs: [] })),
          remainingWork: [{ description: "Obtain the source and attach the CSV.", blocksCompletion: true }] },
        evidence: [], verification: [],
        blocker: { reasonCode: "external_input_required", owner: { kind: "external", name: "File provider" },
          unblockAction: "Make the source file available.", scope: "current_track" },
      };
      const blockedReportId = randomUUID();
      const blockInput = { assignmentId, requestId: blockedReportId, name: "paperclip_block", arguments: blocked };
      const direct = await call("paperclip_grok_tool", blockInput);
      const receipt = await vi.waitFor(async () => {
        const result = await status(blockedReportId);
        expect(result).toMatchObject({ status: "completed", isError: false, result: {
          feedback: expect.stringMatching(/paperclip_grok_finish.*reportRequestId.*completionReport.*Blocker report accepted/),
          completionReport: { reportedWorkDisposition: "blocked" },
        } });
        return result;
      });
      if (direct.status === "completed") expect(direct).toEqual(receipt);
      expect(await call("paperclip_grok_tool", blockInput)).toEqual(receipt);
      expect(work.completionInstructions).toContain("reportRequestId");
      const [priorRun] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
        status: "succeeded", invocationSource: "assignment", triggerDetail: "system" }).returning({ id: heartbeatRuns.id });
      const [priorAssignment] = await db.insert(dotRunnerAssignments).values({ companyId: f.company.id,
        bindingId: assignment.bindingId, bindingGeneration: assignment.bindingGeneration, agentId: f.agent.id,
        runId: priorRun!.id, normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1,
        catalogDigest: assignment.catalogDigest, status: "settled", projection: {}, acceptBy: assignment.acceptBy,
        expiresAt: assignment.expiresAt }).returning({ id: dotRunnerAssignments.id });
      const foreignReportId = randomUUID();
      await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: priorAssignment!.id,
        requestId: foreignReportId, digest: randomUUID(), command: { action: "tool", input: { name: "paperclip_block" } },
        status: "completed", outcome: receipt });
      const finishId = randomUUID();
      for (const args of [
        { reportRequestId: randomUUID() },
        { reportRequestId: finishReportId },
        { reportRequestId: nonReportId },
        { reportRequestId: foreignReportId },
        { reportRequestId: blockedReportId, result: receipt.result.completionReport },
      ]) {
        const invalid = await call.send("paperclip_grok_finish", { assignmentId, requestId: finishId, ...args });
        expect(invalid.body.result?.isError ?? !!invalid.body.error).toBe(true);
      }
      expect(await db.select({ id: dotRunnerOperations.id }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.requestId, finishId))).toHaveLength(0);
      await call("paperclip_grok_finish", { assignmentId, requestId: finishId, reportRequestId: blockedReportId });
      await vi.waitFor(async () => {
        expect(await status(finishId)).toMatchObject({ status: "completed" });
        const [settled] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id));
        expect(settled?.status).toBe("settled");
      });
      expect(await grokRoutineService(db).recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
    } finally {
      await close();
    }
  }, 30_000);

  it.each([
    { name: "Dot local Rust", managed: false, provider: "openai_dot" as const, revokeDuringUpload: false },
    { name: "Grok local Rust", managed: false, provider: "grok_bot" as const, revokeDuringUpload: false },
    { name: "Grok proactive Rust", managed: false, provider: "grok_bot" as const, revokeDuringUpload: false, proactive: true },
    { name: "Grok upload revocation Rust", managed: false, provider: "grok_bot" as const, revokeDuringUpload: true },
    ...(process.env.PAPERCLIP_DOT_DAYTONA_LIVE === "1" ? [{ name: "private Daytona Rust", managed: true, provider: "openai_dot" as const, revokeDuringUpload: false }] : []),
  ])("signed readiness, native tools and finalization through $name", async ({ managed, provider, revokeDuringUpload, proactive }) => {
    // Gateway registrations are keyed by Db. Isolate the synthetic gateway
    // from ordinary heartbeat setup in other tests, regardless of test order.
    const db = createDb(externalUrl ?? temporary.connectionString);
    const shutdown = new AbortController();
    let listener: ReturnType<typeof startRunnerTestServer> | undefined;
    let remote: Awaited<ReturnType<typeof import("./helpers/dot-daytona.js")["startDotDaytona"]>> | undefined;
    let eventsCleanup: (() => Promise<void>) | undefined;
    let resultPromise: ReturnType<typeof executePaperclipNativeSession> | undefined;
    let releaseUploadStorage: (() => void) | undefined;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      shutdown.abort(new Error("Native Runner fixture is closing"));
      releaseUploadStorage?.();
      try {
        await listener?.close();
        await resultPromise?.catch(() => {});
        await eventsCleanup?.();
      } finally {
        try {
          await db.$client.end({ timeout: 1 });
        } finally {
          await remote?.close();
        }
      }
    })();
    onTestFinished(close, 60_000);
    try {
      if (managed) {
        const started = await (await import("./helpers/dot-daytona.js")).startDotDaytona(root);
        if (shutdown.signal.aborted) {
          await started.close();
          shutdown.signal.throwIfAborted();
        }
        remote = started;
      }
      const f = await fixture({ provider }, db);
      if (shutdown.signal.aborted) {
        await f.events.stop();
        shutdown.signal.throwIfAborted();
      }
      eventsCleanup = async () => {
        try {
          if (provider === "openai_dot") await f.events.unsubscribe(f.principal, f.subscription);
        } finally {
          await f.events.stop();
        }
      };
      shutdown.signal.throwIfAborted();
      const description = provider === "grok_bot" ? "Save 17 + 25 = 42 as a task document and attach report.txt." : "Save 17 + 25 = 42 as a task document.";
      const call = grokTestClient(f);
      const intake = { prompt: description, requestId: randomUUID() };
      const requestTurn = () => call("paperclip_grok_request_turn", { ...intake, includeAssignment: true });
      const { issue, run } = await (async () => {
        if (proactive) {
          // Hold admission while the originating conversation loses its response.
          await db.update(companies).set({ defaultResponsibleUserId: f.userId }).where(eq(companies.id, f.company.id));
          const holding = await offeredWork(f);
          await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
          const receipt = await requestTurn();
          expect(receipt).toMatchObject({ status: "requested", assignment: null });
          expect(receipt).not.toHaveProperty("offer");
          await db.update(dotRunnerAssignments).set({ status: "settled" }).where(eq(dotRunnerAssignments.id, holding.assignment.id));
          await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
          // Simulate the scheduler claim. Run that exact queued intake through the real daemon.
          const [issue] = await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, receipt.issueId)).returning();
          const [run] = await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() })
            .where(and(eq(heartbeatRuns.id, receipt.runId), eq(heartbeatRuns.status, "queued"))).returning();
          expect(run?.contextSnapshot?.grokProactiveRequest).toMatchObject({ requestId: intake.requestId });
          return { issue, run };
        }
        const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Save the arithmetic report", description,
          status: "in_progress", workMode: "standard", assigneeAgentId: f.agent.id }).returning();
        const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "running", invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId: issue!.id } }).returning();
        return { issue, run };
      })();
      await db.update(issues).set({ executionRunId: run!.id, checkoutRunId: run!.id }).where(eq(issues.id, issue!.id));
      const prepared = await prepareNativeHeartbeatRun({ db, run: run!, issue: issue!, environmentLeaseId: randomUUID() });
      await db.update(heartbeatRuns).set({ driverKind: provider === "grok_bot" ? "grok_bot_mcp" : "openai_dot_mcp" }).where(eq(heartbeatRuns.id, run!.id));
      await db.insert(nativeRunFinalizations).values({ runId: run!.id, companyId: f.company.id, issueId: issue!.id, phase: "observed" });
      const [boundRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      const [contract] = await db.select().from(completionContracts).where(eq(completionContracts.id, boundRun!.completionContractId!));
      const runtimeContext = nativeRuntimeContextFixture();
      const agentInstructions = "Use Paperclip tools to save the report.";
      const lastInstruction = "File the report on the current task.";
      const longInstructions = `${agentInstructions}\n`.repeat(130) + lastInstruction;
      await writeFile(join(root, "AGENTS.md"), longInstructions);
      const taskPrompt = `${"Earlier synthetic context. ".repeat(180)}\n\n${issue!.description} — 結果 🧪`;
      runtimeContext.instructions.bundle.rootPath = root;
      runtimeContext.aggregateDigest = canonicalNativeRuntimeContextDigest(runtimeContext);
      const execution = buildNativeExecutionInput({ companyId: f.company.id, agentId: f.agent.id, runId: run!.id, issue: issue!,
        taskPrompt, normalizedSessionId: prepared.normalizedSessionId, provider, dotBinding: f.snapshot,
        workspace: { id: randomUUID(), cwd: root, repoUrl: null, repoRef: null, branchName: null }, runtimeContext,
        completionContract: { id: contract!.id, sha256: contract!.canonicalSha256,
          schemaVersion: contract!.schemaVersion, contract: contract!.contractJson as unknown as StrictCompletionContractInput } });
      await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution } }).where(eq(heartbeatRuns.id, run!.id));
      shutdown.signal.throwIfAborted();
      listener = startRunnerTestServer();
      await listener.listening;
      const observed: Array<Record<string, any>> = [];
      const appCall = vi.fn().mockResolvedValue({ status: "completed", result: { content: [{ type: "text", text: "synthetic gateway result" }] } });
      const gatewayTools = [{ name: "fixture:read_status", displayName: "Read fixture status", description: "Read a synthetic app", parametersSchema: { type: "object", properties: {}, additionalProperties: false }, risk: "read" }];
      registerAssignedMcpGateway(db, { listToolsForNamedGateway: vi.fn().mockResolvedValue(gatewayTools), executeTool: appCall } as unknown as ToolGatewayService);
      if (provider === "openai_dot") {
        const [connectedAgent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
        await db.update(agents).set({ adapterConfig: { ...connectedAgent!.adapterConfig, dotBindingId: f.snapshot.bindingId, dotWorkspaceAccess: true, dotAttachmentAccess: true } }).where(eq(agents.id, f.agent.id));
      }
      vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "fixture-cloud");
      try {
        for (const useRunnerd of [false, true]) {
          await expect(executePaperclipNativeSession({ db, execution, runnerInstanceId: prepared.runnerInstanceId,
            useRunnerd, turnTimeoutMs: 1000, onEvent: async () => {} }))
            .rejects.toThrow("dot_cloud_requires_managed_runner");
        }
      } finally { vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", ""); }
      shutdown.signal.throwIfAborted();
      resultPromise = executePaperclipNativeSession({ db, execution,
        ...(remote ? { runnerExecutionTarget: remote.target, runnerRemoteBinaryPath: remote.runnerBinary, runnerIngressAuthorized: true }
          : { dotWorkspaceRoot: root }),
        runnerInstanceId: prepared.runnerInstanceId,
        runnerEnvironment: { PAPERCLIP_NATIVE_MCP_NAME: "paperclip-assigned", PAPERCLIP_NATIVE_MCP_URL: "http://127.0.0.1:3217/mcp/gateways/dot-fixture", PAPERCLIP_NATIVE_MCP_TOKEN: "fixture-gateway-secret" },
        useRunnerd: true, turnTimeoutMs: 45000, onEvent: async event => { observed.push(event); },
        onLog: async () => {},
      });
      // Attach a handler immediately: a bootstrap error must never become an unhandled rejection.
      let startupError: unknown;
      let startupOutcome: unknown;
      void resultPromise.then(result => { startupOutcome = result; }, () => {});
      void resultPromise.catch(error => { startupError = error; });
      try {
        await vi.waitFor(async () => { if (startupError) throw startupError; expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, run!.id))).toHaveLength(1); }, { timeout: 30000, interval: 50 });
        const [assignment] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, run!.id));
        if (provider === "openai_dot") await f.tickDotEvents();
        expect(JSON.stringify(f.received)).not.toContain("17 + 25");
        const grok = provider === "grok_bot" && !proactive ? await receiveGrokOffer(f, assignment!.id, call) : null;
        const pickup = proactive ? await requestTurn() : null;
        if (proactive) {
          expect(pickup).toMatchObject({ runId: run!.id, issueId: issue!.id,
            assignment: { id: assignment!.id, status: "offered" },
            offer: { assignmentId: assignment!.id, status: "offered" } });
          expect((await requestTurn()).offer).toEqual(pickup.offer);
          const legacy = await call("paperclip_grok_request_turn", intake);
          const taskReadTool = pickup.offer.tools.find((tool: { operationId: string }) => tool.operationId === "get_task");
          expect(taskReadTool).toMatchObject({ operationId: "get_task", inputSchema: { required: ["taskId"] } });
          expect(legacy.offer.tools).toContainEqual(taskReadTool);
          expect(legacy.offer.deferredToolIds).not.toContain("get_task");
          expect(legacy.offer).toMatchObject({
            assignmentId: assignment!.id, status: "offered", requestOrigin: "grok_conversation",
            text: pickup.offer.text, instructions: pickup.offer.instructions,
            toolUsageInstructions: expect.stringContaining("paperclip_grok_read"),
            deferredToolIds: expect.arrayContaining(["write_document"]),
            tools: expect.arrayContaining(["search_tasks", "get_task_history", "get_agent", "call_api", "create_task", "paperclip_finish"]
              .map(operationId => expect.objectContaining({ operationId }))),
          });
          expect(JSON.stringify(legacy.offer).length).toBeLessThan(JSON.stringify(pickup.offer).length);
          expect((await call("paperclip_grok_request_turn", intake)).offer).toEqual(legacy.offer);
          expect(await call("paperclip_grok_request_turn", { ...intake, includeAssignment: false })).not.toHaveProperty("offer");
          expect(await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.assignmentId, assignment!.id))).toHaveLength(0);
        }
        const work = (proactive ? pickup.offer
          : grok ? grok.work : await f.broker.read(f.principal, assignment!.id)) as Awaited<ReturnType<typeof f.broker.read>> & { tools: unknown };
        expect(work.accounting).toEqual({ usage: null, cost: null });
        expect(work).toMatchObject({
          requestOrigin: proactive ? "grok_conversation" : "paperclip",
          instructions: expect.stringContaining(lastInstruction),
          text: expect.stringContaining(`${issue!.description} — 結果 🧪`),
          completionInstructions: expect.stringMatching(provider === "openai_dot"
            ? /paperclip_dot_tool.*paperclip_finish.*paperclip_block.*paperclip_dot_finish/
            : /paperclip_grok_tool.*paperclip_finish.*paperclip_block.*paperclip_grok_finish/),
        });
        expect(work.status).toBe("offered");
        expect(observed.filter(event => event.eventType === "turn.started")).toHaveLength(0);
        expect(JSON.stringify(work)).not.toContain(root);
        expect((work.tools as Array<{ operationId: string }>).some(tool => tool.operationId === "register_deliverable")).toBe(provider === "openai_dot");
        expect((work.tools as Array<{ operationId: string }>).some(tool => tool.operationId === "read_current_wake_comments")).toBe(provider === "openai_dot");
        expect(assignment!.projection.tools).toContainEqual(expect.objectContaining({ operationId: "read_current_wake_comments" }));
        expect(await f.broker.operation(f.principal, assignment!.id, randomUUID(), "tool", { name: "write_document", arguments: {} })).toMatchObject({ status: "rejected" });
        if (provider === "grok_bot") {
          const args = { assignmentId: assignment!.id, requestId: randomUUID() };
          await call("paperclip_grok_accept", args);
          await call("paperclip_grok_accept", args);
          if (proactive) {
            expect(await requestTurn()).not.toHaveProperty("offer");
            expect(await call("paperclip_grok_request_turn", intake)).not.toHaveProperty("offer");
            const accepted = await call("paperclip_grok_read", { assignmentId: assignment!.id });
            expect(accepted.tools).toContainEqual(expect.objectContaining({ operationId: "write_document" }));
          }
          if (grok) expect(await grok.acknowledge()).toMatchObject({ offerAvailable: false });
          const progress = { assignmentId: assignment!.id, requestId: randomUUID(), text: "Checking the arithmetic." };
          await call("paperclip_grok_progress", progress);
          await call("paperclip_grok_progress", progress);
        } else {
          await f.broker.operation(f.principal, assignment!.id, randomUUID(), "accept", {});
        }
        {
          const readId = randomUUID();
          await f.broker.operation(f.principal, assignment!.id, readId, "tool", { name: "read_current_wake_comments", arguments: {} });
          await vi.waitFor(async () => {
            expect(await f.broker.operationStatus(f.principal, assignment!.id, readId))
              .toMatchObject({ status: "completed", isError: true, result: { code: "paperclip_runner_tool_not_advertised" } });
          }, { timeout: 5000 });
        }
        expect(JSON.stringify(work)).not.toContain("fixture-gateway-secret");
        let uploadedDeliverableId: string | undefined;
        if (provider === "grok_bot") {
          const files = new Map<string, Buffer>();
          let storingUpload = false;
          const uploadStorageRelease = Promise.withResolvers<void>();
          releaseUploadStorage = uploadStorageRelease.resolve;
          const transfers = createPublicMcpTransfers(db, f.oauth, async () => { throw new Error("Personal API dispatch forbidden"); }, {
            provider: "local_disk", putFile: async input => {
              const chunks: Buffer[] = [];
              const data = Buffer.isBuffer(input.body)
                ? input.body
                : await (async () => {
                    for await (const chunk of input.body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    return Buffer.concat(chunks);
                  })();
              const objectKey = input.objectKey!; files.set(objectKey, data);
              if (revokeDuringUpload) { storingUpload = true; await uploadStorageRelease.promise; }
              return { provider: "local_disk", objectKey, contentType: input.contentType, byteSize: data.length,
                sha256: createHash("sha256").update(data).digest("hex"), originalFilename: input.originalFilename };
            }, getObject: async (_company, key) => ({ stream: Readable.from(files.get(key)!) }),
            headObject: async () => ({ exists: true }), deleteObject: async (_company, key) => { files.delete(key); },
          }, { pathPrefix: "/mcp/runner/files", agentSession: { authorize: (principal, sessionId, taskId, write, database) => dotRunnerBroker(database ?? db).authorizeFileSession(principal, sessionId, taskId, write) } });
          const api = express(); api.use(transfers.router);
          const body = Buffer.from("Grok arithmetic file: 42\n"), uploadId = randomUUID();
          const args = { companyId: f.company.id, taskId: issue!.id, requestId: uploadId, filename: "report.txt", contentType: "text/plain", byteSize: body.length, sha256: createHash("sha256").update(body).digest("hex") };
          const grant = await transfers.getUploadUrl(f.principal, args, assignment!.id);
          const url = uploadGrantUrl(grant);
          if (revokeDuringUpload) {
            const uploading = request(api).put(url.pathname + url.search).set("Content-Type", "text/plain").send(body)
              .then(response => response);
            let revoked = false;
            let revoking: Promise<void> | undefined;
            try {
              await vi.waitFor(() => expect(storingUpload).toBe(true), { timeout: 10000, interval: 20 });
              revoking = f.broker.revoke(f.company.id, f.agent.id, f.userId).then(() => { revoked = true; });
              void revoking.catch(() => {});
              // Revocation must not wait for remote storage, and late bytes
              // cannot produce accepted artifacts or completion evidence.
              await vi.waitFor(() => expect(revoked, "Revocation must complete while upload storage is held").toBe(true), { timeout: 15_000, interval: 20 });
            } finally { releaseUploadStorage(); }
            await revoking;
            expect((await uploading).status).toBe(403);
            await resultPromise.catch(() => {});
            const [revokedGrant] = await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.id, f.principal.grant.id));
            expect(revokedGrant!.revokedAt).not.toBeNull();
            expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment!.id)))[0]!.status).toBe("fenced");
            expect(await db.select().from(issueAttachments).where(eq(issueAttachments.issueId, issue!.id))).toHaveLength(0);
            const [cancelledRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
            expect(Object.keys((cancelledRun?.resultJson?.semanticToolReceipts ?? {}) as Record<string, unknown>)
              .filter(key => key.startsWith("external-upload:"))).toHaveLength(0);
            return;
          }
          // Hold the document transaction at its task lock, then start the real
          // HTTP upload. The native document write must still acquire its run
          // lock and commit; a run-before-task upload deadlocks this overlap.
          let concurrentUpload: Promise<request.Response> | undefined;
          let earlyUpload: request.Response | undefined;
          await db.transaction(async tx => {
            await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issue!.id)).for("update");
            const [backend] = await tx.execute(sql`select pg_backend_pid() as pid`) as unknown as Array<{ pid: number }>;
            concurrentUpload = request(api).put(url.pathname + url.search).set("Content-Type", "text/plain").send(body)
              .then(response => { earlyUpload = response; return response; });
            await vi.waitFor(async () => {
              expect(earlyUpload?.status, JSON.stringify(earlyUpload?.body)).toBeUndefined();
              const [state] = await db.execute(sql`select exists (
                select 1 from pg_stat_activity where ${backend!.pid} = any(pg_blocking_pids(pid))
              ) as waiting`) as unknown as Array<{ waiting: boolean }>;
              expect(state!.waiting).toBe(true);
            }, { timeout: 10000, interval: 20 });
            // Use the same native authority inside this already-open document
            // transaction, retaining every real identity and mutation check.
            const documentDb = Object.assign(Object.create(tx), {
              transaction: async (effect: (database: typeof db) => Promise<unknown>) => effect(tx as unknown as typeof db),
            }) as typeof db;
            const authority = new PaperclipRunnerToolAuthority(documentDb, {
              companyId: f.company.id, issueId: issue!.id, agentId: f.agent.id, runId: run!.id, firstPartyOnly: true,
            });
            try {
              expect(await authority.execute({ tool: "write_document", callId: randomUUID(), arguments: {
                key: "upload-overlap", title: "Concurrent document", body: "Saved while the file is uploading.",
                baseRevisionId: null, idempotencyKey: "upload-overlap",
              } })).toMatchObject({ disposition: "applied" });
            } finally { authority.close(); }
          });
          const uploaded = await concurrentUpload!;
          expect(uploaded.status).toBe(200);
          expect((await documentService(db).getIssueDocumentByKey(issue!.id, "upload-overlap"))?.body)
            .toBe("Saved while the file is uploading.");
          uploadedDeliverableId = uploaded.body.attachment.id;
          expect(uploaded.body.publication).toMatchObject({ evidenceRef: `deliverable:${uploadedDeliverableId}`,
            commandId: `deliverable-uploaded:${uploadedDeliverableId}`, source: "authenticated_upload" });
          const duplicates = await Promise.all([0, 1].map(() => request(api).put(url.pathname + url.search)
            .set("Content-Type", "text/plain").send(body)));
          expect(duplicates.every(response => response.status === 200)).toBe(true);
          expect(duplicates[0]!.body).toEqual(duplicates[1]!.body);
          const duplicate = duplicates[0]!;
          expect(duplicate.body.attachment.id).toBe(uploaded.body.attachment.id);
          expect(duplicate.body.publication).toEqual(uploaded.body.publication);
          expect(await transfers.getUploadUrl(f.principal, args, assignment!.id)).toMatchObject({
            status: "completed", publication: uploaded.body.publication, attachment: { id: uploadedDeliverableId },
          });
          const [publishedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
          expect(Object.values(publishedRun!.resultJson!.semanticToolReceipts as Record<string, unknown>))
            .toEqual(expect.arrayContaining([
              expect.objectContaining({ operationId: "publish_external_deliverable" }),
              expect.objectContaining({ operationId: "write_document", input: expect.objectContaining({ key: "upload-overlap" }) }),
            ]));
          expect(Object.keys(publishedRun!.resultJson!.semanticToolReceipts as Record<string, unknown>)
            .filter(key => key.startsWith("external-upload:"))).toHaveLength(1);
          expect(await issueService(db).getAttachmentById(uploaded.body.attachment.id)).toMatchObject({ createdByAgentId: f.agent.id, originatingRunId: run!.id, createdByUserId: null });
          await expect(transfers.getUploadUrl(f.principal, { ...args, taskId: randomUUID() }, assignment!.id)).rejects.toThrow();
          const download = new URL(String((await transfers.getDownloadUrl(f.principal, uploaded.body.attachment.id, assignment!.id)).url));
          expect((await request(api).get(download.pathname + download.search)).status).toBe(200);
          const pendingUpload = uploadGrantUrl(await transfers.getUploadUrl(f.principal, { ...args, requestId: randomUUID() }, assignment!.id));
          await db.update(issues).set({ workMode: "ask" }).where(eq(issues.id, issue!.id));
          await expect(transfers.getUploadUrl(f.principal, { ...args, requestId: randomUUID() }, assignment!.id)).rejects.toThrow("work mode");
          expect((await request(api).put(pendingUpload.pathname + pendingUpload.search).set("Content-Type", "text/plain").send(body)).status).toBeGreaterThanOrEqual(400);
          await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, issue!.id));
          await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
          expect((await request(api).get(download.pathname + download.search)).status).toBeGreaterThanOrEqual(400);
          await db.update(agents).set({ status: "active" }).where(eq(agents.id, f.agent.id));
        }

        const app = (work.tools as Array<{ operationId: string }>).find(tool => tool.operationId.startsWith("app_"))!;
        if (provider === "openai_dot") {
        expect(app).toBeTruthy();
        if (remote) {
          expect((work.tools as Array<{ operationId: string }>).some(tool => tool.operationId.startsWith("workspace_"))).toBe(false);
        } else {
        const missingReadId = randomUUID();
        await f.broker.operation(f.principal, assignment!.id, missingReadId, "tool", { name: "workspace_read", arguments: { path: "missing-fixture.txt", offset: 0 } });
        await vi.waitFor(async () => expect(await f.broker.operationStatus(f.principal, assignment!.id, missingReadId)).toMatchObject({ status: "completed", isError: true, result: { outcome: "failed", code: "runner_bridge_file_not_found" } }), { timeout: 10000 });
        }
        // A definite read failure must not poison later calls or finalization.
        const attachmentListId = randomUUID();
        expect((work.tools as Array<{ operationId: string }>).some(tool => tool.operationId === "read_task_attachment")).toBe(true);
        await f.broker.operation(f.principal, assignment!.id, attachmentListId, "tool", { name: "list_task_attachments", arguments: {} });
        await vi.waitFor(async () => expect(await f.broker.operationStatus(f.principal, assignment!.id, attachmentListId)).toMatchObject({ status: "completed", isError: false, result: { attachments: [] } }), { timeout: 10000 });
        const appRequestId = randomUUID();
        await f.broker.operation(f.principal, assignment!.id, appRequestId, "tool", { name: app.operationId, arguments: {} });
        await vi.waitFor(async () => expect(await f.broker.operationStatus(f.principal, assignment!.id, appRequestId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
        expect(appCall).toHaveBeenCalledWith(expect.objectContaining({ gatewayPublicId: "dot-fixture", sessionToken: "fixture-gateway-secret", tool: "fixture:read_status" }));
        } else {
          expect(app).toBeUndefined();
          expect((work.tools as Array<{ operationId: string }>).some(tool => ["get_workspace", "prepare_repository", "workspace_read"].includes(tool.operationId))).toBe(false);
        }
        const [budget] = await db.insert(budgetPolicies).values({ companyId: f.company.id, scopeType: "agent", scopeId: f.agent.id,
          windowKind: "calendar_month_utc", amount: 100 }).returning();
        await db.insert(costEvents).values({ companyId: f.company.id, agentId: f.agent.id, provider: "test", model: "test", costCents: 100, occurredAt: new Date() });
        await expect(f.broker.read(f.principal, assignment!.id)).rejects.toThrow("execution authority");
        await db.delete(budgetPolicies).where(eq(budgetPolicies.id, budget.id));
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
        await expect(f.broker.read(f.principal, assignment!.id)).rejects.toThrow("authority");
        await db.update(agents).set({ status: "active" }).where(eq(agents.id, f.agent.id));
        await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(eq(issues.id, issue!.id));
        await expect(f.broker.read(f.principal, assignment!.id)).rejects.toThrow("execution authority");
        await db.update(issues).set({ executionRunId: run!.id, checkoutRunId: run!.id }).where(eq(issues.id, issue!.id));
        const writeId = randomUUID();
        const args = { name: "write_document", arguments: { key: "report", title: "Arithmetic", body: "17 + 25 = 42.", baseRevisionId: null, idempotencyKey: writeId } };
        await f.broker.operation(f.principal, assignment!.id, writeId, "tool", args);
        await vi.waitFor(async () => expect(await f.broker.operationStatus(f.principal, assignment!.id, writeId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
        await f.broker.operation(f.principal, assignment!.id, writeId, "tool", args);
        await expect(f.broker.operation(f.principal, assignment!.id, writeId, "tool", { ...args, arguments: { ...args.arguments, body: "changed" } })).rejects.toThrow("different arguments");
        const document = await documentService(db).getIssueDocumentByKey(issue!.id, "report");
        expect(document?.body).toBe("17 + 25 = 42.");
        const result = { reportedWorkDisposition: "completed", summary: "Saved the arithmetic report.",
          completionClaim: { contractRevision: execution.completionContract.contract.revision, objectiveSatisfied: true,
            criteria: execution.completionContract.contract.criteria.map(c => ({ criterionId: c.id, status: "passed", evidenceRefs: [] })), remainingWork: [] },
          evidence: uploadedDeliverableId ? [{ ref: `deliverable:${uploadedDeliverableId}` }] : [], verification: [{ commandOrCheck: "17 + 25", status: "pass" }] };
        if (uploadedDeliverableId) {
          const missingEvidenceId = randomUUID();
          await f.broker.operation(f.principal, assignment!.id, missingEvidenceId, "tool", {
            name: "paperclip_finish", arguments: { ...result, evidence: [] },
          });
          await vi.waitFor(async () => expect(await f.broker.operationStatus(f.principal, assignment!.id, missingEvidenceId))
            .toMatchObject({ status: "completed", isError: true, result: { error: expect.stringContaining("requested file") } }), { timeout: 10000 });
        }
        const completionId = randomUUID();
        await f.broker.operation(f.principal, assignment!.id, completionId, "tool", { name: "paperclip_finish", arguments: result });
        await vi.waitFor(async () => expect(await f.broker.operationStatus(f.principal, assignment!.id, completionId)).toMatchObject({ status: "completed", isError: false }), { timeout: 10000 });
        expect(await f.broker.operationStatus(f.principal, assignment!.id, completionId)).toMatchObject({ result: { completionReport: {
          schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", artifacts: [], attentionRequests: [],
          verification: [{ commandOrCheck: "17 + 25", status: "passed" }],
        } } });
        if (provider === "grok_bot") {
          await call("paperclip_grok_finish", { assignmentId: assignment!.id, requestId: randomUUID(), result });
        } else {
          await f.broker.operation(f.principal, assignment!.id, randomUUID(), "finish", { result });
        }
        if (provider === "grok_bot") {
          await vi.waitFor(async () => expect(await db.select().from(grokBotDispatches).where(and(eq(grokBotDispatches.assignmentId, assignment!.id),
            eq(grokBotDispatches.kind, "mailbox_updated"), inArray(grokBotDispatches.status, ["prepared", "sending", "accepted", "unknown"])))).toHaveLength(0));
          expect(await grokRoutineService(db).recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
        }
        await resultPromise;
        if (grok) expect(await grok.acknowledge()).toMatchObject({ offerAvailable: false });
        // The heartbeat records its controller workspace settlement before the
        // ordinary status finalizer commits the task disposition.
        await db.insert(workspaceOperations).values({ companyId: f.company.id, heartbeatRunId: run!.id, issueId: issue!.id,
          phase: "workspace_finalize", status: "succeeded", exitCode: 0, cwd: root, finishedAt: new Date() });
        await finalizeNativeRun({ db, runId: run!.id, workspaceFinalizeStatus: "succeeded" });
        await finalizeNativeRun({ db, runId: run!.id, workspaceFinalizeStatus: "succeeded" });
        expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, run!.id)))
          .toMatchObject([{ resultJson: {
            result: { summary: result.summary }, terminal: { runTerminalState: "succeeded" },
          } }]);
        expect((await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]?.status).toBe("done");
        expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, writeId))).toHaveLength(1);
        expect(startupOutcome).toMatchObject({ exitCode: 0, model: null, nativeFinalization: { providerSessionId: null, driverKind: provider === "grok_bot" ? "grok_bot_mcp" : "openai_dot_mcp" } });
        expect(observed.filter(event => event.eventType === "turn.started")).toHaveLength(1);
        if (provider === "grok_bot") {
          const items = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents)
            .where(and(eq(heartbeatRunEvents.runId, run!.id), eq(heartbeatRunEvents.eventType, "item.completed")))
            .orderBy(heartbeatRunEvents.seq);
          const messages = items.map(row => (row.payload?.prpEvent as { payload: Record<string, unknown> }).payload);
          expect(messages).toMatchObject([
            { kind: "agentMessage", channel: "progress", text: "Checking the arithmetic." },
            { kind: "agentMessage", channel: "final", text: result.summary },
          ]);
        }
      } catch (error) {
        if (startupError) throw startupError;
        await Promise.race([resultPromise.catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))]);
        if (startupError) throw startupError;
        throw error;
      }
    } finally {
      await close();
    }
  }, 360000);

  it.each(["failed", "cancelled", "timed_out"])("reports %s admission without creating another wake or waiting for a nonexistent assignment", async status => {
    const f = await fixture();
    const { run } = await offeredWork(f);
    await db.update(heartbeatRuns).set({ status }).where(eq(heartbeatRuns.id, run.id));
    const requestId = randomUUID(), issueId = randomUUID();
    await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id,
      source: "assignment", status: "admitted", runId: run.id, payload: { issueId },
      idempotencyKey: `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${requestId}` });
    const result = await f.broker.requestWork(f.principal, issueId, requestId);
    expect(result).toMatchObject({ status: "admission_failed", runId: run.id, admissionStatus: status });
    expect(result.message).toContain("Stop waiting");
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id))).toHaveLength(1);
  });

  it("uses the app-configured heartbeat for Dot-originated managed admission and cancellation", async () => {
    const f = await fixture();
    const wakeup = vi.fn().mockResolvedValue(null);
    const cancelRun = vi.fn().mockResolvedValue(null);
    createDotRunnerMcpTools(db, { wakeup, cancelRun });
    try {
      const requestId = randomUUID();
      const intake = await f.broker.requestTurn(f.principal, "Managed intake context test", requestId);
      expect(wakeup).toHaveBeenCalledExactlyOnceWith(f.agent.id, expect.objectContaining({
        source: "assignment", requestedByActorType: "agent", requestedByActorId: f.agent.id,
        durableDotRequest: expect.objectContaining({ issueId: intake.issueId, requestId }),
      }));
      const assignment = await offeredWork(f);
      await f.broker.revoke(f.company.id, f.agent.id, f.userId);
      expect(cancelRun).toHaveBeenCalledExactlyOnceWith(assignment.run.id, "Dot connection revoked");
    } finally { dotRunnerBroker(db, { heartbeat: heartbeatService(db) }); }
  });

  it("revocation, membership loss and a foreign company cannot recover authority", async () => {
    const f = await fixture(); const other = await fixture();
    await expect(f.broker.authorizeBinding(other.principal, f.company.id, f.snapshot.bindingId)).rejects.toThrow();
    await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.principalId, f.userId));
    await expect(f.broker.mailbox(f.principal)).rejects.toThrow();
    await db.update(companyMemberships).set({ status: "active" }).where(eq(companyMemberships.principalId, f.userId));
    await f.broker.revoke(f.company.id, f.agent.id, f.userId);
    await expect(f.broker.mailbox(f.principal)).rejects.toThrow();
    await expect(f.oauth.authorizeGrant(f.principal.grant.id)).rejects.toThrow();
    expect(await db.select().from(dotMailboxItems).where(eq(dotMailboxItems.bindingId, f.snapshot.bindingId))).toHaveLength(1);
    await other.events.unsubscribe(other.principal, other.subscription);
  }, 30000);
});
