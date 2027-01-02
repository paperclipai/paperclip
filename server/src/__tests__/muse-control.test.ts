import { issueTreeHoldMembers, issueTreeHolds, subscribeDatabaseWork } from "@paperclipai/db";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications, receiveDatabaseWorkNotification } from "@paperclipai/db/work-signals";
import { renderAgentChatDirective } from "../services/agent-conversations.js";
import { trace } from "@opentelemetry/api";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import express from "express";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { activityLog, agentCommentary, approvals, budgetPolicies, completionContracts, costEvents, documents, issueApprovals, issueDocuments, nativeRunResults } from "@paperclipai/db";
import request from "supertest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, closeRegisteredClients, applyPendingMigrations, externalAgentHolds, heartbeatRuns, issueAccessGrants, issueComments, issues, projects, principalPermissionGrants, mcpOauthGrants, mcpOauthRequests, mcpOauthTokens, dotAgentBindings, dotRunnerAssignments, dotRunnerOperations, museIdleReceipts, museAgentBindings as bindings, museCredentials, museInputDeliveries, museReceiverContactBuckets, museMailboxItems as mailbox, museRunnerAssignments as assignments, museRunnerOperations as operations, nativeRunFinalizations } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { startAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentHarnessVerificationService } from "../services/agent-harness-verification.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { MUSE_PUBLIC_ROUTES, MUSE_CLIENT_VERSION, MUSE_TASK_ACCESS_CLIENT_VERSION, type MuseCredentials } from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createMuseTestQueue, registerMusePickupCases } from "./helpers/muse-foreground-cases.js";
import { registerQueuedRunDispatchWork } from "../services/heartbeat/dispatch-work.js";
import { preparationFailureFixture } from "./helpers/recovery-preparation-failure.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { captureClientQueries, captureTransactionQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { canStartNewExternalBotWork } from "../services/heartbeat/external-bot-admission.js";
import { museOAuth } from "../services/muse-oauth.js";
import { createPublicMcpOAuth, hashMcpSecret } from "../services/public-mcp/oauth.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { inspectMuseConnectionCredential, assertMuseSubjectCredential } from "../services/muse-identity.js";
import { sql } from "drizzle-orm";
import { museIdentity, museCredentialHash } from "../services/muse-identity.js";
import * as museIdentityModule from "../services/muse-identity.js";
import * as settlementModule from "../modules/external-agents/muse-terminal-settlement.js";
import { museTransportRoutes, museBoardRoutes } from "../routes/muse.js";
import { projectRoutes } from "../routes/projects.js";
import { activityRoutes } from "../routes/activity.js";
import * as activityLogModule from "../services/activity-log.js";
import { errorHandler } from "../middleware/error-handler.js";
import { museRunnerBroker } from "../services/muse-runner-broker.js";
import { museReceiver } from "../services/muse-receiver.js";
import { executionProjectionForRun } from "../services/execution-projection.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { boardAuthService } from "../services/board-auth.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { nativeCompletionFeedback } from "../services/native-runtime/native-completion-feedback.js";
import { documentService } from "../services/documents.js";
import { assertNoExternalOverlap, notifyExternalAgentSettlement, pendingMuseTerminalBindings, withExternalAdmissionGuard } from "../modules/external-agents/index.js";
import { digestPaperclipSemanticContent, externalOperationDigest, parseNativeExecutionInput, canonicalNativeRuntimeContextDigest, nativeRuntimePromptDigest, NATIVE_RUNTIME_ASSET_SCHEMA, PAPERCLIP_EXECUTION_PROMPT, PAPERCLIP_EXECUTION_PROMPT_REVISION, type ExternalProviderOperation } from "../vendor/paperclip-runner/index.js";
import { actorMiddleware } from "../middleware/auth.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { assertMuseReportFeedbackRead, consumeMuseHistoryReceipt, MUSE_CHAT_FOLLOW_UP_RUN_KEY, publishActiveMuseComment, unreadMuseFeedback } from "../services/muse-assignment-follow-up.js";

/** Real database/transport authority tests; synthetic provider receipts do not
 * count as live Muse/native qualification evidence. */
describe("personal Muse control plane",()=>{
  let temporary:Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>|undefined,db:ReturnType<typeof createDb>,externalDatabaseUrl:string|undefined;
  beforeAll(async()=>{
    externalDatabaseUrl=process.env.PAPERCLIP_MUSE_CONTROL_TEST_DATABASE_URL?.trim();
    if(externalDatabaseUrl){await applyPendingMigrations(externalDatabaseUrl);db=createDb(externalDatabaseUrl);}
    else {temporary=await startEmbeddedPostgresTestDatabase("muse-control-");db=createDb(temporary.connectionString);}
    await instanceSettingsService(db).updateExperimental({enableNativeRunner:true,enableMuse:true});
  },30000);
  afterAll(async()=>{vi.unstubAllEnvs();await museReceiver(db).stop();if(externalDatabaseUrl)await closeRegisteredClients(externalDatabaseUrl);await temporary?.cleanup();});
  async function fixture(ready=true) {
    const operatorId=randomUUID();await db.insert(authUsers).values({id:operatorId,name:"Muse authorizer",email:operatorId+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    const [company]=await db.insert(companies).values({name:"Muse control",issuePrefix:"MU"+operatorId.replaceAll("-","")}).returning();
    const [agent]=await db.insert(agents).values({companyId:company.id,name:"Muse",role:"engineer",status:"active",adapterType:"paperclip_runner",adapterConfig:{provider:"muse",allowUnmeteredProvider:true,lifecycle:"per_turn"},permissions:{canCreateTasks:true}}).returning();
    await db.insert(companyMemberships).values([{companyId:company.id,principalType:"user",principalId:operatorId,membershipRole:"owner",status:"active"},{companyId:company.id,principalType:"agent",principalId:agent.id,membershipRole:"member",status:"active"}]);
    const ticket=randomBytes(32).toString("base64url");const [binding]=await db.insert(bindings).values({companyId:company.id,agentId:agent.id,operatorId,ticketHash:museCredentialHash(ticket),ticketExpiresAt:new Date(Date.now()+600000)}).returning();
    await db.update(agents).set({adapterConfig:{...agent.adapterConfig,museBindingId:binding.id}}).where(eq(agents.id,agent.id));
    const identity=museIdentity(db),credentials=await identity.pair(ticket,"2"),broker=museRunnerBroker(db,{publicOrigin:"https://paperclip.example",heartbeat:{wakeup:vi.fn().mockResolvedValue(null),cancelRun:vi.fn()}});
    if(ready)await db.update(bindings).set({status:"ready",receiverContactAt:new Date(),verifiedReplyAt:new Date()}).where(eq(bindings.id,binding.id));
    return {company,agent,operatorId,binding,ticket,identity,credentials,broker,subject:await identity.authenticate(credentials.accessToken)};
  }
  function transport(allowLegacyCredentials=false) { const app=express();app.use(museTransportRoutes(db,"https://paperclip.example",{allowLegacyCredentials}));app.use(errorHandler);return app; }
  const oauthOrigin="https://paperclip.example",oauthResource=oauthOrigin+"/api/muse/v1",oauthCallback="https://authd.example/callback";
  async function oauthFixture(ready=false,authorize=true) {
    const f=await fixture(false),ticket=randomBytes(32).toString("base64url");
    // This fixture starts the production OAuth journey from an unredeemed binding.
    await db.delete(museCredentials).where(eq(museCredentials.bindingId,f.binding.id));
    await db.update(bindings).set({status:"pairing",pairedAt:null,workerActivityAt:null,ticketHash:museCredentialHash(ticket),ticketExpiresAt:new Date(Date.now()+600000)}).where(eq(bindings.id,f.binding.id));
    const oauth=museOAuth(db,oauthOrigin),client=await oauth.register({client_name:"Muse authd",redirect_uris:[oauthCallback],token_endpoint_auth_method:"none",grant_types:["authorization_code","refresh_token"]},randomUUID());
    const verifier=randomBytes(32).toString("base64url"),input={client_id:client.client_id,redirect_uri:oauthCallback,response_type:"code",scope:"paperclip:agent offline_access",state:"opaque-state+/☂",code_challenge:createHash("sha256").update(verifier).digest("base64url"),code_challenge_method:"S256",pairing_ticket:ticket};
    const authorizationUrl=authorize?await oauth.authorize(input):undefined;
    const tokenInput=()=>({grant_type:"authorization_code",client_id:client.client_id,redirect_uri:oauthCallback,code:new URL(authorizationUrl!).searchParams.get("code")!,code_verifier:verifier});
    const tokens=ready?await oauth.token(tokenInput()):undefined;
    const subject=tokens?await f.identity.authenticateOAuthAccess(tokens.access_token,oauthOrigin):f.subject;
    if(ready)await db.update(bindings).set({status:"ready",receiverContactAt:new Date(),verifiedReplyAt:new Date()}).where(eq(bindings.id,f.binding.id));
    const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
    return {...f,binding,ticket,oauth,client,verifier,input,authorizationUrl,tokenInput,tokens,subject};
  }
  registerMusePickupCases(async () => ({ db, ...await oauthFixture(true) }), oauthOrigin);

  it.each([
    ["10", false], ["11", false], ["10", true],
  ] as const)("returns the first queued offer on the returning v%s detector request (old correction: %s)", async (clientVersion, oldCorrection) => {
    const f = await oauthFixture(true);
    const companyId = f.company.id, agentId = f.agent.id, bindingId = f.binding.id;
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion });
    if (oldCorrection) {
      const prior = await active(f);
      await prior.detach();
      await offerControls(prior).followUp();
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, prior.runId));
      await db.update(assignments).set({ status: "settled" }).where(eq(assignments.id, prior.assignment.id));
    }
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 686_000) }).where(eq(bindings.id, bindingId));
    const [issue] = await db.insert(issues).values({ companyId, assigneeAgentId: agentId, responsibleUserId: f.operatorId,
      createdByUserId: f.operatorId, title: "Returning detector", status: "todo" }).returning();
    const issueId = issue.id;
    const { queue, execute } = createMuseTestQueue(db);
    const queued = await queue.enqueueWakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      contextSnapshot: { issueId }, payload: { issueId }, requestedByActorType: "user", requestedByActorId: f.operatorId });
    expect(queued).toMatchObject({ status: "queued", startedAt: null });
    const errors: unknown[] = [];
    const sourceEventId = randomUUID();
    execute.mockImplementation(async runId => {
      const nativeSessionId = randomUUID();
      await db.update(heartbeatRuns).set({ runtimeMode: "native", driverKind: "muse_external", nativeIssueId: issueId,
        nativeSessionId, nativePhase: "turn_running" }).where(eq(heartbeatRuns.id, runId));
      await db.update(issues).set({ status: "in_progress", checkoutRunId: runId, executionRunId: runId }).where(eq(issues.id, issueId));
      await db.insert(nativeRunFinalizations).values({ companyId, runId, issueId, phase: "running", controllerGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 600_000) });
      const binding = await f.broker.snapshot(companyId, agentId, bindingId);
      const port = f.broker.port({ binding: { companyId, agentId, issueId, runId }, provider: { binding } });
      await port.dispatch({ sourceEventId, payload: { kind: "assignment", tools: [], acceptByUnixMs: Date.now() + 600_000,
        expiresAtUnixMs: Date.now() + 3_600_000, binding: { ...binding, runId, normalizedSessionId: nativeSessionId,
          turnId: randomUUID(), assignmentRevision: 1 } } });
    });
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: e => errors.push(e) });
    const worker = registerQueuedRunDispatchWork(coordinator, {
      schedulingSuppressed: async () => false, resumeQueuedRunsAfterDrain: () => queue.resumeQueuedRunsAfterDrain({ companyId }),
    }, () => true);
    try {
      await worker.ready;
      await vi.waitFor(() => expect(worker.reconciliationSnapshot().reconciled).toBe(true));
      expect(execute).not.toHaveBeenCalled();
      const poll = () => request(transport()).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding", bindingId).expect(200);
      const first = await poll();
      expect(first.body).toEqual({ version: 1, signal: { reference: "sha256:" + createHash("sha256")
        .update(`${bindingId}:${f.binding.generation}:${sourceEventId}:1`).digest("hex") } });
      expect(await db.select().from(museReceiverContactBuckets).where(eq(museReceiverContactBuckets.bindingId, bindingId)))
        .toMatchObject([{ contacts: 1 }]);
      expect((await poll()).body).toEqual(first.body);
      expect(await db.select().from(assignments).where(and(eq(assignments.agentId, agentId), eq(assignments.status, "offered"))))
        .toMatchObject([{ runId: queued!.id, status: "offered", claimedAt: null, nativeAcceptedAt: null }]);
      if (oldCorrection) expect(await db.select().from(mailbox).where(and(eq(mailbox.bindingId, bindingId),
        eq(mailbox.kind, "follow_up")))).toMatchObject([{ signalAttempt: 0 }]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
    } finally {
      await worker.stop();
      await coordinator.stop();
      await Promise.allSettled(execute.mock.results.map(result => result.value));
    }
  });

  it.each(["correction", "presented", "held", "Stop", "stopping", "unresolved", "expired", "paused", "revoked", "delayed",
    "lost checkout", "hidden task", "concurrent", "other run stopped", "binding revoked", "nonboolean flag", "rolled back"])(
    "rechecks a returning detector after dispatch commits (%s)", async change => {
      const f = await oauthFixture(true);
      const companyId = f.company.id, agentId = f.agent.id, bindingId = f.binding.id;
      const scope = { companyId, bindingId, bindingGeneration: f.binding.generation };
      const gap = change === "hidden task" || change === "stopping" ? 686_000 : 341_000;
      await db.update(bindings).set({ clientVersion: "11", receiverContactAt: new Date(Date.now() - gap) })
        .where(eq(bindings.id, bindingId));
      if (change === "other run stopped") await db.insert(heartbeatRuns).values({
        companyId, agentId, status: "queued", resultJson: { operatorInterrupted: true } });
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued",
        resultJson: change === "nonboolean flag" ? { operatorInterrupted: "false" } : null }).returning();
      let dispatched!: () => void;
      const committed = new Promise<void>(resolve => { dispatched = resolve; });
      const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, (event, hints) => {
        if (event === "settled" && hints?.has(JSON.stringify({ companyId }))) dispatched();
      });
      const subscribe = settlementModule.observeMuseBindingSettlement;
      const release = vi.fn();
      const waiting = vi.fn();
      const observe = vi.spyOn(settlementModule, "observeMuseBindingSettlement").mockImplementation((...args) => {
        const listener = subscribe(...args);
        return {
          wait(ms) { waiting(); return listener.wait(ms); },
          unsubscribe() { listener.unsubscribe(); release(); },
        };
      });
      try {
        const poll = museReceiver(db).signal(bindingId, oauthResource);
        await Promise.race([committed, poll.then(() => { throw new Error("Receiver returned before queue notification"); })]);
        if (change === "concurrent") {
          expect(await museReceiver(db).signal(bindingId, oauthResource)).toEqual({ version: 1, signal: null });
          expect(release).not.toHaveBeenCalled();
        }
        if (change === "rolled back") {
          for (let rollbacks = 1; rollbacks <= 2; rollbacks++) {
            await expect(db.transaction(async tx => {
              await notifyExternalAgentSettlement(tx, { companyId, bindingId });
              throw new Error("No committed offer");
            })).rejects.toThrow("No committed offer");
            await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(rollbacks + 1));
          }
        }
        const runId = run.id, nativeSessionId = randomUUID();
        const [issue] = await db.insert(issues).values({ companyId, title: "Returning", assigneeAgentId: agentId,
          status: "in_progress", executionRunId: change === "lost checkout" ? null : runId,
          hiddenAt: change === "hidden task" ? new Date() : null }).returning();
        const event = randomUUID();
        if (change === "correction") await db.transaction(tx => notifyExternalAgentSettlement(tx, { companyId, bindingId: randomUUID() }));
        if (change === "delayed") expect(await poll).toEqual({ version: 1, signal: null });
        await db.transaction(async tx => {
          await tx.select({ id: bindings.id }).from(bindings).where(eq(bindings.id, bindingId)).for("update", { noWait: true });
          await notifyExternalAgentSettlement(tx, { companyId, bindingId });
          await tx.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeSessionId, nativeIssueId: issue.id,
            nativePhase: change === "stopping" ? "turn_stopping" : "turn_running",
            resultJson: change === "Stop" ? { operatorInterrupted: true } : null }).where(eq(heartbeatRuns.id, runId));
          const expiresAt = new Date(Date.now() + 600_000);
          await tx.insert(nativeRunFinalizations).values({ companyId, runId, issueId: issue.id,
            phase: "running", controllerGeneration: 1, leaseExpiresAt: expiresAt });
          const [offer] = await tx.insert(assignments).values({ ...scope, runId, agentId, normalizedSessionId: nativeSessionId,
            turnId: randomUUID(), controllerGeneration: 1, catalogDigest: "fixture", status: "offered", projection: {},
            acceptBy: change === "expired" ? new Date() : expiresAt, expiresAt }).returning();
          const assignmentId = offer.id;
          await tx.insert(mailbox).values({ ...scope, assignmentId, kind: "assignment", sourceEventId: randomUUID(),
            references: { assignmentId, runId, revision: offer.revision, offerPresented: change === "presented", offerHeld: change === "held" } });
          await tx.insert(mailbox).values({ ...scope, assignmentId, kind: "follow_up", sourceEventId: event,
            references: { assignmentId, commentId: randomUUID() } });
          if (change === "unresolved") await tx.insert(externalAgentHolds).values({
            ...scope, runId, agentId, assignmentId, provider: "muse", workerUnknown: false, nativeEffectsUnknown: true });
          if (change === "paused") await tx.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
          if (change === "binding revoked") await tx.update(bindings).set({ revokedAt: new Date() }).where(eq(bindings.id, bindingId));
          if (change === "revoked") await tx.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.binding.grantId!));
        });
        const expected = { version: 1, signal: { reference: "sha256:" + createHash("sha256")
          .update(`${bindingId}:${scope.bindingGeneration}:${event}:1`).digest("hex") } };
        const signaled = ["correction", "concurrent", "other run stopped", "nonboolean flag", "rolled back"].includes(change);
        if (change === "revoked" || change === "binding revoked") await expect(poll).rejects.toMatchObject({ status: 410 });
        else if (signaled) expect(await poll).toEqual(expected);
        else expect(await poll).toEqual({ version: 1, signal: null });
        expect(observe).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledTimes(1);
        if (change === "delayed" || signaled) expect(await museReceiver(db).signal(bindingId, oauthResource)).toEqual(expected);
        else if (change !== "revoked" && change !== "binding revoked") {
          for (let repeat = 0; repeat < 2; repeat++) {
            expect(await museReceiver(db).signal(bindingId, oauthResource)).toEqual({ version: 1, signal: null });
          }
        }
        const items = await db.select().from(mailbox).where(eq(mailbox.bindingId, bindingId)).orderBy(mailbox.id);
        expect(items.map(i => i.signalAttempt)).toEqual([0, signaled || change === "delayed" ? 1 : 0]);
      } finally { observe.mockRestore(); unsubscribe(); }
    });

  it.each(["idle", "review", "stopped"])("skips a second authority read on detector return (%s)", async state => {
    const f = await oauthFixture(true);
    const companyId = f.company.id, agentId = f.agent.id, bindingId = f.binding.id;
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 341_000) }).where(eq(bindings.id, bindingId));
    if (state !== "idle") await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued",
      resultJson: state === "stopped" ? { operatorInterrupted: true } : null });
    if (state === "review") await db.insert(externalAgentHolds).values({ companyId, agentId, provider: "muse",
      bindingId: randomUUID(), bindingGeneration: 1, assignmentId: randomUUID(), runId: randomUUID(), workerUnknown: true });
    const check = vi.spyOn(museIdentityModule, "inspectMuseConnectionCredential");
    try {
      expect(await museReceiver(db).signal(bindingId, oauthResource)).toEqual({ version: 1, signal: null });
      expect(check).toHaveBeenCalledTimes(1);
    } finally { check.mockRestore(); }
  });

  it.each(["recover", "refresh during backoff", "exhaust", "stop preparing", "user Stop preparing", "stale Stop", "stop scheduled", "discard",
    "grant revoked", "expired credential", "repaired before claim"] as const)("bounded Muse chat retry after a sandbox worker refusal (%s)", async action => {
    const { company, agent, operatorId, binding, oauth, client, tokens } = await oauthFixture(true);
    const companyId = company.id, agentId = agent.id;
    const settings = instanceSettingsService(db);
    const { enableAgentChat } = await settings.getExperimental();
    const control = await preparationFailureFixture(db, agentId);
    const stop = (runId: string): Promise<unknown> => heartbeat.cancelRun(runId, "Cancelled by a user", {
      resultJson: { cancelledByActorType: "user", cancelledByUserId: operatorId },
    });
    const selection = vi.fn(async (runId: string) => { await stop(runId); });
    const heartbeat = heartbeatService(db, { environmentRuntime: control.runtime, runtimeEnv: {}, beforeNativeRuntimeSelection: selection });
    if (action !== "stop preparing" && action !== "user Stop preparing") control.unblock();
    const originKeys = ["PAPERCLIP_PUBLIC_URL", "PAPERCLIP_AUTH_PUBLIC_BASE_URL", "PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL"] as const;
    const prior = originKeys.map(key => [key, process.env[key]] as const);
    try {
      for (const key of originKeys) vi.stubEnv(key, undefined);
      await settings.updateExperimental({ enableAgentChat: true });
      await ensureHumanRoleDefaultGrants(db, { companyId, principalId: operatorId, membershipRole: "owner", grantedByUserId: operatorId });
      await db.update(companies).set({ defaultResponsibleUserId: operatorId }).where(eq(companies.id, companyId));
      await db.update(agents).set({ status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, agentId));
      const [chat] = await db.insert(issues).values({
        companyId, assigneeAgentId: agentId, conversationAgentId: agentId, conversationUserId: operatorId,
        createdByUserId: operatorId, responsibleUserId: operatorId, status: "in_progress", conversationState: "active",
        title: "Sandbox start",
      }).returning();
      const issueId = chat.id;
      const [comment] = await db.insert(issueComments).values({ companyId, issueId, authorUserId: operatorId, body: "One answer please" }).returning();
      const wake = heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
        idempotencyKey: `conversation-comment:${comment.id}`, requestedByActorType: "user", requestedByActorId: operatorId,
        payload: { issueId, commentId: comment.id }, contextSnapshot: { issueId, source: "issue.comment", wakeCommentId: comment.id } });
      const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId)).orderBy(heartbeatRuns.createdAt);
      if (action === "user Stop preparing") {
        await control.preparing.promise;
        const [preparing] = await runs();
        expect(preparing).toMatchObject({ status: "running", executionStage: "preparing", runtimeModeResolvedAt: null });
        await expect(stop(preparing.id)).resolves.toMatchObject({ id: preparing.id, status: "cancelled", resultJson: {
          executionCancellation: { state: "requested" }, startupCancellation: { beforeNativeSelection: true },
        } });
        control.unblock();
        await expect(vi.mocked(control.runtime.acquireRunLease).mock.results[0].value).rejects.toMatchObject({
          code: "plugin_worker_unavailable", pluginId: control.pluginId,
        });
      } else if (action === "stop preparing") {
        await control.preparing.promise;
        const [preparing] = await runs();
        const transaction = db.transaction.bind(db);
        let failure: typeof preparing | undefined;
        const observe = vi.spyOn(db, "transaction").mockImplementation(async (work, options) => {
          const result = await transaction(work, options);
          const [current] = await runs();
          if (current.status === "failed") failure ??= current;
          return result;
        }).mockImplementationOnce(async (work, options) => {
          const result = await transaction(work, options);
          expect((await runs())[0]).toMatchObject({ status: "running", resultJson: {
            cancelledByActorType: "user", cancelledByUserId: operatorId, executionCancellation: { state: "requested" },
          } });
          control.unblock();
          await vi.waitFor(() => expect(failure).toBeDefined(), { timeout: 5_000 });
          return result;
        });
        try {
          await stop(preparing.id);
          expect(failure).toMatchObject({ status: "failed", errorCode: "plugin_worker_unavailable", resultJson: {
            cancelledByActorType: "user", cancelledByUserId: operatorId, executionCancellation: { state: "requested" },
            executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, autoRetryDecisionPending: true,
          } });
        } finally {
          observe.mockRestore();
        }
      }
      const source = await wake;
      await heartbeat.drainActiveRunExecutions();
      const [failed, retry] = await runs();
      if (action === "stop preparing" || action === "user Stop preparing") {
        expect(retry).toBeUndefined();
        expect(selection).not.toHaveBeenCalled();
        expect(control.call).not.toHaveBeenCalled();
        expect(await db.select().from(assignments).where(eq(assignments.bindingId, binding.id))).toHaveLength(0);
        expect(failed).toMatchObject({ id: source?.id, runtimeMode: "legacy", nativeSessionId: null, runnerInstanceId: null,
          resultJson: { cancelledByActorType: "user", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
        if (action === "user Stop preparing") {
          expect(failed).toMatchObject({ status: "cancelled", errorCode: "cancelled", resultJson: {
            cancelledByUserId: operatorId, cancellation: { source: "operator", initiator: { type: "user", id: operatorId } },
            executionCancellation: { state: "acknowledged", proof: "preparation_settled" },
          } });
        } else {
          expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_worker_unavailable",
            resultJson: { executionCancellation: { state: "requested" } } });
        }
        return;
      }
      expect(failed).toMatchObject({ id: source?.id, status: "failed", errorCode: "plugin_worker_unavailable", executionStage: "preparing",
        runtimeMode: "legacy", nativeSessionId: null, runnerInstanceId: null, resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
      expect(await db.select().from(assignments).where(eq(assignments.bindingId, binding.id))).toHaveLength(0);
      expect(retry).toMatchObject({ status: "scheduled_retry", retryOfRunId: failed.id, scheduledRetryAttempt: 1 });
      expect(await executionProjectionForRun(db, companyId, retry.id)).toMatchObject({ phase: "retry_scheduled" });
      const promote = () => heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 180000));
      if (action === "recover" || action === "refresh during backoff") {
        if (action === "refresh during backoff") {
          const revision = async () => (await db.select({ value: mcpOauthGrants.revocationRevision })
            .from(mcpOauthGrants).where(and(eq(mcpOauthGrants.companyId, companyId), eq(mcpOauthGrants.id, binding.grantId!))))[0].value;
          const before = await revision();
          await oauth.token({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens!.refresh_token });
          expect(await revision()).toBeGreaterThan(before);
        }
        await control.useLocalEnvironment();
        const results = await Promise.all([promote(), promote()]);
        expect(results.flatMap(result => result.runIds)).toEqual([retry.id]);
        await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
        await heartbeat.drainActiveRunExecutions();
        expect(selection.mock.calls).toEqual([[retry.id]]);
        expect(await runs()).toMatchObject([{ status: "failed" }, { status: "cancelled", nativeSessionId: null }]);
        return;
      }
      if (action !== "exhaust") {
        if (action === "stale Stop") {
          await expect(stop(failed.id)).rejects.toMatchObject({ status: 409, details: {
            code: "chat_retry_stop_target_changed", runId: failed.id, retryRunId: retry.id,
          } });
          expect((await runs())[1]).toMatchObject({ id: retry.id, status: "scheduled_retry" });
          await stop(retry.id);
        } else if (action === "stop scheduled") await stop(retry.id);
        else if (action === "grant revoked") {
          await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, binding.grantId!));
        } else if (action === "expired credential") {
          const expired = await db.update(mcpOauthTokens).set({ expiresAt: new Date(Date.now() - 1) })
            .where(and(eq(mcpOauthTokens.grantId, binding.grantId!), eq(mcpOauthTokens.kind, "refresh")))
            .returning({ id: mcpOauthTokens.id });
          expect(expired).toHaveLength(1);
        } else if (action === "repaired before claim") {
          expect((await promote()).runIds).toEqual([retry.id]);
          await db.update(bindings).set({ generation: binding.generation + 1 }).where(eq(bindings.id, binding.id));
        } else await db.update(issueComments).set({ deletedAt: new Date() }).where(eq(issueComments.id, comment.id));
        await promote();
        await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
        await heartbeat.drainActiveRunExecutions();
        expect(await runs()).toMatchObject([{ status: "failed" }, { status: "cancelled", startedAt: null }]);
        expect((await promote()).runIds).not.toContain(retry.id);
        if (action === "grant revoked" || action === "expired credential" || action === "repaired before claim") {
          expect((await runs())[1].errorCode).toBe("agent_interaction_delivery_denied");
          expect(await db.select().from(assignments).where(eq(assignments.bindingId, binding.id))).toHaveLength(0);
        }
        return;
      }
      for (let i = 0; i < 2; i++) {
        if (i === 1) await expect(stop(failed.id)).rejects.toMatchObject({ status: 409 });
        const results = await Promise.all([promote(), promote()]);
        expect(results.flatMap(result => result.runIds)).toEqual([(await runs())[i + 1].id]);
        await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
        await heartbeat.drainActiveRunExecutions();
      }
      expect((await runs()).map(run => [run.status, run.scheduledRetryAttempt])).toEqual([
        ["failed", 0], ["failed", 1], ["failed", 2],
      ]);
      await expect(stop(failed.id)).resolves.toMatchObject({ id: failed.id, status: "failed" });
      expect(control.call).not.toHaveBeenCalled();
      expect(await db.select().from(assignments).where(eq(assignments.bindingId, binding.id))).toHaveLength(0);
    } finally {
      for (const [key, value] of prior) vi.stubEnv(key, value);
      control.unblock();
      await heartbeat.drainActiveRunExecutions();
      await control.dispose();
      await settings.updateExperimental({ enableAgentChat });
    }
  }, 30000);
  it("signals maintenance from real qualification, assignment, and OAuth revocation producers", async () => {
    const events: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.museMaintenance, event => events.push(event));
    let detach: (() => Promise<void>) | undefined;
    try {
      const f = await oauthFixture(true);
      expect(events).toContain("intent");
      expect(events.at(-1)).toBe("settled");
      events.length = 0;
      const [binding] = await db.select().from(bindings).where(eq(bindings.id, f.binding.id));
      await f.broker.beginQualification({ companyId: f.company.id, agentId: f.agent.id,
        bindingId: binding.id, generation: binding.generation, expectedRevision: binding.revision,
        qualificationId: randomUUID(), expiresAt: new Date(Date.now() + 60_000), operatorId: f.operatorId });
      expect(events).toEqual(["intent", "settled"]);
      events.length = 0;
      const running = await active(f);
      detach = running.detach;
      expect(events).toContain("intent");
      expect(events.at(-1)).toBe("settled");
      events.length = 0;
      await f.oauth.revokeConnection(binding.grantId!, f.operatorId);
      expect(events).toContain("intent");
      expect(events.at(-1)).toBe("settled");
      expect((await db.select().from(bindings).where(eq(bindings.id, binding.id)))[0].revokedAt).not.toBeNull();
    } finally { unsubscribe(); await detach?.(); }
  });
  it("permits a paused handoff recipient authority read while retaining connection revocation checks", async () => {
    const f = await oauthFixture(true);
    const ref = { companyId: f.company.id, agentId: f.agent.id, bindingId: f.binding.id, bindingGeneration: f.binding.generation };
    await expect(f.broker.authorizingUserIdForBinding(ref)).resolves.toBe(f.operatorId);
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    await expect(f.broker.authorizingUserIdForBinding(ref)).rejects.toMatchObject({ status: 403 });
    await expect(f.broker.authorizingUserIdForBinding(ref, { allowPaused: true })).resolves.toBe(f.operatorId);
    await db.update(bindings).set({ revokedAt: new Date() }).where(eq(bindings.id, f.binding.id));
    await expect(f.broker.authorizingUserIdForBinding(ref, { allowPaused: true })).rejects.toMatchObject({ status: 403 });
  });
  async function active(provided?:Awaited<ReturnType<typeof fixture>>,afterSettle?: (command:ExternalProviderOperation)=>Promise<void>,
    beforeOffer?: (runId: string, issueId: string) => Promise<void>) {
    const f=provided??await fixture(),runId=randomUUID(),session=randomUUID(),turnId="turn_"+randomUUID();
    const [issue]=await db.insert(issues).values({companyId:f.company.id,title:"Muse task",status:"in_progress",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
    await db.insert(heartbeatRuns).values({id:runId,companyId:f.company.id,agentId:f.agent.id,status:"running",runtimeMode:"native",driverKind:"muse_external",nativeIssueId:issue.id,nativeSessionId:session,nativePhase:"turn_running",responsibleUserId:f.operatorId});
    await db.update(issues).set({checkoutRunId:runId,executionRunId:runId}).where(eq(issues.id,issue.id));
    await db.insert(nativeRunFinalizations).values({runId,companyId:f.company.id,issueId:issue.id,phase:"running",controllerGeneration:1,leaseExpiresAt:new Date(Date.now()+600000)});
    const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId,issueId:issue.id},provider:{binding:await f.broker.snapshot(f.company.id,f.agent.id,f.binding.id)}};
    const port=f.broker.port(execution),sent:ExternalProviderOperation[]=[];
    const detach=await port.attach(async command=>{sent.push(command);await port.settle({sourceEventId:"settle_"+command.requestId,payload:{binding:ref,requestId:command.requestId,outcome:command.action==="consume_input"?{status:"consumed",requestId:command.input.requestId,inputDigest:command.input.inputDigest}:{status:command.action==="accept"?"accepted":"completed"}}});await afterSettle?.(command);});
    const ref={...execution.provider.binding,runId,normalizedSessionId:session,turnId,assignmentRevision:1};
    await beforeOffer?.(runId, issue.id);
    await port.dispatch({sourceEventId:"offer_"+randomUUID(),payload:{kind:"assignment",binding:ref,tools:[],acceptByUnixMs:Date.now()+600000,expiresAtUnixMs:Date.now()+3600000}});
    const [assignment]=await db.select().from(assignments).where(eq(assignments.runId,runId));
    return {...f,runId,issue,port,ref,assignment,sent,detach};
  }
  it.each([true, false])("delivers cross-replica Muse acceptance once with commit notification delivery %s", async deliver => {
    const f = await active();
    const replica = createDb(externalDatabaseUrl ?? temporary!.connectionString);
    try {
      const requester = museRunnerBroker(replica, { publicOrigin: "https://paperclip.example" });
      enableDatabaseWorkNotifications(replica);
      const hints: string[] = [];
      await replica.$client.listen(DATABASE_WORK_CHANNEL, payload => {
        if (!payload.includes(f.runId)) return;
        hints.push(payload);
        if (deliver) receiveDatabaseWorkNotification(db, payload);
      });
      const command = { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() } as const;
      const started = Date.now();
      expect(await requester.act(f.subject, command)).toMatchObject({ status: "accepted" });
      const elapsedMs = Date.now() - started;
      expect(hints).toHaveLength(1);
      if (deliver) {
        expect(elapsedMs).toBeLessThan(1500);
        receiveDatabaseWorkNotification(db, hints[0]);
      }
      expect(await requester.act(f.subject, command)).toMatchObject({ status: "accepted" });
      expect(f.sent.map(op => op.requestId)).toEqual([command.requestId]);
      if (process.env.PAPERCLIP_MUSE_PICKUP_BENCHMARK === "1") console.info({ deliver, elapsedMs, sends: f.sent.length });
    } finally {
      await f.detach();
      await replica.$client.end({ timeout: 2 });
    }
  }, 10_000);
  it("wakes a local Muse receipt wait after commit and preserves request replay", async () => {
    const f = await active();
    let release!: () => void;
    const allowSettle = new Promise<void>(done => { release = done; });
    const settle = f.port.settle.bind(f.port);
    f.port.settle = async event => { await allowSettle; await settle(event); };
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    const command = { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() } as const;
    try {
      const operation = f.broker.act(f.subject, command);
      await expect.poll(() => timerSpy.mock.calls.some(([, delay]) => delay === 250)).toBe(true);
      // Suppress the recovery timer. Only the committed receipt can wake the
      // waiting request now, independent of how fast this machine runs.
      const index = timerSpy.mock.calls.findIndex(([, delay]) => delay === 250);
      clearTimeout(timerSpy.mock.results[index]!.value);
      release();
      await expect(operation).resolves.toMatchObject({ status: "accepted" });
      expect(await f.broker.act(f.subject, command)).toMatchObject({ status: "accepted" });
      expect(f.sent.map(op => op.requestId)).toEqual([command.requestId]);
    } finally {
      release();
      timerSpy.mockRestore();
      await f.detach();
    }
  }, 10_000);
  it("refreshes Muse chat once per offer, full response, claim and native acceptance", async () => {
    const connection = await fixture();
    const updates: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(connection.company.id, event => {
      if (event.type === "heartbeat.run.progress" && event.payload.executionProjectionChanged === true)
        updates.push(event.payload);
    });
    const f = await active(connection);
    let release!: () => void;
    const allowSettle = new Promise<void>(done => { release = done; });
    const settle = f.port.settle.bind(f.port);
    f.port.settle = async event => { await allowSettle; await settle(event); };
    try {
      const signal = { issueId: f.issue.id, runId: f.runId, agentId: f.agent.id, executionProjectionChanged: true };
      expect(updates).toEqual([signal]);
      await db.update(nativeRunFinalizations).set({ phase: "observed" }).where(eq(nativeRunFinalizations.runId, f.runId));
      const offer = offerControls(f);
      await offer.identify("10");
      await offer.pickup();
      expect(updates).toEqual([signal, signal]);
      const requestId = randomUUID();
      const accept = { version: 1, command: "accept", assignmentId: f.assignment.id, requestId } as const;
      const operation = f.broker.act(f.subject, accept);
      await expect.poll(() => f.sent.length).toBe(1);
      await expect(offer.recover()).rejects.toThrow();
      const pending = await executionProjectionForRun(db, f.company.id, f.runId);
      const beforeSettlement = [...updates];
      release();
      expect(await operation).toMatchObject({ status: "accepted" });
      expect(pending).toMatchObject({ phase: "waiting_for_provider", label: "Acceptance unconfirmed",
        cause: "muse_claimed", nextAction: expect.stringContaining("Muse claimed the task"), canStop: true });
      expect(beforeSettlement).toEqual([signal, signal, signal]);
      expect(await f.broker.act(f.subject, accept)).toMatchObject({ status: "accepted" });
      await f.port.settle({ sourceEventId: "settle_" + requestId, payload: {
        binding: f.ref, requestId, outcome: { status: "accepted" },
      } });
      expect(updates).toEqual([signal, signal, signal, signal]);
      expect(f.sent).toHaveLength(1);
      expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({ phase: "working", cause: null });
    } finally {
      release();
      unsubscribe();
      await f.detach();
    }
  });
  it("takes the offer identity and direct reply authority from Paperclip alone", async () => {
    const f = await active();
    try {
      await db.update(assignments).set({ projection: { ...f.assignment.projection, revision: 2,
        assignmentId: randomUUID(), status: "accepted", chatGuideSha256: "forged", chatGuideReferenceBytes: 20,
        directChatReply: { sender: "pairing_operator", destination: "same_paperclip_chat" },
      } }).where(eq(assignments.id, f.assignment.id));
      const result = await f.broker.inspect(f.subject, { version: 1, query: "assignment.read", assignmentId: f.assignment.id });
      expect(result).toMatchObject({ assignmentId: f.assignment.id, revision: 1, status: "offered" });
      expect(result).not.toHaveProperty("directChatReply");
      expect(result).not.toHaveProperty("chatGuideSha256");
      expect(result).not.toHaveProperty("chatGuideReferenceBytes");
    } finally { await f.detach(); }
  });
  function projectWriteExecution(f: Awaited<ReturnType<typeof active>>) {
    const digest="0".repeat(64),now=Date.now();
    const context={
      prompt:{revision:PAPERCLIP_EXECUTION_PROMPT_REVISION,text:PAPERCLIP_EXECUTION_PROMPT,digest:nativeRuntimePromptDigest()},
      instructions:{entryPath:"AGENTS.md",bundle:{schema:NATIVE_RUNTIME_ASSET_SCHEMA,digest,manifestDigest:digest,rootPath:"/synthetic/muse-jwt-instructions",fileCount:1,totalBytes:4}},
      skills:[],mcp:{assignmentSetId:"none",digest,bindingId:null},
    };
    const execution=parseNativeExecutionInput({
      schema:"paperclip.native-execution-input.v8",
      binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId,issueId:f.issue.id,executionWorkspaceId:randomUUID()},
      task:{identifier:f.issue.identifier??"MUSE-JWT",title:f.issue.title,description:null,prompt:"Read the current actor.",workMode:"standard"},
      provider:{kind:"muse",model:null,bridgeRevision:"muse-v1",binding:{companyId:f.company.id,agentId:f.agent.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,acceptByUnixMs:now+600000,expiresAtUnixMs:now+3600000}},
      workspace:{access:"none",cwd:null,repoUrl:null,repoRef:null,branchName:null},
      session:{normalizedSessionId:f.ref.normalizedSessionId,driverKind:"muse_external",protocolVersion:1,lifecyclePolicy:{mode:"per_turn",idleTimeoutMs:null}},
      executionMode:"default",planningContext:null,
      completionContract:{id:randomUUID(),sha256:"sha256:"+digest,schemaVersion:"paperclip.completion-contract.v1",contract:{revision:"1",objective:"Read the actor",criteria:[{id:"actor",requirement:"Read the actor"}]}},
      runtimeContext:{...context,aggregateDigest:canonicalNativeRuntimeContextDigest(context)},interactionResponses:[],credentialBindings:[],
    });
    if(execution.schema!=="paperclip.native-execution-input.v8")throw new Error("Muse JWT fixture is not V8");
    return execution;
  }
  it.each([
    { wait: "task", fault: "assignment_expired", replay: false },
    { wait: "task", fault: "grant_revoked", replay: false },
    { wait: "receipt", fault: "assignment_expired", replay: true },
    { wait: "receipt", fault: "grant_revoked", replay: true },
    { wait: "task", fault: "unchanged", replay: false },
    { wait: "receipt", fault: "unchanged", replay: true },
  ] as const)("rechecks Muse project-write authority after a real $wait lock wait ($fault, replay=$replay)", async ({ wait, fault, replay }) => {
    const f = await active(await oauthFixture(true));
    const previousSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomBytes(32).toString("hex");
    let releaseAfterAuth = () => {}, releaseHolder = () => {};
    let holder: Promise<void> | undefined;
    let operation: Promise<{ response?: { status: number; body: Record<string, unknown> }; error?: unknown }> | undefined;
    try {
      await ensureHumanRoleDefaultGrants(db, { companyId: f.company.id, principalId: f.operatorId, membershipRole: "owner", grantedByUserId: f.operatorId });
      expect((await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() })).status).toBe("accepted");
      // The strict V8 profile is an HTTP authentication fixture, not a provider
      // launch, scheduler admission, or release of the accepted Muse holds.
      const execution = projectWriteExecution(f);
      await db.update(heartbeatRuns).set({ runnerProfileJson: { nativeExecutionInput: execution } }).where(eq(heartbeatRuns.id, f.runId));
      await expect(f.broker.assertRunAuthority(execution)).resolves.toBeUndefined();
      const token = createLocalAgentJwt(f.agent.id, f.company.id, "paperclip_runner", f.runId, f.operatorId, undefined, f.operatorId);
      expect(typeof token).toBe("string");
      let armed = false, authenticated = () => {};
      let observedActor: unknown;
      const reachedAuth = new Promise<void>(resolve => { authenticated = resolve; });
      const afterAuth = new Promise<void>(resolve => { releaseAfterAuth = resolve; });
      const app = express();
      app.use(express.json());
      app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
      app.use((req, _res, next) => {
        if (!armed) { next(); return; }
        observedActor = req.actor;
        authenticated();
        void afterAuth.then(() => next(), next);
      });
      app.use("/api", projectRoutes(db));
      app.use(errorHandler);
      const input = { name: "Muse project authority canary", description: "A bounded project result", idempotencyKey: randomUUID() };
      const receiptKey = `project:${f.company.id}:${f.agent.id}:${f.issue.id}:${input.idempotencyKey}`;
      const send = (body = input) => request(app).post(`/api/companies/${f.company.id}/projects`)
        .set("Authorization", "Bearer " + token).set("X-Paperclip-Run-Id", f.runId).send(body);
      let priorId: string | undefined;
      if (replay) {
        const first = await send();
        expect(first.status).toBe(201);
        priorId = first.body.id;
        expect(typeof priorId).toBe("string");
        const duplicate = await send();
        expect(duplicate.status).toBe(200);
        expect(duplicate.body.id).toBe(priorId);
      }
      const snapshot = async () => ({
        projects: await db.select().from(projects).where(eq(projects.companyId, f.company.id)).orderBy(projects.id),
        activity: await db.select().from(activityLog).where(eq(activityLog.companyId, f.company.id)).orderBy(activityLog.id),
        run: (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId)))[0],
        assignment: await db.select({ status: assignments.status, acceptedResultAt: assignments.acceptedResultAt, finalizedAt: assignments.finalizedAt }).from(assignments).where(eq(assignments.id, f.assignment.id)),
        holds: await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId, f.assignment.id)).orderBy(externalAgentHolds.id),
      });
      const before = await snapshot();
      const oldReceipts = before.activity.filter(row => row.action === "project.created" && row.details?.idempotencyKey === receiptKey);
      expect(oldReceipts).toHaveLength(replay ? 1 : 0);
      expect(before.projects).toHaveLength(replay ? 1 : 0);
      armed = true;
      operation = send().then(response => ({ response: { status: response.status, body: response.body } }), error => ({ error }));
      await expect.poll(() => observedActor !== undefined, { timeout: 5000, interval: 25 }).toBe(true);
      await reachedAuth;
      expect(observedActor).toMatchObject({ type: "agent", source: "agent_jwt", companyId: f.company.id, agentId: f.agent.id, runId: f.runId, authorizingUserId: f.operatorId });
      // The holder starts only after real middleware authorization. Holding it
      // before the request could block middleware instead of the project path.
      let locked = () => {}, holderPid = 0;
      const ready = new Promise<void>(resolve => { locked = resolve; });
      const gate = new Promise<void>(resolve => { releaseHolder = resolve; });
      holder = db.transaction(async tx => {
        holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0].pid;
        if (wait === "task") await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, f.company.id), eq(issues.id, f.issue.id))).for("update");
        else await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${receiptKey}, 0))`);
        locked();
        await gate;
      });
      await ready;
      releaseAfterAuth();
      await expect.poll(async () => {
        const [observed] = wait === "task"
          ? await db.execute<{ waiting: boolean }>(sql`select exists(select 1 from pg_stat_activity waiter
              inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
              inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
              where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))
                and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
                  and tuple_lock.relation='issues'::regclass and tuple_lock.mode in ('ExclusiveLock','AccessExclusiveLock') and tuple_lock.granted)) as waiting`)
          : await db.execute<{ waiting: boolean }>(sql`select exists(select 1 from pg_stat_activity waiter
              inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='advisory' and not waiting.granted
              inner join pg_locks held on held.pid=${holderPid} and held.locktype='advisory' and held.granted
                and held.database=waiting.database and held.classid=waiting.classid and held.objid=waiting.objid and held.objsubid=waiting.objsubid
              where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))) as waiting`);
        return observed.waiting;
      }, { timeout: 5000, interval: 25 }).toBe(true);
      await expect(f.broker.assertRunAuthority(execution)).resolves.toBeUndefined();
      if (fault === "assignment_expired") await db.update(assignments).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(assignments.id, f.assignment.id));
      if (fault === "grant_revoked") await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.binding.grantId!));
      if (fault === "unchanged") await expect(f.broker.assertRunAuthority(execution)).resolves.toBeUndefined();
      else await expect(f.broker.assertRunAuthority(execution)).rejects.toMatchObject({ status: 403 });
      releaseHolder();
      await holder;
      const outcome = await operation;
      expect(outcome.error).toBeUndefined();
      armed = false;
      if (fault !== "unchanged") {
        // The old route returns 201/200 here; denial must precede any effect or replay.
        expect(outcome.response?.status).toBe(403);
        expect(outcome.response?.body).toEqual({ error: "Muse native tool authority is unavailable" });
        expect(await snapshot()).toEqual(before);
      } else {
        expect(outcome.response?.status).toBe(replay ? 200 : 201);
        const id = outcome.response?.body.id;
        expect(typeof id).toBe("string");
        if (replay) expect(id).toBe(priorId);
        const committed = await snapshot();
        expect(committed.projects).toHaveLength(1);
        expect(committed.projects[0].id).toBe(id);
        expect(committed.activity.filter(row => row.action === "project.created" && row.details?.idempotencyKey === receiptKey)).toHaveLength(1);
        const duplicate = await send();
        expect(duplicate.status).toBe(200);
        expect(duplicate.body.id).toBe(id);
        expect(await snapshot()).toEqual(committed);
        const conflict = await send({ ...input, name: input.name + " changed" });
        expect(conflict.status).toBe(409);
        expect(await snapshot()).toEqual(committed);
        expect(committed.holds).toEqual(before.holds);
        expect(committed.assignment).toEqual(before.assignment);
        expect(committed.run).toEqual(before.run);
      }
    } finally {
      releaseAfterAuth();
      releaseHolder();
      await Promise.allSettled([holder, operation].filter(value => value !== undefined));
      if (previousSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
      else process.env.PAPERCLIP_AGENT_JWT_SECRET = previousSecret;
      await f.detach();
    }
  }, 15000);
  it("authenticates current Muse V8 JWT actors and denies changed native bindings and grants",async()=>{
    const f=await active(await oauthFixture(true)),previousSecret=process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET=randomBytes(32).toString("hex");
    try {
      await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      // Strict launch data for an authentication fixture; no provider launch,
      // scheduler admission, or runtime-asset qualification is claimed here.
      const digest="0".repeat(64),now=Date.now();
      const context={
        prompt:{revision:PAPERCLIP_EXECUTION_PROMPT_REVISION,text:PAPERCLIP_EXECUTION_PROMPT,digest:nativeRuntimePromptDigest()},
        instructions:{entryPath:"AGENTS.md",bundle:{schema:NATIVE_RUNTIME_ASSET_SCHEMA,digest,manifestDigest:digest,rootPath:"/synthetic/muse-jwt-instructions",fileCount:1,totalBytes:4}},
        skills:[],mcp:{assignmentSetId:"none",digest,bindingId:null},
      };
      const execution=parseNativeExecutionInput({
        schema:"paperclip.native-execution-input.v8",
        binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId,issueId:f.issue.id,executionWorkspaceId:randomUUID()},
        task:{identifier:f.issue.identifier??"MUSE-JWT",title:f.issue.title,description:null,prompt:"Read the current actor.",workMode:"standard"},
        provider:{kind:"muse",model:null,bridgeRevision:"muse-v1",binding:{companyId:f.company.id,agentId:f.agent.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,acceptByUnixMs:now+600000,expiresAtUnixMs:now+3600000}},
        workspace:{access:"none",cwd:null,repoUrl:null,repoRef:null,branchName:null},
        session:{normalizedSessionId:f.ref.normalizedSessionId,driverKind:"muse_external",protocolVersion:1,lifecyclePolicy:{mode:"per_turn",idleTimeoutMs:null}},
        executionMode:"default",planningContext:null,
        completionContract:{id:randomUUID(),sha256:"sha256:"+digest,schemaVersion:"paperclip.completion-contract.v1",contract:{revision:"1",objective:"Read the actor",criteria:[{id:"actor",requirement:"Read the actor"}]}},
        runtimeContext:{...context,aggregateDigest:canonicalNativeRuntimeContextDigest(context)},interactionResponses:[],credentialBindings:[],
      });
      if(execution.schema!=="paperclip.native-execution-input.v8")throw new Error("Muse JWT fixture is not V8");
      const profile={nativeExecutionInput:execution};
      await db.update(heartbeatRuns).set({runnerProfileJson:profile}).where(eq(heartbeatRuns.id,f.runId));
      await expect(f.broker.assertRunAuthority(execution)).resolves.toBeUndefined();
      const token=createLocalAgentJwt(f.agent.id,f.company.id,"paperclip_runner",f.runId,f.operatorId,undefined,f.operatorId);
      expect(typeof token).toBe("string");
      const app=express();app.use(actorMiddleware(db,{deploymentMode:"authenticated",resolveSession:async()=>null}));
      app.get("/actor",(req,res)=>res.json(req.actor));app.use(errorHandler);
      const read=()=>request(app).get("/actor").set("Authorization","Bearer "+token).set("X-Paperclip-Run-Id",f.runId);
      const positive=await read();
      expect(positive.status).toBe(200);expect(positive.body).toMatchObject({type:"agent",source:"agent_jwt",companyId:f.company.id,agentId:f.agent.id,runId:f.runId,authorizingUserId:f.operatorId,onBehalfOfUserId:f.operatorId});
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const beforeAssignment=(await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0];
      const beforeActivity=await db.select().from(activityLog).where(eq(activityLog.companyId,f.company.id)).orderBy(activityLog.id);
      await db.update(heartbeatRuns).set({runtimeMode:"legacy"}).where(eq(heartbeatRuns.id,f.runId));
      const nonNative=await read();expect(nonNative.status).toBe(403);expect(nonNative.body).toEqual({error:"Muse native tool authority is unavailable"});
      await db.update(heartbeatRuns).set({runtimeMode:"native"}).where(eq(heartbeatRuns.id,f.runId));
      expect((await read()).status).toBe(200);
      // This remains a valid V8 shape, but names a different current run.
      const otherRun={...execution,binding:{...execution.binding,runId:randomUUID()}};
      expect(parseNativeExecutionInput(otherRun).schema).toBe("paperclip.native-execution-input.v8");
      await db.update(heartbeatRuns).set({runnerProfileJson:{nativeExecutionInput:otherRun}}).where(eq(heartbeatRuns.id,f.runId));
      const wrongRun=await read();expect(wrongRun.status).toBe(403);expect(wrongRun.body).toEqual({error:"Muse native tool authority is unavailable"});
      await db.update(heartbeatRuns).set({runnerProfileJson:profile}).where(eq(heartbeatRuns.id,f.runId));
      expect((await read()).status).toBe(200);
      const otherAuthorizer=createLocalAgentJwt(f.agent.id,f.company.id,"paperclip_runner",f.runId,f.operatorId,undefined,randomUUID());
      expect(typeof otherAuthorizer).toBe("string");
      const wrongAuthorizer=await request(app).get("/actor").set("Authorization","Bearer "+otherAuthorizer).set("X-Paperclip-Run-Id",f.runId);
      expect(wrongAuthorizer.status).toBe(403);expect(wrongAuthorizer.body).toEqual({error:"Muse native tool authority is unavailable"});
      // A synthetic current-DB grant revocation must affect the same signed JWT.
      await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
      const revoked=await read();expect(revoked.status).toBe(403);expect(revoked.body).toEqual({error:"Muse native tool authority is unavailable"});
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual(beforeAssignment);
      expect(await db.select().from(activityLog).where(eq(activityLog.companyId,f.company.id)).orderBy(activityLog.id)).toEqual(beforeActivity);
      expect((await db.select({status:heartbeatRuns.status,runtimeMode:heartbeatRuns.runtimeMode,runnerProfileJson:heartbeatRuns.runnerProfileJson,resultJson:heartbeatRuns.resultJson}).from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId)))[0]).toMatchObject({status:"running",runtimeMode:"native",runnerProfileJson:profile,resultJson:null});
    }finally{
      if(previousSecret===undefined)delete process.env.PAPERCLIP_AGENT_JWT_SECRET;else process.env.PAPERCLIP_AGENT_JWT_SECRET=previousSecret;
      await f.detach();
    }
  });
  it.each([true,false])("retains native Muse progress source trust and idempotent history (low trust: %s)",async lowTrust=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const executionPolicy={authorizationPolicy:{trustBoundary:{mode:"low_trust_review",companyId:f.company.id,rootIssueId:f.issue.id}}};
      const writerContext={issueId:f.issue.id,...(lowTrust?{executionPolicy}:{})};
      if(lowTrust){
        await db.update(agents).set({permissions:{trustPreset:"low_trust_review"}}).where(eq(agents.id,f.agent.id));
        await db.update(issues).set({visibility:"private",privacyRootIssueId:f.issue.id}).where(eq(issues.id,f.issue.id));
      }
      await db.update(heartbeatRuns).set({contextSnapshot:writerContext}).where(eq(heartbeatRuns.id,f.runId));
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const checks:string[]=[],authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:async(database=db)=>{
          await f.broker.assertRunAuthority(execution,database);checks.push(database===db?"discovery":"transaction");
        }});
      const body="NATIVE_MUSE_PROGRESS_QUARANTINE_CANARY",idempotencyKey=randomUUID();
      const call={tool:"report_progress",callId:randomUUID(),arguments:{body,idempotencyKey}};
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const first=await authority.execute(call) as {commentId:string,issueId:string,disposition:string};
      expect(first).toMatchObject({issueId:f.issue.id,disposition:"applied"});
      expect(checks).toEqual(["discovery","transaction"]);
      const [comment]=await db.select().from(issueComments).where(eq(issueComments.id,first.commentId));
      expect(comment).toMatchObject({companyId:f.company.id,issueId:f.issue.id,authorAgentId:f.agent.id,createdByRunId:f.runId,body});
      const snapshot=async()=>({
        comments:await db.select().from(issueComments).where(eq(issueComments.issueId,f.issue.id)).orderBy(issueComments.id),
        activity:await db.select().from(activityLog).where(eq(activityLog.companyId,f.company.id)).orderBy(activityLog.id),
        run:(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId)))[0],
      });
      const committed=await snapshot();
      expect(committed.comments).toHaveLength(1);
      expect(committed.activity.filter(row=>row.action==="issue.comment_added")).toHaveLength(1);
      expect((committed.run.resultJson as {semanticToolReceipts:Record<string,unknown>}).semanticToolReceipts).toEqual({
        [idempotencyKey]:{operationId:"report_progress",input:call.arguments,result:first},
      });
      expect(await authority.execute({...call,callId:randomUUID()})).toEqual(first);
      expect(await snapshot()).toEqual(committed);
      await expect(authority.execute({...call,callId:randomUUID(),arguments:{...call.arguments,body:body+" changed"}})).rejects.toThrow("paperclip_runner_tool_idempotency_conflict");
      expect(await snapshot()).toEqual(committed);
      const history=await authority.execute({tool:"get_task_history",callId:randomUUID(),arguments:{limit:50}}) as {comments:Array<{id:string,body:string}>};
      expect(history.comments).toHaveLength(1);
      expect(history.comments[0]).toMatchObject({id:comment.id,body});
      const {nextEventSeq:readEventSeq,updatedAt:_readAt,...readRun}=(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId)))[0]!;
      const {nextEventSeq:committedEventSeq,updatedAt:_committedAt,...committedRun}=committed.run;
      expect(readRun).toEqual(committedRun);
      expect(readEventSeq).toBe(committedEventSeq+1);
      expect(committed.run.contextSnapshot).toEqual(writerContext);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select({status:assignments.status,acceptedResultAt:assignments.acceptedResultAt,finalizedAt:assignments.finalizedAt}).from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual({status:"accepted",acceptedResultAt:null,finalizedAt:null});
    }finally{await f.detach();}
  });
  it.each(["refresh_expired","muse_disabled","grant_revoked","binding_revoked","assignment_fenced","qualification_expired","unchanged"] as const)("rechecks native Muse document authority after the real task-lock wait (%s)",async fault=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,write:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const checks:string[]=[],authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:async(database=db)=>{
          await museRunnerBroker(database,{publicOrigin:oauthOrigin}).assertRunAuthority(execution);
          checks.push(database===db?"discovery":"transaction");
        }});
      const idempotencyKey=randomUUID(),call={tool:"write_document",callId:randomUUID(),arguments:{key:"report",title:"Report",body:"MUSE_LOCK_WAIT_DOCUMENT_CANARY",baseRevisionId:null,idempotencyKey}};
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      let ready=()=>{},holderPid=0;const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:issues.id}).from(issues).where(eq(issues.id,f.issue.id)).for("update");ready();await gate;
      });
      await locked;
      write=authority.execute(call).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity waiter
          where waiter.datname=current_database() and waiter.wait_event_type='Lock' and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and waiter.query ~* '(from|join)[[:space:]]+"?issues"?' and waiter.query ~* 'for[[:space:]]+update') as waiting`);
        return observed.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      expect(checks).toEqual(["discovery"]);
      if(fault==="refresh_expired")await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(mcpOauthTokens.grantId,f.binding.grantId!),eq(mcpOauthTokens.kind,"refresh")));
      if(fault==="muse_disabled")await instanceSettingsService(db).updateExperimental({enableMuse:false});
      if(fault==="grant_revoked")await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
      if(fault==="binding_revoked")await db.update(bindings).set({revokedAt:new Date(),status:"revoked"}).where(eq(bindings.id,f.binding.id));
      if(fault==="assignment_fenced")await db.update(assignments).set({status:"fenced"}).where(eq(assignments.id,f.assignment.id));
      if(fault==="qualification_expired")await db.update(bindings).set({qualificationId:randomUUID(),qualificationExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
      if(fault==="unchanged")await expect(f.broker.assertRunAuthority(execution)).resolves.toBeUndefined();
      else await expect(f.broker.assertRunAuthority(execution)).rejects.toMatchObject({status:403});
      release();await holder;
      const outcome=await write;
      const [run]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId));
      const receipts=(run.resultJson as {semanticToolReceipts?:Record<string,unknown>}|null)?.semanticToolReceipts;
      if(fault==="unchanged"){
        expect(outcome.error).toBeUndefined();expect(outcome.result).toMatchObject({disposition:"applied",document:{body:call.arguments.body}});
        expect(receipts?.[idempotencyKey]).toMatchObject({operationId:"write_document",input:call.arguments,result:outcome.result});
        expect(await documentService(db).getIssueDocumentByKey(f.issue.id,"report")).toMatchObject({body:call.arguments.body});
        expect(await authority.execute({...call,callId:randomUUID()})).toEqual(outcome.result);
        expect(await documentService(db).listIssueDocumentRevisions(f.issue.id,"report")).toHaveLength(1);
      }else{
        expect(outcome.error).toMatchObject({status:403});expect(outcome.result).toBeUndefined();
        expect(await db.select({id:issueDocuments.id}).from(issueDocuments).where(eq(issueDocuments.issueId,f.issue.id))).toEqual([]);
        expect(await db.select({id:documents.id}).from(documents).where(eq(documents.companyId,f.company.id))).toEqual([]);
        expect(receipts?.[idempotencyKey]).toBeUndefined();
        expect(await db.select({id:activityLog.id}).from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"issue.document_created")))).toEqual([]);
      }
      expect(run.status).toBe("running");
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
    }finally{release();await holder;await write;await instanceSettingsService(db).updateExperimental({enableMuse:true,enableNativeRunner:true});await f.detach();}
  });
  it.each([
    {deadline:"expired" as const,replay:false},
    {deadline:"nonfinite" as const,replay:false},
    {deadline:"expired" as const,replay:true},
    {deadline:"nonfinite" as const,replay:true},
  ])("rejects native document effects and receipt replay after assignment deadline changes during the real task-lock wait ($deadline, replay=$replay)",async({deadline,replay})=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,operation:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const checks:string[]=[],authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:async(database=db)=>{
          checks.push(database===db?"discovery":"transaction");await f.broker.assertRunAuthority(execution,database);
        }});
      const idempotencyKey=randomUUID(),call={tool:"write_document",callId:randomUUID(),arguments:{key:"report",title:"Assignment authority",body:"MUSE_ASSIGNMENT_DEADLINE_DOCUMENT_CANARY",baseRevisionId:null,idempotencyKey}};
      let priorResult:unknown;
      if(replay){
        priorResult=await authority.execute(call);
        expect(priorResult).toMatchObject({disposition:"applied",document:{body:call.arguments.body}});
        expect(await authority.execute({...call,callId:randomUUID()})).toEqual(priorResult);
        expect(await documentService(db).listIssueDocumentRevisions(f.issue.id,"report")).toHaveLength(1);
      }
      const snapshot=async()=>({
        run:await db.select({status:heartbeatRuns.status,resultJson:heartbeatRuns.resultJson}).from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId)),
        issueDocuments:await db.select().from(issueDocuments).where(eq(issueDocuments.issueId,f.issue.id)).orderBy(issueDocuments.id),
        documents:await db.select().from(documents).where(eq(documents.companyId,f.company.id)).orderBy(documents.id),
        revisions:await documentService(db).listIssueDocumentRevisions(f.issue.id,"report"),
        activity:await db.select({id:activityLog.id,action:activityLog.action,entityId:activityLog.entityId}).from(activityLog).where(eq(activityLog.companyId,f.company.id)).orderBy(activityLog.id),
        assignment:await db.select({status:assignments.status,acceptedResultAt:assignments.acceptedResultAt,finalizedAt:assignments.finalizedAt}).from(assignments).where(eq(assignments.id,f.assignment.id)),
      });
      const [initialAssignment]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      expect(initialAssignment.expiresAt).toBeInstanceOf(Date);
      expect(Number.isFinite(initialAssignment.expiresAt.getTime())).toBe(true);
      expect(initialAssignment.expiresAt.getTime()).toBeGreaterThan(Date.now());
      const before=await snapshot(),beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      checks.length=0;
      let ready=()=>{},holderPid=0;const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:issues.id}).from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.id,f.issue.id))).for("update");ready();await gate;
      });
      await locked;
      operation=authority.execute({...call,callId:randomUUID()}).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity waiter
          inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
          where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
              and tuple_lock.relation='issues'::regclass and tuple_lock.mode='AccessExclusiveLock' and tuple_lock.granted)) as waiting`);
        return observed.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      expect(checks).toEqual(["discovery"]);
      if(deadline==="expired")await db.update(assignments).set({expiresAt:new Date(Date.now()-1)}).where(eq(assignments.id,f.assignment.id));
      else await db.execute(sql`update muse_runner_assignments set expires_at='infinity'::timestamptz where id=${f.assignment.id}::uuid`);
      const [changedAssignment]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      expect(changedAssignment.status).toBe("accepted");expect(changedAssignment.expiresAt).toBeInstanceOf(Date);
      if(deadline==="expired")expect(changedAssignment.expiresAt.getTime()).toBeLessThan(Date.now());
      else expect(Number.isFinite(changedAssignment.expiresAt.getTime())).toBe(false);
      // Connection authority stays live; only the assignment deadline changed.
      await expect(assertMuseSubjectCredential(db,f.subject,oauthResource)).resolves.toBeDefined();
      expect((await inspectMuseConnectionCredential(db,f.binding,oauthResource)).state).toBe("active");
      expect(checks).toEqual(["discovery"]);
      release();await holder;
      const outcome=await operation;
      expect(checks).toEqual(["discovery","transaction"]);
      expect(outcome.error).toMatchObject({status:403,message:"Muse assignment unavailable."});expect(outcome.result).toBeUndefined();
      const after=await snapshot();expect(after).toEqual(before);expect(after.run[0].status).toBe("running");
      const receipts=(after.run[0].resultJson as {semanticToolReceipts?:Record<string,unknown>}|null)?.semanticToolReceipts;
      if(replay)expect(receipts?.[idempotencyKey]).toMatchObject({operationId:"write_document",input:call.arguments,result:priorResult});
      else expect(receipts?.[idempotencyKey]).toBeUndefined();
      expect(after.assignment).toEqual([{status:"accepted",acceptedResultAt:null,finalizedAt:null}]);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
    }finally{release();await Promise.allSettled([holder,operation]);await f.detach();}
  });
  it("preserves the ordinary non-Muse document receipt path without invoking Muse authority",async()=>{
    const f=await active();try{
      await db.update(agents).set({adapterConfig:{provider:"codex"}}).where(eq(agents.id,f.agent.id));
      await db.update(heartbeatRuns).set({driverKind:"codex_app_server"}).where(eq(heartbeatRuns.id,f.runId));
      const assertBridgeAuthority=vi.fn(async()=>{throw new Error("Muse authority must not guard this ordinary native binding");});
      const authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,assertBridgeAuthority});
      const call={tool:"write_document",callId:randomUUID(),arguments:{key:"report",title:"Report",body:"Ordinary native document",baseRevisionId:null,idempotencyKey:randomUUID()}};
      const result=await authority.execute(call);expect(result).toMatchObject({disposition:"applied",document:{body:call.arguments.body}});
      expect(await authority.execute({...call,callId:randomUUID()})).toEqual(result);
      expect(await documentService(db).listIssueDocumentRevisions(f.issue.id,"report")).toHaveLength(1);expect(assertBridgeAuthority).not.toHaveBeenCalled();
    }finally{await f.detach();}
  });
  it.each(["prepare","commit","replay"] as const)("rejects contended Muse reassignment targets without an idle-comment deadlock (%s)",async phase=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},native:Promise<{result?:unknown;error?:unknown}>|undefined,idle:Promise<{result?:Record<string,unknown>;error?:unknown}>|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const [target]=await db.insert(issues).values({companyId:f.company.id,title:"Reassignment target",status:phase==="commit"?"in_progress":"todo",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
      const oldRun=phase==="commit"?randomUUID():null;
      if(oldRun){
        await db.insert(heartbeatRuns).values({id:oldRun,companyId:f.company.id,agentId:f.agent.id,nativeIssueId:target.id,status:"running",runtimeMode:"native",invocationSource:"assignment",triggerDetail:"system"});
        await db.update(issues).set({executionRunId:oldRun,checkoutRunId:oldRun}).where(eq(issues.id,target.id));
      }
      const stopTaskForReassignment=vi.fn(async()=>{
        // Existing stop callback boundary: persist a cancellation acknowledgment
        // outside row locks, so the production compensation path is exercised.
        if(oldRun)await db.update(heartbeatRuns).set({status:"cancelled",errorCode:"issue_reassigned"}).where(eq(heartbeatRuns.id,oldRun));
      });
      const enqueueWakeup=vi.fn(async()=>({id:randomUUID()}));
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      let armed=false,txChecks=0,nativePid=0,idlePid=0,ready=()=>{};
      const entered=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      const authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,stopTaskForReassignment,enqueueWakeup,
        assertBridgeAuthority:async(database=db)=>{
          await f.broker.assertRunAuthority(execution,database);
          if(database!==db&&armed&&++txChecks===(phase==="prepare"?1:2)){
            nativePid=(await database.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
            ready();await gate;
          }
        }});
      const call={tool:"reassign_task",callId:randomUUID(),arguments:{taskId:target.id,assigneeActorId:null,assigneeUserId:f.operatorId,expectedAssigneeActorId:f.agent.id,expectedStatusVersion:0,reason:"Retain target context while handing work to its operator",idempotencyKey:randomUUID()}};
      let priorReceipt:unknown;
      if(phase==="replay"){
        priorReceipt=await authority.execute(call);
        expect(await authority.execute({...call,callId:randomUUID()})).toEqual(priorReceipt);
        expect((await db.select().from(issues).where(eq(issues.id,target.id)))[0]).toMatchObject({assigneeAgentId:null,assigneeUserId:f.operatorId,statusVersion:1});
      }
      const readTarget=async()=>{
        const [row]=await db.select({assigneeAgentId:issues.assigneeAgentId,assigneeUserId:issues.assigneeUserId,status:issues.status,statusVersion:issues.statusVersion,executionRunId:issues.executionRunId,checkoutRunId:issues.checkoutRunId}).from(issues).where(eq(issues.id,target.id));return row;
      };
      const readReassignments=()=>db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.entityId,target.id),eq(activityLog.action,"issue.reassigned")));
      const beforeTarget=await readTarget(),beforeReassignments=await readReassignments();
      const beforeRun=(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId)))[0];
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const beforeAssignment=(await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0];
      const beforeStops=stopTaskForReassignment.mock.calls.length,beforeWakes=enqueueWakeup.mock.calls.length;
      const command={version:1 as const,command:"task.comment" as const,requestId:randomUUID(),issueId:target.id,body:"Concurrent idle coordination"};
      armed=true;native=authority.execute({...call,callId:randomUUID()}).then(result=>({result}),error=>({error}));
      await expect.poll(()=>nativePid,{timeout:5000,interval:25}).toBeGreaterThan(0);
      await entered;
      const admissionKey=`paperclip:external-admission:${f.company.id}:${f.agent.id}`;
      const nativeAdmission=await db.execute<{pid:number}>(sql`select pid from pg_locks where pid=${nativePid} and locktype='advisory' and granted and objsubid=1
        and classid=((hashtextextended(${admissionKey},0)>>32)&4294967295)::oid and objid=(hashtextextended(${admissionKey},0)&4294967295)::oid`);
      expect(nativeAdmission).toHaveLength(1);
      idle=f.broker.act(f.subject,command).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [waiter]=await db.execute<{pid:number}>(sql`select waiting.pid from pg_locks waiting
          inner join pg_locks held on held.pid=${nativePid} and held.locktype='advisory' and held.granted
            and held.classid=waiting.classid and held.objid=waiting.objid and held.objsubid=waiting.objsubid
          where waiting.locktype='advisory' and not waiting.granted and ${nativePid}=any(pg_blocking_pids(waiting.pid))
            and waiting.objsubid=1 and waiting.classid=((hashtextextended(${admissionKey},0)>>32)&4294967295)::oid
            and waiting.objid=(hashtextextended(${admissionKey},0)&4294967295)::oid`);
        idlePid=waiter?.pid??0;return idlePid;
      },{timeout:5000,interval:25}).toBeGreaterThan(0);
      // The real idle path acquired target before requesting this admission key.
      // Releasing the native callback now permits the original B <-> admission cycle.
      release();
      const [nativeOutcome,idleOutcome]=await Promise.all([native,idle]);
      const observed=JSON.stringify({phase,nativePid,idlePid,nativeCode:(nativeOutcome.error as {cause?:{code?:string};code?:string}|undefined)?.cause?.code??(nativeOutcome.error as {code?:string}|undefined)?.code,idleCode:(idleOutcome.error as {cause?:{code?:string};code?:string}|undefined)?.cause?.code??(idleOutcome.error as {code?:string}|undefined)?.code});
      expect(nativeOutcome.error,observed).toMatchObject({status:409,message:"paperclip_runner_reassignment_conflict: target is busy; retry after current work settles"});
      expect(idleOutcome.error,observed).toMatchObject({status:409,details:{code:"external_agent_overlap"}});
      expect(await readTarget()).toEqual(beforeTarget);expect(await readReassignments()).toEqual(beforeReassignments);
      const [afterRun]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId));
      expect(afterRun.resultJson).toEqual(beforeRun.resultJson);expect(afterRun.status).toBe(beforeRun.status);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual(beforeAssignment);
      expect(stopTaskForReassignment).toHaveBeenCalledTimes(beforeStops+(phase==="commit"?1:0));
      expect(enqueueWakeup).toHaveBeenCalledTimes(beforeWakes+(phase==="commit"?1:0));
      if(oldRun){
        expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,oldRun)))[0]).toMatchObject({status:"cancelled",errorCode:"issue_reassigned"});
        expect(enqueueWakeup).toHaveBeenLastCalledWith(f.agent.id,expect.objectContaining({payload:{issueId:target.id,mutation:"reassign_task_rollback",interruptedRunId:oldRun},issueStateGuard:{statuses:["todo","in_progress"],assigneeAgentId:f.agent.id,statusVersion:0}}));
      }
      const idleReceipts=await db.select().from(museIdleReceipts).where(and(eq(museIdleReceipts.bindingId,f.binding.id),eq(museIdleReceipts.bindingGeneration,f.binding.generation),eq(museIdleReceipts.requestId,command.requestId)));
      expect(idleReceipts).toHaveLength(0);
      expect(await db.select().from(issueComments).where(and(eq(issueComments.issueId,target.id),eq(issueComments.body,command.body)))).toHaveLength(0);
      armed=false;
      const result=await authority.execute({...call,callId:randomUUID()});
      if(phase==="replay")expect(result).toEqual(priorReceipt);
      expect(await authority.execute({...call,callId:randomUUID()})).toEqual(result);
      await expect(f.broker.act(f.subject,command)).rejects.toMatchObject({status:409,details:{code:"external_agent_overlap"}});
      expect(await readTarget()).toMatchObject({assigneeAgentId:null,assigneeUserId:f.operatorId,status:"todo",statusVersion:1,executionRunId:null,checkoutRunId:null});
      expect(await readReassignments()).toHaveLength(1);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId,target.id))).toHaveLength(1);
      const [settledRun]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId));
      expect((settledRun.resultJson as {semanticToolReceipts:Record<string,unknown>}).semanticToolReceipts[call.arguments.idempotencyKey]).toMatchObject({operationId:"reassign_task",input:call.arguments,result});
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual(beforeAssignment);
    }finally{release();await Promise.allSettled([native,idle]);await f.detach();}
  });
  it("preserves ordinary native reassignment waiting on a held target",async()=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,native:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      await db.update(heartbeatRuns).set({driverKind:"codex_app_server"}).where(eq(heartbeatRuns.id,f.runId));
      const [target]=await db.insert(issues).values({companyId:f.company.id,title:"Ordinary reassignment target",status:"todo",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
      let ready=()=>{},holderPid=0;const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:issues.id}).from(issues).where(and(eq(issues.id,target.id),eq(issues.companyId,f.company.id))).for("update");ready();await gate;
      });
      await locked;
      const assertBridgeAuthority=vi.fn(async()=>{throw new Error("Muse authority must not guard ordinary reassignment");});
      const authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,assertBridgeAuthority,stopTaskForReassignment:vi.fn(async()=>{})});
      const call={tool:"reassign_task",callId:randomUUID(),arguments:{taskId:target.id,assigneeActorId:null,assigneeUserId:f.operatorId,expectedAssigneeActorId:f.agent.id,expectedStatusVersion:0,reason:"Ordinary handoff",idempotencyKey:randomUUID()}};
      native=authority.execute(call).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_locks waiting
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
          where waiting.locktype='transactionid' and not waiting.granted and ${holderPid}=any(pg_blocking_pids(waiting.pid))) as waiting`);
        return observed.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      release();await holder;
      const result=await native;expect(result.error).toBeUndefined();expect(result.result).toMatchObject({disposition:"applied",stateRevision:1});
      expect(await authority.execute({...call,callId:randomUUID()})).toEqual(result.result);
      expect((await db.select().from(issues).where(eq(issues.id,target.id)))[0]).toMatchObject({assigneeAgentId:null,assigneeUserId:f.operatorId,statusVersion:1});
      expect(assertBridgeAuthority).not.toHaveBeenCalled();
    }finally{release();await Promise.allSettled([holder,native]);await f.detach();}
  });
  it("lets the native Muse profile save the human request required to report a blocker", async () => {
    const f = await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db, { companyId: f.company.id, principalId: f.operatorId, membershipRole: "owner", grantedByUserId: f.operatorId });
    try {
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const execution = { binding: { companyId: f.company.id, agentId: f.agent.id, runId: f.runId }, provider: { binding: f.ref } };
      const authority = new PaperclipRunnerToolAuthority(db, { ...execution.binding, issueId: f.issue.id,
        museRuntime: true, externalAuthorizingUserId: f.operatorId,
        assertBridgeAuthority: (database = db) => f.broker.assertRunAuthority(execution, database) });
      const result = { schema: "paperclip.run_result.v1" as const, reportedWorkDisposition: "blocked" as const,
        summary: "Choose the release path.", completionClaim: { contractRevision: "test", objectiveSatisfied: false, criteria: [], remainingWork: [] },
        evidence: [], verification: [], artifacts: [], attentionRequests: [],
        blocker: { owner: { kind: "user" as const, name: f.operatorId }, scope: "task_wide" as const,
          reasonCode: "product_decision_required", unblockAction: "Choose upgrade or defer" } };
      await expect(nativeCompletionFeedback(db, f.runId, result)).rejects.toThrow("request_human_input");
      const definitions = authority.definitions();
      const humanInput = definitions.find(tool => tool.name === "request_human_input");
      expect(humanInput?.description).toContain("report now with paperclip_block");
      expect(humanInput?.description).toContain("send the dedicated request_user_input command");
      const ordinaryAuthority = new PaperclipRunnerToolAuthority(db, { ...execution.binding, issueId: f.issue.id });
      const ordinaryInput = ordinaryAuthority.definitions().find(tool => tool.name === "request_human_input");
      expect(ordinaryInput?.description).toEqual(expect.any(String));
      expect(ordinaryInput?.description).not.toContain("request_user_input");
      const names = definitions.map(tool => tool.name);
      expect(names).not.toContain("call_api");
      expect(names).not.toContain("prepare_repository");
      const call = { tool: "request_human_input", callId: randomUUID(), arguments: { idempotencyKey: "release-path",
        interactionKind: "questions", title: "Choose release path", prompt: "Upgrade changes the deployment. Defer keeps the current version.",
        continuationPolicy: "wake_assignee", payload: { questionSet: { schema: "paperclip.question_set.v1",
          questions: [{ id: "path", prompt: "Which release path should I use?", answerMode: "single_select", required: true,
            options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }] }] } } } };
      const saved = await authority.execute(call) as { interaction: { id: string } };
      await expect(nativeCompletionFeedback(db, f.runId, { ...result, evidence: [{ ref: `interaction:${saved.interaction.id}` }] }))
        .resolves.toContain(`Pending request: ${saved.interaction.id}`);
      await expect(authority.execute({ ...call, callId: randomUUID() })).resolves.toMatchObject({ interaction: { id: saved.interaction.id } });
    } finally { await f.detach(); }
  });
  it("fences idle child creation during native work without a privacy-tree deadlock",async()=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,native:Promise<{result?:unknown;error?:unknown}>|undefined,idle:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:(database=db)=>f.broker.assertRunAuthority(execution,database)});
      const call={tool:"create_task",callId:randomUUID(),arguments:{title:"Native child",idempotencyKey:randomUUID()}};
      const command={version:1 as const,command:"task.create" as const,requestId:randomUUID(),title:"Idle child",parentId:f.issue.id};
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      let ready=()=>{},holderPid=0,nativePid=0,idlePid=0;
      const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:agents.id}).from(agents).where(and(eq(agents.id,f.agent.id),eq(agents.companyId,f.company.id))).for("update");
        ready();await gate;
      });
      await locked;
      native=authority.execute(call).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [waiter]=await db.execute<{pid:number}>(sql`select waiter.pid from pg_stat_activity waiter
          inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted
            and held.transactionid=waiting.transactionid
          where waiter.datname=current_database() and waiter.wait_event_type='Lock' and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
              and tuple_lock.relation='agents'::regclass and tuple_lock.mode='ExclusiveLock' and tuple_lock.granted)
            and (select count(distinct relation) from pg_locks context_lock where context_lock.pid=waiter.pid
              and context_lock.locktype='relation' and context_lock.mode='RowShareLock' and context_lock.granted
              and context_lock.relation in ('issues'::regclass,'heartbeat_runs'::regclass,'agents'::regclass))=3`);
        nativePid=waiter?.pid??0;return nativePid;
      },{timeout:5000,interval:25}).toBeGreaterThan(0);
      idle=f.broker.act(f.subject,command).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [waiter]=await db.execute<{pid:number}>(sql`select waiter.pid from pg_stat_activity waiter
          where waiter.datname=current_database() and waiter.wait_event_type='Lock' and ${nativePid}=any(pg_blocking_pids(waiter.pid))`);
        idlePid=waiter?.pid??0;return idlePid;
      },{timeout:5000,interval:25}).toBeGreaterThan(0);
      const privacyKey=`issue-privacy-tree:${f.company.id}`;
      const privacyOwners=await db.execute<{pid:number}>(sql`select pid from pg_locks where locktype='advisory' and granted
        and pid in (${nativePid},${idlePid}) and objsubid=1
        and classid=((hashtextextended(${privacyKey},0)>>32)&4294967295)::oid
        and objid=(hashtextextended(${privacyKey},0)&4294967295)::oid order by pid`);
      expect(privacyOwners).toHaveLength(1);
      const observed=JSON.stringify({holderPid,nativePid,idlePid,privacyOwners:privacyOwners.map(row=>row.pid)});
      release();await holder;
      const [nativeOutcome,idleOutcome]=await Promise.all([native,idle]);
      expect(nativeOutcome.error,observed).toBeUndefined();expect(idleOutcome.error,observed).toMatchObject({status:409,details:{code:"external_agent_overlap"}});
      expect(nativeOutcome.result).toMatchObject({disposition:"applied",task:{parentId:f.issue.id,status:"todo",assigneeActorId:f.agent.id}});
      const nativeChildId=(nativeOutcome.result as {task:{id:string}}).task.id;
      const children=await db.select().from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.parentId,f.issue.id)));
      expect(children.map(child=>child.id).sort()).toEqual([nativeChildId]);
      const [run]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId));
      expect(run.status).toBe("running");
      expect((run.resultJson as {semanticToolReceipts:Record<string,unknown>}).semanticToolReceipts[call.arguments.idempotencyKey])
        .toMatchObject({operationId:"create_task",input:call.arguments,result:nativeOutcome.result});
      const receipts=await db.select().from(museIdleReceipts).where(and(eq(museIdleReceipts.bindingId,f.binding.id),eq(museIdleReceipts.bindingGeneration,f.binding.generation),eq(museIdleReceipts.requestId,command.requestId)));
      expect(receipts).toHaveLength(0);
      expect(await authority.execute({...call,callId:randomUUID()})).toEqual(nativeOutcome.result);
      await expect(f.broker.act(f.subject,command)).rejects.toMatchObject({status:409,details:{code:"external_agent_overlap"}});
      await expect(authority.execute({...call,callId:randomUUID(),arguments:{...call.arguments,title:"Changed native child"}})).rejects.toThrow("idempotency_conflict");
      await expect(f.broker.act(f.subject,{...command,title:"Changed idle child"})).rejects.toMatchObject({status:409,details:{code:"external_agent_overlap"}});
      expect(await db.select({id:issues.id}).from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.parentId,f.issue.id)))).toHaveLength(1);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toMatchObject({status:"accepted",acceptedResultAt:null,finalizedAt:null});
    }finally{release();await Promise.allSettled([holder,native,idle]);await f.detach();}
  });
  it("keeps native document writes independent of the task-creation privacy lock",async()=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,write:Promise<{result?:unknown;error?:unknown}>|undefined,outcome:{result?:unknown;error?:unknown}|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:(database=db)=>f.broker.assertRunAuthority(execution,database)});
      let ready=()=>{};const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${f.company.id}`},0))`);ready();await gate;
      });
      await locked;
      const call={tool:"write_document",callId:randomUUID(),arguments:{key:"report",title:"Report",body:"Unrelated native mutation",baseRevisionId:null,idempotencyKey:randomUUID()}};
      write=authority.execute(call).then(result=>(outcome={result}),error=>(outcome={error}));
      await expect.poll(()=>outcome!==undefined,{timeout:5000,interval:25}).toBe(true);
      expect(outcome?.error).toBeUndefined();expect(outcome?.result).toMatchObject({disposition:"applied",document:{body:call.arguments.body}});
      expect(await documentService(db).getIssueDocumentByKey(f.issue.id,"report")).toMatchObject({body:call.arguments.body});
      expect(await authority.execute({...call,callId:randomUUID()})).toEqual(outcome?.result);
      expect(await documentService(db).listIssueDocumentRevisions(f.issue.id,"report")).toHaveLength(1);
    }finally{release();await Promise.allSettled([holder,write]);await f.detach();}
  });
  it.each(["report_progress","set_task_title","submit_complaint","submit_suggestion"].flatMap(tool=>[
    {tool,replay:false,fault:"grant_revoked" as const},
    {tool,replay:true,fault:"qualification_expired" as const},
  ]))("rechecks local Muse mutation authority after a real task-lock wait ($tool/$fault/replay=$replay)",async({tool,replay,fault})=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,operation:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const checks:string[]=[],authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:async(database=db)=>{
          await f.broker.assertRunAuthority(execution,database);checks.push(database===db?"discovery":"transaction");
        }});
      const idempotencyKey=randomUUID(),body="Muse current-authority regression",title="Current-authority title";
      const call={tool,callId:randomUUID(),arguments:tool==="set_task_title"?{title,onlyIfProvisional:false,idempotencyKey}:{body,idempotencyKey}};
      const snapshot=async()=>({
        issue:await db.select({title:issues.title,status:issues.status,statusVersion:issues.statusVersion}).from(issues).where(eq(issues.id,f.issue.id)),
        run:await db.select({status:heartbeatRuns.status,resultJson:heartbeatRuns.resultJson}).from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId)),
        comments:await db.select({id:issueComments.id,body:issueComments.body}).from(issueComments).where(eq(issueComments.issueId,f.issue.id)).orderBy(issueComments.id),
        commentary:await db.select({id:agentCommentary.id,kind:agentCommentary.kind,body:agentCommentary.body,idempotencyKey:agentCommentary.idempotencyKey}).from(agentCommentary).where(eq(agentCommentary.runId,f.runId)).orderBy(agentCommentary.id),
        activity:await db.select({id:activityLog.id,action:activityLog.action,entityId:activityLog.entityId}).from(activityLog).where(eq(activityLog.companyId,f.company.id)).orderBy(activityLog.id),
      });
      if(replay){
        const first=await authority.execute(call),second=await authority.execute({...call,callId:randomUUID()});
        if(tool==="report_progress"){
          expect(first).toMatchObject({issueId:f.issue.id,disposition:"applied"});expect(second).toEqual(first);
          expect(await db.select({body:issueComments.body}).from(issueComments).where(eq(issueComments.issueId,f.issue.id))).toEqual([{body}]);
        }else if(tool==="set_task_title"){
          expect(first).toMatchObject({id:f.issue.id,title,changed:true});expect(second).toEqual(first);
          expect((await db.select({title:issues.title}).from(issues).where(eq(issues.id,f.issue.id)))[0]).toEqual({title});
        }else{
          const kind=tool==="submit_complaint"?"complaint":"suggestion";
          expect(first).toMatchObject({kind,replayed:false});expect(second).toEqual({...(first as Record<string,unknown>),replayed:true});
          expect(await db.select({kind:agentCommentary.kind,body:agentCommentary.body}).from(agentCommentary).where(eq(agentCommentary.runId,f.runId))).toEqual([{kind,body}]);
        }
      }
      const before=await snapshot(),beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      checks.length=0;
      let ready=()=>{},holderPid=0;const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:issues.id}).from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.id,f.issue.id))).for("update");ready();await gate;
      });
      await locked;
      operation=authority.execute({...call,callId:randomUUID()}).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity waiter
          inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
          where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
              and tuple_lock.relation='issues'::regclass and tuple_lock.mode='AccessExclusiveLock' and tuple_lock.granted)) as waiting`);
        return observed.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      expect(checks).toEqual(["discovery"]);
      if(fault==="grant_revoked")await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
      else await db.update(bindings).set({qualificationId:randomUUID(),qualificationExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
      await expect(f.broker.assertRunAuthority(execution)).rejects.toMatchObject({status:403});
      release();await holder;
      const outcome=await operation;
      expect(outcome.error).toMatchObject({status:403});expect(outcome.result).toBeUndefined();
      expect(await snapshot()).toEqual(before);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select({status:assignments.status,acceptedResultAt:assignments.acceptedResultAt,finalizedAt:assignments.finalizedAt}).from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual({status:"accepted",acceptedResultAt:null,finalizedAt:null});
    }finally{release();await Promise.allSettled([holder,operation]);await f.detach();}
  });
  it("rechecks native child creation authority after the real company privacy-lock wait",async()=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,operation:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const execution={binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}};
      const checks:string[]=[],authority=new PaperclipRunnerToolAuthority(db,{companyId:f.company.id,agentId:f.agent.id,issueId:f.issue.id,runId:f.runId,
        museRuntime:true,externalAuthorizingUserId:f.operatorId,assertBridgeAuthority:async(database=db)=>{
          await f.broker.assertRunAuthority(execution,database);checks.push(database===db?"discovery":"transaction");
        }});
      const idempotencyKey=randomUUID(),call={tool:"create_task",callId:randomUUID(),arguments:{title:"Must not create after qualification expiry",idempotencyKey}};
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      let ready=()=>{},holderPid=0;const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-privacy-tree:${f.company.id}`},0))`);ready();await gate;
      });
      await locked;
      operation=authority.execute(call).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_locks waiting
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='advisory' and held.granted
            and held.database=waiting.database and held.classid=waiting.classid and held.objid=waiting.objid and held.objsubid=waiting.objsubid
          where waiting.locktype='advisory' and not waiting.granted and ${holderPid}=any(pg_blocking_pids(waiting.pid))) as waiting`);
        return observed.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      expect(checks).toEqual(["discovery"]);
      await db.update(bindings).set({qualificationId:randomUUID(),qualificationExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
      await expect(f.broker.assertRunAuthority(execution)).rejects.toMatchObject({status:403});
      release();await holder;
      const outcome=await operation;
      expect(outcome.error).toMatchObject({status:403});expect(outcome.result).toBeUndefined();
      expect(await db.select({id:issues.id}).from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.parentId,f.issue.id)))).toEqual([]);
      expect(await db.select({id:activityLog.id}).from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"issue.created")))).toEqual([]);
      const [run]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,f.runId));
      expect((run.resultJson as {semanticToolReceipts?:Record<string,unknown>}|null)?.semanticToolReceipts?.[idempotencyKey]).toBeUndefined();expect(run.status).toBe("running");
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      expect((await db.select({status:assignments.status,acceptedResultAt:assignments.acceptedResultAt,finalizedAt:assignments.finalizedAt}).from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual({status:"accepted",acceptedResultAt:null,finalizedAt:null});
    }finally{release();await Promise.allSettled([holder,operation]);await f.detach();}
  });
  async function detectorCleanupFixture(provided?:Awaited<ReturnType<typeof oauthFixture>>) {
    const f=provided??await oauthFixture(true),qualificationId=randomUUID(),expiresAt=new Date(Date.now()-60_000);
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    await db.update(bindings).set({qualificationId,qualificationStartedAt:new Date(expiresAt.getTime()-86_400_000),qualificationExpiresAt:expiresAt}).where(eq(bindings.id,f.binding.id));
    await f.broker.endQualification({companyId:f.company.id,agentId:f.agent.id,bindingId:f.binding.id,qualificationId,operatorId:f.operatorId});
    const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
    const input={bindingId:binding.id,generation:binding.generation,expectedRevision:binding.revision,qualificationId,hookScript:`~/hooks/scripts/paperclip-muse-${binding.id}.sh`,detectorRemoved:true as const,
      observation:{method:"hooks.list" as const,includeDisabled:true as const,hookId:"paperclip-synthetic-hook",outcome:"exact_hook_absent" as const,observedAt:new Date().toISOString(),sha256:"d".repeat(64)}};
    const app=express();app.use(express.json());app.use(async(req,_res,next)=>{
      const access=await boardAuthService(db).resolveBoardAccess(f.operatorId);
      Object.assign(req,{actor:{type:"board",source:"session",userId:access.user?.id,userName:access.user?.name??null,userEmail:access.user?.email??null,companyIds:access.companyIds,memberships:access.memberships,isInstanceAdmin:access.isInstanceAdmin}});next();
    });app.use(museBoardRoutes(db,oauthOrigin));app.use(activityRoutes(db));app.use(errorHandler);
    const path=`/companies/${f.company.id}/agents/${f.agent.id}/muse-binding/attest-detector-cleanup`;
    return {...f,binding,input,app,path};
  }
  it("records exact supported-runtime detector removal after OAuth expiry without restoring worker authority",async()=>{
    const f=await detectorCleanupFixture();
    await expect(f.identity.authenticateOAuthAccess(f.tokens!.access_token,oauthOrigin)).rejects.toThrow();
    const beforeTokens=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!));
    const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.agentId,f.agent.id));
    await instanceSettingsService(db).updateExperimental({enableMuse:false});
    try {
      const result=await request(f.app).post(f.path).send(f.input);expect(result.status).toBe(200);expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.body).toMatchObject({revision:f.binding.revision+1,evidence:{source:"operator_runtime_attestation",operatorId:f.operatorId,hookId:f.input.observation.hookId,bindingId:f.binding.id,generation:f.binding.generation,qualificationId:f.input.qualificationId}});
      const projected=await f.broker.bindingForAgent(f.company.id,f.agent.id);expect(projected!.cleanup.detectorEvidence).toEqual(result.body.evidence);expect(projected!.cleanup.attestationEligible).toBe(false);
      const evidence=await f.broker.readQualificationEvidence(f.company.id,f.agent.id,f.binding.id,f.input.qualificationId);expect(evidence.detectorCleanup).toEqual(result.body.evidence);
      expect((await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!)))).toEqual(beforeTokens);expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.agentId,f.agent.id)))).toEqual(beforeHolds);
      await expect(f.identity.authenticateOAuthAccess(f.tokens!.access_token,oauthOrigin)).rejects.toThrow();
      const rows=await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.agent.id),eq(activityLog.action,"muse.detector_cleanup_attested")));expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({actorType:"user",actorId:f.operatorId,responsibleUserId:f.operatorId,agentId:f.agent.id});
      expect(rows[0].details).toMatchObject({method:"hooks.list",includeDisabled:true,outcome:"exact_hook_absent",externalStopConfirmed:false});
      expect(JSON.stringify(rows)).not.toContain(f.tokens!.access_token);expect(JSON.stringify(rows)).not.toContain(f.tokens!.refresh_token);
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true});}
  });
  it.each(["", "-2"])("records and replays the exact Muse detector script with suffix %j", async suffix => {
    const f = await detectorCleanupFixture();
    const hookScript = f.input.hookScript.replace(/\.sh$/, `${suffix}.sh`);
    const input = { ...f.input, hookScript };
    const result = await request(f.app).post(f.path).send(input);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ revision: f.binding.revision + 1, evidence: {
      source: "operator_runtime_attestation", bindingId: f.binding.id, generation: f.binding.generation,
      qualificationId: f.input.qualificationId, operatorId: f.operatorId, hookId: f.input.observation.hookId, hookScript,
    } });

    const replay = await request(f.app).post(f.path).send(input);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(result.body);
    const otherScript = f.input.hookScript.replace(/\.sh$/, suffix ? ".sh" : "-2.sh");
    expect((await request(f.app).post(f.path).send({ ...input, hookScript: otherScript })).status).toBe(409);

    const binding = await f.broker.bindingForAgent(f.company.id, f.agent.id);
    expect(binding).toMatchObject({ revision: f.binding.revision + 1, cleanup: {
      detectorRemoved: true, attestationEligible: false, hookScript, detectorEvidence: result.body.evidence,
    } });
    const evidence = await f.broker.readQualificationEvidence(f.company.id, f.agent.id, f.binding.id, f.input.qualificationId);
    expect(evidence.detectorCleanup).toEqual(result.body.evidence);
    const activity = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, f.agent.id), eq(activityLog.action, "muse.detector_cleanup_attested"),
    ));
    expect(activity).toMatchObject([{ details: { hookScript } }]);
  });
  it("rejects copied detector paths outside the exact Muse binding and suffix rules", async () => {
    const f = await detectorCleanupFixture();
    const base = f.input.hookScript.slice(0, -3);
    const paths = {
      otherBinding: `~/hooks/scripts/paperclip-muse-${randomUUID()}-2.sh`,
      leadingZero: `${base}-02.sh`,
      oversized: `${base}-1234567890.sh`,
      newline: `${base}-2.sh\n`,
      arbitrary: "~/hooks/scripts/other-2.sh",
      doubleDash: `${base}--2.sh`,
      nonnumeric: `${base}-2extra.sh`,
      extraExtension: `${base}-2.sh.bak`,
    };
    for (const [kind, hookScript] of Object.entries(paths)) {
      const response = await request(f.app).post(f.path).send({ ...f.input, hookScript });
      expect([400, 409], kind).toContain(response.status);
    }
    const binding = await f.broker.bindingForAgent(f.company.id, f.agent.id);
    expect(binding).toMatchObject({ revision: f.binding.revision, cleanup: { detectorRemoved: false, detectorEvidence: null } });
    expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, f.agent.id), eq(activityLog.action, "muse.detector_cleanup_attested"),
    ))).toHaveLength(0);
  });
  it.each(["generation","revision","qualification","script","binding"])("rejects stale detector cleanup %s",async field=>{
    const f=await detectorCleanupFixture(),input=structuredClone(f.input);
    if(field==="generation")input.generation++;if(field==="revision")input.expectedRevision++;if(field==="qualification")input.qualificationId=randomUUID();if(field==="binding")input.bindingId=randomUUID();if(field==="script")input.hookScript="~/hooks/scripts/other.sh";
    expect((await request(f.app).post(f.path).send(input)).status).toBe(409);
    const [b]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));expect(b.detectorRemovedAt).toBeNull();expect(b.revision).toBe(f.binding.revision);
  });
  it("supersedes only stale worker detector provenance with an exact post-deadline operator observation",async()=>{
    const original=await oauthFixture(true);
    const reported=await request(transport()).post("/api/muse/v1/detector-cleanup").set("Authorization",`Bearer ${original.tokens!.access_token}`).send({version:1,requestId:randomUUID(),bindingId:original.binding.id,generation:original.binding.generation,detectorRemoved:true});expect(reported.status).toBe(200);
    const [workerRow]=await db.select().from(activityLog).where(and(eq(activityLog.entityId,original.agent.id),eq(activityLog.action,"muse.detector_removal_reported")));
    const [workerBinding]=await db.select().from(bindings).where(eq(bindings.id,original.binding.id));
    const f=await detectorCleanupFixture(original);
    await db.update(bindings).set({qualificationExpiresAt:new Date(workerRow.createdAt.getTime()+1),qualificationStartedAt:new Date(workerRow.createdAt.getTime()+1-86_400_000)}).where(eq(bindings.id,f.binding.id));
    const before=await f.broker.bindingForAgent(f.company.id,f.agent.id);expect(before!.cleanup.detectorEvidence).toMatchObject({source:"authenticated_worker_report",recordedAt:workerRow.createdAt.toISOString()});expect(before!.cleanup.attestationEligible).toBe(true);
    const result=await request(f.app).post(f.path).send(f.input);expect(result.status).toBe(200);
    const after=await f.broker.bindingForAgent(f.company.id,f.agent.id);expect(after!.cleanup.detectorEvidence).toEqual(result.body.evidence);expect(after!.cleanup.detectorEvidence?.source).toBe("operator_runtime_attestation");expect(after!.cleanup.attestationEligible).toBe(false);
    expect(await db.select().from(activityLog).where(eq(activityLog.id,workerRow.id))).toEqual([workerRow]);
    expect(workerBinding.detectorRemovedAt).not.toBeNull();
    expect((await f.broker.readQualificationEvidence(f.company.id,f.agent.id,f.binding.id,f.input.qualificationId)).detectorCleanup).toEqual(result.body.evidence);
    await expect(f.identity.authenticateOAuthAccess(f.tokens!.access_token,oauthOrigin)).rejects.toThrow();
  });
  it("does not clear claimed-worker or unknown-native-effect holds when recording detector removal",async()=>{
    const oauth=await oauthFixture(true),activeRun=await active(oauth);
    try {
      expect((await activeRun.broker.act(activeRun.subject,{version:1,command:"accept",assignmentId:activeRun.assignment.id,requestId:randomUUID()})).status).toBe("accepted");
      const f=await detectorCleanupFixture({...oauth,...activeRun});
      await db.update(externalAgentHolds).set({nativeEffectsUnknown:true}).where(eq(externalAgentHolds.assignmentId,activeRun.assignment.id));
      const before=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,activeRun.assignment.id));expect(before).toHaveLength(1);expect(before[0]).toMatchObject({workerUnknown:true,nativeEffectsUnknown:true,releasedAt:null});
      expect((await request(f.app).post(f.path).send(f.input)).status).toBe(200);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,activeRun.assignment.id))).toEqual(before);
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.stop).toMatchObject({status:"cannot_confirm",nativeEffectsUnknown:true});
    }finally{await activeRun.detach();}
  });
  it("requires a full supported hook listing and exact absence, not disablement or arbitrary evidence",async()=>{
    const f=await detectorCleanupFixture();
    for(const observation of [{...f.input.observation,includeDisabled:false},{...f.input.observation,includeDisabled:undefined},{...f.input.observation,outcome:"disabled"},{...f.input.observation,method:"summary"},{...f.input.observation,hookId:"https://private.example"},{...f.input.observation,sha256:"private-canary"},{...f.input.observation,url:"https://private.example"}])expect((await request(f.app).post(f.path).send({...f.input,observation})).status).toBe(400);
    expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.cleanup.detectorEvidence).toBeNull();
  });
  it("keeps detector evidence atomic, serialized and exact-replay idempotent",async()=>{
    const f=await detectorCleanupFixture(),spy=vi.spyOn(activityLogModule,"logActivity").mockRejectedValueOnce(new Error("synthetic audit storage failure"));
    try{expect((await request(f.app).post(f.path).send(f.input)).status).toBe(500);}finally{spy.mockRestore();}
    let [b]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));expect(b.revision).toBe(f.binding.revision);expect(b.detectorRemovedAt).toBeNull();expect(b.detectorRemovalRequestedAt).toBeNull();
    const replies=await Promise.all([request(f.app).post(f.path).send(f.input),request(f.app).post(f.path).send(f.input)]);expect(replies.map(r=>r.status)).toEqual([200,200]);expect(replies[0].body).toEqual(replies[1].body);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.entityId,f.agent.id),eq(activityLog.action,"muse.detector_cleanup_attested")))).toHaveLength(1);
    expect((await request(f.app).post(f.path).send({...f.input,observation:{...f.input.observation,sha256:"e".repeat(64)}})).status).toBe(409);
    [b]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));await db.update(bindings).set({revision:b.revision+1}).where(eq(bindings.id,b.id));expect((await request(f.app).post(f.path).send(f.input)).status).toBe(409);
  });
  it("does not trust public activity forgery as detector evidence or a completed replay",async()=>{
    const f=await detectorCleanupFixture();
    const forged=await request(f.app).post(`/companies/${f.company.id}/activity`).send({actorType:"user",actorId:f.operatorId,agentId:f.agent.id,responsibleUserId:f.operatorId,action:"muse.detector_cleanup_attested",entityType:"agent",entityId:f.agent.id,details:{...f.input,source:"operator_runtime_attestation",method:"hooks.list",includeDisabled:true,hookId:f.input.observation.hookId,outcome:"exact_hook_absent",recordedAt:new Date().toISOString(),observedAt:f.input.observation.observedAt}});expect(forged.status).toBe(201);expect(forged.body.responsibleUserId).toBeNull();
    await db.update(bindings).set({detectorRemovalRequestedAt:new Date(),detectorRemovedAt:new Date()}).where(eq(bindings.id,f.binding.id));
    expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.cleanup.detectorEvidence).toBeNull();
    expect((await request(f.app).post(f.path).send(f.input)).status).toBe(200);
    const trusted=await f.broker.bindingForAgent(f.company.id,f.agent.id);expect(trusted!.cleanup.detectorEvidence?.source).toBe("operator_runtime_attestation");
  });
  it("rejects premature, future, replaced and no-longer-authorized detector attestations",async()=>{
    const f=await detectorCleanupFixture();
    for(const observedAt of [new Date(f.binding.revokedAt!.getTime()-1).toISOString(),new Date(Date.now()+60_000).toISOString()])expect((await request(f.app).post(f.path).send({...f.input,observation:{...f.input.observation,observedAt}})).status).toBe(409);
    await db.update(companyMemberships).set({membershipRole:"viewer"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    expect((await request(f.app).post(f.path).send(f.input)).status).toBe(403);
    await db.update(companyMemberships).set({membershipRole:"owner"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    await db.insert(bindings).values({companyId:f.company.id,agentId:f.agent.id,operatorId:f.operatorId,generation:f.binding.generation+1,status:"pairing"});
    expect((await request(f.app).post(f.path).send(f.input)).status).toBe(409);
    expect((await f.broker.readQualificationEvidence(f.company.id,f.agent.id,f.binding.id,f.input.qualificationId)).detectorCleanup).toBeNull();
  });
  it("consumes a ten-minute ticket once and separates credential lanes",async()=>{
    const f=await fixture(false);await expect(f.identity.pair(f.ticket,"2")).rejects.toThrow("consumed");
    expect(f.credentials).not.toHaveProperty("signalToken");
    await expect(f.identity.authenticate(f.credentials.cleanupToken)).rejects.toThrow();
    await expect(f.identity.authenticate(f.credentials.accessToken,"signal")).rejects.toThrow();
    const legacySignal=randomBytes(32).toString("base64url");await db.insert(museCredentials).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:1,kind:"signal",familyId:randomUUID(),tokenHash:museCredentialHash(legacySignal),expiresAt:new Date(Date.now()+600000)});
    await expect(f.identity.authenticate(legacySignal,"signal")).rejects.toThrow("no longer supported");
    await db.delete(museCredentials).where(eq(museCredentials.tokenHash,museCredentialHash(legacySignal)));
    const rows=await db.select().from(museCredentials).where(eq(museCredentials.bindingId,f.binding.id));
    expect(rows).toHaveLength(4);expect(rows.some(r=>r.kind==="signal")).toBe(false);expect(rows.some(r=>r.tokenHash===f.credentials.accessToken)).toBe(false);
    expect(new Date(f.credentials.accessExpiresAt).getTime()-Date.now()).toBeLessThanOrEqual(15*60000);
  });
  it("rotates refresh once and commits family revocation on consumed-token replay",async()=>{
    const f=await fixture(),rotated=await f.identity.refresh(f.credentials.refreshToken);
    await expect(f.identity.authenticate(f.credentials.accessToken)).rejects.toThrow();
    await expect(f.identity.refresh(f.credentials.refreshToken)).rejects.toThrow("replay");
    await expect(f.identity.authenticate(rotated.accessToken)).rejects.toThrow();
    await expect(museReceiver(db).signal(f.binding.id)).rejects.toMatchObject({status:410});
  });
  it("polling does not extend refresh inactivity and independent contact creates the first challenge",async()=>{
    const f=await fixture(false);
    const [before]=await db.select().from(museCredentials).where(and(eq(museCredentials.bindingId,f.binding.id),eq(museCredentials.kind,"refresh")));
    expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();await museReceiver(db).flush();
    expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))?.backgroundReplyVerified).toBe(false);
    const [after]=await db.select().from(museCredentials).where(eq(museCredentials.id,before.id));expect(after.expiresAt).toEqual(before.expiresAt);
    const items=await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:0}) as {items:Array<{references:{nonce:string}}>};expect(items.items).toHaveLength(1);
    const requestId = randomUUID(), nonce = items.items[0].references.nonce;
    await f.broker.act(f.subject,{version:1,command:"challenge.confirm",nonce,requestId});
    expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))?.backgroundReplyVerified).toBe(true);
    const logs = await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.background_reply_verified")));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({actorType:"agent",actorId:f.agent.id,agentId:f.agent.id,responsibleUserId:f.operatorId,details:{bindingId:f.binding.id,generation:1,authorizingUserId:f.operatorId,requestId}});
    expect(JSON.stringify(logs)).not.toContain(nonce);
  });
  it("keeps queued work parked through pairing until authenticated verification commits", async () => {
    const f = await fixture(false);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: agent.id, status: "queued" });
    const settled = vi.fn();
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, event => {
      if (event === "settled") settled();
    });
    try {
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
      await museReceiver(db).signal(f.binding.id);
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
      expect(settled).not.toHaveBeenCalled();
      const [challenge] = await db.select().from(mailbox).where(eq(mailbox.bindingId, f.binding.id));
      await f.broker.act(f.subject, { version: 1, command: "challenge.confirm",
        nonce: String(challenge.references.nonce), requestId: randomUUID() });
      expect(settled).toHaveBeenCalledTimes(1);
      expect(await canStartNewExternalBotWork(db, agent)).toBe(true);
    } finally { unsubscribe(); }
  });

  it("does not release the stale queue on a disabled receiver check or its delayed flush", async () => {
    const f = await oauthFixture(true);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    const stale = new Date(Date.now() - 120_000);
    await db.update(bindings).set({ receiverContactAt: stale }).where(eq(bindings.id, f.binding.id));
    await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: agent.id, status: "queued" });
    await instanceSettingsService(db).updateExperimental({ enableMuse: false });
    try {
      await museReceiver(db).signal(f.binding.id, oauthResource);
      await museReceiver(db).flush();
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableMuse: true, enableNativeRunner: true });
    }
    await museReceiver(db).signal(f.binding.id, oauthResource);
    expect(await canStartNewExternalBotWork(db, agent)).toBe(true);
  });

  it("persists the first public contact with active credentials immediately and coalesces later contacts",async()=>{
    const f=await fixture(false),inspect=vi.spyOn(museIdentityModule,"inspectMuseConnectionCredential");
    try {
      expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
      const [afterFirst]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      expect(afterFirst.receiverContactAt).toBeInstanceOf(Date);
      expect(await db.select().from(museReceiverContactBuckets).where(eq(museReceiverContactBuckets.bindingId,f.binding.id)))
        .toMatchObject([expect.objectContaining({contacts:1})]);
      expect(await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))))
        .toHaveLength(1);

      inspect.mockClear();
      const announced=await museReceiver(db).signal(f.binding.id);
      expect(announced.signal?.reference).toMatch(/^sha256:[a-f0-9]{64}$/);
      await museReceiver(db).signal(f.binding.id);
      expect(inspect).toHaveBeenCalledTimes(2);
      await museReceiver(db).flush();
      const buckets=await db.select().from(museReceiverContactBuckets).where(eq(museReceiverContactBuckets.bindingId,f.binding.id));
      expect(buckets.reduce((count,bucket)=>count+bucket.contacts,0)).toBe(3);
      expect(await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))))
        .toHaveLength(1);
    }finally{inspect.mockRestore();}
  });
  it("merges an earlier buffered pending OAuth contact into the first active bucket",async()=>{
    const f=await fixture(false),inspect=vi.spyOn(museIdentityModule,"inspectMuseConnectionCredential")
      .mockResolvedValueOnce({state:"pending",refreshExpiresAt:null});
    const base = Math.floor(Date.now()/30_000)*30_000;
    vi.useFakeTimers({toFake:["Date"]});
    try {
      vi.setSystemTime(base + 1_000);
      expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
      const [pending]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      expect(pending.receiverContactAt).toBeNull();
      expect(await db.select().from(museReceiverContactBuckets).where(eq(museReceiverContactBuckets.bindingId,f.binding.id))).toEqual([]);

      vi.setSystemTime(base + 6_000);
      expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
      await museReceiver(db).flush();
      const [after]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      const [bucket]=await db.select().from(museReceiverContactBuckets).where(eq(museReceiverContactBuckets.bindingId,f.binding.id));
      expect(after.receiverContactAt).toBeInstanceOf(Date);
      expect(bucket).toMatchObject({contacts:2,incomplete:false});
      expect(bucket.firstAt.getTime()).toBeLessThanOrEqual(after.receiverContactAt!.getTime());
      expect(bucket.timestamps).toEqual([1_000,6_000].map(ms=>new Date(base+ms).toISOString()));
    }finally{inspect.mockRestore();vi.useRealTimers();}
  });
  it("retains the newest 60 receiver timestamps on overflow and still counts every contact", async () => {
    const f = await fixture(false);
    const base = Math.floor(Date.now() / 30_000) * 30_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const receiver = museReceiver(db);
      for (let i = 1; i <= 62; i++) {
        vi.setSystemTime(base + i * 100);
        await receiver.signal(f.binding.id);
      }
      await receiver.flush();
      const [bucket] = await db.select().from(museReceiverContactBuckets).where(eq(museReceiverContactBuckets.bindingId, f.binding.id));
      expect(bucket).toMatchObject({ contacts: 62, incomplete: true, firstAt: new Date(base + 100), lastAt: new Date(base + 6200) });
      expect(bucket.timestamps).toEqual(Array.from({ length: 60 }, (_, i) => new Date(base + (i + 3) * 100).toISOString()));
    } finally { vi.useRealTimers(); }
  });
  it("keeps expired public readiness quiet after an acknowledged item becomes eligible for rearm",async()=>{
    const f=await fixture();
    const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
    const [challenge]=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge")));
    await db.update(bindings).set({challengeExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
    const poll=()=>museReceiver(db).signal(f.binding.id);
    expect(await poll()).toEqual({version:1,signal:null});
    await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:challenge.id});
    await db.update(mailbox).set({signalNotifiedAt:new Date(Date.now()-60000)}).where(eq(mailbox.id,challenge.id));
    expect(await poll()).toEqual({version:1,signal:null});
    expect((await db.select().from(mailbox).where(eq(mailbox.id,challenge.id)))[0].signalAttempt).toBe(0);
  });
  it("signals only the current unread public readiness nonce with a stable reference",async()=>{
    const f=await fixture();
    const verify=async()=>{const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;return f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});};
    const firstPending=await verify();expect(await verify()).toEqual(firstPending);
    expect(await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge")))).toHaveLength(1);
    await db.update(bindings).set({challengeExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));await verify();
    const challenges=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))).orderBy(mailbox.id);
    expect(challenges).toHaveLength(2);
    const current=(await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0];
    expect(museCredentialHash(String(challenges[1].references.nonce))).toBe(current.challengeHash);
    const poll=()=>museReceiver(db).signal(f.binding.id),first=await poll();
    expect(first).toEqual({version:1,signal:{reference:"sha256:"+createHash("sha256").update(`${f.binding.id}:1:${challenges[1].sourceEventId}:1`).digest("hex")}});expect(await poll()).toEqual(first);
    const saved=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))).orderBy(mailbox.id);
    expect(saved.map(item=>item.signalAttempt)).toEqual([0,1]);
    await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:challenges[1].id});expect(await poll()).toEqual({version:1,signal:null});
    await db.update(bindings).set({challengeExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));await verify();
    const all=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))).orderBy(mailbox.id);
    expect(all).toHaveLength(3);expect(await poll()).toEqual({version:1,signal:{reference:"sha256:"+createHash("sha256").update(`${f.binding.id}:1:${all[2].sourceEventId}:1`).digest("hex")}});
  });
  it.each(["automatic","board"] as const)("audits %s readiness only on first change with the actual actor",async source=>{
    const f=await fixture(false),operatorId=source==="board"?randomUUID():undefined;
    if(operatorId){
      await db.insert(authUsers).values({id:operatorId,name:"Actual board caller",email:operatorId+"@example.test",createdAt:new Date(),updatedAt:new Date()});
      await db.insert(companyMemberships).values({companyId:f.company.id,principalType:"user",principalId:operatorId,membershipRole:"owner",status:"active"});
      await db.update(bindings).set({receiverContactAt:new Date()}).where(eq(bindings.id,f.binding.id));
    }
    const events:Array<Record<string,unknown>>=[];
    const unsubscribe=subscribeCompanyLiveEvents(f.company.id,event=>{if(event.type==="activity.logged")events.push(event.payload);});
    try {
      if(source==="automatic"){
        await museReceiver(db).signal(f.binding.id);await museReceiver(db).flush();
      } else {
        const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
        await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision},operatorId);
      }
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      const challenge=(await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))))[0]!;
      const pending=await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision},operatorId);
      expect(pending).toMatchObject({revision:state.revision,expiresAt:state.challengeExpiresAt});
      await expect(f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:2,expectedRevision:state.revision},operatorId)).rejects.toThrow("before verifying");
      const logs=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.readiness_challenge_created")));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({actorType:source==="board"?"user":"system",actorId:operatorId??"muse-runner",agentId:f.agent.id,responsibleUserId:operatorId??f.operatorId,entityType:"agent",entityId:f.agent.id,details:{bindingId:f.binding.id,generation:1,revision:state.revision,authorizingUserId:f.operatorId,expiresAt:state.challengeExpiresAt}});
      expect(events.filter(event=>event.action==="muse.readiness_challenge_created")).toHaveLength(1);
      expect((await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))))).toHaveLength(1);
      const serialized=JSON.stringify({logs,events});
      for(const secret of [f.ticket,f.credentials.accessToken,f.credentials.refreshToken,f.credentials.cleanupToken,f.credentials.detectorCleanupToken,String(challenge.references.nonce)])expect(serialized).not.toContain(secret);
    } finally {unsubscribe();}
  });
  it("audits first qualification with the actual operator and preserves idempotent reads",async()=>{
    const f=await fixture(),operatorId=randomUUID();
    await db.insert(authUsers).values({id:operatorId,name:"Qualification board caller",email:operatorId+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    await db.insert(companyMemberships).values({companyId:f.company.id,principalType:"user",principalId:operatorId,membershipRole:"owner",status:"active"});
    const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!,qualificationId=randomUUID();
    const input={companyId:f.company.id,agentId:f.agent.id,bindingId:f.binding.id,generation:1,expectedRevision:state.revision,qualificationId,expiresAt:new Date(Date.now()+24*60*60_000),operatorId};
    const events:Array<Record<string,unknown>>=[];
    const unsubscribe=subscribeCompanyLiveEvents(f.company.id,event=>{if(event.type==="activity.logged")events.push(event.payload);});
    try {
      const first=await f.broker.beginQualification(input);
      expect(await f.broker.beginQualification({...input,expiresAt:new Date(Date.now()+60_000)})).toEqual(first);
      expect(await f.broker.beginQualification({...input,expectedRevision:first.revision})).toEqual(first);
      await f.broker.readQualificationEvidence(f.company.id,f.agent.id,f.binding.id,qualificationId);
      await expect(f.broker.beginQualification({...input,companyId:randomUUID()})).rejects.toThrow("Connection changed");
      const logs=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.qualification_started")));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({actorType:"user",actorId:operatorId,agentId:f.agent.id,responsibleUserId:operatorId,entityType:"agent",entityId:f.agent.id,details:{bindingId:f.binding.id,generation:1,revision:first.revision,authorizingUserId:f.operatorId,qualificationId,startedAt:first.startedAt,expiresAt:first.expiresAt}});
      expect(events.filter(event=>event.action==="muse.qualification_started")).toHaveLength(1);
      const serialized=JSON.stringify({logs,events});
      for(const secret of [f.ticket,f.credentials.accessToken,f.credentials.refreshToken,f.credentials.cleanupToken,f.credentials.detectorCleanupToken])expect(serialized).not.toContain(secret);
    } finally {unsubscribe();}
  });
  it("retains a mailbox batch until its prior durable cursor is acknowledged",async()=>{
    const f=await fixture();await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:1,kind:"follow_up",sourceEventId:randomUUID(),references:{}});
    const batch=await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:0}) as {nextCursor:number};
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].workerCursor).toBe(0);
    await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:batch.nextCursor});
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].workerCursor).toBe(batch.nextCursor);
  });
  it("filters current idle task visibility even with global privacy disabled",async()=>{
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE","off");const f=await fixture();
    const other=randomUUID();await db.insert(authUsers).values({id:other,name:"other",email:other+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    const [issue]=await db.insert(issues).values({companyId:f.company.id,title:"secret",visibility:"private",responsibleUserId:other,assigneeAgentId:f.agent.id}).returning();
    expect((await f.broker.inspect(f.subject,{version:1,query:"task.list"}) as {tasks:unknown[]}).tasks).toEqual([]);
    await db.insert(issueAccessGrants).values({issueId:issue.id,subjectType:"user",subjectId:f.operatorId,source:"explicit"});
    expect((await f.broker.inspect(f.subject,{version:1,query:"task.list"}) as {tasks:unknown[]}).tasks).toHaveLength(1);
    await db.update(companyMemberships).set({status:"inactive"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    await expect(f.broker.inspect(f.subject,{version:1,query:"task.read",issueId:issue.id})).rejects.toThrow();vi.unstubAllEnvs();
  });
  async function idleReadFixture() {
    const f=await oauthFixture(true);
    const [allowedProject,outsideProject]=await db.insert(projects).values([
      {companyId:f.company.id,name:"Allowed project"},{companyId:f.company.id,name:"Outside project"},
    ]).returning();
    await db.update(agents).set({permissions:{trustPreset:"low_trust_review",authorizationPolicy:{trustBoundary:{mode:"low_trust_review",companyId:f.company.id,projectIds:[allowedProject.id]}}}}).where(eq(agents.id,f.agent.id));
    const [allowed,outside]=await db.insert(issues).values([
      {companyId:f.company.id,projectId:allowedProject.id,title:"idle-scope allowed",description:"allowed task content"},
      {companyId:f.company.id,projectId:outsideProject.id,title:"idle-scope forbidden",description:"outside task content"},
    ]).returning();
    for(const issue of [allowed,outside]) {
      await db.insert(issueComments).values({companyId:f.company.id,issueId:issue.id,authorType:"user",authorUserId:f.operatorId,body:issue.title+" history"});
      const [document]=await db.insert(documents).values({companyId:f.company.id,title:issue.title,latestBody:issue.title+" document"}).returning();
      await db.insert(issueDocuments).values({companyId:f.company.id,issueId:issue.id,documentId:document.id,key:"plan"});
    }
    return {...f,allowedProject,outsideProject,allowed,outside};
  }
  it.each(["task.read","task.history","task.document.read"] as const)("enforces ordinary low-trust authorization for idle %s",async(query)=>{
    const f=await idleReadFixture();
    const request=(issueId:string)=>query==="task.document.read"?{version:1 as const,query,issueId,key:"plan"}:{version:1 as const,query,issueId};
    await expect(f.broker.inspect(f.subject,request(f.outside.id))).rejects.toThrow("unavailable");
    expect(JSON.stringify(await f.broker.inspect(f.subject,request(f.allowed.id)))).toContain("idle-scope allowed");
    await db.update(agents).set({permissions:{trustPreset:"low_trust_review",authorizationPolicy:{trustBoundary:{mode:"low_trust_review",companyId:f.company.id,projectIds:[f.outsideProject.id]}}}}).where(eq(agents.id,f.agent.id));
    await expect(f.broker.inspect(f.subject,request(f.allowed.id))).rejects.toThrow("unavailable");
    expect(JSON.stringify(await f.broker.inspect(f.subject,request(f.outside.id)))).toContain("idle-scope forbidden");
  });
  it.each(["task.list","task.search"] as const)("filters idle %s with ordinary authorization without exposing restricted cursors",async(query)=>{
    const f=await idleReadFixture();
    const request=query==="task.search"?{version:1 as const,query,text:"idle-scope"}:{version:1 as const,query};
    const page=await f.broker.inspect(f.subject,request) as {tasks:Array<{id:string;title:string}>,nextCursor:string|null};
    expect(page.tasks.map(task=>task.id)).toEqual([f.allowed.id]);expect(page.nextCursor).toBe(f.allowed.id);
    expect(JSON.stringify(page)).not.toContain(f.outside.id);expect(JSON.stringify(page)).not.toContain(f.outside.title);
  });
  it.each(["task.list","task.search"] as const)("fills bounded authorized pages after rejected idle %s candidates",async(query)=>{
    const f=await idleReadFixture();await db.delete(issues).where(eq(issues.companyId,f.company.id));
    const ids=(prefix:string,length:number)=>Array.from({length},()=>`${prefix}-${randomBytes(2).toString("hex")}-4${randomBytes(2).toString("hex").slice(1)}-8${randomBytes(2).toString("hex").slice(1)}-${randomBytes(6).toString("hex")}`).sort();
    const denied=[...ids("00000000",51),...ids("e8000000",1)],allowed=[...ids("e0000000",1),...ids("f0000000",50)];
    await db.insert(issues).values([...denied.map(id=>({id,companyId:f.company.id,projectId:f.outsideProject.id,title:"pagination-forbidden"})),...allowed.map(id=>({id,companyId:f.company.id,projectId:f.allowedProject.id,title:"pagination-allowed"}))]);
    const input=query==="task.search"?{version:1 as const,query,text:"pagination"}:{version:1 as const,query};
    const first=await f.broker.inspect(f.subject,input) as {tasks:Array<{id:string}>,nextCursor:string};
    expect(first.tasks.map(task=>task.id)).toEqual(allowed.slice(0,50));expect(first.nextCursor).toBe(allowed[49]);
    const last=await f.broker.inspect(f.subject,{...input,after:first.nextCursor}) as {tasks:Array<{id:string}>,nextCursor:string};
    expect(last.tasks.map(task=>task.id)).toEqual(allowed.slice(50));expect(last.nextCursor).toBe(allowed[50]);
    expect((await f.broker.inspect(f.subject,{...input,after:last.nextCursor}) as {tasks:unknown[]}).tasks).toEqual([]);

    const app=transport();
    const limitedPage=async(after?:string)=>(await request(app).post("/api/muse/v1/queries")
      .set("Authorization",`Bearer ${f.tokens!.access_token}`).send({...input,limit:1,...(after?{after}:{})}).expect(200)).body;
    const limitedFirst=await limitedPage(),limitedSecond=await limitedPage(limitedFirst.nextCursor);
    expect(limitedFirst).toMatchObject({tasks:[{id:allowed[0]}],nextCursor:allowed[0]});
    expect(limitedSecond).toMatchObject({tasks:[{id:allowed[1]}],nextCursor:allowed[1]});
    expect(await limitedPage(last.nextCursor)).toEqual({tasks:[],nextCursor:null});
    expect(JSON.stringify([first,last,limitedFirst,limitedSecond])).not.toContain("pagination-forbidden");
    for(const id of denied)expect(JSON.stringify([first,last,limitedFirst,limitedSecond])).not.toContain(id);
  });
  it.each(["task.list","task.search"] as const)("fails closed at the authorized scan limit for idle %s and accepts narrower search",async(query)=>{
    const f=await idleReadFixture();await db.delete(issues).where(eq(issues.companyId,f.company.id));
    const denied=Array.from({length:201},()=>`00000000-${randomBytes(2).toString("hex")}-4${randomBytes(2).toString("hex").slice(1)}-8${randomBytes(2).toString("hex").slice(1)}-${randomBytes(6).toString("hex")}`);
    const allowedId=`f0000000-${randomBytes(2).toString("hex")}-4${randomBytes(2).toString("hex").slice(1)}-8${randomBytes(2).toString("hex").slice(1)}-${randomBytes(6).toString("hex")}`;
    await db.insert(issues).values([...denied.map(id=>({id,companyId:f.company.id,projectId:f.outsideProject.id,title:"bounded-collection forbidden"})),{id:allowedId,companyId:f.company.id,projectId:f.allowedProject.id,title:"bounded-collection narrow-match"}]);
    const request=query==="task.search"?{version:1 as const,query,text:"bounded-collection",limit:1}:{version:1 as const,query,limit:1};
    await expect(f.broker.inspect(f.subject,request)).rejects.toMatchObject({status:422,message:"Task collection exceeds its read limit. Use task.search with a narrower query."});
    const narrow=await f.broker.inspect(f.subject,{version:1,query:"task.search",text:"narrow-match"}) as {tasks:Array<{id:string}>,nextCursor:string};
    expect(narrow.tasks.map(task=>task.id)).toEqual([allowedId]);expect(narrow.nextCursor).toBe(allowedId);
  },30000);
  if (process.env.PAPERCLIP_MUSE_PICKUP_BENCHMARK === "1") {
    it("compares warm OAuth mailbox pickup with separate offer reads", async () => {
      const oauth = await oauthFixture(true), f = await active(oauth), app = transport();
      try {
        const [row] = await db.select().from(mailbox).where(eq(mailbox.assignmentId, f.assignment.id));
        const query = async (body: Record<string, unknown>) => (await request(app).post("/api/muse/v1/queries")
          .set("Authorization", "Bearer " + oauth.tokens!.access_token).send({version: 1, ...body}).expect(200)).body;
        const mailboxQuery = {query: "mailbox", after: row.id - 1};
        const separate = async () => {
          const page = await query(mailboxQuery);
          const offer = await query({query: "assignment.read", assignmentId: page.items[0].references.assignmentId});
          return {...page, offer};
        };
        const inline = () => query({...mailboxQuery, includeOffer: true});
        const expected = await separate();
        expect(expected.offer).toMatchObject({status: "offered", assignmentId: f.assignment.id});
        expect(await inline()).toEqual(expected);
        const samples = {separate: [] as number[], inline: [] as number[]};
        const measure = async (method: keyof typeof samples) => {
          const start = performance.now();
          const result = await (method === "inline" ? inline() : separate());
          samples[method].push(performance.now() - start);
          expect(result).toEqual(expected);
        };
        for (let i = 0; i < 30; i++) {
          await measure(i % 2 ? "inline" : "separate");
          await measure(i % 2 ? "separate" : "inline");
        }
        expect(f.sent).toHaveLength(0);
        const summarize = (values: number[]) => {
          const sorted = values.slice().sort((a,b) => a-b);
          const ms = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
          return {n: sorted.length, p50Ms: ms(0.5), p95Ms: ms(0.95), maxMs: ms(1)};
        };
        console.log("Muse warm loopback OAuth reads", JSON.stringify({
          separate: summarize(samples.separate), inline: summarize(samples.inline),
        }));
      } finally { await f.detach(); }
    }, 60_000);
  }

  it("serves an idle Muse check without borrowing another connection while holding the binding lock", async () => {
    const f = await oauthFixture(true);
    const url = externalDatabaseUrl ?? temporary!.connectionString;
    const client = createDb(url, { maxConnections: 1 });
    const meter = meterDatabaseStatements(client, url);
    try {
      meter.startLog();
      expect(await museReceiver(client).signal(f.binding.id, oauthResource)).toEqual({ version: 1, signal: null });
      const statements = meter.stopLog();
      expect(statements.filter(s => !s.inTransaction && /^select/i.test(s.sql)).length).toBe(0);
      expect(meter.read().statements).toBeLessThanOrEqual(7);
    } finally {
      meter.uninstall();
      await museReceiver(client).stop();
      await client.$client.end({ timeout: 2 });
    }
  });

  it("checks both active memberships and current Muse agent authority in one database read", async () => {
    const f = await oauthFixture(true);
    const check = () => museIdentityModule.assertMuseCurrentAuthority(db, f.binding);
    const url = externalDatabaseUrl ?? temporary!.connectionString;
    const client = createDb(url);
    const meter = meterDatabaseStatements(client, url);
    try {
      expect(await museIdentityModule.assertMuseCurrentAuthority(client, f.binding)).toMatchObject({ status: f.agent.status });
      expect(meter.read()).toMatchObject({ statements: 1, waits: 1 });
    } finally {
      meter.uninstall();
      await client.$client.end({ timeout: 2 });
    }
    for (const [kind, id] of [["user", f.operatorId], ["agent", f.agent.id]]) {
      const where = and(eq(companyMemberships.companyId, f.company.id),
        eq(companyMemberships.principalType, kind), eq(companyMemberships.principalId, id));
      await db.update(companyMemberships).set({ status: "inactive" }).where(where);
      await expect(check()).rejects.toMatchObject({ status: 403 });
      await db.update(companyMemberships).set({ status: "active" }).where(where);
      await expect(check()).resolves.toMatchObject({ status: f.agent.status });
    }
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
      eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, f.operatorId)));
    await expect(check()).rejects.toMatchObject({ status: 403 });
  });

  it("distinguishes a missing Muse operation from an uncertain receipt only for the authorized assignment", async () => {
    const oauth = await oauthFixture(true);
    const f = await active(oauth);
    try {
      const app = transport();
      const requestId = randomUUID();
      const read = (assignmentId: string) => request(app).post("/api/muse/v1/queries")
        .set("Authorization", "Bearer " + oauth.tokens!.access_token)
        .send({ version: 1, query: "operation.receipt", assignmentId, requestId });
      const missing = await read(f.assignment.id).expect(409);
      expect(missing.body.code).toBe("muse_operation_not_found");
      const denied = await read(randomUUID()).expect(403);
      expect(denied.body.code).not.toBe("muse_operation_not_found");
      await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId, digest: "uncertain", command: { action: "accept" }, status: "unknown" });
      const uncertain = await read(f.assignment.id).expect(200);
      expect(uncertain.body).toMatchObject({ status: "unknown", requestId });
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it("includes a single authorized offer on pickup without accepting it or acknowledging the batch", async () => {
    const oauth=await oauthFixture(true),f=await active(oauth),app=transport();
    try {
      const [row]=await db.select().from(mailbox).where(eq(mailbox.assignmentId,f.assignment.id));
      const read=(query:Record<string,unknown>)=>request(app).post("/api/muse/v1/queries")
        .set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,...query}).expect(200);
      const page={query:"mailbox",after:row.id-1},pickup=()=>read({...page,includeOffer:true});
      const legacy=await read(page);
      expect(legacy.body).not.toHaveProperty("offer");
      const standalone=await read({query:"assignment.read",assignmentId:f.assignment.id});
      expect(standalone.body).toMatchObject({status:"offered",binding:{runId:f.runId}});
      expect(standalone.body.instructions.split("\n\n")[0]).toContain("send the dedicated request_user_input command");
      expect(standalone.body.instructions).toContain("apply the answer and save the continuation, then run consume-input");
      for(let attempt=0;attempt<2;attempt++){
        expect((await pickup()).body).toEqual({...legacy.body,offer:standalone.body});
      }
      expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].workerCursor).toBe(page.after);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toMatchObject({status:"offered",claimedAt:null});
      expect(f.sent).toHaveLength(0);
      await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,
        assignmentId:f.assignment.id,kind:"follow_up",sourceEventId:randomUUID(),references:{assignmentId:f.assignment.id,commentId:randomUUID()}});
      const mixed=(await pickup()).body;
      expect(mixed.items).toHaveLength(2);
      expect(mixed).not.toHaveProperty("offer");
      expect((await read({...page,after:mixed.nextCursor,includeOffer:true})).body).toMatchObject({items:[]});
    } finally {await f.detach();}
  });

  it("inlines the next Muse offer past a previous committed completion proposal", async () => {
    const oauth = await oauthFixture(true);
    const first = await active(oauth);
    await first.detach();
    const report = { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Prior reply",
      completionClaim: { contractRevision: "1", objectiveSatisfied: true, criteria: [], remainingWork: [] },
      evidence: [], verification: [], attentionRequests: [], artifacts: [] };
    const proposal = { status: "completed", isError: false, result: { completionReport: report } };
    const detachFirst = await first.port.attach(async command => {
      const outcome = command.action === "tool" ? proposal : { status: command.action === "accept" ? "accepted" : "completed" };
      await first.port.settle({ sourceEventId: `settle_${command.requestId}`, payload: { binding: first.ref, requestId: command.requestId, outcome } });
    }, undefined, true);
    let second: Awaited<ReturnType<typeof active>> | undefined;
    try {
      const [priorOffer] = await db.select().from(mailbox).where(eq(mailbox.assignmentId, first.assignment.id));
      const query = (includeOffer?: true) => first.broker.inspect(oauth.subject,
        { version: 1, query: "mailbox", after: priorOffer.id, includeOffer });
      const command = { version: 1 as const, assignmentId: first.assignment.id };
      expect(await first.broker.act(oauth.subject, { ...command, command: "accept", requestId: randomUUID() })).toMatchObject({ status: "accepted" });
      expect(await query()).toMatchObject({ items: [], nextCursor: priorOffer.id });
      const requestId = randomUUID();
      expect(await first.broker.act(oauth.subject, { ...command, command: "tool", requestId,
        name: "paperclip_finish", arguments: report })).toEqual(proposal);
      expect(await first.broker.act(oauth.subject, { ...command, command: "finish", requestId: randomUUID(), result: report })).toMatchObject({ status: "completed" });
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, first.runId));
      second = await active(oauth);
      const [nextOffer] = await db.select().from(mailbox).where(eq(mailbox.assignmentId, second.assignment.id));
      const ordinary = await query();
      expect(ordinary).toMatchObject({ nextCursor: nextOffer.id, items: [
        { kind: "operation_result", references: { requestId } }, { id: nextOffer.id, kind: "assignment" },
      ] });
      expect(await query(true)).toEqual(ordinary);
      await db.update(nativeRunFinalizations).set({ phase: "committed" }).where(eq(nativeRunFinalizations.runId, first.runId));

      const previousItem = and(eq(mailbox.assignmentId, first.assignment.id), eq(mailbox.kind, "operation_result"));
      const [receipt] = await db.select().from(mailbox).where(previousItem);
      await db.update(mailbox).set({ kind: "follow_up" }).where(eq(mailbox.id, receipt.id));
      expect(await query(true)).toMatchObject({ items: [{ kind: "follow_up" }, { id: nextOffer.id }] });
      await db.update(mailbox).set({ kind: "operation_result", references: { ...receipt.references, requestId: "invalid" } })
        .where(eq(mailbox.id, receipt.id));
      expect(await query(true)).not.toHaveProperty("offer");
      await db.update(mailbox).set({ references: receipt.references }).where(eq(mailbox.id, receipt.id));

      const proposalRow = and(eq(operations.assignmentId, first.assignment.id), eq(operations.requestId, requestId));
      await db.update(operations).set({ outcome: { ...proposal, result: {
        completionReport: { ...report, summary: "Superseded proposal" },
      } } }).where(proposalRow);
      expect(await query(true)).toEqual(ordinary);
      await db.update(operations).set({ outcome: proposal }).where(proposalRow);
      expect(await query(true)).toMatchObject({ nextCursor: nextOffer.id,
        items: [{ id: nextOffer.id, kind: "assignment" }], offer: { assignmentId: second.assignment.id, status: "offered" } });
      expect(await query()).toEqual(ordinary);
      expect((await db.select().from(bindings).where(eq(bindings.id, first.binding.id)))[0].workerCursor).toBe(priorOffer.id);
      expect(second.sent).toHaveLength(0);
      expect(await first.broker.inspect(oauth.subject, { version: 1, query: "operation.receipt", assignmentId: first.assignment.id, requestId })).toEqual(proposal);

      const [correction] = await db.insert(mailbox).values({ companyId: first.company.id, bindingId: first.binding.id,
        bindingGeneration: first.binding.generation, assignmentId: second.assignment.id, kind: "follow_up",
        sourceEventId: randomUUID(), references: { commentId: randomUUID() } }).returning();
      const mixed = await query(true);
      expect(mixed).not.toHaveProperty("offer");
      expect(mixed).toMatchObject({ nextCursor: correction.id, items: [
        { kind: "operation_result" }, { id: nextOffer.id, kind: "assignment" }, { id: correction.id, kind: "follow_up" },
      ] });
    } finally { await second?.detach(); await detachFirst(); }
  });

  it("measures Muse handoff stages only when tracing is enabled, without leaking content or counting duplicate polls", async () => {
    const f=await active();
    const original = trace.getTracer.bind(trace);
    const tracer = original("paperclip.muse");
    const getTracer = vi.spyOn(trace, "getTracer").mockImplementation((name, ...args) =>
      name === "paperclip.muse" ? tracer : original(name, ...args));
    const spans = vi.spyOn(tracer, "startSpan");
    try {
      const query = {version:1, query:"mailbox", after:0, includeOffer:true} as const;
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
      await f.broker.inspect(f.subject,query);
      expect(spans).not.toHaveBeenCalled();
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.invalid");
      const signal = () => museReceiver(db).signal(f.binding.id);
      await signal();
      await signal();
      await f.broker.inspect(f.subject,query);
      await f.broker.inspect(f.subject,{version:1,query:"assignment.read",assignmentId:f.assignment.id});
      expect(spans.mock.calls.map(([name])=>name)).toEqual([
        "muse.handoff.signal","muse.handoff.mailbox","muse.handoff.inline","muse.handoff.read",
      ]);
      for(const [name,options] of spans.mock.calls) {
        expect(options?.attributes).toEqual({
          "paperclip.task.run.run_id":createHash("sha256").update(f.runId).digest("hex").slice(0,12),
          "paperclip.muse.offer_age_ms":expect.any(Number),
          ...(name === "muse.handoff.read" ? {} : {"paperclip.muse.signal_attempt":1}),
        });
      }
      spans.mockClear();
      const accept = { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() } as const;
      expect(await f.broker.act(f.subject, accept)).toMatchObject({ status: "accepted" });
      await f.broker.act(f.subject, accept);
      await f.port.settle({ sourceEventId: "settle_" + accept.requestId,
        payload: { binding: f.ref, requestId: accept.requestId, outcome: { status: "accepted" } } });
      expect(spans.mock.calls.map(([name]) => name)).toEqual(["muse.handoff.claim", "muse.handoff.accepted"]);
      spans.mockImplementation(() => {throw new Error("Broken exporter");});
      expect(await f.broker.act(f.subject, { version: 1, command: "finish", assignmentId: f.assignment.id,
        requestId: randomUUID(), result: {} })).toMatchObject({ status: "completed" });
      expect(spans.mock.calls.at(-1)?.[0]).toBe("muse.handoff.result");
    } finally {
      spans.mockRestore();
      getTracer.mockRestore();
      vi.unstubAllEnvs();
      await f.detach();
    }
  });

  it("keeps pickup reference-only for stale, mismatched, unauthorized and stopped assignments", async () => {
    const f=await active();
    try {
      const [row]=await db.select().from(mailbox).where(eq(mailbox.assignmentId,f.assignment.id));
      const query={version:1,query:"mailbox",after:row.id-1,includeOffer:true} as const;
      const pickup=()=>f.broker.inspect(f.subject,query);
      expect(await pickup()).toHaveProperty("offer");
      for(const mismatch of [{runId:randomUUID()},{revision:f.assignment.revision+1},{assignmentId:randomUUID()}]){
        await db.update(mailbox).set({references:{...row.references,...mismatch}}).where(eq(mailbox.id,row.id));
        expect(await pickup()).not.toHaveProperty("offer");
      }
      await db.update(mailbox).set({references:row.references}).where(eq(mailbox.id,row.id));
      await db.update(issues).set({checkoutRunId:null,executionRunId:null}).where(eq(issues.id,f.issue.id));
      expect(await pickup()).not.toHaveProperty("offer");
      await db.update(issues).set({checkoutRunId:f.runId,executionRunId:f.runId}).where(eq(issues.id,f.issue.id));
      await db.update(agents).set({status:"paused"}).where(eq(agents.id,f.agent.id));
      expect(await pickup()).not.toHaveProperty("offer");
      await db.update(agents).set({status:f.agent.status}).where(eq(agents.id,f.agent.id));
      expect(await pickup()).toHaveProperty("offer");
      for(const changes of [{acceptBy:new Date(0)},{acceptBy:f.assignment.acceptBy,status:"claimed",claimedAt:new Date()},{status:"fenced",claimedAt:null}] as const){
        await db.update(assignments).set(changes).where(eq(assignments.id,f.assignment.id));
        expect(await pickup()).not.toHaveProperty("offer");
      }
    } finally {await f.detach();}
  });

  it("identifies only a single current pairing operator message for a same-chat Muse reply", async () => {
    const f = await active(await oauthFixture(true));
    try {
      const read = () => f.broker.inspect(f.subject, { version: 1, query: "assignment.read", assignmentId: f.assignment.id });
      const messageBody = "Reply with just reçu ✓";
      const { text: guide, reference } = renderAgentChatDirective(f.company.issuePrefix);
      expect(reference).toBeTruthy();
      const text = `Chat mode directive:\n${guide}\nCurrent composer mode: standard.\n${messageBody}`;
      const original = { ...f.assignment.projection, instructions: "Scoped Runner instructions", text, chatGuideSha256: "forged" };
      await db.update(assignments).set({ projection: original }).where(eq(assignments.id, f.assignment.id));
      const task = await read();
      expect(task).not.toHaveProperty("directChatReply");
      expect(task.instructions).toContain("follow_up");
      expect(task.instructions).toContain("get_task_history");
      await db.update(issues).set({ conversationAgentId: f.agent.id, conversationUserId: f.operatorId,
        conversationState: "active", conversationSessionGeneration: 1 }).where(eq(issues.id, f.issue.id));
      const [message] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "user", authorUserId: f.operatorId, body: messageBody, conversationSessionGeneration: 1 }).returning();
      const context = { conversationMode: true, conversationSessionGeneration: 1,
        wakeCommentId: message.id, wakeCommentIds: [message.id] };
      await db.update(heartbeatRuns).set({ invocationSource: "on_demand", contextSnapshot: context })
        .where(eq(heartbeatRuns.id, f.runId));
      const directOffer = await read();
      expect(directOffer.instructions).not.toContain("send the dedicated request_user_input command");
      expect(directOffer).toMatchObject({
        directChatReply: { sender: "pairing_operator", destination: "same_paperclip_chat" },
        assignmentId: f.assignment.id, status: "offered", text,
        chatGuideSha256: createHash("sha256").update(reference).digest("hex"),
        chatGuideReferenceBytes: Buffer.byteLength(reference, "utf8"),
        instructions: expect.stringContaining(original.instructions),
      });
      await db.update(issueComments).set({ authorUserId: randomUUID() }).where(eq(issueComments.id, message.id));
      expect(await read()).not.toHaveProperty("chatGuideSha256");
      expect(await read()).not.toHaveProperty("directChatReply");
      await db.update(issueComments).set({ authorUserId: f.operatorId, conversationSessionGeneration: 0 })
        .where(eq(issueComments.id, message.id));
      expect(await read()).not.toHaveProperty("directChatReply");
      await db.update(issueComments).set({ conversationSessionGeneration: 1 }).where(eq(issueComments.id, message.id));
      await db.update(heartbeatRuns).set({ contextSnapshot: { ...context, wakeCommentIds: [message.id, randomUUID()] } })
        .where(eq(heartbeatRuns.id, f.runId));
      expect(await read()).not.toHaveProperty("directChatReply");
      const [saved] = await db.select().from(assignments).where(eq(assignments.id, f.assignment.id));
      expect(saved.projection).toEqual(original);

      await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, f.runId));
      const offer = offerControls(f);
      await offer.identify();
      expect((await offer.read()).instructions).toContain("accept this offer");
      expect(await offer.read()).toMatchObject({ status: "already_presented", assignmentId: f.assignment.id,
        revision: f.assignment.revision, instructions: expect.stringContaining("recoverRevision") });
      const recovered = await offer.recover();
      expect(recovered).toMatchObject({ status: "already_presented", original: { text, instructions: original.instructions } });
      for (const key of ["directChatReply", "chatGuideSha256", "chatGuideReferenceBytes"]) {
        expect(recovered.original).not.toHaveProperty(key);
      }
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });
  it("uses only the current server-derived human-directed run context for native assignment reads",async()=>{
    const f=await active(await oauthFixture(true));try {
      const [project]=await db.insert(projects).values({companyId:f.company.id,name:"Unrelated allowed project"}).returning();
      await db.update(agents).set({permissions:{trustPreset:"low_trust_review",authorizationPolicy:{trustBoundary:{mode:"low_trust_review",companyId:f.company.id,projectIds:[project.id]}}}}).where(eq(agents.id,f.agent.id));
      await db.update(issues).set({visibility:"private"}).where(eq(issues.id,f.issue.id));
      await db.update(heartbeatRuns).set({contextSnapshot:{issueId:f.issue.id}}).where(eq(heartbeatRuns.id,f.runId));
      const [wake]=await db.insert(agentWakeupRequests).values({companyId:f.company.id,agentId:f.agent.id,runId:f.runId,source:"assignment",status:"claimed",requestedByActorType:"user",requestedByActorId:f.operatorId,payload:{issueId:f.issue.id,_paperclipWakeContext:{source:"issue.update"}}}).returning();
      const idleRequest={version:1 as const,query:"task.read" as const,issueId:f.issue.id,runId:f.runId};
      await expect(f.broker.inspect(f.subject,idleRequest)).rejects.toThrow("unavailable");
      expect(await f.broker.inspect(f.subject,{version:1,query:"assignment.read",assignmentId:f.assignment.id})).toMatchObject({assignmentId:f.assignment.id,status:"offered"});
      await db.update(agentWakeupRequests).set({status:"cancelled"}).where(eq(agentWakeupRequests.id,wake.id));
      await expect(f.broker.inspect(f.subject,{version:1,query:"assignment.read",assignmentId:f.assignment.id})).rejects.toThrow("unavailable");
    }finally{await f.detach();}
  });
  it("rechecks current authorizer grants for every idle task read surface",async()=>{
    const f=await idleReadFixture(),other=randomUUID();
    await db.insert(authUsers).values({id:other,name:"Other author",email:other+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    await db.update(issues).set({visibility:"private",responsibleUserId:other,assigneeAgentId:f.agent.id}).where(eq(issues.id,f.allowed.id));
    const reads=[{version:1 as const,query:"task.read" as const,issueId:f.allowed.id},{version:1 as const,query:"task.history" as const,issueId:f.allowed.id},{version:1 as const,query:"task.document.read" as const,issueId:f.allowed.id,key:"plan"}];
    for(const request of reads)await expect(f.broker.inspect(f.subject,request)).rejects.toThrow();
    const [grant]=await db.insert(issueAccessGrants).values({issueId:f.allowed.id,subjectType:"user",subjectId:f.operatorId,source:"explicit"}).returning();
    for(const request of reads)expect(JSON.stringify(await f.broker.inspect(f.subject,request))).toContain("idle-scope allowed");
    await db.delete(issueAccessGrants).where(eq(issueAccessGrants.id,grant.id));
    for(const request of reads)await expect(f.broker.inspect(f.subject,request)).rejects.toThrow();
    expect((await f.broker.inspect(f.subject,{version:1,query:"task.list"}) as {tasks:unknown[]}).tasks).toEqual([]);
  });
  it("keeps the OAuth idle task read within its database wait budget", async () => {
    const f = await oauthFixture(true);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Proactive Muse read" }).returning();
    const url = externalDatabaseUrl ?? temporary!.connectionString;
    const client = createDb(url);
    const meter = meterDatabaseStatements(client, url);
    try {
      const app = express();
      app.use(museTransportRoutes(client, oauthOrigin), errorHandler);
      const read = () => request(app).post("/api/muse/v1/queries")
        .set("Authorization", `Bearer ${f.tokens!.access_token}`)
        .send({ version: 1, query: "task.read", issueId: issue.id }).expect(200);
      expect((await read()).body.task).toMatchObject({ id: issue.id, title: issue.title });
      const before = meter.read();
      const response = await read();
      const after = meter.read();
      expect(response.body.task).toMatchObject({ id: issue.id, title: issue.title });
      const counts = { statements: after.statements - before.statements, waits: after.waits - before.waits };
      if (process.env.PAPERCLIP_MUSE_REVERSE_READ_BENCHMARK === "1") {
        const samples: number[] = [];
        for (let wave = 0; wave < 10; wave++) {
          const started = performance.now();
          await Promise.all(Array.from({ length: 3 }, async () => {
            const response = await read();
            samples.push(performance.now() - started);
            expect(response.body.task.id).toBe(issue.id);
          }));
        }
        samples.sort((a, b) => a - b);
        const percentile = (p: number) => Number(samples[Math.ceil(p * samples.length) - 1].toFixed(2));
        console.log("Muse warm loopback OAuth task.read", { ...counts, n: samples.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: percentile(1) });
      }
      expect(counts.statements).toBeGreaterThan(0);
      expect(counts.statements).toBeLessThanOrEqual(22);
      expect(counts.waits).toBeGreaterThan(0);
      expect(counts.waits).toBeLessThanOrEqual(21);
    } finally {
      meter.uninstall();
      await client.$client.end({ timeout: 2 });
    }
  });
  it("keeps a private Muse chat out of ordinary questions, direct changes and work requests", async () => {
    const f = await fixture();
    const [chat] = await db.insert(issues).values({
      companyId: f.company.id, title: "Private conversation", status: "todo",
      assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId, conversationAgentId: f.agent.id,
      conversationUserId: f.operatorId, conversationState: "active", conversationSessionGeneration: 1,
    }).returning();
    await expect(f.broker.inspect(f.subject, { version: 1, query: "task.search", text: "Private conversation" }))
      .resolves.toMatchObject({ tasks: [] });
    await expect(f.broker.inspect(f.subject, { version: 1, query: "task.read", issueId: chat.id })).rejects.toMatchObject({ status: 404 });
    await expect(f.broker.act(f.subject, { version: 1, command: "task.comment", requestId: randomUUID(), issueId: chat.id, body: "No" }))
      .rejects.toMatchObject({ status: 404 });
    await expect(f.broker.act(f.subject, { version: 1, command: "work.request", requestId: randomUUID(), issueId: chat.id }))
      .rejects.toMatchObject({ status: 404 });
    expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
  });
  it.each(["explicit project", "inherited project", "task update", "task comment"] as const)(
    "denies a direct Muse task change before saving when the project budget is exhausted (%s)", async kind => {
      const f = await fixture();
      await db.update(bindings).set({ clientVersion: MUSE_TASK_ACCESS_CLIENT_VERSION }).where(eq(bindings.id, f.binding.id));
      const [project] = await db.insert(projects).values({ companyId: f.company.id, name: "Capped" }).returning();
      const [task] = await db.insert(issues).values({ companyId: f.company.id, projectId: project.id,
        title: "Existing task", status: "todo", responsibleUserId: f.operatorId }).returning();
      await db.insert(budgetPolicies).values({ companyId: f.company.id, scopeType: "project", scopeId: project.id,
        windowKind: "lifetime", amount: 1 });
      await db.insert(costEvents).values({ companyId: f.company.id, agentId: f.agent.id, projectId: project.id,
        issueId: task.id, provider: "test", model: "test", costCents: 5, occurredAt: new Date() });
      const changes = {
        "explicit project": { command: "task.create", title: "Blocked creation", projectId: project.id },
        "inherited project": { command: "task.create", title: "Blocked child", parentId: task.id },
        "task update": { command: "task.update", issueId: task.id, title: "Blocked edit" },
        "task comment": { command: "task.comment", issueId: task.id, body: "Blocked comment" },
      } as const;
      await expect(f.broker.act(f.subject, { version: 1, requestId: randomUUID(), ...changes[kind] }))
        .rejects.toMatchObject({ status: 403, message: "Check the Muse agent's budget in Paperclip before retrying." });
      expect(await db.select({ id: issues.id, title: issues.title }).from(issues).where(eq(issues.companyId, f.company.id)))
        .toEqual([{ id: task.id, title: task.title }]);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, task.id))).toHaveLength(0);
      expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id))).toHaveLength(0);
    },
  );
  it("attributes direct Muse changes to the operator even when a different person owns the task", async () => {
    const f = await fixture();
    const taskOwner = randomUUID();
    await db.insert(authUsers).values({ id: taskOwner, name: "Task owner", email: `${taskOwner}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.update(bindings).set({ clientVersion: MUSE_TASK_ACCESS_CLIENT_VERSION }).where(eq(bindings.id, f.binding.id));
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Someone else's task", status: "todo",
      createdByUserId: taskOwner, responsibleUserId: taskOwner }).returning();
    const update = await f.broker.act(f.subject, { version: 1, command: "task.update", requestId: randomUUID(),
      issueId: task.id, title: "Revised task" });
    const comment = await f.broker.act(f.subject, { version: 1, command: "task.comment", requestId: randomUUID(),
      issueId: task.id, body: "A direct comment" });
    expect(update).toMatchObject({ status: "updated", issueId: task.id });
    expect(comment).toMatchObject({ status: "commented", issueId: task.id });
    const activity = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.entityId, task.id), sql`${activityLog.action} in ('muse.task.update', 'muse.task.comment')`));
    expect(activity).toHaveLength(2);
    for (const entry of activity) expect(entry).toMatchObject({ actorType: "agent", actorId: f.agent.id,
      agentId: f.agent.id, responsibleUserId: f.operatorId });
    const [savedComment] = await db.select().from(issueComments).where(eq(issueComments.id, String(comment.commentId)));
    expect(savedComment).toMatchObject({ authorAgentId: f.agent.id, onBehalfOfUserId: f.operatorId });
  });
  it("uses current Muse task facts and a company link without starting managed work", async () => {
    const f = await idleReadFixture();
    const query = { version: 1, query: "task.read", issueId: f.allowed.id } as const;
    await f.broker.inspect(f.subject, query);
    await db.update(issues).set({ title: "Changed after pairing" }).where(eq(issues.id, f.allowed.id));
    const url = `https://paperclip.example/${f.company.issuePrefix}/issues/${f.allowed.identifier ?? f.allowed.id}`;
    await expect(f.broker.inspect(f.subject, query)).resolves.toMatchObject({ task: { title: "Changed after pairing", url } });
    await expect(f.broker.inspect(f.subject, { version: 1, query: "task.search", text: "Changed after pairing" }))
      .resolves.toMatchObject({ tasks: [{ id: f.allowed.id, url }] });
    await expect(f.broker.inspect(f.subject, { ...query, query: "task.history" })).resolves.toMatchObject({ url });
    await expect(f.broker.inspect(f.subject, { ...query, query: "task.document.read", key: "plan" })).resolves.toMatchObject({ url });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id))).toHaveLength(0);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(2);
  });
  it("holds the admission guard until a direct Muse effect and its receipt commit", async () => {
    const f = await fixture();
    const command = { version: 1, command: "task.create", title: "Atomic request", requestId: randomUUID() } as const;
    const guard = `paperclip:external-admission:${f.company.id}:${f.agent.id}`;
    let checked = false;
    const log = activityLogModule.logActivity;
    const spy = vi.spyOn(activityLogModule, "logActivity").mockImplementation(async (...args) => {
      if (args[1].companyId === f.company.id && args[1].action === "muse.task.create") {
        // A separate connection cannot start managed work or observe only
        // part of this request while the direct change is still in progress.
        const [other] = await db.execute<{ acquired: boolean }>(sql`
          select pg_try_advisory_xact_lock(hashtextextended(${guard},0)) as acquired`);
        expect(other.acquired).toBe(false);
        expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(0);
        expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
        checked = true;
      }
      return log(...args);
    });
    try {
      const result = await f.broker.act(f.subject, command);
      expect(checked).toBe(true);
      await db.transaction(tx => withExternalAdmissionGuard(tx, f.company.id, f.agent.id, async () => {
        await assertNoExternalOverlap(tx, f.company.id, f.agent.id);
        const [receipt] = await tx.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id));
        expect(receipt.outcome).toEqual(result);
        expect(await tx.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
      }));
    } finally { spy.mockRestore(); }
  });
  it("fences fresh Muse changes after admission but preserves the exact authorized receipt", async () => {
    const before = await fixture();
    const create = { version: 1, command: "task.create", requestId: randomUUID(), title: "Before managed work" } as const;
    const receipt = await before.broker.act(before.subject, create);
    const f = await active(before);
    try {
      await expect(f.broker.act(f.subject, create)).resolves.toEqual(receipt);
      await expect(f.broker.act(f.subject, { ...create, title: "changed" })).rejects.toMatchObject({ status: 409 });
      await expect(f.broker.act(f.subject, { ...create, requestId: randomUUID() })).rejects.toMatchObject({ details: { code: "external_agent_overlap" } });
      await expect(f.broker.act(f.subject, { version: 1, command: "turn.request", prompt: "new managed work", requestId: randomUUID() })).rejects.toMatchObject({ status: 409 });
      expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(2);
      await db.update(companyMemberships).set({ status: "inactive" }).where(and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalId, f.operatorId)));
      await expect(f.broker.act(f.subject, create)).rejects.toThrow();
    } finally { await f.detach(); }
  });
  it("denies a Muse direct comment after disable during its issue lock wait", async () => {
    const f = await fixture();
    const settings = instanceSettingsService(db);
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Locked task", status: "todo",
      responsibleUserId: f.operatorId }).returning();
    let attempt: Promise<{ result: unknown } | { error: unknown }> | undefined;
    try {
      await db.transaction(async tx => {
        const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, task.id)).for("update");
        attempt = f.broker.act(f.subject, { version: 1, command: "task.comment", issueId: task.id,
          requestId: randomUUID(), body: "The feature will be disabled" }).then(result => ({ result }), error => ({ error }));
        await expect.poll(async () => {
          const [row] = await db.execute<{ waiting: boolean }>(sql`select exists (
            select 1 from pg_stat_activity waiter where waiter.datname = current_database()
              and waiter.wait_event_type = 'Lock' and ${holder.pid} = any(pg_blocking_pids(waiter.pid))
          ) as waiting`);
          return row.waiting;
        }, { timeout: 5000, interval: 25 }).toBe(true);
        await settings.updateExperimental({ enableMuse: false });
      });
      expect(await attempt).toMatchObject({ error: { status: 403 } });
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, task.id))).toHaveLength(0);
      expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id))).toHaveLength(0);
    } finally {
      await attempt;
      await settings.updateExperimental({ enableMuse: true });
    }
  });
  it("allows a separate Muse task question only with live accepted assignment authority", async () => {
    const f = await active();
    try {
      const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Separate task" }).returning();
      const question = { version: 1, query: "task.read", issueId: task.id } as const;
      await expect(f.broker.inspect(f.subject, question)).rejects.toMatchObject({ status: 409 });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      await expect(f.broker.inspect(f.subject, question)).resolves.toMatchObject({ task: { id: task.id } });
      await db.update(externalAgentHolds).set({ nativeEffectsUnknown: true }).where(eq(externalAgentHolds.assignmentId, f.assignment.id));
      await expect(f.broker.inspect(f.subject, question)).rejects.toMatchObject({ status: 409 });
      await db.update(externalAgentHolds).set({ nativeEffectsUnknown: false }).where(eq(externalAgentHolds.assignmentId, f.assignment.id));
      await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) }).where(eq(nativeRunFinalizations.runId, f.runId));
      await expect(f.broker.inspect(f.subject, question)).rejects.toThrow();
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(1);
    } finally { await f.detach(); }
  });
  it("requires the original digest to recover an older mixed-case direct task receipt", async () => {
    const f = await fixture();
    const id = "aB45cd91-4F00-4781-98af-abcDEf123456";
    const command = { version: 1, command: "task.create", title: "Exact case", requestId: id } as const;
    const saved = await f.broker.act(f.subject, command);
    const receiptTime = sql`timestamptz '2026-01-01 12:00:00.123456+00'`;
    await db.update(museIdleReceipts).set({ digest: externalOperationDigest("tool", { command }), createdAt: receiptTime })
      .where(eq(museIdleReceipts.bindingId, f.binding.id));
    const activity = and(eq(activityLog.companyId, f.company.id), eq(activityLog.action, "muse.task.create"));
    await db.update(activityLog).set({ createdAt: receiptTime, details: { authorizingUserId: f.operatorId, requestId: id } })
      .where(activity);
    const retry = { ...command, requestId: id.toLowerCase() };
    await expect(f.broker.act(f.subject, retry)).resolves.toEqual(saved);
    await expect(f.broker.act(f.subject, { ...retry, title: "exact case" })).rejects.toMatchObject({ status: 409 });
    await db.update(activityLog).set({ createdAt: sql`${receiptTime} + interval '1 microsecond'` }).where(activity);
    await expect(f.broker.act(f.subject, retry)).rejects.toMatchObject({
      status: 409, details: { code: "muse_reservation_conflict" },
    });
    await expect(f.broker.act(f.subject, command)).resolves.toEqual(saved);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
  });
  it.each(["current", "legacy"])("recovers an interrupted Muse direct wake exactly once from a %s receipt", async (format) => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const wakeup = vi.fn().mockRejectedValueOnce(new Error("Interrupted before enqueue"))
      .mockImplementation(async (_recipient, options) => {
        const receipt = options.durableIssueWake;
        await db.transaction(tx => receipt.authorize(tx));
        await db.insert(agentWakeupRequests).values({
          id: receipt.id, companyId: f.company.id, agentId: f.agent.id, source: options.source, status: "queued",
          requestedByActorType: "agent", requestedByActorId: f.agent.id, idempotencyKey: options.idempotencyKey,
          payload: options.payload,
        });
        throw new Error("Response lost after enqueue");
      });
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: vi.fn() } });
    const requestId = "aB45cd91-4F00-4781-98af-abcDEf123456";
    const change = { version: 1, command: "task.create", requestId, title: "Recover delivery", assigneeAgentId: f.agent.id } as const;
    await expect(f.broker.act(f.subject, change)).rejects.toThrow();
    if (format === "legacy") {
      await db.update(museIdleReceipts).set({
        digest: externalOperationDigest("tool", { command: change }),
        outcome: sql`jsonb_set(${museIdleReceipts.outcome}, '{_pendingWake,wake,requestId}', to_jsonb(${requestId}::text))`,
      }).where(eq(museIdleReceipts.bindingId, f.binding.id));
    }
    const [saved] = await db.select().from(issues).where(eq(issues.companyId, f.company.id));
    expect(saved.title).toBe(change.title);
    await expect(f.broker.act(f.subject, { ...change, title: "other" })).rejects.toMatchObject({ status: 409 });
    const pending = wakeup.mock.calls[0][1].durableIssueWake;
    await db.transaction(async recipient => {
      await recipient.select({ id: bindings.id }).from(bindings).where(eq(bindings.id, f.binding.id)).for("update");
      await expect(db.transaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '500ms'`);
        await pending.authorize(tx);
      })).rejects.toMatchObject({ status: 503, details: { code: "muse_admission_contended", retryable: true } });
    });
    const result = await f.broker.act(f.subject, { ...change, requestId: change.requestId.toUpperCase() });
    expect(result).toMatchObject({ status: "created", issueId: saved.id });
    expect(result).not.toHaveProperty("_pendingWake");
    expect(await f.broker.act(f.subject, change)).toEqual(result);
    expect(wakeup).toHaveBeenCalledTimes(2);
    const { authorize: first, ...original } = wakeup.mock.calls[0][1].durableIssueWake;
    const { authorize: retry, ...replayed } = wakeup.mock.calls[1][1].durableIssueWake;
    const savedId = format === "legacy" ? requestId : requestId.toLowerCase();
    expect(replayed).toEqual({ ...original, idempotencyKey: `muse-direct:${f.binding.id}:1:${savedId}` });
    expect(first).toBeTypeOf("function");
    expect(retry).toBeTypeOf("function");
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id))).toHaveLength(1);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
    const [receipt] = await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id));
    expect(receipt.outcome).toEqual(result);
  });
  it("reports a skipped Muse direct wake separately from the one saved task on concurrent replay", async () => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, f.agent.id));
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const wakeup = vi.fn(heartbeat.wakeup);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    const change = { version: 1, command: "task.create", requestId: randomUUID(), title: "Saved with wake on demand disabled",
      assigneeAgentId: f.agent.id } as const;
    const [first, retry] = await Promise.all([f.broker.act(f.subject, change), f.broker.act(f.subject, change)]);
    const [task] = await db.select().from(issues).where(eq(issues.companyId, f.company.id));
    expect(first).toMatchObject({ status: "created", issueId: task.id, taskStatus: "todo", assigneeAgentId: f.agent.id,
      wakeAdmission: { status: "failed", admissionStatus: "skipped", reason: "heartbeat.wakeOnDemand.disabled", runId: null } });
    expect(retry).toEqual(first);
    expect(first).not.toHaveProperty("_pendingWake");
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    wakeup.mockClear();
    await expect(f.broker.act(f.subject, change)).resolves.toEqual(first);
    expect(wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ status: "skipped", runId: null, payload: { issueId: task.id } });
  });
  it("keeps a saved Muse update visible when assignment authority is lost before dispatch", async () => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const [project] = await db.insert(projects).values({ companyId: f.company.id, name: "Changed assignment policy" }).returning();
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Backlog", projectId: project.id,
      status: "backlog", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId }).returning();
    const wakeup = vi.fn(async (_agent: string, options: Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1]) => {
      const wake = options?.durableIssueWake;
      if (!wake) throw new Error("Expected an assignment wake");
      await db.update(projects).set({ executionWorkspacePolicy: { authorizationPolicy: { assignmentPolicy: { mode: "protected" } } } })
        .where(eq(projects.id, project.id));
      await db.transaction(tx => wake.authorize(tx));
      throw new Error("Expected assignment denial");
    });
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: vi.fn() } });
    const command = { version: 1, command: "task.update", issueId: task.id, requestId: randomUUID(), status: "todo" } as const;
    const saved = await f.broker.act(f.subject, command);
    expect(saved).toMatchObject({ status: "updated", issueId: task.id, taskStatus: "todo",
      wakeAdmission: { status: "failed", admissionStatus: "skipped", reason: "issue_wake_permission_denied", runId: null } });
    await db.update(projects).set({ executionWorkspacePolicy: null }).where(eq(projects.id, project.id));
    await expect(f.broker.act(f.subject, command)).resolves.toEqual(saved);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id)))
      .toMatchObject([{ status: "skipped", reason: "issue_wake_permission_denied" }]);
    await db.update(bindings).set({ revokedAt: new Date() }).where(eq(bindings.id, f.binding.id));
    await expect(f.broker.act(f.subject, command)).rejects.toThrow();
  });
  it.each(["cancelled", "failed"] as const)("reports a %s Muse wake when reconciling the persisted update", async status => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Backlog",
      status: "backlog", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId }).returning();
    const wakeup = vi.fn(async (agentId: string, options: Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1]) => {
      const wake = options?.durableIssueWake;
      if (!wake) throw new Error("Missing durable issue wake");
      await db.insert(agentWakeupRequests).values({ id: wake.id, companyId: wake.companyId, agentId, status,
        source: "assignment", reason: "issue_assigned", idempotencyKey: wake.idempotencyKey,
        requestedByActorType: "agent", requestedByActorId: wake.requestedByAgentId, payload: { issueId: task.id } });
      throw new Error("Response lost after saving wake failure");
    });
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: vi.fn() } });
    const change = { version: 1, command: "task.update", requestId: randomUUID(), issueId: task.id, status: "todo" } as const;
    const result = await f.broker.act(f.subject, change);
    expect(result).toMatchObject({ status: "updated", issueId: task.id, taskStatus: "todo",
      wakeAdmission: { status: "failed", admissionStatus: status, reason: "issue_assigned", runId: null } });
    await expect(f.broker.act(f.subject, change)).resolves.toEqual(result);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toMatchObject([{ id: task.id, status: "todo" }]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(0);
    const mutations = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.entityId, task.id), eq(activityLog.action, "muse.task.update")));
    expect(mutations).toHaveLength(1);
  });
  it("creates visible idle tasks with supported creation authority and a stable mutation receipt",async()=>{
    const f=await fixture(),command={version:1 as const,command:"task.create" as const,requestId:randomUUID(),title:"Idle intake",description:"Ordinary task intake"};
    const result=await f.broker.act(f.subject,command);
    expect(result.status).toBe("created");expect(await f.broker.act(f.subject,command)).toEqual(result);
    const [issue]=await db.select().from(issues).where(eq(issues.id,String(result.issueId)));
    expect(issue.createdByAgentId).toBe(f.agent.id);expect(issue.responsibleUserId).toBe(f.operatorId);expect(issue.status).toBe("todo");expect(issue.sourceTrust).toBeNull();
    await expect(f.broker.act(f.subject,{...command,title:"Changed intake"})).rejects.toThrow("changed input");
  });
  it("recovers lost Muse HTTP replies and isolates concurrent idle work across companies", async () => {
    const owner = await oauthFixture(true), other = await oauthFixture(true);
    const app = express();
    // Simulate a gateway losing the response after the real handler committed.
    app.use((req, res, next) => {
      if (req.get("X-Test-Lose-Reply")) {
        const json = res.json.bind(res);
        res.json = value => {
          if (res.statusCode === 200) return res.status(503).end();
          return json(value);
        };
      }
      next();
    });
    app.use(museTransportRoutes(db, oauthOrigin), errorHandler);
    const post = (token: string, payload: Record<string, unknown>, lose = false) =>
      request(app).post("/api/muse/v1/" + (payload.query ? "queries" : "commands"))
        .set("Authorization", "Bearer " + token).set("X-Test-Lose-Reply", lose ? "yes" : "")
        .send({ version: 1, ...payload });
    const token = owner.tokens!.access_token;
    const create = { command: "task.create", requestId: randomUUID(), title: "Synthetic handoff – 日本語 ✓" };
    await post(token, create, true).expect(503);
    const replies = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      post(token, i % 2 ? { ...create, requestId: create.requestId.toUpperCase() } : create).expect(200)));
    const { issueId } = replies[0].body;
    for (const reply of replies) expect(reply.body).toEqual(replies[0].body);
    expect(await db.select().from(issues).where(eq(issues.companyId, owner.company.id))).toMatchObject([
      { id: issueId, title: create.title, createdByAgentId: owner.agent.id, assigneeAgentId: null },
    ]);
    const body = "Résumé 💡 ".repeat(600) + "END-✓";
    const comment = { command: "task.comment", requestId: randomUUID(), issueId, body };
    await post(token, comment, true).expect(503);
    const [first, retry, denied, hidden] = await Promise.all([
      post(token, comment).expect(200), post(token, comment).expect(200),
      post(other.tokens!.access_token, comment).expect(404),
      post(other.tokens!.access_token, { query: "task.history", issueId }).expect(404),
    ]);
    expect(retry.body).toEqual(first.body);
    expect(JSON.stringify([denied.body, hidden.body])).not.toContain("END-✓");
    await post(token, { ...comment, body: "changed" }).expect(409);
    const history = await post(token, { query: "task.history", issueId }).expect(200);
    expect(history.body.comments).toMatchObject([{ id: first.body.commentId, authorAgentId: owner.agent.id, body }]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, owner.company.id))).toHaveLength(0);
  }, 30000);
  it("reports setup completion separately from Muse background verification on authenticated status", async () => {
    const f = await oauthFixture(true);
    const app = transport();
    const status = () => request(app).post("/api/muse/v1/queries")
      .set("Authorization", "Bearer " + f.tokens!.access_token)
      .send({ version: 1, query: "identify", clientVersion: MUSE_CLIENT_VERSION });
    const agent = and(eq(agents.id, f.agent.id), eq(agents.companyId, f.company.id));
    await db.update(agents).set({ status: "paused", lifecycleState: "verifying", lifecycleHolds: [] }).where(agent);
    const verifying = await status().expect(200);
    expect(verifying.body).toMatchObject({ backgroundReplyVerified: true, setupComplete: false });
    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(agent);
    expect((await status().expect(200)).body).toMatchObject({ backgroundReplyVerified: true, setupComplete: true });
    await db.update(agents).set({ lifecycleHolds: ["manual"] }).where(agent);
    expect((await status().expect(200)).body).toMatchObject({ backgroundReplyVerified: true, setupComplete: false });
    await db.update(agents).set({ lifecycleHolds: [] }).where(agent);
    await db.update(bindings).set({ verifiedReplyAt: null }).where(eq(bindings.id, f.binding.id));
    expect((await status().expect(200)).body).toMatchObject({ backgroundReplyVerified: false, setupComplete: false });
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"] }).where(agent);
    await status().expect(403);
  });
  it.each(["10", "11"])("reports detector silence and recovery on authenticated v%s status without changing task authority", async clientVersion => {
    const f = await oauthFixture(true);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    const app = transport();
    const query = (body: object) => request(app).post("/api/muse/v1/queries")
      .set("Authorization", "Bearer " + f.tokens!.access_token).send({ version: 1, ...body }).expect(200);
    const status = async () => (await query({ query: "identify", clientVersion })).body;
    const contact = f.binding.receiverContactAt!.getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(contact + 90_000);
      expect(await canStartNewExternalBotWork(db, agent)).toBe(true);
      const recent = await status();
      expect(recent).toMatchObject({ backgroundReplyVerified: true, setupComplete: true });
      vi.setSystemTime(contact + 90_001);
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
      const overdue = await status();
      expect(overdue).toMatchObject({ backgroundReplyVerified: true, setupComplete: false });
      expect(overdue.detectorContact).toBe("overdue");
      expect(overdue.instructions).toContain("No recent Muse detector check");
      expect(overdue.idleOperations).toEqual(recent.idleOperations);
      expect(recent.detectorContact).toBe("recent");
      expect(recent).not.toHaveProperty("instructions");
      vi.setSystemTime(contact + 91_000);
      expect((await query({ query: "identify" })).body).toMatchObject({ detectorContact: "overdue", setupComplete: false });
      expect((await query({ query: "task.list" })).body.tasks).toEqual([]);
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
      await museReceiver(db).signal(f.binding.id, oauthResource);
      const recovered = await status();
      expect(recovered).toEqual(recent);
      expect(await canStartNewExternalBotWork(db, agent)).toBe(true);
      await db.update(bindings).set({ receiverContactAt: null }).where(eq(bindings.id, f.binding.id));
      const missing = await status();
      expect(missing).toMatchObject({ backgroundReplyVerified: true, setupComplete: false, detectorContact: "missing" });
      expect(missing).not.toHaveProperty("instructions");
      execFileSync("python3", [
        fileURLToPath(new URL("./fixtures/muse-client-contract.py", import.meta.url)),
        fileURLToPath(new URL(`../services/scripts/v${clientVersion}/client.py`, import.meta.url)), "--detector-status",
      ], { input: JSON.stringify({ statuses: [missing, recent, overdue, recovered],
        scope: { companyId: f.company.id, companyName: f.company.name, agentId: f.agent.id, agentName: f.agent.name } }),
        stdio: ["pipe", "pipe", "pipe"], timeout: 10000 });
    } finally { vi.useRealTimers(); }
  });
  it.each([false, true])("keeps Muse setup pending across OAuth repair until Stop review clears (unknown effects %s)", async unknownEffects => {
    const oauth = await oauthFixture(true);
    const f = await active(oauth);
    try {
      const app = transport();
      const identify = (token: string, clientVersion?: string) => request(app).post("/api/muse/v1/queries")
        .set("Authorization", "Bearer " + token).send({ version: 1, query: "identify", clientVersion });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      expect((await identify(oauth.tokens!.access_token, "11").expect(200)).body)
        .toMatchObject({ backgroundReplyVerified: true, setupComplete: true });
      if (unknownEffects) await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: randomUUID(), digest: "pending-tool", command: { action: "tool" }, status: "pending" });

      await f.port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: f.ref } });
      const before = (await f.broker.bindingForAgent(f.company.id, f.agent.id))!;
      await f.broker.cleanup(f.subject, { command: "worker.quiescent", boundary: before.stop.boundary!, requestId: randomUUID() });
      const pairing = await f.broker.createPairing({ companyId: f.company.id, agentId: f.agent.id, operatorId: f.operatorId,
        replaceBindingId: f.binding.id, expectedRevision: before.revision });
      await identify(oauth.tokens!.access_token, "11").expect(401);
      const redirect = await oauth.oauth.authorize({ ...oauth.input, pairing_ticket: pairing.ticket });
      const tokens = await oauth.oauth.token({ ...oauth.tokenInput(), code: new URL(redirect).searchParams.get("code")! });
      const subject = await f.identity.authenticateOAuthAccess(tokens.access_token, oauthOrigin);
      await museReceiver(db).signal(pairing.bindingId, oauthResource);
      const page = await f.broker.inspect(subject, { version: 1, query: "mailbox", after: 0 }) as { items: { references: { nonce: string } }[] };
      const confirm = { version: 1, command: "challenge.confirm", nonce: page.items[0].references.nonce, requestId: randomUUID() } as const;
      await expect(f.broker.act(subject, confirm)).resolves.toMatchObject({ status: "ready", bindingId: pairing.bindingId });
      await expect(f.broker.act(subject, confirm)).rejects.toMatchObject({ status: 409 });

      const state = (await f.broker.bindingForAgent(f.company.id, f.agent.id))!;
      expect(state.stop).toMatchObject({ status: "worker_reported", nativeEffectsUnknown: unknownEffects, boundary: { bindingId: f.binding.id } });
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
      expect(agent.adapterConfig.museBindingId).toBe(pairing.bindingId);
      const verified = { bindingId: pairing.bindingId, generation: pairing.generation, backgroundReplyVerified: true };
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
      for (const version of ["11", "11", undefined]) {
        expect((await identify(tokens.access_token, version).expect(200)).body).toMatchObject({ ...verified, setupComplete: false });
      }
      await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 91_000) }).where(eq(bindings.id, pairing.bindingId));
      const silent = (await identify(tokens.access_token, "11").expect(200)).body;
      expect(silent).toMatchObject({ ...verified, detectorContact: "overdue", setupComplete: false });
      expect(silent).not.toHaveProperty("instructions");
      await museReceiver(db).signal(pairing.bindingId, oauthResource);
      expect((await identify(tokens.access_token, "11").expect(200)).body)
        .toMatchObject({ ...verified, detectorContact: "recent", setupComplete: false });
      expect(await canStartNewExternalBotWork(db, agent)).toBe(false);
      await f.broker.attestStop(f.company.id, f.agent.id, f.operatorId, {
        boundary: state.stop.boundary!, expectedRevision: state.stop.bindingRevision!, workerStopped: true,
      });
      expect(await canStartNewExternalBotWork(db, agent)).toBe(!unknownEffects);
      expect((await identify(tokens.access_token, "11").expect(200)).body).toMatchObject({ ...verified, setupComplete: !unknownEffects });
    } finally { await f.detach(); }
  });
  it("waits briefly for Muse invitation setup before idle intake, without relaxing paused-agent authority", async () => {
    const f = await oauthFixture(true);
    let setup: Promise<void> | undefined;
    try {
      await db.update(agents).set({ status: "paused", lifecycleState: "verifying", lifecycleHolds: [] })
        .where(and(eq(agents.id, f.agent.id), eq(agents.companyId, f.company.id)));
      const intake = { version: 1 as const, command: "task.create" as const, requestId: randomUUID(), title: "Verified Muse intake" };
      setup = new Promise<void>((resolve, reject) => setTimeout(() => {
        void db.update(agents).set({ status: "idle", lifecycleState: "ready" })
          .where(and(eq(agents.id, f.agent.id), eq(agents.companyId, f.company.id))).then(() => resolve(), reject);
      }, 250));
      await expect(f.broker.act(f.subject, intake)).resolves.toMatchObject({ status: "created" });
      await setup;
      expect(await db.select().from(issues).where(and(eq(issues.companyId, f.company.id), eq(issues.title, intake.title)))).toHaveLength(1);

      const stalled = { ...intake, requestId: randomUUID(), title: "Still preparing" };
      await db.update(agents).set({ status: "paused", lifecycleState: "verifying", lifecycleHolds: [] })
        .where(and(eq(agents.id, f.agent.id), eq(agents.companyId, f.company.id)));
      await expect(f.broker.act(f.subject, stalled)).rejects.toMatchObject({ status: 503, details: { retryable: true } });
      expect(await db.select().from(issues).where(and(eq(issues.companyId, f.company.id), eq(issues.title, stalled.title)))).toHaveLength(0);
      expect(await db.select().from(museIdleReceipts).where(and(eq(museIdleReceipts.companyId, f.company.id), eq(museIdleReceipts.requestId, stalled.requestId)))).toHaveLength(0);

      await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"] })
        .where(and(eq(agents.id, f.agent.id), eq(agents.companyId, f.company.id)));
      await expect(f.broker.act(f.subject, { ...intake, requestId: randomUUID(), title: "Must stay paused" })).rejects.toThrow("Muse connection authority is unavailable");
    } finally {
      await setup;
    }
  }, 30_000);
  it("comments on an idle task using its complete current permission resource",async()=>{
    const f=await fixture();const [issue]=await db.insert(issues).values({companyId:f.company.id,title:"Idle comment",status:"todo",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
    const command={version:1 as const,command:"task.comment" as const,requestId:randomUUID(),issueId:issue.id,body:"Idle coordination"};
    const result=await f.broker.act(f.subject,command);expect(result.status).toBe("commented");expect(await f.broker.act(f.subject,command)).toEqual(result);
    const rows=await db.select().from(issueComments).where(eq(issueComments.issueId,issue.id));
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({authorAgentId:f.agent.id,authorUserId:null,onBehalfOfUserId:f.operatorId,body:command.body,sourceTrust:null});
    await db.update(companyMemberships).set({membershipRole:"viewer"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    await expect(f.broker.act(f.subject,{...command,requestId:randomUUID()})).rejects.toThrow("authority");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId,issue.id))).toHaveLength(1);
  });
  it.each(["agent","project"] as const)("retains the resolved %s trust boundary on idle Muse operations",async source=>{
    const f=await fixture();
    const [project]=await db.insert(projects).values({companyId:f.company.id,name:"Restricted idle coordination"}).returning();
    const boundary={mode:"low_trust_review",companyId:f.company.id,projectIds:[project.id]};
    const policy={trustPreset:"low_trust_review",trustBoundary:boundary};
    if(source==="agent")await db.update(agents).set({permissions:{canCreateTasks:true,authorizationPolicy:policy}}).where(eq(agents.id,f.agent.id));
    else await db.update(projects).set({executionWorkspacePolicy:{authorizationPolicy:policy}}).where(eq(projects.id,project.id));
    const command={version:1 as const,command:"task.create" as const,requestId:randomUUID(),title:"Unreviewed idle task",description:"Untrusted task instructions",projectId:project.id};
    const created=await f.broker.act(f.subject,command);
    const [issue]=await db.select().from(issues).where(eq(issues.id,String(created.issueId)));
    expect(issue.executionPolicy).toMatchObject({authorizationPolicy:policy});
    expect(issue).toMatchObject({createdByAgentId:f.agent.id,responsibleUserId:f.operatorId,projectId:project.id});
    expect(await f.broker.act(f.subject,command)).toEqual(created);
    const coordinationId=randomUUID();
    const [coordination]=await db.insert(issues).values({id:coordinationId,companyId:f.company.id,projectId:project.id,title:"Existing coordination",status:"todo",visibility:"private",privacyRootIssueId:coordinationId,assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
    const commentCommand={version:1 as const,command:"task.comment" as const,requestId:randomUUID(),issueId:coordination.id,body:"Untrusted idle instructions"};
    const written=await f.broker.act(f.subject,commentCommand);
    expect(await f.broker.act(f.subject,commentCommand)).toEqual(written);
    const comments=await db.select().from(issueComments).where(eq(issueComments.issueId,coordination.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({body:commentCommand.body,authorAgentId:f.agent.id,onBehalfOfUserId:f.operatorId});
    const [outside]=await db.insert(projects).values({companyId:f.company.id,name:"Outside idle boundary"}).returning();
    if(source==="agent"){
      await expect(f.broker.act(f.subject,{...command,requestId:randomUUID(),projectId:outside.id})).rejects.toThrow();
      expect(await db.select().from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.projectId,outside.id)))).toEqual([]);
    }
  });
  it("Muse directory finds only visible projects, agents, and active people", async () => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const [open, hidden] = await db.insert(projects).values([
      { companyId: f.company.id, name: "Coordination open" },
      { companyId: f.company.id, name: "Coordination private", visibility: "private" },
    ]).returning();
    const [recipient, privateAgent] = await db.insert(agents).values([
      { companyId: f.company.id, name: "Coordinator visible", role: "engineer", status: "active", adapterType: "process" },
      { companyId: f.company.id, name: "Coordinator private", role: "engineer", status: "active", adapterType: "process",
        visibility: "private", privacyOwnerUserId: f.operatorId },
    ]).returning();
    const inactive = randomUUID();
    await db.insert(authUsers).values({
      id: inactive, name: "Muse inactive", email: inactive + "@example.test", createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId: f.company.id, principalType: "user", principalId: inactive, membershipRole: "member", status: "inactive",
    });

    await expect(f.broker.inspect(f.subject, { version: 1, query: "project.list", queryText: "coordination", limit: 1 }))
      .resolves.toEqual({ projects: [{ id: open.id, name: open.name, status: open.status }], nextCursor: null });
    await expect(f.broker.inspect(f.subject, { version: 1, query: "agent.list", queryText: "coordinator", limit: 1 }))
      .resolves.toEqual({ agents: [{ id: recipient.id, name: recipient.name, role: recipient.role, title: null, status: recipient.status }], nextCursor: null });
    await expect(f.broker.inspect(f.subject, { version: 1, query: "person.list", queryText: "Muse" }))
      .resolves.toEqual({ people: [{ userId: f.operatorId, name: "Muse authorizer" }], nextCursor: null });
    await expect(f.broker.act(f.subject, { version: 1, command: "task.create", requestId: randomUUID(), title: "Disallowed project", projectId: hidden.id }))
      .rejects.toMatchObject({ status: 404 });
    await expect(f.broker.act(f.subject, { version: 1, command: "task.create", requestId: randomUUID(), title: "Disallowed agent", assigneeAgentId: privateAgent.id }))
      .rejects.toMatchObject({ status: 404 });
  });
  it("Muse direct task changes save an assigned backlog item and wake once when it becomes Todo", async () => {
    const f = await fixture();
    const wakeup = vi.fn(async (_agentId: string, options: Parameters<ReturnType<typeof heartbeatService>["wakeup"]>[1]) => {
      const wake = options?.durableIssueWake;
      if (!wake) throw new Error("Missing durable assignment wake");
      await db.transaction(tx => wake.authorize(tx));
      await db.insert(agentWakeupRequests).values({
        id: wake.id, companyId: wake.companyId, agentId: wake.agentId, source: "assignment",
        reason: "issue_assigned", status: "queued", requestedAt: wake.requestedAt,
        idempotencyKey: wake.idempotencyKey, requestedByActorType: "agent", requestedByActorId: wake.requestedByAgentId,
        payload: { issueId: wake.issueId },
      });
      return null;
    });
    const broker = museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: vi.fn() } });
    await broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const [project] = await db.insert(projects).values({ companyId: f.company.id, name: "Coordination" }).returning();
    const create = {
      version: 1, command: "task.create", requestId: randomUUID(), title: "Exact work title", description: "Exact work body",
      status: "backlog", projectId: project.id, assigneeUserId: f.operatorId,
    } as const;
    const created = await broker.act(f.subject, create);
    const issueId = String(created.issueId);
    expect(created).toMatchObject({ status: "created", taskStatus: "backlog", assigneeUserId: f.operatorId });
    await expect(broker.act(f.subject, create)).resolves.toEqual(created);
    expect(wakeup).not.toHaveBeenCalled();

    const update = {
      version: 1, command: "task.update", requestId: randomUUID(), issueId, title: "Corrected title",
      description: "Corrected body", status: "todo", priority: "high", assigneeAgentId: f.agent.id,
    } as const;
    const updated = await broker.act(f.subject, update);
    expect(updated).toMatchObject({ status: "updated", issueId, taskStatus: "todo", assigneeAgentId: f.agent.id, assigneeUserId: null });
    await expect(broker.act(f.subject, update)).resolves.toEqual(updated);
    await expect(broker.act(f.subject, { ...update, title: "Conflicting payload" })).rejects.toMatchObject({ status: 409 });
    expect(wakeup).toHaveBeenCalledExactlyOnceWith(f.agent.id, expect.objectContaining({
      source: "assignment", reason: "issue_assigned", requestedByActorType: "agent", requestedByActorId: f.agent.id,
      payload: expect.objectContaining({ issueId }),
    }));
    const [saved] = await db.select().from(issues).where(eq(issues.companyId, f.company.id));
    expect(saved).toMatchObject({
      id: issueId, assigneeAgentId: f.agent.id, assigneeUserId: null, status: "todo", priority: "high",
      createdByAgentId: f.agent.id, responsibleUserId: f.operatorId, title: update.title, description: update.description, projectId: project.id,
    });
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
  });
  it.each(["title", "description", "priority"] as const)("a direct Muse %s edit cannot bypass another agent's ownership", async field => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const [owner] = await db.insert(agents).values({ companyId: f.company.id, name: "Task owner",
      role: "engineer", status: "active", adapterType: "process" }).returning();
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Original", description: "Original",
      priority: "low", assigneeAgentId: owner.id, status: "in_progress", responsibleUserId: f.operatorId }).returning();
    const edit = { version: 1, command: "task.update", requestId: randomUUID(), issueId: task.id,
      [field]: field === "priority" ? "high" : "Changed" } as const;
    // No active run row is required to retain an assigned in-progress task's checkout boundary.
    await expect(f.broker.act(f.subject, edit)).rejects.toMatchObject({ status: 409, details: { code: "MUSE_ACTIVE_EXECUTION" } });
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, task.id));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: owner.id, status: "running", nativeIssueId: task.id,
    }).returning();
    await expect(f.broker.act(f.subject, edit)).rejects.toMatchObject({ status: 409, details: { code: "MUSE_ACTIVE_EXECUTION" } });
    expect(await db.select().from(issues).where(eq(issues.id, task.id))).toMatchObject([{ title: "Original", description: "Original", priority: "low" }]);
    expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run.id));
    await expect(f.broker.act(f.subject, edit)).resolves.toMatchObject({ status: "updated" });
  });
  it("Muse direct task edits respect a pending review and another agent's live execution", async () => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Governed task", status: "todo" }).returning();
    const [approval] = await db.insert(approvals).values({ companyId: f.company.id, type: "approve_plan", status: "pending", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId: f.company.id, issueId: issue.id, approvalId: approval.id });
    const change = { version: 1, command: "task.update", requestId: randomUUID(), issueId: issue.id, status: "backlog" } as const;
    await expect(f.broker.act(f.subject, change)).rejects.toMatchObject({ status: 403 });
    await expect(f.broker.act(f.subject, { version: 1, command: "task.update", requestId: randomUUID(), issueId: issue.id, title: "Bypass" }))
      .rejects.toMatchObject({ status: 403, details: { code: "MUSE_REVIEW_REQUIRED" } });
    await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, approval.id));

    const [recipient] = await db.insert(agents).values({ companyId: f.company.id, name: "Other agent",
      role: "engineer", status: "active", adapterType: "process" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: recipient.id, status: "running", nativeIssueId: issue.id,
    }).returning();
    await expect(f.broker.act(f.subject, change)).rejects.toMatchObject({ status: 409 });
    expect(await db.select().from(issues).where(eq(issues.id, issue.id))).toMatchObject([{ status: "todo" }]);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run.id));
    await expect(f.broker.act(f.subject, change)).resolves.toMatchObject({ status: "updated", taskStatus: "backlog" });
  });
  it("idle history retains private and current-authorizer checks",async()=>{
    const f=await fixture(),owner=randomUUID();
    await db.insert(authUsers).values({id:owner,name:"Private owner",email:owner+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    const [project]=await db.insert(projects).values({companyId:f.company.id,name:"Shared history"}).returning();
    const [restricted]=await db.insert(agents).values({companyId:f.company.id,name:"Restricted author",role:"engineer",status:"active",adapterType:"process",permissions:{authorizationPolicy:{trustPreset:"low_trust_review",trustBoundary:{mode:"low_trust_review",companyId:f.company.id,projectIds:[project.id]}}}}).returning();
    const [issue]=await db.insert(issues).values({companyId:f.company.id,projectId:project.id,title:"Private mixed history",status:"todo",visibility:"private",assigneeAgentId:f.agent.id,responsibleUserId:owner}).returning();
    const [comment]=await db.insert(issueComments).values({companyId:f.company.id,issueId:issue.id,authorAgentId:restricted.id,authorType:"agent",body:"Other restricted author canary"}).returning();
    const request={version:1 as const,query:"task.history" as const,issueId:issue.id};
    await expect(f.broker.inspect(f.subject,request)).rejects.toThrow("unavailable");
    const [grant]=await db.insert(issueAccessGrants).values({issueId:issue.id,subjectType:"user",subjectId:f.operatorId,source:"explicit"}).returning();
    const history=await f.broker.inspect(f.subject,request) as {comments:Array<typeof issueComments.$inferSelect>};
    expect(history.comments).toHaveLength(1);
    expect(history.comments[0]).toMatchObject({id:comment.id,authorAgentId:restricted.id,body:comment.body});
    await db.delete(issueAccessGrants).where(eq(issueAccessGrants.id,grant.id));
    await expect(f.broker.inspect(f.subject,request)).rejects.toThrow("unavailable");
    await db.insert(issueAccessGrants).values({issueId:issue.id,subjectType:"user",subjectId:f.operatorId,source:"explicit"});
    expect((await f.broker.inspect(f.subject,request) as {comments:unknown[]}).comments).toHaveLength(1);
    await db.update(companyMemberships).set({status:"inactive"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    await expect(f.broker.inspect(f.subject,request)).rejects.toThrow();
  });
  it("idle documents retain private, company and current-authorizer checks",async()=>{
    const f=await fixture(),owner=randomUUID();
    await db.insert(authUsers).values({id:owner,name:"Private document owner",email:owner+"@example.test",createdAt:new Date(),updatedAt:new Date()});
    const [restricted]=await db.insert(agents).values({companyId:f.company.id,name:"Restricted document author",role:"engineer",status:"active",adapterType:"process"}).returning();
    const [issue]=await db.insert(issues).values({companyId:f.company.id,title:"Private document",status:"todo",visibility:"private",assigneeAgentId:f.agent.id,responsibleUserId:owner}).returning();
    const [document]=await db.insert(documents).values({companyId:f.company.id,title:"Private plan",latestBody:"OTHER restricted document canary",createdByAgentId:restricted.id}).returning();
    await db.insert(issueDocuments).values({companyId:f.company.id,issueId:issue.id,documentId:document.id,key:"plan"});
    const request={version:1 as const,query:"task.document.read" as const,issueId:issue.id,key:"plan"};
    await expect(f.broker.inspect(f.subject,request)).rejects.toThrow("unavailable");
    const [grant]=await db.insert(issueAccessGrants).values({issueId:issue.id,subjectType:"user",subjectId:f.operatorId,source:"explicit"}).returning();
    const result=await f.broker.inspect(f.subject,request) as {document:{body:string}};
    expect(result.document.body).toBe(document.latestBody);
    expect((await db.select().from(documents).where(eq(documents.id,document.id)))[0]).toEqual(document);
    const [foreign]=await db.insert(companies).values({name:"Foreign documents",issuePrefix:"FD"+randomBytes(3).toString("hex")}).returning();
    const [foreignIssue]=await db.insert(issues).values({companyId:foreign.id,title:"Foreign issue"}).returning();
    const [foreignDocument]=await db.insert(documents).values({companyId:foreign.id,latestBody:"Foreign document canary"}).returning();
    await db.insert(issueDocuments).values({companyId:f.company.id,issueId:issue.id,documentId:foreignDocument.id,key:"foreign"});
    await expect(f.broker.inspect(f.subject,{...request,issueId:foreignIssue.id})).rejects.toThrow("unavailable");
    await expect(f.broker.inspect(f.subject,{...request,key:"foreign"})).rejects.toThrow("Document not found");
    await db.delete(issueAccessGrants).where(eq(issueAccessGrants.id,grant.id));
    await expect(f.broker.inspect(f.subject,request)).rejects.toThrow("unavailable");
    await db.insert(issueAccessGrants).values({issueId:issue.id,subjectType:"user",subjectId:f.operatorId,source:"explicit"});
    await db.update(companyMemberships).set({status:"inactive"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    await expect(f.broker.inspect(f.subject,request)).rejects.toThrow();
  });
  it("applies idle creation grants to the actual inherited parent project",async()=>{
    const f=await fixture();const [project]=await db.insert(projects).values({companyId:f.company.id,name:"Protected intake",executionWorkspacePolicy:{authorizationPolicy:{assignmentPolicy:{mode:"protected"}}}}).returning();
    const [parent]=await db.insert(issues).values({companyId:f.company.id,title:"Intake parent",projectId:project.id,status:"todo",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
    const command={version:1 as const,command:"task.create" as const,requestId:randomUUID(),title:"Scoped child",parentId:parent.id};
    await expect(f.broker.act(f.subject,command)).rejects.toThrow("protected");
    await db.insert(principalPermissionGrants).values({companyId:f.company.id,principalType:"agent",principalId:f.agent.id,permissionKey:"tasks:assign_scope",scope:{projectIds:[randomUUID()]}});
    await expect(f.broker.act(f.subject,command)).rejects.toThrow();
    await db.update(principalPermissionGrants).set({scope:{projectIds:[project.id]}}).where(and(eq(principalPermissionGrants.companyId,f.company.id),eq(principalPermissionGrants.principalId,f.agent.id)));
    await expect(f.broker.act(f.subject,command)).rejects.toThrow(/the person who authorized this agent/i);
    await db.insert(principalPermissionGrants).values({companyId:f.company.id,principalType:"user",principalId:f.operatorId,permissionKey:"tasks:assign_scope",scope:{projectIds:[randomUUID()]}});
    await expect(f.broker.act(f.subject,command)).rejects.toThrow();
    await db.update(principalPermissionGrants).set({scope:{projectIds:[project.id]}}).where(and(eq(principalPermissionGrants.companyId,f.company.id),eq(principalPermissionGrants.principalId,f.operatorId)));
    const result=await f.broker.act(f.subject,command);expect(result.status).toBe("created");
    const [child]=await db.select().from(issues).where(eq(issues.id,String(result.issueId)));expect(child.parentId).toBe(parent.id);expect(child.projectId).toBe(project.id);
  });
  it("places an idle Muse task beside its requested child parent and replays the same task", async () => {
    const f = await fixture();
    const [root] = await db.insert(issues).values({ companyId: f.company.id, title: "Root task", status: "todo",
      responsibleUserId: f.operatorId }).returning();
    const [parent] = await db.insert(issues).values({ companyId: f.company.id, title: "Requested child parent", status: "todo",
      parentId: root.id, assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId }).returning();
    const command = { version: 1, command: "task.create", requestId: randomUUID(), title: "Place at permitted depth",
      parentId: parent.id } as const;
    const result = await f.broker.act(f.subject, command);
    expect(result).toMatchObject({ status: "created", taskStatus: "todo", assigneeAgentId: null });
    await expect(f.broker.act(f.subject, command)).resolves.toEqual(result);
    const created = await db.select({ id: issues.id, parentId: issues.parentId }).from(issues)
      .where(and(eq(issues.companyId, f.company.id), eq(issues.title, command.title)));
    expect(created).toEqual([{ id: result.issueId, parentId: root.id }]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id))).toHaveLength(0);
  });
  it("denies idle Muse task placement under an unavailable effective parent", async () => {
    const f = await fixture();
    const [root] = await db.insert(issues).values({ companyId: f.company.id, title: "Hidden root", status: "todo",
      hiddenAt: new Date(), responsibleUserId: f.operatorId }).returning();
    const [parent] = await db.insert(issues).values({ companyId: f.company.id, title: "Readable requested parent", status: "todo",
      parentId: root.id, assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId }).returning();
    await expect(f.broker.inspect(f.subject, { version: 1, query: "task.read", issueId: parent.id }))
      .resolves.toMatchObject({ task: { id: parent.id } });
    await expect(f.broker.inspect(f.subject, { version: 1, query: "task.read", issueId: root.id }))
      .rejects.toMatchObject({ status: 404 });
    await expect(f.broker.act(f.subject, { version: 1, command: "task.create", requestId: randomUUID(),
      title: "Cannot create below the hidden root", parentId: parent.id })).rejects.toMatchObject({ status: 404 });
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(2);
    expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
  });
  it("denies idle Muse task placement outside the effective parent's restricted project", async () => {
    const f = await fixture();
    const [source, destination] = await db.insert(projects).values([
      { companyId: f.company.id, name: "Restricted parent project" },
      { companyId: f.company.id, name: "Standard project" },
    ]).returning();
    const trustBoundary = { mode: "low_trust_review", companyId: f.company.id, projectIds: [source.id] };
    await db.update(projects).set({ executionWorkspacePolicy: {
      authorizationPolicy: { trustPreset: "low_trust_review", trustBoundary },
    } }).where(eq(projects.id, source.id));
    const [root] = await db.insert(issues).values({ companyId: f.company.id, title: "Restricted root", status: "todo",
      projectId: source.id, responsibleUserId: f.operatorId }).returning();
    const [parent] = await db.insert(issues).values({ companyId: f.company.id, title: "Requested child", status: "todo",
      parentId: root.id, projectId: destination.id, assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId }).returning();
    await expect(f.broker.act(f.subject, { version: 1, command: "task.create", requestId: randomUUID(),
      title: "Do not drop project policy", parentId: parent.id })).rejects.toMatchObject({ status: 403 });
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(2);
    expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
  });
  it.each(["task.create", "task.update"] as const)("rejects an idle Muse delegation cycle through %s without effects", async command => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: MUSE_TASK_ACCESS_CLIENT_VERSION });
    const wakeup = vi.fn().mockResolvedValue(null);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: vi.fn() } });
    const [delegator] = await db.insert(agents).values({ companyId: f.company.id, name: "Delegating agent",
      role: "engineer", status: "active", adapterType: "process" }).returning();
    const [parent] = await db.insert(issues).values({ companyId: f.company.id, title: "Open delegated task", status: "todo",
      createdByAgentId: delegator.id, assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId }).returning();
    const [child] = command === "task.update" ? await db.insert(issues).values({ companyId: f.company.id,
      title: "Initially unassigned", status: "todo", parentId: parent.id, responsibleUserId: f.operatorId }).returning() : [];
    const base = { version: 1, requestId: randomUUID(), assigneeAgentId: delegator.id } as const;
    const change = child ? { ...base, command: "task.update", issueId: child.id } as const
      : { ...base, command: "task.create", title: "Send back the same work", parentId: parent.id } as const;
    await expect(f.broker.act(f.subject, change)).rejects.toMatchObject({ status: 409,
      details: { code: "delegation_cycle" } });
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(child ? 2 : 1);
    if (child) {
      const [saved] = await db.select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status }).from(issues).where(eq(issues.id, child.id));
      expect(saved).toEqual({ assigneeAgentId: null, status: "todo" });
    }
    expect(wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id))).toHaveLength(0);
    expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
  });
  it("creates an assigned turn intake atomically before requesting ordinary admission",async()=>{
    const f=await fixture(),wakeup=vi.fn().mockImplementation(async(agentId,options)=>{
      const [issue]=await db.select().from(issues).where(eq(issues.id,options.payload.issueId));
      expect(agentId).toBe(f.agent.id);expect(issue.assigneeAgentId).toBe(f.agent.id);expect(issue.responsibleUserId).toBe(f.operatorId);return null;
    });
    museRunnerBroker(db,{heartbeat:{wakeup,cancelRun:vi.fn()}});
    const command={version:1 as const,command:"turn.request" as const,requestId:randomUUID(),prompt:"Research ordinary intake"};
    await expect(f.broker.act(f.subject,command)).rejects.toMatchObject({status:503, details:{code:"muse_admission_unresolved"}});
    expect(wakeup).toHaveBeenCalledTimes(1);
    await expect(f.broker.act(f.subject,{...command,prompt:"Changed intake"})).rejects.toThrow("changed input");
    expect(await db.select().from(issues).where(eq(issues.companyId,f.company.id))).toHaveLength(1);
  });
  it.each(["failed", "cancelled"] as const)("recovers a %s Muse run over HTTP when only the request UUID case changes", async status => {
    const f = await oauthFixture(true);
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const wakeup = vi.fn(heartbeat.wakeup);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 120_000) }).where(eq(bindings.id, f.binding.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "One request", status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId,
    }).returning();
    const app = transport();
    const post = (requestId: string, issueId = task.id) => request(app).post("/api/muse/v1/commands")
      .set("Authorization", "Bearer " + f.tokens!.access_token).send({ version: 1, command: "work.request", issueId, requestId });
    const id = "abCdef12-4567-489a-bcdE-1234567890aB";
    const { body } = await post(id).expect(200);
    expect(body).toMatchObject({ status: "requested", issueId: task.id, runId: expect.any(String) });
    await db.update(heartbeatRuns).set({ status, finishedAt: new Date() }).where(eq(heartbeatRuns.id, body.runId));
    const retry = await post(id.toUpperCase()).expect(200);
    expect(retry.body).toEqual({ ...body, status: "admission_failed", admissionStatus: status });
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id));
    expect(wake.idempotencyKey).toBe(`muse-work:${f.binding.id}:1:${id.toLowerCase()}`);
    expect(wake.payload?.museRequestId).toBe(id.toLowerCase());
    await post(id.toLowerCase(), randomUUID()).expect(409);
    await db.update(bindings).set({ revokedAt: new Date() }).where(eq(bindings.id, f.binding.id));
    await post(id.toLowerCase()).expect(401);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(1);
  });
  it("recovers an older mixed-case Muse work UUID through the work key index without an idle reservation", async () => {
    const f = await fixture(), heartbeat = heartbeatService(db, { runtimeEnv: {} }), wakeup = vi.fn(heartbeat.wakeup);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 120_000) }).where(eq(bindings.id, f.binding.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "Old request", status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId,
    }).returning();
    const requestId = "FeDcba01-aBCD-4ef1-a2b3-F0123456789A";
    const command = { version: 1, command: "work.request", issueId: task.id, requestId } as const;
    const save = (id: string) => db.insert(agentWakeupRequests).values({
      companyId: f.company.id, agentId: f.agent.id, source: "assignment", status: "cancelled",
      requestedByActorType: "agent", requestedByActorId: f.agent.id, idempotencyKey: `muse-work:${f.binding.id}:1:${id}`,
      payload: { issueId: task.id, museRequestId: id, museBindingId: f.binding.id, museBindingGeneration: 1,
        museRequestDigest: externalOperationDigest("tool", { command: { ...command, requestId: id } }) },
    });
    await save(requestId);
    const retry = { ...command, requestId: requestId.toLowerCase() };
    const neighbors = await db.insert(companies).values(Array.from({ length: 52 }, () => ({
      name: "Small company", issuePrefix: randomUUID(),
    }))).returning({ id: companies.id });
    const otherAgents = await db.insert(agents).values([...neighbors, f.company].map(company => ({
      companyId: company.id, name: "Other worker",
    }))).returning({ id: agents.id, companyId: agents.companyId });
    await db.insert(agentWakeupRequests).values(otherAgents.map(agent => ({
      companyId: agent.companyId, agentId: agent.id, source: "assignment", status: "completed",
      idempotencyKey: `muse-work:${f.binding.id}:1:${retry.requestId}`,
    })));
    await db.execute(sql`insert into agent_wakeup_requests (company_id, agent_id, source, status, idempotency_key)
      select ${f.company.id}, ${f.agent.id}, 'assignment', 'completed',
        ${`muse-work:${f.binding.id}:1:fe`} || substr(gen_random_uuid()::text, 3) from generate_series(1, 4096)`);
    await db.execute(sql`analyze agent_wakeup_requests`);
    const { result, queries } = await captureClientQueries(db, () => f.broker.act(f.subject, retry));
    const lookup = queries.find(({ query }) => query.includes('from "agent_wakeup_requests"') && query.includes("idempotency_key"));
    expect(lookup).toBeDefined();
    const plan = await explainGenericPlan(db, lookup!);
    expect(plan).toContainEqual(expect.objectContaining({ index: "agent_wakeup_requests_external_work_key_idx" }));
    expect(plan.every(node => node.removed < 10)).toBe(true);
    expect(result).toEqual({
      status: "admission_failed", admissionStatus: "cancelled", issueId: task.id, runId: null,
    });
    await expect(f.broker.act(f.subject, { ...retry, issueId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await expect(f.broker.act(f.subject, { version: 1, command: "task.create", requestId: retry.requestId, title: "No" }))
      .rejects.toMatchObject({ status: 409 });
    await save(requestId.toUpperCase());
    await expect(f.broker.act(f.subject, command)).rejects.toMatchObject({ status: 409 });
    expect(wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(0);
    expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.bindingId, f.binding.id))).toHaveLength(0);
  });
  it.each(["uppercase", "mixed"])("keeps the saved Muse work key when an older reservation is interrupted before enqueue (%s)", async (format) => {
    const f = await fixture();
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "Unfinished request", status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId,
    }).returning();
    const requestId = format === "uppercase" ? randomUUID().toUpperCase() : "aB45cd91-4F00-4781-98af-abcDEf123456";
    const original = { version: 1, command: "work.request", issueId: task.id, requestId } as const;
    await db.insert(museIdleReceipts).values({
      companyId: f.company.id, bindingId: f.binding.id, bindingGeneration: 1, requestId,
      digest: externalOperationDigest("tool", { command: original }), outcome: { status: "reserved", issueId: task.id },
    });
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const wakeup = vi.fn(heartbeat.wakeup);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, f.agent.id));
    const lower = { ...original, requestId: requestId.toLowerCase() };
    if (format === "mixed") {
      await expect(f.broker.act(f.subject, lower)).rejects.toMatchObject({
        status: 409, details: { code: "muse_reservation_conflict" }, message: expect.stringContaining("original UUID spelling"),
      });
      await expect(f.broker.act(f.subject, { ...original, issueId: randomUUID() })).rejects.toMatchObject({ status: 409 });
      expect(wakeup).not.toHaveBeenCalled();
    }
    const retry = await f.broker.act(f.subject, format === "mixed" ? original : lower);
    expect(retry).toMatchObject({ status: "admission_failed", admissionStatus: "skipped" });
    expect(await f.broker.act(f.subject, original)).toEqual(retry);
    expect(await f.broker.act(f.subject, lower)).toEqual(retry);
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup.mock.calls[0][1]?.idempotencyKey).toBe(`muse-work:${f.binding.id}:1:${requestId}`);
  });
  it("atomically reserves a work identity across competing issue locks and replays its original run",async()=>{
    // This fixture exercises ordinary admission independently of a managed worktree env.
    const f=await active(),heartbeat=heartbeatService(db,{runtimeEnv:{}}),wakeup=vi.fn(heartbeat.wakeup);
    museRunnerBroker(db,{heartbeat:{wakeup,cancelRun:heartbeat.cancelRun}});
    await db.update(companies).set({defaultResponsibleUserId:f.operatorId}).where(eq(companies.id,f.company.id));
    await db.update(agents).set({runtimeConfig:{heartbeat:{maxConcurrentRuns:20,wakeOnDemand:true}}}).where(eq(agents.id,f.agent.id));
    const task=async(title:string)=>(await db.insert(issues).values({companyId:f.company.id,title,status:"todo",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning())[0]!;
    const first=await task("First request"),second=await task("Changed request"),requestId=randomUUID();
    const commands=[first,second].map(issue=>({version:1 as const,command:"work.request" as const,requestId,issueId:issue.id}));
    try {
      const race=await Promise.allSettled(commands.map(command=>f.broker.act(f.subject,command)));
      expect(race.filter(r=>r.status==="fulfilled")).toHaveLength(1);expect(race.filter(r=>r.status==="rejected")).toHaveLength(1);
      const receipts=await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId,f.agent.id),eq(agentWakeupRequests.idempotencyKey,`muse-work:${f.binding.id}:1:${requestId}`)));
      expect(receipts).toHaveLength(1);const receipt=receipts[0],command=commands.find(c=>c.issueId===receipt.payload?.issueId)!;
      expect(receipt.payload?.museRequestDigest).toBe(externalOperationDigest("tool",{command}));expect(receipt.runId).toBeTruthy();
      const [run]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,receipt.runId!));expect(run.contextSnapshot?.issueId).toBe(command.issueId);expect(run.status).toBe("queued");
      const response=(race.find(r=>r.status==="fulfilled") as PromiseFulfilledResult<Record<string,unknown>>).value;
      wakeup.mockClear();
      expect(await Promise.all(Array.from({length:3},()=>f.broker.act(f.subject,command)))).toEqual([response,response,response]);
      await db.update(heartbeatRuns).set({status:"succeeded",finishedAt:new Date()}).where(eq(heartbeatRuns.id,run.id));
      await db.update(issues).set({status:"done"}).where(eq(issues.id,command.issueId));
      expect(await f.broker.act(f.subject,command)).toEqual(response);expect(wakeup).not.toHaveBeenCalled();
      await expect(f.broker.act(f.subject,commands.find(c=>c.issueId!==command.issueId)!)).rejects.toThrow("changed input");
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId,f.agent.id))).toHaveLength(2);
    }finally{await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.agentId,f.agent.id));await f.detach();}
  },30000);
  it.each(["backlog", "revoked"] as const)("rechecks Muse work admission under the issue lock after a %s change", async change => {
    const f = await fixture();
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 120_000) }).where(eq(bindings.id, f.binding.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "Admission race", status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId,
    }).returning();
    const wakeup: typeof heartbeat.wakeup = async (agentId, options) => {
      if (change === "backlog") await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, task.id));
      else await db.update(bindings).set({ revokedAt: new Date() }).where(eq(bindings.id, f.binding.id));
      return heartbeat.wakeup(agentId, options);
    };
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    const command = { version: 1, command: "work.request", issueId: task.id, requestId: randomUUID() } as const;
    await expect(f.broker.act(f.subject, command)).rejects.toMatchObject({ status: change === "backlog" ? 409 : 403 });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id))).toHaveLength(0);
  });
  it("explains Muse pause recovery without releasing ownership, changing review or retrying work", async () => {
    const f = await fixture();
    await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const wakeup = vi.fn(heartbeat.wakeup);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    const companyId = f.company.id;
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const [task] = await db.insert(issues).values({ companyId, title: "Paused work", status: "todo",
      responsibleUserId: f.operatorId }).returning();
    const issueId = task.id, holdId = randomUUID();
    await db.insert(issueTreeHolds).values({ id: holdId, companyId, rootIssueId: issueId, mode: "pause", status: "active" });
    await db.insert(issueTreeHoldMembers).values({ companyId, holdId, issueId, depth: 0, issueTitle: task.title, issueStatus: task.status });
    const url = `https://paperclip.example/${f.company.issuePrefix}/issues/${issueId}`;
    const assign = { version: 1, command: "task.update", requestId: randomUUID(), issueId, assigneeAgentId: f.agent.id } as const;
    const saved = await f.broker.act(f.subject, assign);
    expect(saved).toMatchObject({ status: "updated", url, assigneeAgentId: f.agent.id,
      wakeAdmission: { status: "failed", reason: "issue_tree_hold_active", recovery: expect.stringContaining("Resume task") } });
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const move = { version: 1, command: "task.update", requestId: randomUUID(), issueId, status: "backlog" } as const;
    await expect(f.broker.act(f.subject, move)).rejects.toMatchObject({ status: 409, details: { code: "MUSE_ACTIVE_EXECUTION" } });
    const command = { version: 1, command: "work.request", issueId, requestId: randomUUID() } as const;
    const receipt = await f.broker.act(f.subject, command);
    expect(receipt).toMatchObject({ status: "admission_failed", issueId, admissionStatus: "skipped", runId: null,
      reason: "issue_tree_hold_active", url, recovery: expect.stringContaining("Resume subtree") });
    const read = { version: 1, query: "task.read", issueId } as const;
    await expect(f.broker.inspect(f.subject, read)).resolves.toMatchObject({ task: { url, recovery: expect.stringContaining("Resume work") } });
    await db.update(issueTreeHolds).set({ status: "released", releasedAt: new Date() }).where(eq(issueTreeHolds.id, holdId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    const [review] = await db.insert(approvals).values({ companyId, type: "approve_plan", status: "pending", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId: review.id });
    await expect(f.broker.act(f.subject, { ...move, requestId: randomUUID() }))
      .rejects.toMatchObject({ status: 403, details: { code: "MUSE_REVIEW_REQUIRED" } });
    await expect(f.broker.act(f.subject, command)).resolves.toEqual(receipt);
    await expect(f.broker.act(f.subject, assign)).resolves.toEqual(saved);
    expect(wakeup).toHaveBeenCalledTimes(2);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(0);
    expect(await db.select().from(issues).where(eq(issues.companyId, companyId))).toMatchObject([{ id: issueId, status: "todo" }]);
  });
  it("retains the workspace refusal for an eligible Muse work request", async () => {
    const f = await fixture();
    const settings = instanceSettingsService(db);
    const previous = (await settings.getExperimental()).enableIsolatedWorkspaces;
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    const wakeup = vi.fn(heartbeat.wakeup);
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: heartbeat.cancelRun } });
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 120_000) }).where(eq(bindings.id, f.binding.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Projectless isolated worktree",
      status: "todo", workMode: "standard", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId,
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } } }).returning();
    try {
      await settings.updateExperimental({ enableIsolatedWorkspaces: true });
      const command = { version: 1, command: "work.request", issueId: task.id, requestId: randomUUID() } as const;
      const admission = { status: "admission_failed", issueId: task.id, runId: null, admissionStatus: "skipped" };
      await expect(f.broker.act(f.subject, command)).resolves.toEqual(admission);
      await expect(f.broker.act(f.subject, command)).resolves.toEqual(admission);
      expect(wakeup).toHaveBeenCalledTimes(1);
      expect(await db.select({ id: issues.id, status: issues.status }).from(issues).where(eq(issues.companyId, f.company.id)))
        .toEqual([{ id: task.id, status: "blocked" }]);
      expect(await db.select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason, runId: agentWakeupRequests.runId })
        .from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id)))
        .toEqual([{ status: "skipped", reason: "workspace_worktree_requires_project", runId: null }]);
      const comments = await db.select({ body: issueComments.body }).from(issueComments).where(eq(issueComments.issueId, task.id));
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain("workspace_worktree_requires_project");
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id))).toHaveLength(0);
    } finally {
      await settings.updateExperimental({ enableIsolatedWorkspaces: previous });
    }
  });
  it("retries a rolled-back Muse admission after binding contention using the original receipt", async () => {
    const f = await fixture();
    const service = heartbeatService(db, { runtimeEnv: {} });
    await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 120_000) }).where(eq(bindings.id, f.binding.id));
    await db.update(companies).set({ defaultResponsibleUserId: f.operatorId }).where(eq(companies.id, f.company.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
    const wakeup = vi.fn(service.wakeup).mockImplementationOnce((agentId, options) => db.transaction(async owner => {
      await owner.select({ id: bindings.id }).from(bindings).where(eq(bindings.id, f.binding.id)).for("update");
      return service.wakeup(agentId, options);
    }));
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: service.cancelRun } });
    const command = { version: 1, command: "turn.request", requestId: randomUUID(), prompt: "Contended intake" } as const;
    const result = await f.broker.act(f.subject, command);
    expect(result).toMatchObject({ status: "requested", runId: expect.any(String) });
    expect(wakeup).toHaveBeenCalledTimes(2);
    const first = wakeup.mock.calls[0][1]!.durableMuseRequest!;
    expect(wakeup.mock.calls[1][1]!.durableMuseRequest).toMatchObject({ id: first.id, idempotencyKey: first.idempotencyKey,
      requestedAt: first.requestedAt, requestDigest: first.requestDigest });
    await expect(f.broker.act(f.subject, command)).resolves.toEqual(result);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id))).toMatchObject([{ id: first.id, runId: result.runId }]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(1);
  }, 30000);
  it("keeps concurrent turn retries on one assigned intake and one durable wake",async()=>{
    // This fixture exercises ordinary admission independently of a managed worktree env.
    const f=await fixture(),heartbeat=heartbeatService(db,{runtimeEnv:{}}),wakeup=vi.fn(heartbeat.wakeup);
    // Prevent real launch without creating a simultaneous assignment. The
    // ordinary stale-receiver policy keeps this new request in the queue.
    await db.update(bindings).set({receiverContactAt:new Date(Date.now()-120_000)}).where(eq(bindings.id,f.binding.id));
    museRunnerBroker(db,{heartbeat:{wakeup,cancelRun:heartbeat.cancelRun}});
    await db.update(companies).set({defaultResponsibleUserId:f.operatorId}).where(eq(companies.id,f.company.id));
    await db.update(agents).set({runtimeConfig:{heartbeat:{maxConcurrentRuns:20,wakeOnDemand:true}}}).where(eq(agents.id,f.agent.id));
    const command={version:1 as const,command:"turn.request" as const,requestId:randomUUID(),prompt:"One ordinary turn intake"};
    try {
      const responses=await Promise.all([command.requestId, command.requestId.toUpperCase(), command.requestId]
        .map(requestId => f.broker.act(f.subject, { ...command, requestId })));
      expect(responses).toEqual([responses[0],responses[0],responses[0]]);
      const intake=await db.select().from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.title,command.prompt)));
      expect(intake).toHaveLength(1);expect(intake[0].assigneeAgentId).toBe(f.agent.id);
      const rows=await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId,f.agent.id),eq(agentWakeupRequests.idempotencyKey,`muse-work:${f.binding.id}:1:${command.requestId}`)));
      expect(rows).toHaveLength(1);expect(rows[0].payload?.museRequestDigest).toBe(externalOperationDigest("tool",{command}));expect(rows[0].runId).toBe(responses[0].runId);
      wakeup.mockClear();expect(await f.broker.act(f.subject,command)).toEqual(responses[0]);expect(wakeup).not.toHaveBeenCalled();
      await expect(f.broker.act(f.subject,{version:1,command:"work.request",issueId:intake[0].id,requestId:command.requestId})).rejects.toThrow("changed input");
      await expect(f.broker.act(f.subject,{...command,prompt:"Changed turn prompt"})).rejects.toThrow("changed input");expect(wakeup).not.toHaveBeenCalled();
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId,f.agent.id))).toHaveLength(1);
    }finally{await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.agentId,f.agent.id));}
  },30000);
  it("keeps Muse work, turns and direct mutations in one request namespace before any effect", async () => {
    const f = await fixture();
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "Existing", status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.operatorId,
    }).returning();
    const wakeup = vi.fn().mockImplementation(async (agentId, options) => {
      await db.insert(agentWakeupRequests).values({
        id: options.durableMuseRequest.id, companyId: f.company.id, agentId, source: "assignment", status: "skipped",
        requestedByActorType: "agent", requestedByActorId: f.agent.id, idempotencyKey: options.idempotencyKey, payload: options.payload,
      });
      return null;
    });
    museRunnerBroker(db, { heartbeat: { wakeup, cancelRun: vi.fn() } });
    const work = { version: 1, command: "work.request", issueId: task.id, requestId: randomUUID() } as const;
    for (let i = 0; i < 2; i++) {
      await expect(f.broker.act(f.subject, work)).resolves.toMatchObject({ status: "admission_failed", admissionStatus: "skipped" });
    }
    const change = { version: 1, command: "task.create", requestId: randomUUID(), title: "Just one requested change" } as const;
    await f.broker.act(f.subject, change);
    await expect(f.broker.act(f.subject, { ...work, requestId: change.requestId })).rejects.toMatchObject({ status: 409 });
    await expect(f.broker.act(f.subject, { ...change, requestId: work.requestId })).rejects.toMatchObject({ status: 409 });
    await expect(f.broker.act(f.subject, { version: 1, command: "turn.request", requestId: work.requestId, prompt: "No intake" })).rejects.toMatchObject({ status: 409 });
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(await db.select().from(issues).where(eq(issues.companyId, f.company.id))).toHaveLength(2);
  });
  it("does not enqueue a replacement for an older receipt without an exact payload digest",async()=>{
    const f=await fixture(),wakeup=vi.fn();museRunnerBroker(db,{heartbeat:{wakeup,cancelRun:vi.fn()}});
    const [issue]=await db.insert(issues).values({companyId:f.company.id,title:"Old receipt",status:"todo",assigneeAgentId:f.agent.id,responsibleUserId:f.operatorId}).returning();
    const command={version:1 as const,command:"work.request" as const,issueId:issue.id,requestId:randomUUID()};
    await db.insert(agentWakeupRequests).values({companyId:f.company.id,agentId:f.agent.id,source:"assignment",requestedByActorType:"agent",requestedByActorId:f.agent.id,idempotencyKey:`muse-work:${f.binding.id}:1:${command.requestId}`,payload:{issueId:issue.id,museRequestId:command.requestId}});
    await expect(f.broker.act(f.subject,command)).rejects.toThrow("changed input");
    await expect(f.broker.act(f.subject,{ ...command, requestId: command.requestId.toUpperCase() })).rejects.toThrow("changed input");
    expect(wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId,f.agent.id))).toHaveLength(1);
  });
  it("admits one authenticated claim and keeps claimed/native accepted times distinct",async()=>{
    const f=await active();try {
      const requestId=randomUUID(),claim={version:1 as const,command:"accept" as const,assignmentId:f.assignment.id,requestId};
      expect((await f.broker.act(f.subject,claim)).status).toBe("accepted");expect(f.sent).toHaveLength(1);
      expect((await f.broker.act(f.subject,claim)).status).toBe("accepted");expect(f.sent).toHaveLength(1);
      await expect(f.broker.act(f.subject,{...claim,requestId:randomUUID()})).rejects.toThrow("claimed");
      const [a]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));expect(a.claimedAt).toBeInstanceOf(Date);expect(a.nativeAcceptedAt).toBeInstanceOf(Date);
      await expect(db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)))).rejects.toMatchObject({details:{code:"external_agent_overlap"}});
    }finally{await f.detach();}
  });

  it.each([
    ["oauth","accept"],["oauth","tool"],["legacy","accept"],["legacy","tool"],
  ] as const)("rechecks exact %s access after native %s waits for admission",async(source,action)=>{
    const oauth=source==="oauth"?await oauthFixture(true):undefined;
    const f=await active(oauth??await fixture());
    try {
      if(action==="tool")await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const requestId=randomUUID();
      const command=action==="accept"
        ? {version:1 as const,command:"accept" as const,assignmentId:f.assignment.id,requestId}
        : {version:1 as const,command:"tool" as const,assignmentId:f.assignment.id,requestId,name:"get_task_history",arguments:{}};
      const [before]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      const heldBefore=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const sentBefore=f.sent.length;
      let outcome:Promise<{value?:unknown;error?:unknown}>|undefined;
      await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,async()=>{
        await tx.select().from(bindings).where(eq(bindings.id,f.binding.id)).for("update");
        outcome=f.broker.act(f.subject,command).then(value=>({value}),error=>({error}));
        // The caller passed the initial exact-token check and now really waits
        // on the production admission lock. Only its presented access expires.
        await expect.poll(async()=>{const rows=await db.execute(sql`select count(*)::int as count from pg_stat_activity where datname=current_database() and lower(wait_event)='advisory'`);return Number(rows[0]?.count??0);},{timeout:5000,interval:25}).toBeGreaterThan(0);
        if(source==="oauth")await tx.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
        else await tx.update(museCredentials).set({expiresAt:new Date(Date.now()-1)}).where(eq(museCredentials.id,f.subject.credentialId));
      }));
      expect((await outcome!).error).toBeDefined();
      expect(await db.select().from(operations).where(eq(operations.requestId,requestId))).toHaveLength(0);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual(before);
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(heldBefore);
      expect(f.sent).toHaveLength(sentBefore);
      const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      expect((await inspectMuseConnectionCredential(db,binding,source==="oauth"?oauthResource:undefined)).state).toBe("active");
      // A normal refresh can retry the same still-unreserved command exactly
      // once; the access check must not turn into a refresh-family denial.
      const fresh=oauth
        ? await f.identity.authenticateOAuthAccess((await oauth.oauth.token({grant_type:"refresh_token",client_id:oauth.client.client_id,refresh_token:oauth.tokens!.refresh_token})).access_token,oauthOrigin)
        : await f.identity.authenticate((await f.identity.refresh(f.credentials.refreshToken)).accessToken);
      expect(await f.broker.act(fresh,command)).toMatchObject({status:action==="accept"?"accepted":"completed"});
      expect(await db.select().from(operations).where(eq(operations.requestId,requestId))).toHaveLength(1);
      expect(f.sent).toHaveLength(sentBefore+1);
    }finally{await f.detach();}
  });
  it("recovers a durably admitted command after normal OAuth access rotation",async()=>{
    const oauth=await oauthFixture(true),f=await active(oauth),requestId=randomUUID();
    await f.detach();let detach:()=>Promise<void>|void=()=>{};
    try {
      expect(await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId})).toMatchObject({status:"pending"});
      const [reserved]=await db.select().from(operations).where(eq(operations.requestId,requestId));expect(reserved.status).toBe("reserved");expect(f.sent).toHaveLength(0);
      const rotated=await oauth.oauth.token({grant_type:"refresh_token",client_id:oauth.client.client_id,refresh_token:oauth.tokens!.refresh_token});
      const fresh=await f.identity.authenticateOAuthAccess(rotated.access_token,oauthOrigin);
      // Refresh rotates its own family member; an older access can remain
      // valid until its TTL. Model that TTL elapsing after durable admission.
      await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
      await expect(assertMuseSubjectCredential(db,f.subject,oauthResource)).rejects.toThrow();
      detach=await f.port.attach(async command=>{f.sent.push(command);await f.port.settle({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId:command.requestId,outcome:{status:"accepted"}}});},undefined,true);
      await expect.poll(async()=>(await db.select().from(operations).where(eq(operations.id,reserved.id)))[0].status).toBe("settled");
      expect(f.sent).toHaveLength(1);
      expect(await f.broker.inspect(fresh,{version:1,query:"operation.receipt",assignmentId:f.assignment.id,requestId})).toMatchObject({status:"accepted"});
      const [claimed]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));expect(claimed.claimedAt).toBeInstanceOf(Date);expect(claimed.nativeAcceptedAt).toBeInstanceOf(Date);
    }finally{await detach();}
  });
  it.each([false,true])("excludes fenced historical answers from pending health while retaining stop barriers:effects=%s",async(nativeEffectsUnknown)=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const requestId="cancelled_question",response={schema:"paperclip.question_response.v1",answers:[]},inputDigest=digestPaperclipSemanticContent({requestId,turnId:f.ref.turnId,response});
      await f.port.inputAvailable({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,turnId:f.ref.turnId,inputDigest,response}});
      const [answer]=await db.select().from(museInputDeliveries).where(eq(museInputDeliveries.assignmentId,f.assignment.id));
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.pendingInputs).toBe(1);
      if(nativeEffectsUnknown)await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"pending",command:{action:"tool"},status:"pending"});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      const stopped=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      expect(stopped.pendingInputs).toBe(0);expect(stopped.stop.nativeEffectsUnknown).toBe(nativeEffectsUnknown);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0].workerUnknown).toBe(true);
      await expect(f.broker.act(f.subject,{version:1,command:"consume_input",assignmentId:f.assignment.id,requestId:randomUUID(),nativeRequestId:requestId,inputDigest,continuationReceiptId:randomUUID(),continuationPersisted:true})).rejects.toThrow();
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:stopped.stop.boundary!,expectedRevision:stopped.stop.bindingRevision!,workerStopped:true});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(hold.workerUnknown).toBe(false);expect(hold.nativeEffectsUnknown).toBe(nativeEffectsUnknown);
      const admission=db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)));
      if(nativeEffectsUnknown){expect(hold.releasedAt).toBeNull();await expect(admission).rejects.toMatchObject({details:{code:"external_agent_overlap"}});}
      else {expect(hold.releasedAt).toBeInstanceOf(Date);await expect(admission).resolves.toBeUndefined();}
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.pendingInputs).toBe(0);
      expect((await db.select().from(museInputDeliveries).where(eq(museInputDeliveries.id,answer.id)))[0]).toEqual(answer);expect(answer.consumedAt).toBeNull();
    }finally{await f.detach();}
  });

  it("persists canonical input before ACK and separates client proof from exact native input",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const requestId="native_question",response={schema:"paperclip.question_response.v1",answers:[]},inputDigest=digestPaperclipSemanticContent({requestId,turnId:f.ref.turnId,response});
      await f.port.inputAvailable({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,turnId:f.ref.turnId,inputDigest,response}});
      expect(await db.select().from(museInputDeliveries).where(eq(museInputDeliveries.assignmentId,f.assignment.id))).toHaveLength(1);
      await expect(f.broker.act(f.subject,{version:1,command:"finish",assignmentId:f.assignment.id,requestId:randomUUID(),result:{}})).rejects.toThrow("input");
      const proof=randomUUID();await f.broker.act(f.subject,{version:1,command:"consume_input",assignmentId:f.assignment.id,requestId:randomUUID(),nativeRequestId:requestId,inputDigest,continuationReceiptId:proof,continuationPersisted:true});
      expect(f.sent.at(-1)?.input).toEqual({requestId,inputDigest});expect((await db.select().from(museInputDeliveries).where(eq(museInputDeliveries.assignmentId,f.assignment.id)))[0].continuationReceiptId).toBe(proof);
    }finally{await f.detach();}
  });
  it("accepts exact connected OAuth cleanup and rejects revoked OAuth replay",async()=>{
    const oauth=await oauthFixture(true),f=await active(oauth);try {
      expect(await db.select().from(museCredentials).where(eq(museCredentials.bindingId,f.binding.id))).toEqual([]);
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"oauth-cleanup-pending",command:{action:"tool"},status:"pending"});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [before]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const inspect=await request(transport()).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,command:"control.inspect"});
      expect(inspect.status).toBe(200);expect(inspect.body).toMatchObject({boundaries:[{boundary:before.stopBoundary,nativeEffectsUnknown:true}],externalStopConfirmed:false});
      const report={version:1,command:"worker.quiescent",boundary:before.stopBoundary,requestId:randomUUID()};
      const response=await request(transport()).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send(report);
      expect(response.status).toBe(200);expect(response.body).toMatchObject({status:"worker_reported",externalStopConfirmed:false,nativeEffectsUnknown:true});
      const [after]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,before.id));
      expect(after.workerReportedAt).toBeInstanceOf(Date);expect(after).toMatchObject({workerUnknown:true,nativeEffectsUnknown:true,releasedAt:null});
      await oauth.oauth.revokeToken(oauth.tokens!.refresh_token!,oauth.client.client_id);
      expect((await request(transport()).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send(report)).status).toBe(401);
      await expect(f.broker.cleanup(f.subject,{command:"worker.quiescent",boundary:before.stopBoundary!,requestId:report.requestId})).rejects.toThrow();
    }finally{await f.detach();}
  });
  it("fences an unclaimed OAuth offer without a cleanup hold or revoking ordinary connection authority",async()=>{
    const oauth=await oauthFixture(true),f=await active(oauth);
    let replacement:Awaited<ReturnType<typeof active>>|undefined;
    try {
      expect(f.assignment).toMatchObject({status:"offered",claimedAt:null,nativeAcceptedAt:null});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});

      const [fenced]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      expect(fenced).toMatchObject({status:"fenced",claimedAt:null,nativeAcceptedAt:null});
      expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual([]);
      expect(await db.select().from(operations).where(eq(operations.assignmentId,f.assignment.id))).toEqual([]);
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.liveAssignments).toBe(0);

      const inspection=await request(transport()).post("/api/muse/v1/cleanup")
        .set("Authorization","Bearer "+oauth.tokens!.access_token)
        .send({version:1,command:"control.inspect"});
      expect(inspection.status).toBe(403);
      const fakeReport=await request(transport()).post("/api/muse/v1/cleanup")
        .set("Authorization","Bearer "+oauth.tokens!.access_token)
        .send({version:1,command:"worker.quiescent",boundary:{bindingId:f.binding.id,generation:f.binding.generation,
          assignmentId:f.assignment.id,runId:f.runId,turnId:f.ref.turnId,assignmentRevision:f.assignment.revision,
          stopNonce:randomUUID(),operationBoundary:null},requestId:randomUUID()});
      expect(fakeReport.status).toBe(409);

      const ordinary=await request(transport()).post("/api/muse/v1/queries")
        .set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,query:"identify"});
      expect(ordinary.status).toBe(200);
      expect(ordinary.body).toMatchObject({bindingId:f.binding.id,agentId:f.agent.id});

      replacement=await active(f);
      expect(replacement.assignment).toMatchObject({status:"offered",claimedAt:null});
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.liveAssignments).toBe(1);
    }finally{await replacement?.detach();await f.detach();}
  });
  it.each(["expired older hold","released older hold","Dot older hold","live older assignment"])("scopes connected OAuth cleanup to its current boundary despite %s",async(kind)=>{
    const oauth=await oauthFixture(true),f=await active(oauth);try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [current]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const [olderAssignment]=await db.insert(assignments).values({...f.assignment,id:randomUUID(),turnId:"older_"+randomUUID(),status:kind==="live older assignment"?"accepted":"fenced"}).returning();
      const boundary={...current.stopBoundary!,assignmentId:olderAssignment.id,turnId:olderAssignment.turnId,stopNonce:randomUUID()};
      const [older]=await db.insert(externalAgentHolds).values({companyId:f.company.id,agentId:f.agent.id,provider:kind==="Dot older hold"?"openai_dot":"muse",bindingId:f.binding.id,bindingGeneration:1,assignmentId:olderAssignment.id,runId:f.runId,stopBoundary:boundary,releasedAt:kind==="released older hold"?new Date():null}).returning();
      await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:1,assignmentId:olderAssignment.id,kind:"authority_revoked",sourceEventId:randomUUID(),references:{boundary},createdAt:kind==="expired older hold"?new Date(Date.now()-25*60*60_000):new Date()});
      const inspect=await request(transport()).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,command:"control.inspect"});
      expect(inspect.status).toBe(200);expect(inspect.body).toMatchObject({boundaries:[{boundary:current.stopBoundary}],externalStopConfirmed:false});
      const report=await request(transport()).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,command:"worker.quiescent",boundary,requestId:randomUUID()});
      expect(report.status).toBe(409);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,older.id)))[0]).toEqual(older);
    }finally{await f.detach();}
  });
  it("bounds connected OAuth cleanup by the earliest exact fence receipt without sliding its deadline",async()=>{
    const oauth=await oauthFixture(true),f=await active(oauth);try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [receipt]=await db.select().from(mailbox).where(and(eq(mailbox.assignmentId,f.assignment.id),eq(mailbox.kind,"authority_revoked")));
      await db.update(mailbox).set({createdAt:new Date(Date.now()-25*60*60_000)}).where(eq(mailbox.id,receipt.id));
      await db.update(externalAgentHolds).set({updatedAt:new Date()}).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await db.update(assignments).set({lastActivityAt:new Date()}).where(eq(assignments.id,f.assignment.id));
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      expect(await db.select().from(mailbox).where(and(eq(mailbox.assignmentId,f.assignment.id),eq(mailbox.kind,"authority_revoked")))).toHaveLength(2);
      const response=await request(transport()).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,command:"control.inspect"});
      expect(response.status).toBe(403);
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.credentialState).toBe("active");
    }finally{await f.detach();}
  });
  it.each(["expired access","used access","revoked grant","expired refresh family","wrong resource","binding generation","operator changed"])("revalidates connected OAuth cleanup before stale-subject effects: %s",async(reason)=>{
    const oauth=await oauthFixture(true),f=await active(oauth);try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      if(reason==="expired access")await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
      if(reason==="used access")await db.update(mcpOauthTokens).set({usedAt:new Date()}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
      if(reason==="revoked grant")await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.subject.grantId!));
      if(reason==="expired refresh family")await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(mcpOauthTokens.grantId,f.subject.grantId!),eq(mcpOauthTokens.kind,"refresh")));
      if(reason==="wrong resource")await db.update(mcpOauthGrants).set({resource:oauthOrigin+"/api/mcp"}).where(eq(mcpOauthGrants.id,f.subject.grantId!));
      if(reason==="binding generation")await db.update(bindings).set({generation:2}).where(eq(bindings.id,f.binding.id));
      if(reason==="operator changed")await db.update(bindings).set({operatorId:randomUUID()}).where(eq(bindings.id,f.binding.id));
      await expect(f.broker.cleanup(f.subject,{command:"control.inspect"})).rejects.toThrow();
      await expect(f.broker.cleanup(f.subject,{command:"worker.quiescent",boundary:hold.stopBoundary!,requestId:randomUUID()})).rejects.toThrow();
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,hold.id)))[0]).toEqual(hold);
    }finally{await f.detach();}
  });

  it("allows connected legacy fenced cleanup without granting normal or detector authority",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      // Acceptance precedes the fence: the hold's creation time is not its cleanup deadline.
      await db.update(externalAgentHolds).set({createdAt:new Date(Date.now()-48*60*60_000)}).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"cleanup-pending",command:{action:"tool"},status:"pending"});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      expect(binding.revokedAt).toBeNull();
      const [before]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const subject=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup");
      await expect(f.identity.authenticate(f.credentials.cleanupToken)).rejects.toThrow();
      await expect(f.broker.inspect(subject,{version:1,query:"task.list"})).rejects.toMatchObject({status:401,message:"Muse test credential is unavailable."});
      await expect(f.identity.authenticate(f.credentials.detectorCleanupToken,"detector_cleanup")).rejects.toThrow();
      const inspection=await f.broker.cleanup(subject,{command:"control.inspect"});
      expect(inspection.externalStopConfirmed).toBe(false);
      expect(inspection).toMatchObject({boundaries:[{boundary:before.stopBoundary,nativeEffectsUnknown:true}]});
      await expect(f.broker.cleanup(subject,{command:"worker.quiescent",boundary:{...before.stopBoundary!,stopNonce:randomUUID()},requestId:randomUUID()})).rejects.toThrow("boundary");
      const report=await f.broker.cleanup(subject,{command:"worker.quiescent",boundary:before.stopBoundary!,requestId:randomUUID()});
      expect(report).toMatchObject({status:"worker_reported",externalStopConfirmed:false,nativeEffectsUnknown:true});
      const [after]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(after.workerReportedAt).toBeInstanceOf(Date);expect(after.workerUnknown).toBe(true);
      expect(after.nativeEffectsUnknown).toBe(true);expect(after.releasedAt).toBeNull();
      await expect(f.broker.act(subject,{version:1,command:"tool",assignmentId:f.assignment.id,requestId:randomUUID(),name:"paperclip_task_read",arguments:{}})).rejects.toThrow();
    }finally{await f.detach();}
  });

  it.each(["expired older hold","released older hold","Dot older hold","live older assignment"])("scopes connected legacy cleanup to its current boundary despite %s",async(kind)=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [current]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const [olderAssignment]=await db.insert(assignments).values({...f.assignment,id:randomUUID(),turnId:"older_"+randomUUID(),status:kind==="live older assignment"?"accepted":"fenced"}).returning();
      const boundary={...current.stopBoundary!,assignmentId:olderAssignment.id,turnId:olderAssignment.turnId,stopNonce:randomUUID()};
      const [older]=await db.insert(externalAgentHolds).values({companyId:f.company.id,agentId:f.agent.id,provider:kind==="Dot older hold"?"openai_dot":"muse",bindingId:f.binding.id,bindingGeneration:1,assignmentId:olderAssignment.id,runId:f.runId,stopBoundary:boundary,releasedAt:kind==="released older hold"?new Date():null}).returning();
      await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:1,assignmentId:olderAssignment.id,kind:"authority_revoked",sourceEventId:randomUUID(),references:{boundary},createdAt:kind==="expired older hold"?new Date(Date.now()-25*60*60_000):new Date()});
      const cleanup=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup");
      expect(await f.broker.cleanup(cleanup,{command:"control.inspect"})).toMatchObject({boundaries:[{boundary:current.stopBoundary}],externalStopConfirmed:false});
      await expect(f.broker.cleanup(cleanup,{command:"worker.quiescent",boundary,requestId:randomUUID()})).rejects.toThrow("boundary");
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,older.id)))[0]).toEqual(older);
      expect(await f.broker.cleanup(cleanup,{command:"worker.quiescent",boundary:current.stopBoundary!,requestId:randomUUID()})).toMatchObject({status:"worker_reported",externalStopConfirmed:false});
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,current.id)))[0]).toMatchObject({workerUnknown:true,releasedAt:null});
    }finally{await f.detach();}
  });
  it("replays an identical legacy revoked historical cleanup report without mutating or accepting a new report",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!,boundary=state.stop.boundary!,requestId=randomUUID();
      const command={command:"worker.quiescent" as const,boundary,requestId};
      const connected=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup");
      const report=await f.broker.cleanup(connected,command);
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary,expectedRevision:state.stop.bindingRevision!,workerStopped:true});
      const attested=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:attested.revision});
      const revoked=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup");
      const [before]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));expect(before.releasedAt).toBeInstanceOf(Date);
      const logsBefore=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.worker_quiescence_reported")));
      expect(await f.broker.cleanup(revoked,command)).toEqual(report);
      await expect(f.broker.cleanup(revoked,{...command,requestId:randomUUID()})).rejects.toThrow("boundary");
      expect(await f.broker.cleanup(revoked,{command:"control.inspect"})).toEqual({boundaries:[],externalStopConfirmed:false});
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(before);
      expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.worker_quiescence_reported")))).toEqual(logsBefore);
    }finally{await f.detach();}
  });

  it("does not renew connected cleanup from mutable holds or later revocation receipts",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [original]=await db.select().from(mailbox).where(and(eq(mailbox.assignmentId,f.assignment.id),eq(mailbox.kind,"authority_revoked")));
      await db.update(mailbox).set({createdAt:new Date(Date.now()-24*60*60_000-60_000)}).where(eq(mailbox.id,original.id));
      await db.update(externalAgentHolds).set({updatedAt:new Date()}).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await db.update(assignments).set({lastActivityAt:new Date()}).where(eq(assignments.id,f.assignment.id));
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const receipts=await db.select().from(mailbox).where(and(eq(mailbox.assignmentId,f.assignment.id),eq(mailbox.kind,"authority_revoked")));
      expect(receipts).toHaveLength(2);expect(receipts.some(row=>row.createdAt.getTime()>Date.now()-60_000)).toBe(true);
      await expect(f.identity.authenticate(f.credentials.cleanupToken,"cleanup")).rejects.toThrow("Cleanup authority");
    }finally{await f.detach();}
  });

  it.each(["no hold","released hold","other provider","hold company","hold agent","hold binding","hold generation","binding generation","assignment company","assignment agent","assignment binding","assignment generation","live assignment","missing boundary","boundary binding","boundary generation","boundary run","boundary turn","boundary revision","missing fence receipt","expired credential","revoked credential","consumed credential"])(
    "denies connected cleanup with %s",async(reason)=>{
      const f=await active();try {
        await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
        await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
        const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
        const other=reason.endsWith("company")||reason.endsWith("agent")||reason.endsWith("binding")?await fixture():null;
        const holdChanges:Partial<typeof externalAgentHolds.$inferInsert>={
          ...(reason==="released hold"?{releasedAt:new Date()}:{}),
          ...(reason==="other provider"?{provider:"openai_dot"}:{}),
          ...(reason==="hold company"?{companyId:other!.company.id}:{}),
          ...(reason==="hold agent"?{agentId:other!.agent.id}:{}),
          ...(reason==="hold binding"?{bindingId:other!.binding.id}:{}),
          ...(reason==="hold generation"?{bindingGeneration:2}:{}),
          ...(reason==="missing boundary"?{stopBoundary:null}:{}),
        };
        if(reason.startsWith("boundary "))holdChanges.stopBoundary={...hold.stopBoundary!,
          ...(reason==="boundary binding"?{bindingId:other!.binding.id}:{}),
          ...(reason==="boundary generation"?{generation:2}:{}),
          ...(reason==="boundary run"?{runId:randomUUID()}:{}),
          ...(reason==="boundary turn"?{turnId:"different-turn"}:{}),
          ...(reason==="boundary revision"?{assignmentRevision:99}:{}),
        };
        if(reason==="no hold")await db.delete(externalAgentHolds).where(eq(externalAgentHolds.id,hold.id));
        else if(Object.keys(holdChanges).length)await db.update(externalAgentHolds).set(holdChanges).where(eq(externalAgentHolds.id,hold.id));
        const assignmentChanges:Partial<typeof assignments.$inferInsert>={
          ...(reason==="assignment company"?{companyId:other!.company.id}:{}),
          ...(reason==="assignment agent"?{agentId:other!.agent.id}:{}),
          ...(reason==="assignment binding"?{bindingId:other!.binding.id}:{}),
          ...(reason==="assignment generation"?{bindingGeneration:2}:{}),
          ...(reason==="live assignment"?{status:"accepted"}:{}),
        };
        if(Object.keys(assignmentChanges).length)await db.update(assignments).set(assignmentChanges).where(eq(assignments.id,f.assignment.id));
        if(reason==="binding generation")await db.update(bindings).set({generation:2}).where(eq(bindings.id,f.binding.id));
        if(reason==="missing fence receipt")await db.delete(mailbox).where(and(eq(mailbox.assignmentId,f.assignment.id),eq(mailbox.kind,"authority_revoked")));
        if(reason.endsWith("credential"))await db.update(museCredentials).set({
          ...(reason==="expired credential"?{expiresAt:new Date(Date.now()-1)}:{}),
          ...(reason==="revoked credential"?{revokedAt:new Date()}:{}),
          ...(reason==="consumed credential"?{consumedAt:new Date()}:{}),
        }).where(eq(museCredentials.tokenHash,museCredentialHash(f.credentials.cleanupToken)));
        await expect(f.identity.authenticate(f.credentials.cleanupToken,"cleanup")).rejects.toThrow();
      }finally{await f.detach();}
    },
  );

  it("keeps revoked cleanup bounded to its existing deadline and current generation",async()=>{
    const f=await fixture();const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
    await expect(f.identity.authenticate(f.credentials.cleanupToken,"cleanup")).resolves.toMatchObject({bindingId:f.binding.id,generation:1});
    await db.update(bindings).set({generation:2}).where(eq(bindings.id,f.binding.id));
    await expect(f.identity.authenticate(f.credentials.cleanupToken,"cleanup")).rejects.toThrow();
    await db.update(bindings).set({generation:1,cleanupExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
    await expect(f.identity.authenticate(f.credentials.cleanupToken,"cleanup")).rejects.toThrow();
    await expect(f.identity.authenticate(f.credentials.detectorCleanupToken,"detector_cleanup")).rejects.toThrow();
  });

  it("fences without fabricating private stop and retains unknown native effects across operator attestation",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await db.update(externalAgentHolds).set({nativeEffectsUnknown:true}).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
      const stopped=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!,boundary=stopped.stop.boundary!;expect(stopped.stop.status).toBe("cannot_confirm");
      await instanceSettingsService(db).updateExperimental({enableMuse:false});
      const cleanup=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup"), requestId=randomUUID();
      expect((await f.broker.cleanup(cleanup,{command:"worker.quiescent",boundary,requestId})).externalStopConfirmed).toBe(false);
      await f.broker.cleanup(cleanup,{command:"worker.quiescent",boundary,requestId});
      const logs=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.worker_quiescence_reported")));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({actorType:"agent",actorId:f.agent.id,responsibleUserId:f.operatorId,details:{authorizingUserId:f.operatorId,bindingId:f.binding.id,generation:1,boundary,nativeEffectsUnknown:true,externalStopConfirmed:false,requestId}});
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary,expectedRevision:stopped.revision,workerStopped:true});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));expect(hold.workerUnknown).toBe(false);expect(hold.nativeEffectsUnknown).toBe(true);expect(hold.releasedAt).toBeNull();
      await expect(f.identity.authenticate(f.credentials.accessToken)).rejects.toThrow();
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true});await f.detach();}
  });
  it.each([false,true].flatMap(removed=>["access_expired","grant_revoked","refresh_expired","qualification_expired","unchanged"].map(fault=>({removed,fault}))))("rechecks OAuth detector evidence after the exact binding wait ($fault; removed: $removed)",async({removed,fault})=>{
      const f=await oauthFixture(true),app=transport(),beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.agentId,f.agent.id));
      const events:Record<string,unknown>[]=[];const unsubscribe=subscribeCompanyLiveEvents(f.company.id,event=>{if(event.type==="activity.logged")events.push(event.payload);});
      let enter=()=>{},release=()=>{},ready=()=>{},holderPid=0,holder:Promise<void>|undefined,response:Promise<{result?:{status:number;body:Record<string,unknown>};error?:unknown}>|undefined;
      const entry=new Promise<void>(resolve=>{enter=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;}),locked=new Promise<void>(resolve=>{ready=resolve;});
      // OAuth authentication updates workerActivityAt first. Pause only after it
      // reaches the actual cleanup method, then observe that method's row wait.
      const original=f.broker.detectorCleanup.bind(f.broker),observer=vi.spyOn(f.broker,"detectorCleanup").mockImplementation(async(subject,wasRemoved)=>{await entry;return original(subject,wasRemoved);});
      try{
        const body={version:1,bindingId:f.binding.id,generation:f.binding.generation,requestId:randomUUID(),...(removed?{detectorRemoved:true}:{detectorRemovalRequested:true})};
        response=request(app).post("/api/muse/v1/detector-cleanup").set("Authorization","Bearer "+f.tokens!.access_token).send(body).then(result=>({result}),error=>({error}));
        await expect.poll(()=>observer.mock.calls.length,{timeout:5000,interval:25}).toBe(1);
        expect(observer.mock.calls[0][0]).toMatchObject({credentialSource:"oauth",credentialId:f.subject.credentialId,grantId:f.subject.grantId,bindingId:f.binding.id,generation:f.binding.generation});
        holder=db.transaction(async tx=>{
          holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
          await tx.select({id:bindings.id}).from(bindings).where(eq(bindings.id,f.binding.id)).for("update");ready();await gate;
          if(fault==="access_expired")await tx.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
          if(fault==="grant_revoked")await tx.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.subject.grantId!));
          if(fault==="refresh_expired")await tx.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(mcpOauthTokens.grantId,f.subject.grantId!),eq(mcpOauthTokens.kind,"refresh")));
          if(fault==="qualification_expired")await tx.update(bindings).set({qualificationId:randomUUID(),qualificationStartedAt:new Date(Date.now()-60000),qualificationExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
        });
        await locked;enter();
        await expect.poll(async()=>{
          const [row]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity waiter
            inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
            inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
            where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))
              and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
                and tuple_lock.relation='muse_agent_bindings'::regclass and tuple_lock.mode='AccessExclusiveLock' and tuple_lock.granted)) as waiting`);
          return row.waiting;
        },{timeout:5000,interval:25}).toBe(true);
        release();await holder;const outcome=await response;expect(outcome.error).toBeUndefined();
        const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
        const audits=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),sql`${activityLog.action} like 'muse.detector_removal_%'`));
        if(fault==="unchanged"){
          expect(outcome.result!.status).toBe(200);expect(outcome.result!.body).toMatchObject({status:removed?"detector_removed":"detector_removal_requested",externalStopConfirmed:false});
          expect(removed?binding.detectorRemovedAt:binding.detectorRemovalRequestedAt).toBeInstanceOf(Date);
          expect(audits).toHaveLength(1);expect(audits[0]).toMatchObject({actorType:"agent",actorId:f.agent.id,agentId:f.agent.id,responsibleUserId:f.operatorId,details:{bindingId:f.binding.id,generation:f.binding.generation,authorizingUserId:f.operatorId,externalStopConfirmed:false}});
          const replay=await request(app).post("/api/muse/v1/detector-cleanup").set("Authorization","Bearer "+f.tokens!.access_token).send(body);expect(replay.status).toBe(200);
          expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),sql`${activityLog.action} like 'muse.detector_removal_%'`))).toEqual(audits);
          expect(events.filter(event=>event.action===audits[0].action)).toHaveLength(1);
        }else{
          expect(outcome.result!.status).toBe(401);expect(binding.detectorRemovalRequestedAt).toBeNull();expect(binding.detectorRemovedAt).toBeNull();
          expect(audits).toEqual([]);expect(events.filter(event=>String(event.action).startsWith("muse.detector_removal_"))).toEqual([]);
        }
        expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.agentId,f.agent.id))).toEqual(beforeHolds);
      }finally{enter();release();await Promise.allSettled([holder,response]);observer.mockRestore();unsubscribe();}
  });
  it.each(["credential_expired","window_expired","unchanged"] as const)("retains bounded legacy detector authority after a real binding wait (%s)",async fault=>{
    const f=await fixture(),state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:f.binding.generation,expectedRevision:state.revision});
    let release=()=>{},ready=()=>{},holderPid=0,holder:Promise<void>|undefined,response:Promise<{status:number;body:Record<string,unknown>}>|undefined;
    const gate=new Promise<void>(resolve=>{release=resolve;}),locked=new Promise<void>(resolve=>{ready=resolve;});
    try{
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:bindings.id}).from(bindings).where(eq(bindings.id,f.binding.id)).for("update");ready();await gate;
        if(fault==="credential_expired")await tx.update(museCredentials).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(museCredentials.bindingId,f.binding.id),eq(museCredentials.kind,"detector_cleanup")));
        if(fault==="window_expired")await tx.update(bindings).set({cleanupExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
      });
      await locked;
      response=request(transport(true)).post("/api/muse/v1/detector-cleanup").set("Authorization","Bearer "+f.credentials.detectorCleanupToken).send({version:1,bindingId:f.binding.id,generation:f.binding.generation,requestId:randomUUID(),detectorRemoved:true}).then(result=>result);
      await expect.poll(async()=>{
        const [row]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity waiter
          inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
          where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
              and tuple_lock.relation='muse_agent_bindings'::regclass and tuple_lock.mode='AccessExclusiveLock' and tuple_lock.granted)) as waiting`);
        return row.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      release();await holder;const result=await response;
      const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      const audits=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.detector_removal_reported")));
      if(fault==="unchanged"){expect(result.status).toBe(200);expect(binding.detectorRemovedAt).toBeInstanceOf(Date);expect(audits).toHaveLength(1);}
      else{expect(result.status).toBe(403);expect(binding.detectorRemovedAt).toBeNull();expect(audits).toEqual([]);}
      expect(binding.revokedAt).toBeInstanceOf(Date);expect(binding.detectorRemovalRequestedAt).toBeNull();expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.agentId,f.agent.id))).toEqual([]);
    }finally{release();await Promise.allSettled([holder,response]);}
  });

  it("audits detector cleanup once per observation and preserves exact agent attribution",async()=>{
    const f=await fixture();
    const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
    const subject=await f.identity.authenticate(f.credentials.detectorCleanupToken,"detector_cleanup");
    for (const removed of [false,false,true,true]) expect((await f.broker.detectorCleanup(subject,removed)).externalStopConfirmed).toBe(false);
    const logs=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),sql`${activityLog.action} like 'muse.detector_removal_%'`));
    expect(logs.map(row=>row.action).sort()).toEqual(["muse.detector_removal_reported","muse.detector_removal_requested"]);
    for (const log of logs) expect(log).toMatchObject({actorType:"agent",actorId:f.agent.id,agentId:f.agent.id,responsibleUserId:f.operatorId,details:{bindingId:f.binding.id,generation:1,authorizingUserId:f.operatorId,externalStopConfirmed:false}});
    await expect(f.broker.detectorCleanup({...subject,agentId:randomUUID()},true)).rejects.toThrow("binding changed");
  });
  it("reports the exact old stop revision after repair and cancels only the fenced native run",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const cancelRun=vi.fn().mockResolvedValue(null);
      museRunnerBroker(db,{heartbeat:{wakeup:vi.fn().mockResolvedValue(null),cancelRun}});
      const before=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      const pairing=await f.broker.createPairing({companyId:f.company.id,agentId:f.agent.id,operatorId:f.operatorId,replaceBindingId:f.binding.id,expectedRevision:before.revision});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      expect(state.id).toBe(pairing.bindingId);expect(state.stop.boundary?.bindingId).toBe(f.binding.id);
      expect(state.stop.bindingRevision).toBe(before.revision+1);expect(state.revision).not.toBe(state.stop.bindingRevision);
      expect(cancelRun).toHaveBeenCalledWith(f.runId,"Muse connection replaced");
      const boundary=state.stop.boundary!;
      await expect(f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary,expectedRevision:state.revision,workerStopped:true})).rejects.toThrow("Stop boundary changed");
      await db.update(bindings).set({revision:state.revision+10}).where(eq(bindings.id,state.id));
      const refreshed=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      expect(refreshed.stop.bindingRevision).toBe(state.stop.bindingRevision);expect(refreshed.stop.boundary).toEqual(boundary);
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary,expectedRevision:refreshed.stop.bindingRevision!,workerStopped:true});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(hold.workerUnknown).toBe(false);expect(hold.operatorAttestedAt).toBeInstanceOf(Date);
      await expect(f.identity.authenticate(f.credentials.accessToken)).rejects.toThrow();
    }finally{await f.detach();}
  });

  it("distinguishes agent work, issue creation, and board edits on a qualification task", async () => {
    const f = await active();
    try {
      const qualificationId = randomUUID(), start = new Date(Date.now() - 60_000);
      await db.update(bindings).set({ qualificationId, qualificationStartedAt: start,
        qualificationExpiresAt: new Date(start.getTime() + 86_400_000) }).where(eq(bindings.id, f.binding.id));
      const read = () => f.broker.readQualificationEvidence(f.company.id, f.agent.id, f.binding.id, qualificationId);
      await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "agent", authorAgentId: f.agent.id, body: "Saving report" });
      await db.insert(activityLog).values({ companyId: f.company.id, actorType: "user", actorId: f.operatorId,
        action: "issue.created", entityType: "issue", entityId: f.issue.id, createdAt: new Date(start.getTime() + 1_000) });
      await db.insert(activityLog).values({ companyId: f.company.id, actorType: "agent", actorId: f.agent.id,
        agentId: f.agent.id, action: "issue.updated", entityType: "issue", entityId: f.issue.id, createdAt: new Date(start.getTime() + 2_000) });
      expect((await read()).assignments).toMatchObject([{ id: f.assignment.id, interventionObserved: false }]);
      await db.insert(activityLog).values({ companyId: f.company.id, actorType: "user", actorId: f.operatorId,
        action: "issue.updated", entityType: "issue", entityId: f.issue.id, details: { title: "Edited by board" },
        createdAt: new Date(start.getTime() + 3_000) });
      const evidence = await read();
      expect(evidence.assignments).toMatchObject([{ id: f.assignment.id, interventionObserved: true }]);
      expect(JSON.stringify(evidence)).not.toContain("Edited by board");
    } finally { await f.detach(); }
  });
  it("uses the exact PostgreSQL deadline for sub-millisecond qualification interventions", async () => {
    const f = await active();
    try {
      const qualificationId = randomUUID(), start = new Date(Date.now() - 60_000);
      const base = new Date(start.getTime() + 30_000).toISOString();
      await db.update(assignments).set({ offeredAt: start }).where(eq(assignments.id, f.assignment.id));
      await db.update(bindings).set({ qualificationId, qualificationStartedAt: start,
        qualificationExpiresAt: sql`${base}::timestamptz + interval '750 microseconds'` }).where(eq(bindings.id, f.binding.id));
      for (const micros of [751, 749]) {
        await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
          authorType: "user", authorUserId: f.operatorId, body: "Private operator nudge", deletedAt: new Date(),
          createdAt: sql`${base}::timestamptz + ${micros} * interval '1 microsecond'` });
        const evidence = await f.broker.readQualificationEvidence(f.company.id, f.agent.id, f.binding.id, qualificationId);
        expect(evidence.assignments).toMatchObject([{ id: f.assignment.id, interventionObserved: micros < 750 }]);
      }
    } finally { await f.detach(); }
  });

  it("retains a soft-deleted human comment as qualification intervention evidence", async () => {
    const f = await active();
    try {
      const qualificationId = randomUUID(), start = new Date(Date.now() - 60_000);
      await db.update(bindings).set({ qualificationId, qualificationStartedAt: start,
        qualificationExpiresAt: new Date(start.getTime() + 86_400_000) }).where(eq(bindings.id, f.binding.id));
      await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "user", authorUserId: f.operatorId, body: "Private operator nudge", deletedAt: new Date() });
      const evidence = await f.broker.readQualificationEvidence(f.company.id, f.agent.id, f.binding.id, qualificationId);
      expect(evidence.assignments).toMatchObject([{ id: f.assignment.id, interventionObserved: true }]);
      expect(JSON.stringify(evidence)).not.toContain("Private operator nudge");
    } finally { await f.detach(); }
  });

  it.each(["prior_window","overlapping_window","unreleased_effect_hold"] as const)("retains historical pending-input qualification periods without blocking later proven idle:%s",async(kind)=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const requestId="historical_question",response={schema:"paperclip.question_response.v1",answers:[]},inputDigest=digestPaperclipSemanticContent({requestId,turnId:f.ref.turnId,response});
      await f.port.inputAvailable({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,turnId:f.ref.turnId,inputDigest,response}});
      if(kind==="unreleased_effect_hold")await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"pending",command:{action:"tool"},status:"pending"});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      const stop=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!.stop;
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:stop.boundary!,expectedRevision:stop.bindingRevision!,workerStopped:true});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      // Reconstruct exact historical fixture times in this disposable database.
      // The retained answer was never consumed; only native terminal evidence
      // ends its active-input period, and private/effect holds end separately.
      const start=new Date(Date.now()-90000),at=(ms:number)=>new Date(start.getTime()+ms),overlap=kind==="overlapping_window";
      const workStart=at(overlap?10000:-60000),nativeEnd=at(overlap?30000:-40000),privateEnd=at(overlap?50000:-30000),qualificationId=randomUUID();
      await db.update(assignments).set({createdAt:workStart,offeredAt:workStart,claimedAt:workStart,nativeAcceptedAt:workStart,finalizedAt:null}).where(eq(assignments.id,f.assignment.id));
      await db.update(heartbeatRuns).set({startedAt:workStart,finishedAt:nativeEnd}).where(eq(heartbeatRuns.id,f.runId));
      await db.update(museInputDeliveries).set({createdAt:workStart}).where(eq(museInputDeliveries.assignmentId,f.assignment.id));
      await db.update(externalAgentHolds).set({createdAt:workStart,releasedAt:kind==="unreleased_effect_hold"?null:privateEnd}).where(eq(externalAgentHolds.id,hold.id));
      await db.update(bindings).set({qualificationId,qualificationStartedAt:start,qualificationExpiresAt:at(86400000)}).where(eq(bindings.id,f.binding.id));
      const before=(await db.select().from(museInputDeliveries).where(eq(museInputDeliveries.assignmentId,f.assignment.id)))[0];
      const buckets=new Map<number,string[]>(),replicaId=randomUUID();
      for(let ms=0;ms<=80000;ms+=5000){const time=at(ms),bucket=Math.floor(time.getTime()/30000)*30000;const stamps=buckets.get(bucket)??[];stamps.push(time.toISOString());buckets.set(bucket,stamps);}
      await db.insert(museReceiverContactBuckets).values([...buckets].map(([bucketAt,timestamps])=>({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:1,replicaId,bucketAt:new Date(bucketAt),firstAt:new Date(timestamps[0]),lastAt:new Date(timestamps.at(-1)!),timestamps,contacts:timestamps.length,gapsAtMostSevenSeconds:timestamps.length-1,maxGapMs:5000})));
      const evidence=await f.broker.readQualificationEvidence(f.company.id,f.agent.id,f.binding.id,qualificationId);
      const expected=kind==="unreleased_effect_hold"?[]:overlap
        ? [{startedAt:start.toISOString(),endedAt:at(10000).toISOString()},{startedAt:at(50000).toISOString(),endedAt:at(80000).toISOString()}]
        : [{startedAt:start.toISOString(),endedAt:at(80000).toISOString()}];
      expect(evidence.idleWindows).toEqual(expected);
      if (overlap) expect(evidence.assignments).toMatchObject([{ id: f.assignment.id, interventionObserved: true }]);
      expect((await db.select().from(museInputDeliveries).where(eq(museInputDeliveries.id,before.id)))[0]).toEqual(before);expect(before.consumedAt).toBeNull();
      const [after]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,hold.id));
      expect(after.workerUnknown).toBe(false);expect(after.nativeEffectsUnknown).toBe(kind==="unreleased_effect_hold");
      expect(after.releasedAt).toEqual(kind==="unreleased_effect_hold"?null:privateEnd);
    }finally{await f.detach();}
  });

  it("preserves a persisted qualification deadline on retry and enforces it without a watcher",async()=>{
    const f=await fixture(),state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!,qualificationId=randomUUID(),input={companyId:f.company.id,agentId:f.agent.id,bindingId:f.binding.id,generation:1,expectedRevision:state.revision,operatorId:f.operatorId,qualificationId,expiresAt:new Date(Date.now()+86400000)};
    const start=await f.broker.beginQualification(input),retry=await f.broker.beginQualification({...input,expiresAt:new Date(Date.now()+86400000)});expect(retry.expiresAt).toEqual(start.expiresAt);expect(Date.parse(start.expiresAt)-Date.parse(start.startedAt)).toBe(86400000);
    await db.update(bindings).set({qualificationExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
    await expect(f.identity.authenticate(f.credentials.accessToken)).rejects.toThrow("deadline");
    const [ended]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));expect(ended.revokedAt).toBeInstanceOf(Date);expect(ended.deadlineEnforcedAt).toBeInstanceOf(Date);
  });
  it("reads actual raw assignment timestamps as strings and schema timestamps as Dates",async()=>{
    const f=await active(await oauthFixture(true));
    try {
      const [raw]=await db.execute<{acceptBy:unknown;expiresAt:unknown;createdAt:unknown}>(sql`select accept_by as "acceptBy",expires_at as "expiresAt",created_at as "createdAt" from muse_runner_assignments where id=${f.assignment.id}::uuid`);
      const [mapped]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      for(const key of ["acceptBy","expiresAt","createdAt"] as const){
        expect(typeof raw[key]).toBe("string");expect(mapped[key]).toBeInstanceOf(Date);
        expect(Date.parse(String(raw[key]))).toBe(mapped[key].getTime());
      }
    }finally{await f.detach();}
  });
  it.each(["accept_by","expires_at","nonfinite_accept_by","nonfinite_expires_at","unchanged"] as const)("rechecks actual assignment deadlines after a proven claim admission wait (%s)",async deadline=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    let release=()=>{},holder:Promise<void>|undefined,claim:Promise<{result?:unknown;error?:unknown}>|undefined;
    try {
      expect(f.assignment.acceptBy.getTime()).toBeGreaterThan(Date.now());expect(f.assignment.expiresAt.getTime()).toBeGreaterThan(Date.now());
      const requestId=randomUUID(),beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(beforeHolds).toEqual([]);
      let ready=()=>{},holderPid=0;const locked=new Promise<void>(resolve=>{ready=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        await tx.select({id:issues.id}).from(issues).where(and(eq(issues.companyId,f.company.id),eq(issues.id,f.issue.id))).for("update");ready();await gate;
      });
      await locked;
      claim=f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId}).then(result=>({result}),error=>({error}));
      await expect.poll(async()=>{
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity waiter
          inner join pg_locks waiting on waiting.pid=waiter.pid and waiting.locktype='transactionid' and not waiting.granted
          inner join pg_locks held on held.pid=${holderPid} and held.locktype='transactionid' and held.granted and held.transactionid=waiting.transactionid
          where waiter.datname=current_database() and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and exists(select 1 from pg_locks tuple_lock where tuple_lock.pid=waiter.pid and tuple_lock.locktype='tuple'
              and tuple_lock.relation='issues'::regclass and tuple_lock.mode='AccessExclusiveLock' and tuple_lock.granted)) as waiting`);
        return observed.waiting;
      },{timeout:5000,interval:25}).toBe(true);
      if(deadline==="accept_by")await db.update(assignments).set({acceptBy:new Date(Date.now()-1)}).where(eq(assignments.id,f.assignment.id));
      if(deadline==="expires_at")await db.update(assignments).set({expiresAt:new Date(Date.now()-1)}).where(eq(assignments.id,f.assignment.id));
      if(deadline==="nonfinite_accept_by")await db.execute(sql`update muse_runner_assignments set accept_by='infinity'::timestamptz where id=${f.assignment.id}::uuid`);
      if(deadline==="nonfinite_expires_at")await db.execute(sql`update muse_runner_assignments set expires_at='infinity'::timestamptz where id=${f.assignment.id}::uuid`);
      release();await holder;
      const outcome=await claim;
      const [current]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      const receipts=await db.select().from(operations).where(eq(operations.assignmentId,f.assignment.id));
      if(deadline==="unchanged"){
        expect(outcome.error).toBeUndefined();expect(outcome.result).toMatchObject({status:"accepted"});
        expect(current.status).toBe("accepted");expect(current.claimedAt).toBeInstanceOf(Date);expect(current.nativeAcceptedAt).toBeInstanceOf(Date);
        expect(receipts).toHaveLength(1);expect(receipts[0]).toMatchObject({requestId,status:"settled",outcome:{status:"accepted"}});
        const holds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
        expect(holds).toHaveLength(1);expect(holds[0]).toMatchObject({workerUnknown:true,nativeEffectsUnknown:false,releasedAt:null});
        expect(await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId})).toEqual(outcome.result);
        expect(await db.select().from(operations).where(eq(operations.assignmentId,f.assignment.id))).toEqual(receipts);
        expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(holds);expect(f.sent).toHaveLength(1);
      }else{
        expect(outcome.error).toMatchObject({status:409});expect(outcome.result).toBeUndefined();
        expect(current).toMatchObject({status:"offered",claimedAt:null,nativeAcceptedAt:null,acceptedResultAt:null,finalizedAt:null});
        expect(receipts).toEqual([]);expect(f.sent).toEqual([]);
        expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      }
    }finally{release();await Promise.allSettled([holder,claim]);await f.detach();}
  });
  it.each(["expired","unchanged"] as const)("checks actual assignment expiry before forwarding a recovered reserved receipt (%s)",async deadline=>{
    const f=await active(await oauthFixture(true));
    await ensureHumanRoleDefaultGrants(db,{companyId:f.company.id,principalId:f.operatorId,membershipRole:"owner",grantedByUserId:f.operatorId});
    const send=vi.fn(async(_command:ExternalProviderOperation)=>{});
    let transaction:ReturnType<typeof vi.spyOn>|undefined,detach:(()=>Promise<void>)|undefined,failure:unknown,requestId=randomUUID();
    try {
      expect((await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe("accepted");await f.detach();
      const input={text:"Recovered progress"},command={requestId,bindingId:f.binding.id,bindingGeneration:f.binding.generation,runId:f.runId,normalizedSessionId:f.assignment.normalizedSessionId,turnId:f.assignment.turnId,assignmentRevision:f.assignment.revision,action:"progress",input,digest:externalOperationDigest("progress",input)};
      const [reserved]=await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId,digest:command.digest,command,status:"reserved"}).returning();
      const beforeHolds=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      if(deadline==="expired")await db.update(assignments).set({expiresAt:new Date(Date.now()-1)}).where(eq(assignments.id,f.assignment.id));
      transaction=vi.spyOn(db,"transaction");
      detach=await f.port.attach(send,undefined,true);
      await expect.poll(()=>transaction!.mock.results.length,{timeout:5000,interval:25}).toBeGreaterThanOrEqual(2);
      expect(transaction.mock.results[1].type).toBe("return");await transaction.mock.results[1].value;
      if(deadline==="expired"){
        expect(send).not.toHaveBeenCalled();
        expect((await db.select().from(operations).where(eq(operations.id,reserved.id)))[0]).toEqual(reserved);
        expect(await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id))).toEqual(beforeHolds);
      }else{
        await expect.poll(async()=>(await db.select().from(operations).where(eq(operations.id,reserved.id)))[0].status,{timeout:5000,interval:25}).toBe("pending");
        expect(send).toHaveBeenCalledTimes(1);expect(send.mock.calls[0][0]).toEqual(command);
        await f.port.settle({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,outcome:{status:"completed"}}});
        expect(await f.broker.act(f.subject,{version:1,command:"progress",assignmentId:f.assignment.id,requestId,text:input.text})).toEqual({status:"completed"});
        expect(send).toHaveBeenCalledTimes(1);
        const receipts=await db.select().from(operations).where(eq(operations.requestId,requestId));expect(receipts).toHaveLength(1);expect(receipts[0]).toMatchObject({id:reserved.id,status:"settled",outcome:{status:"completed"}});
        expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toMatchObject({workerUnknown:true,nativeEffectsUnknown:false,releasedAt:null});
      }
    }catch(error){failure=error;}
    finally{
      try {
        if(send.mock.calls.length)await expect.poll(async()=>["pending","settled"].includes((await db.select().from(operations).where(eq(operations.requestId,requestId)))[0]?.status??""),{timeout:5000,interval:25}).toBe(true);
      }catch(error){if(failure)console.error("MUSE_ASSIGNMENT_FORWARD_CLEANUP_ACK_FAILED");else failure=error;}
      await detach?.();transaction?.mockRestore();await f.detach();
    }
    if(failure)throw failure;
  });
  it("rejects a claim when reassignment commits while its exact issue lock is held",async()=>{
    const f=await active();let unlock!:()=>void,held!:()=>void,holderPid!:number;
    const gate=new Promise<void>(resolve=>{unlock=resolve;}),locked=new Promise<void>(resolve=>{held=resolve;});
    const reassignment=db.transaction(async tx=>{
      holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
      await tx.select({id:issues.id}).from(issues).where(eq(issues.id,f.issue.id)).for("update");held();await gate;
      await tx.update(issues).set({assigneeAgentId:null,checkoutRunId:null,executionRunId:null}).where(eq(issues.id,f.issue.id));
    });
    await locked;let settled=false;
    const claim=f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()}).finally(()=>{settled=true;});
    void claim.catch(()=>{});
    try {
      // Observe the real DB wait, rather than assume asynchronous preflight
      // checks have reached reservation after an arbitrary sleep. This holder
      // locks only this task; blocker PID + issues FOR UPDATE identifies the
      // claim's admission barrier without recording private SQL or parameters.
      let waiting=false;const deadline=Date.now()+5000;
      while(Date.now()<deadline&&!settled) {
        const waiters=await db.execute<{pid:number}>(sql`
          select waiter.pid from pg_stat_activity waiter
          where waiter.datname=current_database() and waiter.wait_event_type='Lock'
            and ${holderPid}=any(pg_blocking_pids(waiter.pid))
            and waiter.query ~* '(from|join)[[:space:]]+"?issues"?'
            and waiter.query ~* 'for[[:space:]]+update'
          limit 2`);
        if(waiters.length===1){waiting=true;break;}
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      expect(waiting).toBe(true);expect(settled).toBe(false);
      unlock();await reassignment;
      await expect(claim).rejects.toThrow("current task");
      expect(f.sent).toEqual([]);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0].claimedAt).toBeNull();
    } finally {unlock();await reassignment;await claim.catch(()=>{});await f.detach();}
  });
  it.each([MUSE_CLIENT_VERSION, MUSE_TASK_ACCESS_CLIENT_VERSION] as const)("distinguishes a proven handoff only on the original v%s Muse receipt", async clientVersion => {
    const setup = await oauthFixture(true);
    await setup.broker.inspect(setup.subject, { version: 1, query: "identify", clientVersion });
    const f = await active(setup);
    const app = transport();
    const assignmentId = f.assignment.id, requestId = randomUUID();
    const command = { version: 1, command: "accept", assignmentId, requestId } as const;
    const lookup = (id: string = requestId) => request(app).post("/api/muse/v1/queries")
      .set("Authorization", "Bearer " + setup.tokens!.access_token)
      .send({ version: 1, query: "operation.receipt", assignmentId, requestId: id });
    const owner = eq(nativeRunFinalizations.runId, f.runId);
    const run = eq(heartbeatRuns.id, f.runId);
    const hold = eq(externalAgentHolds.assignmentId, assignmentId);
    const accepted = await f.broker.act(f.subject, command);
    expect(accepted).toMatchObject({ status: "accepted" });
    await f.detach();
    const at = new Date().toISOString();
    await db.update(nativeRunFinalizations).set({ phase: "observed", recoveryState: "awaiting_runner_reattach",
      leaseExpiresAt: new Date(), recoveryHistory: [{ at, disposition: "restart_suspended" }] }).where(owner);
    const reconnecting = { code: "muse_controller_reconnecting" };
    expect((await lookup().expect(409)).body).toMatchObject(reconnecting);
    await db.update(heartbeatRuns).set({ nativePhase: "observed" }).where(run);
    const event = { at, disposition: "reattach_remote_runner", controllerGeneration: 2, providerAttempt: 1 };
    await db.update(nativeRunFinalizations).set({ controllerGeneration: 2, attempt: 1, leaseOwner: randomUUID(),
      leaseExpiresAt: new Date(Date.now() + 60_000), recoveryHistory: [event] }).where(owner);
    expect((await lookup().expect(409)).body).toMatchObject(reconnecting);
    await lookup(randomUUID()).expect(403);
    await expect(f.broker.act(f.subject, command)).rejects.toMatchObject({ status: 403 });
    for (const recoveryHistory of [[], [{ ...event, controllerGeneration: 1 }],
      [{ ...event, at: new Date(Date.now() - 420_000).toISOString() }],
      [{ ...event, at: new Date(Date.now() + 60_000).toISOString() }]]) {
      await db.update(nativeRunFinalizations).set({ recoveryHistory }).where(owner);
      await lookup().expect(403);
    }
    await db.update(nativeRunFinalizations).set({ recoveryHistory: [event] }).where(owner);
    await db.update(nativeRunFinalizations).set({ failureCode: "runner_lost" }).where(owner);
    await lookup().expect(403);
    await db.update(nativeRunFinalizations).set({ failureCode: null }).where(owner);
    for (const resultJson of [
      { operatorInterrupted: true }, { queuedCommentInterruptQueueId: randomUUID() }, { issueMutationStopId: randomUUID() },
      { cancelledByActorType: "user" }, { cancelledByUserId: f.operatorId }, { cancelledByAgentId: f.agent.id },
      { interruptedByActorType: "board" }, { interruptedByActorId: f.operatorId }, { pauseStop: true },
      { nativeCancellation: { dispatchState: "pending" } }, { executionCancellation: {} },
      { startupCancellation: {} }, { cancellation: {} }, { reassignmentStopRequested: true },
    ]) {
      await db.update(heartbeatRuns).set({ resultJson }).where(run);
      expect((await lookup()).status, Object.keys(resultJson)[0]).toBe(403);
    }
    await db.update(heartbeatRuns).set({ resultJson: { operatorInterrupted: false } }).where(run);
    expect((await lookup().expect(409)).body).toMatchObject(reconnecting);
    await db.update(heartbeatRuns).set({ resultJson: null, nativeSessionId: randomUUID() }).where(run);
    await lookup().expect(403);
    await db.update(heartbeatRuns).set({ nativeSessionId: f.ref.normalizedSessionId }).where(run);
    await db.update(externalAgentHolds).set({ bindingGeneration: f.binding.generation + 1 }).where(hold);
    await lookup().expect(403);
    await db.update(externalAgentHolds).set({ bindingGeneration: f.binding.generation, nativeEffectsUnknown: true }).where(hold);
    await lookup().expect(403);
    await db.update(externalAgentHolds).set({ nativeEffectsUnknown: false }).where(hold);
    const [other] = await db.insert(operations).values({ companyId: f.company.id, assignmentId, requestId: randomUUID(),
      command: { action: "tool" }, digest: "test", status: "reserved" }).returning();
    expect((await lookup(other.requestId).expect(409)).body).toMatchObject(reconnecting);
    for (const status of ["pending", "dispatched", "unknown"] as const) {
      await db.update(operations).set({ status }).where(eq(operations.id, other.id));
      await lookup().expect(403);
      await lookup(other.requestId).expect(403);
    }
    await db.delete(operations).where(eq(operations.id, other.id));
    await db.update(assignments).set({ expiresAt: new Date() }).where(eq(assignments.id, assignmentId));
    await lookup().expect(403);
    await db.update(assignments).set({ expiresAt: f.assignment.expiresAt }).where(eq(assignments.id, assignmentId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issue.id));
    await lookup().expect(403);
    await db.update(issues).set({ assigneeAgentId: f.agent.id }).where(eq(issues.id, f.issue.id));
    const [budget] = await db.insert(budgetPolicies).values({ companyId: f.company.id, scopeType: "agent",
      scopeId: f.agent.id, windowKind: "lifetime", amount: 1 }).returning();
    await db.insert(costEvents).values({ companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id,
      provider: "test", model: "test", costCents: 5, occurredAt: new Date() });
    await lookup().expect(403);
    await db.delete(budgetPolicies).where(eq(budgetPolicies.id, budget.id));
    expect((await lookup().expect(409)).body).toMatchObject(reconnecting);
    const detach = await f.port.attach(async op => { f.sent.push(op); }, undefined, true);
    try {
      expect((await lookup().expect(200)).body).toEqual(accepted);
      expect(f.sent.map(op => op.requestId)).toEqual([requestId]);
      await f.port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: f.ref } });
      await lookup().expect(403);
      await setup.oauth.revokeConnection(f.binding.grantId!, f.operatorId);
      await lookup().expect(401);
    } finally {
      await detach();
    }
  });

  it("reconciles pending sends to an independent unknown barrier on controller recovery",async()=>{
    const f=await active();await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});await f.detach();
    const requestId=randomUUID(),input={name:"write_document",arguments:{}},command={requestId,bindingId:f.binding.id,bindingGeneration:1,runId:f.runId,normalizedSessionId:f.assignment.normalizedSessionId,turnId:f.assignment.turnId,assignmentRevision:1,action:"tool",input,digest:externalOperationDigest("tool",input)};
    await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId,digest:command.digest,command,status:"pending"});
    const send=vi.fn(),detach=await f.port.attach(send,undefined,true);
    try {expect((await db.select().from(operations).where(eq(operations.requestId,requestId)))[0].status).toBe("unknown");expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0].nativeEffectsUnknown).toBe(true);expect((await f.broker.act(f.subject,{version:1,command:"tool",assignmentId:f.assignment.id,requestId,name:input.name,arguments:{}})).status).toBe("unknown");expect(send).not.toHaveBeenCalled();}finally{await detach();}
  });
  it("does not restore native uncertainty when a saved result precedes a lost command acknowledgement",async()=>{
    let releaseFailure!:()=>void;
    const failAfterResult=new Promise<void>(resolve=>{releaseFailure=resolve;});
    const f=await active(undefined,async command=>{if(command.action==="accept"){await failAfterResult;throw new Error("Command acknowledgement lost after result");}});
    let transaction:ReturnType<typeof vi.spyOn>|undefined;
    try {
      const requestId=randomUUID();
      expect(await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId})).toMatchObject({status:"accepted"});
      await f.broker.act(f.subject,{version:1,command:"finish",assignmentId:f.assignment.id,requestId:randomUUID(),result:{}});
      const [saved]=await db.select().from(operations).where(eq(operations.requestId,requestId));
      // Observe completion of the real failure transaction, without timing the
      // negative hold assertion or replacing the database implementation.
      transaction=vi.spyOn(db,"transaction");
      releaseFailure();
      await expect.poll(()=>transaction!.mock.results.length).toBeGreaterThan(0);
      await transaction.mock.results[0].value;
      transaction.mockRestore();transaction=undefined;
      expect((await db.select().from(operations).where(eq(operations.id,saved.id)))[0]).toEqual(saved);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0].nativeEffectsUnknown).toBe(false);
      await db.update(heartbeatRuns).set({status:"succeeded",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      await f.broker.reconcileTerminalAssignments(f.company.id,f.agent.id,f.binding.id);
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(hold.workerUnknown).toBe(false);expect(hold.nativeEffectsUnknown).toBe(false);expect(hold.releasedAt).toBeInstanceOf(Date);
      await expect(db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)))).resolves.toBeUndefined();
    }finally{releaseFailure();transaction?.mockRestore();await f.detach();}
  });

  it("retains native uncertainty for an unconfirmed failed send until its actual result arrives",async()=>{
    const f=await active();await f.detach();
    const detach=await f.port.attach(async()=>{throw new Error("No command acknowledgement or result");},undefined,true);
    try {
      const requestId=randomUUID();
      expect(await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId})).toMatchObject({status:"unknown",canReplay:false});
      const [pending]=await db.select().from(operations).where(eq(operations.requestId,requestId));expect(pending.status).toBe("unknown");expect(pending.outcome).toBeNull();
      const [held]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));expect(held.workerUnknown).toBe(true);expect(held.nativeEffectsUnknown).toBe(true);expect(held.releasedAt).toBeNull();
      await f.port.settle({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,outcome:{status:"accepted"}}});
      const [resolved]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,held.id));expect(resolved.workerUnknown).toBe(true);expect(resolved.nativeEffectsUnknown).toBe(false);expect(resolved.releasedAt).toBeNull();
    }finally{await detach();}
  });

  it("rejects a stale result that arrives before a reserved Muse command is dispatched", async () => {
    const f = await active(await oauthFixture(true));
    try {
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      await f.detach();
      const requestId = randomUUID(), input = { text: "Reserved only" };
      const command = { requestId, bindingId: f.binding.id, bindingGeneration: f.binding.generation,
        runId: f.runId, normalizedSessionId: f.assignment.normalizedSessionId, turnId: f.assignment.turnId,
        assignmentRevision: f.assignment.revision, action: "progress", input,
        digest: externalOperationDigest("progress", input) };
      const [reserved] = await db.insert(operations).values({ companyId: f.company.id,
        assignmentId: f.assignment.id, requestId, digest: command.digest, command, status: "reserved" }).returning();

      await expect(f.port.settle({ sourceEventId: randomUUID(), payload: {
        binding: f.ref, requestId, outcome: { status: "completed" },
      } })).rejects.toThrow("has no dispatched receipt");

      expect(await db.select().from(operations).where(eq(operations.id, reserved.id))).toEqual([reserved]);
    } finally { await f.detach(); }
  });

  it("notifies maintenance when a real Muse finish receipt commits", async () => {
    const f = await active();
    const events: string[] = [];
    let unsubscribe = () => {};
    try {
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.museMaintenance, event => events.push(event));
      await f.broker.act(f.subject, { version: 1, command: "finish", assignmentId: f.assignment.id, requestId: randomUUID(), result: {} });
      expect(events).toContain("intent");
      expect(events.at(-1)).toBe("settled");
      expect((await db.select().from(assignments).where(eq(assignments.id, f.assignment.id)))[0].acceptedResultAt).not.toBeNull();
    } finally { unsubscribe(); await f.detach(); }
  });

  it("serializes delayed paperclip_finish competitors and permits retry after definitive rejection", async () => {
    const f = await active();
    try {
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const propose = (requestId: string, summary: string) => f.broker.act(f.subject, {
        version: 1, command: "tool", name: "paperclip_finish", assignmentId: f.assignment.id, requestId, arguments: { summary },
      });
      const firstId = randomUUID();
      await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: firstId, digest: "original", status: "dispatched",
        command: { action: "tool", input: { name: "paperclip_finish", arguments: { summary: "Original" } } } });
      const conflict = "finish proposal is already unresolved or accepted";
      await expect(propose(randomUUID(), "Corrected")).rejects.toThrow(conflict);
      const first = and(eq(operations.assignmentId, f.assignment.id), eq(operations.requestId, firstId));
      await db.update(operations).set({ status: "unknown" }).where(first);
      await expect(propose(randomUUID(), "Corrected")).rejects.toThrow(conflict);

      await db.update(operations).set({ status: "rejected", outcome: { status: "rejected", isError: true } }).where(first);
      const retryId = randomUUID();
      await expect(propose(retryId, "Corrected")).resolves.toMatchObject({ status: "completed" });
      await expect(propose(retryId, "Corrected")).resolves.toMatchObject({ status: "completed" });
      await expect(propose(randomUUID(), "Late original")).rejects.toThrow(conflict);
      expect(f.sent.filter(op => op.action === "tool").map(op => op.requestId)).toEqual([retryId]);
    } finally { await f.detach(); }
  });

  it.each(["success", "stop", "effects", "generation mismatch", "other agent"])("rechecks the Muse queue after terminal reconciliation for %s", async scenario => {
    const f = await active();
    const companyId = f.company.id;
    const agentId = f.agent.id;
    const checkAdmission = () => db.transaction(tx => withExternalAdmissionGuard(tx, companyId, agentId,
      () => assertNoExternalOverlap(tx, companyId, agentId)));
    const hints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.queuedRunDispatch, (event, scopes) => {
      if (event === "settled") hints.push(...(scopes ?? ["*"]));
    });
    try {
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      await f.broker.act(f.subject, { version: 1, command: "finish", assignmentId: f.assignment.id, requestId: randomUUID(), result: {} });
      const queuedAgentId = scenario === "other agent"
        ? (await db.insert(agents).values({ companyId, name: "Other", role: "engineer", status: "idle" }).returning())[0].id
        : agentId;
      const [waiting] = await db.insert(heartbeatRuns).values({ companyId, agentId: queuedAgentId, status: "queued" }).returning();
      if (scenario === "stop") await f.port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: f.ref } });
      if (scenario === "effects") await db.update(externalAgentHolds).set({ nativeEffectsUnknown: true })
        .where(eq(externalAgentHolds.assignmentId, f.assignment.id));
      if (scenario === "generation mismatch") await db.update(externalAgentHolds).set({ bindingGeneration: f.binding.generation + 1 })
        .where(eq(externalAgentHolds.assignmentId, f.assignment.id));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await expect(checkAdmission()).rejects.toMatchObject({ details: { code: "external_agent_overlap" } });
      hints.length = 0;
      await f.broker.reconcileTerminalAssignments(companyId, agentId, f.binding.id);
      await f.broker.reconcileTerminalAssignments(companyId, agentId, f.binding.id);
      expect(hints).toEqual(scenario === "success" ? [JSON.stringify({ companyId })] : []);
      expect(await pendingMuseTerminalBindings(db, { companyId, runId: f.runId })).toEqual([]);
      if (scenario === "stop" || scenario === "effects" || scenario === "generation mismatch") {
        await expect(checkAdmission()).rejects.toMatchObject({ details: { code: "external_agent_overlap" } });
      } else {
        await expect(checkAdmission()).resolves.toBeUndefined();
      }
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, waiting.id)))[0])
        .toMatchObject({ status: "queued", startedAt: null });
    } finally { unsubscribe(); await f.detach(); }
  });

  it("does not rewrite settled Muse terminal history", async () => {
    const f = await active();
    try {
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      await f.broker.act(f.subject, { version: 1, command: "finish", assignmentId: f.assignment.id, requestId: randomUUID(), result: {} });
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
      await f.broker.reconcileTerminalAssignments(f.company.id, f.agent.id, f.binding.id);
      const version = async () => (await db.select({ version: sql<string>`${assignments}.xmin::text` })
        .from(assignments).where(eq(assignments.id, f.assignment.id)))[0].version;
      const settled = await version();
      await f.broker.reconcileTerminalAssignments(f.company.id, f.agent.id, f.binding.id);
      expect(await version()).toBe(settled);
      const [hold] = await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId, f.assignment.id));
      expect(hold).toMatchObject({ workerUnknown: false, nativeEffectsUnknown: false, releasedAt: expect.any(Date) });
    } finally { await f.detach(); }
  });

  it("makes identical native result replay idempotent after finish and finalization",async()=>{
    const f=await active();try {
      const acceptId=randomUUID(),finishId=randomUUID();
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:acceptId});
      await f.broker.act(f.subject,{version:1,command:"finish",assignmentId:f.assignment.id,requestId:finishId,result:{}});
      const [finished]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));expect(finished.status).toBe("settled");
      const receipts=await db.select().from(operations).where(eq(operations.assignmentId,f.assignment.id));
      const replay=(requestId:string,status:string)=>f.port.settle({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,outcome:{status}}});
      await Promise.all([replay(acceptId,"accepted"),replay(acceptId,"accepted"),replay(finishId,"completed")]);
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual(finished);
      expect(await db.select().from(operations).where(eq(operations.assignmentId,f.assignment.id)).orderBy(operations.id)).toEqual([...receipts].sort((a,b)=>a.id.localeCompare(b.id)));
      await db.update(heartbeatRuns).set({status:"succeeded",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      await f.broker.reconcileTerminalAssignments(f.company.id,f.agent.id,f.binding.id);
      const [finalized]=await db.select().from(assignments).where(eq(assignments.id,f.assignment.id));
      const [released]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));expect(released.releasedAt).toBeInstanceOf(Date);
      await Promise.all([replay(acceptId,"accepted"),replay(finishId,"completed")]);
      await expect(replay(acceptId,"completed")).rejects.toThrow("conflicts");
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0]).toEqual(finalized);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,released.id)))[0]).toEqual(released);
      await expect(db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)))).resolves.toBeUndefined();
    }finally{await f.detach();}
  });

  it("keeps historical Dot result replay idempotent after provider replacement",async()=>{
    const f=await fixture(),runId=randomUUID(),session=randomUUID(),turnId="dot_"+randomUUID();
    // A retained Dot journal can settle after its agent switches provider. It
    // grants no fresh work authority and does not require a live connection.
    const [binding]=await db.insert(dotAgentBindings).values({companyId:f.company.id,agentId:f.agent.id,operatorId:f.operatorId,status:"revoked",revokedAt:new Date()}).returning();
    await db.insert(heartbeatRuns).values({id:runId,companyId:f.company.id,agentId:f.agent.id,status:"succeeded",runtimeMode:"native",driverKind:"openai_dot_mcp",nativeSessionId:session});
    const [assignment]=await db.insert(dotRunnerAssignments).values({companyId:f.company.id,agentId:f.agent.id,bindingId:binding.id,bindingGeneration:1,runId,normalizedSessionId:session,turnId,controllerGeneration:1,catalogDigest:"dot",status:"offered",projection:{},acceptBy:new Date(),expiresAt:new Date(Date.now()+60000)}).returning();
    const acceptId=randomUUID(),finishId=randomUUID();
    await db.insert(dotRunnerOperations).values([{companyId:f.company.id,assignmentId:assignment.id,requestId:acceptId,digest:"accept",command:{action:"accept"},status:"admitted"},{companyId:f.company.id,assignmentId:assignment.id,requestId:finishId,digest:"finish",command:{action:"finish"},status:"admitted"}]);
    const ref={bindingId:binding.id,bindingGeneration:1,companyId:f.company.id,agentId:f.agent.id,acceptByUnixMs:Date.now(),expiresAtUnixMs:Date.now()+60000,runId,normalizedSessionId:session,turnId,assignmentRevision:1};
    const port=dotRunnerBroker(db).port({binding:{companyId:f.company.id,agentId:f.agent.id,runId},provider:{binding:ref}});
    const settle=(requestId:string,status:string)=>port.settle({sourceEventId:randomUUID(),payload:{binding:ref,requestId,outcome:{status}}});
    await settle(acceptId,"accepted");await settle(finishId,"completed");
    const [finished]=await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id,assignment.id));expect(finished.status).toBe("settled");
    const receipts=await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId,assignment.id)).orderBy(dotRunnerOperations.id);
    await Promise.all([settle(acceptId,"accepted"),settle(finishId,"completed")]);
    await expect(settle(acceptId,"completed")).rejects.toThrow("conflicts");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id,assignment.id)))[0]).toEqual(finished);
    expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId,assignment.id)).orderBy(dotRunnerOperations.id)).toEqual(receipts);
  });

  it("rearms an unclaimed offer after a lost wake but never restarts a claimed assignment",async()=>{
    const f=await active();try {
      const first=await museReceiver(db).signal(f.binding.id);
      await db.update(mailbox).set({signalNotifiedAt:new Date(Date.now()-31000)}).where(eq(mailbox.assignmentId,f.assignment.id));
      const retry=await museReceiver(db).signal(f.binding.id);expect(retry.signal?.reference).not.toEqual(first.signal?.reference);
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
    }finally{await f.detach();}
  });

  function offerControls(f: Awaited<ReturnType<typeof active>>) {
    const envelope = { version: 1, assignmentId: f.assignment.id } as const;
    return {
      identify: (clientVersion: "10" | "11" = "11") => f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion }),
      pickup: () => f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: 0, includeOffer: true }),
      read: () => f.broker.inspect(f.subject, { ...envelope, query: "assignment.read" }),
      recover: (recoverRevision = f.assignment.revision) =>
        f.broker.inspect(f.subject, { ...envelope, query: "assignment.read", recoverRevision }),
      accept: (requestId = randomUUID()) => f.broker.act(f.subject, { ...envelope, command: "accept", requestId }),
      hold: (requestId = randomUUID()) => f.broker.act(f.subject, { ...envelope, command: "offer.hold", requestId }),
      signal: (client = db) => museReceiver(client).signal(f.binding.id, oauthResource),
      rewindSignal: () => db.update(mailbox).set({ signalNotifiedAt: new Date(Date.now() - 31_000) })
        .where(eq(mailbox.assignmentId, f.assignment.id)),
      followUp: async () => (await db.insert(mailbox).values({ companyId: f.company.id, bindingId: f.binding.id,
        bindingGeneration: f.binding.generation, assignmentId: f.assignment.id, kind: "follow_up",
        sourceEventId: randomUUID(), references: { assignmentId: f.assignment.id, commentId: randomUUID() } }).returning())[0],
      expectedSignal: (sourceEventId: string) => ({ version: 1, signal: { reference: "sha256:" + createHash("sha256")
        .update(`${f.binding.id}:${f.binding.generation}:${sourceEventId}:1`).digest("hex") } }),
    };
  }

  it.each(["10", "11"] as const)("rechecks an unread v%s offer before repeating or rearming its signal", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    try {
      await offer.identify(version);
      const first = await offer.signal();
      expect(first.signal).not.toBeNull();
      await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, f.issue.id));
      expect((await offer.signal()).signal).toBeNull();
      await offer.rewindSignal();
      await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 341_000) }).where(eq(bindings.id, f.binding.id));
      expect((await offer.signal()).signal).toBeNull();
      expect(await db.select().from(mailbox).where(eq(mailbox.assignmentId, f.assignment.id)))
        .toMatchObject([{ signalAttempt: 1 }]);
      await db.update(issues).set({ hiddenAt: null }).where(eq(issues.id, f.issue.id));
      const restored = await offer.signal();
      expect(restored.signal).not.toBeNull();
      expect(restored).not.toEqual(first);
      expect(await offer.signal()).toEqual(restored);
    } finally { await f.detach(); }
  });

  it("keeps an unread Stop visible behind a newer offer that lost checkout", async () => {
    const connection = await oauthFixture(true);
    const prior = await active(connection);
    const stop = randomUUID();
    try {
      await prior.port.dispatch({ sourceEventId: stop, payload: { kind: "authority_revoked", binding: prior.ref } });
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, prior.runId));
    } finally { await prior.detach(); }
    const f = await active(connection);
    const offer = offerControls(f);
    try {
      await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, f.issue.id));
      expect(await offer.signal()).toEqual(offer.expectedSignal(stop));
      const [control] = await db.select().from(mailbox).where(eq(mailbox.sourceEventId, stop));
      await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: control.id });
      expect((await offer.signal()).signal).toBeNull();
      expect(await db.select().from(mailbox).where(eq(mailbox.assignmentId, f.assignment.id))).toMatchObject([{ signalAttempt: 0 }]);
    } finally { await f.detach(); }
  });

  it.each(["Stop", "uncertain effects", "other hold"])("rechecks an accepted Muse correction after a long gap and %s", async change => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    try {
      await offer.identify();
      await offer.pickup();
      expect(await offer.accept()).toMatchObject({ status: "accepted" });
      await db.update(assignments).set({ acceptBy: new Date(Date.now() - 86_000) }).where(eq(assignments.id, f.assignment.id));
      await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 686_000) }).where(eq(bindings.id, f.binding.id));
      const correction = await offer.followUp();
      expect(await offer.signal()).toEqual(offer.expectedSignal(correction.sourceEventId));
      if (change === "Stop") {
        await db.update(heartbeatRuns).set({ resultJson: { operatorInterrupted: true } }).where(eq(heartbeatRuns.id, f.runId));
      } else if (change === "uncertain effects") {
        await db.update(externalAgentHolds).set({ nativeEffectsUnknown: true }).where(eq(externalAgentHolds.assignmentId, f.assignment.id));
      } else {
        await db.insert(externalAgentHolds).values({ companyId: f.company.id, agentId: f.agent.id, provider: "muse",
          bindingId: randomUUID(), bindingGeneration: 1, assignmentId: randomUUID(), runId: randomUUID() });
      }
      await offer.rewindSignal();
      expect((await offer.signal()).signal).toBeNull();
      expect((await offer.signal()).signal).toBeNull();
      expect(await db.select().from(mailbox).where(eq(mailbox.id, correction.id))).toMatchObject([{ signalAttempt: 1 }]);
      const stop = randomUUID();
      await f.port.dispatch({ sourceEventId: stop, payload: { kind: "authority_revoked", binding: f.ref } });
      await offer.followUp();
      expect(await offer.signal()).toEqual(offer.expectedSignal(stop));
      expect(await offer.signal()).toEqual(offer.expectedSignal(stop));
    } finally { await f.detach(); }
  });

  it.each(["missing", "known worker", "provider", "binding", "generation", "assignment", "run", "uncertain effects", "lost checkout"] as const)(
    "skips a blocked Muse correction (%s) and keeps earlier input eligible", async change => {
      const f = await active(await oauthFixture(true));
      const offer = offerControls(f);
      try {
        await offer.identify();
        await offer.pickup();
        expect(await offer.accept()).toMatchObject({ status: "accepted" });
        const [input] = await db.insert(mailbox).values({ companyId: f.company.id, bindingId: f.binding.id,
          bindingGeneration: f.binding.generation, assignmentId: f.assignment.id, kind: "input_available",
          sourceEventId: randomUUID(), references: {} }).returning();
        const correction = await offer.followUp();
        const mine = and(eq(externalAgentHolds.companyId, f.company.id), eq(externalAgentHolds.assignmentId, f.assignment.id));
        if (change === "missing") {
          await db.delete(externalAgentHolds).where(mine);
        } else if (change === "lost checkout") {
          await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, f.issue.id));
        } else {
          await db.update(externalAgentHolds).set({
            "known worker": { workerUnknown: false }, provider: { provider: "openai_dot" as const },
            binding: { bindingId: randomUUID() }, generation: { bindingGeneration: f.binding.generation + 1 },
            assignment: { assignmentId: randomUUID() }, run: { runId: randomUUID() },
            "uncertain effects": { nativeEffectsUnknown: true },
          }[change]).where(mine);
        }
        expect(await offer.signal()).toEqual(offer.expectedSignal(input.sourceEventId));
        expect(await offer.signal()).toEqual(offer.expectedSignal(input.sourceEventId));
        await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: input.id });
        expect((await offer.signal()).signal).toBeNull();
        expect(await db.select().from(mailbox).where(eq(mailbox.id, correction.id))).toMatchObject([{ signalAttempt: 0 }]);
      } finally { await f.detach(); }
    });

  it("locates the Muse offer by assignment across retained mailbox history", async () => {
    const connection = await oauthFixture(true);
    const prior = await active(connection);
    await prior.detach();
    await db.update(assignments).set({ status: "settled" }).where(eq(assignments.id, prior.assignment.id));
    await db.execute(sql`insert into muse_mailbox_items
      (company_id, binding_id, binding_generation, assignment_id, kind, source_event_id, "references")
      select ${prior.company.id}, ${prior.binding.id}, ${prior.binding.generation}, ${prior.assignment.id},
        'operation_result', 'retained-' || i, '{}'::jsonb from generate_series(1, 4096) i`);
    const f = await active(connection);
    const offer = offerControls(f);
    try {
      await offer.identify("10");
      await db.execute(sql`analyze muse_mailbox_items`);
      const { result, queries } = await captureTransactionQueries(db, wrappedDb => {
        const reader: typeof db = Object.create(wrappedDb);
        const broker = museRunnerBroker(reader, { publicOrigin: oauthOrigin });
        return offerControls({ ...f, broker }).read();
      });
      expect(result).toMatchObject({ assignmentId: f.assignment.id, status: "offered" });
      const lookup = queries.find(({ query }) => /from "muse_mailbox_items".*for update/is.test(query));
      expect(lookup).toBeDefined();
      const plan = await explainGenericPlan(db, lookup!);
      expect(plan).toContainEqual(expect.objectContaining({ index: "muse_mailbox_offer_idx" }));
      expect(await offer.read()).toMatchObject({ status: "already_presented", revision: f.assignment.revision });
      expect(f.sent).toHaveLength(0);
    } finally {
      await f.detach();
    }
  });

  it.each(["10", "11"] as const)("closes the foreground assignment read with the unclaimed v%s offer", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    const contact = f.binding.receiverContactAt!.getTime();
    try {
      await offer.identify(version);
      await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(contact + 1_800_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(f.assignment.acceptBy.getTime() - 1);
      expect(await offer.read()).toMatchObject({ assignmentId: f.assignment.id, status: "offered" });
      for (const now of [f.assignment.acceptBy.getTime(), contact + 686_000]) {
        vi.setSystemTime(now);
        const page = await offer.pickup();
        expect(page.items).toMatchObject([{ kind: "assignment", assignmentId: f.assignment.id }]);
        expect(page).not.toHaveProperty("offer");
        await expect(offer.read()).rejects.toMatchObject({ status: 409, message: "Muse offer expired." });
        await expect(offer.accept()).rejects.toMatchObject({ status: 409 });
      }
      expect(f.sent).toHaveLength(0);
    } finally { vi.useRealTimers(); await f.detach(); }
  });

  it.each(["10", "11"] as const)("keeps an accepted v%s foreground assignment readable after the claim deadline", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    const contact = f.binding.receiverContactAt!.getTime();
    try {
      await offer.identify(version);
      await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(contact + 1_800_000) })
        .where(eq(nativeRunFinalizations.runId, f.runId));
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(contact + 341_000);
      expect(await offer.pickup()).toMatchObject({ offer: { assignmentId: f.assignment.id, status: "offered" } });
      expect(f.sent).toHaveLength(0);
      const requestId = randomUUID();
      const receipt = await offer.accept(requestId);
      expect(receipt).toMatchObject({ status: "accepted" });
      vi.setSystemTime(contact + 686_000);
      expect(await offer.read()).toMatchObject({ assignmentId: f.assignment.id, status: "accepted" });
      expect(await offer.accept(requestId)).toEqual(receipt);
      expect(f.sent.map(command => command.requestId)).toEqual([requestId]);
      expect(await offer.identify(version)).toMatchObject({ detectorContact: "overdue", setupComplete: false });
    } finally { vi.useRealTimers(); await f.detach(); }
  });

  it.each([
    { version: "10", field: "acceptBy", hold: false },
    { version: "11", field: "acceptBy", hold: true },
    { version: "11", field: "expiresAt", hold: false },
  ] as const)("keeps a correction from waking an unclaimed Muse offer after $field on v$version", async ({ version, field, hold }) => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    const { signal } = offer;
    try {
      await offer.identify(version);
      expect((await signal()).signal).not.toBeNull();
      expect(await offer.pickup()).toHaveProperty("offer");
      if (hold) await offer.hold();
      const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "user", authorUserId: f.operatorId, body: "Change the pending request." }).returning();
      const linked = await db.transaction(tx => publishActiveMuseComment(tx as unknown as typeof db, {
        companyId: f.company.id, agentId: f.agent.id, bindingId: f.binding.id, runId: f.runId,
        issueId: f.issue.id, commentId: comment.id,
      }));
      expect(linked).toMatchObject({ assignmentId: f.assignment.id, consumed: false });
      expect((await signal()).signal).toBeNull();
      const mixed = await offer.pickup();
      const status = hold ? "held" : "already_presented";
      expect(mixed).toMatchObject({ status, items: [{ kind: "assignment" }, { kind: "follow_up" }] });
      expect(mixed).not.toHaveProperty("offer");
      expect(await offer.read()).toMatchObject({ status });
      await db.update(assignments).set({ [field]: new Date(Date.now() - 1_000) }).where(eq(assignments.id, f.assignment.id));
      expect((await signal()).signal).toBeNull();
      await expect(offer.accept()).rejects.toThrow();
      const stop = randomUUID();
      await f.port.dispatch({ sourceEventId: stop, payload: { kind: "authority_revoked", binding: f.ref } });
      expect(await signal()).toEqual(offer.expectedSignal(stop));
      expect((await offer.pickup()).items).toMatchObject([
        { kind: "assignment" }, { kind: "follow_up", references: { commentId: comment.id } }, { kind: "authority_revoked" },
      ]);
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it.each(["inline", "explicit"])("recovers a lost %s full response without issuing a fresh offer", async mode => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify();
      await expect(offer.recover()).rejects.toThrow();
      if (mode === "inline") await offer.pickup();
      else await offer.read();
      expect(await offer.pickup()).toMatchObject({ status: "already_presented" });
      expect(await offer.read()).not.toHaveProperty("original");
      await expect(offer.recover(f.assignment.revision + 1)).rejects.toThrow();
      const recovery = await offer.recover();
      expect(recovery).toMatchObject({ status: "already_presented", original: {
        assignmentId: f.assignment.id, revision: f.assignment.revision, binding: { runId: f.runId } } });
      expect(recovery.instructions).toContain("Inspection only");
      expect(recovery).not.toHaveProperty("original.directChatReply");
      expect(await offer.recover()).toEqual(recovery);
      expect(f.sent).toHaveLength(0);
      await offer.hold();
      await expect(offer.recover()).rejects.toThrow();
      const stopEventId = randomUUID();
      await f.port.dispatch({ sourceEventId: stopEventId, payload: { kind: "authority_revoked", binding: f.ref } });
      expect(await offer.signal()).toEqual(offer.expectedSignal(stopEventId));
      expect(await offer.pickup()).toMatchObject({ items: [{ kind: "assignment" }, { kind: "authority_revoked" }] });
      await expect(offer.accept()).rejects.toThrow();
      await expect(offer.recover()).rejects.toThrow();
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it("honors a v11 hold on an older presentation committed after the duplicate mailbox snapshot", async () => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify();
      await offer.pickup();
      await db.update(mailbox).set({ references: sql`${mailbox.references} - 'offerPresentedVersion'` })
        .where(and(eq(mailbox.assignmentId, f.assignment.id), eq(mailbox.kind, "assignment")));
      const transact = db.transaction.bind(db);
      const snapshot = vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, config) => {
        const page = await transact(fn, config);
        await offer.hold();
        return page;
      });
      const duplicate = await offer.pickup().finally(() => snapshot.mockRestore());
      expect(duplicate).toMatchObject({ status: "held" });
      expect(duplicate.instructions).not.toContain("recoverRevision");
      await expect(offer.recover()).rejects.toThrow();
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it.each(["10", "11"] as const)("guides v%s operator inspection after duplicate pickup without restoring the offer or advancing the cursor", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    try {
      const identity = await offer.identify(version);
      const pages = await Promise.all([offer.pickup(), offer.pickup()]);
      const first = pages.find(page => page.offer);
      const duplicate = pages.find(page => page.status === "already_presented");
      expect(first).toBeDefined();
      expect(duplicate).toBeDefined();
      await offer.followUp();
      const mixed = await offer.pickup();
      expect(mixed.items).toMatchObject([{ kind: "assignment" }, { kind: "follow_up" }]);
      const recovered = await offer.recover();
      expect(recovered).not.toHaveProperty("original.directChatReply");
      expect(recovered.instructions).not.toContain("recoverRevision");
      const [delivery] = await db.select().from(mailbox).where(and(eq(mailbox.assignmentId, f.assignment.id), eq(mailbox.kind, "assignment")));
      await db.update(mailbox).set({ references: { ...delivery.references, revision: f.assignment.revision + 1 } }).where(eq(mailbox.id, delivery.id));
      const stale = await offer.pickup();
      expect(stale).toMatchObject({ status: "already_presented" });
      expect(stale).not.toHaveProperty("assignmentId");
      expect(stale.instructions).not.toContain("recoverRevision");
      await db.update(mailbox).set({ references: delivery.references }).where(eq(mailbox.id, delivery.id));
      let held: Record<string, unknown> | undefined;
      if (version === "11") {
        await offer.hold();
        held = await offer.pickup();
        expect(held).toMatchObject({ status: "held" });
        await expect(offer.recover()).rejects.toThrow();
      } else {
        await expect(offer.hold()).rejects.toThrow();
      }
      await f.port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: f.ref } });
      const stopped = await offer.pickup();
      expect(stopped.items).toContainEqual(expect.objectContaining({ kind: "authority_revoked" }));
      await expect(offer.recover()).rejects.toThrow();
      const empty = { bindingId: f.binding.id, generation: f.binding.generation, items: [], nextCursor: 0 };
      execFileSync("python3", [
        fileURLToPath(new URL("./fixtures/muse-client-contract.py", import.meta.url)),
        fileURLToPath(new URL(`../services/scripts/v${version}/client.py`, import.meta.url)), "--pickup-recovery",
      ], { input: JSON.stringify({ identity, first, duplicate, mixed, empty, recovered, held, stopped,
        scope: { companyId: f.company.id, companyName: f.company.name, agentId: f.agent.id, agentName: f.agent.name } }),
        stdio: ["pipe", "pipe", "pipe"], timeout: 10000 });
      for (const page of [duplicate, mixed]) {
        expect(page).toMatchObject({ status: "already_presented", assignmentId: f.assignment.id, revision: f.assignment.revision,
          instructions: expect.stringContaining("recoverRevision") });
        expect(page?.instructions).toContain("automatic wake");
        expect(page?.instructions).toContain("operator");
      }
      expect(f.sent).toHaveLength(0);
      expect((await db.select().from(bindings).where(eq(bindings.id, f.binding.id)))[0].workerCursor).toBe(0);
    } finally { await f.detach(); }
  });

  it.each(["10", "11"] as const)("keeps an oversized v%s assignment unread after the explicit fallback and still delivers Stop", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    try {
      await offer.identify(version);
      await db.update(assignments).set({ projection: { ...f.assignment.projection, text: "界".repeat(667_000) } })
        .where(eq(assignments.id, f.assignment.id));
      const first = await offer.signal();
      expect(first.signal).not.toBeNull();
      const page = await offer.pickup();
      expect(page).toMatchObject({ items: [{ kind: "assignment", assignmentId: f.assignment.id }] });
      expect(page).not.toHaveProperty("offer");
      expect(await offer.read()).toEqual({ status: "offer_too_large", instructions: expect.stringContaining("Stop") });
      const [item] = await db.select({ references: mailbox.references }).from(mailbox)
        .where(and(eq(mailbox.assignmentId, f.assignment.id), eq(mailbox.kind, "assignment")));
      expect(item.references).not.toHaveProperty("offerPresented");
      expect(item.references).not.toHaveProperty("offerPresentedVersion");
      await expect(offer.recover()).rejects.toThrow();
      await expect(offer.hold()).rejects.toThrow();
      await offer.rewindSignal();
      const retry = await offer.signal();
      expect(retry.signal).not.toBeNull();
      expect(retry).not.toEqual(first);
      const stopEventId = randomUUID();
      await f.port.dispatch({ sourceEventId: stopEventId, payload: { kind: "authority_revoked", binding: f.ref } });
      expect(await offer.signal()).toEqual(offer.expectedSignal(stopEventId));
      await expect(offer.read()).rejects.toThrow();
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it("rearms a lost v11 wake until inline presentation and resumes feedback wakes after acceptance", async () => {
    const f = await active();
    const offer = offerControls(f);
    const replica = createDb(externalDatabaseUrl ?? temporary!.connectionString);
    try {
      await offer.identify();
      const first = await offer.signal();
      expect(first.signal).not.toBeNull();
      expect(await offer.signal()).toEqual(first);
      await offer.rewindSignal();
      const retry = await offer.signal();
      expect(retry.signal).not.toBeNull();
      expect(retry).not.toEqual(first);
      expect(await offer.pickup()).toMatchObject({ offer: { status: "offered", binding: { runId: f.runId } } });
      expect(await offer.pickup()).not.toHaveProperty("offer");
      const pending = await offer.followUp();
      const mixed = await offer.pickup();
      expect(mixed).toMatchObject({ status: "already_presented", items: [{ kind: "assignment" }, { kind: "follow_up" }] });
      expect(mixed).not.toHaveProperty("offer");
      await offer.rewindSignal();
      expect((await offer.signal(replica)).signal).toBeNull();
      for (let count = 0; count < 2; count++) expect(await offer.read()).toMatchObject({ status: "already_presented" });
      expect((await db.select().from(bindings).where(eq(bindings.id, f.binding.id)))[0].workerCursor).toBe(0);
      expect((await db.select().from(assignments).where(eq(assignments.id, f.assignment.id)))[0])
        .toMatchObject({ status: "offered", claimedAt: null });
      const requestId = randomUUID();
      const accepted = await offer.accept(requestId);
      expect(accepted).toMatchObject({ status: "accepted" });
      expect(await offer.accept(requestId)).toEqual(accepted);
      await expect(offer.accept()).rejects.toThrow();
      await expect(offer.hold(requestId)).rejects.toThrow();
      expect(f.sent.map(op => op.requestId)).toEqual([requestId]);
      expect(await offer.signal(replica)).toEqual(offer.expectedSignal(pending.sourceEventId));
      const second = await offer.followUp();
      expect(await offer.signal(replica)).toEqual(offer.expectedSignal(second.sourceEventId));
    } finally {
      await f.detach();
      await museReceiver(replica).stop();
      await replica.$client.end({ timeout: 2 });
    }
  });

  it("rearms a reference-only v11 batch until an explicit read and still signals Stop", async () => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify();
      await offer.followUp();
      const first = await offer.signal();
      expect(first.signal).not.toBeNull();
      const page = await offer.pickup();
      expect(page).toMatchObject({ items: [{ kind: "assignment" }, { kind: "follow_up" }] });
      expect(page).not.toHaveProperty("offer");
      await offer.rewindSignal();
      const retry = await offer.signal();
      expect(retry.signal).not.toBeNull();
      expect(retry).not.toEqual(first);
      expect(await offer.read()).toMatchObject({ status: "offered" });
      expect(await offer.read()).toMatchObject({ status: "already_presented" });
      expect((await offer.signal()).signal).toBeNull();
      const stopEventId = randomUUID();
      await f.port.dispatch({ sourceEventId: stopEventId, payload: { kind: "authority_revoked", binding: f.ref } });
      await offer.followUp();
      expect(await offer.signal()).toEqual(offer.expectedSignal(stopEventId));
      expect(await offer.signal()).toEqual(offer.expectedSignal(stopEventId));
    } finally { await f.detach(); }
  });

  it.each(["10", "11"] as const)("keeps a presented v%s offer quiet when a correction follows the saved cursor", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    const read = (after: number) => f.broker.inspect(f.subject, { version: 1, query: "mailbox", after, includeOffer: true });
    const { signal } = offer;
    try {
      await offer.identify(version);
      expect((await signal()).signal).not.toBeNull();
      const first = await read(0);
      expect(first.offer).toMatchObject({ status: "offered" });
      const cursor = Number(first.nextCursor);
      expect((await read(cursor)).items).toEqual([]);
      const correction = await offer.followUp();
      expect((await signal()).signal).toBeNull();
      const page = await read(cursor);
      expect(page.items).toMatchObject([{ kind: "follow_up", id: correction.id }]);
      expect(page).not.toHaveProperty("offer");
      expect(await offer.read()).toMatchObject({ status: "already_presented", revision: f.assignment.revision });
      expect((await db.select().from(bindings).where(eq(bindings.id, f.binding.id)))[0].workerCursor).toBe(cursor);
      expect(f.sent).toHaveLength(0);
      expect(await offer.accept()).toMatchObject({ status: "accepted" });
      expect(await signal()).toEqual(offer.expectedSignal(correction.sourceEventId));
    } finally { await f.detach(); }
  });

  it("preserves the only full v10 response when a board listener fails", async () => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    const listener = vi.fn(() => { throw new Error("Board unavailable"); });
    const unsubscribe = subscribeCompanyLiveEvents(f.company.id, event => {
      if (event.type === "heartbeat.run.progress" && event.payload.executionProjectionChanged) listener();
    });
    try {
      await offer.identify("10");
      expect(await offer.pickup()).toHaveProperty("offer");
      expect(await offer.read()).toMatchObject({ status: "already_presented" });
      expect(listener).toHaveBeenCalledOnce();
    } finally { unsubscribe(); await f.detach(); }
  });

  it.each(["10", "11"] as const)("keeps the board on the unaccepted v%s offer after a lost pickup response", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    const updates: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(f.company.id, event => {
      if (event.type === "heartbeat.run.progress" && event.payload.executionProjectionChanged) updates.push(event.payload);
    });
    const project = () => executionProjectionForRun(db, f.company.id, f.runId);
    try {
      await db.update(nativeRunFinalizations).set({ phase: "observed" }).where(eq(nativeRunFinalizations.runId, f.runId));
      await offer.identify(version);
      expect(await project()).toMatchObject({ label: "Waiting for Muse", canStop: true });
      await offer.pickup();
      expect(await offer.pickup()).toMatchObject({ status: "already_presented", revision: f.assignment.revision });
      const waiting = {
        phase: "waiting_for_provider", cause: "muse_offer_presented", label: "Awaiting Muse acceptance", canStop: true,
        nextAction: expect.stringMatching(/Don’t repeat pickup.*inspect the original offer without accepting it.*saved offer is missing.*use Stop/),
      };
      expect(await project()).toMatchObject(waiting);
      await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 341_000) }).where(eq(bindings.id, f.binding.id));
      expect(await offer.recover()).toHaveProperty("original");
      expect(await project()).toMatchObject(waiting);
      await db.update(assignments).set({ revision: f.assignment.revision + 1 }).where(eq(assignments.id, f.assignment.id));
      expect(await project()).toMatchObject({ cause: "muse_receiver_wait" });
      expect(updates).toEqual([{ issueId: f.issue.id, runId: f.runId, agentId: f.agent.id, executionProjectionChanged: true }]);
      expect(f.sent).toHaveLength(0);
      await db.update(assignments).set({ revision: f.assignment.revision, acceptBy: new Date(Date.now() - 1000) })
        .where(eq(assignments.id, f.assignment.id));
      expect(await project()).toMatchObject({ cause: "muse_offer_expiring" });
    } finally { unsubscribe(); await f.detach(); }
  });

  it.each(["10", "11"] as const)("fences v%s offer inspection and acceptance as soon as Stop is requested", async version => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify(version);
      expect(await offer.pickup()).toHaveProperty("offer");
      for (const resultJson of [{ operatorInterrupted: true }, { executionCancellation: { state: "requested", requestedAt: new Date().toISOString() } }]) {
        await db.update(heartbeatRuns).set({ resultJson }).where(eq(heartbeatRuns.id, f.runId));
        await expect(offer.recover()).rejects.toMatchObject({ status: 403 });
        await expect(offer.accept()).rejects.toMatchObject({ status: 403 });
        expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({
          phase: "finishing", cause: "muse_stopping", label: "Stopping in Paperclip", canStop: false,
        });
      }
      expect(f.sent).toHaveLength(0);
      const [assignment] = await db.select().from(assignments).where(eq(assignments.id, f.assignment.id));
      expect(assignment).toMatchObject({ status: "offered", claimedAt: null });
    } finally { await f.detach(); }
  });

  it.each(["10", "11"] as const)("blocks an accepted v%s assignment read during Stop and preserves the cleanup lane", async version => {
    const f = await active(await oauthFixture(true));
    const offer = offerControls(f);
    try {
      await offer.identify(version);
      expect(await offer.pickup()).toHaveProperty("offer");
      const requestId = randomUUID();
      expect(await offer.accept(requestId)).toMatchObject({ status: "accepted" });
      expect(await offer.read()).toMatchObject({ status: "accepted", assignmentId: f.assignment.id });
      await db.update(nativeRunFinalizations).set({ phase: "observed" }).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({ phase: "working", cause: null });
      const [pending] = await db.update(heartbeatRuns).set({
        resultJson: { executionCancellation: { state: "requested", requestedAt: new Date().toISOString() } },
      }).where(eq(heartbeatRuns.id, f.runId)).returning({ status: heartbeatRuns.status, phase: heartbeatRuns.nativePhase });
      expect(pending.status).toBe("running");
      expect(["turn_stopping", "turn_stopped"]).not.toContain(pending.phase);
      await expect(offer.read()).rejects.toMatchObject({ status: 403 });
      expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({ cause: "muse_stopping", canStop: false });
      const stopId = randomUUID();
      await f.port.dispatch({ sourceEventId: stopId, payload: { kind: "authority_revoked", binding: f.ref } });
      expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({ cause: "muse_stopping", canStop: false });
      expect(await museReceiver(db).signal(f.binding.id, oauthResource)).toEqual(offer.expectedSignal(stopId));
      expect((await offer.pickup()).items).toContainEqual(expect.objectContaining({ kind: "authority_revoked" }));
      const before = (await f.broker.bindingForAgent(f.company.id, f.agent.id))!;
      await f.broker.cleanup(f.subject, { command: "worker.quiescent", boundary: before.stop.boundary!, requestId: randomUUID() });
      expect((await f.broker.bindingForAgent(f.company.id, f.agent.id))!.stop.status).toBe("worker_reported");
      expect(f.sent.map(op => op.requestId)).toEqual([requestId]);
    } finally { await f.detach(); }
  });

  it("rechecks Stop between the Muse assignment snapshot and the native claim", async () => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify("10");
      expect(await offer.read()).toMatchObject({ status: "offered" });
      const transact = db.transaction.bind(db);
      const admission = vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, config) => {
        await db.update(heartbeatRuns).set({ resultJson: { operatorInterrupted: true } }).where(eq(heartbeatRuns.id, f.runId));
        return transact(fn, config);
      });
      await expect(offer.accept().finally(() => admission.mockRestore())).rejects.toMatchObject({ status: 403 });
      expect(f.sent).toHaveLength(0);
      expect(await db.select().from(operations).where(eq(operations.assignmentId, f.assignment.id))).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it("retains the offer's original version when an upgrade races presentation", async () => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify("10");
      const transact = db.transaction.bind(db);
      const admission = vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, config) => {
        await offer.identify("11");
        return transact(fn, config);
      });
      const first = await offer.read().finally(() => admission.mockRestore());
      expect(first.status).toBe("offered");
      expect(first.instructions).not.toContain("offer.hold");
      await expect(offer.hold()).rejects.toThrow();
      expect(await offer.pickup()).toMatchObject({ status: "already_presented" });
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it("preserves a pending v10 decision across upgrade without granting v11 hold authority", async () => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify("10");
      expect(await offer.read()).toMatchObject({ status: "offered" });
      await expect(offer.hold()).rejects.toThrow();
      await offer.identify();
      await expect(offer.hold()).rejects.toThrow();
      await offer.rewindSignal();
      expect((await offer.signal()).signal).toBeNull();
      expect(await offer.read()).toMatchObject({ status: "already_presented" });
      expect(await offer.pickup()).not.toHaveProperty("offer");
      await expect(offer.hold()).rejects.toThrow();
      expect(f.sent).toHaveLength(0);
    } finally { await f.detach(); }
  });

  it("requires a presented v11 offer before recording a durable hold", async () => {
    const f = await active();
    const offer = offerControls(f);
    const updates: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(f.company.id, event => {
      if (event.type === "heartbeat.run.progress" && event.payload.executionProjectionChanged) updates.push(event.payload);
    });
    let detach = f.detach;
    try {
      await offer.identify();
      await expect(offer.hold()).rejects.toThrow();
      expect(await offer.read()).toMatchObject({ status: "offered" });
      const requestId = randomUUID();
      const held = { status: "held", requestId, assignmentId: f.assignment.id };
      await db.update(nativeRunFinalizations).set({ phase: "observed" }).where(eq(nativeRunFinalizations.runId, f.runId));
      expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({ cause: "muse_offer_presented" });
      expect(await offer.hold(requestId)).toEqual(held);
      expect(await executionProjectionForRun(db, f.company.id, f.runId)).toMatchObject({
        label: "Muse paused for review", cause: "muse_offer_held", canStop: true,
      });
      expect(await offer.hold(requestId)).toEqual(held);
      expect(await offer.read()).toMatchObject({ status: "held" });
      await expect(offer.accept(requestId)).rejects.toThrow();
      await expect(offer.accept()).rejects.toThrow();
      await detach();
      const send = vi.fn();
      detach = await f.port.attach(send, undefined, true);
      await expect(offer.accept()).rejects.toThrow();
      await db.update(assignments).set({ acceptBy: new Date(Date.now() - 1_000) }).where(eq(assignments.id, f.assignment.id));
      expect(await offer.hold(requestId)).toEqual(held);
      await expect(offer.hold()).rejects.toThrow();
      const progress = { issueId: f.issue.id, runId: f.runId, agentId: f.agent.id, executionProjectionChanged: true };
      expect(updates).toEqual([progress, progress]);
      expect(f.sent).toHaveLength(0);
      expect(send).not.toHaveBeenCalled();
    } finally { unsubscribe(); await detach(); }
  });

  it.each([false, true])("serializes v11 acceptance against a hold (same request key: %s)", async sameKey => {
    const f = await active();
    const offer = offerControls(f);
    try {
      await offer.identify();
      expect(await offer.read()).toMatchObject({ status: "offered" });
      const acceptId = randomUUID(), holdId = sameKey ? acceptId : randomUUID();
      const [accepted, held] = await Promise.allSettled([offer.accept(acceptId), offer.hold(holdId)]);
      if (accepted.status === "fulfilled") {
        expect(accepted.value).toMatchObject({ status: "accepted" });
        expect(held.status).toBe("rejected");
        expect(f.sent.map(op => op.requestId)).toEqual([acceptId]);
      } else {
        expect(held).toEqual({ status: "fulfilled", value: { status: "held", requestId: holdId, assignmentId: f.assignment.id } });
        expect(f.sent).toHaveLength(0);
      }
    } finally { await f.detach(); }
  });

  it("rearms an unread offer but stops waking once the worker acknowledges the batch", async () => {
    const f = await active();
    try {
      const receiver = museReceiver(db);
      const original = await receiver.signal(f.binding.id);
      expect(original.signal).not.toBeNull();
      const [late] = await db.insert(mailbox).values({
        companyId: f.company.id, bindingId: f.binding.id, bindingGeneration: f.binding.generation,
        kind: "assignment", assignmentId: null, sourceEventId: randomUUID(), references: { assignmentId: randomUUID() },
      }).returning();
      const page = await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: 0, includeOffer: true });
      expect(page).toMatchObject({ nextCursor: late.id, items: [{ assignmentId: f.assignment.id }, { id: late.id }] });
      expect(await receiver.signal(f.binding.id)).toEqual(original);
      await db.update(mailbox).set({ signalNotifiedAt: new Date(Date.now() - 31_000) })
        .where(eq(mailbox.assignmentId, f.assignment.id));
      const retry = await receiver.signal(f.binding.id);
      expect(retry.signal).not.toBeNull();
      expect(retry).not.toEqual(original);
      const empty = await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: late.id, includeOffer: true });
      expect(empty).toMatchObject({ items: [], nextCursor: late.id });
      expect(empty).not.toHaveProperty("offer");
      await db.update(mailbox).set({ signalNotifiedAt: new Date(Date.now() - 31_000) })
        .where(eq(mailbox.assignmentId, f.assignment.id));
      expect((await receiver.signal(f.binding.id)).signal).toBeNull();
      const [acknowledged] = await db.select().from(mailbox).where(eq(mailbox.assignmentId, f.assignment.id));
      expect(acknowledged.signalAttempt).toBe(2);
      const [untouched] = await db.select().from(mailbox).where(eq(mailbox.id, late.id));
      expect(untouched.signalAttempt).toBe(0);
    } finally {
      await f.detach();
    }
  });
  it("signals a follow-up without waking again for the already acknowledged offer",async()=>{
    const f=await active();try {
      const offered=await museReceiver(db).signal(f.binding.id);
      const offerPage=await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:0}) as {nextCursor:number};
      await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:offerPage.nextCursor});
      await db.update(mailbox).set({signalNotifiedAt:new Date(Date.now()-31000)}).where(eq(mailbox.assignmentId,f.assignment.id));
      const [followUp]=await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,
        assignmentId:f.assignment.id,kind:"follow_up",sourceEventId:randomUUID(),references:{assignmentId:f.assignment.id}}).returning();

      const expectedFollowUp={version:1 as const,signal:{reference:"sha256:"+createHash("sha256").update(`${f.binding.id}:${f.binding.generation}:${followUp.sourceEventId}:1`).digest("hex")}};
      expect(await museReceiver(db).signal(f.binding.id)).toEqual(expectedFollowUp);
      expect(await museReceiver(db).signal(f.binding.id)).toEqual(expectedFollowUp);
      expect(offered.signal?.reference).not.toBe(expectedFollowUp.signal.reference);
      expect((await db.select().from(mailbox).where(eq(mailbox.id,followUp.id)))[0].signalAttempt).toBe(1);

      const followUpPage=await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:offerPage.nextCursor}) as {nextCursor:number};
      await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:followUpPage.nextCursor});
      expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
      const [original] = await db.select().from(mailbox).where(eq(mailbox.id, offerPage.nextCursor));
      expect(original.signalAttempt).toBe(1);
    }finally{await f.detach();}
  });
  it("signals the newest unacknowledged event without flipping back to an older operation result",async()=>{
    const f=await active();try {
      const [operationResult]=await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,
        kind:"operation_result",sourceEventId:randomUUID(),references:{}}).returning();
      const [followUp]=await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,
        assignmentId:f.assignment.id,kind:"follow_up",sourceEventId:randomUUID(),references:{assignmentId:f.assignment.id}}).returning();
      const expected={version:1 as const,signal:{reference:"sha256:"+createHash("sha256").update(`${f.binding.id}:${f.binding.generation}:${followUp.sourceEventId}:1`).digest("hex")}};

      expect(followUp.id).toBeGreaterThan(operationResult.id);
      expect(await museReceiver(db).signal(f.binding.id)).toEqual(expected);
      expect(await museReceiver(db).signal(f.binding.id)).toEqual(expected);
      expect((await db.select().from(mailbox).where(eq(mailbox.id,operationResult.id)))[0].signalAttempt).toBe(0);
    }finally{await f.detach();}
  });
  it.each(["acceptBy", "expiresAt"] as const)("skips an expired unclaimed offer (%s) and signals newer input",async(field)=>{
    const f=await active();try {
      await db.update(assignments).set({[field]:new Date(Date.now()-1000)}).where(eq(assignments.id,f.assignment.id));
      expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
      const [input]=await db.insert(mailbox).values({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:f.binding.generation,
        assignmentId:f.assignment.id,kind:"input_available",sourceEventId:randomUUID(),references:{}}).returning();
      const expected={version:1 as const,signal:{reference:"sha256:"+createHash("sha256").update(`${f.binding.id}:${f.binding.generation}:${input.sourceEventId}:1`).digest("hex")}};

      expect(await museReceiver(db).signal(f.binding.id)).toEqual(expected);
      await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:input.id});
      expect((await museReceiver(db).signal(f.binding.id)).signal).toBeNull();
    }finally{await f.detach();}
  });
  it.each([9,10])("wakes the exact v%i detector for a distinct offer after native success and mailbox acknowledgement",async(version)=>{
    const first=await active(await oauthFixture(true));
    let second:Awaited<ReturnType<typeof active>>|undefined;
    try {
      const poll=()=>museReceiver(db).signal(first.binding.id,oauthResource);
      const offeredA=await poll();expect(offeredA.signal?.reference).toMatch(/^sha256:[a-f0-9]{64}$/);
      const firstPage=await first.broker.inspect(first.subject,{version:1,query:"mailbox",after:0,...(version===10?{includeOffer:true as const}:{})});
      if(version===10)expect(firstPage.offer).toMatchObject({assignmentId:first.assignment.id});
      else expect(firstPage).not.toHaveProperty("offer");
      expect(await first.broker.act(first.subject,{version:1,command:"accept",assignmentId:first.assignment.id,requestId:randomUUID()})).toMatchObject({status:"accepted"});
      expect(await first.broker.act(first.subject,{version:1,command:"finish",assignmentId:first.assignment.id,requestId:randomUUID(),result:{}})).toMatchObject({status:"completed"});
      await db.update(heartbeatRuns).set({status:"succeeded",finishedAt:new Date()}).where(eq(heartbeatRuns.id,first.runId));
      await first.broker.reconcileTerminalAssignments(first.company.id,first.agent.id,first.binding.id);
      const [completed]=await db.select().from(assignments).where(eq(assignments.id,first.assignment.id));
      expect(completed).toMatchObject({status:"settled",nativeAcceptedAt:expect.any(Date),acceptedResultAt:expect.any(Date),finalizedAt:expect.any(Date)});
      const inbox=await first.broker.inspect(first.subject,{version:1,query:"mailbox",after:0}) as {items:Array<{assignmentId:string|null}>;nextCursor:number};
      expect(inbox.items.some(item=>item.assignmentId===first.assignment.id)).toBe(true);
      await first.broker.inspect(first.subject,{version:1,query:"mailbox",after:inbox.nextCursor});
      expect((await db.select().from(bindings).where(eq(bindings.id,first.binding.id)))[0].workerCursor).toBe(inbox.nextCursor);
      const idleAfterSuccess=await poll();expect(idleAfterSuccess).toEqual({version:1,signal:null});
      await first.detach();
      second=await active(first);
      expect(second.assignment.id).not.toBe(first.assignment.id);expect(second.runId).not.toBe(first.runId);
      expect(second.assignment.bindingId).toBe(first.binding.id);expect(second.assignment.bindingGeneration).toBe(first.binding.generation);
      const [offerB]=await db.select().from(mailbox).where(and(eq(mailbox.assignmentId,second.assignment.id),eq(mailbox.kind,"assignment")));
      const offeredB=await poll();
      expect(offeredB).toEqual({version:1,signal:{reference:"sha256:"+createHash("sha256").update(`${first.binding.id}:${first.binding.generation}:${offerB.sourceEventId}:1`).digest("hex")}});
      expect(offeredB.signal?.reference).not.toBe(offeredA.signal?.reference);
      const duplicateB=await poll();expect(duplicateB).toEqual(offeredB);
      await db.update(mailbox).set({signalNotifiedAt:new Date(Date.now()-31000)}).where(eq(mailbox.id,offerB.id));
      const rearmedB=await poll();
      expect(rearmedB).toEqual({version:1,signal:{reference:"sha256:"+createHash("sha256").update(`${first.binding.id}:${first.binding.generation}:${offerB.sourceEventId}:2`).digest("hex")}});
      expect(rearmedB.signal?.reference).not.toBe(offeredB.signal?.reference);
      expect(await second.broker.act(second.subject,{version:1,command:"accept",assignmentId:second.assignment.id,requestId:randomUUID()})).toMatchObject({status:"accepted"});
      const [claimed]=await db.select().from(assignments).where(eq(assignments.id,second.assignment.id));
      expect(claimed).toMatchObject({claimedAt:expect.any(Date),nativeAcceptedAt:expect.any(Date)});
      const idleAfterClaim=await poll();expect(idleAfterClaim).toEqual({version:1,signal:null});
      const proof=JSON.parse(execFileSync("python3",[
        fileURLToPath(new URL("./fixtures/muse-client-contract.py",import.meta.url)),
        fileURLToPath(new URL(`../services/scripts/v${version}/client.py`,import.meta.url)),"--receiver-sequence",
      ],{input:JSON.stringify({firstPage,bindingId:first.binding.id,origin:oauthOrigin,scope:{companyId:first.company.id,companyName:first.company.name,agentId:first.agent.id,agentName:first.agent.name},responses:[offeredA,idleAfterSuccess,offeredB,duplicateB,rearmedB,idleAfterClaim]}),encoding:"utf8",timeout:10000}));
      expect(proof).toEqual({outputs:["wake","idle","wake","duplicate","wake","idle"],providerAcknowledgement:"not_observed"});
    }finally{await second?.detach();await first.detach();}
  });
  it("rejects missing public origin before replacing a durable connection",async()=>{
    const f=await fixture(),state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    // A broker instance keeps its configured public origin; use a fresh DB
    // wrapper to exercise the same persisted binding with a bad setup origin.
    const bad=museRunnerBroker(createDb(externalDatabaseUrl??temporary!.connectionString),{publicOrigin:"http://invalid.example"});
    await expect(bad.createPairing({companyId:f.company.id,agentId:f.agent.id,operatorId:f.operatorId,replaceBindingId:f.binding.id,expectedRevision:state.revision})).rejects.toThrow("HTTPS");
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].revokedAt).toBeNull();
  });

  it("denies an existing subject after its same-provider configured binding changes",async()=>{
    const f=await fixture();await db.update(agents).set({adapterConfig:{provider:"muse",museBindingId:randomUUID(),allowUnmeteredProvider:true}}).where(eq(agents.id,f.agent.id));
    await expect(f.broker.inspect(f.subject,{version:1,query:"task.list"})).rejects.toThrow("authority");
    await expect(f.identity.authenticate(f.credentials.accessToken)).rejects.toThrow("authority");
  });

  it.each(["success", "failed", "running", "uncommitted", "pending operation", "unknown effect", "prior stop"] as const)(
    "disconnect before Muse maintenance preserves the correct stop state for %s",
    async outcome => {
      const f = await active(await oauthFixture(true));
      try {
        const command = { version: 1, assignmentId: f.assignment.id } as const;
        await f.broker.act(f.subject, { ...command, command: "accept", requestId: randomUUID() });
        await f.broker.act(f.subject, { ...command, command: "finish", requestId: randomUUID(), result: {} });
        const finishedAt = new Date();
        if (outcome !== "running") {
          await db.update(heartbeatRuns).set({ status: outcome === "failed" ? "failed" : "succeeded", finishedAt })
            .where(eq(heartbeatRuns.id, f.runId));
          if (outcome !== "uncommitted") {
            await db.update(nativeRunFinalizations).set({ phase: "committed" })
              .where(eq(nativeRunFinalizations.runId, f.runId));
          }
        }
        if (outcome === "pending operation") {
          await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
            requestId: randomUUID(), digest: "pending", command: { action: "tool" }, status: "pending" });
        }
        if (outcome === "unknown effect") {
          await db.update(externalAgentHolds).set({ nativeEffectsUnknown: true })
            .where(eq(externalAgentHolds.assignmentId, f.assignment.id));
        }
        if (outcome === "prior stop") {
          await db.update(externalAgentHolds).set({ stopBoundary: {
            bindingId: f.binding.id, generation: f.binding.generation, assignmentId: f.assignment.id,
            runId: f.runId, turnId: f.assignment.turnId, assignmentRevision: f.assignment.revision,
            stopNonce: randomUUID(), operationBoundary: null,
          } }).where(eq(externalAgentHolds.assignmentId, f.assignment.id));
        }
        const before = (await f.broker.bindingForAgent(f.company.id, f.agent.id))!;
        expect(before).toMatchObject({ liveAssignments: 0, stop: { status: outcome === "prior stop" ? "cannot_confirm" : "none" } });
        await f.broker.revoke(f.company.id, f.agent.id, f.operatorId, {
          bindingId: f.binding.id, generation: f.binding.generation, expectedRevision: before.revision,
        });
        const after = (await f.broker.bindingForAgent(f.company.id, f.agent.id))!;
        expect(after.status).toBe("revoked");
        const [hold] = await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId, f.assignment.id));
        if (outcome === "success") {
          expect(after.stop.status).toBe("none");
          expect(hold).toMatchObject({ releasedAt: expect.any(Date), workerUnknown: false, stopBoundary: null });
          const [completed] = await db.select().from(assignments).where(eq(assignments.id, f.assignment.id));
          expect(completed).toMatchObject({ status: "settled", finalizedAt: finishedAt });
          expect(await db.select().from(mailbox).where(and(eq(mailbox.assignmentId, f.assignment.id),
            eq(mailbox.kind, "authority_revoked")))).toHaveLength(0);
        } else {
          expect(after.stop).toMatchObject({ status: "cannot_confirm", boundary: { runId: f.runId },
            nativeEffectsUnknown: outcome === "pending operation" || outcome === "unknown effect" });
          expect(hold.releasedAt).toBeNull();
        }
      } finally { await f.detach(); }
    },
  );

  it("gives a settled result an exact stop boundary when native finalization fails",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await db.update(assignments).set({status:"settled",acceptedResultAt:new Date()}).where(eq(assignments.id,f.assignment.id));
      await db.update(heartbeatRuns).set({status:"failed",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      await f.broker.reconcileTerminalAssignments(f.company.id,f.agent.id,f.binding.id);
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;expect(state.stop.status).toBe("cannot_confirm");expect(state.stop.boundary?.assignmentId).toBe(f.assignment.id);
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:state.stop.boundary!,expectedRevision:state.revision,workerStopped:true});
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0].releasedAt).toBeInstanceOf(Date);
    }finally{await f.detach();}
  });

  it("keeps the native-effect barrier when a Runner fence precedes worker attestation",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"pending",command:{action:"tool"},status:"pending"});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;expect(state.stop.nativeEffectsUnknown).toBe(true);
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:state.stop.boundary!,expectedRevision:state.revision,workerStopped:true});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));expect(hold.releasedAt).toBeNull();expect(hold.nativeEffectsUnknown).toBe(true);
    }finally{await f.detach();}
  });

  it("preserves the original stop receipt across concurrent Runner replays and worker reporting",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const event={sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}};
      await f.port.dispatch(event);
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!,boundary=state.stop.boundary!;
      const [before]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await Promise.all([f.port.dispatch(event),f.port.dispatch(event)]);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(before);
      await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
      const cleanup=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup");
      await f.broker.cleanup(cleanup,{command:"worker.quiescent",boundary,requestId:randomUUID()});
      const [reported]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(reported.workerReportedAt).toBeInstanceOf(Date);
      await f.port.dispatch(event);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(reported);
      const receipts=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.sourceEventId,event.sourceEventId)));
      expect(receipts).toHaveLength(1);expect(receipts[0].references.boundary).toEqual(boundary);
    }finally{await f.detach();}
  });

  it("does not revive an attested and released hold when its Runner stop event replays",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const event={sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}};
      await f.port.dispatch(event);
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:state.stop.boundary!,expectedRevision:state.stop.bindingRevision!,workerStopped:true});
      await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      const [attested]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(attested.workerUnknown).toBe(false);expect(attested.releasedAt).toBeInstanceOf(Date);
      await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)));
      await f.port.dispatch(event);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(attested);
      await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)));
    }finally{await f.detach();}
  });

  async function stoppedWithPendingTool(name: string) {
    const f = await active();
    const assignmentId = f.assignment.id, requestId = randomUUID();
    const args = name === "read_current_wake_comments" ? {} : { key: "plan" };
    await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId, requestId: randomUUID() });
    await f.detach();
    const sent: ExternalProviderOperation[] = [];
    const detach = await f.port.attach(async op => { sent.push(op); }, undefined, true);
    try {
      const response = await f.broker.act(f.subject, { version: 1, command: "tool", assignmentId, requestId, name, arguments: args });
      expect(response.status).toBe("pending");
      expect(sent.map(op => op.requestId)).toEqual([requestId]);
    } finally { await detach(); }
    await f.port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: f.ref } });
    const stop = (await f.broker.bindingForAgent(f.company.id, f.agent.id))!.stop;
    const boundary = stop.boundary!;
    const cleanup = await f.identity.authenticate(f.credentials.cleanupToken, "cleanup");
    await f.broker.cleanup(cleanup, { command: "worker.quiescent", boundary, requestId: randomUUID() });
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    await f.broker.attestStop(f.company.id, f.agent.id, f.operatorId, {
      boundary, expectedRevision: stop.bindingRevision!, workerStopped: true,
    });
    await f.broker.reconcileTerminalAssignments(f.company.id, f.agent.id, f.binding.id);
    const admit = () => db.transaction(tx => withExternalAdmissionGuard(tx, f.company.id, f.agent.id,
      () => assertNoExternalOverlap(tx, f.company.id, f.agent.id)));
    await ensureHumanRoleDefaultGrants(db, { companyId: f.company.id, principalId: f.operatorId,
      membershipRole: "owner", grantedByUserId: f.operatorId });
    const app = express();
    app.use(express.json());
    app.use(async (req, _res, next) => {
      const access = await boardAuthService(db).resolveBoardAccess(f.operatorId);
      Object.assign(req, { actor: { type: "board", source: req.get("X-Test-Source") ?? "session",
        userId: f.operatorId, memberships: access.memberships, companyIds: access.companyIds } });
      next();
    });
    app.use(museBoardRoutes(db, oauthOrigin));
    app.use(errorHandler);
    const path = `/companies/${f.company.id}/agents/${f.agent.id}/muse-binding`;
    const inspect = async (source = "session") => (await request(app).get(path).set("X-Test-Source", source).expect(200)).body;
    const post = (source = "session") => request(app).post(path + "/reconcile-reads").set("X-Test-Source", source);
    const hold = async () => (await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId, assignmentId)))[0]!;
    const operation = async () => (await db.select().from(operations).where(eq(operations.requestId, requestId)))[0]!;
    return { ...f, requestId, assignmentId, boundary, sent, admit, inspect, post, hold, operation };
  }
  it.each(["read_document", "read_current_wake_comments", "write_document"])("checks the attested Muse fence after a pending %s", async name => {
    const f = await stoppedWithPendingTool(name);
    await expect(f.admit()).rejects.toMatchObject({ details: { code: "external_agent_overlap" } });
    const before = await f.hold(), op = await f.operation();
    const { binding, readReview } = await f.inspect();
    expect(binding.stop).toMatchObject({ status: "operator_attested", nativeEffectsUnknown: true, boundary: f.boundary });
    const input = { boundary: f.boundary, expectedRevision: binding.stop.bindingRevision,
      reviewId: readReview?.reviewId ?? "sha256:" + "0".repeat(64), confirm: true };
    if (name === "write_document") {
      expect(readReview).toBeUndefined();
      await f.post().send(input).expect(409);
      expect(await f.hold()).toEqual(before);
      expect(await f.operation()).toEqual(op);
      return;
    }
    expect(readReview).toMatchObject({ documentReads: name === "read_document" ? 1 : 0,
      wakeCommentReads: name === "read_current_wake_comments" ? 1 : 0 });
    await f.post("board_key").send(input).expect(403);
    await f.post().send({ ...input, expectedRevision: input.expectedRevision + 1 }).expect(409);
    await f.post().send({ ...input, boundary: { ...input.boundary, stopNonce: randomUUID() } }).expect(409);
    await f.post().send({ ...input, confirm: false }).expect(400);
    expect(await f.hold()).toEqual(before);
    const responses = await Promise.all([f.post().send(input), f.post().send(input)]);
    expect(responses.map(r => r.status).sort()).toEqual([204, 409]);
    await expect(f.admit()).resolves.toBeUndefined();
    const after = await f.hold();
    expect(after).toEqual({ ...before, nativeEffectsUnknown: false, releasedAt: expect.any(Date), updatedAt: expect.any(Date) });
    expect(await f.operation()).toEqual({ ...op, status: "retired_read", updatedAt: expect.any(Date) });
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.action, "muse.operation_reconciled")));
    expect(audit).toMatchObject([{ actorId: f.operatorId, details: { operationId: op.id, requestId: f.requestId,
      holdId: after.id, tool: name, priorStatus: "pending", status: "retired_read", externalStopConfirmed: false } }]);
    expect(await f.inspect()).toMatchObject({ binding: { stop: { status: "none" }, uncertainOperations: 0 } });
    await f.port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding: f.ref } });
    expect(await f.hold()).toEqual(after);
    const late = { sourceEventId: randomUUID(), payload: { binding: f.ref, requestId: f.requestId, outcome: { status: "completed", result: {} } } };
    const items = () => db.select().from(mailbox).where(eq(mailbox.assignmentId, f.assignmentId)).orderBy(mailbox.id);
    const saved = await items();
    await f.port.settle(late);
    await f.port.settle(late);
    expect(await f.operation()).toMatchObject({ status: "settled", outcome: late.payload.outcome, sourceEventId: late.sourceEventId });
    expect(await items()).toEqual(saved);
    expect(await f.hold()).toEqual(after);
    expect((await db.select().from(assignments).where(eq(assignments.id, f.assignmentId)))[0].status).toBe("fenced");
    await expect(f.admit()).resolves.toBeUndefined();
    expect(f.sent).toHaveLength(1);
  }, 10_000);

  it("rechecks both Stop proofs, terminal state, owner and exact pending read before releasing a hold", async () => {
    const f = await stoppedWithPendingTool("read_document");
    const { binding, readReview } = await f.inspect("cloud_tenant");
    const op = await f.operation(), hold = await f.hold();
    const input = { boundary: f.boundary, expectedRevision: binding.stop.bindingRevision, reviewId: readReview.reviewId, confirm: true };
    const stale = async () => {
      expect((await f.inspect("cloud_tenant")).readReview).toBeUndefined();
      await f.post("cloud_tenant").send(input).expect(409);
    };
    const operator = { companyId: f.company.id, agentId: f.agent.id, operatorId: f.operatorId, source: "cloud_tenant" } as const;
    expect(await f.broker.stoppedReads.preview(operator, { ...binding, revision: binding.revision - 1 })).toBeUndefined();
    expect(await f.broker.stoppedReads.preview({ ...operator, companyId: randomUUID() }, binding)).toBeUndefined();
    await f.post().send(input).expect(409);
    const owner = and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalId, f.operatorId));
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(owner);
    await f.post("cloud_tenant").send(input).expect(403);
    await db.update(companyMemberships).set({ membershipRole: "admin" }).where(owner);
    expect((await f.inspect("cloud_tenant")).readReview).toBeUndefined();
    await f.post("cloud_tenant").send(input).expect(403);
    await db.update(companyMemberships).set({ membershipRole: "owner" }).where(owner);
    for (const change of [{ workerReportedAt: null }, { operatorAttestedAt: null }, { workerUnknown: true }]) {
      await db.update(externalAgentHolds).set(change).where(eq(externalAgentHolds.id, hold.id));
      await stale();
      await db.update(externalAgentHolds).set({ workerReportedAt: hold.workerReportedAt,
        operatorAttestedAt: hold.operatorAttestedAt, workerUnknown: hold.workerUnknown }).where(eq(externalAgentHolds.id, hold.id));
    }
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, f.runId));
    await stale();
    await db.update(heartbeatRuns).set({ status: "cancelled", nativeSessionId: randomUUID() }).where(eq(heartbeatRuns.id, f.runId));
    await stale();
    await db.update(heartbeatRuns).set({ nativeSessionId: f.assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(assignments).set({ status: "accepted" }).where(eq(assignments.id, f.assignmentId));
    await stale();
    await db.update(assignments).set({ status: "fenced" }).where(eq(assignments.id, f.assignmentId));
    const changes: Partial<typeof op>[] = [
      { status: "unknown" }, { status: "reserved" }, { status: "dispatched" }, { outcome: { status: "completed" } },
      { sourceEventId: randomUUID() }, { continuationReceiptId: randomUUID() },
      { command: { ...op.command, action: "accept" } }, { command: { ...op.command, runId: randomUUID() } },
      { command: { ...op.command, input: { name: "read_document", arguments: { key: "changed" } } } },
    ];
    for (const change of changes) {
      await db.update(operations).set(change).where(eq(operations.id, op.id));
      await stale();
      await db.update(operations).set({ status: op.status, command: op.command, sourceEventId: null, outcome: null,
        continuationReceiptId: null }).where(eq(operations.id, op.id));
    }
    expect(await f.hold()).toEqual(hold);
    expect((await f.inspect("cloud_tenant")).readReview).toEqual(readReview);
    const result = { status: "completed", result: { found: true } };
    await f.port.settle({ sourceEventId: randomUUID(), payload: { binding: f.ref, requestId: f.requestId, outcome: result } });
    await f.post("cloud_tenant").send(input).expect(409);
    expect(await f.operation()).toMatchObject({ status: "settled", outcome: result });
    expect((await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.action, "muse.operation_reconciled"))))).toHaveLength(0);
  }, 15_000);

  it("blocks a mixed write and requires a new review when the set of pending reads changes", async () => {
    const f = await stoppedWithPendingTool("read_document");
    const { binding, readReview } = await f.inspect("cloud_tenant");
    const input = { boundary: f.boundary, expectedRevision: binding.stop.bindingRevision, reviewId: readReview.reviewId, confirm: true };
    const op = await f.operation(), hold = await f.hold(), requestId = randomUUID();
    const command = (name: string) => {
      const input = { name, arguments: { key: "another" } };
      const digest = externalOperationDigest("tool", input);
      return { digest, command: { ...op.command, requestId, digest, input } };
    };
    const id = randomUUID();
    await db.insert(operations).values({ ...op, id, requestId, ...command("write_document"),
      createdAt: new Date(op.createdAt.getTime() - 1) });
    expect((await f.inspect("cloud_tenant")).readReview).toBeUndefined();
    await f.post("cloud_tenant").send(input).expect(409);
    expect(await f.hold()).toEqual(hold);
    expect(await f.operation()).toEqual(op);
    await expect(f.admit()).rejects.toMatchObject({ details: { code: "external_agent_overlap" } });
    await db.update(operations).set(command("read_document")).where(eq(operations.id, id));
    const changed = (await f.inspect("cloud_tenant")).readReview;
    expect(changed).toMatchObject({ documentReads: 2, wakeCommentReads: 0 });
    await f.post("cloud_tenant").send(input).expect(409);
    await f.post("cloud_tenant").send({ ...input, reviewId: changed.reviewId }).expect(204);
    const retired = await db.select().from(operations).where(and(eq(operations.assignmentId, f.assignmentId),
      eq(operations.status, "retired_read")));
    expect(retired.map(row => row.id).sort()).toEqual([op.id, id].sort());
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.action, "muse.operation_reconciled")));
    expect(audit.map(row => row.details?.operationId).sort()).toEqual([op.id, id].sort());
    await expect(f.admit()).resolves.toBeUndefined();
  }, 10_000);

  it.each([32, 33])("checks the whole interrupted read set at the limit with %i requests", async count => {
    const f = await stoppedWithPendingTool("read_document");
    const op = await f.operation();
    const read = () => {
      const requestId = randomUUID();
      return { ...op, id: randomUUID(), requestId, command: { ...op.command, requestId },
        createdAt: new Date(op.createdAt.getTime() - 1) };
    };
    await db.insert(operations).values(Array.from({ length: 31 }, read));
    const { binding, readReview } = await f.inspect();
    expect(readReview).toMatchObject({ documentReads: 32, wakeCommentReads: 0 });
    const input = { boundary: f.boundary, expectedRevision: binding.stop.bindingRevision, reviewId: readReview.reviewId, confirm: true };
    const rows = () => db.select().from(operations).where(eq(operations.assignmentId, f.assignmentId)).orderBy(operations.id);
    if (count === 33) {
      await db.insert(operations).values(read());
      const before = await rows(), hold = await f.hold();
      expect((await f.inspect()).readReview).toBeUndefined();
      await f.post().send(input).expect(409);
      expect(await rows()).toEqual(before);
      expect(await f.hold()).toEqual(hold);
      expect((await f.inspect()).binding.revision).toEqual(binding.revision);
    } else {
      await f.post().send(input).expect(204);
      expect((await rows()).filter(row => row.status === "retired_read" && row.outcome === null)).toHaveLength(count);
      await expect(f.admit()).resolves.toBeUndefined();
    }
    const log = await db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, f.company.id),
      eq(activityLog.action, "muse.operation_reconciled")));
    expect(log).toHaveLength(count === 32 ? 32 : 0);
  }, 10_000);

  it("binds interrupted read confirmation to the displayed connection and preserves a revoked predecessor", async () => {
    const f = await stoppedWithPendingTool("read_document");
    const { binding, readReview } = await f.inspect();
    const replacement = await f.broker.createPairing({ companyId: f.company.id, agentId: f.agent.id, operatorId: f.operatorId,
      replaceBindingId: binding.id, expectedRevision: binding.revision });
    const current = await f.inspect();
    expect(current.binding.id).toBe(replacement.bindingId);
    expect(current.binding.stop.boundary).toEqual(f.boundary);
    const input = { boundary: f.boundary, expectedRevision: current.binding.stop.bindingRevision, confirm: true };
    await f.post().send({ ...input, reviewId: readReview.reviewId }).expect(409);
    await db.update(bindings).set({ revision: current.binding.revision + 1 }).where(eq(bindings.id, replacement.bindingId));
    await f.post().send({ ...input, reviewId: current.readReview.reviewId }).expect(409);
    const refreshed = await f.inspect();
    const saved = await f.hold();
    const latest = () => db.select().from(bindings).where(eq(bindings.id, replacement.bindingId));
    const before = await latest();
    await f.post().send({ ...input, reviewId: refreshed.readReview.reviewId }).expect(204);
    expect(await latest()).toEqual(before);
    expect(await f.hold()).toMatchObject({ workerReportedAt: saved.workerReportedAt,
      operatorAttestedAt: saved.operatorAttestedAt, releasedAt: expect.any(Date) });
    expect((await f.inspect()).binding).toMatchObject({ id: replacement.bindingId, uncertainOperations: 0,
      cleanup: { workerQuiescenceReported: false },
      stop: { status: "none", nativeEffectsUnknown: false, boundary: null, bindingRevision: null } });
    const [original] = await db.select().from(bindings).where(eq(bindings.id, binding.id));
    expect(original).toMatchObject({ status: "revoked", revokedAt: expect.any(Date) });
  }, 10_000);

  it("preserves reported worker stop and independent native uncertainty on Runner replay",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"pending",command:{action:"tool"},status:"pending"});
      const event={sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}};
      await f.port.dispatch(event);
      const before=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:before.revision});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      const cleanup=await f.identity.authenticate(f.credentials.cleanupToken,"cleanup");
      await f.broker.cleanup(cleanup,{command:"worker.quiescent",boundary:state.stop.boundary!,requestId:randomUUID()});
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:state.stop.boundary!,expectedRevision:state.stop.bindingRevision!,workerStopped:true});
      const [attested]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(attested.workerUnknown).toBe(false);expect(attested.nativeEffectsUnknown).toBe(true);expect(attested.releasedAt).toBeNull();
      expect(attested.workerReportedAt).toBeInstanceOf(Date);expect(attested.operatorAttestedAt).toBeInstanceOf(Date);
      await f.port.dispatch(event);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(attested);
      await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      await expect(db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)))).rejects.toThrow("unresolved");
    }finally{await f.detach();}
  });

  it("retains an attested server fence when its distinct late Runner stop fact arrives",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const before=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.revoke(f.company.id,f.agent.id,f.operatorId,{bindingId:f.binding.id,generation:1,expectedRevision:before.revision});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!,boundary=state.stop.boundary!;
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary,expectedRevision:state.stop.bindingRevision!,workerStopped:true});
      const [attested]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const event={sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}};
      await f.port.dispatch(event);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(attested);
      const [receipt]=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.sourceEventId,event.sourceEventId)));
      expect(receipt.references.boundary).toEqual(boundary);
    }finally{await f.detach();}
  });

  it("holds newly unresolved native effects without erasing an attested worker stop",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.attestStop(f.company.id,f.agent.id,f.operatorId,{boundary:state.stop.boundary!,expectedRevision:state.stop.bindingRevision!,workerStopped:true});
      await db.update(heartbeatRuns).set({status:"cancelled",finishedAt:new Date()}).where(eq(heartbeatRuns.id,f.runId));
      const [attested]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(attested.releasedAt).toBeInstanceOf(Date);
      await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)));
      await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"recovered-pending",command:{action:"tool"},status:"pending"});
      const event={sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}};
      await f.port.dispatch(event);
      const [held]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(held.stopBoundary).toEqual(attested.stopBoundary);expect(held.operatorAttestedAt).toEqual(attested.operatorAttestedAt);
      expect(held.workerReportedAt).toEqual(attested.workerReportedAt);expect(held.workerUnknown).toBe(false);
      expect(held.nativeEffectsUnknown).toBe(true);expect(held.releasedAt).toBeNull();
      await expect(db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,()=>assertNoExternalOverlap(tx,f.company.id,f.agent.id)))).rejects.toThrow("unresolved");
      await f.port.dispatch(event);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(held);
    }finally{await f.detach();}
  });

  it("rejects a conflicting Runner source event before changing assignment or stop state",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const [offer]=await db.select().from(mailbox).where(and(eq(mailbox.assignmentId,f.assignment.id),eq(mailbox.kind,"assignment")));
      const [before]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await expect(f.port.dispatch({sourceEventId:offer.sourceEventId,payload:{kind:"authority_revoked",binding:f.ref}})).rejects.toThrow("event identity");
      expect((await db.select().from(assignments).where(eq(assignments.id,f.assignment.id)))[0].status).toBe("accepted");
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id)))[0]).toEqual(before);
    }finally{await f.detach();}
  });

  it("denies already-dispatched native authority immediately at the qualification deadline",async()=>{
    const f=await active();try {
      await db.update(bindings).set({qualificationId:randomUUID(),qualificationExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
      await expect(f.broker.assertRunAuthority({binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}})).rejects.toThrow("deadline");
      await expect(f.broker.authorizingUserIdForBinding(f.ref)).rejects.toThrow("deadline");
      expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].revokedAt).toBeNull();
    }finally{await f.detach();}
  });

  it("promotes a verifying Muse hire through the ordinary lifecycle after authenticated background confirmation",async()=>{
    const f=await fixture(false);
    await db.update(agents).set({status:"paused",lifecycleState:"verifying",lifecycleOperation:{id:randomUUID(),hostComplete:false,completedPluginIds:[],attempts:0,responsibleUserId:f.operatorId},lifecycleRequiredPluginIds:[]}).where(eq(agents.id,f.agent.id));
    const harness=agentHarnessVerificationService(db,{} as PluginWorkerManager),onReady=vi.fn();
    const lifecycle=startAgentLifecycle(db,{requiredPluginIds:async()=>[],runPlugin:async()=>"complete",runHost:snapshot=>harness.verify(snapshot),onReady},()=>true);
    const deliveryErrors=vi.fn(),coordinator=createDeliveryWorkCoordinator({owner:db,canRun:()=>true,onError:deliveryErrors});
    const delivery=coordinator.register(DELIVERY_QUEUES.agentLifecycle,{retryMs:1000,run:()=>lifecycle.sweep(),hasPending:()=>lifecycle.hasPending(),nextRunAt:()=>lifecycle.nextRunAt()});
    lifecycle.setWake(delivery.wake);
    try {
      await delivery.ready;expect((await db.select().from(agents).where(eq(agents.id,f.agent.id)))[0].lifecycleState).toBe("verifying");
      // The authenticated confirmation must retry this hire, not wait for a
      // periodic scan or a previously persisted long backoff to expire.
      await db.update(agents).set({lifecycleOperation:sql`${agents.lifecycleOperation} || jsonb_build_object('retryAt', ${new Date(Date.now()+60_000).toISOString()}::text)`}).where(eq(agents.id,f.agent.id));
      await museReceiver(db).signal(f.binding.id);await museReceiver(db).flush();
      const items=await f.broker.inspect(f.subject,{version:1,query:"mailbox",after:0}) as {items:Array<{references:{nonce:string}}>};
      await f.broker.act(f.subject,{version:1,command:"challenge.confirm",nonce:items.items[0].references.nonce,requestId:randomUUID()});
      await expect.poll(async()=> (await db.select().from(agents).where(eq(agents.id,f.agent.id)))[0].lifecycleState,{timeout:8000,interval:100}).toBe("ready");
      expect((await db.select().from(agents).where(eq(agents.id,f.agent.id)))[0].status).toBe("idle");
      // The coordinator can also resume other hires in this suite's database.
      expect(onReady.mock.calls.filter(([agent]) => agent.id === f.agent.id && agent.companyId === f.company.id)).toHaveLength(1);
      expect(deliveryErrors).not.toHaveBeenCalled();
    }finally{await coordinator.stop();await lifecycle.stop();}
  });

  it("serves opaque public wake digests while worker and cleanup APIs still require private bearer authority",async()=>{
    const f=await active();try {
      const app=transport(),reply=await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
      expect(reply.status).toBe(200);expect(Object.keys(reply.body)).toEqual(["version","signal"]);expect(Object.keys(reply.body.signal)).toEqual(["reference"]);
      const [item]=await db.select().from(mailbox).where(eq(mailbox.assignmentId,f.assignment.id));
      expect(reply.body.signal.reference).toBe("sha256:"+createHash("sha256").update(`${f.binding.id}:1:${item.sourceEventId}:${item.signalAttempt}`).digest("hex"));
      expect(JSON.stringify(reply.body)).not.toContain(f.assignment.id);expect(JSON.stringify(reply.body)).not.toContain(f.issue.title);
      expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).body).toEqual(reply.body);
      expect((await request(app).get("/api/muse/v1/signal")).status).toBe(400);
      expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding","invalid")).status).toBe(400);
      expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",randomUUID())).status).toBe(410);
      expect((await request(app).get("/api/muse/v1/signal?binding="+f.binding.id)).status).toBe(404);
      expect((await request(app).post("/api/muse/v1/commands").set("X-Paperclip-Muse-Binding",f.binding.id).send({version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).status).toBe(401);
      expect((await request(app).post("/api/muse/v1/detector-cleanup").set("X-Paperclip-Muse-Binding",f.binding.id).send({version:1,bindingId:f.binding.id,generation:1,requestId:randomUUID(),detectorRemoved:true})).status).toBe(401);
      expect((await request(app).post("/api/muse/v1/queries").set("X-Paperclip-Muse-Binding",f.binding.id).send({version:1,query:"identify"})).status).toBe(401);
      expect((await request(app).post("/api/muse/v1/cleanup").set("X-Paperclip-Muse-Binding",f.binding.id).send({version:1,command:"control.inspect"})).status).toBe(401);
    }finally{await f.detach();}
  });
  it.each(["input", "challenge"] as const)("signals pending stop control while paused and keeps ordinary %s quiet",async(kind)=>{
    const oauth=await oauthFixture(true),f=await active(oauth);try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      if(kind==="input") {
        const requestId="paused_question",response={schema:"paperclip.question_response.v1",answers:[]},inputDigest=digestPaperclipSemanticContent({requestId,turnId:f.ref.turnId,response});
        await f.port.inputAvailable({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId,turnId:f.ref.turnId,inputDigest,response}});
      } else {
        const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
        await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
      }
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      await db.update(agents).set({status:"paused"}).where(eq(agents.id,f.agent.id));
      const app=transport(),poll=()=>request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
      const first=await poll();expect(first.status).toBe(200);expect(first.body.signal?.reference).toMatch(/^sha256:/);
      const [stop]=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"authority_revoked")));
      expect(stop.signalAttempt).toBe(1);expect(stop.signalNotifiedAt).toBeInstanceOf(Date);
      const ordinary=await db.select().from(mailbox).where(eq(mailbox.bindingId,f.binding.id));
      expect(ordinary.filter(item=>item.kind!=="authority_revoked").every(item=>item.signalNotifiedAt===null)).toBe(true);
      const inbox=await request(app).post("/api/muse/v1/queries").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,query:"mailbox",after:0});
      expect(inbox.status).toBe(200);expect(inbox.body).toMatchObject({items:expect.arrayContaining([expect.objectContaining({kind:"authority_revoked",references:stop.references})])});
      const ack=await request(app).post("/api/muse/v1/queries").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,query:"mailbox",after:stop.id});
      expect(ack.status).toBe(200);expect((await poll()).body).toEqual({version:1,signal:null});
      const accept=await request(app).post("/api/muse/v1/commands").set("Authorization","Bearer "+oauth.tokens!.access_token).send({version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      expect(accept.status).toBe(403);expect(f.sent).toHaveLength(1);
      expect((await f.broker.bindingForAgent(f.company.id,f.agent.id))!.stop.status).toBe("cannot_confirm");
    }finally{await f.detach();}
  });

  it.each(["enableMuse"] as const)("delivers only feature-disabled stop control while %s is off",async flag=>{
    const oauth=await oauthFixture(true),f=await active(oauth),app=transport();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
      await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
      const nativeRequestId="disabled_question",response={schema:"paperclip.question_response.v1",answers:{answer:{text:"PRIVATE pending input canary"}}};
      const inputDigest=digestPaperclipSemanticContent({requestId:nativeRequestId,turnId:f.ref.turnId,response});
      await f.port.inputAvailable({sourceEventId:randomUUID(),payload:{binding:f.ref,requestId:nativeRequestId,turnId:f.ref.turnId,inputDigest,response}});
      await db.insert(operations).values({companyId:f.company.id,assignmentId:f.assignment.id,requestId:randomUUID(),digest:"pending",command:{action:"tool"},status:"pending"});
      await instanceSettingsService(db).updateExperimental({[flag]:false});
      // A real native fence fact must remain ingestible after ordinary work is
      // disabled. Both exact replay and a later fact preserve the same boundary.
      const fence={sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}};
      await f.port.dispatch(fence);await f.port.dispatch(fence);
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      const [stop]=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"authority_revoked")));
      const authorization="Bearer "+oauth.tokens!.access_token;
      const poll=()=>request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
      const [signal,inbox,inspection]=await Promise.all([
        poll(),request(app).post("/api/muse/v1/queries").set("Authorization",authorization).send({version:1,query:"mailbox",after:0}),
        request(app).post("/api/muse/v1/cleanup").set("Authorization",authorization).send({version:1,command:"control.inspect"}),
      ]);
      expect({signal:!!signal.body.signal,mailbox:inbox.status,cleanup:inspection.status}).toEqual({signal:true,mailbox:200,cleanup:200});
      expect(signal.body.signal.reference).toMatch(/^sha256:/);expect((await poll()).body).toEqual(signal.body);
      expect(inbox.body.items.map((item:{kind:string})=>item.kind)).toEqual(["authority_revoked"]);
      expect(inbox.body.items[0].references.boundary).toEqual(hold.stopBoundary);
      expect(JSON.stringify(inbox.body)).not.toContain("PRIVATE pending input canary");
      expect(inspection.body).toMatchObject({boundaries:[{boundary:hold.stopBoundary,nativeEffectsUnknown:true}],externalStopConfirmed:false});
      const workQueries=[{query:"identify"},{query:"assignment.read",assignmentId:f.assignment.id},{query:"input.pending",assignmentId:f.assignment.id,nativeRequestId},
        {query:"task.list"},{query:"task.search",text:"Muse"},{query:"task.read",issueId:f.issue.id},{query:"task.history",issueId:f.issue.id},
        {query:"task.document.read",issueId:f.issue.id,key:"memo"},{query:"operation.receipt",assignmentId:f.assignment.id,requestId:f.sent[0].requestId}];
      for(const query of workQueries)expect((await request(app).post("/api/muse/v1/queries").set("Authorization",authorization).send({version:1,...query})).status).toBe(503);
      const workCommands=[{command:"accept",assignmentId:f.assignment.id},{command:"progress",assignmentId:f.assignment.id,text:"no new effect"},
        {command:"tool",assignmentId:f.assignment.id,name:"read_task",input:{}},{command:"finish",assignmentId:f.assignment.id,result:{schema:"paperclip.run_result.v1"}},
        {command:"request_user_input",assignmentId:f.assignment.id,nativeRequestId:"new_question",questionSet:{schema:"paperclip.question_set.v1",questions:[{id:"answer",prompt:"No new question",required:true,answerMode:"text"}]}},
        {command:"consume_input",assignmentId:f.assignment.id,nativeRequestId,inputDigest,continuationReceiptId:randomUUID(),continuationPersisted:true},
        {command:"challenge.confirm",nonce:"unchanged-private-challenge"},{command:"work.request",issueId:f.issue.id},
        {command:"task.comment",issueId:f.issue.id,body:"No idle effect"},{command:"task.create",title:"No idle task"}];
      for(const command of workCommands)expect((await request(app).post("/api/muse/v1/commands").set("Authorization",authorization).send({version:1,requestId:randomUUID(),...command})).status).toBe(503);
      await expect(f.broker.snapshot(f.company.id,f.agent.id,f.binding.id)).rejects.toThrow("disabled");
      await expect(f.broker.act(f.subject,{version:1,command:"task.comment",issueId:f.issue.id,requestId:randomUUID(),body:"No direct idle effect"})).rejects.toThrow();
      await expect(f.broker.assertRunAuthority({binding:{companyId:f.company.id,agentId:f.agent.id,runId:f.runId},provider:{binding:f.ref}} as Parameters<typeof f.broker.assertRunAuthority>[0])).rejects.toThrow();
      const report={version:1,command:"worker.quiescent",boundary:hold.stopBoundary,requestId:randomUUID()};
      for(let retry=0;retry<2;retry++)expect((await request(app).post("/api/muse/v1/cleanup").set("Authorization",authorization).send(report)).body).toEqual({status:"worker_reported",externalStopConfirmed:false,nativeEffectsUnknown:true});
      for(let retry=0;retry<2;retry++)expect((await request(app).post("/api/muse/v1/queries").set("Authorization",authorization).send({version:1,query:"mailbox",after:stop.id})).body).toMatchObject({items:[],nextCursor:stop.id});
      expect((await poll()).body).toEqual({version:1,signal:null});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:fence.payload});
      const [saved]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,hold.id));
      expect(saved).toMatchObject({stopBoundary:hold.stopBoundary,workerUnknown:true,nativeEffectsUnknown:true,releasedAt:null});expect(saved.workerReportedAt).toBeInstanceOf(Date);
      expect(f.sent).toHaveLength(1);
      const ordinary=await db.select().from(mailbox).where(eq(mailbox.bindingId,f.binding.id));
      expect(ordinary.filter(item=>item.kind!=="authority_revoked").every(item=>item.signalNotifiedAt===null)).toBe(true);
      expect((await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.action,"muse.worker_quiescence_reported"))))).toHaveLength(1);
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true,enableNativeRunner:true});await f.detach();}
  });
  it.each(["access_expired","grant_revoked","connection_revoked","refresh_expired","membership_lost","resource_changed","generation_changed","released","stop_window_expired"] as const)("disabled stop control retains current credential and boundary denial: %s",async fault=>{
    const oauth=await oauthFixture(true),f=await active(oauth),app=transport();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await instanceSettingsService(db).updateExperimental({enableMuse:false});
      if(fault==="access_expired")await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
      if(fault==="connection_revoked")await f.broker.revoke(f.company.id,f.agent.id,f.operatorId);
      if(fault==="grant_revoked")await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
      if(fault==="refresh_expired")await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(mcpOauthTokens.grantId,f.binding.grantId!),eq(mcpOauthTokens.kind,"refresh")));
      if(fault==="membership_lost")await db.update(companyMemberships).set({status:"inactive"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
      if(fault==="resource_changed")await db.update(mcpOauthGrants).set({resource:"https://other.example/api/muse/v1"}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
      if(fault==="generation_changed")await db.update(bindings).set({generation:2}).where(eq(bindings.id,f.binding.id));
      if(fault==="released")await db.update(externalAgentHolds).set({releasedAt:new Date(),workerUnknown:false}).where(eq(externalAgentHolds.id,hold.id));
      if(fault==="stop_window_expired")await db.update(mailbox).set({createdAt:new Date(Date.now()-24*60*60000-1)}).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"authority_revoked")));
      const authorization="Bearer "+oauth.tokens!.access_token;
      const expected=["generation_changed","released","stop_window_expired"].includes(fault)?403:401;
      for(const command of [{command:"control.inspect"},{command:"worker.quiescent",boundary:hold.stopBoundary,requestId:randomUUID()}])expect((await request(app).post("/api/muse/v1/cleanup").set("Authorization",authorization).send({version:1,...command})).status).toBe(expected);
      expect((await request(app).post("/api/muse/v1/queries").set("Authorization",authorization).send({version:1,query:"mailbox",after:0})).status).toBe(expected);
      const [saved]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,hold.id));expect(saved.workerReportedAt).toBeNull();expect(saved.stopBoundary).toEqual(hold.stopBoundary);expect(f.sent).toHaveLength(1);
      const signal=await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
      if(fault==="membership_lost")expect(signal.status).toBe(403);
      else if(["grant_revoked","connection_revoked","refresh_expired","resource_changed"].includes(fault))expect(signal.status).toBe(410);
      else expect(signal.body).toEqual({version:1,signal:null});
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true,enableNativeRunner:true});await f.detach();}
  });
  it.each(["mailbox","report"] as const)("disabled stop control rechecks an access token that expires while its %s lock is held",async kind=>{
    const oauth=await oauthFixture(true),f=await active(oauth),app=transport();let release=()=>{},holder:Promise<void>|undefined;try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});
      const [hold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      await instanceSettingsService(db).updateExperimental({enableMuse:false});
      let ready=()=>{},holderPid=0;const gate=new Promise<void>(resolve=>{release=resolve;}),locked=new Promise<void>(resolve=>{ready=resolve;});
      holder=db.transaction(async tx=>{
        holderPid=(await tx.execute<{pid:number}>(sql`select pg_backend_pid() as pid`))[0].pid;
        const wait=async()=>{ready();await gate;};
        if(kind==="report")await withExternalAdmissionGuard(tx,f.company.id,f.agent.id,wait);
        else {await tx.select({id:bindings.id}).from(bindings).where(eq(bindings.id,f.binding.id)).for("update");await wait();}
      });
      await locked;let settled=false;
      const body=kind==="mailbox"?{version:1,query:"mailbox",after:0}:{version:1,command:"worker.quiescent",boundary:hold.stopBoundary,requestId:randomUUID()};
      const call=request(app).post(kind==="mailbox"?"/api/muse/v1/queries":"/api/muse/v1/cleanup").set("Authorization","Bearer "+oauth.tokens!.access_token).send(body).then(response=>{settled=true;return response;});
      let waiting=false;const deadline=Date.now()+5000;
      while(Date.now()<deadline&&!settled) {
        const [observed]=await db.execute<{waiting:boolean}>(sql`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and ${holderPid} = any(pg_blocking_pids(pid)) and (query ilike '%muse_agent_bindings%' or query ilike '%pg_advisory_xact_lock%')) as waiting`);
        if(observed.waiting){waiting=true;break;}await new Promise(resolve=>setTimeout(resolve,20));
      }
      expect(waiting).toBe(true);expect(settled).toBe(false);
      await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
      release();await holder;expect((await call).status).toBe(401);
      const [current]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));expect(current.workerCursor).toBe(0);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,hold.id)))[0].workerReportedAt).toBeNull();expect(f.sent).toHaveLength(1);
    }finally{release();await holder;await instanceSettingsService(db).updateExperimental({enableMuse:true,enableNativeRunner:true});await f.detach();}
  });
  it.each(["enableMuse"] as const)("disabled stop control requires a durable fence before using %s current credentials",async flag=>{
    const f=await oauthFixture(true),app=transport();try {
      await instanceSettingsService(db).updateExperimental({[flag]:false});
      expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).body).toEqual({version:1,signal:null});
      expect((await request(app).post("/api/muse/v1/queries").set("Authorization","Bearer "+f.tokens!.access_token).send({version:1,query:"mailbox",after:0})).status).toBe(403);
      expect((await request(app).post("/api/muse/v1/cleanup").set("Authorization","Bearer "+f.tokens!.access_token).send({version:1,command:"control.inspect"})).status).toBe(403);
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true,enableNativeRunner:true});}
  });
  it("disabled stop control cannot report or disclose another company's boundary",async()=>{
    const firstOauth=await oauthFixture(true),secondOauth=await oauthFixture(true),first=await active(firstOauth),second=await active(secondOauth),app=transport();try {
      for(const f of [first,second]){await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});await f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"authority_revoked",binding:f.ref}});}
      const [firstHold]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,first.assignment.id));
      await instanceSettingsService(db).updateExperimental({enableMuse:false});
      const authorization="Bearer "+secondOauth.tokens!.access_token;
      const inbox=await request(app).post("/api/muse/v1/queries").set("Authorization",authorization).send({version:1,query:"mailbox",after:0});expect(inbox.status).toBe(200);
      expect(inbox.body.items.every((item:{kind:string;bindingId:string})=>item.kind==="authority_revoked"&&item.bindingId===second.binding.id)).toBe(true);
      expect(JSON.stringify(inbox.body)).not.toContain(first.assignment.id);
      const report=await request(app).post("/api/muse/v1/cleanup").set("Authorization",authorization).send({version:1,command:"worker.quiescent",boundary:firstHold.stopBoundary,requestId:randomUUID()});expect(report.status).toBe(409);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,firstHold.id)))[0].workerReportedAt).toBeNull();
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true,enableNativeRunner:true});await first.detach();await second.detach();}
  });

  it("keeps expired readiness quiet even after an acknowledged item becomes eligible for rearm",async()=>{
    const f=await oauthFixture(true),app=transport();
    const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});
    const [challenge]=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge")));
    await db.update(bindings).set({challengeExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));
    const poll=()=>request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
    expect((await poll()).body).toEqual({version:1,signal:null});
    const ack=await request(app).post("/api/muse/v1/queries").set("Authorization","Bearer "+f.tokens!.access_token).send({version:1,query:"mailbox",after:challenge.id});
    expect(ack.status).toBe(200);
    await db.update(mailbox).set({signalNotifiedAt:new Date(Date.now()-60000)}).where(eq(mailbox.id,challenge.id));
    expect((await poll()).body).toEqual({version:1,signal:null});
    expect((await db.select().from(mailbox).where(eq(mailbox.id,challenge.id)))[0].signalAttempt).toBe(0);
  });
  it("signals only the current unread readiness nonce and keeps its opaque reference stable",async()=>{
    const f=await oauthFixture(true),app=transport();
    const verify=async()=>{const state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;await f.broker.verify(f.company.id,f.agent.id,{bindingId:f.binding.id,generation:1,expectedRevision:state.revision});};
    await verify();await db.update(bindings).set({challengeExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));await verify();
    const challenges=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))).orderBy(mailbox.id);
    expect(challenges).toHaveLength(2);
    const current=(await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0];
    expect(museCredentialHash(String(challenges[1].references.nonce))).toBe(current.challengeHash);
    const poll=()=>request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
    const first=await poll(),second=await poll();expect(first.status).toBe(200);expect(first.body.signal?.reference).toMatch(/^sha256:/);expect(second.body).toEqual(first.body);
    const saved=await db.select().from(mailbox).where(and(eq(mailbox.bindingId,f.binding.id),eq(mailbox.kind,"readiness_challenge"))).orderBy(mailbox.id);
    expect(saved.map(item=>item.signalAttempt)).toEqual([0,1]);
    const ack=await request(app).post("/api/muse/v1/queries").set("Authorization","Bearer "+f.tokens!.access_token).send({version:1,query:"mailbox",after:challenges[1].id});
    expect(ack.status).toBe(200);expect((await poll()).body).toEqual({version:1,signal:null});
    await db.update(bindings).set({challengeExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));await verify();expect((await poll()).body.signal?.reference).toMatch(/^sha256:/);
  });

  it("keeps paused and feature-disabled public receivers idle, then resumes them",async()=>{
    const f=await active();try {
      const app=transport(),poll=()=>request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id);
      await db.update(agents).set({status:"paused"}).where(eq(agents.id,f.agent.id));expect((await poll()).body).toEqual({version:1,signal:null});
      await db.update(agents).set({status:"active"}).where(eq(agents.id,f.agent.id));expect((await poll()).body.signal.reference).toMatch(/^sha256:/);
      await instanceSettingsService(db).updateExperimental({enableMuse:false});expect((await poll()).body).toEqual({version:1,signal:null});
      await instanceSettingsService(db).updateExperimental({enableMuse:true});expect((await poll()).body.signal.reference).toMatch(/^sha256:/);
    }finally{await instanceSettingsService(db).updateExperimental({enableMuse:true});await f.detach();}
  });
  it("lets the same public receiver retry after temporary membership loss", async () => {
    const f = await active(await oauthFixture(true));
    const app = transport();
    const poll = () => request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding", f.binding.id);
    const operator = and(eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalId, f.operatorId));
    const receiverContact = eq(museReceiverContactBuckets.bindingId, f.binding.id);
    const offeredItem = and(eq(mailbox.assignmentId, f.assignment.id), eq(mailbox.kind, "assignment"));
    try {
      await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(operator);
      const denied = await poll();
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual({ error: "Muse receiver is unavailable." });
      await museReceiver(db).flush();
      expect(await db.select().from(museReceiverContactBuckets).where(receiverContact)).toEqual([]);
      const [parkedOffer] = await db.select().from(mailbox).where(offeredItem);
      expect(parkedOffer).toMatchObject({ signalAttempt: 0, signalNotifiedAt: null });
      expect(f.sent).toEqual([]);

      await db.update(companyMemberships).set({ membershipRole: "owner" }).where(operator);
      const restored = await poll();
      const reference = "sha256:" + createHash("sha256")
        .update(`${f.binding.id}:${f.binding.generation}:${parkedOffer.sourceEventId}:1`).digest("hex");
      expect(restored.status).toBe(200);
      expect(restored.body).toEqual({ version: 1, signal: { reference } });
      await museReceiver(db).flush();
      expect(await db.select().from(museReceiverContactBuckets).where(receiverContact))
        .toMatchObject([{ bindingGeneration: f.binding.generation, contacts: 1 }]);
      const [signalledOffer] = await db.select().from(mailbox).where(offeredItem);
      expect(signalledOffer).toMatchObject({ signalAttempt: 1, signalNotifiedAt: expect.any(Date) });
      expect(f.sent).toEqual([]);
    } finally {
      await f.detach();
    }
  });
  it("returns410 for expired refresh authority and thirty days of authenticated inactivity",async()=>{
    const expired=await fixture(false),inactive=await fixture(false),app=transport();
    await db.update(museCredentials).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(museCredentials.bindingId,expired.binding.id),eq(museCredentials.kind,"refresh")));
    expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",expired.binding.id)).status).toBe(410);
    await db.update(bindings).set({workerActivityAt:new Date(Date.now()-30*86400000)}).where(eq(bindings.id,inactive.binding.id));
    expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",inactive.binding.id)).status).toBe(410);
  });
  it("keeps transient authority-check failures retryable and records no failed public contact",async()=>{
    const f=await fixture(false),app=transport(),check=vi.spyOn(museIdentityModule,"inspectMuseConnectionCredential").mockRejectedValueOnce(new Error("Synthetic database transport failure"));
    try {
      expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).status).toBe(500);
      await museReceiver(db).flush();expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].receiverContactAt).toBeNull();
      expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).status).toBe(200);
    }finally{check.mockRestore();}
  });
  it("retains immutable asset1 through asset10 bytes and serves finite asset11 routes",async()=>{
    const versions=[1,2,3,4,5,6,7,8,9,10,11];
    const app=transport(),manifests=await Promise.all(versions.map(version=>request(app).get(`/api/muse/v1/assets/${version}/manifest.json`)));
    expect(manifests[0].body.assets).toEqual({"client.py":{sha256:"8926534cce48e11d5ea157dfd4deb435c9f8d7d8ea58d3d8a5424b45ab31d1f7"},"detector.sh":{sha256:"09981df12ebce8c50b68e5da64edfe5ab5350d56bf6392ec52023c4990ca658d"},"instructions.md":{sha256:"d347f4d0e7a03bb0397dd4b2ddf38350c8b73ee3c0a91b50cd6c3cd84458a45f"}});
    expect(manifests[1].body.assets).toEqual({"client.py":{sha256:"a89a90cf6ca6ae76be1662a9efda83f69dba3bccdd4c37cfe1935563b1f7330f"},"detector.sh":{sha256:"8e9f5de4f7dc18cbca7121fff6bcab4039dc66056441396826460d7f396c3b41"},"instructions.md":{sha256:"6770734ec4494a5d0403e5cc56ac69613faab96b66a96cf56108cec8dcda07a0"}});
    expect(manifests[2].body.assets).toEqual({"client.py":{sha256:"ed171e60dac5d1ea92b5cce40323ad10d5c87448a926678e9e32aacdd5feca0f"},"detector.sh":{sha256:"8e9f5de4f7dc18cbca7121fff6bcab4039dc66056441396826460d7f396c3b41"},"instructions.md":{sha256:"2e7a4677b1b55ca391b62c7530736441c51e9f7ec9354ed50c776bc786bfa901"}});
    expect(manifests[3].body.assets).toEqual({"client.py":{sha256:"42d9a1a9d795da54393bc9616e9e3ae6e9d9f6735d7728148e6080608aafdfc7"},"detector.sh":{sha256:"8e9f5de4f7dc18cbca7121fff6bcab4039dc66056441396826460d7f396c3b41"},"instructions.md":{sha256:"d57f1c43c0d3c7a76f9ed99e73a5a5cdb46c2b7e470efd451519bc3cc3d7d8f3"}});
    expect(manifests[4].body.assets).toEqual({"client.py":{sha256:"55001af1ac3f5e2e904af1254180d4852025e41ed5c424c0814831a9537e50ca"},"detector.sh":{sha256:"1cbd1dd379987c7dadebbc466af312d72065e322d19c1ac2d8931ae2779885d7"},"instructions.md":{sha256:"46488fc1f50520e5f0a53e2a1cd4f944fcf4bd5cacad57de1d68d41d10904041"}});
    expect(manifests[5].body.assets).toEqual({"client.py":{sha256:"cf207b0823bc59271d5d4ca930e8960eb9362b1244aea1a4e16eabc3889613bb"},"detector.sh":{sha256:"1cbd1dd379987c7dadebbc466af312d72065e322d19c1ac2d8931ae2779885d7"},"instructions.md":{sha256:"7957130682c5a8d2a1faf0e56e9505f548a2d95c294048e979c8499b698aa8d5"}});
    expect(manifests[6].body.assets).toEqual({"client.py":{sha256:"bd3a70f650b16b7d28a67ec78e96a465741be1203e062e6680ebb6dc4d0db427"},"detector.sh":{sha256:"1cbd1dd379987c7dadebbc466af312d72065e322d19c1ac2d8931ae2779885d7"},"instructions.md":{sha256:"ad86ec766cd009fb11095407460f0e0362f0dd10749b94d51ebb1f3fd13bd357"}});
    expect(manifests[7].body.assets).toEqual({"client.py":{sha256:"4eb06c9a0399f1cb94faba4f83ef945c509d39c6eb1c650cf6083e9c2363956a"},"detector.sh":{sha256:"1cbd1dd379987c7dadebbc466af312d72065e322d19c1ac2d8931ae2779885d7"},"instructions.md":{sha256:"fb76062f9f4179e39a317cf7f0635847996132195f3cbe7a5a071232b2fe0eb0"}});
    expect(manifests[8].body.assets).toEqual({"client.py":{sha256:"0f554db8cd0ccd31389edbbdd442ee7baac0622a7bd12f2449868c904b26cffe"},"detector.sh":{sha256:"1cbd1dd379987c7dadebbc466af312d72065e322d19c1ac2d8931ae2779885d7"},"instructions.md":{sha256:"4b21be49184cfbfeb21b31c9534c35df1e28e8279c17394fbcb12b65767242bf"}});
    expect(manifests[9].body.assets).toEqual({"client.py":{sha256:"c0fe520fa092fed2e878964bca51b9d849f8e11509b5e111f151e98d75a6583a"},"detector.sh":{sha256:"44c28b9019682649611be6a1cf00d9c93efa3d22e0dbafb5d312fc24fda05eea"},"instructions.md":{sha256:"a891e3002fbef4a2fa9d11574502c676d022907473c840e18e1bbc47235b7eee"}});
    expect(manifests[10].body.assets).toEqual({
      "client.py": { sha256: "4f3c214c944e2367b6118611613fbc3df3693f27cb1337348366bb617c21ea2f" },
      "detector.sh": { sha256: "67f683f24dee81deeb6b5a473ecd3f61f47a8dc22cafcabb240d97371c17ee5b" },
      "instructions.md": { sha256: "3a29709db475744c60bfbddf73dca3abc88db2b3a6591673d2f99d96248db15c" },
    });
    for(const version of versions){
      const manifest=manifests[version-1];expect(manifest.status).toBe(200);expect(manifest.body.assetVersion).toBe(version);expect(manifest.body.clientVersion).toBe(String(version));expect(manifest.headers["cache-control"]).toContain("immutable");
      for(const name of ["client.py","detector.sh","instructions.md"]){const response=await request(app).get(`/api/muse/v1/assets/${version}/${name}`);expect(response.status).toBe(200);expect(response.headers["cache-control"]).toContain("immutable");expect(createHash("sha256").update(response.text).digest("hex")).toBe(manifest.body.assets[name].sha256);}
    }
    expect(MUSE_PUBLIC_ROUTES).toHaveLength(56);
    for(const path of ["/api/muse/v1/assets/12/client.py","/api/muse/v1/assets/010/client.py","/api/muse/v1/assets/6/extra.py","/api/muse/v1/assets/6/client.py?version=6"]){expect((await request(app).get(path)).status).toBe(404);}
    expect((await request(app).post("/api/muse/v1/assets/4/client.py")).status).toBe(404);
    expect((await request(transport(true)).post("/api/muse/v1/pair").send({version:1,ticket:"synthetic-unused-ticket",clientVersion:"1"})).status).toBe(400);
  });
  it("creates setup standing delegation from the actual scoped pairing company and agent",async()=>{
    const f=await fixture(false),state=(await f.broker.bindingForAgent(f.company.id,f.agent.id))!;
    const pairing=await f.broker.createPairing({companyId:f.company.id,agentId:f.agent.id,operatorId:f.operatorId,replaceBindingId:f.binding.id,expectedRevision:state.revision});
    expect(pairing.setupInstruction).toContain(JSON.stringify({companyId:f.company.id,companyName:f.company.name,agentId:f.agent.id,agentName:f.agent.name,bindingId:pairing.bindingId}));
    expect(pairing.setupInstruction).toContain("/api/muse/v1/assets/10/");
    expect(pairing.setupInstruction).toContain("~/.config/paperclip-muse/v10/");
    expect(pairing.setupInstruction).toContain("standing authorization");expect(pairing.setupInstruction).toContain("autonomously accept");expect(pairing.setupInstruction).toContain("native accepted lease before any task effect");
    expect(pairing.setupInstruction).toContain(`--company-id '${f.company.id}' --company-name '${f.company.name}' --agent-id '${f.agent.id}' --agent-name '${f.agent.name}'`);
    expect(pairing.setupInstruction).toContain(`/paperclip-muse-${pairing.bindingId}/SKILL.md`);
    expect(pairing.setupInstruction).toMatch(/complete Connect once.*wait for Muse to confirm/i);
    expect(pairing.setupInstruction).toMatch(/transport_timeout_or_permission_wait.*pending approval.*retry the same read/);
    expect(pairing.setupInstruction).toMatch(/authenticated status.*Secure Vault authorization unavailable.*preserve.*hooks.*journals/i);
    expect(pairing.setupInstruction).toContain(`paperclip-muse-${pairing.bindingId} in Muse Settings > Connectors > Connected`);
    expect(pairing.setupInstruction).toMatch(/Repair connection.*fresh prompt.*never reuse/i);
    const wrapper = `#!/usr/bin/env bash\nexec bash "$HOME/.config/paperclip-muse/v10/detector.sh" "${pairing.bindingId}"\n`;
    expect(pairing.setupInstruction).toContain(createHash("sha256").update(wrapper).digest("hex"));
    expect(pairing.setupInstruction).toMatch(/0700.*hooks\.list\(\{include_disabled: true\}\).*hooks\.add script_path.*inline script.*trailing newline/s);
    expect(pairing.setupInstruction).toMatch(/hooks\.add script_path.*hooks\.list\(\{include_disabled: true\}\).*no arguments.*exactly five seconds/s);
    expect(pairing.setupInstruction).toMatch(/managed copy.*same SHA-256.*hook ID.*suffix.*cleanup/s);
    const [consent, installation] = pairing.setupInstruction.split("\n\nAfter consent, download the immutable asset10 ");
    expect(installation).toBeTruthy();
    expect(consent.split("\n\n")).toHaveLength(3);
    const fresh = execFileSync(process.execPath, [
      fileURLToPath(new URL("../../../scripts/muse-fresh-install.mjs", import.meta.url)),
      oauthOrigin, pairing.bindingId, String(pairing.generation), f.company.id, f.agent.id,
    ], { encoding: "utf8", timeout: 5000 });
    expect(fresh).not.toContain(pairing.ticket);
    const candidate = consent + "\n\n" + fresh;
    expect(candidate.match(/pairing_ticket=/g)).toHaveLength(1);
    expect(candidate).toContain("native accepted lease before any task effect");
    expect(candidate).toContain("complete Connect once");
    expect(candidate).not.toContain("/assets/10/");
    expect(candidate).toContain(`${oauthOrigin}/api/muse/v1/assets/11/`);
    expect(fresh).toContain(`company ${f.company.id}, agent ${f.agent.id} and binding ${pairing.bindingId}`);
    expect(fresh).toContain(`generation ${pairing.generation}`);
    expect(fresh).toMatch(/steps 3–5.*configure --origin.*preflight.*status through.*task.update.*0700.*hooks\.add.*lost response.*separate detector wake/s);
  });

  it("redeems Muse PKCE ticket into its exact agent/operator grant and keeps pre-token polling pending",async()=>{
    const f=await oauthFixture(),redirect=new URL(f.authorizationUrl!);expect(redirect.origin+redirect.pathname).toBe(oauthCallback);expect(redirect.searchParams.get("state")).toBe(f.input.state);expect(redirect.searchParams.get("iss")).toBe(oauthOrigin+"/api/muse/v1/oauth");
    const [grant]=await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.id,f.binding.grantId!));expect(grant).toMatchObject({companyId:f.company.id,agentId:f.agent.id,userId:f.operatorId,purpose:"agent",resource:oauthResource,scopes:["paperclip:agent","offline_access"]});
    expect(f.binding.ticketHash).toBeNull();expect(f.binding.pairedAt).toBeInstanceOf(Date);expect(await db.select().from(museCredentials).where(eq(museCredentials.bindingId,f.binding.id))).toHaveLength(0);
    expect(await inspectMuseConnectionCredential(db,f.binding,oauthResource)).toEqual({state:"pending",refreshExpiresAt:null});
    expect((await request(transport()).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).body).toEqual({version:1,signal:null});
    const tokens=await f.oauth.token(f.tokenInput()),subject=await f.identity.authenticateOAuthAccess(tokens.access_token,oauthOrigin);
    expect(subject).toMatchObject({credentialSource:"oauth",grantId:grant.id,provider:"muse",agentId:f.agent.id,authorizingUserId:f.operatorId});
    const [stored]=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash,hashMcpSecret(tokens.access_token)));expect(subject.credentialId).toBe(stored.id);
    expect((await inspectMuseConnectionCredential(db,(await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0],oauthResource)).state).toBe("active");
    expect((await request(transport()).post("/api/muse/v1/queries").set("Authorization","Bearer "+tokens.access_token).send({version:1,query:"identify"})).body).toMatchObject({bindingId:f.binding.id,agentId:f.agent.id});
    await expect(f.oauth.authorize(f.input)).rejects.toThrow();await expect(f.oauth.token(f.tokenInput())).rejects.toThrow();
  });
  it("preserves the first successful worker release across maintenance and later idle evidence",async()=>{
    const f=await active();try {
      await f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()});
      const start=new Date(Date.now()-60000),at=(ms:number)=>new Date(start.getTime()+ms),releasedAt=at(-5000),workAt=at(-30000);
      await db.update(assignments).set({status:"settled",acceptedResultAt:at(-10000),offeredAt:workAt,createdAt:workAt,claimedAt:workAt,nativeAcceptedAt:workAt,finalizedAt:at(-10000)}).where(eq(assignments.id,f.assignment.id));
      await db.update(heartbeatRuns).set({status:"succeeded",startedAt:workAt,finishedAt:at(-10000)}).where(eq(heartbeatRuns.id,f.runId));
      await db.update(externalAgentHolds).set({createdAt:workAt,releasedAt:null,workerUnknown:true,nativeEffectsUnknown:false}).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(releasedAt);
      await f.broker.reconcileTerminalAssignments(f.company.id,f.agent.id,f.binding.id);
      const [first]=await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.assignmentId,f.assignment.id));
      expect(first).toMatchObject({workerUnknown:false,nativeEffectsUnknown:false,releasedAt});
      const qualificationId=randomUUID(),replicaId=randomUUID(),buckets=new Map<number,string[]>();
      await db.update(bindings).set({qualificationId,qualificationStartedAt:start,qualificationExpiresAt:at(86400000)}).where(eq(bindings.id,f.binding.id));
      for(let ms=0;ms<=50000;ms+=5000){const time=at(ms),bucket=Math.floor(time.getTime()/30000)*30000;const times=buckets.get(bucket)??[];times.push(time.toISOString());buckets.set(bucket,times);}
      await db.insert(museReceiverContactBuckets).values([...buckets].map(([bucket,timestamps])=>({companyId:f.company.id,bindingId:f.binding.id,bindingGeneration:1,replicaId,bucketAt:new Date(bucket),firstAt:new Date(timestamps[0]),lastAt:new Date(timestamps.at(-1)!),timestamps,contacts:timestamps.length,gapsAtMostSevenSeconds:timestamps.length-1,maxGapMs:5000,incomplete:false})));
      vi.setSystemTime(at(55000));
      await f.broker.reconcileTerminalAssignments(f.company.id,f.agent.id,f.binding.id);
      expect((await db.select().from(externalAgentHolds).where(eq(externalAgentHolds.id,first.id)))[0]).toEqual(first);
      const evidence=await f.broker.readQualificationEvidence(f.company.id,f.agent.id,f.binding.id,qualificationId);
      expect(evidence.idleWindows).toEqual([{startedAt:start.toISOString(),endedAt:at(50000).toISOString()}]);
    }finally{vi.useRealTimers();await f.detach();}
  });

  describe("Muse OAuth code exchange diagnostics",()=>{
    const prefix="muse.oauth_code_exchange_",generic={error:"invalid_grant",error_description:"Authorization is expired, revoked, or invalid."};
    async function events(f:Awaited<ReturnType<typeof oauthFixture>>,rejectionsOnly=true) {
      const rows=await db.select().from(activityLog).where(and(eq(activityLog.companyId,f.company.id),eq(activityLog.entityType,"agent"),eq(activityLog.entityId,f.agent.id)));
      return rows.filter(row=>row.action.startsWith(prefix+(rejectionsOnly?"rejected_":"")));
    }
    async function codeState(f:Awaited<ReturnType<typeof oauthFixture>>) {
      const [code]=await db.select().from(mcpOauthRequests).where(eq(mcpOauthRequests.grantId,f.binding.grantId!));return code;
    }
    it.each(["code_expired","redirect_mismatch","pkce_mismatch","client_mismatch","code_consumed"] as const)("records only scoped static %s evidence while preserving the public error",async(check)=>{
      const f=await oauthFixture(),input=f.tokenInput();
      if(check==="code_expired")await db.update(mcpOauthRequests).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthRequests.grantId,f.binding.grantId!));
      if(check==="redirect_mismatch")input.redirect_uri="https://other-authd.example/callback";
      if(check==="pkce_mismatch")input.code_verifier="a".repeat(43);
      if(check==="client_mismatch")input.client_id="pcmcp_client_wrong";
      if(check==="code_consumed")await f.oauth.token(f.tokenInput());
      const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").send(input);
      expect(response.status).toBe(400);expect(response.body).toEqual(generic);
      const rows=await events(f);expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({actorType:"system",actorId:"muse-oauth",responsibleUserId:f.operatorId,agentId:f.agent.id,action:prefix+"rejected_"+check});
      expect(rows[0].details).toMatchObject({schemaVersion:1,bindingId:f.binding.id,generation:f.binding.generation,grantId:f.binding.grantId,failedChecks:[check]});
      const details=rows[0].details!;
      for(const field of ["receivedAt","decisionAt","authorizationAt","deadlineAt"])expect(Number.isFinite(Date.parse(String(details[field])))).toBe(true);
      expect(details.decisionLatencyMs).toBeGreaterThanOrEqual(0);expect(details.codeAgeMs).toBeTypeOf("number");
      expect((await codeState(f)).consumedAt===null).toBe(check!=="code_consumed");
      expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(check==="code_consumed"?2:0);
    });
    it.each(["wrong_resource","missing_client","both"] as const)("records known-code early invalid_target evidence for %s without changing public errors",async(kind)=>{
      const f=await oauthFixture(),input=f.tokenInput(),resource="https://resource-canary.example/unsupported",claimedCompany=randomUUID();
      const submitted:Record<string,unknown>={...input},failedChecks:string[]=[];
      if(kind!=="wrong_resource"){delete submitted.client_id;failedChecks.push("client_mismatch");}
      if(kind!=="missing_client"){submitted.resource=resource;failedChecks.push("resource_mismatch");}
      const expected={error:"invalid_target",error_description:"Client and matching resource are required."};
      const unknown=await request(transport()).post("/api/muse/v1/oauth/token").type("form").send({...submitted,code:"pcmcp_code_unknown_resource_canary",company_id:claimedCompany});
      expect(unknown.status).toBe(400);expect(unknown.body).toEqual(expected);expect(await events(f)).toHaveLength(0);
      const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").set("X-Private-Canary","resource-header-canary")
        .send({...submitted,company_id:claimedCompany,reason:"resource-client-reason-canary"});
      expect(response.status).toBe(400);expect(response.body).toEqual(expected);
      const rows=await events(f);expect(rows).toHaveLength(failedChecks.length);expect(rows.map(row=>row.action).sort()).toEqual(failedChecks.map(check=>prefix+"rejected_"+check).sort());
      for(const row of rows){expect(row).toMatchObject({actorType:"system",actorId:"muse-oauth",responsibleUserId:f.operatorId,entityType:"agent",entityId:f.agent.id,agentId:f.agent.id});expect(row.details).toMatchObject({bindingId:f.binding.id,generation:f.binding.generation,grantId:f.binding.grantId,failedChecks});}
      const serialized=JSON.stringify(rows),code=await codeState(f);
      for(const value of [resource,claimedCompany,input.code,input.code_verifier,f.client.client_id,f.input.code_challenge,f.input.state,oauthCallback,code.id,code.codeHash,"resource-header-canary","resource-client-reason-canary"])expect(serialized).not.toContain(value);
      expect(code.consumedAt).toBeNull();expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);
      await expect(f.oauth.token(input)).resolves.toMatchObject({token_type:"Bearer"});
    });
    it.each(["operator_removed","operator_viewer","agent_removed"] as const)("normalizes expected %s code authority loss to the scoped invalid_grant error",async(kind)=>{
      const f=await oauthFixture();
      const user=and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalType,"user"),eq(companyMemberships.principalId,f.operatorId));
      if(kind==="operator_removed")await db.delete(companyMemberships).where(user);
      else if(kind==="operator_viewer")await db.update(companyMemberships).set({membershipRole:"viewer"}).where(user);
      else await db.delete(companyMemberships).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalType,"agent"),eq(companyMemberships.principalId,f.agent.id)));
      const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").send(f.tokenInput());
      expect(response.status).toBe(400);expect(response.body).toEqual(generic);
      const rows=await events(f);expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({action:prefix+"rejected_current_authority_unavailable",responsibleUserId:f.operatorId,entityId:f.agent.id});
      expect((await codeState(f)).consumedAt).toBeNull();expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);
    });
    it("normalizes expected refresh authority loss without consuming its credential",async()=>{
      const f=await oauthFixture(true);
      await db.delete(companyMemberships).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalType,"agent"),eq(companyMemberships.principalId,f.agent.id)));
      const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").send({grant_type:"refresh_token",client_id:f.client.client_id,refresh_token:f.tokens!.refresh_token});
      expect(response.status).toBe(400);expect(response.body).toEqual(generic);
      const tokens=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!));
      expect(tokens).toHaveLength(2);expect(tokens.find(token=>token.kind==="refresh")?.usedAt).toBeNull();
    });
    it("preserves unexpected authority storage failures without inventing a protocol denial",async()=>{
      const f=await oauthFixture(),fault=new Error("Synthetic authority storage failure");
      const spy=vi.spyOn(museIdentityModule,"assertMuseCurrentAuthority").mockRejectedValueOnce(fault);
      try{await expect(f.oauth.token(f.tokenInput())).rejects.toBe(fault);}finally{spy.mockRestore();}
      expect((await codeState(f)).consumedAt).toBeNull();expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);expect(await events(f)).toHaveLength(0);
    });
    it("retains overlapping failed checks without claiming a single cause",async()=>{
      const f=await oauthFixture();await db.update(mcpOauthRequests).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthRequests.grantId,f.binding.grantId!));
      await expect(f.oauth.token({...f.tokenInput(),redirect_uri:oauthCallback+"?changed=1",code_verifier:"z".repeat(43)})).rejects.toMatchObject({code:"invalid_grant",status:400});
      const rows=await events(f);expect(rows.map(row=>row.action).sort()).toEqual(["code_expired","pkce_mismatch","redirect_mismatch"].map(check=>prefix+"rejected_"+check).sort());
      for(const row of rows)expect(row.details?.failedChecks).toEqual(["redirect_mismatch","pkce_mismatch","code_expired"]);
    });
    it("attributes a malformed verifier only from a known code and excludes all private request material",async()=>{
      const f=await oauthFixture(),input=f.tokenInput(),code=await codeState(f);
      const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").set("X-Private-Canary","header-private-canary")
        .send({...input,code_verifier:"malformed-verifier-canary",reason:"client-chosen-reason-canary",client_secret:"body-private-canary"});
      expect(response.status).toBe(400);expect(response.body).toEqual(generic);
      const rows=await events(f);expect(rows).toHaveLength(1);expect(rows[0].action).toBe(prefix+"rejected_verifier_format");
      expect(Object.keys(rows[0].details!).sort()).toEqual(["schemaVersion","bindingId","generation","grantId","failedChecks","receivedAt","decisionAt","authorizationAt","deadlineAt","codeAgeMs","decisionLatencyMs"].sort());
      const serialized=JSON.stringify(rows);
      for(const value of [input.code,input.code_verifier,f.verifier,f.input.code_challenge,f.input.state,f.ticket,f.client.client_id,oauthCallback,code.id,code.codeHash,"header-private-canary","malformed-verifier-canary","client-chosen-reason-canary","body-private-canary"])expect(serialized).not.toContain(value);
      expect((await codeState(f)).consumedAt).toBeNull();
    });
    it("commits independent S256 proof success and its timing evidence with the credential family",async()=>{
      const f=await oauthFixture(false,false),verifier="dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const redirect=await f.oauth.authorize({...f.input,code_challenge:"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"});
      const code=new URL(redirect).searchParams.get("code")!;
      const response=await request(transport()).post("/api/muse/v1/oauth/token").set("Content-Type","application/x-www-form-urlencoded; charset=UTF-8")
        .send({grant_type:"authorization_code",client_id:f.client.client_id,redirect_uri:oauthCallback,code,code_verifier:verifier});
      expect(response.status).toBe(200);expect(response.body.token_type).toBe("Bearer");
      const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));
      const rows=await events(f,false);expect(rows).toHaveLength(1);expect(rows[0].action).toBe(prefix+"succeeded");expect(rows[0].responsibleUserId).toBe(f.operatorId);
      expect((await db.select().from(mcpOauthRequests).where(eq(mcpOauthRequests.grantId,binding.grantId!)))[0].consumedAt).toBeInstanceOf(Date);
      expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,binding.grantId!))).toHaveLength(2);
      expect((await inspectMuseConnectionCredential(db,binding,oauthResource)).state).toBe("active");
    });
    it("rolls back consumption and tokens if atomic success evidence cannot persist",async()=>{
      const f=await oauthFixture(),original=activityLogModule.logActivity,fault=new Error("synthetic diagnostic storage failure");
      const spy=vi.spyOn(activityLogModule,"logActivity").mockImplementation(async(...args)=>{if(args[1].action===prefix+"succeeded")throw fault;return original(...args);});
      try {await expect(f.oauth.token(f.tokenInput())).rejects.toBe(fault);}finally{spy.mockRestore();}
      expect((await codeState(f)).consumedAt).toBeNull();expect(await events(f,false)).toHaveLength(0);
      expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);
      await expect(f.oauth.token(f.tokenInput())).resolves.toMatchObject({token_type:"Bearer"});expect(await events(f,false)).toHaveLength(1);
    });
    it("keeps a committed exchange successful when postcommit publication fails",async()=>{
      const f=await oauthFixture(),original=activityLogModule.publishActivity;
      const spy=vi.spyOn(activityLogModule,"publishActivity").mockImplementation(publication=>{if(publication.payload.action===prefix+"succeeded")throw new Error("synthetic publication failure");return original(publication);});
      try {const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").send(f.tokenInput());expect(response.status).toBe(200);}finally{spy.mockRestore();}
      expect((await codeState(f)).consumedAt).toBeInstanceOf(Date);expect(await events(f,false)).toHaveLength(1);
      expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(2);
    });
    it("preserves the original public rejection and rolls back partial diagnostic writes on audit failure",async()=>{
      const f=await oauthFixture(),original=activityLogModule.logActivity;
      await db.update(mcpOauthRequests).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthRequests.grantId,f.binding.grantId!));
      const spy=vi.spyOn(activityLogModule,"logActivity").mockImplementation(async(...args)=>{if(args[1].action===prefix+"rejected_code_expired")throw new Error("synthetic private audit error");return original(...args);});
      try {const response=await request(transport()).post("/api/muse/v1/oauth/token").type("form").send({...f.tokenInput(),code_verifier:"z".repeat(43)});expect(response.status).toBe(400);expect(response.body).toEqual(generic);}finally{spy.mockRestore();}
      expect(await events(f)).toHaveLength(0);expect((await codeState(f)).consumedAt).toBeNull();
      expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);
      await expect(f.oauth.token({...f.tokenInput(),code_verifier:"z".repeat(43)})).rejects.toMatchObject({code:"invalid_grant"});expect(await events(f)).toHaveLength(2);
    });
    it("does not let a public Board activity forgery suppress trusted first-denial evidence",async()=>{
      const f=await oauthFixture(),app=express();app.use(express.json());
      app.use((req,_res,next)=>{req.actor={type:"board",source:"session",userId:f.operatorId,companyIds:[f.company.id],isInstanceAdmin:false};next();});
      app.use("/api",activityRoutes(db));app.use(errorHandler);
      const action=prefix+"rejected_pkce_mismatch",details={bindingId:f.binding.id,generation:f.binding.generation,grantId:f.binding.grantId};
      const forged=await request(app).post(`/api/companies/${f.company.id}/activity`).send({actorType:"system",actorId:"muse-oauth",action,entityType:"agent",entityId:f.agent.id,agentId:f.agent.id,responsibleUserId:f.operatorId,details});
      expect(forged.status).toBe(201);expect(forged.body.responsibleUserId).toBeNull();
      await expect(f.oauth.token({...f.tokenInput(),code_verifier:"z".repeat(43)})).rejects.toMatchObject({code:"invalid_grant"});
      const rows=await events(f);expect(rows).toHaveLength(2);expect(rows.filter(row=>row.responsibleUserId===f.operatorId)).toHaveLength(1);
    });
    it("caps concurrent repeated denials and preserves the first recorded timing",async()=>{
      const f=await oauthFixture(),input={...f.tokenInput(),code_verifier:"z".repeat(43)};
      const results=await Promise.allSettled(Array.from({length:4},()=>f.oauth.token(input)));expect(results.every(result=>result.status==="rejected")).toBe(true);
      const first=await events(f);expect(first).toHaveLength(1);
      await expect(f.oauth.token(input)).rejects.toMatchObject({code:"invalid_grant"});expect(await events(f)).toEqual(first);
      expect((await codeState(f)).consumedAt).toBeNull();
      await expect(f.oauth.token(f.tokenInput())).resolves.toMatchObject({token_type:"Bearer"});
    });
    it("does not attribute unknown or pruned codes from claimed client or company fields",async()=>{
      const f=await oauthFixture(),other=await oauthFixture();
      await expect(f.oauth.token({...f.tokenInput(),code:"pcmcp_code_unknown_canary",company_id:other.company.id,agent_id:other.agent.id,reason:"code_expired"})).rejects.toMatchObject({code:"invalid_grant"});
      expect(await events(f)).toHaveLength(0);expect(await events(other)).toHaveLength(0);
      await db.update(mcpOauthRequests).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthRequests.grantId,f.binding.grantId!));
      await f.oauth.register({client_name:"Prune control",redirect_uris:[oauthCallback]},randomUUID());
      expect(await codeState(f)).toBeUndefined();await expect(f.oauth.token(f.tokenInput())).rejects.toMatchObject({code:"invalid_grant"});
      expect(await events(f)).toHaveLength(0);
      await expect(other.oauth.token(other.tokenInput())).resolves.toMatchObject({token_type:"Bearer"});
    });
    it("retains historical scope when revocation and replacement occur during the admission wait",async()=>{
      const f=await oauthFixture();let operation:Promise<{error?:unknown}>|undefined;
      try {await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,async()=>{
        await tx.select().from(bindings).where(eq(bindings.id,f.binding.id)).for("update");
        operation=f.oauth.token(f.tokenInput()).then(()=>({}),error=>({error}));
        await expect.poll(async()=>{const result=await db.execute(sql`select count(*)::int as count from pg_stat_activity where datname=current_database() and lower(wait_event)='advisory'`);return Number(result[0]?.count??0);},{timeout:5000,interval:25}).toBeGreaterThan(0);
        await tx.update(bindings).set({revokedAt:new Date(),status:"revoked"}).where(eq(bindings.id,f.binding.id));
        const [replacement]=await tx.insert(bindings).values({companyId:f.company.id,agentId:f.agent.id,operatorId:f.operatorId,generation:f.binding.generation+1}).returning();
        await tx.update(agents).set({adapterConfig:{...f.agent.adapterConfig,museBindingId:replacement.id}}).where(eq(agents.id,f.agent.id));
      }));}finally{await operation;}
      expect((await operation!).error).toMatchObject({code:"invalid_grant"});const rows=await events(f);expect(rows).toHaveLength(1);
      expect(rows[0].details).toMatchObject({bindingId:f.binding.id,generation:f.binding.generation,grantId:f.binding.grantId,failedChecks:["binding_unavailable"]});
      expect((await codeState(f)).consumedAt).toBeNull();expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);
    });
    it("records simulated Date-only expiry after a proven admission wait without changing the deadline",async()=>{
      const f=await oauthFixture(),code=await codeState(f),enteredAt=Date.now();let operation:Promise<{error?:unknown}>|undefined;
      vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(enteredAt);
      try {
        await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,async()=>{
          await tx.select().from(bindings).where(eq(bindings.id,f.binding.id)).for("update");operation=f.oauth.token(f.tokenInput()).then(()=>({}),error=>({error}));
          await expect.poll(async()=>{const result=await db.execute(sql`select count(*)::int as count from pg_stat_activity where datname=current_database() and lower(wait_event)='advisory'`);return Number(result[0]?.count??0);},{timeout:5000,interval:25}).toBeGreaterThan(0);
          vi.setSystemTime(code.expiresAt.getTime()+1);
        }));
        expect((await operation!).error).toMatchObject({code:"invalid_grant"});
      } finally {await operation;vi.useRealTimers();}
      const rows=await events(f);expect(rows).toHaveLength(1);const details=rows[0].details!;
      expect(Date.parse(String(details.receivedAt))).toBeLessThan(code.expiresAt.getTime());expect(Date.parse(String(details.decisionAt))).toBeGreaterThan(code.expiresAt.getTime());
      expect(details.deadlineAt).toBe(code.expiresAt.toISOString());expect(details.failedChecks).toEqual(["code_expired"]);
      expect((await codeState(f)).consumedAt).toBeNull();expect(await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.grantId,f.binding.grantId!))).toHaveLength(0);
    });
  });
  it("enforces registered redirects,S256,current authority and ticket expiry before Muse redemption",async()=>{
    const f=await oauthFixture(false,false);
    for(const extra of [{redirect_uri:"https://attacker.example/callback"},{code_challenge_method:"plain"},{resource:oauthOrigin+"/mcp/paperclip"},{scope:"paperclip:agent"},{company_id:randomUUID()}])await expect(f.oauth.authorize({...f.input,...extra})).rejects.toThrow();
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].ticketHash).not.toBeNull();
    await db.update(companyMemberships).set({status:"inactive"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));await expect(f.oauth.authorize(f.input)).rejects.toThrow();
    await db.update(companyMemberships).set({status:"active"}).where(and(eq(companyMemberships.companyId,f.company.id),eq(companyMemberships.principalId,f.operatorId)));
    await db.update(bindings).set({ticketExpiresAt:new Date(Date.now()-1)}).where(eq(bindings.id,f.binding.id));await expect(f.oauth.authorize(f.input)).rejects.toThrow();
  });
  it("keeps only one Muse OAuth grant when ticket authorization races and rejects expired PKCE codes",async()=>{
    const f=await oauthFixture(false,false),results=await Promise.allSettled([f.oauth.authorize(f.input),f.oauth.authorize(f.input)]);expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const [binding]=await db.select().from(bindings).where(eq(bindings.id,f.binding.id));expect(await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.agentId,f.agent.id))).toHaveLength(1);
    await db.update(mcpOauthRequests).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthRequests.grantId,binding.grantId!));
    expect((await request(transport()).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).status).toBe(410);
  });
  it("rotates finite Muse OAuth refresh,defaults absent resource only here,and fences replay without cleanup exception",async()=>{
    const f=await oauthFixture(true),original=f.tokens!;
    const [before]=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash,hashMcpSecret(original.refresh_token!)));expect(before.expiresAt).toBeInstanceOf(Date);expect(before.expiresAt!.getTime()-Date.now()).toBeLessThanOrEqual(30*86400000);
    const rotated=await f.oauth.token({grant_type:"refresh_token",client_id:f.client.client_id,refresh_token:original.refresh_token});expect(rotated.refresh_token).not.toBe(original.refresh_token);
    await expect(f.oauth.token({grant_type:"refresh_token",client_id:f.client.client_id,refresh_token:rotated.refresh_token,resource:oauthOrigin+"/mcp/runner"})).rejects.toThrow();
    await expect(f.oauth.token({grant_type:"refresh_token",client_id:f.client.client_id,refresh_token:original.refresh_token})).rejects.toThrow();
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].revokedAt).toBeInstanceOf(Date);
    for(const path of ["queries","cleanup","detector-cleanup"]){const body=path==="queries"?{version:1,query:"identify"}:path==="cleanup"?{version:1,command:"control.inspect"}:{version:1,requestId:randomUUID(),bindingId:f.binding.id,generation:1,detectorRemoved:true};expect((await request(transport()).post("/api/muse/v1/"+path).set("Authorization","Bearer "+rotated.access_token).send(body)).status).toBe(401);}
  });
  it("keeps public OAuth contact from extending authenticated inactivity and denies wrong resource/offline scope",async()=>{
    const f=await oauthFixture(true),[refresh]=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash,hashMcpSecret(f.tokens!.refresh_token!)));
    await museReceiver(db).signal(f.binding.id,oauthResource);await museReceiver(db).flush();expect((await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.id,refresh.id)))[0].expiresAt).toEqual(refresh.expiresAt);
    await db.update(mcpOauthGrants).set({resource:"https://another.example/api/muse/v1"}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
    expect((await inspectMuseConnectionCredential(db,f.binding,oauthResource)).state).toBe("revoked");await expect(assertMuseSubjectCredential(db,f.subject,oauthResource)).rejects.toThrow();
    await db.update(mcpOauthGrants).set({resource:oauthResource,scopes:["paperclip:agent"]}).where(eq(mcpOauthGrants.id,f.binding.grantId!));expect((await inspectMuseConnectionCredential(db,f.binding,oauthResource)).state).toBe("revoked");
    await db.update(mcpOauthGrants).set({scopes:["paperclip:agent","offline_access"]}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
    await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,refresh.id));expect((await inspectMuseConnectionCredential(db,f.binding,oauthResource)).state).toBe("expired");
    expect((await request(transport()).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).status).toBe(410);
  });
  it("serves PKCE OAuth ingress and disables raw HTTPlegacy pairing by default",async()=>{
    const f=await oauthFixture(false,false),app=transport();
    expect((await request(app).get("/api/muse/v1/oauth/metadata")).body).toMatchObject({issuer:oauthOrigin+"/api/muse/v1/oauth",token_endpoint_auth_methods_supported:["none"],code_challenge_methods_supported:["S256"]});
    expect((await request(app).post("/api/muse/v1/pair").send({version:1,ticket:f.ticket,clientVersion:"2"})).status).toBe(404);
    expect((await request(app).post("/api/muse/v1/refresh").send({version:1,refreshToken:f.credentials.refreshToken})).status).toBe(404);
    const reply=await request(app).get("/api/muse/v1/oauth/authorize").query(f.input);expect(reply.status).toBe(303);expect(reply.headers["referrer-policy"]).toBe("no-referrer");
    const code=new URL(reply.headers.location).searchParams.get("code")!;
    const exchange=await request(app).post("/api/muse/v1/oauth/token").type("form").send({grant_type:"authorization_code",client_id:f.client.client_id,redirect_uri:oauthCallback,code,code_verifier:f.verifier});expect(exchange.status).toBe(200);expect(exchange.body.token_type).toBe("Bearer");
    expect((await request(app).post("/api/muse/v1/oauth/revoke").type("form").send({client_id:f.client.client_id,token:exchange.body.access_token})).status).toBe(200);
    expect((await request(app).get("/api/muse/v1/signal").set("X-Paperclip-Muse-Binding",f.binding.id)).status).toBe(410);
  });
  it.each(["access_expired","grant_revoked"])("rechecks idle OAuth authority after waiting for its transaction lock:%s",async(reason)=>{
    const f=await oauthFixture(true),requestId=randomUUID(),title="Must not create "+randomUUID();let outcome:Promise<{value?:unknown;error?:unknown}>|undefined;
    await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,async()=>{
      await tx.select().from(bindings).where(eq(bindings.id,f.binding.id)).for("update");
      outcome=f.broker.act(f.subject,{version:1,command:"task.create",requestId,title}).then(value=>({value}),error=>({error}));
      await expect.poll(async()=>{const result=await db.execute(sql`select count(*)::int as count from pg_stat_activity where datname=current_database() and lower(wait_event)='advisory'`);return Number(result[0]?.count??0);},{timeout:5000,interval:25}).toBeGreaterThan(0);
      if(reason==="access_expired")await tx.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(eq(mcpOauthTokens.id,f.subject.credentialId));
      else await tx.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
    }));
    expect((await outcome!).error).toBeDefined();expect(await db.select().from(issues).where(eq(issues.title,title))).toHaveLength(0);expect(await db.select().from(museIdleReceipts).where(eq(museIdleReceipts.requestId,requestId))).toHaveLength(0);
  });
  it.each(["code","refresh","revoke"])("serializes Muse OAuth%s behind the broker admission/binding prefix without grant/token lock inversion",async(kind)=>{
    const f=await oauthFixture(kind!=="code");let operation:Promise<{value?:unknown;error?:unknown}>|undefined;
    await db.transaction(tx=>withExternalAdmissionGuard(tx,f.company.id,f.agent.id,async()=>{
      await tx.select().from(bindings).where(eq(bindings.id,f.binding.id)).for("update");
      operation=(kind==="code"?f.oauth.token(f.tokenInput()):kind==="refresh"?f.oauth.token({grant_type:"refresh_token",client_id:f.client.client_id,refresh_token:f.tokens!.refresh_token}):f.oauth.revokeToken(f.tokens!.access_token,f.client.client_id)).then(value=>({value}),error=>({error}));
      await expect.poll(async()=>{const result=await db.execute(sql`select count(*)::int as count from pg_stat_activity where datname=current_database() and lower(wait_event)='advisory'`);return Number(result[0]?.count??0);},{timeout:5000,interval:25}).toBeGreaterThan(0);
      // Before the repair,token/code acquired this grant before waiting on binding.
      await tx.execute(sql`set local lock_timeout='1s'`);await tx.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.id,f.binding.grantId!)).for("update");
      await tx.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
    }));
    const result=await operation!;if(kind!=="revoke")expect(result.error).toBeDefined();else expect(result.error).toBeUndefined();
  });
  it("withholds fresh native dispatch when OAuthgrant is revoked before the binding fence or its refresh family expires",async()=>{
    const base=await oauthFixture(true),f=await active(base);try {
      await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,base.binding.grantId!));
      expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].revokedAt).toBeNull();
      await expect(f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).rejects.toThrow();expect(f.sent).toHaveLength(0);
      await expect(f.port.dispatch({sourceEventId:randomUUID(),payload:{kind:"assignment",binding:f.ref,tools:[],acceptByUnixMs:Date.now()+600000,expiresAtUnixMs:Date.now()+3600000}})).rejects.toThrow();
      await db.update(mcpOauthGrants).set({revokedAt:null}).where(eq(mcpOauthGrants.id,base.binding.grantId!));await db.update(mcpOauthTokens).set({expiresAt:new Date(Date.now()-1)}).where(and(eq(mcpOauthTokens.grantId,base.binding.grantId!),eq(mcpOauthTokens.kind,"refresh")));
      await expect(f.broker.act(f.subject,{version:1,command:"accept",assignmentId:f.assignment.id,requestId:randomUUID()})).rejects.toThrow();expect(f.sent).toHaveLength(0);
    }finally{await f.detach();}
  });
  it("revokes a persisted Muse grant through generic connection management after a public-origin change",async()=>{
    const f=await oauthFixture(true),otherOrigin="https://new.paperclip.example",management=createPublicMcpOAuth(db,{origin:otherOrigin,resource:otherOrigin+"/mcp/paperclip"});
    await instanceSettingsService(db).updateExperimental({enablePublicMcp:true});
    await management.revokeConnection(f.binding.grantId!,f.operatorId);
    expect((await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.id,f.binding.grantId!)))[0].revokedAt).toBeInstanceOf(Date);
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].revokedAt).toBeInstanceOf(Date);
    expect(await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.agentId,f.agent.id))).toHaveLength(0);
  });
  it("reports installed client version only after a currently authenticated identify declaration",async()=>{
    const f=await oauthFixture();expect(f.binding.clientVersion).toBeNull();const tokens=await f.oauth.token(f.tokenInput()),app=transport();
    const identify=(clientVersion?:string)=>request(app).post("/api/muse/v1/queries").set("Authorization","Bearer "+tokens.access_token).send({version:1,query:"identify",...(clientVersion?{clientVersion}:{})});
    const capability = await identify();
    expect(capability.body.supportedClientVersions).toContain("11");
    expect(capability.body.idleOperations).not.toContain("task.update");
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBeNull();
    expect((await identify("3")).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("3");
    expect((await identify()).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("3");
    expect((await identify("4")).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("4");
    expect((await identify()).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("4");
    expect((await identify("5")).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("5");
    expect((await identify(MUSE_CLIENT_VERSION)).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe(MUSE_CLIENT_VERSION);
    expect((await identify()).status).toBe(200);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe(MUSE_CLIENT_VERSION);
    expect((await identify()).body.supportedClientVersions).toContain("11");
    expect((await identify("11")).body.idleOperations).toContain("task.update");
    expect((await identify("10")).body.idleOperations).not.toContain("task.update");
    expect((await identify()).body.idleOperations).not.toContain("task.update");
    expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("11");
    expect((await identify("12")).status).toBe(400);
    await db.update(bindings).set({clientVersion:"2"}).where(eq(bindings.id,f.binding.id));await db.update(mcpOauthGrants).set({revokedAt:new Date()}).where(eq(mcpOauthGrants.id,f.binding.grantId!));
    expect((await identify("4")).status).toBe(401);expect((await db.select().from(bindings).where(eq(bindings.id,f.binding.id)))[0].clientVersion).toBe("2");
    expect((await request(app).post("/api/muse/v1/queries").send({version:1,query:"identify",clientVersion:"3"})).status).toBe(401);
  });
  it("preserves personal and Dot default OAuth resources and their deployed refresh policy",async()=>{
    await instanceSettingsService(db).updateExperimental({enablePublicMcp:true,enableOpenAiDot:true});const f=await fixture();
    const personal=createPublicMcpOAuth(db,{origin:oauthOrigin,resource:oauthOrigin+"/mcp/paperclip"}),client=await personal.register({client_name:"Personal",redirect_uris:[oauthCallback]},randomUUID()),verifier=randomBytes(32).toString("base64url"),challenge=createHash("sha256").update(verifier).digest("base64url");
    await expect(personal.authorize({client_id:client.client_id,redirect_uri:oauthCallback,response_type:"code",code_challenge:challenge,code_challenge_method:"S256"})).rejects.toThrow();
    const personalId=(await personal.authorize({client_id:client.client_id,redirect_uri:oauthCallback,response_type:"code",resource:personal.config.resource,scope:"paperclip:read offline_access",code_challenge:challenge,code_challenge_method:"S256"})).split("/").at(-1)!;
    const consent=await personal.consent(personalId,{type:"board",source:"session",userId:f.operatorId},{decision:"approve",companyId:f.company.id,allowWrites:false}),tokens=await personal.token({grant_type:"authorization_code",client_id:client.client_id,redirect_uri:oauthCallback,resource:personal.config.resource,code:new URL(consent.redirectUrl).searchParams.get("code")!,code_verifier:verifier});
    expect((await personal.authenticate(tokens.access_token)).actor).toMatchObject({type:"board",userId:f.operatorId,isInstanceAdmin:false});
    const [personalRefresh]=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash,hashMcpSecret(tokens.refresh_token!)));expect(personalRefresh.expiresAt).toBeInstanceOf(Date);
    const [agent]=await db.insert(agents).values({companyId:f.company.id,name:"Dot",status:"active",adapterType:"paperclip_runner",adapterConfig:{provider:"openai_dot"}}).returning();const dot=createPublicMcpOAuth(db,{origin:oauthOrigin,resource:oauthOrigin+"/mcp/runner"}),dotClient=await dot.register({client_name:"Dot",redirect_uris:[oauthCallback]},randomUUID()),pairing=await dotRunnerBroker(db).createPairing({companyId:f.company.id,agentId:agent.id,operatorId:f.operatorId});
    const dotId=(await dot.authorize({client_id:dotClient.client_id,redirect_uri:oauthCallback,response_type:"code",resource:dot.config.resource,scope:"paperclip:agent offline_access",code_challenge:challenge,code_challenge_method:"S256"})).split("/").at(-1)!;
    const linked=await dot.consentDotPairing(dotId,pairing.pairingCode),dotTokens=await dot.token({grant_type:"authorization_code",client_id:dotClient.client_id,redirect_uri:oauthCallback,resource:dot.config.resource,code:new URL(linked.redirectUrl).searchParams.get("code")!,code_verifier:verifier});
    expect((await dot.authenticate(dotTokens.access_token)).actor).toMatchObject({type:"agent",agentId:agent.id});const [dotRefresh]=await db.select().from(mcpOauthTokens).where(eq(mcpOauthTokens.tokenHash,hashMcpSecret(dotTokens.refresh_token!)));expect(dotRefresh.expiresAt).toBeNull();
  });

  it("removes only the exact Muse correction revision delivered by a successful task-history receipt", async () => {
    const f = await active(await oauthFixture(true));
    try {
      expect((await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id,
        requestId: randomUUID() })).status).toBe("accepted");
      const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "user", authorUserId: f.operatorId, body: "Please include this follow-up.",
        createdAt: new Date(Date.now() + 1_000) }).returning();
      const [stillUnread] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "user", authorUserId: f.operatorId, body: "Include a verification note too." }).returning();
      const sourceEventId = `muse-follow-up:${f.assignment.id}:${comment.id}`;
      await db.insert(mailbox).values({ companyId: f.company.id, bindingId: f.binding.id,
        bindingGeneration: f.binding.generation, assignmentId: f.assignment.id, kind: "follow_up",
        sourceEventId, references: { assignmentId: f.assignment.id, commentId: comment.id, consumed: false } });
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id,
        source: "issue_comment", reason: "issue_commented", status: "deferred_issue_execution", runId: null,
        payload: { issueId: f.issue.id, museAssignmentFollowUp: f.assignment.id,
          _paperclipWakeContext: { wakeCommentIds: [comment.id, stillUnread.id] } } }).returning();
      const requestId = randomUUID();
      const [receipt] = await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId, digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome: { status: "completed", result: { comments: [{ id: comment.id, body: comment.body,
          updatedAt: comment.updatedAt.toISOString() }] } } }).returning();

      await consumeMuseHistoryReceipt(db, { ...receipt, outcome: { ...receipt.outcome, isError: true } });
      await consumeMuseHistoryReceipt(db, { ...receipt, outcome: { status: "completed", result: { comments: [{ id: randomUUID() }] } } });
      await consumeMuseHistoryReceipt(db, { ...receipt, outcome: { status: "completed", result: { comments: [{ id: comment.id }] } } });
      await consumeMuseHistoryReceipt(db, { ...receipt, outcome: { status: "completed", result: { comments: [{ id: comment.id,
        body: comment.body, updatedAt: new Date(comment.updatedAt.getTime() - 1).toISOString() }] } } });
      await consumeMuseHistoryReceipt(db, { ...receipt, outcome: { status: "completed", result: { comments: [{ id: comment.id,
        body: "Truncated preview", updatedAt: comment.updatedAt.toISOString() }] } } });
      const [unread] = await db.select().from(mailbox).where(eq(mailbox.sourceEventId, sourceEventId));
      expect(unread.references).toMatchObject({ commentId: comment.id, consumed: false });
      const [deferred] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
      expect(deferred).toMatchObject({ status: "deferred_issue_execution", runId: null });

      await consumeMuseHistoryReceipt(db, receipt);

      const [followUp] = await db.select().from(mailbox).where(eq(mailbox.sourceEventId, sourceEventId));
      expect(followUp.references).toMatchObject({ commentId: comment.id, consumed: true,
        consumedCommentUpdatedAt: comment.updatedAt.toISOString() });
      const [remaining] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
      expect(remaining).toMatchObject({ status: "deferred_issue_execution", runId: null,
        payload: { _paperclipWakeContext: { wakeCommentIds: [stillUnread.id] } } });

      await consumeMuseHistoryReceipt(db, receipt);
      const [replayed] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
      expect(replayed).toEqual(remaining);
    } finally { await f.detach(); }
  });

  it.each(["10", "11"] as const)("coalesces a delayed Muse correction already read by v%s while keeping a changed body pending", async clientVersion => {
    const f = await active(await oauthFixture(true));
    try {
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });
      await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
      await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const [read, edited, older] = await db.insert(issueComments).values([
        { body: "Use the revised requirements.", createdAt: new Date(f.assignment.createdAt.getTime() + 1) },
        { body: "Use the first validation command.", createdAt: new Date(f.assignment.createdAt.getTime() + 2) },
        { body: "Historical context.", createdAt: new Date(f.assignment.createdAt.getTime() - 1000) },
      ].map(comment => ({ ...comment, companyId: f.company.id, issueId: f.issue.id,
        authorType: "user" as const, authorUserId: f.operatorId }))).returning();
      const authority = new PaperclipRunnerToolAuthority(db, { companyId: f.company.id, agentId: f.agent.id,
        runId: f.runId, issueId: f.issue.id, museRuntime: true, externalAuthorizingUserId: f.operatorId });
      const historyRequestId = randomUUID();
      const result = await authority.execute({ tool: "get_task_history", callId: historyRequestId,
        arguments: { commentIds: [read.id, edited.id, older.id] } });
      const outcome = { status: "completed", result };
      await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: historyRequestId, digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome });
      const history = { version: 1, query: "operation.receipt", assignmentId: f.assignment.id, requestId: historyRequestId } as const;
      const readReferences = [read, edited].map(comment => ({ commentId: comment.id, commentUpdatedAt: comment.updatedAt.toISOString() }));
      const consume = { version: 1, command: "feedback.consume", assignmentId: f.assignment.id, requestId: randomUUID(),
        historyRequestId, continuationPersisted: true, comments: readReferences } as const;
      const followUps = () => db.select().from(mailbox).where(and(eq(mailbox.assignmentId, f.assignment.id), eq(mailbox.kind, "follow_up")));
      expect(await followUps()).toEqual([]);
      // Durable receipts carry JSON timestamps even when the in-process tool returns Date objects.
      expect(await f.broker.inspect(f.subject, history)).toEqual(JSON.parse(JSON.stringify(outcome)));
      if (clientVersion === "11") {
        expect(await followUps()).toEqual([]);
        const acknowledgement = await f.broker.act(f.subject, { ...consume, comments: readReferences });
        expect(acknowledgement).toMatchObject({ status: "consumed", comments: readReferences });
        expect(await f.broker.act(f.subject, { ...consume, comments: readReferences })).toEqual(acknowledgement);
      }
      expect((await followUps()).map(item => item.references)).toEqual(expect.arrayContaining(readReferences.map(reference =>
        expect.objectContaining({ ...reference, consumed: true, consumedCommentUpdatedAt: reference.commentUpdatedAt }))));
      expect(await followUps()).toHaveLength(2);

      // The old receipt cannot consume an edit with the same millisecond timestamp.
      await db.update(issueComments).set({ body: "Use the replacement validation command." }).where(eq(issueComments.id, edited.id));
      const enqueue = (commentId: string) => heartbeat.wakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
        reason: "issue_commented", idempotencyKey: `test-muse-correction:${commentId}`,
        requestedByActorType: "user", requestedByActorId: f.operatorId, payload: { issueId: f.issue.id, commentId },
        contextSnapshot: { source: "issue.comment", issueId: f.issue.id, wakeCommentId: commentId } });
      await enqueue(read.id);
      await enqueue(edited.id);
      // Replaying the old history cannot clear the wake for the changed body.
      await f.broker.inspect(f.subject, history);
      const getWake = (id: string) => db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id),
        eq(agentWakeupRequests.idempotencyKey, `test-muse-correction:${id}`)));
      expect(await getWake(read.id)).toMatchObject([{ status: "coalesced", runId: f.runId }]);
      expect(await getWake(edited.id)).toMatchObject([{ status: "deferred_issue_execution", runId: null }]);
      await db.insert(mailbox).values({ companyId: f.company.id, bindingId: f.binding.id,
        bindingGeneration: f.binding.generation, assignmentId: f.assignment.id, kind: "follow_up",
        sourceEventId: `malformed-muse-follow-up:${f.assignment.id}`, references: { commentId: "legacy-unparseable-ref" } });
      expect(await unreadMuseFeedback(db, f.assignment)).toEqual([readReferences[1]]);
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id)))
        .toEqual([{ id: f.runId }]);
    } finally { await f.detach(); }
  });

  async function chatAfterReset(setup: Awaited<ReturnType<typeof oauthFixture>>, runId: string, issueId: string) {
    const write = (body: string) => issueService(db).addComment(issueId, body, { userId: setup.operatorId }, { clientRequestId: randomUUID() });
    await db.update(issues).set({ conversationAgentId: setup.agent.id, conversationUserId: setup.operatorId,
      conversationState: "active" }).where(eq(issues.id, issueId));
    const earlier = await write("Previous topic");
    const marker = await write("/new");
    await db.update(issueComments).set({ conversationSessionGeneration: 1 }).where(eq(issueComments.id, marker.id));
    await db.update(issues).set({ conversationSessionGeneration: 1, conversationBoundaryCommentId: marker.id }).where(eq(issues.id, issueId));
    const first = await write("Start a new topic");
    await db.update(heartbeatRuns).set({ invocationSource: "on_demand", contextSnapshot: {
      issueId, conversationMode: true, conversationSessionGeneration: 1, source: "issue.comment",
      commentId: first.id, wakeCommentId: first.id, wakeCommentIds: [first.id],
    } }).where(eq(heartbeatRuns.id, runId));
    return { earlier, marker, first, write };
  }

  it.each(["exact", "edited", "failed", "late", "independent", "chat", "after reset", "pending reset"] as const)("reconciles a Muse correction after task release only with applicable completion evidence (%s)", async scenario => {
    const setup = await oauthFixture(true);
    const chat = scenario === "chat" || scenario === "after reset" || scenario === "pending reset";
    const f = await active(setup, undefined, async (runId, issueId) => {
      if (!chat) return;
      const { write } = await chatAfterReset(setup, runId, issueId);
      if (scenario === "pending reset") {
        await write("/new");
        await db.update(heartbeatRuns).set({ createdAt: sql`clock_timestamp()` }).where(eq(heartbeatRuns.id, runId));
      }
    });
    try {
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });
      await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true } } }).where(eq(agents.id, f.agent.id));
      await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "10" });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const comment = scenario === "after reset" || scenario === "pending reset"
        ? await issueService(db).addComment(f.issue.id, "Use the corrected specification.", { userId: f.operatorId })
        : (await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
          authorType: "user", authorUserId: f.operatorId, body: "Use the corrected specification.",
          createdAt: new Date(f.assignment.createdAt.getTime() + 1),
          conversationSessionGeneration: scenario === "chat" ? 1 : null }).returning())[0];
      const completionReport = { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "Processed task." };
      const saveProposal = () => db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: randomUUID(), digest: "accepted-report", command: { action: "tool", input: { name: "paperclip_finish" } },
        status: "settled", outcome: { status: "completed", isError: false, result: { completionReport } } });
      if (scenario === "late") await saveProposal();
      const [history] = await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: randomUUID(), digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome: { status: "completed", result: { comments: [
          { id: comment.id, body: comment.body, updatedAt: comment.updatedAt.toISOString() },
        ] } } }).returning();
      await consumeMuseHistoryReceipt(db, history);
      if (scenario === "pending reset") {
        await db.insert(mailbox).values({ companyId: f.company.id, bindingId: f.binding.id, bindingGeneration: f.binding.generation,
          assignmentId: f.assignment.id, kind: "follow_up", sourceEventId: `muse-follow-up:${f.assignment.id}:${comment.id}`,
          references: { assignmentId: f.assignment.id, commentId: comment.id, consumed: true, consumedAt: new Date().toISOString(),
            consumedCommentUpdatedAt: comment.updatedAt.toISOString(),
            consumedCommentBodySha256: createHash("sha256").update(comment.body).digest("hex") } });
      }
      if (scenario !== "late") await saveProposal();
      // A v10 receipt replay after proposal may not move the original consumption time.
      await consumeMuseHistoryReceipt(db, history);
      await f.broker.act(f.subject, { version: 1, command: "finish", assignmentId: f.assignment.id,
        requestId: randomUUID(), result: completionReport });
      const [contract] = await db.insert(completionContracts).values({ companyId: f.company.id, issueId: f.issue.id,
        revision: 1, schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
        completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
        contractJson: { revision: "test", criteria: [] }, canonicalSha256: randomUUID(),
        createdByActorType: "system", createdByActorId: "test" }).returning();
      await db.update(heartbeatRuns).set({ completionContractId: contract.id,
        startedAt: new Date(f.assignment.createdAt.getTime() - 1) }).where(eq(heartbeatRuns.id, f.runId));
      const [result] = await db.insert(nativeRunResults).values({ companyId: f.company.id, issueId: f.issue.id,
        runId: f.runId, turnId: f.ref.turnId, completionContractId: contract.id, schemaStatus: "accepted",
        serverFingerprint: randomUUID(), canonicalSha256: randomUUID(), resultJson: { result: completionReport } }).returning();
      await db.update(nativeRunFinalizations).set({ phase: "committed", resultId: result.id }).where(eq(nativeRunFinalizations.runId, f.runId));
      await db.update(heartbeatRuns).set({ status: scenario === "failed" ? "failed" : "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(eq(issues.id, f.issue.id));
      if (scenario === "edited") await db.update(issueComments).set({ body: "Use the further revised specification." }).where(eq(issueComments.id, comment.id));
      // Preserve queued successors for inspection without contacting a provider.
      await db.update(bindings).set({ receiverContactAt: new Date(Date.now() - 120_000) }).where(eq(bindings.id, f.binding.id));
      const idempotencyKey = `${chat ? "conversation-comment" : "test-released-muse-correction"}:${comment.id}`;
      const enqueue = () => heartbeat.wakeup(f.agent.id, { source: chat ? "on_demand" : "automation",
        triggerDetail: chat ? "manual" : "system", reason: "issue_commented", idempotencyKey,
        allowRunCoalescing: scenario === "independent" ? false : undefined,
        requestedByActorType: "user", requestedByActorId: f.operatorId, payload: { issueId: f.issue.id, commentId: comment.id },
        contextSnapshot: { source: "issue.comment", issueId: f.issue.id, wakeCommentId: comment.id } });
      const admitted = await enqueue();
      const wakes = () => db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id),
        eq(agentWakeupRequests.idempotencyKey, idempotencyKey)));
      if (scenario === "exact" || scenario === "chat" || scenario === "after reset") {
        expect(admitted?.id).toBe(f.runId);
        expect((await enqueue())?.id).toBe(f.runId);
        expect(await wakes()).toMatchObject([{ status: "coalesced", runId: f.runId }]);
        expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id)))
          .toEqual([{ id: f.runId }]);
      } else {
        expect(admitted).toMatchObject({ status: "queued" });
        expect(admitted?.id).not.toBe(f.runId);
        expect(await wakes()).toMatchObject([{ status: "queued", runId: admitted?.id }]);
      }
    } finally { await f.detach(); }
  });

  it("keeps v11 correction wakes recoverable after a lost history response until exact ingestion is acknowledged", async () => {
    const setup = await oauthFixture(true);
    const f = await active(setup);
    try {
      const bearer = "Bearer " + setup.tokens!.access_token;
      const app = transport();
      expect((await request(app).post("/api/muse/v1/queries").set("Authorization", bearer)
        .send({ version: 1, query: "identify", clientVersion: "11" })).status).toBe(200);
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const [first, second] = await db.insert(issueComments).values(["Use the new input.", "Include verification."].map(body => ({
        companyId: f.company.id, issueId: f.issue.id, authorType: "user" as const, authorUserId: f.operatorId, body,
        createdAt: new Date(Date.now() + 1000),
      }))).returning();
      for (const comment of [first, second]) {
        await db.transaction(tx => publishActiveMuseComment(tx as unknown as typeof db, {
          companyId: f.company.id, agentId: f.agent.id, bindingId: f.binding.id, runId: f.runId,
          issueId: f.issue.id, commentId: comment.id,
        }));
      }
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id,
        source: "issue_comment", reason: "issue_commented", status: "deferred_issue_execution",
        payload: { issueId: f.issue.id, museAssignmentFollowUp: f.assignment.id,
          _paperclipWakeContext: { wakeCommentIds: [first.id, second.id] } } }).returning();
      const historyRequestId = randomUUID();
      const returned = [first, second].map(({ id, body, updatedAt }) => ({ id, body, updatedAt: updatedAt.toISOString() }));
      const outcome = { status: "completed", result: { comments: returned }, isError: false };
      await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: historyRequestId, digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome });
      const history = { version: 1, query: "operation.receipt", assignmentId: f.assignment.id, requestId: historyRequestId } as const;
      // Simulate a lost response after the server returned the history receipt.
      expect(await f.broker.inspect(f.subject, history)).toEqual(outcome);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id))).toEqual([wake]);
      await expect(assertMuseReportFeedbackRead(db, f.assignment)).rejects.toThrow("muse_feedback_required");
      expect(await f.broker.inspect(f.subject, history)).toEqual(outcome);
      const changed = new Date(second.updatedAt.getTime() + 1000);
      await db.update(issueComments).set({ body: "Use another verification step.", updatedAt: changed }).where(eq(issueComments.id, second.id));
      const references = returned.map(({ id, updatedAt }) => ({ commentId: id, commentUpdatedAt: updatedAt }));
      const consume = { version: 1, command: "feedback.consume", assignmentId: f.assignment.id,
        requestId: randomUUID(), historyRequestId, continuationPersisted: true, comments: references };
      const acknowledge = (body: typeof consume) => request(app).post("/api/muse/v1/commands").set("Authorization", bearer).send(body);
      const ack = await acknowledge(consume);
      expect(ack.status).toBe(200);
      expect(ack.body).toMatchObject({ status: "consumed", comments: [references[0]] });
      const [partial] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
      expect(partial).toMatchObject({ status: "deferred_issue_execution", runId: null,
        payload: { _paperclipWakeContext: { wakeCommentIds: [second.id] } } });
      expect((await acknowledge(consume)).body).toEqual(ack.body);
      expect((await acknowledge({ ...consume, comments: [references[1]] })).status).toBe(409);
      await expect(assertMuseReportFeedbackRead(db, f.assignment)).rejects.toThrow("muse_feedback_required");
      await setup.oauth.revokeConnection(f.binding.grantId!, f.operatorId);
      expect((await acknowledge(consume)).status).toBe(401);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id))).toEqual([partial]);
    } finally { await f.detach(); }
  });

  it("batches v11 correction wake consumption while preserving unread corrections", async () => {
    const f = await active(await oauthFixture(true));
    const url = externalDatabaseUrl ?? temporary!.connectionString;
    const client = createDb(url);
    const meter = meterDatabaseStatements(client, url);
    try {
      await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const [read, firstUnread, secondUnread] = await db.insert(issueComments).values([
        "Use the revised requirement.", "Record the measurements.", "Include a link to the results.",
      ].map((body, index) => ({ companyId: f.company.id, issueId: f.issue.id, authorType: "user" as const,
        authorUserId: f.operatorId, body, createdAt: new Date(f.assignment.createdAt.getTime() + index + 1) }))).returning();
      const historyRequestId = randomUUID();
      const revision = read.updatedAt.toISOString();
      await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: historyRequestId, digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome: { status: "completed", result: { comments: [{ id: read.id, body: read.body, updatedAt: revision }] } } });

      const wakePayload = (assignmentId: string, commentIds: string[], sequence: number) => {
        const commentId = commentIds.at(-1);
        return { issueId: f.issue.id, museAssignmentFollowUp: assignmentId, commentId, sequence,
          _paperclipWakeContext: { wakeCommentIds: commentIds, wakeCommentId: commentId, commentId, source: "issue.comment" } };
      };
      const fullyConsumed = Array.from({ length: 6 }, (_, index) => wakePayload(f.assignment.id, [read.id], index));
      const unreadIds = [[firstUnread.id], [secondUnread.id], [firstUnread.id, secondUnread.id]];
      const partiallyConsumed = Array.from({ length: 6 }, (_, index) =>
        wakePayload(f.assignment.id, [...unreadIds[index % unreadIds.length], read.id], index + 6));
      const untouched = [wakePayload(f.assignment.id, [firstUnread.id], 12), wakePayload(randomUUID(), [read.id], 13)];
      const wakes = await db.insert(agentWakeupRequests).values([...fullyConsumed, ...partiallyConsumed, ...untouched].map(payload => ({
        companyId: f.company.id, agentId: f.agent.id, source: "issue_comment", reason: "issue_commented",
        status: "deferred_issue_execution", updatedAt: new Date(0), payload,
      }))).returning();
      const broker = museRunnerBroker(client, { publicOrigin: oauthOrigin });
      const comments = [{ commentId: read.id, commentUpdatedAt: revision }];
      const consume = { version: 1, command: "feedback.consume", assignmentId: f.assignment.id, requestId: randomUUID(),
        historyRequestId, continuationPersisted: true, comments } as const;
      meter.startLog();
      const outcome = await broker.act(f.subject, consume);
      const statements = meter.stopLog();
      const wakeUpdates = statements.filter(({ sql }) => /\bupdate\s+(?:"[^".]+"\.)?"?agent_wakeup_requests"?\s/i.test(sql));
      const wakeLock = statements.find(({ sql }) => /from\s+"agent_wakeup_requests".*museAssignmentFollowUp.*for update/is.test(sql));
      expect(outcome).toEqual({ status: "consumed", comments, superseded: [] });

      const persisted = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.company.id), eq(agentWakeupRequests.agentId, f.agent.id)));
      const byId = new Map(persisted.map(wake => [wake.id, wake]));
      expect(persisted).toHaveLength(wakes.length);
      for (const [index, wake] of wakes.entries()) {
        const saved = byId.get(wake.id)!;
        if (index < fullyConsumed.length) {
          expect(saved).toEqual({ ...wake, status: "coalesced", runId: f.runId, finishedAt: saved.updatedAt, updatedAt: expect.any(Date) });
          expect(saved.updatedAt.getTime()).toBeGreaterThan(wake.updatedAt.getTime());
        } else if (index < fullyConsumed.length + partiallyConsumed.length) {
          const remaining = unreadIds[(index - fullyConsumed.length) % unreadIds.length];
          expect(saved).toEqual({ ...wake, payload: wakePayload(f.assignment.id, remaining, index), updatedAt: expect.any(Date) });
          expect(saved.updatedAt.getTime()).toBeGreaterThan(wake.updatedAt.getTime());
        } else {
          expect(saved).toEqual(wake);
        }
      }
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.company.id)))
        .toEqual([{ id: f.runId }]);
      expect(wakeUpdates).toHaveLength(1);
      expect(wakeUpdates[0].parameters).toBeLessThanOrEqual(5);
      expect(wakeLock?.rows).toBe(fullyConsumed.length + partiallyConsumed.length);
      meter.startLog();
      expect(await broker.act(f.subject, consume)).toEqual(outcome);
      expect(meter.stopLog().some(({ sql }) => /\bupdate\s+"?agent_wakeup_requests"?\s/i.test(sql))).toBe(false);
    } finally {
      meter.uninstall();
      await f.detach();
      await client.$client.end({ timeout: 2 });
    }
  });

  it.each([
    { clientVersion: MUSE_CLIENT_VERSION, recoverReservation: false },
    { clientVersion: MUSE_CLIENT_VERSION, recoverReservation: true },
    { clientVersion: MUSE_TASK_ACCESS_CLIENT_VERSION, recoverReservation: true },
  ])("handles a late correction for client $clientVersion after reservation: $recoverReservation", async ({ clientVersion, recoverReservation }) => {
    const f = await active(await oauthFixture(true));
    let detachRecovery: (() => Promise<void>) | undefined;
    try {
      await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const before = await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: 0 });
      const empty = await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: Number(before.nextCursor) });
      expect(empty.items).toEqual([]);
      await f.detach();
      const requestId = randomUUID();
      const input = { name: "paperclip_finish", arguments: { summary: "The old report." } };
      const digest = externalOperationDigest("tool", input);
      if (recoverReservation) await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id, requestId, digest,
        command: { requestId, bindingId: f.binding.id, bindingGeneration: f.binding.generation,
          runId: f.runId, normalizedSessionId: f.ref.normalizedSessionId, turnId: f.ref.turnId,
          assignmentRevision: f.ref.assignmentRevision, action: "tool", input, digest } });
      const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
        authorType: "user", authorUserId: f.operatorId, body: "Use the newer requirement." }).returning();
      await db.transaction(tx => publishActiveMuseComment(tx as unknown as typeof db, {
        companyId: f.company.id, agentId: f.agent.id, bindingId: f.binding.id, runId: f.runId,
        issueId: f.issue.id, commentId: comment.id,
      }));
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id,
        source: "issue_comment", reason: "issue_commented", status: "deferred_issue_execution",
        payload: { issueId: f.issue.id, museAssignmentFollowUp: f.assignment.id,
          _paperclipWakeContext: { wakeCommentIds: [comment.id] } } }).returning();
      const completionReport = { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: input.arguments.summary };
      const send = vi.fn(async (command: ExternalProviderOperation) => {
        const outcome = command.action === "tool"
          ? { status: "completed", isError: false, result: { completionReport } }
          : { status: "completed" };
        if (command.action === "tool") await assertMuseReportFeedbackRead(db, f.assignment);
        await f.port.settle({ sourceEventId: "settle_" + command.requestId, payload: { binding: f.ref, requestId: command.requestId, outcome } });
      });
      detachRecovery = await f.port.attach(send, undefined, true);
      const strict = clientVersion === MUSE_TASK_ACCESS_CLIENT_VERSION;
      if (recoverReservation) await vi.waitFor(async () => {
        const [operation] = await db.select().from(operations).where(eq(operations.requestId, requestId));
        expect(operation.status).toBe(strict ? "rejected" : "settled");
      }, { interval: 10, timeout: 750 });
      else await f.broker.act(f.subject, { version: 1, command: "tool", assignmentId: f.assignment.id, requestId, ...input });
      const reportReceipt = await f.broker.inspect(f.subject, { version: 1, query: "operation.receipt", assignmentId: f.assignment.id, requestId });
      if (strict) {
        expect(reportReceipt).toMatchObject({ status: "rejected", code: "muse_feedback_required", comments: [
          { commentId: comment.id, commentUpdatedAt: comment.updatedAt.toISOString() },
        ] });
        expect(send).not.toHaveBeenCalled();
      } else {
        expect(reportReceipt).toMatchObject({ status: "completed", isError: false, result: { completionReport } });
        const finishRequestId = randomUUID();
        const finishReceipt = await f.broker.act(f.subject, { version: 1, command: "finish",
          assignmentId: f.assignment.id, requestId: finishRequestId, result: completionReport });
        expect(finishReceipt).toMatchObject({ status: "completed" });
        expect(send.mock.calls.map(([command]) => [command.action, command.requestId]))
          .toEqual([["tool", requestId], ["finish", finishRequestId]]);
        execFileSync("python3", [
          fileURLToPath(new URL("./fixtures/muse-client-contract.py", import.meta.url)),
          fileURLToPath(new URL("../services/scripts/v10/client.py", import.meta.url)),
          "--legacy-late-correction",
        ], { input: JSON.stringify({ arguments: input.arguments, reportReceipt, finishReceipt }), stdio: ["pipe", "pipe", "pipe"] });
        const [assignment] = await db.select().from(assignments).where(eq(assignments.id, f.assignment.id));
        expect(assignment.status).toBe("settled");
      }
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id))).toEqual([wake]);
    } finally { await detachRecovery?.(); await f.detach(); }
  }, 10_000);

  it("limits active Muse feedback and history consumption to current owner messages after /new", async () => {
    const setup = await oauthFixture(true);
    const f = await active(setup, undefined, async (runId, issueId) => { await chatAfterReset(setup, runId, issueId); });
    try {
      await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: "11" });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const companyId = f.company.id, issueId = f.issue.id;
      const [other] = await db.insert(issues).values({ companyId, title: "Separate task" }).returning();
      const row = { companyId, issueId, authorType: "user" as const, authorUserId: f.operatorId, body: "Amend the plan" };
      const [current, ...excluded] = await db.insert(issueComments).values([
        row, { ...row, conversationSessionGeneration: 0 }, { ...row, authorUserId: randomUUID() },
        { ...row, issueId: other.id }, { ...row, createdByRunId: f.runId }, { ...row, derivedAuthorAgentId: f.agent.id },
        { ...row, metadata: { version: 1, sourceChannel: "slack", sections: [] } },
      ]).returning();
      const [pendingReset] = await db.insert(issueComments).values({ ...row, body: " /new " }).returning();
      const [nextTopic] = await db.insert(issueComments).values({ ...row, body: "Keep this for the next topic." }).returning();
      excluded.push(pendingReset, nextTopic);
      const publish = (commentId: string) => db.transaction(tx => publishActiveMuseComment(tx as unknown as typeof db, {
        companyId, issueId, agentId: f.agent.id, bindingId: f.binding.id, runId: f.runId, commentId,
      }));
      expect(await publish(current.id)).toMatchObject({ assignmentId: f.assignment.id, consumed: false });
      for (const comment of excluded) expect.soft(await publish(comment.id)).toBe(false);
      const historyRequestId = randomUUID();
      const comments = [current, ...excluded].map(({ id, body, updatedAt }) => ({ id, body, updatedAt: updatedAt.toISOString() }));
      await db.insert(operations).values({ companyId, assignmentId: f.assignment.id, requestId: historyRequestId,
        digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome: { status: "completed", result: { comments } } });
      const consume = { version: 1, command: "feedback.consume", assignmentId: f.assignment.id, requestId: randomUUID(),
        historyRequestId, continuationPersisted: true,
        comments: comments.map(c => ({ commentId: c.id, commentUpdatedAt: c.updatedAt })) } as const;
      const app = transport();
      const acknowledge = () => request(app).post("/api/muse/v1/commands").set("Authorization", "Bearer " + setup.tokens!.access_token);
      await acknowledge().send({ ...consume, continuationPersisted: undefined }).expect(400);
      expect(await unreadMuseFeedback(db, f.assignment)).toEqual([consume.comments[0]]);
      const receipt = await acknowledge().send(consume).expect(200);
      expect(receipt.body).toEqual({ status: "consumed", comments: [consume.comments[0]], superseded: [] });
      expect(await f.broker.act(f.subject, consume)).toEqual(receipt.body);
      expect(await publish(current.id)).toMatchObject({ consumed: true });
      const items = await db.select().from(mailbox).where(and(eq(mailbox.assignmentId, f.assignment.id), eq(mailbox.kind, "follow_up")));
      expect(items.map(item => item.references.commentId)).toEqual([current.id]);
      await db.insert(mailbox).values({ companyId, bindingId: f.binding.id, bindingGeneration: f.binding.generation,
        assignmentId: f.assignment.id, kind: "follow_up", sourceEventId: `muse-follow-up:${f.assignment.id}:${pendingReset.id}`,
        references: { assignmentId: f.assignment.id, commentId: pendingReset.id } });
      await expect(assertMuseReportFeedbackRead(db, f.assignment)).resolves.toBeUndefined();
      await db.update(issueComments).set({ body: "Amend the plan again" }).where(eq(issueComments.id, current.id));
      expect(await unreadMuseFeedback(db, f.assignment)).toEqual([consume.comments[0]]);
      await expect(assertMuseReportFeedbackRead(db, f.assignment)).rejects.toThrow("muse_feedback_required");
    } finally { await f.detach(); }
  });

  it.each([false, true])("links only current owner corrections queued before a Muse offer after /new (messages predate run: %s)", async beforeRun => {
    const setup = await oauthFixture(true);
    const companyId = setup.company.id;
    const [other] = await db.insert(issues).values({ companyId, title: "Other task" }).returning();
    const expected: string[] = [];
    const f = await active(setup, undefined, async (runId, issueId) => {
      const { earlier, marker, first, write } = await chatAfterReset(setup, runId, issueId);
      const current = await write("Correct the new request");
      const [saved] = await db.select().from(issueComments).where(eq(issueComments.id, current.id));
      expect(saved.conversationSessionGeneration).toBeNull();
      const message = { companyId, issueId, authorType: "user" as const, authorUserId: setup.operatorId, body: "Follow-up" };
      const [explicit, staleWake, ...excluded] = await db.insert(issueComments).values([
        { ...message, conversationSessionGeneration: 1 }, message, { ...message, conversationSessionGeneration: 0 },
        { ...message, authorUserId: randomUUID() }, { ...message, issueId: other.id },
        { ...message, createdByRunId: runId },
      ]).returning();
      expected.push(current.id, explicit.id);
      const reset = await write(" /new ");
      const nextTopic = await write("Only after the pending reset");
      if (beforeRun) await db.update(heartbeatRuns).set({ createdAt: sql`clock_timestamp()` }).where(eq(heartbeatRuns.id, runId));
      const candidates = [earlier, marker, first, current, explicit, staleWake, ...excluded, reset, nextTopic];
      await db.insert(agentWakeupRequests).values(candidates.map(({ id }) => ({
        companyId, agentId: setup.agent.id, source: "on_demand" as const, triggerDetail: "manual" as const,
        reason: "issue_execution_deferred", status: "deferred_issue_execution" as const, requestedByActorType: "user" as const,
        requestedByActorId: setup.operatorId, idempotencyKey: `conversation-comment:${id}`,
        payload: { issueId, commentId: id, [MUSE_CHAT_FOLLOW_UP_RUN_KEY]: runId,
          _paperclipWakeContext: { source: "issue.comment", issueId, wakeCommentId: id, wakeCommentIds: [id],
            conversationSessionGeneration: id === staleWake.id ? 0 : undefined } },
      })));
    });
    try {
      const feedback = await unreadMuseFeedback(db, f.assignment);
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id));
      expect(feedback.map(row => row.commentId)).toEqual(expected);
      expect(wakes.filter(w => w.payload?.museAssignmentFollowUp === f.assignment.id)
        .map(w => w.payload?.commentId).sort()).toEqual([...expected].sort());
      expect(wakes.every(w => w.status === "deferred_issue_execution")).toBe(true);
    } finally { await f.detach(); }
  });

  it("links a correction queued before an offer and coalesces it once across history receipt replay", async () => {
    const setup = await oauthFixture(true);
    let correctionId = "", wakeId = "";
    const f = await active(setup, undefined, async (runId, issueId) => {
      await chatAfterReset(setup, runId, issueId);
      const [comment] = await db.insert(issueComments).values({ companyId: setup.company.id, issueId,
        authorType: "user", authorUserId: setup.operatorId, body: "Use the additional pre-offer correction.",
        conversationSessionGeneration: 1 }).returning();
      correctionId = comment.id;
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: setup.company.id, agentId: setup.agent.id,
        source: "on_demand", triggerDetail: "manual", reason: "issue_execution_deferred", status: "deferred_issue_execution",
        requestedByActorType: "user", requestedByActorId: setup.operatorId, idempotencyKey: `conversation-comment:${comment.id}`,
        payload: { issueId, [MUSE_CHAT_FOLLOW_UP_RUN_KEY]: runId, _paperclipWakeContext: { wakeCommentIds: [comment.id] } } }).returning();
      wakeId = wake.id;
    });
    try {
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
      expect(wake.payload).toMatchObject({ museAssignmentFollowUp: f.assignment.id });
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const [comment] = await db.select().from(issueComments).where(eq(issueComments.id, correctionId));
      const requestId = randomUUID();
      const outcome = { status: "completed", result: { comments: [{ id: comment.id, body: comment.body,
        updatedAt: comment.updatedAt.toISOString() }] } };
      await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId, digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } }, status: "settled", outcome });
      const query = { version: 1, query: "operation.receipt", assignmentId: f.assignment.id, requestId } as const;
      expect(await f.broker.inspect(f.subject, query)).toEqual(outcome);
      const [coalesced] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
      expect(coalesced).toMatchObject({ status: "coalesced", runId: f.runId });
      await f.broker.act(f.subject, { version: 1, command: "finish", assignmentId: f.assignment.id,
        requestId: randomUUID(), result: {} });
      expect(await f.broker.inspect(f.subject, query)).toEqual(outcome);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId))).toEqual([coalesced]);
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, f.issue.id)))
        .toEqual([{ id: f.runId }]);
    } finally { await f.detach(); }
  });

  it("delivers corrections before and after acceptance and rejects a stale report with either unread", async () => {
    const f = await active(await oauthFixture(true));
    try {
      await f.broker.inspect(f.subject, { version: 1, query: "identify", clientVersion: MUSE_TASK_ACCESS_CLIENT_VERSION });
      const publish = async (body: string) => {
        const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
          authorType: "user", authorUserId: f.operatorId, body, createdAt: new Date() }).returning();
        const linked = await db.transaction(tx => publishActiveMuseComment(tx as unknown as typeof db, {
          companyId: f.company.id, agentId: f.agent.id, bindingId: f.binding.id, runId: f.runId,
          issueId: f.issue.id, commentId: comment.id,
        }));
        expect(linked).toEqual({ assignmentId: f.assignment.id, consumed: false });
        return comment;
      };
      const first = await publish("Use the corrected input A.");
      await f.broker.act(f.subject, { version: 1, command: "accept", assignmentId: f.assignment.id, requestId: randomUUID() });
      const second = await publish("Use the corrected input B too.");
      const page = await f.broker.inspect(f.subject, { version: 1, query: "mailbox", after: 0 });
      expect(page).toMatchObject({ items: expect.arrayContaining([first, second].map(comment => expect.objectContaining({
        kind: "follow_up", references: expect.objectContaining({ commentId: comment.id, commentUpdatedAt: comment.updatedAt.toISOString() }),
      }))) });
      const report = { version: 1, command: "tool", assignmentId: f.assignment.id, requestId: randomUUID(),
        name: "paperclip_finish", arguments: { summary: "Used inputs A and B." } } as const;
      await expect(f.broker.act(f.subject, report)).rejects.toMatchObject({ status: 409,
        details: { code: "muse_feedback_required" } });
      await expect(assertMuseReportFeedbackRead(db, f.assignment)).rejects.toThrow("muse_feedback_required");
      const authority = new PaperclipRunnerToolAuthority(db, { companyId: f.company.id, agentId: f.agent.id,
        runId: f.runId, issueId: f.issue.id, museRuntime: true, externalAuthorizingUserId: f.operatorId });
      const history = await authority.execute({ tool: "get_task_history", callId: randomUUID(),
        arguments: { limit: 1, commentIds: [first.id, second.id] } }) as { comments: unknown[] };
      const expected = [first, second].map(comment => ({ id: comment.id, body: comment.body, updatedAt: comment.updatedAt.toISOString() }));
      expect(history).toMatchObject({ comments: expect.arrayContaining(expected.map(comment => expect.objectContaining(comment))) });
      expect(history.comments).toHaveLength(2);
      const [receipt] = await db.insert(operations).values({ companyId: f.company.id, assignmentId: f.assignment.id,
        requestId: randomUUID(), digest: "history-receipt", command: { action: "tool", input: { name: "get_task_history" } },
        status: "settled", outcome: { status: "completed", result: { comments: expected } } }).returning();
      expect(await f.broker.act(f.subject, { version: 1, command: "feedback.consume", assignmentId: f.assignment.id,
        requestId: randomUUID(), historyRequestId: receipt.requestId, continuationPersisted: true,
        comments: expected.map(comment => ({ commentId: comment.id, commentUpdatedAt: comment.updatedAt })),
      })).toMatchObject({ status: "consumed" });
      await expect(assertMuseReportFeedbackRead(db, f.assignment)).resolves.toBeUndefined();
      await expect(f.broker.act(f.subject, report)).resolves.toMatchObject({ status: "completed" });
      expect(f.sent.filter(command => command.input.name === "paperclip_finish")).toHaveLength(1);
    } finally { await f.detach(); }
  });

});
