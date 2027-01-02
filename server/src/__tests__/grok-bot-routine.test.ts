import express from "express";
import request from "supertest";
import { acknowledgeGrokWake } from "../modules/external-agents/grok-wake-offer.js";
import { grokBotRoutes } from "../routes/grok-bot.js";
import { publicMcpIngressRoutes } from "../routes/public-mcp.js";
import { createPublicMcpExecutor } from "../services/public-mcp/capabilities.js";
import { createDotRunnerMcpTools } from "../services/dot-runner-broker.js";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, dotAgentBindings, grokBotDispatches,
  grokBotRoutines, mcpOauthGrants, activityLog, issues, heartbeatRuns, dotRunnerAssignments, dotRunnerOperations, dotMailboxItems, nativeRunFinalizations, environmentLeases, environments, issueRecoveryActions, issueComments } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { accessService } from "../services/access.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { grokRoutineFixture } from "./helpers/grok-routine-fixture.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { createGrokRoutineDispatcher } from "../services/grok-bot/dispatcher.js";
import { startEarlyGrokChatWake } from "../services/grok-bot/early-wake.js";
import { grokRoutineService } from "../services/grok-bot/routine.js";
import { grokWorkspaceRecoveryPending } from "../services/grok-bot/eligibility.js";
import * as secretModule from "../services/secrets.js";
import * as externalAuthority from "../services/external-bot-authority.js";
import { type GrokRoutineWake } from "../services/grok-bot/webhook.js";

import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { admitExplicitNativeContinuation } from "../services/explicit-native-continuation.js";
import { hasRequiredWorkspaceRecovery } from "../services/workspace-restore-recovery-state.js";
import { heartbeatService } from "../services/heartbeat.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";

let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
let db: ReturnType<typeof createDb>;
let databaseUrl: string;
beforeAll(async () => {
  const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_GROK_ROUTINE_TEST_DATABASE_URL");
  if (!externalUrl) temporary = await startEmbeddedPostgresTestDatabase("paperclip-grok-routine-");
  databaseUrl = externalUrl ?? temporary!.connectionString;
  db = createDb(databaseUrl);
  vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
  await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableNativeRunner: true, enableGrokBot: true, enableOpenAiDot: true });
}, 120000);
afterAll(async () => { try { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); } finally { vi.unstubAllEnvs(); } });

afterEach(() => vi.restoreAllMocks());

const fixture = () => grokRoutineFixture(db);

async function verification(f: Awaited<ReturnType<typeof fixture>>, sourceEventId = randomUUID()) {
  return f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId, sourceEventId, kind: "verify" });
}
function acknowledgement(row: Awaited<ReturnType<typeof verification>>) {
  const wake = row.payload as GrokRoutineWake & { challenge: string };
  return { correlationId: row.id, bindingId: row.bindingId, bindingGeneration: row.bindingGeneration, challenge: wake.challenge };
}

async function acceptance(f: Awaited<ReturnType<typeof fixture>>, work: typeof dotRunnerAssignments.$inferSelect, issueId?: string) {
  const requestId = randomUUID();
  await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: work.id, requestId,
    digest: "accept", command: { action: "accept" }, status: "admitted" });
  const binding = { companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
    bindingGeneration: 1, runId: work.runId, normalizedSessionId: work.normalizedSessionId,
    turnId: work.turnId, assignmentRevision: work.revision };
  const port = dotRunnerBroker(db).port({ binding: { ...binding, issueId }, provider: { binding: { ...binding,
    acceptByUnixMs: work.acceptBy.getTime(), expiresAtUnixMs: work.expiresAt.getTime() } } });
  return () => port.settle({ sourceEventId: randomUUID(), payload: { requestId, binding, outcome: { status: "accepted" } } });
}

describe("early Grok chat wake", () => {
  async function started() {
    const f = await fixture();
    const admitted = await f.admitWork("offered");
    // The run is preparing: take the offer away until the test makes it.
    await db.delete(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, admitted.work.id));
    f.delivery.mockClear();
    const early = (await f.service.reserveEarlyChatWake(admitted.run, f.pairing.bindingId))!;
    const offer = async () => {
      await db.insert(dotRunnerAssignments).values(admitted.work);
      return f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
        sourceEventId: `offer:${admitted.run.id}`, kind: "mailbox_updated", assignmentId: admitted.work.id, runId: admitted.run.id });
    };
    const ack = { correlationId: early.id, bindingId: early.bindingId, bindingGeneration: early.bindingGeneration };
    return { ...f, ...admitted, early, offer, ack, send: () => f.service.send(f.company.id, f.agent.id, early.id) };
  }

  it("wakes the Bot before the offer and hands it the work in the same acknowledgement", async () => {
    const f = await started();
    await f.send();
    expect(f.delivery).toHaveBeenCalledTimes(1);
    expect(Object.keys(f.delivery.mock.calls[0]![1]).sort()).toEqual(["after", "bindingGeneration", "bindingId", "correlationId", "kind", "schema"]);
    const acknowledged = f.service.acknowledge(f.principal, f.ack);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect((await f.offer()).id).toBe(f.early.id);
    expect(await acknowledged).toMatchObject({ offerAvailable: true, assignmentId: f.work.id });
    // A replayed offer event does not start a second routine.
    expect((await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
      sourceEventId: `offer:${f.run.id}`, kind: "mailbox_updated", assignmentId: f.work.id, runId: f.run.id })).id).toBe(f.early.id);
  });

  it("sends the filled wake once when the offer arrives before delivery", async () => {
    const f = await started();
    expect((await f.offer()).id).toBe(f.early.id);
    await f.send();
    await f.send();
    expect(f.delivery).toHaveBeenCalledTimes(1);
    expect(await f.service.acknowledge(f.principal, f.ack)).toMatchObject({ offerAvailable: true, assignmentId: f.work.id });
  });

  it("offers nothing when the run ends first, and a later offer gets its own wake", async () => {
    const f = await started();
    await f.send();
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.run.id));
    const receipt = await f.service.acknowledge(f.principal, f.ack);
    expect(receipt).toMatchObject({ offerAvailable: false });
    expect(receipt).not.toHaveProperty("assignmentId");
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, f.run.id));
    const normal = await f.offer();
    expect(normal).toMatchObject({ assignmentId: f.work.id, status: "prepared" });
    expect(normal.id).not.toBe(f.early.id);
  });

  it("does not send for an ended run or hold the connection after an uncertain empty wake", async () => {
    const ended = await started();
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, ended.run.id));
    await expect(ended.send()).rejects.toThrow("has ended");
    expect(ended.delivery).not.toHaveBeenCalled();

    const uncertain = await started();
    uncertain.delivery.mockResolvedValueOnce({ delivery: "unknown", httpStatus: null });
    await uncertain.send();
    expect(await uncertain.service.recoveryNeeded(uncertain.company.id, uncertain.agent.id)).toBe(false);
    expect((await uncertain.offer()).id).not.toBe(uncertain.early.id);
  });

  it("allows new routine credentials once an empty wake's run has ended", async () => {
    const f = await started();
    await f.send();
    const replace = () => f.service.configure({ ...f.config, expectedRevision: 1, webhookKey: "replacement-sender-key" });
    await expect(replace()).rejects.toThrow("before replacing routine credentials");
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, f.run.id));
    expect(await replace()).toMatchObject({ verified: false });
    await expect(f.service.acknowledge(f.principal, f.ack)).rejects.toThrow("authority changed");
  });

  it("starts early only for a new direct chat that Grok will answer", async () => {
    const f = await started();
    await db.delete(grokBotDispatches).where(eq(grokBotDispatches.id, f.early.id));
    const chat = { ...f.run, contextSnapshot: { source: "issue.comment", conversationMode: true } };
    const agent = { ...f.agent, adapterConfig: { provider: "grok_bot", externalBindingId: f.pairing.bindingId } };
    const early = () => db.select().from(grokBotDispatches).where(and(eq(grokBotDispatches.bindingId, f.pairing.bindingId),
      eq(grokBotDispatches.kind, "mailbox_updated")));
    await startEarlyGrokChatWake(db, chat, { ...agent, runtimeConfig: { aiConnection: { mode: "router", connectionId: randomUUID() } } });
    await startEarlyGrokChatWake(db, { ...chat, retryOfRunId: randomUUID() }, agent);
    await startEarlyGrokChatWake(db, { ...chat, contextSnapshot: { source: "issue.update" } }, agent);
    await startEarlyGrokChatWake(db, { ...chat, contextSnapshot: { ...chat.contextSnapshot, conversationMode: false } }, agent);
    await startEarlyGrokChatWake(db, { ...chat, contextSnapshot: { ...chat.contextSnapshot, grokProactiveRequest: { bindingId: f.pairing.bindingId } } }, agent);
    await startEarlyGrokChatWake(db, chat, { ...agent, adapterConfig: { provider: "grok_bot" } });
    expect(await early()).toEqual([]);
    await startEarlyGrokChatWake(db, chat, agent);
    expect(await early()).toMatchObject([{ status: "prepared", assignmentId: null }]);
  });

  it("stops waiting for a slow offer, which then gets its own wake", async () => {
    const f = await started();
    await f.send();
    const service = grokRoutineService(db, f.delivery, { earlyOfferWaitMs: 300 });
    expect(await service.acknowledge(f.principal, f.ack)).toMatchObject({ offerAvailable: false });
    const normal = await f.offer();
    expect(normal.id).not.toBe(f.early.id);
    await f.service.send(f.company.id, f.agent.id, normal.id);
    expect(await service.acknowledge(f.principal, { ...f.ack, correlationId: normal.id })).toMatchObject({ offerAvailable: true, assignmentId: f.work.id });
  });

  it("explains that a rejected early wake needs no retry", async () => {
    const f = await started();
    f.delivery.mockResolvedValueOnce({ delivery: "rejected", httpStatus: 429 });
    await f.send();
    await expect(f.service.retryRejected(f.company.id, f.agent.id, f.config.operatorId, f.early.id)).rejects.toThrow("needs no retry");
    expect((await f.offer()).id).not.toBe(f.early.id);
  });

  it("keeps the recovery hold when a wake that carries work has an uncertain delivery", async () => {
    const f = await started();
    await f.offer();
    f.delivery.mockResolvedValueOnce({ delivery: "unknown", httpStatus: null });
    await f.send();
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
  });

  it("refuses another connection's acknowledgement and skips an unverified routine", async () => {
    const f = await started();
    const other = await fixture();
    await f.send();
    await expect(other.service.acknowledge(other.principal, f.ack)).rejects.toThrow("outside this connection");
    const [run] = await db.insert(heartbeatRuns).values({ companyId: other.company.id, agentId: other.agent.id, status: "running" }).returning();
    expect(await other.service.reserveEarlyChatWake(run!, other.pairing.bindingId)).toBeNull();
  });
});

describe("durable Grok routine qualification", () => {
  it("reads the current Grok routine and its last exchange in one statement before checking recovery", async () => {
    const f = await fixture();
    const single = createDb(databaseUrl, { maxConnections: 1 });
    const meter = meterDatabaseStatements(single, databaseUrl);
    const service = grokRoutineService(single);
    const read = () => service.state(f.company.id, f.agent.id, f.pairing.bindingId);
    try {
      expect(await read()).toMatchObject({ verified: false, lastExchange: null });
      const row = await verification(f);
      await f.service.send(f.company.id, f.agent.id, row.id);
      await f.service.acknowledge(f.principal, acknowledgement(row));
      const before = meter.read();
      const ready = await read();
      const after = meter.read();
      expect(ready).toMatchObject({ verified: true, recoveryNeeded: false,
        lastExchange: { id: row.id, kind: "verify", status: "acknowledged", acknowledgedAt: expect.any(Date) } });
      expect(await service.state(randomUUID(), f.agent.id, f.pairing.bindingId)).toBeNull();
      await db.update(dotAgentBindings).set({ generation: row.bindingGeneration + 1 }).where(eq(dotAgentBindings.id, row.bindingId));
      expect(await read()).toMatchObject({ verified: false, lastExchange: { id: row.id } });
      await db.update(dotAgentBindings).set({ generation: row.bindingGeneration }).where(eq(dotAgentBindings.id, row.bindingId));
      await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
      expect(await read()).toMatchObject({ verified: false, lastExchange: { id: row.id } });
      await db.update(grokBotRoutines).set({ revision: row.routineRevision + 1 }).where(eq(grokBotRoutines.id, row.routineId));
      expect(await read()).toMatchObject({ verified: false, lastExchange: null });
      expect(after.waits - before.waits).toBeLessThanOrEqual(2);
      expect(after.statements - before.statements).toBeLessThanOrEqual(3);
    } finally {
      meter.uninstall();
      await single.$client.end({ timeout: 1 });
    }
  });

  it("checks routine, dispatch and workspace recovery in one wait and two statements", async () => {
    const f = await fixture();
    const row = await verification(f);
    const meteredDb = createDb(databaseUrl);
    const meter = meterDatabaseStatements(meteredDb, databaseUrl);
    const service = grokRoutineService(meteredDb);
    const check = async (expected: boolean) => {
      const before = meter.read();
      const recovery = await service.recoveryNeeded(f.company.id, f.agent.id);
      const after = meter.read();
      expect(recovery).toBe(expected);
      expect(after.waits - before.waits).toBe(1);
      expect(after.statements - before.statements).toBe(2);
    };
    try {
      await check(false);
      await db.update(grokBotDispatches).set({ status: "unknown" })
        .where(and(eq(grokBotDispatches.companyId, f.company.id), eq(grokBotDispatches.id, row.id)));
      await check(true);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  });

  it("refreshes task chat once an acceptance receipt commits", async () => {
    const f = await fixture();
    const { task, work } = await f.admitWork("offered");
    const accept = await acceptance(f, work, task.id);
    const updates: Array<Promise<typeof dotRunnerAssignments.$inferSelect | undefined>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(f.company.id, (event) => {
      if (event.type !== "heartbeat.run.progress" || event.payload.executionProjectionChanged !== true) return;
      expect(event.payload).toMatchObject({ issueId: task.id, runId: work.runId, agentId: work.agentId });
      updates.push(db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id))
        .then(([assignment]) => assignment));
    });
    try {
      await accept();
      await accept();
      expect(await Promise.all(updates)).toEqual([expect.objectContaining({ status: "accepted", acceptedAt: expect.any(Date) })]);
    } finally {
      unsubscribe();
    }
  });


  it.each(["revoked", "missing"] as const)("reports a %s grant as disconnected and requires the exact binding for cleanup", async state => {
    const f = await fixture();
    const verified = await verification(f);
    await f.service.send(f.company.id, f.agent.id, verified.id);
    await f.service.acknowledge(f.principal, acknowledgement(verified));
    const userId = f.principal.grant.userId;
    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", userId, companyIds: [f.company.id] };
      next();
    });
    app.use("/api", grokBotRoutes(db, f.oauth.config.resource));
    app.use((error: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.sendStatus(error.status ?? 500);
    });
    const path = `/api/companies/${f.company.id}/agents/${f.agent.id}/grok-binding`;
    expect((await request(app).get(path).expect(200)).body.binding).toMatchObject({ connected: true, wakeVerified: true });
    // Lose OAuth authority separately from local binding cleanup.
    if (state === "revoked") await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
    else await db.delete(mcpOauthGrants).where(eq(mcpOauthGrants.id, f.principal.grant.id));
    await db.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "work_session" })
      .where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    const connection = await request(app).get(path).expect(200);
    expect(connection.body.binding).toMatchObject({ id: f.pairing.bindingId, status: "ready", connected: false, wakeVerified: false,
      routine: { verified: false, lastExchange: state === "revoked" ? { id: verified.id, status: "acknowledged" } : null } });
    await request(app).post(path).send({}).expect(409);
    await request(app).delete(path).query({ expectedBindingId: f.pairing.bindingId }).expect(204);
    const replacement = await request(app).post(path).send({}).expect(201);
    await request(app).delete(path).query({ expectedBindingId: f.pairing.bindingId }).expect(409);
    expect((await request(app).get(path).expect(200)).body).toMatchObject({ recoveryNeeded: true,
      binding: { id: replacement.body.bindingId, status: "pairing", connected: false } });
    await request(app).delete(path).expect(204);
    await request(app).delete(path).expect(204);
    expect((await request(app).get(path).expect(200)).body).toMatchObject({ recoveryNeeded: true, binding: null });
    expect(f.delivery).toHaveBeenCalledTimes(1);
  });

  it("preflights current connection authority without treating database failures as readiness", async () => {
    const f = await fixture();
    const broker = dotRunnerBroker(db);
    const canStart = () => broker.canStartNewWork(f.company.id, f.agent.id, f.pairing.bindingId);
    expect(await canStart()).toBe(false);
    const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    await f.service.acknowledge(f.principal, acknowledgement(row));
    expect(await canStart()).toBe(true);
    expect(await broker.canStartNewWork(randomUUID(), f.agent.id, f.pairing.bindingId)).toBe(false);
    expect(await broker.canStartNewWork(f.company.id, f.agent.id, randomUUID())).toBe(false);
    await db.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "work_session" })
      .where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    expect(await canStart()).toBe(false);
    await db.update(grokBotRoutines).set({ recoveryRequiredAt: null, recoveryReason: null })
      .where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
    expect(await canStart()).toBe(false);
    const unavailable = new Error("synthetic database unavailable");
    vi.spyOn(broker, "snapshot").mockRejectedValueOnce(unavailable);
    await expect(canStart()).rejects.toBe(unavailable);
  });

  it("holds public heartbeat input before claiming a Runner while Grok recovery is required", async () => {
    const f = await fixture();
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agent.id));
    const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    await f.service.acknowledge(f.principal, acknowledgement(row));
    await db.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "work_session" })
      .where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Wait for Grok inspection",
      status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.principal.grant.userId }).returning();
    const runtime = environmentRuntimeService(db);
    const acquire = vi.spyOn(runtime, "acquireRunLease").mockRejectedValue(new Error("Unexpected provider allocation"));
    const heartbeat = heartbeatService(db, { environmentRuntime: runtime });
    try {
      await heartbeat.wakeup(f.agent.id, { source: "assignment", reason: "issue_assigned",
        requestedByActorType: "user", requestedByActorId: f.principal.grant.userId,
        payload: { issueId: task.id }, contextSnapshot: { issueId: task.id } });
      await heartbeat.drainActiveRunExecutions();
      for (let poll = 0; poll < 3; poll++) await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id));
      expect(runs).toEqual([expect.objectContaining({ status: "queued", startedAt: null })]);
      expect(await db.select().from(environmentLeases).where(eq(environmentLeases.companyId, f.company.id))).toEqual([]);
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.agentId, f.agent.id))).toEqual([]);
      expect(await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.bindingId, f.pairing.bindingId)))
        .toEqual([expect.objectContaining({ id: row.id, status: "acknowledged" })]);
      expect(acquire).not.toHaveBeenCalled();
      expect((await db.select().from(issues).where(eq(issues.id, task.id)))[0].status).toBe("todo");
    } finally {
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
      await heartbeat.drainActiveRunExecutions();
    }
  });

  it("receives an authenticated Grok acknowledgement through the actual MCP transport without exposing personal or Dot event tools", async () => {
    const f = await fixture(); const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    const app = express(); app.use(express.json());
    const dispatch = async () => { throw new Error("Personal dispatch forbidden"); };
    const extension = createDotRunnerMcpTools(db);
    const listTools = vi.spyOn(extension, "listTools");
    app.use(publicMcpIngressRoutes(f.oauth, createPublicMcpExecutor(db, f.oauth, dispatch), undefined, extension));
    const invoke = (method: string, params: unknown) => request(app).post("/mcp/runner")
      .set("Authorization", `Bearer ${f.tokens.access_token}`).set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method, params });
    const list = await invoke("tools/list", {});
    expect(list.status).toBe(200);
    const names = list.body.result.tools.map((tool: {name: string}) => tool.name);
    expect(names).toContain("paperclip_grok_ack_wake");
    const bridge = list.body.result.tools.find((tool: { name: string }) => tool.name === "paperclip_grok_tool");
    expect(bridge.description).toContain("paperclip_grok_accept_and_reply");
    expect(bridge.description).not.toContain("Invoke paperclip_finish or paperclip_block before ending the turn");
    expect(bridge.description).toContain("completionInstructions");
    const inboxTool = list.body.result.tools.find((tool: { name: string }) => tool.name === "paperclip_grok_inbox");
    expect(inboxTool.description).toContain("Continue paging only when a page contains 50 items and nextCursor advances.");
    expect(inboxTool.description).not.toMatch(/drain after every (?:event|routine wake)/i);
    expect(inboxTool.inputSchema.properties.after).toMatchObject({ type: "integer", minimum: 0 });
    expect(names).not.toContain("paperclip_dot_confirm_event");
    expect(names).not.toContain("paperclip_call_api");
    expect(listTools).toHaveBeenCalledTimes(1);
    for (const name of ["paperclip_dot_confirm_event", "paperclip_call_api", "unlisted_tool"]) {
      const denied = await invoke("tools/call", { name, arguments: {} });
      expect(denied.body.result).toMatchObject({ isError: true, content: [{ text: "This tool is unavailable on the agent connection." }] });
    }
    const reply = await invoke("tools/call", { name: "paperclip_grok_ack_wake", arguments: { ...acknowledgement(row), includeAssignment: true } });
    expect(reply.status).toBe(200);
    expect(reply.body.result.structuredContent).toMatchObject({ outcome: "completed", result: { status: "acknowledged" } });
    expect(reply.body.result.structuredContent.result).not.toHaveProperty("assignmentId");
    expect(reply.body.result.structuredContent.result).not.toHaveProperty("assignment");
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: true });

    const { work } = await f.admitWork("offered");
    const wake = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
      assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    await f.service.send(f.company.id, f.agent.id, wake.id);
    const ack = { correlationId: wake.id, bindingId: wake.bindingId, bindingGeneration: wake.bindingGeneration };
    const controller = and(eq(nativeRunFinalizations.companyId, f.company.id), eq(nativeRunFinalizations.runId, work.runId));
    await db.update(nativeRunFinalizations).set({
      recoveryState: "awaiting_runner_reattach", leaseExpiresAt: new Date(Date.now() - 100),
      recoveryHistory: [{ disposition: "restart_suspended", at: new Date().toISOString() }],
    }).where(controller);
    const retry = await invoke("tools/call", { name: "paperclip_grok_ack_wake", arguments: ack });
    expect(retry.body.result.isError).toBe(true);
    expect(retry.body.result).not.toHaveProperty("structuredContent");
    expect(retry.body.result.content[0].text).toMatch(/retry paperclip_grok_ack_wake.*same arguments/i);
    const [pending] = await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, wake.id));
    expect(pending).toMatchObject({ status: "accepted", acknowledgedAt: null });
    await db.update(nativeRunFinalizations).set({
      recoveryState: null, leaseExpiresAt: new Date(Date.now() + 60_000),
    }).where(controller);
    const offered = await invoke("tools/call", { name: "paperclip_grok_ack_wake", arguments: ack });
    expect(offered.status).toBe(200);
    expect(offered.body.result.structuredContent).toMatchObject({ outcome: "completed", result: { status: "acknowledged", assignmentId: work.id } });
    expect(offered.body.result.structuredContent.result).not.toHaveProperty("assignment");

    const pickup = async () => (await invoke("tools/call", {
      name: "paperclip_grok_ack_wake", arguments: { ...ack, includeAssignment: true },
    })).body.result.structuredContent.result;
    const read = await invoke("tools/call", { name: "paperclip_grok_read", arguments: { assignmentId: work.id } });
    const assignment = read.body.result.structuredContent.result;
    expect(assignment).toMatchObject({ status: "offered", assignmentId: work.id });
    expect(assignment.toolUsageInstructions).toMatch(/replyCall.*paperclip_grok_inbox/);
    expect(assignment.toolUsageInstructions).toContain("check paperclip_grok_inbox once just before reporting");
    expect(assignment.toolUsageInstructions).toContain("Follow the current assignment instructions if an older routine gives different inbox or completion steps.");
    expect(assignment.completionInstructions).toContain("Use one paperclip_grok_finish call");
    const firstPickup = await pickup();
    const repeatedPickup = await pickup();
    expect(firstPickup.assignment).toEqual(assignment);
    expect(repeatedPickup).toMatchObject({ status: "acknowledged", assignmentId: work.id });
    await db.update(dotRunnerAssignments).set({ acceptBy: new Date(0) }).where(eq(dotRunnerAssignments.id, work.id));
    const expired = await pickup();
    expect(expired).toMatchObject({ status: "acknowledged", correlationId: wake.id, offerAvailable: false });
    expect(expired).not.toHaveProperty("assignment");
    expect(expired).not.toHaveProperty("assignmentId");
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date() }).where(eq(dotRunnerAssignments.id, work.id));
    const late = await pickup();
    expect(late.offerAvailable).toBe(false);
    expect(late).not.toHaveProperty("assignment");
    expect(late).not.toHaveProperty("assignmentId");
  });

  it("preserves a correction arriving after the first Grok inbox page", async () => {
    const f = await fixture();
    const verified = await verification(f);
    await f.service.send(f.company.id, f.agent.id, verified.id);
    await f.service.acknowledge(f.principal, acknowledgement(verified));
    const { work } = await f.admitWork("accepted");
    const extension = createDotRunnerMcpTools(db);
    const inbox = async (after: number) => {
      const { result } = await extension.callTool(f.principal, "paperclip_grok_inbox", { after });
      return result as Awaited<ReturnType<ReturnType<typeof dotRunnerBroker>["mailbox"]>>;
    };
    const baseline = await inbox(0);
    const reference = {
      companyId: f.company.id, bindingId: f.pairing.bindingId, bindingGeneration: baseline.generation, assignmentId: work.id,
    };
    const old = await db.insert(dotMailboxItems).values(Array.from({ length: 50 }, () => ({
      ...reference, kind: "operation_result" as const, sourceEventId: randomUUID(),
      references: { assignmentId: work.id, requestId: randomUUID() },
    }))).returning({ id: dotMailboxItems.id });
    const first = await inbox(baseline.nextCursor);
    expect(first.items.map(item => item.id)).toEqual(old.map(item => item.id));
    expect(first.nextCursor).toEqual(first.items.at(-1)?.id);

    const commentId = randomUUID();
    await db.insert(dotMailboxItems).values({
      ...reference, kind: "follow_up", sourceEventId: randomUUID(), references: { assignmentId: work.id, commentId },
    });
    const second = await inbox(first.nextCursor);
    expect(second.items).toEqual([expect.objectContaining({
      assignmentId: work.id, kind: "follow_up", references: { assignmentId: work.id, commentId },
    })]);
    expect(second.nextCursor).toEqual(second.items[0]!.id);
    expect(await inbox(second.nextCursor)).toMatchObject({ nextCursor: second.nextCursor, items: [] });
  });

  it("rejects acknowledgement after the authorizing person loses permission to manage the agent", async () => {
    const f = await fixture(); const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    await accessService(db).setPrincipalPermission(f.company.id, "user", f.principal.grant.userId, "agents:create", false, f.principal.grant.userId);
    await expect(f.service.acknowledge(f.principal, acknowledgement(row))).rejects.toThrow("permission");
  });

  it("filters private current and queued tasks from the connection overview", async () => {
    const f = await fixture();
    const reader = randomUUID();
    await db.insert(authUsers).values({ id: reader, name: "Reader", email: `${reader}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: f.company.id, principalType: "user", principalId: reader, membershipRole: "member", status: "active" });
    const [privateTask] = await db.insert(issues).values({ companyId: f.company.id, title: "Private strategy", visibility: "private", createdByUserId: f.principal.grant.userId, assigneeAgentId: f.agent.id, status: "todo" }).returning();
    await db.insert(issues).values({ companyId: f.company.id, title: "Visible task", assigneeAgentId: f.agent.id, status: "todo" });
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "running", invocationSource: "assignment", triggerDetail: "system", nativeIssueId: privateTask!.id }).returning();
    await db.insert(dotRunnerAssignments).values({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId, bindingGeneration: 1,
      runId: run!.id, normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1, catalogDigest: "fixture", projection: {},
      status: "accepted", acceptBy: new Date(Date.now() + 60000), expiresAt: new Date(Date.now() + 60000) });
    const app = express(); app.use((req, _res, next) => { req.actor = { type: "board", source: "session", userId: reader, companyIds: [f.company.id], memberships: [{ companyId: f.company.id, membershipRole: "member", status: "active" }] }; next(); });
    app.use("/api", grokBotRoutes(db, f.oauth.config.resource));
    const path = `/api/companies/${f.company.id}/agents/${f.agent.id}/grok-binding`;
    const hidden = await request(app).get(path).expect(200);
    expect(hidden.body).toMatchObject({ currentTask: null, queuedTaskCount: 1 });
    expect(JSON.stringify(hidden.body)).not.toContain("Private strategy");
    await db.update(issues).set({ responsibleUserId: reader }).where(eq(issues.id, privateTask!.id));
    const visible = await request(app).get(path).expect(200);
    expect(visible.body).toMatchObject({ currentTask: { id: privateTask!.id, title: "Private strategy" }, queuedTaskCount: 2 });
  });

  it.each(["dispatch", "work_session"] as const)("closes settled wake obligations without clearing a %s hold incorrectly", async reason => {
    const f = await fixture(); const verified = await verification(f);
    await f.service.send(f.company.id, f.agent.id, verified.id); await f.service.acknowledge(f.principal, acknowledgement(verified));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, status: "succeeded", invocationSource: "assignment", triggerDetail: "system" }).returning();
    const [work] = await db.insert(dotRunnerAssignments).values({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId, bindingGeneration: 1,
      runId: run!.id, normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1, catalogDigest: "fixture", projection: {},
      status: "settled", acceptBy: new Date(), expiresAt: new Date(Date.now() - 1) }).returning();
    const wake = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
      assignmentId: work!.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    await db.update(grokBotDispatches).set({ status: "unknown", sentAt: new Date() }).where(eq(grokBotDispatches.id, wake.id));
    await db.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: reason }).where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    await db.transaction(tx => grokRoutineService(tx as unknown as typeof db).settleWorkNotifications(f.company.id, f.pairing.bindingId, work!.id));
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, wake.id)))[0]!.status).toBe("cancelled");
    const ack = { correlationId: wake.id, bindingId: wake.bindingId, bindingGeneration: wake.bindingGeneration };
    const receipt = await f.service.acknowledge(f.principal, ack);
    expect(receipt).toMatchObject({ status: "acknowledged", remoteTerminationConfirmed: false });
    expect(receipt).not.toHaveProperty("assignmentId");
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(reason === "work_session");
    await expect(dotRunnerBroker(db).operation(f.principal, work!.id, randomUUID(), "progress", { text: "late effect" })).rejects.toThrow("expired");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work!.id)))[0]!.status).toBe("settled");
    await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, work!.id));
    await expect(f.service.acknowledge(f.principal, ack)).rejects.toThrow("revoked");
  });

  it("keeps HTTP delivery and authenticated reply separate, with auditable agent and authorizer", async () => {
    const f = await fixture();
    const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: false, lastExchange: { status: "accepted", httpStatus: 200, acknowledgedAt: null } });
    expect((await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, row.bindingId)))[0]!.status).toBe("connected");
    expect(await f.service.acknowledge(f.principal, acknowledgement(row))).not.toHaveProperty("assignmentId");
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: true, recoveryNeeded: false, lastExchange: { status: "acknowledged" } });
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id), eq(activityLog.action, "grok.wake_verified")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "agent", actorId: f.agent.id, details: { authorizingPersonId: f.principal.grant.userId, correlationId: row.id } });
    expect(JSON.stringify(await f.service.state(f.company.id, f.agent.id, row.bindingId))).not.toContain("synthetic-sender-key");
  });

  it("reserves once across concurrent attempts and never resends accepted work after a new controller starts", async () => {
    const f = await fixture(), source = randomUUID();
    const rows = await Promise.all([1, 2, 3].map(() => verification(f, source)));
    expect(new Set(rows.map(r => r.id)).size).toBe(1);
    await Promise.all(rows.map(r => f.service.send(f.company.id, f.agent.id, r.id)));
    const restarted = grokRoutineService(db, f.delivery);
    await restarted.send(f.company.id, f.agent.id, rows[0]!.id);
    expect(f.delivery).toHaveBeenCalledTimes(1);
    await expect(verification(f)).rejects.toThrow("outstanding delivery");
  });

  it("bounds serial authority reads through Grok handoff on one connection", async () => {
    const f = await fixture();
    const { work } = await f.admitWork("offered");
    const single = createDb(databaseUrl, { maxConnections: 1 });
    const meter = meterDatabaseStatements(single, databaseUrl);
    f.delivery.mockClear();
    const handoffs: ReturnType<typeof meter.read>[] = [];
    let statusAtHandoff: string | undefined;
    f.delivery.mockImplementationOnce(async () => {
      handoffs.push(meter.read());
      const [claimed] = await db.select({ status: grokBotDispatches.status }).from(grokBotDispatches)
        .where(eq(grokBotDispatches.assignmentId, work.id));
      statusAtHandoff = claimed?.status;
      return { delivery: "accepted", httpStatus: 200 };
    });
    try {
      const service = grokRoutineService(single, f.delivery);
      const before = meter.read();
      const wake = await service.reserve({ companyId: f.company.id, agentId: f.agent.id,
        bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
      const prepared = meter.read();
      await service.send(f.company.id, f.agent.id, wake.id);
      await service.send(f.company.id, f.agent.id, wake.id);
      expect(f.delivery).toHaveBeenCalledExactlyOnceWith(expect.anything(), wake.payload);
      expect(statusAtHandoff).toBe("sending");
      const [saved] = await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, wake.id));
      expect(saved?.status).toBe("accepted");
      expect(prepared.waits - before.waits).toBeLessThanOrEqual(11);
      expect(prepared.statements - before.statements).toBeLessThanOrEqual(12);
      expect(handoffs[0]!.waits - prepared.waits).toBeLessThanOrEqual(34);
      expect(handoffs[0]!.statements - prepared.statements).toBeLessThanOrEqual(38);
    } finally {
      meter.uninstall();
      await single.$client.end({ timeout: 1 });
    }
  }, 10000);

  it("rechecks provider and company access before claiming a prepared Grok wake", async () => {
    const f = await fixture();
    const wake = await verification(f);
    const send = () => f.service.send(f.company.id, f.agent.id, wake.id);
    const settings = instanceSettingsService(db);
    try {
      await settings.updateExperimental({ enableGrokBot: false });
      await expect(send()).rejects.toMatchObject({ code: "access_denied" });
    } finally {
      await settings.updateExperimental({ enableGrokBot: true });
    }
    await db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.company.id));
    await expect(send()).rejects.toMatchObject({ code: "access_denied" });
    expect(f.delivery).not.toHaveBeenCalled();
    const [pending] = await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, wake.id));
    expect(pending).toMatchObject({ status: "prepared", sentAt: null });
    await db.update(companies).set({ status: "active" }).where(eq(companies.id, f.company.id));
    await send();
    expect(f.delivery).toHaveBeenCalledExactlyOnceWith(expect.anything(), wake.payload);
  });

  it("lets an unrelated Bot acknowledge work while another company's webhook is stalled", async () => {
    const slow = await fixture(), healthy = await fixture();
    async function offer(f: Awaited<ReturnType<typeof fixture>>) {
      const { work } = await f.admitWork("offered");
      return f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
        bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    }
    const first = await offer(slow);
    const second = await offer(healthy);
    const gate = Promise.withResolvers<void>();
    const dispatched: string[] = [];
    const dispatcher = createGrokRoutineDispatcher(db, () => true, async (_secret, wake) => {
      dispatched.push(wake.correlationId);
      if (wake.correlationId === first.id) await gate.promise;
      return { delivery: "accepted", httpStatus: 200 };
    });
    const tick = dispatcher.tick();
    try {
      await vi.waitFor(() => {
        expect(dispatched).toContain(first.id);
        expect(dispatched).toContain(second.id);
      }, { timeout: 3000 });
      const ack = await healthy.service.acknowledge(healthy.principal, acknowledgement(second));
      expect(ack).toMatchObject({ status: "acknowledged", assignmentId: second.assignmentId });
    } finally {
      gate.resolve();
      await tick;
    }
    await dispatcher.tick();
    expect(dispatched.filter(id => id === first.id || id === second.id).sort()).toEqual([first.id, second.id].sort());
  });

  it("drains two in-flight webhooks on abort and resumes the remainder once across competing restarts", async () => {
    const rows = [];
    for (let i = 0; i < 5; i++) rows.push(await verification(await fixture()));
    const pending = new Set(rows.map(row => row.id));
    const stop = new AbortController();
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const deliver = async (_secret: unknown, wake: GrokRoutineWake) => {
      if (pending.has(wake.correlationId)) {
        calls.push(wake.correlationId);
        await gate.promise;
      }
      return { delivery: "unknown" as const, httpStatus: null };
    };
    const controller = () => createGrokRoutineDispatcher(db, () => true, deliver);
    const dispatcher = controller();
    const tick = dispatcher.tick(stop.signal);
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });
      stop.abort();
      expect(dispatcher.tick()).toBe(tick);
    } finally {
      gate.resolve();
      await tick;
    }
    expect(calls).toHaveLength(2);
    await Promise.all([controller().tick(), controller().tick()]);
    await controller().tick();
    expect(calls.sort()).toEqual([...pending].sort());
  });

  it("reconciles a lost HTTP response with the same authenticated challenge without retrying", async () => {
    const f = await fixture(); f.delivery.mockResolvedValue({ delivery: "unknown", httpStatus: null });
    const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ recoveryNeeded: true, verified: false });
    await f.service.acknowledge(f.principal, acknowledgement(row));
    await f.service.acknowledge(f.principal, acknowledgement(row));
    expect(f.delivery).toHaveBeenCalledTimes(1);
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ recoveryNeeded: false, verified: true });
  });

  it("does not downgrade an authenticated acknowledgement when an ambiguous transport response arrives later", async () => {
    const f = await fixture(); const row = await verification(f);
    f.delivery.mockImplementation(async () => { await f.service.acknowledge(f.principal, acknowledgement(row)); return { delivery: "unknown", httpStatus: 504 }; });
    await f.service.send(f.company.id, f.agent.id, row.id);
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ recoveryNeeded: false, verified: true, lastExchange: { status: "acknowledged" } });
  });

  it("keeps crashed sending intents in recovery and prevents credential replacement while delivery is uncertain", async () => {
    const f = await fixture(); const row = await verification(f);
    await db.update(grokBotDispatches).set({ status: "sending", sentAt: new Date(Date.now() - 60000), updatedAt: new Date(Date.now() - 60000) }).where(eq(grokBotDispatches.id, row.id));
    await f.service.send(f.company.id, f.agent.id, row.id);
    expect(f.delivery).not.toHaveBeenCalled();
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ recoveryNeeded: true });
    await expect(f.service.configure({ ...f.config, expectedRevision: 1 })).rejects.toThrow("recover");
  });

  it("does not send a verification recovered and replaced while its credentials were loading", async () => {
    const f = await fixture();
    const row = await verification(f);
    const replacement = { ...f.config, expectedRevision: 1, webhookKey: "replacement-synthetic-key" };
    const duringLookup = vi.fn<() => Promise<void>>().mockResolvedValue(undefined).mockImplementationOnce(async () => {
      await db.update(grokBotDispatches).set({ updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(grokBotDispatches.id, row.id));
      expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
      await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
      await f.service.configure(replacement);
    });
    const original = secretModule.secretService;
    vi.spyOn(secretModule, "secretService").mockImplementation(database => {
      const service = original(database);
      return { ...service, resolveSecretValue: async (...args) => {
        const value = await service.resolveSecretValue(...args);
        await duringLookup();
        return value;
      } };
    });

    await f.service.send(f.company.id, f.agent.id, row.id);
    expect(duringLookup).toHaveBeenCalledTimes(1);
    expect(f.delivery).not.toHaveBeenCalled();
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, row.id)))[0]?.status).toBe("cancelled");
    await expect(f.service.acknowledge(f.principal, acknowledgement(row))).rejects.toThrow("cancelled");

    const fresh = await verification(f);
    await f.service.send(f.company.id, f.agent.id, fresh.id);
    expect(f.delivery).toHaveBeenCalledExactlyOnceWith({ webhookUrl: replacement.webhookUrl, webhookKey: replacement.webhookKey }, fresh.payload);
    await f.service.acknowledge(f.principal, acknowledgement(fresh));
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: true, recoveryNeeded: false });
  });

  it("cancels a dispatch that expires after its claim and before transmission", async () => {
    const f = await fixture();
    const row = await verification(f);
    const original = secretModule.secretService;
    vi.spyOn(secretModule, "secretService").mockImplementation(database => {
      const service = original(database);
      return { ...service, resolveSecretValue: async (...args) => {
        const value = await service.resolveSecretValue(...args);
        await db.update(grokBotDispatches).set({ expiresAt: new Date(0) }).where(eq(grokBotDispatches.id, row.id));
        return value;
      } };
    });

    await f.service.send(f.company.id, f.agent.id, row.id);
    expect(f.delivery).not.toHaveBeenCalled();
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({
      verified: false, recoveryNeeded: false, lastExchange: { id: row.id, status: "cancelled", httpStatus: null },
    });
  });

  it.each(["wrong nonce", "wrong binding", "wrong generation", "expired", "revoked", "personal grant", "other company"])("rejects %s without readiness or accepted late results", async condition => {
    const f = await fixture(); const other = await fixture(); const row = await verification(f);
    await f.service.send(f.company.id, f.agent.id, row.id);
    const ack = acknowledgement(row);
    let principal = f.principal;
    if (condition === "wrong nonce") ack.challenge = "a-different-nonce-long-enough";
    if (condition === "wrong binding") ack.bindingId = other.pairing.bindingId;
    if (condition === "wrong generation") ack.bindingGeneration++;
    if (condition === "expired") await db.update(grokBotDispatches).set({ expiresAt: new Date(0) }).where(eq(grokBotDispatches.id, row.id));
    if (condition === "revoked") await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
    if (condition === "personal grant") principal = { ...f.principal, grant: { ...f.principal.grant, purpose: "personal" } };
    if (condition === "other company") principal = other.principal;
    await expect(f.service.acknowledge(principal, ack)).rejects.toThrow();
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: false });
  });

  it("stores URL and key together encrypted and rejects stale, foreign or unauthorized configuration", async () => {
    const f = await fixture();
    const [stored] = await db.select().from(grokBotRoutines).where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    expect(JSON.stringify(stored)).not.toContain(f.config.webhookKey);
    await expect(f.service.configure({ ...f.config, expectedRevision: 0 })).rejects.toThrow("changed");
    await expect(f.service.configure({ ...f.config, expectedRevision: 1, operatorId: randomUUID() })).rejects.toThrow("permission");
    await expect(f.service.configure({ ...f.config, expectedRevision: 1, companyId: randomUUID() })).rejects.toThrow();
    await expect(f.service.configure({ ...f.config, expectedRevision: 1, webhookUrl: "https://user:password@bot.example.test/routine" })).rejects.toThrow("Invalid");
  });
  it("retries only confirmed rejection, retaining receipts and deduplicating concurrent operator retries", async () => {
    const f = await fixture(); const row = await verification(f);
    f.delivery.mockResolvedValueOnce({ delivery: "rejected", httpStatus: 429 });
    await f.service.send(f.company.id, f.agent.id, row.id);
    await expect(f.service.retryRejected(f.company.id, f.agent.id, randomUUID(), row.id)).rejects.toThrow("permission");
    await expect(f.service.retryRejected(randomUUID(), f.agent.id, f.principal.grant.userId, row.id)).rejects.toThrow();
    await Promise.all([1, 2].map(() => f.service.retryRejected(f.company.id, f.agent.id, f.principal.grant.userId, row.id)));
    const receipts = await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.bindingId, f.pairing.bindingId));
    expect(receipts).toHaveLength(2);
    expect(receipts.find(receipt => receipt.id === row.id)).toMatchObject({ status: "rejected", httpStatus: 429 });
    const retry = receipts.find(receipt => receipt.id !== row.id)!;
    expect(retry).toMatchObject({ status: "accepted", sourceEventId: `retry:${row.id}` });
    expect(f.delivery).toHaveBeenCalledTimes(2);
    await expect(f.service.retryRejected(f.company.id, f.agent.id, f.principal.grant.userId, retry.id)).rejects.toThrow("confirmed rejected");
    await f.service.acknowledge(f.principal, acknowledgement(retry));
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: true });
  });

  it.each(["follow_up", "operation_result"] as const)("does not start another routine for %s during accepted work", async kind => {
    const f = await fixture(); const { work } = await f.admitWork("accepted");
    await db.update(grokBotRoutines).set({ lastContactAt: new Date(Date.now() - 60_000) }).where(eq(grokBotRoutines.bindingId, f.pairing.bindingId));
    const sourceEventId = randomUUID(); const requestId = randomUUID();
    if (kind === "follow_up") await db.insert(dotMailboxItems).values({ companyId: f.company.id,
      bindingId: f.pairing.bindingId, bindingGeneration: 1, assignmentId: work.id,
      kind: "follow_up", sourceEventId, references: { consumed: false } });
    else await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: work.id, requestId,
      digest: "synthetic-progress", command: { action: "tool", input: { name: "report_progress" } }, status: "completed",
      outcome: { status: "completed", result: { recorded: true } }, pendingReturnedAt: new Date(Date.now() - 30_000) });
    f.delivery.mockClear(); const dispatcher = createGrokRoutineDispatcher(db, () => true, f.delivery);
    await dispatcher.tick(); await dispatcher.tick();
    expect(f.delivery).not.toHaveBeenCalled();
    if (kind === "follow_up") {
      expect((await dotRunnerBroker(db).mailbox(f.principal)).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ sourceEventId, references: { consumed: false } }),
      ]));
    } else {
      expect(await dotRunnerBroker(db).operationStatus(f.principal, work.id, requestId)).toEqual({ status: "completed", result: { recorded: true } });
      expect((await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, requestId)))[0]?.observedAt).not.toBeNull();
    }
    expect((await dotRunnerBroker(db).read(f.principal, work.id)).toolUsageInstructions).toContain("paperclip_grok_operation_status");
  });

  it.each(["new offer", "prepared before restart"] as const)("does not echo delayed Bot-initiated work: %s", async scenario => {
    const f = await fixture(); const { work, run } = await f.admitWork("offered");
    await db.update(heartbeatRuns).set({ contextSnapshot: { grokProactiveRequest: {
      requestId: randomUUID(), bindingId: f.pairing.bindingId, bindingGeneration: 1,
    } } }).where(eq(heartbeatRuns.id, run.id));
    await db.update(dotRunnerAssignments).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(dotRunnerAssignments.id, work.id));
    const legacy = scenario === "prepared before restart" ? await f.service.reserve({
      companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
      assignmentId: work.id, kind: "mailbox_updated", sourceEventId: `proactive-admission:${work.id}`,
    }) : null;
    f.delivery.mockClear(); const dispatcher = createGrokRoutineDispatcher(db, () => true, f.delivery);
    await dispatcher.tick(); await dispatcher.tick();
    expect(f.delivery).not.toHaveBeenCalled();
    const wakes = await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.assignmentId, work.id));
    if (legacy) expect(wakes).toEqual([expect.objectContaining({ id: legacy.id, status: "cancelled" })]);
    else expect(wakes).toEqual([]);
    // The original conversation still owns and can accept the polled offer.
    await expect(dotRunnerBroker(db).read(f.principal, work.id)).resolves.toBeDefined();
    await (await acceptance(f, work))();
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id)))[0]?.status).toBe("accepted");
  });

  it("cancels a queued wake when its assignment was already accepted", async () => {
    const f = await fixture(); const { work } = await f.admitWork("offered");
    const queued = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date() }).where(eq(dotRunnerAssignments.id, work.id));
    f.delivery.mockClear(); await createGrokRoutineDispatcher(db, () => true, f.delivery).tick();
    expect(f.delivery).not.toHaveBeenCalled();
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, queued.id)))[0]?.status).toBe("cancelled");
  });

  it("retains the same prepared wake through a transient authority read failure", async () => {
    const f = await fixture();
    const row = await verification(f);
    const original = externalAuthority.authorizeExternalBotBinding;
    const interruption = new Error("Synthetic database read interruption");
    let failRead = true;
    vi.spyOn(externalAuthority, "authorizeExternalBotBinding").mockImplementation(async (...args) => {
      if (failRead && args[1].grant.id === f.principal.grant.id) {
        failRead = false;
        throw interruption;
      }
      return original(...args);
    });
    const dispatcher = createGrokRoutineDispatcher(db, () => true, f.delivery);

    await expect(dispatcher.tick()).rejects.toMatchObject({ errors: [interruption] });
    expect(f.delivery).not.toHaveBeenCalled();
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, row.id)))[0]?.status).toBe("prepared");

    await dispatcher.tick();
    await dispatcher.tick();
    expect(f.delivery).toHaveBeenCalledExactlyOnceWith({ webhookUrl: f.config.webhookUrl, webhookKey: f.config.webhookKey }, row.payload);
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, row.id)))[0]?.status).toBe("accepted");
  });

  it("stops retrying an expired prepared wake during a sustained authority read failure", async () => {
    const f = await fixture();
    const row = await verification(f);
    const original = externalAuthority.authorizeExternalBotBinding;
    const failedRead = vi.fn(() => { throw new Error("Synthetic database read outage"); });
    vi.spyOn(externalAuthority, "authorizeExternalBotBinding").mockImplementation(async (...args) => {
      if (args[1].grant.id === f.principal.grant.id) return failedRead();
      return original(...args);
    });
    const dispatcher = createGrokRoutineDispatcher(db, () => true, f.delivery);

    await expect(dispatcher.tick()).rejects.toThrow("Grok routine dispatch interrupted");
    expect(failedRead).toHaveBeenCalledTimes(1);
    await db.update(grokBotDispatches).set({ expiresAt: new Date(0) }).where(eq(grokBotDispatches.id, row.id));

    await dispatcher.tick();
    await dispatcher.tick();
    expect(failedRead).toHaveBeenCalledTimes(1);
    expect(f.delivery).not.toHaveBeenCalled();
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, row.id)))[0]?.status).toBe("cancelled");
  });

  it("cancels an unsent wake when acceptance commits during secret lookup", async () => {
    const f = await fixture(); const { work } = await f.admitWork("offered");
    const queued = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    const accept = await acceptance(f, work);
    const original = secretModule.secretService;
    vi.spyOn(secretModule, "secretService").mockImplementation(database => {
      const service = original(database);
      return { ...service, resolveSecretValue: async (...args) => { await accept(); return service.resolveSecretValue(...args); } };
    });
    f.delivery.mockClear();
    await f.service.send(f.company.id, f.agent.id, queued.id);
    expect(f.delivery).not.toHaveBeenCalled();
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, queued.id)))[0]).toMatchObject({ status: "cancelled", httpStatus: null });
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id)))[0]?.status).toBe("accepted");
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
  });

  it("serializes acceptance during the final send check without blocking an authenticated reply", async () => {
    const f = await fixture(); const { work } = await f.admitWork("offered");
    const queued = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    const accept = await acceptance(f, work);
    let accepting: Promise<void> | undefined; let authorityChecks = 0;
    const original = externalAuthority.authorizeExternalBotBinding;
    vi.spyOn(externalAuthority, "authorizeExternalBotBinding").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++authorityChecks === 3) {
        accepting = accept();
        await vi.waitFor(async () => {
          const waiting = await db.execute(sql`select pid from pg_locks where locktype = 'advisory' and not granted`);
          expect(waiting.length).toBeGreaterThan(0);
        });
      }
      return result;
    });
    f.delivery.mockClear();
    f.delivery.mockImplementation(async () => {
      expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id)))[0]?.status).toBe("offered");
      await f.service.acknowledge(f.principal, { correlationId: queued.id, bindingId: f.pairing.bindingId, bindingGeneration: 1 });
      return { delivery: "accepted", httpStatus: 200 };
    });
    await f.service.send(f.company.id, f.agent.id, queued.id);
    expect(accepting).toBeDefined(); await accepting;
    expect(f.delivery).toHaveBeenCalledTimes(1);
    expect((await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, queued.id)))[0]?.acknowledgedAt).not.toBeNull();
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id)))[0]?.status).toBe("accepted");
  });

  it("allows Stop to fence work while webhook delivery is pending", async () => {
    const f = await fixture(); const { work } = await f.admitWork("offered");
    const queued = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    const cancelRun = vi.fn().mockResolvedValue(undefined);
    const broker = dotRunnerBroker(db, { heartbeat: { wakeup: vi.fn(), cancelRun } });
    f.delivery.mockClear();
    f.delivery.mockImplementation(async () => {
      expect(await broker.stopGrokWork(f.company.id, f.agent.id, f.principal.grant.userId, work.runId))
        .toMatchObject({ stopped: true, remoteTerminationConfirmed: false });
      expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id)))[0]?.status).toBe("fenced");
      return { delivery: "unknown", httpStatus: null };
    });
    await f.service.send(f.company.id, f.agent.id, queued.id);
    expect(f.delivery).toHaveBeenCalledTimes(1); expect(cancelRun).toHaveBeenCalledTimes(1);
    expect((await db.select().from(grokBotRoutines).where(eq(grokBotRoutines.bindingId, f.pairing.bindingId)))[0]?.recoveryReason).toBe("work_session");
  });

  it("accepts a late acknowledgement after the Bot has claimed its offer", async () => {
    const f = await fixture(); const { work } = await f.admitWork("offered");
    const sent = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    await f.service.send(f.company.id, f.agent.id, sent.id);
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date() }).where(eq(dotRunnerAssignments.id, work.id));
    const receipt = await f.service.acknowledge(f.principal, { correlationId: sent.id, bindingId: f.pairing.bindingId, bindingGeneration: 1 });
    expect(receipt).toMatchObject({ status: "acknowledged", remoteTerminationConfirmed: false });
    expect(receipt).not.toHaveProperty("assignmentId");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, work.id)))[0]?.status).toBe("accepted");
  });

  it.each([
    ["ownership loss", false], ["ownership loss", true],
    ["turn_stopping", false], ["turn_stopping", true],
    ["binding change", true], ["controller change", true],
  ] as const)("withholds a Grok wake offer after %s during inbox lookup (replay=%s)", async (change, replay) => {
    const f = await fixture();
    const { work, task, run } = await f.admitWork("offered");
    const text = "Original task instructions";
    await db.update(dotRunnerAssignments).set({ projection: { text } }).where(eq(dotRunnerAssignments.id, work.id));
    const wake = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
      assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    await f.service.send(f.company.id, f.agent.id, wake.id);
    const ack = { correlationId: wake.id, bindingId: wake.bindingId, bindingGeneration: wake.bindingGeneration };
    const broker = dotRunnerBroker(db);
    const read = (id: string) => broker.read(f.principal, id, { compactChatOffer: true });
    const acknowledge = () => f.service.acknowledgeWithOfferHint(f.principal, ack);
    const dispatch = async () => (await db.select().from(grokBotDispatches).where(eq(grokBotDispatches.id, wake.id)))[0]!;
    if (replay) {
      await expect(acknowledgeGrokWake(acknowledge, true, read)).resolves.toMatchObject({
        assignmentId: work.id, offerAvailable: true, assignment: { text },
      });
    }
    const before = await dispatch();
    const result = await acknowledgeGrokWake(acknowledge, true, async id => {
      const { pending } = await db.transaction(async tx => {
        await tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings).where(eq(dotAgentBindings.id, wake.bindingId)).for("update");
        const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const pending = read(id).then(value => ({ value }), error => ({ error }));
        await vi.waitFor(async () => {
          const [state] = await db.execute<{ waiting: boolean }>(sql`select exists (
            select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
              and query ilike '%dot_agent_bindings%' and ${holder!.pid} = any(pg_blocking_pids(pid))
          ) as waiting`);
          expect(state?.waiting).toBe(true);
        }, { timeout: 5000, interval: 20 });
        if (change === "ownership loss") {
          await tx.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, task.id));
        } else if (change === "turn_stopping") {
          await tx.update(heartbeatRuns).set({ nativePhase: "turn_stopping" }).where(eq(heartbeatRuns.id, run.id));
        } else if (change === "binding change") {
          await tx.update(dotAgentBindings).set({ generation: wake.bindingGeneration + 1 }).where(eq(dotAgentBindings.id, wake.bindingId));
        } else {
          const controllerGeneration = work.controllerGeneration + 1;
          await tx.update(nativeRunFinalizations).set({ controllerGeneration }).where(eq(nativeRunFinalizations.runId, run.id));
          await tx.update(dotRunnerAssignments).set({ controllerGeneration }).where(eq(dotRunnerAssignments.id, work.id));
        }
        return { pending };
      });
      const outcome = await pending;
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    });
    expect(result).toMatchObject({ status: "acknowledged", correlationId: wake.id, offerAvailable: false });
    expect(result).not.toHaveProperty("assignmentId");
    expect(result).not.toHaveProperty("assignment");
    const saved = await dispatch();
    expect(saved.acknowledgedAt).toEqual(replay ? before.acknowledgedAt : expect.any(Date));
    if (change === "controller change") {
      await expect(acknowledgeGrokWake(acknowledge, true, read)).resolves.toMatchObject({
        assignmentId: work.id, offerAvailable: true, assignment: { text },
      });
    } else {
      await expect(acknowledge()).rejects.toMatchObject({ code: "access_denied", status: 409 });
    }
    expect(await dispatch()).toEqual(saved);
    expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.action, "grok.wake_acknowledged")))).toHaveLength(1);
    expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, work.id))).toHaveLength(0);
  });

  it("returns the exact offered assignment on acknowledgement and retries only while it can be accepted", async () => {
    const f = await fixture();
    const { work } = await f.admitWork("offered");
    const sent = await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id,
      bindingId: f.pairing.bindingId, assignmentId: work.id, kind: "mailbox_updated", sourceEventId: randomUUID() });
    await f.service.send(f.company.id, f.agent.id, sent.id);
    const ack = { correlationId: sent.id, bindingId: sent.bindingId, bindingGeneration: sent.bindingGeneration };
    const receipt = await f.service.acknowledge(f.principal, ack);
    expect(receipt).toEqual({ status: "acknowledged", correlationId: sent.id, offerAvailable: true, assignmentId: work.id,
      workSessionClosed: false, remoteTerminationConfirmed: false });
    expect(await f.service.acknowledge(f.principal, ack)).toEqual(receipt);

    await db.update(dotRunnerAssignments).set({ acceptBy: new Date(0) }).where(eq(dotRunnerAssignments.id, work.id));
    const expired = await f.service.acknowledge(f.principal, ack);
    expect(expired.offerAvailable).toBe(false);
    expect(expired).not.toHaveProperty("assignmentId");
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    await expect(f.service.acknowledge(f.principal, ack)).rejects.toThrow("authority is unavailable");
  });

  it("retries rejected offer delivery explicitly while retaining unread feedback", async () => {
    const f = await fixture(); const { work } = await f.admitWork("offered");
    const sourceEventId = randomUUID();
    await db.insert(dotMailboxItems).values({ companyId: f.company.id, bindingId: f.pairing.bindingId, bindingGeneration: 1,
      assignmentId: work!.id, kind: "follow_up", sourceEventId, references: { consumed: false } });
    await f.service.reserve({ companyId: f.company.id, agentId: f.agent.id, bindingId: f.pairing.bindingId,
      assignmentId: work.id, kind: "mailbox_updated", sourceEventId });
    f.delivery.mockClear(); f.delivery.mockResolvedValueOnce({ delivery: "rejected", httpStatus: 429 });
    const dispatcher = createGrokRoutineDispatcher(db, () => true, f.delivery);
    await dispatcher.tick(); await dispatcher.tick();
    expect(f.delivery).toHaveBeenCalledTimes(1);
    const [rejected] = await db.select().from(grokBotDispatches).where(and(eq(grokBotDispatches.assignmentId, work!.id), eq(grokBotDispatches.sourceEventId, sourceEventId)));
    expect(rejected).toMatchObject({ status: "rejected" });
    const retry = await f.service.retryRejected(f.company.id, f.agent.id, f.principal.grant.userId, rejected!.id);
    const correlationId = retry?.lastExchange?.id;
    expect(correlationId).not.toBe(rejected!.id);
    expect(await f.service.acknowledge(f.principal, { correlationId: correlationId!, bindingId: f.pairing.bindingId, bindingGeneration: 1 }))
      .toMatchObject({ status: "acknowledged", assignmentId: work.id });
    await dispatcher.tick();
    expect(f.delivery).toHaveBeenCalledTimes(2);
    const [input] = await db.select().from(dotMailboxItems).where(eq(dotMailboxItems.sourceEventId, sourceEventId));
    expect(input?.references).toMatchObject({ consumed: false });
  });

  it("never retries uncertain delivery or a rejection from replaced credentials", async () => {
    const f = await fixture(); const row = await verification(f);
    f.delivery.mockResolvedValueOnce({ delivery: "unknown", httpStatus: 504 });
    await f.service.send(f.company.id, f.agent.id, row.id);
    await expect(f.service.retryRejected(f.company.id, f.agent.id, f.principal.grant.userId, row.id)).rejects.toThrow("confirmed rejected");
    await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
    const rejected = await verification(f);
    f.delivery.mockResolvedValueOnce({ delivery: "rejected", httpStatus: 401 });
    await f.service.send(f.company.id, f.agent.id, rejected.id);
    await f.service.configure({ ...f.config, expectedRevision: 1 });
    await expect(f.service.retryRejected(f.company.id, f.agent.id, f.principal.grant.userId, rejected.id)).rejects.toThrow("authority changed");
    expect(f.delivery).toHaveBeenCalledTimes(2);
  });

  it("waits for the binding before acquiring routine recovery locks", async () => {
    const f = await fixture();
    let recovery: Promise<unknown> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.pairing.bindingId)).for("update");
        recovery = f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
        void recovery.catch(() => {});
        await vi.waitFor(async () => {
          const result = await db.execute(sql`select exists (select 1 from pg_stat_activity where datname = current_database()
            and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query like '%dot_agent_bindings%') as waiting`);
          const row = result[0];
          expect(row?.waiting).toBe(true);
        }, { timeout: 5000 });
        await tx.execute(sql`set local lock_timeout = '2s'`);
        // A reverse-order recovery holds this row while waiting for our binding.
        await tx.select().from(grokBotRoutines).where(eq(grokBotRoutines.bindingId, f.pairing.bindingId)).for("update");
      });
    } finally { await recovery; }
  });

  it("holds uncertainty across disconnect and requires inspection plus a fresh verification", async () => {
    const f = await fixture(); const row = await verification(f);
    f.delivery.mockResolvedValue({ delivery: "unknown", httpStatus: 504 });
    await f.service.send(f.company.id, f.agent.id, row.id);
    await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: false, recoveryNeeded: false });
    await expect(f.service.acknowledge(f.principal, acknowledgement(row))).rejects.toThrow("cancelled");
    const next = await verification(f);
    expect(next.id).not.toBe(row.id);
    f.delivery.mockResolvedValue({ delivery: "accepted", httpStatus: 200 });
    await f.service.send(f.company.id, f.agent.id, next.id);
    await f.service.acknowledge(f.principal, acknowledgement(next));
    expect(await f.service.state(f.company.id, f.agent.id, row.bindingId)).toMatchObject({ verified: true });
  });
  it("keeps a revoked binding's unknown activity from being bypassed by reconnecting", async () => {
    const f = await fixture(); const row = await verification(f);
    f.delivery.mockResolvedValue({ delivery: "unknown", httpStatus: null });
    await f.service.send(f.company.id, f.agent.id, row.id);
    await dotRunnerBroker(db).revoke(f.company.id, f.agent.id, f.principal.grant.userId);
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
    await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
  });

});

// Exercise the public recovery service and the actual native admission boundary,
// including a stale file obligation persisted before this fix.
describe("Grok inspection of historical workspace-less Stop", () => {
  async function historicalHold() {
    const f = await fixture();
    const { run, task, work } = await f.admitWork("accepted");
    const finishedAt = new Date(Date.now() - 1000);
    const fileHold = { workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery: {
      schema: "paperclip.workspace-restore-recovery.v1", runId: run.id, leaseIds: [] as string[],
    } };
    const [environment] = await db.insert(environments).values({ name: `Grok ${run.id}`, driver: "sandbox" }).returning();
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.company.id, issueId: task.id,
      heartbeatRunId: run.id, environmentId: environment!.id, provider: "daytona", providerLeaseId: randomUUID(),
      status: "released", releasedAt: new Date(), cleanupStatus: "success" }).returning();
    await db.update(environmentLeases).set({ metadata: { remoteExecutionTermination:
      remoteTerminationReceipt(lease!, { providerLeaseId: lease!.providerLeaseId, state: "destroyed" }) } }).where(eq(environmentLeases.id, lease!.id));
    fileHold.workspaceRestoreRecovery.leaseIds.push(lease!.id);
    await db.update(heartbeatRuns).set({ status: "cancelled", driverKind: "grok_bot_mcp", finishedAt,
      nativeIssueId: task.id, issueId: task.id, contextSnapshot: { issueId: task.id },
      runnerProfileJson: { nativeExecutionInput: { schema: "paperclip.native-execution-input.v6",
        binding: { runId: run.id, companyId: f.company.id, agentId: f.agent.id, issueId: task.id },
        provider: { kind: "grok_bot" }, workspace: { access: "none", cwd: null } } },
      resultJson: { ...fileHold, cancellation: { source: "user", reason: "Paperclip work stopped" } },
    }).where(eq(heartbeatRuns.id, run.id));
    await db.update(issues).set({ status: "blocked", executionRunId: null, checkoutRunId: null }).where(eq(issues.id, task.id));
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", leaseOwner: null,
      leaseExpiresAt: null, recoveryState: "blocked" }).where(eq(nativeRunFinalizations.runId, run.id));
    await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, work.id));
    const [action] = await db.insert(issueRecoveryActions).values({ companyId: f.company.id, sourceIssueId: task.id,
      kind: "active_run_watchdog", cause: "native_continuation_requires_reconciliation", fingerprint: run.id,
      status: "resolved", outcome: "blocked", nextAction: "Recover files.",
      evidence: { ...fileHold, runId: run.id, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
    }).returning();
    const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: task.id,
      authorType: "user", authorUserId: f.principal.grant.userId, body: "Start a fresh task turn after inspection." }).returning();
    const continueWork = (dryRun = true) => db.transaction(async tx => {
      await tx.select().from(issues).where(eq(issues.id, task.id)).for("update");
      return admitExplicitNativeContinuation({ db: tx as unknown as typeof db, companyId: f.company.id,
        issueId: task.id, agentId: f.agent.id, actorType: "user", actorId: f.principal.grant.userId,
        reason: "issue_commented", commentId: comment!.id, successorRunId: randomUUID(), dryRun });
    });
    return { ...f, run, task, work, lease: lease!, action: action!, continueWork };
  }

  it("offers inspection for an old task hold and admits only new explicit input after inspection and Runner cleanup", async () => {
    const f = await historicalHold();
    const pending = () => db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, f.run.id), grokWorkspaceRecoveryPending()));
    expect(await pending()).toEqual([{ id: f.run.id }]);
    f.delivery.mockClear();
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
    expect(await f.continueWork()).toBeNull();
    expect(await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId)).toMatchObject({
      requiresVerification: true, remoteTerminationConfirmed: false,
    });
    expect(await f.service.state(f.company.id, f.agent.id, f.pairing.bindingId)).toMatchObject({ verified: false, recoveryNeeded: false });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(hasRequiredWorkspaceRecovery(run!.resultJson)).toBe(false);
    expect(await pending()).toEqual([]);
    expect(run).toMatchObject({ status: "cancelled", resultJson: { externalWorkspaceInspection: {
      inspectedBy: f.principal.grant.userId, remoteTerminationConfirmed: false,
      previousWorkspaceRestoreFailure: "restore_failed", runnerLeaseIds: [f.lease.id],
    } } });
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    expect(action).toMatchObject({ status: "resolved", outcome: "blocked", evidence: {
      automaticRecovery: { replay: "blocked", actionOutcome: "unknown" }, externalWorkspaceInspection: { workspaceAccess: "none" },
    } });
    expect(action!.evidence).not.toHaveProperty("workspaceRestoreRecovery");
    expect(f.delivery).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(1);
    await expect(dotRunnerBroker(db).operation(f.principal, f.work.id, randomUUID(), "progress", { text: "late effect" })).rejects.toThrow("wake verification");
    // Connection recovery still requires a real authenticated challenge exchange.
    const row = await verification(f); await f.service.send(f.company.id, f.agent.id, row.id);
    await f.service.acknowledge(f.principal, acknowledgement(row));
    await expect(dotRunnerBroker(db).operation(f.principal, f.work.id, randomUUID(), "progress", { text: "late effect" })).rejects.toThrow("revoked");
    expect(await f.continueWork(false)).toMatchObject({ previousRunId: f.run.id });
    const [settled] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.action.id));
    expect(settled!.evidence.automaticRecovery).toMatchObject({ replay: "explicit_user_continuation", actionOutcome: "unknown" });
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, f.work.id)))[0]!.status).toBe("fenced");
    await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id), eq(activityLog.action, "grok.workspace_obligation_inspected")))).toHaveLength(1);
  });

  it("does not retire task holds if another assignment prevents recovery", async () => {
    const f = await historicalHold();
    const [other] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
      status: "running", invocationSource: "assignment", triggerDetail: "system" }).returning();
    await db.insert(dotRunnerAssignments).values({ ...f.work, id: randomUUID(), runId: other!.id,
      normalizedSessionId: randomUUID(), turnId: randomUUID(), status: "accepted" });
    await expect(f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId)).rejects.toThrow("current Paperclip work session");
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(hasRequiredWorkspaceRecovery(run!.resultJson)).toBe(true);
    expect(await f.service.recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
  });

  it("commits verification invalidation before waiting for historical task inspection", async () => {
    const f = await historicalHold();
    let recovery: Promise<unknown> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select().from(issues).where(eq(issues.id, f.task.id)).for("update");
        recovery = f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
        void recovery.catch(() => {});
        await vi.waitFor(async () => {
          expect(await f.service.state(f.company.id, f.agent.id, f.pairing.bindingId)).toMatchObject({ verified: false, recoveryNeeded: true });
        });
        await expect(verification(f)).rejects.toThrow("recover");
        const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.pairing.bindingId));
        expect(binding).toMatchObject({ status: "connected", readyAt: null });
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
        expect(hasRequiredWorkspaceRecovery(run!.resultJson)).toBe(true);
      });
    } finally { await recovery; }
    expect(await f.service.state(f.company.id, f.agent.id, f.pairing.bindingId)).toMatchObject({ verified: false, recoveryNeeded: false });
  });

  it.each(["cleanup_pending", "receipt_mismatch", "controller_owned", "assignment_active", "running", "operator_revoked", "foreign_company"])("does not retire an old obligation when %s", async condition => {
    const f = await historicalHold();
    if (condition === "cleanup_pending") await db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.id, f.lease.id));
    if (condition === "receipt_mismatch") await db.update(environmentLeases).set({ metadata: { remoteExecutionTermination: { schema: "paperclip.remote-termination.v1", runId: randomUUID() } } }).where(eq(environmentLeases.id, f.lease.id));
    if (condition === "controller_owned") await db.update(nativeRunFinalizations).set({ leaseOwner: "other-owner" }).where(eq(nativeRunFinalizations.runId, f.run.id));
    if (condition === "assignment_active") await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, f.work.id));
    if (condition === "running") await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, f.run.id));
    if (condition === "operator_revoked") await accessService(db).setPrincipalPermission(f.company.id, "user", f.principal.grant.userId, "agents:create", false, f.principal.grant.userId);
    if (condition === "foreign_company") {
      const foreign = await fixture();
      await f.service.recover(foreign.company.id, foreign.agent.id, foreign.principal.grant.userId);
    } else if (condition === "running") {
      // Not an eligible historical source. Its active assignment is fenced in
      // this deliberately malformed fixture, but no file state may be removed.
      await f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId);
    } else await expect(f.service.recover(f.company.id, f.agent.id, f.principal.grant.userId)).rejects.toThrow();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run.id));
    expect(hasRequiredWorkspaceRecovery(run!.resultJson)).toBe(true);
    if (["cleanup_pending", "receipt_mismatch", "controller_owned"].includes(condition)) {
      expect(await f.service.state(f.company.id, f.agent.id, f.pairing.bindingId)).toMatchObject({ verified: false, recoveryNeeded: true });
    }
    expect(await f.continueWork()).toBeNull();
  });
});
