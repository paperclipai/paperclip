import { applyPendingMigrations } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./external-test-database.js";
import { grokRoutineService } from "../../services/grok-bot/routine.js";
import { accessService } from "../../services/access.js";
import { setTimeout as delay } from "node:timers/promises";
import { issueRoutes } from "../../routes/issues.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { issueService } from "../../services/issues.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { type Socket } from "node:net";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, ne } from "drizzle-orm";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, aroundEach, beforeAll, expect, onTestFinished, vi } from "vitest";
import { grokBotDispatches, agents, authUsers, companies, companyMemberships, createDb, dotMailboxItems, dotRunnerAssignments, heartbeatRuns, mcpEventDeliveries, mcpEventSubscriptions, issues, completionContracts, nativeRunResults, workAssessments, statusDecisions, issueThreadInteractions, nativeRunFinalizations } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { createPublicMcpOAuth, type McpPrincipal } from "../../services/public-mcp/oauth.js";
import { createPublicMcpExecutor } from "../../services/public-mcp/capabilities.js";
import { publicMcpIngressRoutes, publicMcpManagementRoutes } from "../../routes/public-mcp.js";
import { createPublicMcpEvents } from "../../services/public-mcp/events.js";
import type { EventFetch } from "../../services/public-mcp/event-webhooks.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "../../services/dot-runner-broker.js";
import { getAssignedMcpGateway, registerAssignedMcpGateway } from "../../services/native-runtime/assigned-mcp-tools.js";
import { createToolGatewayService } from "../../services/tool-gateway.js";
import { setupRunnerPrpWebSocketServer } from "../../realtime/runner-prp-ws.js";
import { resolveLocalRuntimeApiUrl } from "../../runtime-api.js";
import { deliverConversationComments } from "../../services/agent-conversations.js";
import { queueIssueAssignmentWakeup } from "../../services/issue-assignment-wakeup.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { coordinationRoutes } from "../../routes/coordination.js";
import { actorMiddleware } from "../../middleware/auth.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { uniqueIssuePrefix } from "./issue-prefix.js";

export const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_DOT_RUNNER_TEST_DATABASE_URL");

export type DotBroker = ReturnType<typeof dotRunnerBroker>;

export function startRunnerTestServer(handler?: RequestListener) {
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

export function uploadGrantUrl(grant: { url: string } | { attachment: unknown }) {
  if (!("url" in grant)) throw new Error("Expected an upload grant");
  return new URL(grant.url);
}

export let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
export let db: ReturnType<typeof createDb>;
export let root: string;

export function setDotRunnerDb(nextDb: ReturnType<typeof createDb>) {
  db = nextDb;
}

export function useDotRunnerHarness(dbPrefix = "paperclip-dot-runner-") {
  beforeAll(async () => {
    const runnerRoot = fileURLToPath(new URL("../../../../packages/paperclip-runner/", import.meta.url));
    execFileSync("cargo", ["build", "--release", "--locked", "--manifest-path", join(runnerRoot, "runner/Cargo.toml"), "-p", "paperclip-runner-core", "--bin", "paperclip-runnerd"], { cwd: runnerRoot, stdio: "inherit", timeout: 300000 });
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else temporary = await startEmbeddedPostgresTestDatabase(dbPrefix);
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
}

export function removeDotFixtureSubscriptions(principal: McpPrincipal, bindingId: string) {
  return db.delete(mcpEventSubscriptions).where(and(
    eq(mcpEventSubscriptions.companyId, principal.grant.companyId),
    eq(mcpEventSubscriptions.grantId, principal.grant.id),
    eq(mcpEventSubscriptions.bindingId, bindingId),
    eq(mcpEventSubscriptions.name, "paperclip.dot.mailbox_updated"),
  ));
}

export async function fixture(options: { cloudOrigin?: string; provider?: "openai_dot" | "grok_bot" | "claude_duet"; now?: () => number; company?: typeof companies.$inferSelect } = {}, database = db) {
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
  const [company] = options.company ? [options.company] : await db.insert(companies).values({ name: "Dot test", issuePrefix: uniqueIssuePrefix("DT") }).returning();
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

export function boardChat(f: Awaited<ReturnType<typeof fixture>>, issueId: string, source: "session" | "mcp_oauth" | "board_key" = "session") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type: "board", source, userId: f.userId, companyIds: [f.company.id] };
    next();
  });
  app.use("/api", issueRoutes(f.db, createStorageService(createLocalDiskStorageProvider(root))));
  app.use(errorHandler);
  const path = `/api/issues/${issueId}`;
  return {
    respond: (interactionId: string, answers: { questionId: string; optionIds: string[] }[]) =>
      request(app).post(`${path}/interactions/${interactionId}/respond`).send({ answers }).expect(200),
    send: (body: string, clientRequestId = randomUUID(), extra: Record<string, unknown> = {}) =>
      request(app).post(`${path}/comments`).send({ body, clientRequestId, ...extra }).expect(201),
    async edit(commentId: string, body: string) {
      const queue = await request(app).get(`${path}/queued-comments`).expect(200);
      await request(app).patch(`${path}/queued-comments/${commentId}`).send({
        body, queueId: queue.body.queueId, revision: queue.body.revision,
      }).expect(200);
    },
  };
}

export async function offeredWork(f: Awaited<ReturnType<typeof fixture>>, includeMailboxItem = true) {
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

export async function offeredNativeReview(provider: "grok_bot" | "openai_dot" | "claude_duet", database = db) {
  const f = await fixture({ provider }, database);
  const { db } = f;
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
  if (provider === "claude_duet") {
    await db.update(heartbeatRuns).set({ issueId }).where(eq(heartbeatRuns.id, run.id));
    await f.broker.collectDuetWork(f.principal, run.id);
  }
  await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issueId, nativeSessionId: assignment.normalizedSessionId,
    driverKind: `${provider}_mcp`, contextSnapshot }).where(eq(heartbeatRuns.id, run.id));
  await db.update(issues).set({ lastStatusDecisionId: decision!.id, executionRunId: run.id, checkoutRunId: source!.id }).where(eq(issues.id, issueId));
  await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId, issueId, phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
  return { f, companyId, issueId, worker, interaction, run, assignment, contextSnapshot };
}


export function gateway(oauth: ReturnType<typeof createPublicMcpOAuth>, actor: Request["actor"]) {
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

export function grokTestClient(f: Awaited<ReturnType<typeof fixture>>, app = express(), baseUrl?: string) {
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

export function holdGrokOperation(requestId: string | (() => string)) {
  const target = () => typeof requestId === "string" ? requestId : requestId();
  let disconnected = false;
  const forwarded = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const wrapPort = (port: ReturnType<DotBroker["port"]>): ReturnType<DotBroker["port"]> => ({
    ...port,
    attach: async (send, revoke, checkpoint, isRunnerConnected) => port.attach(async operation => {
      if (operation.requestId === target()) {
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
        expect(reached, `Runner did not reach operation ${target()}`).toBe(true);
      } finally {
        timer.abort();
      }
    },
    setDisconnected: (value: boolean) => { disconnected = value; },
    release: release.resolve,
  };
}

export async function receiveGrokOffer(f: Awaited<ReturnType<typeof fixture>>, assignmentId: string, call: ReturnType<typeof grokTestClient>, includeAssignment: boolean | "default" = false) {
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

type ExternalChatOrigin = "paperclip" | "after_reset" | "grok" | "task" | "duet";
type GrokChatAssignmentOptions = {
  origin?: ExternalChatOrigin;
  acceptId?: ReturnType<typeof randomUUID>;
  includeAssignment?: boolean | "default";
  accept?: boolean;
  install?: (broker: DotBroker) => () => void;
};

export function startGrokChatAssignment(
  prompt: string,
  { origin, acceptId, includeAssignment, accept, install }: GrokChatAssignmentOptions = {},
) {
  return startExternalChatAssignment("grok_bot", prompt, origin, acceptId, includeAssignment, accept, undefined, install);
}

export function startExternalChatAssignment(
  provider: "grok_bot" | "openai_dot" | "claude_duet",
  promptSource: string | ((state: Awaited<ReturnType<typeof fixture>>, app: express.Express) => Promise<string>),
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
    const prompt = typeof promptSource === "string" ? promptSource : await promptSource(fixtureState, app);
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
    let resetRunId: string | undefined;
    if (origin === "grok" || origin === "duet") {
      const request = { prompt, requestId: randomUUID() };
      const intake = await call(`${prefix}_request_turn`, request);
      if (origin === "duet") {
        expect(await call(`${prefix}_request_turn`, { ...request, requestId: request.requestId.toUpperCase() }))
          .toMatchObject({ issueId: intake.issueId, runId: intake.runId });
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
      if (origin === "after_reset") {
        const command = provider === "claude_duet"
          ? (await boardChat(fixtureState, chat.id).send("/new")).body
          : await service.addComment(chat.id, "/new", { userId: fixtureState.userId }, { clientRequestId: randomUUID() });
        if (provider !== "claude_duet") await deliverConversationComments(fixtureDb, chat, heartbeat.wakeup);
        resetRunId = await vi.waitFor(async () => {
          const [reset] = await fixtureDb.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, chat.companyId), eq(heartbeatRuns.agentId, fixtureState.agent.id)));
          expect(reset?.status).toBe("succeeded");
          return reset!.id;
        }, { timeout: 8_000 });
        await heartbeat.waitForRunExecutionDrain(resetRunId, { timeoutMs: 8_000 });
        expect(await service.getById(chat.id)).toMatchObject({
          conversationSessionGeneration: 1, conversationBoundaryCommentId: command.id,
        });
      }
      const message = await service.addComment(chat.id, prompt, { userId: fixtureState.userId }, { clientRequestId: randomUUID() });
      if (origin === "after_reset") expect(message.conversationSessionGeneration).toBeNull();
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
      const pickups = await fixtureDb.select({ source: dotMailboxItems.sourceEventId }).from(dotMailboxItems).where(and(
        eq(dotMailboxItems.bindingId, fixtureState.snapshot.bindingId), eq(dotMailboxItems.kind, "pickup")));
      expect(pickups.map(row => row.source)).toEqual([`duet-pickup:${runId}`]);
    }
    const assignment = await vi.waitFor(async () => {
      if (shutdown.signal.aborted) return null;
      const [run] = await fixtureDb.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, fixtureState.company.id), eq(heartbeatRuns.agentId, fixtureState.agent.id),
          resetRunId ? ne(heartbeatRuns.id, resetRunId) : undefined));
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
    let inlineOffer;
    if (provider === "openai_dot") {
      await fixtureState.tickDotEvents();
      expect(fixtureState.received.some(event => event.data?.kind === "assignment")).toBe(true);
      expect(JSON.stringify(fixtureState.received)).not.toContain(prompt);
      const inbox = await call("paperclip_dot_inbox", { after: 0, ...(includeAssignment ? { includeAssignment: true } : {}) });
      if (includeAssignment) {
        inlineOffer = inbox.pendingOffer?.assignment;
        expect(inlineOffer).toMatchObject({ assignmentId: assignment.id, status: "offered", revision: assignment.revision });
      }
      expect(inbox.items).toContainEqual(expect.objectContaining({ kind: "assignment", assignmentId: assignment.id }));
    }
    const work = origin === "grok" || provider !== "grok_bot"
      ? inlineOffer ?? await call(`${prefix}_read`, { assignmentId: assignment.id })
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

export function grokChatReplyInput(assignmentId: string, requestId: string, reportRequestId: string,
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
