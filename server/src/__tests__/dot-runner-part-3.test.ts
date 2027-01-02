import { context, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications, installDatabaseWorkSignals, receiveDatabaseWorkNotification,
  reconcileDatabaseWorkNotifications, subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { environmentTaskErrorCodeData, JsonRpcCallError, PluginEnvironmentTaskError } from "@paperclipai/plugin-sdk";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { executionProjectionsForRuns } from "../services/execution-projection.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { createGrokRoutineDispatcher } from "../services/grok-bot/dispatcher.js";
import { grokRoutineService } from "../services/grok-bot/routine.js";
import { readGrokOutboxCarryover } from "../services/grok-bot/outbox.js";
import { assertNoExternalOverlap, withExternalAdmissionGuard } from "../modules/external-agents/admission.js";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createPublicMcpTransfers } from "../services/public-mcp/file-transfers.js";
import { issueService } from "../services/issues.js";
import { documentService } from "../services/documents.js";
import { issueRoutes } from "../routes/issues.js";
import { dotRunnerRoutes } from "../routes/dot-runner.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { coordinationRoutes } from "../routes/coordination.js";
import { registerAssignedMcpGateway } from "../services/native-runtime/assigned-mcp-tools.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { publicMcpIngressRoutes } from "../routes/public-mcp.js";
import { createPublicMcpExecutor } from "../services/public-mcp/capabilities.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import express from "express";
import request from "supertest";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { assets, authUsers, budgetPolicies, costEvents, grokBotRoutines, grokBotDispatches, agents, companies, companyMemberships, principalPermissionGrants, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, heartbeatRuns, mcpOauthGrants, mcpOauthTokens, issueAttachments, activityLog, agentWakeupRequests, issueComments, issueRecoveryActions, issueTreeHolds, issues, nativeRunResults, nativeRunFinalizations, completionContracts, mcpEventDeliveries, mcpEventSubscriptions, workAssessments, statusDecisions, issueThreadInteractions } from "@paperclipai/db";
import { ISSUE_REFERENCE_IDENTIFIER_RE } from "@paperclipai/shared";
import { createPublicMcpOAuth, DEVICE_GRANT } from "../services/public-mcp/oauth.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import { idleMcpHistoryChecks } from "../services/public-mcp/idle-history-proof.js";
import { readIdleMcpEventSchedule, waitingForDotPickup } from "../services/public-mcp/idle-event-schedule.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "../services/dot-runner-broker.js";
import { grokIntakeOfferSignals } from "../modules/external-agents/grok-intake-offer-wait.js";
import { findIntakeTask } from "../modules/external-agents/dot-work-receipts.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { lockDuetReset, queuedDuetResets } from "../modules/external-agents/duet-reset.js";
import { pickUpDuetRun } from "../modules/external-agents/duet-pickup.js";
import { resolveLocalRuntimeApiUrl } from "../runtime-api.js";
import { explicitlyRequestsFileOutput } from "../services/native-runtime/native-deliverable-feedback.js";
import { deliverConversationComments } from "../services/agent-conversations.js";
import { executionRecoveryWait } from "../services/deferred-execution-wait.js";
import { resolveHeartbeatNativeRuntimeMode, resolveNativeRuntimeMode } from "../services/native-runtime/runtime-mode.js";
import { heartbeatService } from "../services/heartbeat.js";
import { requestedRunCancellation } from "../services/run-cancellation.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { currentNativeControllerIdentity } from "../services/native-runtime/native-restart-recovery.js";
import { setNativeExecutionActive } from "../services/native-runtime/native-active-runs.js";
import { consumeDotHistoryReceipt, publishActiveDotComment } from "../services/dot-assignment-follow-up.js";
import { dotReplyAcceptanceId, dotShortReply } from "../modules/external-agents/dot-short-reply.js";
import { CONNECTED_RECEIPT_WAIT_MS } from "../modules/external-agents/native-broker.js";
import { createPostgresWakeQueueAdapter } from "../modules/wake-queue/adapters/postgres.js";
import { createReleaseIssueExecution } from "../modules/wake-queue/application/use-cases.js";
import { classifyAdapterFailureForRecovery, classifyContinuationFailure } from "../services/recovery/service.js";
import { continuesAutomatically } from "../services/continuation-cause.js";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { meterDatabaseStatements, type MeteredStatement } from "./helpers/database-statement-meter.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";
import { boardChat, captureAgentCalls, db, externalUrl, fixture, gateway, grokTestClient, holdGrokOperation as holdDotRunnerOperation, offeredWork, root, startExternalChatAssignment, startGrokChatAssignment, startRunnerTestServer, temporary, uploadGrantUrl, useDotRunnerHarness } from "./helpers/dot-runner-harness.js";


describe("durable Dot Runner integration (part 3)", () => {
  useDotRunnerHarness("paperclip-dot-runner-p3-");

  it("resets a Duet board chat once without pickup and keeps the next message queued", async () => {
    const f = await fixture({ provider: "claude_duet" });
    const heartbeat = heartbeatService(f.db);
    const service = issueService(f.db);
    try {
      const chat = await service.create(f.company.id, {
        title: "Personal chat", assigneeAgentId: f.agent.id, conversationAgentId: f.agent.id,
        conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
      });
      const { send } = boardChat(f, chat.id);
      const key = randomUUID();
      const command = await send("/new", key);
      expect(await service.getById(chat.id)).toMatchObject({
        conversationSessionGeneration: 1, conversationBoundaryCommentId: command.body.id,
      });
      const next = await send("What is ten plus one?", randomUUID(), {
        duetResetBindingId: f.snapshot.bindingId, conversationReset: true,
      });
      expect((await send("/new", key)).body.id).toBe(command.body.id);
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id));
      expect(await service.getById(chat.id)).toMatchObject({
        conversationSessionGeneration: 1, conversationBoundaryCommentId: command.body.id,
      });
      expect(runs).toHaveLength(2);
      expect(await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityId, chat.id), eq(activityLog.action, "issue.conversation_session_started"),
      ))).toHaveLength(1);
      expect(runs.find(run => run.contextSnapshot?.wakeCommentId === command.body.id)).toMatchObject({
        status: "succeeded", resultJson: { conversationReset: true },
      });
      const work = runs.find(run => run.contextSnapshot?.wakeCommentId === next.body.id);
      expect(work).toMatchObject({ status: "queued", startedAt: null });
      const inbox = await grokTestClient(f)("paperclip_duet_inbox", {});
      expect(inbox.pendingPickup).toMatchObject({ runId: work!.id });
      expect(inbox.items).toEqual([]);
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.agentId, f.agent.id))).toEqual([]);
    } finally {
      await f.events.stop();
    }
  }, 30_000);

  it.each(["mcp_oauth", "board_key"] as const)("does not authorize a local Duet reset from %s", async source => {
    const f = await fixture({ provider: "claude_duet" });
    const service = issueService(f.db);
    try {
      const chat = await service.create(f.company.id, {
        title: "Personal chat", assigneeAgentId: f.agent.id, conversationAgentId: f.agent.id,
        conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
      });
      const command = await boardChat(f, chat.id, source).send("/new");
      expect(command.body.metadata?.duetReset).toBeUndefined();
      expect((await service.getById(chat.id))?.conversationSessionGeneration).toBe(0);
    } finally { await f.events.stop(); }
  }, 30_000);

  it("does not reset a Duet chat when a collected question is edited into /new", async () => {
    const f = await fixture({ provider: "claude_duet" });
    const service = issueService(db);
    const heartbeat = heartbeatService(db);
    const companyId = f.company.id;
    const agentId = f.agent.id;
    try {
      const chat = await service.create(companyId, {
        title: "Personal chat", assigneeAgentId: agentId, conversationAgentId: agentId,
        conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
      });
      const [busy] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "running", startedAt: new Date(),
      }).returning();
      const { send, edit } = boardChat(f, chat.id);
      const question = await send("What is six plus two?");
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chat.id));
      expect(await pickUpDuetRun(db, f.principal, run!.id)).toMatchObject({ newlyCollected: true });
      await edit(question.body.id, "/new");
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy!.id));
      await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
      await heartbeat.drainActiveRunExecutions();
      expect((await service.getById(chat.id))?.conversationSessionGeneration).toBe(0);
      expect(await heartbeat.getRun(run!.id)).toMatchObject({ status: "cancelled", startedAt: null });
    } finally { await f.events.stop(); }
  }, 30_000);

  it.each(["idle", "busy"] as const)(
    "denies stale Duet reset pickup on a new binding and keeps the next message collectible while %s", async state => {
      const f = await fixture({ provider: "claude_duet" });
      const { broker, oauth, client, userId } = f;
      const service = issueService(db);
      const companyId = f.company.id;
      const agentId = f.agent.id;
      try {
        const chat = await service.create(companyId, {
          title: "Personal chat", assigneeAgentId: agentId, conversationAgentId: agentId,
          conversationUserId: userId, createdByUserId: userId, conversationState: "waiting", status: "in_review",
        });
        const { send } = boardChat(f, chat.id);
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
        const command = await send("/new");
        expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toEqual([]);
        await broker.revoke(companyId, agentId, userId, undefined, f.snapshot.bindingId, "claude_duet");
        await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
        const pairing = await broker.createPairing({ companyId, agentId, operatorId: userId, provider: "claude_duet" });
        const verifier = randomBytes(32).toString("base64url");
        const grant = { client_id: client.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", resource: oauth.config.resource };
        const requestId = (await oauth.authorize({ ...grant, response_type: "code", scope: "paperclip:agent offline_access",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })).split("/").at(-1)!;
        const consent = await oauth.consentDotPairing(requestId, pairing.pairingCode);
        const tokens = await oauth.token({ ...grant, grant_type: "authorization_code",
          code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: verifier });
        const principal = await oauth.authenticate(tokens.access_token);
        await createDotRunnerMcpTools(db).callTool(principal, "paperclip_duet_connect", { companyId, agentId });
        await broker.snapshot(companyId, agentId, pairing.bindingId, "claude_duet");
        const heartbeat = heartbeatService(db);
        const [busy] = state === "busy" ? await db.insert(heartbeatRuns).values({
          companyId, agentId, invocationSource: "assignment", status: "running", startedAt: new Date(),
        }).returning() : [];
        await deliverConversationComments(db, chat, heartbeat.wakeup);
        const [reset] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chat.id));
        expect(reset).toMatchObject({
          status: busy ? "queued" : "cancelled", startedAt: null, contextSnapshot: { wakeCommentId: command.body.id },
        });
        const inbox = () => broker.mailbox(principal, 0);
        expect(await inbox()).toMatchObject({ pendingPickup: null });
        await expect(broker.collectDuetWork(principal, reset!.id)).rejects.toThrow("This run is unavailable");
        const next = await send("What is six plus two?");
        if (busy) {
          await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy.id));
          await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
        }
        await heartbeat.drainActiveRunExecutions();
        expect((await service.getById(chat.id))?.conversationSessionGeneration).toBe(0);
        expect(await heartbeat.getRun(reset!.id)).toMatchObject({ status: "cancelled", startedAt: null });
        const work = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chat.id));
        const message = work.find(row => row.contextSnapshot?.wakeCommentId === next.body.id);
        expect(message).toMatchObject({ status: "queued", startedAt: null });
        expect(await inbox()).toMatchObject({ pendingPickup: { runId: message!.id } });
        expect(await pickUpDuetRun(db, principal, message!.id)).toMatchObject({ newlyCollected: true });
      } finally { await f.events.stop(); }
    }, 30_000,
  );

  it.each(["current", "replaced", "paused later"] as const)(
    "recovers an undelivered Duet board reset with Minichat page context and a %s connection", async change => {
      const f = await fixture({ provider: "claude_duet" });
      const service = issueService(f.db);
      const heartbeat = heartbeatService(f.db);
      try {
        const chat = await service.create(f.company.id, {
          title: "Personal chat", assigneeAgentId: f.agent.id, conversationAgentId: f.agent.id,
          conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
        });
        const pause = () => db.insert(issueTreeHolds).values({ companyId: f.company.id, rootIssueId: chat.id, mode: "pause" });
        if (change !== "paused later") await pause();
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
        const command = await boardChat(f, chat.id).send("/new", randomUUID(), {
          pageContext: { kind: "record", kindLabel: "Record", entityTitle: "Sample", pageUrl: "/PAP/records", params: [] },
        });
        expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id))).toEqual([]);
        if (change === "replaced") await db.update(dotAgentBindings).set({ generation: f.snapshot.bindingGeneration + 1 })
          .where(eq(dotAgentBindings.id, f.snapshot.bindingId));
        if (change === "paused later") await pause();
        await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agent.id));
        await deliverConversationComments(f.db, chat, heartbeat.wakeup);
        const [hold] = await db.select().from(issueTreeHolds).where(eq(issueTreeHolds.rootIssueId, chat.id));
        if (change !== "current") {
          expect(hold?.status).toBe("active");
          expect((await service.getById(chat.id))?.conversationSessionGeneration).toBe(0);
          return;
        }
        expect(hold?.status).toBe("released");
        expect(await service.getById(chat.id)).toMatchObject({
          conversationSessionGeneration: 1, conversationBoundaryCommentId: command.body.id, conversationState: "waiting",
        });
        expect(await db.select().from(dotMailboxItems).where(eq(dotMailboxItems.bindingId, f.snapshot.bindingId))).toEqual([]);
        const second = await boardChat(f, chat.id).send("/new");
        expect(await service.getById(chat.id)).toMatchObject({
          conversationSessionGeneration: 2, conversationBoundaryCommentId: second.body.id, conversationState: "waiting",
        });
      } finally { await f.events.stop(); }
    }, 30_000,
  );

  const rejectedWaits = ["an unpromoted wait", "a promoted recovery action", "a different wait", "a wait for another chat"] as const;
  const promotedWaits = ["a promoted recovery wait", "a promoted recovery wait with saved fields"] as const;
  it.each(["edit", "Stop", "inherited pause", "wrong owner", "old binding", "old boundary", "unstamped", "prior turn stopped",
    ...rejectedWaits, ...promotedWaits,
    "an earlier user Stop settles", "an earlier user Stop fails", "a later user Stop fails", "an unrelated failure"] as const)(
    "rechecks a waiting Duet board reset before claim after %s", async change => {
      const f = await fixture({ provider: "claude_duet" });
      const service = issueService(f.db);
      const heartbeat = heartbeatService(f.db);
      const companyId = f.company.id;
      const agentId = f.agent.id;
      const [busy] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "running", startedAt: new Date(),
      }).returning();
      const earlierStop = change === "an earlier user Stop settles" || change === "an earlier user Stop fails";
      const failed = change === "an earlier user Stop fails" || change === "a later user Stop fails" || change === "an unrelated failure";
      const promotedWait = promotedWaits.some(value => value === change);
      const rejectWait = rejectedWaits.some(value => value === change);
      const shouldApply = earlierStop || change === "an unrelated failure" || promotedWait;
      try {
        const parent = await service.create(companyId, { title: "Parent", createdByUserId: f.userId });
        const chat = await service.create(companyId, {
          title: "Personal chat", assigneeAgentId: agentId, conversationAgentId: agentId, parentId: parent.id,
          conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
        });
        const { send, edit } = boardChat(f, chat.id);
        const command = await send("/new");
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chat.id));
        expect(run).toMatchObject({ status: "queued", startedAt: null });
        const candidates = () => queuedDuetResets(db, companyId, agentId, [run!.id]);
        expect(await candidates()).toContain(run!.id);
        expect((await executionProjectionsForRuns(db, companyId, [run!.id])).get(run!.id)?.manualPickup).toBeUndefined();
        await expect(pickUpDuetRun(db, f.principal, run!.id)).rejects.toThrow();
        if (change === "edit") {
          await edit(command.body.id, "Please do real work.");
        } else if (change === "Stop") {
          await heartbeat.cancelRun(run!.id, "Stop", { suppressImmediateRecovery: true });
        } else if (change === "inherited pause") {
          await db.insert(issueTreeHolds).values({ companyId, rootIssueId: parent.id, mode: "pause" });
        } else if (promotedWait || rejectWait) {
          const wait = {
            ...executionRecoveryWait(),
            ...(change === "a different wait" ? { reason: "agent_paused" } : {}),
            ...(change === "a promoted recovery action" ? { recoveryActionId: randomUUID() } : {}),
            ...(change === "a promoted recovery wait with saved fields" ? { recoveryActionId: null, issueId: chat.id, trigger: "pause_lifted" } : {}),
            ...(change === "a wait for another chat" ? { issueId: randomUUID() } : {}),
          };
          await db.update(agentWakeupRequests).set({
            reason: change === "an unpromoted wait" ? "issue_commented" : "issue_execution_promoted",
            payload: sql`jsonb_set(${agentWakeupRequests.payload}, '{executionWait}', ${JSON.stringify(wait)}::jsonb)`,
          }).where(eq(agentWakeupRequests.runId, run!.id));
        } else if (change === "wrong owner") {
          await db.update(agentWakeupRequests).set({ requestedByActorId: randomUUID() }).where(eq(agentWakeupRequests.runId, run!.id));
        } else if (change === "old binding") {
          await db.update(dotAgentBindings).set({ generation: f.snapshot.bindingGeneration + 1 })
            .where(eq(dotAgentBindings.id, f.snapshot.bindingId));
        } else if (change === "old boundary") {
          const boundary = await service.addComment(chat.id, "/new", { userId: f.userId }, { clientRequestId: randomUUID() });
          await db.update(issueComments).set({ conversationSessionGeneration: 1 }).where(eq(issueComments.id, boundary.id));
          await db.update(issues).set({ conversationSessionGeneration: 1, conversationBoundaryCommentId: boundary.id })
            .where(eq(issues.id, chat.id));
        } else if (change === "prior turn stopped" || earlierStop || failed) {
          const commandAt = Date.parse(command.body.createdAt);
          const cancellation = { ...requestedRunCancellation({ cancelledByUserId: f.userId }, "Stop"),
            recordedAt: new Date(commandAt + (earlierStop ? -1000 : 1000)).toISOString() };
          await db.insert(heartbeatRuns).values({
            companyId, agentId, issueId: chat.id, scopeKind: "issue", invocationSource: "on_demand",
            runtimeMode: "native", nativeIssueId: chat.id, status: failed ? "failed" : "cancelled",
            startedAt: new Date(commandAt - 2000), finishedAt: new Date(commandAt + 2000),
            resultJson: change === "an unrelated failure" ? null : change === "prior turn stopped"
              ? { executionCancellation: { state: "acknowledged" } } : { cancellation },
          });
        } else {
          await db.update(issueComments).set({ metadata: null }).where(eq(issueComments.id, command.body.id));
        }
        const superseded = rejectWait ||
          ["old binding", "old boundary", "wrong owner", "prior turn stopped", "unstamped", "a later user Stop fails"].includes(change);
        expect(await db.transaction(tx => lockDuetReset(tx as unknown as typeof db, run!, command.body.id, f.snapshot.bindingId)))
          .toBe(shouldApply ? "apply" : superseded ? "discard" : "retry");
        if (superseded) {
          expect(await f.broker.mailbox(f.principal, 0)).toMatchObject({ pendingPickup: null });
          await expect(pickUpDuetRun(db, f.principal, run!.id)).rejects.toThrow();
        }
        await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy!.id));
        await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
        if (shouldApply) {
          expect(await service.getById(chat.id)).toMatchObject({
            conversationSessionGeneration: 1, conversationBoundaryCommentId: command.body.id,
          });
          expect(await heartbeat.getRun(run!.id)).toMatchObject({ status: "succeeded", resultJson: { conversationReset: true } });
        } else {
          expect((await service.getById(chat.id))?.conversationSessionGeneration).toBe(change === "old boundary" ? 1 : 0);
          expect(await heartbeat.getRun(run!.id)).toMatchObject({ startedAt: null,
            status: change === "Stop" || superseded ? "cancelled" : "queued" });
        }
        expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.agentId, agentId))).toEqual([]);
        if (change === "edit") {
          expect((await grokTestClient(f)("paperclip_duet_inbox", {})).pendingPickup).toEqual({ runId: run!.id });
          expect(await pickUpDuetRun(db, f.principal, run!.id)).toMatchObject({ newlyCollected: true });
        }
      } finally { await f.events.stop(); }
    }, 30_000,
  );

  it.each(["before", "after"])("orders a Duet board reset with the next message sent %s the old reply", async timing => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close } =
      await startExternalChatAssignment("claude_duet", "What is two plus two?");
    const { send } = boardChat(f, issueId);
    const service = issueService(f.db);
    try {
      const command = await send("/new");
      const queued = timing === "before" ? await send("What is six plus one?") : null;
      const secondReset = queued ? await send("/new") : null;
      const last = queued ? await send("What is eight plus one?") : null;
      expect(await service.getById(issueId)).toMatchObject({
        executionRunId: assignment.runId, conversationSessionGeneration: 0, conversationBoundaryCommentId: null,
      });
      const finish = async (runId: string, assignmentId: string, input: typeof work, summary: string) => {
        const report = await call("paperclip_duet_tool", {
          assignmentId, requestId: randomUUID(), name: "paperclip_finish",
          arguments: {
            reportedWorkDisposition: "completed", summary,
            completionClaim: { contractRevision: input.completionContract.revision, objectiveSatisfied: true,
              criteria: input.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
              remainingWork: [] }, evidence: [], verification: [],
          },
        });
        expect(report.status).toBe("completed");
        await call("paperclip_duet_finish", { assignmentId, requestId: randomUUID(), result: report.result.completionReport });
        await heartbeat.waitForRunExecutionDrain(runId, { timeoutMs: 8_000 });
        await heartbeat.drainActiveRunExecutions();
      };
      await finish(assignment.runId, assignmentId, work, "Four.");
      expect(await service.getById(issueId)).toMatchObject({
        conversationSessionGeneration: 1, conversationBoundaryCommentId: command.body.id,
      });
      const next = queued ?? await send("What is six plus one?");
      const inbox = await call("paperclip_duet_inbox", {});
      expect(await heartbeat.getRun(inbox.pendingPickup.runId)).toMatchObject({
        status: "queued", startedAt: null, contextSnapshot: { wakeCommentId: next.body.id },
      });
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.agentId, f.agent.id))).toHaveLength(1);
      const runId = inbox.pendingPickup.runId;
      await call("paperclip_duet_pick_up", { runId });
      const newOffer = await vi.waitFor(async () => {
        const [row] = await f.db.select({ id: dotRunnerAssignments.id, status: dotRunnerAssignments.status })
          .from(dotRunnerAssignments).where(and(eq(dotRunnerAssignments.bindingId, f.snapshot.bindingId), eq(dotRunnerAssignments.runId, runId)));
        expect(row?.status).toBe("offered");
        return row!;
      }, { timeout: 15_000, interval: 100 });
      const offer = await call("paperclip_duet_read", { assignmentId: newOffer.id });
      expect(offer.text).toContain("What is six plus one?");
      expect(offer.text).not.toContain("What is two plus two?");
      expect(offer.text).not.toContain("Four.");
      if (secondReset && last) {
        expect(offer.text).not.toContain("What is eight plus one?");
        await call("paperclip_duet_accept", { assignmentId: newOffer.id, requestId: randomUUID() });
        await finish(runId, newOffer.id, offer, "Seven.");
        const [wake] = await db.select({ reason: agentWakeupRequests.reason, payload: agentWakeupRequests.payload })
          .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, f.company.id),
            eq(agentWakeupRequests.agentId, f.agent.id), eq(agentWakeupRequests.idempotencyKey, "conversation-comment:" + secondReset.body.id)));
        expect(wake).toMatchObject({ reason: "issue_execution_promoted", payload: { executionWait: executionRecoveryWait() } });
        expect(await service.getById(issueId)).toMatchObject({
          conversationSessionGeneration: 2, conversationBoundaryCommentId: secondReset.body.id,
        });
        const pending = await call("paperclip_duet_inbox", {});
        expect(await heartbeat.getRun(pending.pendingPickup.runId)).toMatchObject({
          status: "queued", startedAt: null, contextSnapshot: { wakeCommentId: last.body.id },
        });
        expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.agentId, f.agent.id))).toHaveLength(2);
      }
    } finally { await close(); }
  }, 60_000);

  it.each(["scheduled_retry", "queued"] as const)("does not replace a revoked Duet chat retry while %s", async status => {
    const f = await fixture({ provider: "claude_duet" });
    const companyId = f.company.id, agentId = f.agent.id;
    const heartbeat = heartbeatService(db, {
      beforeNativeRuntimeSelection: async () => {
        throw new JsonRpcCallError({ code: -32002, message: "Waiting for the matching Runner",
          data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")) });
      },
    });
    const broker = dotRunnerBroker(db, { heartbeat });
    try {
      const chat = await issueService(db).create(companyId, {
        title: "Chat with Duet", assigneeAgentId: agentId, conversationAgentId: agentId,
        conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
      });
      const runs = () => db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, due: heartbeatRuns.scheduledRetryAt,
        startedAt: heartbeatRuns.startedAt, errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, chat.id))).orderBy(heartbeatRuns.createdAt);
      await boardChat(f, chat.id).send("What is eight plus two?");
      const { pendingPickup } = await broker.mailbox(f.principal);
      await broker.collectDuetWork(f.principal, pendingPickup!.runId);
      await heartbeat.drainActiveRunExecutions();
      const [first, retry] = await runs();
      expect(first).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
      expect(retry).toMatchObject({ status: "scheduled_retry", due: expect.any(Date) });
      if (status === "queued") {
        await heartbeat.retryScheduledRetryNow({ issueId: chat.id, actor: { actorType: "user", actorId: f.userId } });
        expect((await broker.mailbox(f.principal)).pendingPickup).toEqual({ runId: retry!.id });
      }
      await broker.revoke(companyId, agentId, f.userId, undefined, f.snapshot.bindingId, "claude_duet");
      await heartbeat.reconcileStrandedAssignedIssues({ companyId, issueId: chat.id });
      await heartbeat.resumeQueuedRunsForAgent(companyId, agentId);
      expect(await runs()).toMatchObject([first, { id: retry!.id, status: "cancelled", startedAt: null }]);
    } finally {
      await heartbeat.drainActiveRunExecutions();
      await f.events.stop();
    }
  }, 30_000);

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

  it("withholds Duet read receipts and exact replays after a child becomes private or a comment is deleted", async () => {
    const { f, issueId, assignmentId, call, status, close } =
      await startExternalChatAssignment("claude_duet", "Find a related task.", "task");
    try {
      const companyId = f.company.id, owner = randomUUID(), taskId = randomUUID();
      const title = "Juniper confidential delivery schedule";
      await db.insert(authUsers).values({ id: owner, name: "Private owner", email: owner + "@example.test", createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner", status: "active" });
      await db.update(companyMemberships).set({ membershipRole: "member" })
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, f.userId)));
      await db.insert(issues).values({ id: taskId, companyId, parentId: issueId, title, status: "todo", assigneeAgentId: f.agent.id,
        createdByUserId: owner, responsibleUserId: owner });
      const read = async (name: string, input: Record<string, unknown>) => {
        const command = { assignmentId, requestId: randomUUID(), name, arguments: input };
        const initial = await call.send("paperclip_duet_tool", command);
        expect(initial.body.result?.structuredContent?.outcome).toBe("completed");
        expect(JSON.stringify(initial.body)).not.toContain("duetReceiptScope");
        const receipt = await vi.waitFor(async () => {
          const saved = await status(command.requestId);
          expect(saved).toMatchObject({ status: "completed", isError: false });
          return saved;
        }, { timeout: 10_000 });
        expect(JSON.stringify(receipt)).not.toContain("duetReceiptScope");
        return { command, result: receipt.result };
      };
      const denial = "This saved result is no longer available. Request a fresh read.";
      const denied = { isError: true, content: [{ type: "text", text: denial }] };
      const search = await read("search_tasks", { query: "Juniper" });
      expect(search.result).toMatchObject({ tasks: [{ id: taskId, title }] });
      const context = await read("get_task_context", { view: "full" });
      expect(context.result).toMatchObject({ offset: 0, jsonText: expect.stringContaining(taskId) });
      expect(context.result.jsonText).toContain(title);

      // The agent remains assigned to both tasks. Only the operator loses access to the search hit.
      await db.update(issues).set({ visibility: "private", privacyRootIssueId: taskId })
        .where(and(eq(issues.companyId, companyId), eq(issues.id, taskId)));
      expect(await f.broker.read(f.principal, assignmentId)).toMatchObject({ text: expect.stringContaining("Find a related task.") });
      await expect(f.broker.operationStatus(f.principal, assignmentId, search.command.requestId))
        .rejects.toMatchObject({ code: "access_denied", message: denial });
      const savedStatus = (requestId: string) => call.send("paperclip_duet_operation_status", { assignmentId, requestId });
      expect((await savedStatus(search.command.requestId)).body.result).toEqual(denied);
      expect((await call.send("paperclip_duet_tool", search.command)).body.result).toEqual(denied);
      expect((await savedStatus(context.command.requestId)).body.result).toEqual(denied);
      expect((await call.send("paperclip_duet_tool", context.command)).body.result).toEqual(denied);

      const commentId = randomUUID(), body = "Synthetic delivery note";
      await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: f.userId, body });
      const history = await read("get_task_history", {});
      expect(history.result.comments).toContainEqual(expect.objectContaining({ id: commentId, body }));
      await db.update(issueComments).set({ deletedAt: new Date() }).where(and(
        eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId), eq(issueComments.id, commentId)));
      expect((await savedStatus(history.command.requestId)).body.result).toEqual(denied);
    } finally { await close(); }
  }, 70_000);

  it("saves one answerable Duet question through Runner and finishes waiting for the response", async () => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startExternalChatAssignment("claude_duet", "Ask which release path to take before proceeding.", "task");
    try {
      expect(work.tools).toContainEqual(expect.objectContaining({ operationId: "request_human_input" }));
      const invoke = async (command: { requestId: string; name: string; arguments: Record<string, unknown> }) => {
        const receipt = await call("paperclip_duet_tool", { assignmentId, ...command });
        if (receipt.status !== "pending") return receipt;
        return vi.waitFor(async () => {
          const saved = await status(command.requestId);
          expect(saved.status).toBe("completed");
          return saved;
        }, { timeout: 10_000 });
      };
      const question = {
        id: "path", prompt: "Which release path should I take?", answerMode: "single_select", required: true,
        options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }],
      };
      const request = { requestId: randomUUID(), name: "request_human_input", arguments: {
        idempotencyKey: randomUUID(), interactionKind: "questions", continuationPolicy: "wake_assignee",
        title: "Choose the release path", prompt: "Upgrade now or defer the release.",
        payload: { version: 1, questionSet: { schema: "paperclip.question_set.v1", questions: [question] } },
      } };
      const saved = await invoke(request);
      expect(saved).toMatchObject({ status: "completed", isError: false, result: { disposition: "applied",
        interaction: { id: expect.any(String), issueId, kind: "ask_user_questions", status: "pending" } } });
      expect(await invoke(request)).toEqual(saved);
      const interactionId = saved.result.interaction.id;
      const report = await invoke({ requestId: randomUUID(), name: "paperclip_block", arguments: {
        reportedWorkDisposition: "blocked", summary: "Waiting for the release decision.",
        completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: false,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "not_satisfied", evidenceRefs: [] })),
          remainingWork: [{ description: "Proceed with the selected release path.", blocksCompletion: true }] },
        blocker: { reasonCode: "product_decision_required", owner: { kind: "user", name: f.userId },
          scope: "task_wide", unblockAction: "Choose upgrade or defer." },
        evidence: [{ ref: `interaction:${interactionId}` }], verification: [],
      } });
      expect(report).toMatchObject({ status: "completed", isError: false, result: { completionReport: { reportedWorkDisposition: "blocked" } } });
      await call("paperclip_duet_finish", { assignmentId, requestId: randomUUID(), result: report.result.completionReport });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select().from(issueThreadInteractions).where(and(
        eq(issueThreadInteractions.companyId, f.company.id), eq(issueThreadInteractions.issueId, issueId),
      ))).toMatchObject([{ id: interactionId, sourceRunId: assignment.runId, createdByAgentId: f.agent.id,
        status: "pending", continuationPolicy: "wake_assignee", dismissedAt: null,
        payload: { questions: [{ id: question.id, prompt: question.prompt, options: question.options }] } }]);
      expect(await issueService(db).getById(issueId)).toMatchObject({ status: "in_review", assigneeAgentId: f.agent.id });
      const projections = await executionProjectionsForRuns(db, f.company.id, [assignment.runId]);
      expect(projections.get(assignment.runId)).toMatchObject({ phase: "waiting_for_answer" });

      await boardChat(f, issueId).respond(interactionId, [{ questionId: question.id, optionIds: ["defer"] }]);
      const { pendingPickup } = await call("paperclip_duet_inbox", {});
      expect(pendingPickup).toEqual({ runId: expect.any(String) });
      expect(pendingPickup.runId).not.toBe(assignment.runId);
      const old = await call("paperclip_duet_pick_up", { runId: assignment.runId });
      expect(old).toMatchObject({ runId: assignment.runId, status: "succeeded", assignment: null });
      const unavailable = await call.send("paperclip_duet_pick_up", { runId: randomUUID() });
      expect(unavailable.body.result.content[0].text).toMatch(/original task or chat/i);
      expect(unavailable.body.result.content[0].text).not.toMatch(/inbox/i);
      expect(old.instruction).toContain("its own pickup prompt");
      expect((await call("paperclip_duet_inbox", {})).pendingPickup).toEqual(pendingPickup);
      expect(await heartbeat.getRun(pendingPickup.runId)).toMatchObject({ status: "queued", startedAt: null });
      const updates: unknown[] = [];
      const unsubscribe = subscribeCompanyLiveEvents(f.company.id, event => {
        if (event.type === "heartbeat.run.progress" && event.payload.executionProjectionChanged) updates.push(event.payload);
      });
      try {
        await db.transaction(async tx => {
          const receipt = await pickUpDuetRun(tx as unknown as typeof db, f.principal, pendingPickup.runId);
          expect(receipt.newlyCollected).toBe(true);
          expect(updates).toHaveLength(0);
        });
        expect(await pickUpDuetRun(db, f.principal, pendingPickup.runId)).toMatchObject({ newlyCollected: false });
        expect(updates).toEqual([{ issueId, agentId: f.agent.id, runId: pendingPickup.runId, executionProjectionChanged: true }]);
      } finally { unsubscribe(); }
    } finally { await close(); }
  }, 70_000);

  it.each(["task", "duet"] as const)("saves a Duet report through one Rust Runner and a replayable request (%s)", async origin => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close, status, recordTiming } =
      await startExternalChatAssignment("claude_duet", "Save 17 + 25 = 42 as a task document.", origin, undefined, false, true, 25_000);
    try {
      if (origin === "duet") expect(await db.select().from(activityLog).where(and(
        eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, issueId),
        inArray(activityLog.action, ["dot.intake_created", "duet.intake_created"]),
      ))).toMatchObject([{ action: "duet.intake_created", details: { provider: "claude_duet", bindingId: f.snapshot.bindingId } }]);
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

  it.each(["first reply", "cross-replica reply", "missed report hint", "slow connected acceptance", "slow connected report", "lost response", "settling replay",
    "settling finish replay", "revoked replay", "pending acceptance", "correction", "late correction", "Stop"] as const)(
    "accepts and replies to a compact Dot chat through MCP and Runner (%s)", async scenario => {
      const requestId = randomUUID(), reportRequestId = randomUUID();
      const explicitId = randomUUID();
      const separate = scenario === "settling finish replay";
      const settling = scenario === "settling replay" || scenario === "revoked replay" || separate;
      let acceptId: string = explicitId;
      const slowConnected = scenario === "slow connected acceptance" || scenario === "slow connected report";
      const slowRemote = scenario === "cross-replica reply";
      const pendingFallback = scenario === "pending acceptance" || scenario === "late correction";
      const calls = pendingFallback ? captureAgentCalls() : undefined;
      const held = holdDotRunnerOperation(() => {
        if (settling) return requestId;
        return scenario === "pending acceptance" || scenario === "slow connected acceptance" ? acceptId : reportRequestId;
      });
      const { f, heartbeat, assignment, assignmentId, issueId, work, call, status, close } =
        await startExternalChatAssignment("openai_dot", "Reply with ten plus one.", "paperclip", explicitId, true, separate, 25_000,
          slowConnected || slowRemote || pendingFallback || settling ? held.install : undefined);
      const name = separate ? "paperclip_dot_finish" : "paperclip_dot_accept_and_reply";
      const input = (summary: string) => ({
        assignmentId,
        requestId: separate ? requestId.toUpperCase() : requestId,
        reportRequestId: separate ? reportRequestId.toUpperCase() : reportRequestId,
        report: { name: "paperclip_finish", arguments: { summary, reportedWorkDisposition: "completed",
          completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
            remainingWork: [] }, evidence: [], verification: [] } },
      });
      const receipts = () => f.db.select({ requestId: dotRunnerOperations.requestId, status: dotRunnerOperations.status })
        .from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignmentId));
      const replies = () => f.db.select({ body: issueComments.body, runId: issueComments.createdByRunId })
        .from(issueComments).where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)));
      const args = input("Eleven.");
      if (!separate) acceptId = dotReplyAcceptanceId(dotShortReply.schema.parse(args));
      const denied = async (payload: Record<string, unknown>) => expect((await call.send(name, payload)).body.result).toMatchObject({ isError: true });
      const receipt = (id: string, outcome: string) => vi.waitFor(async () => {
        expect(await status(id)).toMatchObject({ status: outcome });
      }, { timeout: 8_000 });
      try {
        expect(work.toolUsageInstructions).toContain("paperclip_dot_accept_and_reply");
        if (settling) {
          if (separate) {
            await denied({ ...args, requestId: reportRequestId });
            expect(await receipts()).toEqual([{ requestId: acceptId, status: "completed" }]);
          }
          const original = call(name, args);
          await held.waitForForward();
          const operation = f.broker.dotFeedbackAwareOperation.bind(f.broker);
          const gate = vi.spyOn(f.broker, "dotFeedbackAwareOperation").mockImplementationOnce(async (...params) => {
            held.release();
            await original;
            await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
            if (scenario === "revoked replay") await f.broker.revoke(f.company.id, f.agent.id, f.userId);
            return operation(...params);
          });
          try {
            if (scenario === "revoked replay") {
              await denied(args);
              expect(await f.broker.bindingForAgent(f.company.id, f.agent.id)).toBeNull();
              expect((await call.send(name, args)).status).toBe(401);
            } else {
              const replay = await call(name, args);
              expect(replay).toMatchObject({ phase: "finish", status: "completed" });
              expect(replay).toEqual(await call(name, args));
              await denied(input("Different answer."));
              await denied({ ...args, requestId: randomUUID() });
            }
            expect(gate).toHaveBeenCalled();
            const saved = await receipts();
            expect(saved).toHaveLength(3);
            expect(saved).toEqual(expect.arrayContaining([acceptId, reportRequestId, requestId]
              .map(id => ({ requestId: id, status: "completed" }))));
            expect(await replies()).toEqual([{ body: "Eleven.", runId: assignment.runId }]);
          } finally { gate.mockRestore(); }
          return;
        }
        if (scenario === "Stop") {
          const mismatch = input("Eleven.");
          mismatch.report.arguments.completionClaim.contractRevision = "wrong";
          await denied(mismatch);
          await denied({ ...args, reportRequestId: requestId });
          await denied(input("x".repeat(8193)));
          await denied({ ...args, report: { ...args.report, arguments: { ...args.report.arguments, evidence: ["file"] } } });
          expect(await receipts()).toEqual([]);
          await heartbeat.cancelRun(assignment.runId, "Stop before Dot acceptance", { suppressImmediateRecovery: true });
          await denied(args);
          expect(await receipts()).toEqual([]);
          expect(await replies()).toEqual([]);
          return;
        }
        const service = issueService(f.db);
        const correct = () => service.addComment(issueId, "Use ten plus two.", { userId: f.userId }, { clientRequestId: randomUUID() });
        const deliver = async () => deliverConversationComments(f.db, (await service.getById(issueId))!, heartbeat.wakeup);
        if (slowConnected) {
          const reply = call(name, args);
          await held.waitForForward();
          await delay(1_650); // test-budget:allow-sleep: Hold a connected Runner past the original production receipt deadline.
          held.release();
          expect(await reply).toMatchObject({ phase: "finish", status: "completed" });
          await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
          expect(await receipts()).toEqual(expect.arrayContaining([acceptId, reportRequestId, requestId]
            .map(id => ({ requestId: id, status: "completed" }))));
          expect(await receipts()).toHaveLength(3);
          expect(await replies()).toEqual([{ body: "Eleven.", runId: assignment.runId }]);
          return;
        }
        if (scenario === "correction") {
          await correct();
          await deliver();
        } else if (scenario === "lost response") {
          await expect(call.send(name, args).set("x-test-drop-response", "1")).rejects.toThrow();
        } else if (pendingFallback) {
          const accepting = scenario === "pending acceptance";
          if (!accepting) held.setDisconnected(true);
          const [pending] = await Promise.all([
            call(name, args),
            held.waitForForward().then(() => { if (accepting) held.setDisconnected(true); }),
          ]);
          expect(pending).toMatchObject({ status: "pending", phase: accepting ? "accept" : "report",
            requestId: accepting ? acceptId : reportRequestId, finishRequestId: requestId,
            message: expect.stringContaining("paperclip_dot_accept_and_reply with the original arguments") });
          expect(calls!().map(span => span.attributes)).toContainEqual(expect.objectContaining({
            "paperclip.mcp.tool": name, "paperclip.mcp.outcome": "pending", "paperclip.mcp.reply_phase": pending.phase,
          }));
          expect(await call(name, args)).toMatchObject({ status: "pending", requestId: pending.requestId });
          await denied(input("Different answer."));
          await denied({ ...args, requestId: randomUUID() });
          expect(await receipts()).toHaveLength(accepting ? 1 : 2);
          expect(await replies()).toEqual([]);
          if (accepting) {
            const first = f.received.find(event => event.data?.kind === "assignment")!;
            const timers = await f.db.update(mcpEventDeliveries).set({ nextAttemptAt: new Date(0) }).where(and(
              eq(mcpEventDeliveries.mailboxItemId, first.data.mailboxItemId), eq(mcpEventDeliveries.outcome, waitingForDotPickup),
            )).returning({ id: mcpEventDeliveries.id });
            expect(timers).toHaveLength(1);
            await f.events.tick(null);
            await f.tickDotEvents();
            expect(f.received.filter(event => event.data?.kind === "assignment")).toHaveLength(1);
          }
          held.release();
          await receipt(pending.requestId, accepting ? "accepted" : "completed");
          held.setDisconnected(false);
          if (!accepting) await correct();
        }
        if (slowRemote || scenario === "missed report hint") {
          const replica = createDb(externalUrl ?? temporary.connectionString);
          try {
            enableDatabaseWorkNotifications(replica);
            const hints: string[] = [];
            let cap = Infinity;
            await replica.$client.listen(DATABASE_WORK_CHANNEL, payload => {
              if (!payload.includes(assignment.runId)) return;
              hints.push(payload);
              if (hints.length === 2) {
                // Cap elapsed time from report reservation past the old 1.5 s limit.
                // The real drain still runs, without a 500 ms CI scheduling race.
                cap = performance.now() + 2_000;
                if (!slowRemote) return; // Only the periodic drain can recover the report.
              }
              receiveDatabaseWorkNotification(f.db, payload);
            });
            const remote = grokTestClient({ ...f, db: replica });
            const now = performance.now.bind(performance);
            const clock = vi.spyOn(performance, "now").mockImplementation(() => Math.min(now(), cap));
            const [reply] = await Promise.all([
              remote.send(name, args).timeout(10_000),
              slowRemote && held.waitForForward().then(async () => {
                await delay(1_650); // test-budget:allow-sleep: Keep the remote report pending past the old deadline.
                held.release();
              }),
            ]).finally(() => clock.mockRestore());
            expect(reply.body.result.structuredContent.result).toMatchObject({ phase: "finish", status: "completed" });
            await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
            expect(hints).toHaveLength(3);
            expect(await remote(name, args)).toMatchObject({ phase: "finish", status: "completed" });
            expect(await receipts()).toHaveLength(3);
            expect(await replies()).toEqual([{ body: "Eleven.", runId: assignment.runId }]);
          } finally {
            await replica.$client.end({ timeout: 2 });
          }
          return;
        }
        let response = await call(name, args);
        if (response.phase === "accept" && response.status === "pending") {
          await receipt(response.requestId, "accepted");
          response = await call(name, args);
        }
        if (scenario === "correction") {
          expect(response).toMatchObject({ phase: "report", status: "feedback_required",
            comments: [{ body: "Use ten plus two.", receipt: expect.any(String) }] });
          expect(await receipts()).toHaveLength(1);
          await denied(input("Twelve."));
          const revised = { ...input("Twelve."), feedbackReceipts: [response.comments[0].receipt] };
          response = await call("paperclip_dot_finish", revised);
          if (response.phase === "report" && response.status === "pending") {
            await receipt(reportRequestId, "completed");
            response = await call("paperclip_dot_finish", revised);
          }
        } else if (response.phase === "report" && response.status === "pending") {
          await receipt(reportRequestId, "completed");
          response = await call(name, args);
        }
        if (scenario === "late correction") {
          expect(response).toMatchObject({ phase: "finish", status: "follow_up_pending" });
          await deliver();
          response = await call(name, args);
        }
        expect(response).toMatchObject({ phase: "finish", status: expect.stringMatching(/^(pending|completed)$/) });
        if (response.status === "pending") await receipt(requestId, "completed");
        await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
        if (scenario === "first reply") {
          const saved = await receipts();
          expect(saved).toHaveLength(3);
          expect(saved).toEqual(expect.arrayContaining([acceptId, reportRequestId, requestId]
            .map(id => ({ requestId: id, status: "completed" }))));
          expect(await replies()).toEqual([{ body: "Eleven.", runId: assignment.runId }]);
          return;
        }
        if (scenario !== "correction") {
          expect(await call(name, args)).toMatchObject({ phase: "finish", status: "completed" });
          await denied({ ...args, requestId: randomUUID() });
          await denied({ ...args, reportRequestId: randomUUID() });
        } else await denied(args);
        await denied(input("Changed reply."));
        expect((await receipts()).map(row => row.requestId).sort()).toEqual([acceptId, reportRequestId, requestId].sort());
        expect(await replies()).toEqual(scenario === "late correction" ? [] : [
          { body: scenario === "correction" ? "Twelve." : "Eleven.", runId: assignment.runId },
        ]);
        if (scenario === "late correction") {
          await vi.waitFor(async () => expect(await f.db.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments)
            .where(and(eq(dotRunnerAssignments.bindingId, assignment.bindingId), eq(dotRunnerAssignments.status, "offered"))))
            .toHaveLength(1), { timeout: 12_000 });
        }
      } finally { held.release(); await close(); }
    }, 70_000,
  );

});
