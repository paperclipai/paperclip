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


describe("durable Dot Runner integration (part 4)", () => {
  useDotRunnerHarness("paperclip-dot-runner-p4-");

  it.each(["one call", "inbox offer", "slow connected report", "slow connected finish", "shared deadline", "nonlocal report",
    "pending with correction", "late correction", "lost response", "Stop", "Stop while reporting",
    "revoke while reporting", "unknown report", "managed task"] as const)(
    "handles an inline Dot reply through MCP and Runner (%s)",
    async scenario => {
      const reportRequestId = randomUUID();
      const requestId = randomUUID();
      const sharedDeadline = scenario === "shared deadline";
      const held = holdDotRunnerOperation(scenario === "slow connected finish" || sharedDeadline ? requestId : reportRequestId);
      const slowConnected = scenario === "slow connected report" || scenario === "slow connected finish";
      const holdReport = scenario === "pending with correction" || scenario === "late correction";
      const interruptReport = scenario === "Stop while reporting" || scenario === "revoke while reporting" || scenario === "unknown report";
      const ids = [randomUUID(), randomUUID()].sort();
      const taskId = ids[1]!;
      const foreignPrefix = uniqueIssuePrefix("FT");
      const { f, heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
        await startExternalChatAssignment("openai_dot", scenario === "one call" ? async ({ db, company, userId }, app) => {
          app.use("/api", issueRoutes(db, createStorageService(createLocalDiskStorageProvider(root))));
          const identifier = `${company.issuePrefix}-42`;
          const task = { companyId: company.id, title: "Arithmetic", createdByUserId: userId, status: "done" };
          const privateTaskId = randomUUID();
          const privateOwnerId = randomUUID();
          const foreignCompanyId = randomUUID();
          const foreignTaskId = randomUUID();
          await db.insert(authUsers).values({
            id: privateOwnerId, name: "Other owner", email: privateOwnerId + "@example.test", createdAt: new Date(), updatedAt: new Date(),
          });
          await db.insert(companies).values({ id: foreignCompanyId, name: "Other company", issuePrefix: foreignPrefix });
          await db.insert(issues).values([
            { ...task, id: ids[0]!, identifier: `${identifier}0`, status: "todo" },
            { ...task, id: taskId, identifier },
            { ...task, id: privateTaskId, identifier: `${identifier}1`, visibility: "private", title: "Private arithmetic",
              privacyRootIssueId: privateTaskId, createdByUserId: privateOwnerId, responsibleUserId: privateOwnerId },
            { id: foreignTaskId, companyId: foreignCompanyId, identifier: `${foreignPrefix}-42`, title: "Foreign arithmetic" },
          ]);
          await db.insert(issueComments).values([
            ...Array.from({ length: 12 }, (_, i) => ({ companyId: company.id, issueId: taskId, authorUserId: userId, body: `Reply ${i}` })),
            { companyId: company.id, issueId: taskId, authorUserId: userId, body: "", deletedAt: new Date() },
          ]);
          for (const [reportTaskId, body, createdByUserId] of [
            [taskId, "Eleven.", userId], [privateTaskId, "Private report.", privateOwnerId], [foreignTaskId, "Foreign report.", null],
          ] as const) {
            await documentService(db).upsertIssueDocument({
              issueId: reportTaskId, key: "report", format: "markdown", body, createdByUserId,
            });
          }
          return `Read the saved report on task ${identifier} and reply with its result.`;
        } : "Reply with ten plus one.", scenario === "managed task" ? "task" : "paperclip",
          undefined, scenario === "inbox offer", false, 25_000,
          holdReport || slowConnected || sharedDeadline || interruptReport || scenario === "nonlocal report" ? held.install : undefined);
      const input = (summary: string, feedbackReceipts?: string[]) => ({
        assignmentId, requestId, reportRequestId, feedbackReceipts,
        report: { name: "paperclip_finish", arguments: { summary, reportedWorkDisposition: "completed",
          completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
            remainingWork: [] }, evidence: [], verification: [] } },
      });
      const finish = (summary: string, feedbackReceipts?: string[]) => call("paperclip_dot_finish", input(summary, feedbackReceipts));
      const outcomes = () => f.db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations).where(and(
        eq(dotRunnerOperations.assignmentId, assignmentId), inArray(dotRunnerOperations.requestId, [reportRequestId, requestId]),
      ));
      const replies = () => f.db.select({ id: issueComments.id, body: issueComments.body, runId: issueComments.createdByRunId })
        .from(issueComments).where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)));
      const service = issueService(f.db);
      const deliver = async () => deliverConversationComments(f.db, (await service.getById(issueId))!, heartbeat.wakeup);
      const correct = () => service.addComment(issueId, "Use ten plus two.", { userId: f.userId }, { clientRequestId: randomUUID() });
      const receipt = (id: string, expected: Record<string, unknown>) => vi.waitFor(async () => {
        const saved = await status(id);
        expect(saved).toMatchObject(expected);
        return saved;
      }, { timeout: 8_000 });
      try {
        const offered = scenario === "one call" ? await call.send("paperclip_dot_read", { assignmentId }) : undefined;
        if (offered) {
          expect(JSON.parse(offered.body.result.content[0].text)).toEqual(offered.body.result.structuredContent);
          expect(offered.body.result.structuredContent.result).toEqual(work);
          const readName = "paperclip_dot_read";
          const modern = await call.send(readName, { assignmentId })
            .set("mcp-protocol-version", "2026-07-28").set("mcp-method", "tools/call").set("mcp-name", readName)
            .send({ params: { name: readName, arguments: { assignmentId }, _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "synthetic-dot", version: "1" },
              "io.modelcontextprotocol/clientCapabilities": {},
            } } });
          expect(modern.status).toBe(200);
          expect(modern.body.result).toMatchObject({ resultType: "complete", isError: false });
          expect(modern.body.result.structuredContent).toEqual(offered.body.result.structuredContent);
          expect(modern.body.result.content).toEqual(offered.body.result.content);
          expect((await heartbeat.getRun(assignment.runId))?.runnerProfileJson).toMatchObject({ dotTaskIdentifierReads: 1 });
          const currentQuestion = `Read the saved report on task ${f.company.issuePrefix}-42 and reply with its result.`;
          expect(work.currentMessage).toEqual({
            id: (await heartbeat.getRun(assignment.runId))?.contextSnapshot?.wakeCommentId, text: currentQuestion,
          });
          for (const wire of [offered.body.result.content[0].text, JSON.stringify(offered.body.result.structuredContent)]) {
            const instructions = JSON.stringify(work.toolUsageInstructions);
            const current = wire.indexOf('"currentMessage":');
            const origin = wire.indexOf('"requestOrigin":"paperclip"');
            const verified = wire.indexOf('"directChatReply":');
            const authority = wire.indexOf('"assignmentInstructions":');
            for (const field of [origin, verified, authority]) {
              expect(field).toBeGreaterThan(0);
              expect(field).toBeLessThan(current);
            }
            const completion = wire.indexOf('"completionInstructions":');
            const done = wire.indexOf("paperclip_dot_accept_and_reply returns phase=finish and status=completed");
            expect(done).toBeGreaterThan(completion);
            const noDuplicate = wire.indexOf("Do not report or finish again.", done);
            expect(noDuplicate).toBeGreaterThan(done);
            expect(noDuplicate).toBeLessThan(wire.indexOf("use one paperclip_dot_finish call", done));
            const catalog = wire.indexOf('"tools":');
            const context = wire.indexOf(JSON.stringify(work.text));
            expect(current).toBeGreaterThan(0);
            expect(current).toBeLessThan(completion);
            expect(completion).toBeLessThan(catalog);
            expect(catalog).toBeLessThan(context);
            for (const name of ["search_tasks", "get_task", "list_task_documents", "read_task_document"]) {
              const lookup = wire.indexOf(`"operationId":"${name}"`);
              expect(lookup).toBeGreaterThan(catalog);
              expect(lookup).toBeLessThan(context);
            }
            const offset = wire.indexOf(instructions);
            expect(offset).toBeGreaterThan(0);
            expect(offset).toBe(wire.lastIndexOf(instructions));
            expect(offset).toBeLessThan(wire.indexOf('"text":'));
            expect(offset).toBeLessThan(wire.indexOf('"tools":'));
          }
          expect(work.toolUsageInstructions).toContain("paperclip_dot_accept");
          expect(work.toolUsageInstructions).toContain("completionInstructions");
          expect(work.directChatReply).toEqual({ sender: "pairing_operator", destination: "same_paperclip_chat" });
          expect(work.text).not.toContain(taskId);
          await f.db.update(dotRunnerAssignments)
            .set({ projection: { ...assignment.projection, text: work.text.replaceAll(currentQuestion, "[REDACTED]") } })
            .where(eq(dotRunnerAssignments.id, assignmentId));
          try {
            const redacted = await call("paperclip_dot_read", { assignmentId });
            expect((await call.send("paperclip_dot_accept_and_reply", input("Eleven."))).body.result).toMatchObject({ isError: true });
            expect(redacted).not.toHaveProperty("currentMessage");
            expect(redacted).not.toHaveProperty("deferredToolIds");
            expect(redacted.text).not.toContain(currentQuestion);
            expect(redacted.tools).toContainEqual(expect.objectContaining({ operationId: "request_human_input" }));
          } finally {
            await f.db.update(dotRunnerAssignments).set({ projection: assignment.projection }).where(eq(dotRunnerAssignments.id, assignmentId));
          }
          expect(work.deferredToolIds).not.toContain("search_tasks");
          expect(work.toolUsageInstructions).toContain("pass it directly as taskId to get_task without searching");
          expect(work.toolUsageInstructions).toContain("pass them directly as taskId and key to read_task_document without searching");
          expect(work.toolUsageInstructions).toContain("Use search_tasks when the task identifier is unknown.");
          expect(work.toolUsageInstructions).toContain("If a lookup tool requires a task UUID you do not have");
          expect(work.toolUsageInstructions).toContain("read_task_document");
          expect(work.toolUsageInstructions).toContain("list_task_documents");
          expect(work.deferredToolIds).toEqual(expect.arrayContaining(["write_document", "list_agents"]));
          expect(work.toolUsageInstructions).toContain("paperclip_dot_read");
          expect(work.toolUsageInstructions).toContain("same assignmentId");
          expect(work.tools.map((tool: { operationId: string }) => tool.operationId).sort()).toEqual([
            "get_task_context", "get_task_history", "get_identity", "read_tool_result", "read_agent_instructions",
            "search_tasks", "get_task", "list_task_documents", "read_task_document",
          ].sort());
          expect(work.deferredToolIds).toEqual(expect.arrayContaining([
            "paperclip_finish", "paperclip_block", "report_progress", "request_human_input",
            "get_approval", "get_approval_context", "list_approvals", "list_assigned_skills", "read_assigned_skill",
          ]));
          expect(JSON.stringify(f.received)).not.toMatch(/deferredToolIds|paperclip_finish|inputSchema/);
          const unacceptedReadId = randomUUID();
          const unaccepted = await call("paperclip_dot_tool", {
            assignmentId, requestId: unacceptedReadId, name: "get_task", arguments: { taskId: `${f.company.issuePrefix}-42` },
          });
          const rejected = { status: "rejected" };
          expect(unaccepted.status === "pending" ? await receipt(unacceptedReadId, rejected) : unaccepted).toMatchObject(rejected);
          expect((await call("paperclip_dot_read", { assignmentId })).status).toBe("offered");
          expect((await call.send("paperclip_dot_finish", input("Eleven."))).body.result).toMatchObject({ isError: true });
          expect(await outcomes()).toEqual([]);
        }
        if (scenario === "managed task") {
          expect(work.toolUsageInstructions ?? "").not.toContain("paperclip_dot_accept_and_reply");
          expect((await call.send("paperclip_dot_accept_and_reply", input("Eleven."))).body.result).toMatchObject({ isError: true });
        }
        const acceptRequestId = randomUUID();
        const accepted = await call("paperclip_dot_accept", { assignmentId, requestId: acceptRequestId });
        if (accepted.status !== "accepted") await receipt(acceptRequestId, { status: "accepted" });
        if (scenario === "inbox offer") {
          expect(await call("paperclip_dot_inbox", { after: 0, includeAssignment: true })).not.toHaveProperty("pendingOffer");
          expect((await call.send("paperclip_dot_accept_and_reply", input("Eleven."))).body.result).toMatchObject({ isError: true });
        }
        const projected = assignment.projection.tools as Array<{ operationId: string }>;
        expect(projected).toContainEqual(expect.objectContaining({ operationId: "read_current_wake_comments" }));
        const catalog = projected.filter(tool => tool.operationId !== "read_current_wake_comments");
        if (scenario === "managed task") {
          expect(work.tools).toEqual(catalog);
          expect(work).not.toHaveProperty("deferredToolIds");
          expect(work.instructions).toBe(assignment.projection.instructions);
          expect(work.completionInstructions).toContain("Use paperclip_dot_tool");
          expect(work.completionInstructions).not.toContain("reportRequestId");
        }
        if (offered) {
          const { instructions, tools, ...context } = assignment.projection;
          expect(work.deferredToolIds).not.toContain("read_current_wake_comments");
          const deferred = new Set(work.deferredToolIds);
          const immediate = catalog.filter(tool => !deferred.has(tool.operationId));
          expect(work.tools).toHaveLength(immediate.length);
          expect(work.tools).toEqual(expect.arrayContaining(immediate));
          expect(work.deferredToolIds).toEqual(catalog.filter(tool => deferred.has(tool.operationId)).map(tool => tool.operationId));
          const legacy = "Invoke paperclip_finish or paperclip_block, then submit the same structured result with paperclip_dot_finish.";
          expect(instructions).toContain(legacy);
          expect(work).toMatchObject(context);
          expect(work.instructions).toBe(String(instructions).replace(legacy, "Follow this assignment's completionInstructions."));
          expect(work.completionInstructions).toContain("after explicit acceptance use one paperclip_dot_finish call");
          expect(work.completionInstructions).toContain("clients without report support");
          const invoke = async (name: string, args: Record<string, unknown>, requestId = randomUUID()) => {
            const initial = await call("paperclip_dot_tool", { assignmentId, requestId, name, arguments: args });
            const completed = { status: "completed", isError: false };
            const outcome = initial.status === "pending" ? await receipt(requestId, completed) : initial;
            expect(outcome).toMatchObject(completed);
            return outcome.result;
          };
          const identifier = `${f.company.issuePrefix}-42`;
          const sourceTask = () => db.select().from(issues).where(eq(issues.id, taskId));
          const sourceDocument = () => documentService(db).getIssueDocumentByKey(taskId, "report");
          const taskBefore = await sourceTask();
          const documentBefore = await sourceDocument();
          const lookupId = randomUUID();
          const lookup = await invoke("get_task", { taskId: identifier }, lookupId);
          expect(lookup).toMatchObject({ ok: true, data: { id: taskId, identifier, status: "done", commentCount: 12 } });
          expect(await invoke("read_task_document", { taskId: identifier, key: "report" }))
            .toMatchObject({ ok: true, data: { key: "report", body: "Eleven.", latestRevisionId: documentBefore?.latestRevisionId } });
          expect(await invoke("get_task", { taskId: identifier }, lookupId)).toEqual(lookup);
          expect((await call.send("paperclip_dot_tool", {
            assignmentId, requestId: lookupId, name: "get_task", arguments: { taskId: `${identifier}0` },
          })).body.result).toMatchObject({ isError: true });
          expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, lookupId))).toHaveLength(1);
          for (const deniedIdentifier of [`${identifier}1`, `${foreignPrefix}-42`, `${identifier}2`]) {
            expect(await invoke("get_task", { taskId: deniedIdentifier })).toMatchObject({ ok: false, status: 404 });
            expect(await invoke("read_task_document", { taskId: deniedIdentifier, key: "report" }))
              .toMatchObject({ ok: false, status: 404 });
          }
          expect(await invoke("get_task", { taskId })).toEqual(lookup);
          expect(await sourceTask()).toEqual(taskBefore);
          expect(await sourceDocument()).toEqual(documentBefore);
          expect(await db.select().from(issueComments).where(eq(issueComments.issueId, taskId))).toHaveLength(13);
          expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.nativeIssueId, taskId))).toHaveLength(0);
          const full = await call.send("paperclip_dot_read", { assignmentId });
          const read = full.body.result;
          expect(JSON.parse(read.content[0].text)).toEqual(read.structuredContent);
          expect(read.structuredContent.result).toMatchObject({
            status: "accepted", instructions: work.instructions,
          });
          expect(work.completionInstructions).toContain(read.structuredContent.result.completionInstructions);
          expect(read.structuredContent.result.completionInstructions).not.toContain("paperclip_dot_accept_and_reply");
          expect(read.structuredContent.result.tools).toEqual(catalog);
          expect(read.structuredContent.result).not.toHaveProperty("deferredToolIds");
          expect(read.structuredContent.result).not.toHaveProperty("currentMessage");
          expect(read.structuredContent.result).not.toHaveProperty("toolUsageInstructions");
          const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
          expect(bytes(work.tools)).toBeLessThan(bytes(catalog) * 0.25);
          expect(bytes(work)).toBeLessThan(bytes(read.structuredContent.result) * 0.65);
          expect(Buffer.byteLength(offered.text)).toBeLessThan(Buffer.byteLength(full.text) * 0.5);
          await invoke("list_agents", {});
          const withFile = input("Eleven.");
          const response = await call.send("paperclip_dot_finish", {
            ...withFile, report: { ...withFile.report, arguments: { ...withFile.report.arguments, evidence: [{ path: "report.pdf" }] } },
          });
          expect(response.body.result).toMatchObject({ isError: true });
          expect(await outcomes()).toEqual([]);
        }
        if (scenario === "Stop" || scenario === "managed task") {
          if (scenario === "Stop") await heartbeat.cancelRun(assignment.runId, "Stop inline reply", { suppressImmediateRecovery: true });
          expect((await call.send("paperclip_dot_finish", input("Eleven."))).body.result).toMatchObject({ isError: true });
          expect(await outcomes()).toEqual([]);
          expect(await replies()).toEqual([]);
          return;
        }

        expect(work.completionInstructions).toContain("reportRequestId");
        let summary = "Eleven.";
        let feedbackReceipts: string[] | undefined;
        if (scenario === "pending with correction") {
          const correction = await correct();
          await deliver();
          const feedback = await finish(summary);
          expect(feedback).toMatchObject({ phase: "report", status: "feedback_required",
            comments: [{ id: correction.id, body: correction.body, receipt: expect.any(String) }] });
          expect(await outcomes()).toEqual([]);
          feedbackReceipts = [feedback.comments[0].receipt];
          summary = "Twelve.";
        }

        let response;
        if (interruptReport) {
          const reporting = call.send("paperclip_dot_finish", input(summary)).then(result => result);
          await held.waitForForward();
          if (scenario === "unknown report") {
            const changed = await f.db.update(dotRunnerOperations).set({ status: "unknown" }).where(and(
              eq(dotRunnerOperations.assignmentId, assignmentId), eq(dotRunnerOperations.requestId, reportRequestId),
            )).returning({ requestId: dotRunnerOperations.requestId });
            expect(changed).toEqual([{ requestId: reportRequestId }]);
            const unknown = { phase: "report", status: "unknown", requestId: reportRequestId, canReplay: false };
            expect((await reporting).body.result.structuredContent.result).toMatchObject(unknown);
            expect(await finish(summary)).toMatchObject(unknown);
            await heartbeat.cancelRun(assignment.runId, "Stop after an unknown inline report", { suppressImmediateRecovery: true });
          } else if (scenario === "Stop while reporting") {
            await heartbeat.cancelRun(assignment.runId, "Stop while reporting", { suppressImmediateRecovery: true });
            expect((await call.send("paperclip_dot_finish", input(summary))).body.result).toMatchObject({ isError: true });
          } else {
            await f.broker.revoke(f.company.id, f.agent.id, f.userId);
            expect((await call.send("paperclip_dot_finish", input(summary))).status).toBe(401);
          }
          const interrupted = await reporting;
          expect(interrupted.status).toBe(200);
          if (scenario !== "unknown report" && interrupted.body.result.isError !== true) {
            expect(interrupted.body.result.structuredContent.result).toMatchObject({ phase: "report", status: "pending" });
          }
          held.release();
          await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
          expect(await outcomes()).toEqual([{ requestId: reportRequestId }]);
          expect(await replies()).toEqual([]);
          return;
        } else if (scenario === "nonlocal report") {
          const remote = grokTestClient({ ...f, db });
          const pending = await remote.send("paperclip_dot_finish", input(summary)).timeout(5_000);
          expect(pending.body.result.structuredContent.result).toMatchObject({
            phase: "report", status: "pending", requestId: reportRequestId, finishRequestId: requestId,
          });
          expect(await outcomes()).toEqual([{ requestId: reportRequestId }]);
          held.release();
          response = await finish(summary);
        } else if (sharedDeadline) {
          const operation = f.broker.dotFeedbackAwareOperation.bind(f.broker);
          const now = performance.now.bind(performance);
          const clock = vi.spyOn(performance, "now");
          const spendBudget = vi.spyOn(f.broker, "dotFeedbackAwareOperation").mockImplementationOnce(async (...args) => {
            const completedReport = await operation(...args);
            expect(completedReport).toMatchObject({ status: "completed" });
            clock.mockImplementation(() => now() + CONNECTED_RECEIPT_WAIT_MS);
            return completedReport;
          });
          try {
            const [pending] = await Promise.all([
              call.send("paperclip_dot_finish", input(summary)).timeout(5_000), held.waitForForward(),
            ]);
            expect(pending.body.result.structuredContent.result).toMatchObject({ phase: "finish", status: "pending", requestId });
            expect(await replies()).toEqual([]);
          } finally {
            spendBudget.mockRestore();
            clock.mockRestore();
          }
          held.release();
          await receipt(requestId, { status: "completed" });
          response = await finish(summary);
        } else if (slowConnected) {
          const reply = finish(summary);
          await held.waitForForward();
          await delay(1_650); // test-budget:allow-sleep: Hold a connected Runner past the original inline reply receipt deadline.
          held.release();
          response = await reply;
          expect(response).toMatchObject({ phase: "finish", status: "completed" });
        } else if (scenario === "lost response") {
          await expect(call.send("paperclip_dot_finish", input(summary)).set("x-test-drop-response", "1")).rejects.toThrow();
          response = await finish(summary);
        } else if (holdReport) {
          if (scenario === "pending with correction") held.setDisconnected(true);
          const request = call.send("paperclip_dot_finish", input(summary, feedbackReceipts)).timeout(5_000).then(result => result);
          await held.waitForForward();
          held.setDisconnected(true);
          const pending = await request;
          expect(pending.body.result.structuredContent.result).toMatchObject({
            phase: "report", status: "pending", requestId: reportRequestId, finishRequestId: requestId,
          });
          expect(await outcomes()).toEqual([{ requestId: reportRequestId }]);
          expect(await replies()).toEqual([]);
          held.release();
          await receipt(reportRequestId, { status: "completed", isError: false });
          held.setDisconnected(false);
          if (scenario === "late correction") await correct();
          response = await finish(summary, feedbackReceipts);
        } else {
          response = await finish(summary);
          if (response.phase === "report" && response.status === "pending") {
            await receipt(reportRequestId, { status: "completed", isError: false });
            response = await finish(summary);
          }
        }
        if (scenario === "late correction") {
          expect(response).toMatchObject({ phase: "finish", status: "follow_up_pending" });
          expect(await outcomes()).toEqual([{ requestId: reportRequestId }]);
          await deliver();
          response = await finish(summary);
        }
        if (response.phase === "report" && response.status === "pending") {
          await receipt(reportRequestId, { status: "completed", isError: false });
          response = await finish(summary, feedbackReceipts);
        }
        expect(response).toMatchObject({ phase: "finish", status: expect.stringMatching(/^(pending|completed)$/) });
        await receipt(requestId, { status: "completed" });
        await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
        expect(await outcomes()).toHaveLength(2);
        if (scenario === "late correction") {
          expect(await replies()).toEqual([]);
          await vi.waitFor(async () => expect(await f.db.select({ runId: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.nativeIssueId, issueId), eq(heartbeatRuns.agentId, f.agent.id), sql`${heartbeatRuns.id} <> ${assignment.runId}`,
          ))).toHaveLength(1), { timeout: 8_000 });
          return;
        }
        expect(await replies()).toEqual([{ id: expect.any(String), body: summary, runId: assignment.runId }]);
        expect(await f.db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, assignment.runId))).toMatchObject([
          { schemaStatus: "accepted", resultJson: { result: { summary, evidence: [] } } },
        ]);
        expect(await f.db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, f.agent.id))).toEqual([{ id: assignment.runId, status: "succeeded" }]);
        expect(await finish(summary, feedbackReceipts)).toMatchObject({ phase: "finish", status: "completed" });
        if (scenario === "inbox offer") {
          expect((await call.send("paperclip_dot_accept_and_reply", input(summary))).body.result).toMatchObject({ isError: true });
        }
        expect((await call.send("paperclip_dot_finish", input("Changed reply."))).body.result).toMatchObject({ isError: true });
        expect(await replies()).toHaveLength(1);
      } finally {
        held.release();
        await close();
      }
    }, 70_000,
  );

  it("filters Grok carryover when a pending /new predates run creation", async () => {
    const f = await fixture({ provider: "grok_bot" });
    try {
      const [chat] = await db.insert(issues).values({
        companyId: f.company.id, title: "Personal chat", status: "in_progress",
        assigneeAgentId: f.agent.id, conversationAgentId: f.agent.id, conversationUserId: f.userId,
        conversationState: "active",
      }).returning();
      const service = issueService(db);
      const send = (body: string) => service.addComment(chat!.id, body, { userId: f.userId }, { clientRequestId: randomUUID() });
      const opening = await send("What is 1 + 2?");
      const before = await send("Reply in words");
      await send("\u00a0/new\n");
      const after = await send("Different conversation");
      const outboxCommentIds = [before.id, after.id];
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.company.id, agentId: f.agent.id, invocationSource: "on_demand",
        status: "succeeded", runtimeMode: "native", nativeIssueId: chat!.id, driverKind: "grok_bot_mcp",
        contextSnapshot: { conversationSessionGeneration: 0, wakeCommentId: opening.id, grokOutboxCarryover: {
          bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration,
          outboxCommentIds, wakeCommentIds: [opening.id],
        } },
      }).returning();
      expect(run!.createdAt.getTime()).toBeGreaterThanOrEqual(after.createdAt.getTime());
      expect(await readGrokOutboxCarryover(db, chat!, f.agent.id, outboxCommentIds))
        .toEqual(new Map([[before.id, [opening.id]]]));
    } finally {
      await f.events.stop();
    }
  });

  it.each([false, true])("keeps messages sent after a pending /new out of Dot feedback (accepted %s)", async accepted => {
    const { f, heartbeat, issueId, assignmentId, call, work, close, status } =
      await startExternalChatAssignment("openai_dot", "What is 1 + 2?", "paperclip", undefined, false, accepted, 25_000);
    try {
      const service = issueService(f.db);
      const send = (body: string) => service.addComment(issueId, body, { userId: f.userId }, { clientRequestId: randomUUID() });
      const before = await send("Reply in words");
      const reset = await send("/new");
      const after = await send("Different conversation");
      const references = async () => (await f.broker.mailbox(f.principal)).items
        .filter(item => item.assignmentId === assignmentId && item.kind === "follow_up")
        .map(item => item.references.commentId);
      if (accepted) {
        await f.tickDotEvents();
        expect(await references()).toEqual([before.id]);
      }
      await deliverConversationComments(f.db, (await service.getById(issueId))!, heartbeat.wakeup);
      const outcome = accepted
        ? await call("paperclip_dot_tool", {
          assignmentId, requestId: randomUUID(), name: "paperclip_finish",
          arguments: { reportedWorkDisposition: "completed", summary: "Three.",
            completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
              criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
              remainingWork: [] }, evidence: [], verification: [] },
        })
        : await call("paperclip_dot_accept", { assignmentId, requestId: randomUUID() });
      expect(accepted ? outcome : outcome.feedback).toMatchObject({
        status: "feedback_required", comments: [{ id: before.id, body: before.body }],
      });
      expect(await references()).toEqual([before.id]);
      if (accepted) {
        const requestId = randomUUID();
        const read = await call("paperclip_dot_tool", { assignmentId, requestId, name: "get_task_history", arguments: {} });
        const receipt = read.status === "pending" ? await vi.waitFor(async () => {
          const result = await status(requestId);
          expect(result.status).toBe("completed");
          return result;
        }, { timeout: 10_000 }) : read;
        expect(receipt).toMatchObject({ isError: false, result: {
          comments: expect.arrayContaining([expect.objectContaining({ id: before.id })]),
        } });
      }
      const queued = await f.db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.company.id),
        inArray(agentWakeupRequests.idempotencyKey, [reset, after].map(row => `conversation-comment:${row.id}`)),
      ));
      expect(queued).toHaveLength(2);
      for (const wake of queued) {
        expect(wake).toMatchObject({ status: "deferred_issue_execution", runId: null });
        expect(wake.payload).not.toHaveProperty("dotAssignmentFollowUp");
      }
    } finally {
      await close();
    }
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
});
