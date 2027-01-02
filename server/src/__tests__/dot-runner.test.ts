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
import { assets, authUsers, budgetPolicies, costEvents, grokBotRoutines, grokBotDispatches, agents, companies, companyMemberships, principalPermissionGrants, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, heartbeatRuns, mcpOauthGrants, mcpOauthTokens, issueAttachments, activityLog, agentWakeupRequests, issueComments, issueRecoveryActions, issueTreeHolds, issues, nativeRunResults, nativeRunFinalizations, mcpEventDeliveries, mcpEventSubscriptions, issueThreadInteractions } from "@paperclipai/db";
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
import { deliverConversationComments, renderAgentChatDirective } from "../services/agent-conversations.js";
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
import { boardChat, db, externalUrl, fixture, gateway, grokTestClient, holdGrokOperation as holdDotRunnerOperation, offeredNativeReview, offeredWork, root, startExternalChatAssignment, startGrokChatAssignment, startRunnerTestServer, temporary, uploadGrantUrl, useDotRunnerHarness } from "./helpers/dot-runner-harness.js";

describe("durable Dot Runner integration", () => {
  useDotRunnerHarness();

  function captureAgentCalls() {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const manager = new AsyncLocalStorageContextManager().enable();
    const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    onTestFinished(async () => {
      trace.disable();
      context.disable();
      manager.disable();
      if (previousEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previousEndpoint;
      await provider.shutdown();
    });
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector.test";
    expect(context.setGlobalContextManager(manager)).toBe(true);
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    return () => exporter.getFinishedSpans().filter(span => span.name === "mcp.agent.call");
  }

  it("links both inline Grok wake acknowledgments and the short reply to one authorized run", async () => {
    const calls = captureAgentCalls();
    const { assignment, assignmentId, call, work, close, heartbeat } = await startGrokChatAssignment(
      "What is 58 minus 16?", { includeAssignment: true, accept: false },
    );
    try {
      await call("paperclip_grok_tool", { ...work.replyCall, arguments: { ...work.replyCall.arguments, summary: "42" } });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" });
      const runHash = createHash("sha256").update(assignment.runId).digest("hex").slice(0, 12);
      const observed = calls().map(span => span.attributes);
      expect(observed.every(entry => entry["paperclip.mcp.inbox_assignment_view"] === undefined)).toBe(true);
      const expected = {
        "paperclip.task.run.run_id": runHash,
        "paperclip.mcp.request_to_call_ms": expect.any(Number),
      };
      const wake = { ...expected, "paperclip.mcp.tool": "paperclip_grok_ack_wake", "paperclip.mcp.offer_ms": expect.any(Number) };
      expect(observed.filter(entry => entry["paperclip.mcp.tool"] === "paperclip_grok_ack_wake")).toMatchObject([wake, wake]);
      expect(observed.filter(entry => entry["paperclip.mcp.tool"] === "paperclip_grok_tool")).toMatchObject([
        { ...expected, "paperclip.mcp.short_reply_ms": expect.any(Number) },
      ]);
      expect(JSON.stringify(observed)).not.toContain(assignment.runId);
      expect(JSON.stringify(observed)).not.toContain(assignmentId);
    } finally {
      await close();
    }
  }, 60_000);

  it("negotiates the smaller Dot direct-chat view without changing the ordinary read", async () => {
    const prompt = "What is 58 minus 16? Answer in one line.";
    const { f, assignment, assignmentId, call, close } = await startExternalChatAssignment(
      "openai_dot", prompt, "paperclip", undefined, false, false,
    );
    try {
      const calls = captureAgentCalls();
      const listed = await createDotRunnerMcpTools(db, undefined, undefined, async () => {
        throw new Error("Unexpected direct dispatch");
      }).listTools(f.principal);
      expect(listed.map(tool => tool.name)).toContain("paperclip_dot_create_task");
      expect(listed.filter(tool => tool.name.startsWith("paperclip_dot_") && tool.annotations.openWorldHint).map(tool => tool.name))
        .toEqual(["paperclip_dot_tool"]);
      const named = listed.find(tool => tool.name === "paperclip_dot_inbox");
      expect(named?.inputSchema.properties).toHaveProperty("assignmentView.const", "compact_direct_chat");
      const read = await call("paperclip_dot_read", { assignmentId });
      expect(read).not.toHaveProperty("offerView");
      const inbox = (args: Record<string, unknown>) => call.send("paperclip_dot_inbox", args);
      const legacy = await inbox({ includeAssignment: true });
      const options = { includeAssignment: true, assignmentView: "compact_direct_chat" };
      const optedIn = await inbox(options);
      const page = optedIn.body.result.structuredContent.result;
      expect(JSON.parse(optedIn.body.result.content[0].text)).toEqual(optedIn.body.result.structuredContent);
      const compact = page.pendingOffer.assignment;
      expect(legacy.body.result.structuredContent.result.pendingOffer.assignment).toEqual(read);
      expect(compact).toEqual({
        ...read, offerView: "compact_direct_chat", text: expect.any(String),
      });
      expect(Buffer.byteLength(optedIn.text)).toBeLessThan(Buffer.byteLength(legacy.text) * 0.8);
      const fullModel = JSON.parse(read.text);
      const compactModel = JSON.parse(compact.text);
      const { reference } = renderAgentChatDirective(f.company.issuePrefix);
      const [before, after] = fullModel.task.prompt.split(reference);
      expect(after).toBeDefined();
      expect(compactModel).toEqual({ ...fullModel, task: { ...fullModel.task, prompt: expect.any(String) } });
      expect(compactModel.task.prompt.startsWith(before)).toBe(true);
      expect(compactModel.task.prompt.endsWith(after)).toBe(true);
      expect(compactModel.task.prompt).toContain("## Fresh session handoff");
      expect(compactModel.task.prompt).toContain(prompt);
      expect(compactModel.task.prompt).toContain("read the full assignment after acceptance");
      expect(compactModel.task.prompt).toContain("Use task identifiers or titles and people’s and agents’ names");
      expect(compactModel.task.prompt).toContain("Never show a raw ID unless the user asked for it");
      expect(compactModel.task.prompt).toContain(`/${f.company.issuePrefix}/issues/<identifier>`);
      expect(compactModel.task.prompt).toContain(`/${f.company.issuePrefix}/agents/<urlKey or id>`);
      expect(compactModel.task.prompt).toContain("if the name lookup is deferred, read the full assignment after acceptance");

      const referenceOnly = await inbox({ assignmentView: "compact_direct_chat" });
      expect(referenceOnly.body.result.structuredContent.result.pendingOffer).not.toHaveProperty("assignment");
      expect(await call("paperclip_dot_read", { assignmentId })).toEqual(read);
      const setProjection = (text: string) => f.db.update(dotRunnerAssignments)
        .set({ projection: { ...assignment.projection, text } }).where(eq(dotRunnerAssignments.id, assignmentId));
      try {
        const mismatched = { ...fullModel, task: { ...fullModel.task, title: "Different admitted title" } };
        const changedGuide = { ...fullModel, task: {
          ...fullModel.task, prompt: fullModel.task.prompt.replace(reference, "A changed guide."),
        } };
        const quotedGuide = { ...fullModel, task: {
          ...fullModel.task, prompt: `${prompt}\n\n${before.slice(before.lastIndexOf("\n- Title: "))}${reference}\n\n`,
        } };
        for (const model of [mismatched, changedGuide, quotedGuide]) {
          await setProjection(JSON.stringify(model));
          const expected = await call("paperclip_dot_read", { assignmentId });
          expect((await inbox(options)).body.result.structuredContent.result.pendingOffer.assignment).toEqual(expected);
        }
        await setProjection(JSON.stringify({ ...fullModel, task: { ...fullModel.task, prompt: "[REDACTED]" } }));
        const restricted = await inbox(options);
        expect(restricted.body.result.structuredContent.result.pendingOffer).toMatchObject({ assignmentId });
        expect(restricted.body.result.structuredContent.result.pendingOffer).not.toHaveProperty("assignment");
      } finally {
        await setProjection(assignment.projection.text as string);
      }
      const entries = calls().filter(span => span.attributes["paperclip.mcp.tool"] === "paperclip_dot_inbox");
      const runHash = createHash("sha256").update(assignment.runId).digest("hex").slice(0, 12);
      expect(entries.map(({ attributes }) => [
        attributes["paperclip.task.run.run_id"], attributes["paperclip.mcp.include_assignment"],
        attributes["paperclip.mcp.inbox_offer"], attributes["paperclip.mcp.inbox_assignment_view"],
      ])).toEqual([
        [runHash, true, "inline", "ordinary"],
        [runHash, true, "inline", "compact"],
        [runHash, false, "reference", undefined],
        [runHash, true, "inline", "compact_fallback"],
        [runHash, true, "inline", "compact_fallback"],
        [runHash, true, "inline", "compact_fallback"],
        [runHash, true, "reference", "compact_reference"],
      ]);
      const attributes = JSON.stringify(entries.map(span => span.attributes));
      for (const value of [assignmentId, assignment.runId, prompt, "A changed guide."]) {
        expect(attributes).not.toContain(value);
      }
      expect(await f.db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignmentId))).toEqual([]);
    } finally {
      await close();
    }
  }, 60_000);

  it("correlates only authorized Dot MCP work under unsampled HTTP ingress", async () => {
    const taskId = randomUUID();
    const readId = randomUUID();
    const heldRead = holdDotRunnerOperation(readId);
    const { f, assignment, assignmentId, heartbeat, work, close } = await startExternalChatAssignment(
      "openai_dot", async ({ db, company, userId }, app) => {
        app.use("/api", issueRoutes(db, createStorageService(createLocalDiskStorageProvider(root))));
        await db.insert(issues).values({
          id: taskId, companyId: company.id, createdByUserId: userId, status: "done", title: "Synthetic report",
        });
        return "Check the status of a task and reply here.";
      }, "paperclip", undefined, false, false, 25_000, heldRead.install,
    );

    const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
    const agentHash = hash(f.agent.id);
    const runHash = hash(assignment.runId);
    try {
      const calls = captureAgentCalls();
      const ingress = express();
      ingress.use((_req, _res, next) => context.with(trace.setSpanContext(ROOT_CONTEXT, {
        traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: TraceFlags.NONE, isRemote: true,
      }), next));
      const client = grokTestClient(f, ingress);
      const unboundId = randomUUID();
      const denied = await client.send("paperclip_dot_accept", { assignmentId: unboundId, requestId: randomUUID() });
      expect(denied.body.result).toMatchObject({ isError: true });
      const page = await client("paperclip_dot_inbox", { after: 0 });
      expect(page.pendingOffer).toMatchObject({ assignmentId });
      expect(page.pendingOffer).not.toHaveProperty("assignment");
      const retry = await client("paperclip_dot_inbox", { after: page.nextCursor, includeAssignment: true });
      expect(retry).toMatchObject({ items: [], pendingOffer: { assignment: { assignmentId, status: "offered" } } });
      expect(await client("paperclip_dot_read", { assignmentId })).toMatchObject({ status: "offered" });

      const observe = async (requestId: string, state: Record<string, unknown>) => vi.waitFor(async () => {
        const result = await client("paperclip_dot_operation_status", { assignmentId, requestId });
        expect(result).toMatchObject(state);
        return result;
      }, { timeout: 8_000 });
      const acceptId = randomUUID();
      const accepted = await client("paperclip_dot_accept", { assignmentId, requestId: acceptId });
      if (accepted.status !== "accepted") await observe(acceptId, { status: "accepted" });
      expect(await client("paperclip_dot_read", { assignmentId })).toMatchObject({ status: "accepted" });
      const reading = client("paperclip_dot_tool", { assignmentId, requestId: readId, name: "get_task", arguments: { taskId } });
      try {
        await heldRead.waitForForward();
        expect(await client("paperclip_dot_operation_status", { assignmentId, requestId: readId })).toEqual({
          status: "reserved", assignmentId, requestId: readId, message: expect.stringContaining("paperclip_dot_operation_status"),
        });
      } finally {
        heldRead.release();
      }
      const result = await reading;
      const completed = { status: "completed", isError: false };
      const read = result.status === "pending" ? await observe(readId, completed) : result;
      expect(read).toMatchObject({ ...completed, result: { ok: true, data: { id: taskId, status: "done" } } });
      expect(await client("paperclip_dot_inbox", { after: 0 })).toHaveProperty("items");

      const spans = calls();
      const entries = (tool: string) => spans.filter(span => span.attributes["paperclip.mcp.tool"] === `paperclip_dot_${tool}`);
      expect(entries("read").map(span => span.attributes)).toEqual(["offered", "accepted"].map(status => ({
        "paperclip.mcp.tool": "paperclip_dot_read",
        "paperclip.mcp.request_to_call_ms": expect.any(Number),
        "paperclip.mcp.agent_hash": agentHash,
        "paperclip.task.run.run_id": runHash,
        "paperclip.mcp.outcome": "completed",
        "paperclip.mcp.read_status": status,
      })));
      expect(entries("accept")).toMatchObject([
        { attributes: {
          "paperclip.mcp.tool": "paperclip_dot_accept", "paperclip.mcp.agent_hash": agentHash, "paperclip.mcp.outcome": "rejected",
        }, status: { code: 2 } },
        { attributes: {
          "paperclip.mcp.agent_hash": agentHash, "paperclip.task.run.run_id": runHash,
          "paperclip.mcp.outcome": accepted.status === "accepted" ? "completed" : "pending",
        } },
      ]);
      expect(entries("accept")[0]?.attributes["paperclip.task.run.run_id"]).toBeUndefined();
      expect(entries("tool")).toMatchObject([{ attributes: {
        "paperclip.mcp.agent_hash": agentHash, "paperclip.task.run.run_id": runHash,
        "paperclip.mcp.outcome": result.status === "pending" ? "pending" : "completed",
      } }]);
      expect(entries("operation_status")).toEqual(expect.arrayContaining([expect.objectContaining({
        attributes: expect.objectContaining({
          "paperclip.mcp.agent_hash": agentHash, "paperclip.task.run.run_id": runHash, "paperclip.mcp.outcome": "pending",
        }),
        status: { code: 0 },
      })]));
      const inbox = {
        "paperclip.mcp.tool": "paperclip_dot_inbox", "paperclip.mcp.agent_hash": agentHash,
        "paperclip.mcp.outcome": "completed", "paperclip.mcp.request_to_call_ms": expect.any(Number),
      };
      expect(entries("inbox").map(span => span.attributes)).toEqual([
        { ...inbox, "paperclip.task.run.run_id": runHash, "paperclip.mcp.include_assignment": false, "paperclip.mcp.inbox_offer": "reference" },
        { ...inbox, "paperclip.task.run.run_id": runHash, "paperclip.mcp.include_assignment": true,
          "paperclip.mcp.inbox_offer": "inline", "paperclip.mcp.inbox_assignment_view": "ordinary" },
        { ...inbox, "paperclip.mcp.include_assignment": false, "paperclip.mcp.inbox_offer": "none" },
      ]);
      expect(spans.every(span => !span.parentSpanContext && !span.events.length)).toBe(true);
      expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain(unboundId);

      const finishId = randomUUID();
      const reportId = randomUUID();
      const finish = () => client("paperclip_dot_finish", { assignmentId, requestId: finishId, reportRequestId: reportId,
        report: { name: "paperclip_finish", arguments: { summary: "Done", reportedWorkDisposition: "completed",
          completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
            remainingWork: [] }, evidence: [], verification: [] } },
      });
      let finished = await finish();
      if (finished.phase === "report" && finished.status === "pending") {
        await observe(reportId, completed);
        finished = await finish();
      }
      expect(finished).toMatchObject({ phase: "finish", status: expect.stringMatching(/^(pending|completed)$/) });
      await observe(finishId, { status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
    } finally {
      await close();
    }
  }, 60_000);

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

  it("keeps scoped Dot events on tenant OAuth when the Cloud personal broker is configured", async () => {
    const f = await fixture({ cloudOrigin: "https://cloud-broker.example" });
    expect(f.verifications()).toBe(1);
    expect(f.received.at(-1)?.data.kind).toBe("readiness_challenge");
    await f.broker.revoke(f.company.id, f.agent.id, f.userId);
    await expect(f.events.subscribe(f.principal, f.subscription)).rejects.toThrow();
  }, 30000);

  async function activeDotCallbackOffer(f: Awaited<ReturnType<typeof fixture>>) {
    const work = await offeredWork(f);
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "Dot callback task", status: "in_progress", assigneeAgentId: f.agent.id,
      checkoutRunId: work.run.id, executionRunId: work.run.id,
    }).returning();
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: task!.id,
      nativeSessionId: work.assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, work.run.id));
    return work;
  }

  it("delivers a ready Dot offer and a concurrent manual event test without rechecking setup", async () => {
    const f = await fixture();
    await activeDotCallbackOffer(f);
    const queries: string[] = [];
    const measured = drizzle(db.$client, { schema: db._.fullSchema, logger: { logQuery: sql => queries.push(sql) } }) as typeof db;
    const select = measured.select.bind(measured);
    let requested = false;
    vi.spyOn(measured, "select").mockImplementation(fields => {
      const builder = select(fields);
      if (fields?.item === dotMailboxItems) {
        const from = builder.from.bind(builder);
        vi.spyOn(builder, "from").mockImplementation(table => {
          const mailboxRead = from(table);
          const execute = mailboxRead.execute.bind(mailboxRead);
          vi.spyOn(mailboxRead, "execute").mockImplementation(async () => {
            if (!requested) {
              requested = true;
              await f.broker.challenge(f.company.id, f.agent.id);
            }
            return execute();
          });
          return mailboxRead;
        });
      }
      return builder;
    });
    const calls: string[] = [];
    const worker = createPublicMcpEvents(measured, f.oauth, async () => { throw new Error("Unexpected direct dispatch"); }, {
      enableDotRunner: true,
      fetch: async (_url, init) => {
        const { data } = JSON.parse(String(init.body));
        if (data.bindingId === f.snapshot.bindingId) calls.push(data.kind);
        return new Response(null, { status: 204 });
      },
    });
    try {
      await worker.tick({ after: null, ids: [`binding:${f.snapshot.bindingId}`] });
      expect(requested).toBe(true);
      expect(calls.toSorted()).toEqual(["assignment", "readiness_challenge"]);
      const locks = queries.filter(query => /from "dot_agent_bindings".*for update/i.test(query));
      expect(locks).toEqual([]);
      await worker.tick({ after: null, ids: [`binding:${f.snapshot.bindingId}`] });
      expect(calls.toSorted()).toEqual(["assignment", "readiness_challenge"]);
      const item = (await f.broker.mailbox(f.principal)).items.findLast(row => row.kind === "readiness_challenge");
      await expect(f.broker.confirmChallenge(f.principal, String(item?.references.challenge))).resolves.toMatchObject({ status: "ready" });
    } finally {
      await worker.stop();
    }
  });

  it("sends only the current event test when an older challenge expired before delivery", async () => {
    const f = await fixture();
    const bindingId = f.snapshot.bindingId;
    await f.broker.challenge(f.company.id, f.agent.id);
    await db.update(dotAgentBindings).set({ challengeExpiresAt: new Date(0) }).where(eq(dotAgentBindings.id, bindingId));
    await f.broker.challenge(f.company.id, f.agent.id);
    const latest = (await f.broker.mailbox(f.principal)).items.findLast(row => row.kind === "readiness_challenge");
    const before = f.received.length;
    await f.tickDotEvents();
    expect(f.received.slice(before).map(event => event.data.mailboxItemId)).toEqual([latest!.id]);
  });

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

  it("retires only the disconnected Dot subscription and its deliveries from idle history", async () => {
    const f = await fixture();
    const other = await fixture({ company: f.company });
    const subscriptions = () => db.select({ id: mcpEventSubscriptions.id, bindingId: mcpEventSubscriptions.bindingId })
      .from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.companyId, f.company.id));
    const before = await subscriptions();
    const id = before.find(row => row.bindingId === f.snapshot.bindingId)!.id;
    const sibling = before.find(row => row.bindingId === other.snapshot.bindingId)!;
    const deliveries = () => db.select().from(mcpEventDeliveries).where(eq(mcpEventDeliveries.subscriptionId, id));
    const [delivery] = await deliveries();
    await db.update(mcpEventDeliveries).set({ finishedAt: null }).where(eq(mcpEventDeliveries.id, delivery!.id));
    const subscriptionCheck = idleMcpHistoryChecks.find(row => row.reason === "mcp_event_subscriptions")!;
    const deliveryCheck = idleMcpHistoryChecks.find(row => row.reason === "mcp_event_deliveries")!;
    const subscriptionBlockers = () => db.execute(sql`${sql.raw(subscriptionCheck.query)} AND s.id = ${id}`);
    const deliveryBlockers = () => db.execute(sql`${sql.raw(deliveryCheck.query)} AND d.id = ${delivery!.id}`);
    const schedule = () => readIdleMcpEventSchedule(db, {
      now: Date.now(), coveredGrantIds: [other.principal.grant.id],
      personal: { reconciled: true, revision: "personal" }, dot: { reconciled: true, revision: "dot" },
    });
    expect(await subscriptionBlockers()).toHaveLength(1);
    expect(await deliveryBlockers()).toHaveLength(1);
    expect(await schedule()).toMatchObject({ blocked: true });

    await f.broker.revoke(f.company.id, f.agent.id, f.userId);
    expect(await subscriptions()).toEqual([sibling]);
    expect(await deliveries()).toEqual([]);
    expect(await subscriptionBlockers()).toHaveLength(0);
    expect(await deliveryBlockers()).toHaveLength(0);
    expect(await schedule()).toMatchObject({ blocked: false, deadlines: [] });
    await expect(f.oauth.authenticate(f.tokens.access_token)).rejects.toThrow();
    await expect(f.events.subscribe(f.principal, f.subscription)).rejects.toThrow();
    await expect(other.events.subscribe(other.principal, other.subscription)).resolves.toMatchObject({ id: sibling.id });
    expect(await subscriptions()).toEqual([sibling]);
  });

  it("delivers a sibling Dot event when a scanned subscription is removed before insertion", async () => {
    const first = await fixture();
    const second = await fixture({ company: first.company });
    const byBinding = await db.select({ id: mcpEventSubscriptions.id, bindingId: mcpEventSubscriptions.bindingId })
      .from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.companyId, first.company.id)).orderBy(mcpEventSubscriptions.id);
    const [removed, sibling] = byBinding;
    await first.broker.challenge(first.company.id, first.agent.id);
    await second.broker.challenge(second.company.id, second.agent.id);
    const called: string[] = [];
    const worker = createPublicMcpEvents(db, first.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
      enableDotRunner: true,
      fetch: async (_url, init) => {
        called.push(JSON.parse(String(init.body)).data.bindingId);
        return new Response(null, { status: 204 });
      },
    });
    try {
      const { scan } = await db.transaction(async tx => {
        await tx.select({ id: mcpEventSubscriptions.id }).from(mcpEventSubscriptions)
          .where(eq(mcpEventSubscriptions.id, removed!.id)).for("update");
        const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const scan = worker.tick({ after: null, ids: [removed!.id, sibling!.id] })
          .then(() => ({ done: true }), error => ({ error }));
        await vi.waitFor(async () => {
          const [state] = await db.execute<{ waiting: boolean }>(sql`select exists (
            select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
              and query ilike '%mcp_event_%' and ${holder!.pid}=any(pg_blocking_pids(pid))
          ) as waiting`);
          expect(state?.waiting).toBe(true);
        }, { timeout: 5000, interval: 20 });
        await tx.delete(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.id, removed!.id));
        return { scan };
      });
      expect(await scan).toEqual({ done: true });
      expect(called).toEqual([sibling!.bindingId]);
    } finally {
      await worker.stop();
    }
  });

  it("sweeps historical revoked Dot subscriptions in bounded reconciliation batches", async () => {
    const first = await fixture();
    const second = await fixture({ company: first.company });
    const live = await fixture({ company: first.company });
    const subscription = async (bindingId: string) => (await db.select().from(mcpEventSubscriptions)
      .where(eq(mcpEventSubscriptions.bindingId, bindingId)))[0]!;
    const firstSubscription = await subscription(first.snapshot.bindingId);
    const secondSubscription = await subscription(second.snapshot.bindingId);
    const liveSubscription = await subscription(live.snapshot.bindingId);
    const [delivery] = await db.select().from(mcpEventDeliveries).where(eq(mcpEventDeliveries.subscriptionId, firstSubscription.id));
    await first.broker.revoke(first.company.id, first.agent.id, first.userId);
    await second.broker.revoke(second.company.id, second.agent.id, second.userId);

    const ids = Array.from({ length: 21 }, () => randomUUID());
    const inconsistent = { ...firstSubscription, id: randomUUID(), grantId: live.principal.grant.id };
    onTestFinished(async () => {
      await db.delete(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.id, inconsistent.id));
    });
    await db.insert(mcpEventSubscriptions).values([
      ...ids.map((id, index) => ({ ...(index < 11 ? firstSubscription : secondSubscription), id })),
      inconsistent,
    ]);
    await db.insert(mcpEventDeliveries).values({ ...delivery!, id: randomUUID(), subscriptionId: ids[0]!, finishedAt: null });
    const historical = () => db.select({ id: mcpEventSubscriptions.id }).from(mcpEventSubscriptions).where(inArray(mcpEventSubscriptions.id, ids));
    await live.tickDotEvents();
    expect(await historical()).toHaveLength(21);
    const register = vi.fn<ReturnType<typeof createDeliveryWorkCoordinator>["register"]>();
    live.events.start({ register });
    const task = register.mock.calls[0]![1];
    const disabled = vi.spyOn(live.oauth, "isEnabled").mockResolvedValue(false);
    const signal = new AbortController().signal;
    try {
      await task.run(signal);
      expect(await historical()).toHaveLength(1);
      expect(task.nextRunAt?.()).toEqual(expect.any(Number));
      await task.run(signal);
      expect(await historical()).toEqual([]);
      expect(task.nextRunAt?.()).toBeNull();
    } finally {
      disabled.mockRestore();
    }
    expect(await db.select().from(mcpEventDeliveries).where(inArray(mcpEventDeliveries.subscriptionId, ids))).toEqual([]);
    expect(await db.select({ id: mcpEventSubscriptions.id }).from(mcpEventSubscriptions)
      .where(eq(mcpEventSubscriptions.companyId, first.company.id)).orderBy(mcpEventSubscriptions.id))
      .toEqual([liveSubscription.id, inconsistent.id].toSorted().map(id => ({ id })));
  });

  it("cannot restore a disconnected Dot subscription after an in-flight callback verification", async () => {
    const f = await fixture();
    const verifying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
      enableDotRunner: true,
      fetch: async (_url, init) => {
        verifying.resolve();
        await release.promise;
        return Response.json({ challenge: JSON.parse(String(init.body)).challenge });
      },
    });
    const renewed = worker.subscribe(f.principal, f.subscription).then(result => ({ result }), error => ({ error }));
    try {
      await verifying.promise;
      await f.broker.revoke(f.company.id, f.agent.id, f.userId);
      release.resolve();
      expect(await renewed).toHaveProperty("error");
      expect(await db.select().from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId))).toEqual([]);
    } finally {
      release.resolve();
      await renewed;
      await worker.stop();
    }
  });

  it("locks the Dot binding before updating the event subscription during a concurrent disconnect", async () => {
    const f = await fixture();
    const bindingId = f.snapshot.bindingId;
    const { renewed, disconnected } = await db.transaction(async tx => {
      await tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings).where(eq(dotAgentBindings.id, bindingId)).for("update");
      const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      const waitForBindingWaiters = (count: number) => vi.waitFor(async () => {
        const [state] = await db.execute<{ waiting: number }>(sql`with recursive blocked(pid) as (
          select ${holder!.pid}::integer
          union
          select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
          where a.datname = current_database() and a.wait_event_type = 'Lock'
            and a.query ilike '%dot_agent_bindings%'
        ) select count(*)::integer - 1 as waiting from blocked`);
        expect(state?.waiting).toBe(count);
      }, { timeout: 5000, interval: 20 });
      const renewed = f.events.subscribe(f.principal, f.subscription).then(result => ({ result }), error => ({ error }));
      await waitForBindingWaiters(1);
      await db.transaction(async probe => {
        expect(await probe.select({ id: mcpEventSubscriptions.id }).from(mcpEventSubscriptions)
          .where(eq(mcpEventSubscriptions.bindingId, bindingId)).for("update", { noWait: true })).toHaveLength(1);
      });
      const disconnected = f.broker.revoke(f.company.id, f.agent.id, f.userId).then(() => ({ done: true }), error => ({ error }));
      await waitForBindingWaiters(2);
      return { renewed, disconnected };
    });
    const renewal = await renewed;
    if ("error" in renewal) {
      expect(renewal.error).toMatchObject({ message: "The Dot binding was revoked. Reconnect the agent." });
    } else {
      expect(renewal.result).toMatchObject({ id: expect.any(String) });
    }
    expect(await disconnected).toEqual({ done: true });
    expect(await db.select().from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.bindingId, bindingId))).toEqual([]);
  });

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

  async function liveOffer(options: Parameters<typeof fixture>[0] = {}) {
    const f = await fixture(options);
    const { run, assignment } = await offeredWork(f);
    const companyId = f.company.id;
    const [task] = await db.insert(issues).values({
      companyId, title: "Recover the existing offer", status: "in_progress",
      assigneeAgentId: f.agent.id, executionRunId: run.id,
    }).returning({ id: issues.id });
    const issueId = task!.id;
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issueId,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId, issueId, phase: "observed",
      controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    return { f, run, assignment, issueId };
  }

  it("does not add an assignment inbox anchor to Dot reads", async () => {
    const { f, assignment } = await liveOffer();
    const work = await f.broker.read(f.principal, assignment.id);
    expect(work).not.toHaveProperty("assignmentInboxAfter");
    await f.events.stop();
  }, 30000);

  it.each(["openai_dot", "grok_bot", "claude_duet"] as const)("stops exposing %s offers at the acceptance deadline without fencing accepted work", async provider => {
    const { f, assignment } = await liveOffer({ provider });
    const deadline = Date.now() + 1000;
    const target = eq(dotRunnerAssignments.id, assignment.id);
    const projection = { text: "Private task instructions", tools: [{ operationId: "get_task" }] };
    const [offer] = await db.update(dotRunnerAssignments).set({
      acceptBy: new Date(deadline), expiresAt: new Date(deadline + 1000), projection,
    }).where(target).returning();
    const databaseUrl = externalUrl ?? temporary.connectionString;
    const meteredDb = createDb(databaseUrl);
    const meter = meterDatabaseStatements(meteredDb, databaseUrl);
    const broker = dotRunnerBroker(meteredDb);
    const read = () => broker.read(f.principal, assignment.id);
    const denied = { code: "access_denied", status: 409 };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(deadline - 1);
      await expect(read()).resolves.toMatchObject({ status: "offered", ...projection });
      const requestId = randomUUID();
      const receipts = () => db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignment.id));
      if (provider !== "claude_duet") {
        await expect(broker.operation(f.principal, assignment.id, requestId, "accept", {}, undefined, { deadline: performance.now() }))
          .resolves.toMatchObject({ status: "pending", requestId });
      }
      const before = await receipts();
      vi.setSystemTime(deadline);
      meter.startLog();
      await expect(read()).rejects.toMatchObject(denied);
      const statements = meter.stopLog();
      expect(statements.some(s => s.sql.includes("dot_runner_assignments"))).toBe(true);
      expect(statements.filter(s => !/^\s*select\b/i.test(s.sql) || s.sql.includes("dot_mailbox_items"))).toEqual([]);
      vi.setSystemTime(deadline + 1);
      await expect(read()).rejects.toMatchObject(denied);
      expect(await db.select().from(dotRunnerAssignments).where(target)).toEqual([offer]);
      expect(await receipts()).toEqual(before);
      if (provider !== "claude_duet") {
        await expect(broker.operationStatus(f.principal, assignment.id, requestId)).resolves.toEqual({ status: "reserved", requestId });
      }
      await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: new Date(deadline - 1) }).where(target);
      await expect(read()).resolves.toMatchObject({ status: "accepted", ...projection });
      vi.setSystemTime(deadline + 1000);
      await expect(read()).rejects.toMatchObject(denied);
    } finally {
      vi.useRealTimers();
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
      await f.events.stop();
    }
  }, 30000);

  it.each(["offered", "accepted"] as const)("withholds an expired Grok offer snapshot after waiting for its inbox anchor (%s)", async status => {
    const { f, assignment } = await liveOffer({ provider: "grok_bot" });
    const deadline = Date.now() + 10_000;
    await db.update(dotRunnerAssignments).set({ acceptBy: new Date(deadline) }).where(eq(dotRunnerAssignments.id, assignment.id));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { pending } = await db.transaction(async tx => {
        await tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings).where(eq(dotAgentBindings.id, assignment.bindingId)).for("update");
        const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const pending = f.broker.read(f.principal, assignment.id).then(result => ({ result }), error => ({ error }));
        await vi.waitFor(async () => {
          const [state] = await db.execute<{ waiting: boolean }>(sql`select exists (
            select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'
              and query ilike '%dot_agent_bindings%' and ${holder!.pid}=any(pg_blocking_pids(pid))
          ) as waiting`);
          expect(state?.waiting).toBe(true);
        }, { timeout: 5000, interval: 20 });
        if (status === "accepted") {
          await tx.update(dotRunnerAssignments).set({ status, acceptedAt: new Date(deadline - 1) })
            .where(eq(dotRunnerAssignments.id, assignment.id));
        }
        vi.setSystemTime(deadline);
        return { pending };
      });
      expect(await pending).toMatchObject({ error: { code: "access_denied", status: 409 } });
      if (status === "accepted") {
        await expect(f.broker.read(f.principal, assignment.id)).resolves.toMatchObject({ status, assignmentId: assignment.id });
      }
    } finally {
      vi.useRealTimers();
      await f.events.stop();
    }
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

  it.each(["openai_dot", "grok_bot", "claude_duet"] as const)("retains the %s wake reader only when an external chat needs fallback", async provider => {
    const f = await fixture({ provider }), { run, assignment } = await offeredWork(f);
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
    const context = {
      conversationMode: true, conversationSessionGeneration: chat!.conversationSessionGeneration, source: "issue.comment",
      wakeCommentId: message!.id, wakeCommentIds: [message!.id],
      paperclipWake: {
        commentIds: [message!.id], latestCommentId: message!.id, fallbackFetchNeeded: false, truncated: false,
        comments: [{ id: message!.id, authorType: "user", body: message!.body, bodyTruncated: false, deletedAt: null }],
      },
    };
    await db.update(heartbeatRuns).set({
      status: "running", invocationSource: "on_demand", runtimeMode: "native", nativeIssueId: chat!.id,
      nativeSessionId: assignment.normalizedSessionId, driverKind: `${provider}_mcp`, contextSnapshot: context,
    }).where(eq(heartbeatRuns.id, run.id));
    const immediate = ["get_task_context", "get_task_history"]
      .map(operationId => ({ operationId, inputSchema: { type: "object" } }));
    const deferred = ["paperclip_block", "paperclip_finish", "report_progress", "call_api", "save_api_response"];
    const tools = [...immediate, ...deferred.map(operationId => ({ operationId, inputSchema: { type: "object" } }))];
    const projection = { tools, text: JSON.stringify({ task: { prompt: message!.body } }) };
    const setProjection = (value: (typeof dotRunnerAssignments.$inferInsert)["projection"]) => db.update(dotRunnerAssignments).set({ projection: value })
      .where(eq(dotRunnerAssignments.id, assignment.id));
    await setProjection(projection);
    await db.insert(nativeRunFinalizations).values({
      runId: run.id, companyId: f.company.id, issueId: chat!.id, phase: "observed",
      controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    try {
      const read = () => f.broker.read(f.principal, assignment.id);
      const direct = await read();
      const inbox = (after = 0, includeAssignment = true) =>
        grokTestClient(f)("paperclip_dot_inbox", { after, includeAssignment });
      const expectReferenceOnly = async () => {
        const page = await inbox();
        expect(page.pendingOffer).toMatchObject({ assignmentId: assignment.id });
        expect(page.pendingOffer).not.toHaveProperty("assignment");
        expect(JSON.stringify(page)).not.toContain(message!.body);
        expect(await grokTestClient(f)("paperclip_dot_inbox", {
          after: 0, includeAssignment: true, assignmentView: "compact_direct_chat",
        })).toEqual(page);
      };
      expect(direct).toMatchObject({
        requestOrigin: "paperclip",
        directChatReply: { sender: "pairing_operator", destination: "same_paperclip_chat" },
        assignmentInstructions: expect.stringContaining("without asking the sender again"),
      });
      const toolPrefix = provider === "grok_bot" ? "paperclip_grok" : "paperclip_dot";
      const inboxTool = (await createDotRunnerMcpTools(db).listTools(f.principal))
        .find(tool => tool.name === `${toolPrefix}_inbox`);
      if (provider === "grok_bot") {
        expect(inboxTool?.inputSchema.properties).not.toHaveProperty("includeAssignment");
        expect(inboxTool?.inputSchema.properties).not.toHaveProperty("assignmentView");
        expect(direct.assignmentInstructions).toContain("Do not post a separate reply");
      } else {
        expect(inboxTool?.inputSchema.properties).toHaveProperty("includeAssignment.type", "boolean");
        const legacy = await grokTestClient(f)("paperclip_dot_inbox", { after: 0 });
        expect(await inbox(0, false)).toEqual(legacy);
        expect(legacy.pendingOffer).not.toHaveProperty("assignment");
        const first = await inbox();
        const retry = await inbox(first.nextCursor);
        expect(first.items).toEqual(legacy.items);
        expect(JSON.stringify(first.items)).not.toContain(message!.body);
        expect(first.pendingOffer.assignment).toEqual(JSON.parse(JSON.stringify(direct)));
        expect(retry).toMatchObject({ items: [], nextCursor: first.nextCursor, pendingOffer: first.pendingOffer });
        expect(await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignment.id))).toEqual([]);
        expect(direct.assignmentInstructions).not.toMatch(/read_current_wake_comments|get_task_history/);
        expect(direct).toMatchObject({
          currentMessage: { id: message!.id, text: message!.body }, tools: immediate, deferredToolIds: deferred,
        });
        expect(direct.toolUsageInstructions).not.toContain("search_tasks");
        expect(direct.toolUsageInstructions).not.toMatch(/read_task_document|list_task_documents/);
        await db.update(dotRunnerAssignments).set({ projection: { ...projection, tools: [...tools, { operationId: "search_tasks" }] } })
          .where(eq(dotRunnerAssignments.id, assignment.id));
        const withoutSchema = await read();
        expect(withoutSchema).toMatchObject({ tools: immediate, deferredToolIds: [...deferred, "search_tasks"] });
        expect(withoutSchema.toolUsageInstructions).not.toContain("search_tasks");
        const search = { operationId: "search_tasks", inputSchema: { properties: { query: { type: "string" } } } };
        const uuidOnly = { type: "string", format: "uuid" };
        const uuidGetTask = { operationId: "get_task", inputSchema: { properties: { taskId: uuidOnly } } };
        const documentKey = { type: "string" };
        const legacyReadDocument = { operationId: "read_task_document", inputSchema: {
          properties: { taskId: uuidOnly, key: documentKey },
        } };
        await setProjection({ ...projection, tools: [...tools, search, uuidGetTask, legacyReadDocument] });
        const olderCatalog = await read();
        expect(olderCatalog.toolUsageInstructions).toContain("Use search_tasks when the task identifier is unknown.");
        expect(olderCatalog.toolUsageInstructions).toContain("If a lookup tool requires a task UUID you do not have, use search_tasks with the exact identifier as query.");
        expect(olderCatalog.toolUsageInstructions).toContain("pass only that match's UUID to that tool");
        expect(olderCatalog.toolUsageInstructions).not.toContain("without searching");

        const exactId = { anyOf: [uuidOnly, { type: "string", pattern: ISSUE_REFERENCE_IDENTIFIER_RE.source }] };
        const exactGetTask = { operationId: "get_task", inputSchema: { properties: { taskId: exactId } } };
        const exactReadDocument = { operationId: "read_task_document", inputSchema: {
          properties: { taskId: exactId, key: documentKey },
        } };
        const exactTools = [...tools, search, exactGetTask, exactReadDocument];
        await setProjection({ ...projection, tools: exactTools });
        const exact = await read();
        expect(exact.tools).toEqual([search, exactGetTask, exactReadDocument, ...immediate]);
        expect(exact.toolUsageInstructions).toContain("pass it directly as taskId to get_task without searching");
        expect(exact.toolUsageInstructions).toContain("pass them directly as taskId and key to read_task_document without searching");
        expect(exact.toolUsageInstructions).toContain("Use search_tasks when the task identifier is unknown.");
        expect(exact.toolUsageInstructions).not.toContain("requires a task UUID");
        expect(await read()).toEqual(exact);

        const unknownReadDocument = { ...exactReadDocument, inputSchema: {
          properties: { taskId: { anyOf: [{ type: "string" }] }, key: documentKey },
        } };
        await setProjection({ ...projection, tools: [...tools, exactGetTask, unknownReadDocument] });
        const withoutCapabilities = await read();
        expect(withoutCapabilities.toolUsageInstructions).toContain("pass it directly as taskId to get_task without searching");
        expect(withoutCapabilities.toolUsageInstructions).not.toMatch(/search_tasks|read_task_document|list_task_documents/);
        const redactedText = JSON.stringify({ task: { prompt: "[REDACTED]" } });
        await setProjection({ ...projection, text: redactedText });
        const redacted = await read();
        expect(redacted).toMatchObject({ tools, text: redactedText });
        expect(redacted).not.toHaveProperty("deferredToolIds");
        expect(redacted).not.toHaveProperty("currentMessage");
        expect(JSON.stringify(redacted)).not.toContain(message!.body);
        await expectReferenceOnly();
        await setProjection({ ...projection, tools: exactTools });
        for (const extra of [{ fallbackFetchNeeded: true }, { recovery: { attemptCount: 1 } }, { commentIds: [randomUUID()] }]) {
          await db.update(heartbeatRuns).set({ contextSnapshot: { ...context, paperclipWake: { ...context.paperclipWake, ...extra } } })
            .where(eq(heartbeatRuns.id, run.id));
          const fallback = await read();
          expect(fallback.tools).toEqual(exactTools);
          expect(fallback).not.toHaveProperty("toolUsageInstructions");
          expect(fallback).not.toHaveProperty("currentMessage");
          await expectReferenceOnly();
        }
        await setProjection(projection);
        await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, run.id));
        await db.update(issues).set({ reviewPolicy: "human_only" }).where(eq(issues.id, chat!.id));
        expect((await read()).tools).toEqual(tools);
        await expectReferenceOnly();
        await db.update(issues).set({ reviewPolicy: chat!.reviewPolicy }).where(eq(issues.id, chat!.id));
        await db.update(issueComments).set({ kvLabels: { mode: "structured" } }).where(eq(issueComments.id, message!.id));
        expect((await read()).tools).toEqual(tools);
        await expectReferenceOnly();
        await db.update(issueComments).set({ kvLabels: {} }).where(eq(issueComments.id, message!.id));
      }
      await db.update(issueComments).set({ authorUserId: randomUUID() }).where(eq(issueComments.id, message!.id));
      const otherSender = await read();
      if (provider === "openai_dot") await expectReferenceOnly();
      expect(otherSender).not.toHaveProperty("directChatReply");
      expect(otherSender).not.toHaveProperty("deferredToolIds");
      expect(otherSender).not.toHaveProperty("currentMessage");
      expect(otherSender.tools).toEqual(tools);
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
      if (provider === "openai_dot") await expectReferenceOnly();
    } finally { if (provider === "openai_dot") await f.events.unsubscribe(f.principal, f.subscription); await f.events.stop(); }
  }, 30000);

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
      expect(paired.eventInstructions).toContain("after set to the event's mailboxItemId minus 1");
      expect(paired.eventInstructions).toContain("While accepted work is open, save its cursor");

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

  it("offers the current idle operator renewal and delivers one task after a signed resubscription", async () => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startExternalChatAssignment("openai_dot", async f => {
        const { db, agent, company, snapshot, userId } = f;
        await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agent.id));
        const [original] = await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(Date.now() - 1000) })
          .where(eq(mcpEventSubscriptions.bindingId, snapshot.bindingId)).returning({ id: mcpEventSubscriptions.id });
        const board = express();
        const otherOperator = randomUUID();
        let viewer = userId;
        board.use((req, _res, next) => {
          req.actor = { type: "board", source: "session", userId: viewer, companyIds: [company.id] };
          next();
        });
        board.use("/api", dotRunnerRoutes(db, f.oauth.config.resource));
        const readBoard = async () => (await request(board)
          .get(`/api/companies/${company.id}/agents/${agent.id}/dot-binding`)
          .expect(200).expect("Cache-Control", "no-store")).body;
        const expired = await readBoard();
        expect(expired).toMatchObject({ enabled: true, canConfigureConnection: true, agentStatus: "idle", agentLifecycleState: "ready",
          binding: { id: snapshot.bindingId, companyId: company.id, agentId: agent.id, generation: snapshot.bindingGeneration,
            connected: true, status: "ready", subscriptionExpired: true, subscriptionVerified: false, assignment: null,
            subscriptionRenewalOperatorId: userId } });
        viewer = otherOperator;
        expect((await readBoard()).binding).not.toHaveProperty("subscriptionRenewalOperatorId");
        viewer = userId;
        await db.update(agents).set({ status: "running" }).where(eq(agents.id, agent.id));
        expect((await readBoard()).binding).not.toHaveProperty("subscriptionRenewalOperatorId");
        await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agent.id));
        await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        try {
          expect((await readBoard()).binding).not.toHaveProperty("subscriptionRenewalOperatorId");
        } finally {
          await db.update(mcpOauthGrants).set({ revokedAt: null }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        }

        const readTool = grokTestClient(f);
        expect(await readTool("paperclip_dot_capabilities", {})).toMatchObject({
          provider: "openai_dot", companyId: company.id, agentId: agent.id, responsibleUser: { id: userId },
          ready: false, assignment: null,
        });
        const inbox = await readTool("paperclip_dot_inbox", { after: 0 });
        expect(inbox).toMatchObject({ bindingId: snapshot.bindingId, generation: snapshot.bindingGeneration });
        expect(inbox).not.toHaveProperty("pendingOffer");
        const eventApp = express();
        eventApp.use(express.json());
        eventApp.use(publicMcpIngressRoutes(f.oauth, createPublicMcpExecutor(db, f.oauth, async () => {
          throw new Error("Personal API dispatch forbidden");
        }), f.events, createDotRunnerMcpTools(db)));
        const verifications = f.verifications();
        const renewed = await request(eventApp).post("/mcp/runner")
          .set("Authorization", `Bearer ${f.tokens.access_token}`).set("Accept", "application/json, text/event-stream")
          .set("Mcp-Protocol-Version", "2026-07-28").set("Mcp-Method", "events/subscribe")
          .send({ jsonrpc: "2.0", id: randomUUID(), method: "events/subscribe", params: {
            ...f.subscription, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
          } }).expect(200);
        expect(renewed.body.result).toMatchObject({ id: original!.id, refreshBefore: expect.any(String) });
        expect(f.verifications()).toBe(verifications + 1);
        expect(await readTool("paperclip_dot_capabilities", {})).toMatchObject({ ready: true, assignment: null });
        const ready = await readBoard();
        expect(ready.binding).toMatchObject({ id: snapshot.bindingId, generation: snapshot.bindingGeneration, subscriptionVerified: true, subscriptionExpired: false });
        expect(ready.binding).not.toHaveProperty("subscriptionRenewalOperatorId");
        expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, company.id))).toEqual([]);
        expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agent.id))).toEqual([]);
        return "Read this task and report that event delivery works.";
      }, "task");
    try {
      const reportId = randomUUID();
      const report = await call("paperclip_dot_tool", { assignmentId, requestId: reportId, name: "paperclip_finish", arguments: {
        reportedWorkDisposition: "completed", summary: "Event delivery works.",
        completionClaim: {
          contractRevision: work.completionContract.revision, objectiveSatisfied: true,
          criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
          remainingWork: [],
        }, evidence: [], verification: [],
      } });
      const completed = report.status === "pending" ? await vi.waitFor(async () => {
        const receipt = await status(reportId);
        expect(receipt.status).toBe("completed");
        return receipt;
      }, { timeout: 10_000 }) : report;
      expect(completed).toMatchObject({ status: "completed", isError: false });
      await call("paperclip_dot_finish", { assignmentId, requestId: randomUUID(), result: completed.result.completionReport });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(f.received.filter(event => event.data?.kind === "assignment")).toHaveLength(1);
      expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, f.company.id))).toEqual([{ id: issueId }]);
      expect(await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, f.agent.id))).toEqual([{ status: "succeeded" }]);
      expect(await db.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments)
        .where(eq(dotRunnerAssignments.bindingId, f.snapshot.bindingId))).toEqual([{ id: assignmentId }]);
    } finally { await close(); }
  }, 70_000);

  it.each(["expires while locked", "unsubscribe in flight"] as const)("fails a new Dot chat offer with %s and retries the same question after renewal", async (delivery) => {
    const connection = createDb(externalUrl ?? temporary.connectionString);
    onTestFinished(() => connection.$client.end({ timeout: 1 }));
    const f = await fixture({}, connection);
    const { db, company, agent, snapshot } = f;
    registerAssignedMcpGateway(db, createToolGatewayService(db));
    const heartbeat = heartbeatService(db);
    const broker = dotRunnerBroker(db, { heartbeat });
    let attempted: { runId: string; error: unknown } | undefined;
    const originalPort = broker.port.bind(broker);
    let interrupted = false;
    let sawSubscriptionWait = false;
    const subscriberDb = createDb(externalUrl ?? temporary.connectionString);
    onTestFinished(() => subscriberDb.$client.end({ timeout: 1 }));
    const subscriber = createPublicMcpEvents(subscriberDb, f.oauth, async () => {
      throw new Error("Unexpected personal API call");
    }, { enableDotRunner: true });
    type DispatchResult = ReturnType<ReturnType<typeof originalPort>["dispatch"]>;
    const dispatchAfterSubscriptionChange = async (dispatch: () => DispatchResult) => {
      const subscription = and(eq(mcpEventSubscriptions.companyId, company.id),
        eq(mcpEventSubscriptions.bindingId, snapshot.bindingId));
      const expires = delivery === "expires while locked";
      const [expiring] = expires ? await db.update(mcpEventSubscriptions)
        .set({ expiresAt: sql`clock_timestamp() + interval '3 seconds'` }).where(subscription)
        .returning({ expiresAt: mcpEventSubscriptions.expiresAt }) : [];
      const held = Promise.withResolvers<number>();
      const commit = Promise.withResolvers<void>();
      const transaction = subscriberDb.transaction.bind(subscriberDb);
      const wrap = vi.spyOn(subscriberDb, "transaction").mockImplementation(operation => transaction(async tx => {
        const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const result = await operation(tx);
        held.resolve(backend!.pid);
        await commit.promise;
        return result;
      }));
      const changing = expires ? subscriberDb.transaction(async tx => {
        await tx.select({ id: mcpEventSubscriptions.id }).from(mcpEventSubscriptions).where(subscription).for("update");
      }) : subscriber.unsubscribe(f.principal, f.subscription);
      let dispatchSettled = false;
      let offering: DispatchResult;
      try {
        const pid = await Promise.race([held.promise, changing.then(() => {
          throw new Error("Subscription transaction finished before the offer test");
        })]);
        offering = dispatch().finally(() => { dispatchSettled = true; });
        void offering.catch(() => {});
        await vi.waitFor(async () => {
          if (dispatchSettled) return;
          const expiresAt = expiring?.expiresAt.toISOString() ?? null;
          const [waiting] = await db.execute<{ beganBeforeExpiry: boolean }>(sql`
            select (${expiresAt}::timestamptz is null or query_start < ${expiresAt}::timestamptz) as "beganBeforeExpiry"
            from pg_stat_activity
            where ${pid} = any(pg_blocking_pids(pg_stat_activity.pid))
          `);
          expect(waiting).toEqual({ beganBeforeExpiry: true });
          sawSubscriptionWait = true;
        }, { timeout: 5_000 });
        if (sawSubscriptionWait && expiring) {
          await vi.waitFor(async () => {
            const [row] = await db.execute<{ expired: boolean }>(sql`
              select clock_timestamp() >= ${expiring.expiresAt.toISOString()}::timestamptz as expired`);
            expect(row?.expired).toBe(true);
          }, { timeout: 5_000 });
        }
      } finally {
        commit.resolve();
        try {
          await changing;
        } finally {
          wrap.mockRestore();
        }
      }
      return offering;
    };
    const spy = vi.spyOn(broker, "port").mockImplementation(execution => {
      const port = originalPort(execution);
      return { ...port, dispatch: async event => {
        if (interrupted || event.payload.kind === "authority_revoked") return port.dispatch(event);
        interrupted = true;
        try {
          const decision = await dispatchAfterSubscriptionChange(() => port.dispatch(event));
          attempted = { runId: execution.binding.runId, error: null };
          return decision;
        } catch (error) {
          attempted = { runId: execution.binding.runId, error };
          throw error;
        }
      } };
    });

    const app = express();
    const runtime = startRunnerTestServer(app);
    const originalSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    app.use("/api", coordinationRoutes(db, { heartbeat }));
    app.use(errorHandler);
    const board = express();
    board.use(express.json());
    board.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", userId: f.userId, companyIds: [company.id] };
      next();
    });
    board.use("/api", agentRoutes(db, {}));
    board.use("/api", dotRunnerRoutes(db));
    board.use(errorHandler);

    try {
      await runtime.listening;
      const chat = await issueService(db).create(company.id, {
        title: "Chat with Dot", assigneeAgentId: agent.id, conversationAgentId: agent.id,
        conversationUserId: f.userId, createdByUserId: f.userId, conversationState: "waiting", status: "in_review",
      });
      const message = (await boardChat(f, chat.id).send("What is ten plus one? Reply with just the number.")).body;
      const stopped = await vi.waitFor(() => {
        expect(attempted).toBeDefined();
        return attempted!;
      }, { timeout: 20_000 });
      expect(sawSubscriptionWait).toBe(true);
      expect(stopped.error).toMatchObject({ code: "configuration_incomplete" });
      const failed = await vi.waitFor(async () => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, stopped.runId));
        expect(run).toMatchObject({
          status: "failed", errorCode: "configuration_incomplete",
          error: expect.stringContaining("event subscription expired"),
          resultJson: { configurationIncomplete: { reason: "dot_subscription_expired" } },
        });
        return run!;
      }, { timeout: 15_000 });
      await heartbeat.waitForRunExecutionDrain(failed.id, { timeoutMs: 8_000 });
      expect(classifyContinuationFailure(failed)).toMatchObject({ kind: "non_retryable" });
      expect(await taskInterruptionPresentation(db, chat)).toMatchObject({
        state: "failed", canRetry: true, observedRunId: failed.id,
        retryWait: { reason: "dot_subscription_expired", message: expect.stringContaining("Copy renewal prompt") },
      });
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.bindingId, snapshot.bindingId))).toEqual([]);
      expect(await db.select().from(dotMailboxItems)
        .where(and(eq(dotMailboxItems.bindingId, snapshot.bindingId), eq(dotMailboxItems.kind, "assignment")))).toEqual([]);
      expect((await db.select({ executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, chat.id)))[0]?.executionRunId).toBeNull();
      expect(f.received.filter(event => event.data?.kind === "assignment")).toHaveLength(0);
      const actions = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, company.id), eq(issueRecoveryActions.sourceIssueId, chat.id),
        eq(issueRecoveryActions.status, "active"),
      ));
      expect(actions).toContainEqual(expect.objectContaining({
        kind: "configuration_validation", ownerType: "board",
        fingerprint: `source_scoped_recovery:${company.id}:${chat.id}:configuration_incomplete:dot_subscription_expired:${agent.id}`,
        evidence: expect.objectContaining({ configurationIncompleteReason: "dot_subscription_expired" }),
        nextAction: expect.stringContaining("Copy renewal prompt"),
      }));
      await request(board).get(`/api/companies/${company.id}/agents/${agent.id}/dot-binding`).expect(200).expect(({ body }) => {
        expect(body).toMatchObject({ agentStatus: "idle", binding: {
          id: snapshot.bindingId, subscriptionExpired: true, subscriptionRenewalOperatorId: f.userId,
        } });
      });

      await f.events.subscribe(f.principal, f.subscription);
      const retry = await request(board).post(`/api/agents/${agent.id}/wakeup`)
        .send({ failedRunId: failed.id, reason: "retry_failed_run", source: "on_demand", triggerDetail: "manual" }).expect(202);
      expect(retry.body).toMatchObject({ id: expect.any(String) });
      expect(retry.body.id).not.toBe(failed.id);
      const assignment = await vi.waitFor(async () => {
        const [offered] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.bindingId, snapshot.bindingId));
        expect(offered?.status).toBe("offered");
        return offered!;
      }, { timeout: 20_000 });
      await f.tickDotEvents();
      expect(f.received.filter(event => event.data?.kind === "assignment")).toHaveLength(1);
      expect((await heartbeat.getRun(assignment.runId))?.contextSnapshot).toMatchObject({ wakeCommentId: message.id });

      const call = grokTestClient(f);
      const work = await call("paperclip_dot_read", { assignmentId: assignment.id });
      const assignmentId = assignment.id;
      const accepted = async (requestId: string) => vi.waitFor(async () => {
        const receipt = await call("paperclip_dot_operation_status", { assignmentId, requestId });
        expect(["accepted", "completed"]).toContain(receipt.status);
        return receipt;
      }, { timeout: 10_000 });
      const acceptId = randomUUID();
      const acceptance = await call("paperclip_dot_accept", { assignmentId, requestId: acceptId });
      expect(["accepted", "pending"]).toContain(acceptance.status);
      if (acceptance.status === "pending") await accepted(acceptId);
      const reportId = randomUUID();
      const report = await call("paperclip_dot_tool", { assignmentId, requestId: reportId,
        name: "paperclip_finish", arguments: {
          summary: "11", reportedWorkDisposition: "completed", evidence: [], verification: [],
          completionClaim: { contractRevision: work.completionContract.revision, objectiveSatisfied: true,
            criteria: work.completionContract.criterionIds.map((criterionId: string) => ({ criterionId, status: "passed", evidenceRefs: [] })),
            remainingWork: [] },
        },
      });
      const completed = report.status === "pending" ? await accepted(reportId) : report;
      expect(completed).toMatchObject({ status: "completed", isError: false });
      const finishId = randomUUID();
      const reply = await call("paperclip_dot_finish", { assignmentId, requestId: finishId,
        result: completed.result.completionReport });
      expect(["completed", "pending"]).toContain(reply.status);
      if (reply.status === "pending") await accepted(finishId);
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, agent.id)).orderBy(heartbeatRuns.createdAt)).toEqual([{ status: "failed" }, { status: "succeeded" }]);
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, chat.id), eq(issueComments.authorAgentId, agent.id)))).toEqual([{ body: "11" }]);
    } finally {
      spy.mockRestore();
      try {
        const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
          .where(eq(heartbeatRuns.agentId, agent.id));
        for (const run of runs) {
          if (run.status === "running" || run.status === "queued") {
            await heartbeat.cancelRun(run.id, "Test complete", { terminationGraceMs: 1_000, suppressImmediateRecovery: true });
          }
          await heartbeat.waitForRunExecutionDrain(run.id, { timeoutMs: 10_000 });
        }
        await heartbeat.drainActiveRunExecutions();
      } finally {
        try {
          await Promise.all([runtime.close(), f.events.stop(), subscriber.stop()]);
        } finally {
          if (originalSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
          else process.env.PAPERCLIP_AGENT_JWT_SECRET = originalSecret;
        }
      }
    }
  }, 70_000);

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
        evidence: { configurationIncompleteReason: "dot_subscription_expired" },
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
      expect(Object.hasOwn(workTool?.inputSchema.properties ?? {}, "receiptOnly")).toBe(provider === "grok_bot");
      const finishTool = definitions.find(tool => tool.name === `${toolPrefix}_finish`);
      expect(finishTool?.inputSchema.properties).toMatchObject({
        reportRequestId: expect.any(Object), report: expect.any(Object), result: expect.any(Object),
      });
      const capabilities = await f.broker.capabilities(f.principal);
      if (provider === "grok_bot") {
        expect(requestTool?.description).toContain(prompt);
        expect(requestTool?.description).toContain("new task's description");
        expect(capabilities.idle.instruction).toContain("when an existing routine asks you to pass the full request");
        expect(finishTool?.description).toContain("accepted blocked report");
        expect(explicitlyRequestsFileOutput(prompt)).toBe(false);
        expect(explicitlyRequestsFileOutput(`${prompt}\n${childInstructions}`)).toBe(true);
      } else {
        expect(requestTool?.description).not.toContain("new task's description");
        expect(capabilities.idle.instruction).not.toContain("new task's description");
        expect(finishTool?.description).not.toContain("accepted blocked report");
        expect(finishTool?.description).toContain("after explicit acceptance");
        const bridge = definitions.find(tool => tool.name === "paperclip_dot_tool");
        expect(bridge?.description).toContain("completionInstructions");
        expect(bridge?.description).not.toContain("Invoke paperclip_finish or paperclip_block before ending the turn");
        expect(bridge?.description).toContain("feedbackReceipts");
      }
      const requests = await Promise.all([requestId.toUpperCase(), requestId, requestId].map(async spelling => (
        await tools.callTool(f.principal, `${toolPrefix}_request_turn`, { prompt, requestId: spelling })
      ).result as Awaited<ReturnType<typeof f.broker.requestTurn>>));
      expect(requests[1]).toEqual(requests[0]); expect(requests[2]).toEqual(requests[0]);
      expect(requests[0]!.instruction).toContain(provider === "grok_bot"
        ? "Queued admission does not start another Grok routine"
        : "Events also notify queued work");
      const intake = await db.select().from(issues).where(and(
        eq(issues.companyId, f.company.id), eq(issues.createdByAgentId, f.agent.id), eq(issues.description, prompt),
      ));
      expect(intake).toHaveLength(1);
      expect(await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, requests[0]!.issueId),
        inArray(activityLog.action, ["dot.intake_created", "grok.intake_created"]),
      ))).toEqual([{ action: provider === "grok_bot" ? "grok.intake_created" : "dot.intake_created",
        details: { provider, bindingId: f.snapshot.bindingId, requestId } }]);
      expect(intake[0]).toMatchObject({ assigneeAgentId: f.agent.id, createdByAgentId: f.agent.id, responsibleUserId: f.userId, description: prompt });
      expect(await f.broker.capabilities(f.principal)).toMatchObject({ agentId: f.agent.id, responsibleUser: { id: f.userId }, idle: { start: provider === "grok_bot" ? "paperclip_grok_request_turn" : "paperclip_dot_request_turn" } });
      await expect(f.broker.requestTurn(f.principal, "Different request", requestId.toUpperCase())).rejects.toThrow("reused");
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

  it.each(["offered", "late", "revoked", "queued"])("checks the original Grok intake when pickup is %s", async pickupState => {
    const calls = captureAgentCalls();
    const lastRun = (tool: string) => {
      const span = calls().findLast(entry => entry.attributes["paperclip.mcp.tool"] === tool);
      expect(span).toBeDefined();
      return span!.attributes["paperclip.task.run.run_id"];
    };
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
      const initial = (await requestTurn()).result as {
        runId: string; issueId: string; pickupCall: { name: string; arguments: { issueId: string; requestId: string } };
      };
      const runHash = createHash("sha256").update(initial.runId).digest("hex").slice(0, 12);
      expect(lastRun("paperclip_grok_request_turn")).toBeUndefined();
      expect(initial).toMatchObject({ status: "requested", runId: expect.any(String), assignment: null,
        taskUrl: new URL(`/${f.principal.company.issuePrefix}/issues/${initial.issueId}`, f.principal.grant.resource).href,
        retryAfterMs: 3_000,
        message: expect.stringContaining("Do not drop receiptOnly from pickupCall."),
      });
      expect(initial.pickupCall).toEqual({ name: "paperclip_grok_request_work",
        arguments: { issueId: initial.issueId, requestId: input.requestId, includeAssignment: true, receiptOnly: true },
      });
      const pickup = () => tools.callTool(f.principal, initial.pickupCall.name, initial.pickupCall.arguments);
      await db.update(dotRunnerAssignments).set({ status: "settled" }).where(eq(dotRunnerAssignments.id, holding.assignment.id));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
      if (pickupState === "queued") {
        await expect(pickup()).resolves.toMatchObject({ result: { runId: initial.runId,
          status: "requested", admissionStatus: "queued", assignment: null, pickupCall: initial.pickupCall,
        } });
        for (const mismatch of [{ requestId: randomUUID() }, { issueId: randomUUID() }]) {
          await expect(tools.callTool(f.principal, initial.pickupCall.name, { ...initial.pickupCall.arguments, ...mismatch }))
            .rejects.toThrow("No matching work receipt");
        }
        expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agent.id))).toHaveLength(1);
        return;
      }
      const normalizedSessionId = randomUUID();
      await db.update(issues).set({ executionRunId: initial.runId }).where(eq(issues.id, initial.issueId));
      await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(Date.now() - (pickupState === "late" ? 16_000 : 0)),
        runtimeMode: "native", driverKind: "grok_bot_mcp",
        nativeIssueId: initial.issueId, nativeSessionId: normalizedSessionId, nativePhase: "observed" }).where(eq(heartbeatRuns.id, initial.runId));
      await db.insert(nativeRunFinalizations).values({ runId: initial.runId, companyId: f.company.id,
        issueId: initial.issueId, phase: "running", controllerGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000) });
      const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: initial.runId },
        provider: { kind: "grok_bot", binding: f.snapshot } });
      if (pickupState === "late") {
        await expect(pickup()).resolves.toMatchObject({ result: { status: "requested", admissionStatus: "running",
          runId: initial.runId, assignment: null, pickupCall: initial.pickupCall,
        } });
      }
      const checkOriginalTurn = () => tools.callTool(f.principal, "paperclip_grok_request_turn", { ...input, includeAssignment: true });
      const pendingPickup = pickupState === "offered" ? checkOriginalTurn() : pickupState === "revoked" ? pickup() : undefined;
      let pickupSettled = false;
      if (pendingPickup) {
        void pendingPickup.then(() => { pickupSettled = true; }, () => { pickupSettled = true; });
        await vi.waitFor(() => expect(observeOffer.mock.calls).toEqual([[initial.runId]]), { timeout: 10_000 });
        await delay(2_000); // test-budget:allow-sleep: Exercise the running startup wait beyond the real 1.5-second admission grace.
      }
      if (pickupState === "revoked") {
        expect(pickupSettled).toBe(false);
        await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        await expect(pendingPickup).rejects.toThrow("Agent connection authority is unavailable");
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
      if (pickupState === "late") {
        await expect(tools.callTool(f.principal, "paperclip_grok_inbox", { after: 0 })).resolves.toMatchObject({ result: {
          items: expect.arrayContaining([expect.objectContaining({ kind: "assignment", assignmentId: assignment!.id,
            references: expect.objectContaining({ runId: initial.runId }),
          })]),
        } });
      }
      const offer = await f.broker.read(f.principal, assignment!.id);
      expect((await (pendingPickup ?? pickup())).result).toMatchObject({ runId: initial.runId,
        assignment: { id: assignment!.id, status: "offered" },
        offer,
      });
      if (pickupState === "late") {
        await expect(checkOriginalTurn()).resolves.toMatchObject({ result: { runId: initial.runId, issueId: initial.issueId, offer } });
        expect(lastRun("paperclip_grok_request_turn")).toBe(runHash);
      }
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
      expect(lastRun("paperclip_grok_request_work")).toBe(runHash);
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, initial.issueId));
      const released = (await pickup()).result;
      expect(released).toMatchObject({ assignment: null, offerAvailable: false });
      expect(released).not.toHaveProperty("offer");
      expect(lastRun("paperclip_grok_request_work")).toBeUndefined();
      await db.update(dotRunnerAssignments).set({ status: "settled" }).where(eq(dotRunnerAssignments.id, assignment!.id));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, initial.runId));
      const completed = (await pickup()).result;
      expect(completed).toMatchObject({ runId: initial.runId,
        status: "admission_completed", admissionStatus: "succeeded", assignment: null,
      });
      expect(completed).not.toHaveProperty("pickupCall");
      expect(await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id),
        eq(agentWakeupRequests.idempotencyKey, `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${input.requestId}`)))).toHaveLength(1);
      expect(await db.select().from(issues).where(and(eq(issues.companyId, f.company.id),
        eq(issues.originId, `dot-intake:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${input.requestId}`)))).toHaveLength(1);
    } finally {
      observeOffer.mockRestore();
      commitOffer.mockRestore();
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
        .where(and(eq(heartbeatRuns.agentId, f.agent.id), inArray(heartbeatRuns.status, ["queued", "running"])));
    }
  }, 30000);

  it("recovers a mixed-case Grok intake and its cancelled wake from a previous release", async () => {
    const f = await fixture({ provider: "grok_bot" });
    const prompt = "Cancelled intake";
    const requestId = "aB45dEa1-64b6-44E7-aaC9-7BBba454D273";
    const suffix = `${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${requestId}`;
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: prompt,
      originKind: "manual", originId: `dot-intake:${suffix}`, originFingerprint: createHash("sha256").update(prompt).digest("hex"),
      status: "cancelled", assigneeAgentId: f.agent.id }).returning();
    const binding = { companyId: f.company.id, agentId: f.agent.id, id: f.snapshot.bindingId, generation: f.snapshot.bindingGeneration };
    await db.execute(sql`insert into issues (company_id, title, status, origin_kind, origin_id)
      select ${f.company.id}, 'Prior intake', 'cancelled', 'manual',
        ${`dot-intake:${binding.id}:${binding.generation}:ab`} || substr(gen_random_uuid()::text, 3) from generate_series(1, 4096)`);
    await db.execute(sql`analyze issues`);
    const { result, queries } = await captureClientQueries(db, () => findIntakeTask(db, binding, requestId.toUpperCase()));
    expect(result?.id).toBe(task!.id);
    const plan = await explainGenericPlan(db, queries.find(({ query }) => query.includes('from "issues"'))!);
    expect(plan).toContainEqual(expect.objectContaining({ index: "issues_external_intake_key_idx" }));
    expect(plan.every(node => node.removed < 10)).toBe(true);
    await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id, source: "assignment",
      status: "cancelled", payload: { issueId: task!.id.toUpperCase(), dotRequestId: requestId },
      idempotencyKey: `dot-work:${suffix}`,
      finishedAt: new Date(), error: "issue_closed_before_start" });
    const response = await createDotRunnerMcpTools(db).callTool(f.principal, "paperclip_grok_request_work", {
      issueId: task!.id, requestId: requestId.toUpperCase(), receiptOnly: true,
    });
    expect(response.result).toMatchObject({ runId: null, status: "admission_failed", admissionStatus: "cancelled", assignment: null });
    expect(response.result).not.toHaveProperty("pickupCall");
    expect(await f.broker.requestTurn(f.principal, prompt, requestId.toLowerCase())).toMatchObject({
      issueId: task!.id, status: "admission_failed", admissionStatus: "cancelled",
    });
    await db.insert(agentWakeupRequests).values({ companyId: f.company.id, agentId: f.agent.id, source: "assignment",
      status: "cancelled", payload: { issueId: task!.id, dotRequestId: requestId.toLowerCase() },
      idempotencyKey: `dot-work:${suffix.toLowerCase()}`, finishedAt: new Date() });
    await expect(f.broker.requestWork(f.principal, task!.id, requestId)).rejects.toThrow("Multiple receipts");
    await db.insert(issues).values({ companyId: f.company.id, title: prompt, status: "cancelled",
      originKind: "manual", originId: `dot-intake:${suffix.toLowerCase()}`, assigneeAgentId: f.agent.id });
    await expect(f.broker.requestTurn(f.principal, prompt, requestId)).rejects.toThrow("Multiple tasks");
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).toHaveLength(0);
  });

  it.each([true, false])("reserves the intake ID before a competing Dot wake commits (wake enabled %s)", async wakeOnDemand => {
    const f = await fixture();
    const holding = await offeredWork(f);
    await db.update(companies).set({ defaultResponsibleUserId: f.userId }).where(eq(companies.id, f.company.id));
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand } } }).where(eq(agents.id, f.agent.id));
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, holding.run.id));
    const [other] = await db.insert(issues).values({ companyId: f.company.id, title: "Other task",
      status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.userId }).returning();
    const requestId = randomUUID();
    const key = `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${requestId}`;
    const requestWork = f.broker.requestWork.bind(f.broker);
    const competing = vi.spyOn(f.broker, "requestWork");
    const wakes = () => db.select({ payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.company.id), eq(agentWakeupRequests.agentId, f.agent.id),
      eq(agentWakeupRequests.idempotencyKey, key)));
    try {
      await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        await expect(f.broker.requestTurn(f.principal, "Only this task", requestId.toUpperCase())).rejects.toThrow("in progress");
        await expect(requestWork(f.principal, other!.id, requestId.toUpperCase())).rejects.toThrow("in progress");
      });
      expect(await wakes()).toEqual([]);
      expect(await db.select({ id: issues.id }).from(issues).where(and(
        eq(issues.companyId, f.company.id), eq(issues.description, "Only this task"),
      ))).toEqual([]);
      competing.mockImplementationOnce(async (...args) => {
        await expect(requestWork(f.principal, other!.id, requestId)).rejects.toThrow("another task");
        return requestWork(...args);
      });
      const intake = await f.broker.requestTurn(f.principal, "Only this task", requestId.toUpperCase());
      expect(competing).toHaveBeenCalledOnce();
      expect(await wakes()).toMatchObject([{ payload: { issueId: intake.issueId, dotRequestId: requestId } }]);
    } finally {
      competing.mockRestore();
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.agentId, f.agent.id));
      await f.events.unsubscribe(f.principal, f.subscription);
      await f.events.stop();
    }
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
      const responses = await Promise.all([id.toUpperCase(), id, id].map(requestId => f.broker.requestWork(f.principal, first.id, requestId)));
      expect(responses[0]?.runId).toBeTruthy();
      expect(responses).toEqual([responses[0], responses[0], responses[0]]);
      const wakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id), eq(agentWakeupRequests.idempotencyKey, `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${id}`)));
      expect(wakes).toHaveLength(1);
      await expect(f.broker.requestTurn(f.principal, "Reuse existing work ID", id.toUpperCase())).rejects.toThrow("another task");
      expect(await db.select({ id: issues.id }).from(issues).where(and(
        eq(issues.companyId, f.company.id), eq(issues.createdByAgentId, f.agent.id),
        eq(issues.description, "Reuse existing work ID"),
      ))).toEqual([]);
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, responses[0]!.runId!)))[0]?.status).toBe("queued");
      await heartbeatService(db).resumeQueuedRuns();
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, responses[0]!.runId!)))[0]?.status).toBe("queued");
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, responses[0]!.runId!));
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, first.id));
      expect(await f.broker.requestWork(f.principal, first.id.toUpperCase(), id)).toEqual(responses[0]);
      await expect(f.broker.requestWork(f.principal, second.id, id)).rejects.toThrow("another task");
      const third = await task("Third queued task");
      const raceId = randomUUID();
      const race = await Promise.allSettled([f.broker.requestWork(f.principal, second.id, raceId), f.broker.requestWork(f.principal, third.id, raceId.toUpperCase())]);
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

  it("rediscovers an unaccepted Dot offer after draining the reminder during controller handoff", async () => {
    let now = Date.now();
    const { f, run, assignment, issueId } = await liveOffer({ now: () => now });
    const call = grokTestClient(f);
    const drain = (after = 0) => call("paperclip_dot_inbox", { after, includeAssignment: true });
    const assignmentId = assignment.id;
    await f.tickDotEvents();
    const first = await drain();
    const original = first.items.find((item: typeof dotMailboxItems.$inferSelect) => item.assignmentId === assignmentId);
    expect(original).toMatchObject({ kind: "assignment", references: { assignmentId } });
    await expect(call("paperclip_dot_read", { assignmentId })).resolves.toMatchObject({ status: "offered" });

    await db.update(nativeRunFinalizations).set({ recoveryState: "awaiting_runner_reattach",
      controllerGeneration: assignment.controllerGeneration + 1, leaseExpiresAt: new Date(Date.now() + 60_000),
      recoveryHistory: [{ disposition: "reattach_remote_runner", at: new Date().toISOString() }],
    }).where(eq(nativeRunFinalizations.runId, run.id));
    now += 60_000;
    await f.events.tick(null);
    await f.tickDotEvents();
    const reminder = await drain(first.nextCursor);
    expect(reminder.items).toMatchObject([{ kind: "assignment", assignmentId, references: original.references }]);
    expect(reminder).not.toHaveProperty("pendingOffer");
    await expect(f.broker.read(f.principal, assignmentId)).rejects.toThrow("execution authority");
    await expect(call("paperclip_dot_read", { assignmentId })).resolves.toMatchObject({
      status: "pending", phase: "reconnecting", retryAfterMs: 5000,
    });

    const port = f.broker.port({ binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id, issueId },
      provider: { kind: "openai_dot", binding: f.snapshot } });
    const detach = await port.attach(vi.fn(), undefined, true);
    onTestFinished(detach);
    const retry = await drain(reminder.nextCursor);
    expect(retry).toMatchObject({ items: [], nextCursor: reminder.nextCursor });
    expect(retry.pendingOffer).toEqual({ assignmentId, revision: assignment.revision,
      acceptByUnixMs: assignment.acceptBy.getTime(), nextAction: expect.stringContaining("paperclip_dot_read") });
    expect(retry.pendingOffer.nextAction).toContain("paperclip_dot_accept");
    expect(first.pendingOffer).toEqual(retry.pendingOffer);
    expect(await drain(retry.nextCursor)).toEqual(retry);
    await expect(call("paperclip_dot_read", { assignmentId })).resolves.toMatchObject({ status: "offered" });
    const receipts = () => db.select({ requestId: dotRunnerOperations.requestId })
      .from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignmentId));
    expect(await receipts()).toEqual([]);
    await detach();
    const requestId = randomUUID();
    await expect(f.broker.operation(f.principal, assignmentId, requestId, "accept", {}, undefined, { deadline: performance.now() }))
      .resolves.toMatchObject({ status: "pending", requestId });
    expect(await drain(retry.nextCursor)).not.toHaveProperty("pendingOffer");
    expect(await receipts()).toEqual([{ requestId }]);
    now += 60_000;
    await f.tickDotEvents();
    expect(f.received.filter(event => event.data?.kind === "assignment")).toHaveLength(2);
  });

  it("drains Dot correction pages before surfacing the current offer and preserves the cursor on pause", async () => {
    const { f, assignment } = await liveOffer();
    const first = await f.broker.mailbox(f.principal);
    const drain = (after: number) => f.broker.mailbox(f.principal, after, true);
    const corrections = await db.insert(dotMailboxItems).values(Array.from({ length: 51 }, () => ({
      companyId: f.company.id, bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration,
      assignmentId: assignment.id, kind: "follow_up" as const, sourceEventId: randomUUID(), references: { commentId: randomUUID() },
    }))).returning();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    const paused = await drain(first.nextCursor);
    expect(paused).toMatchObject({ items: [], nextCursor: first.nextCursor });
    expect(paused).not.toHaveProperty("pendingOffer");
    await db.update(agents).set({ status: "active" }).where(eq(agents.id, f.agent.id));
    const page = await drain(paused.nextCursor);
    expect(page.items).toEqual(corrections.slice(0, 50));
    expect(page).not.toHaveProperty("pendingOffer");
    const last = await drain(page.nextCursor);
    expect(last.items).toEqual(corrections.slice(50));
    expect(last).toMatchObject({ pendingOffer: { assignmentId: assignment.id } });
  });

  it("hides a Dot offer when task, run, grant, generation or deadline authority changes", async () => {
    const { f, assignment, run, issueId } = await liveOffer();
    const { nextCursor } = await f.broker.mailbox(f.principal);
    const drain = () => f.broker.mailbox(f.principal, nextCursor, true);
    const hidden = async () => expect(await drain()).not.toHaveProperty("pendingOffer");
    const target = eq(dotRunnerAssignments.id, assignment.id);
    expect(await drain()).toMatchObject({ pendingOffer: { assignmentId: assignment.id } });
    await db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.company.id));
    await hidden();
    await db.update(companies).set({ status: "active" }).where(eq(companies.id, f.company.id));
    await db.update(agents).set({ adapterConfig: { provider: "openai_dot", dotBindingId: randomUUID() } }).where(eq(agents.id, f.agent.id));
    await hidden();
    await db.update(agents).set({ adapterConfig: { provider: "openai_dot", dotBindingId: f.snapshot.bindingId } }).where(eq(agents.id, f.agent.id));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
    await hidden();
    await db.update(issues).set({ executionRunId: run.id }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
    await hidden();
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
    for (const change of [
      { acceptBy: new Date(0) }, { expiresAt: new Date(0) }, { bindingGeneration: assignment.bindingGeneration + 1 },
      { status: "accepted" as const }, { status: "settled" as const }, { status: "fenced" as const },
    ]) {
      await db.update(dotRunnerAssignments).set({ status: "offered", acceptBy: assignment.acceptBy,
        expiresAt: assignment.expiresAt, bindingGeneration: assignment.bindingGeneration, ...change }).where(target);
      await hidden();
    }
    await db.update(dotRunnerAssignments).set({ status: "offered" }).where(target);
    expect(await drain()).toMatchObject({ pendingOffer: { assignmentId: assignment.id } });
    await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
    await expect(drain()).rejects.toThrow("authority");
  });

  it.each(["offered", "accepted", "fenced", "expired"] as const)("sends one pickup reminder only for a current unaccepted Dot offer (%s)", async state => {
    let now = Date.now();
    const f = await fixture({ now: () => now });
    const extraSubscription = { ...f.subscription, delivery: { ...f.subscription.delivery, url: "https://example.com/dot-secondary-hook" } };
    if (state === "offered") await f.events.subscribe(f.principal, extraSubscription);
    const initialDeliveryCount = state === "offered" ? 2 : 1;
    const { assignment } = await activeDotCallbackOffer(f);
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

  it.each(["reserved", "admitted", "unknown", "rejected", "late rejection", "before send", "before retry", "revoked grant"] as const)(
    "checks Dot acceptance before creating and delivering a pickup reminder (%s)", async state => {
      let now = Date.now();
      const f = await fixture({ now: () => now });
      const { assignment } = await activeDotCallbackOffer(f);
      const acceptance = async (status: "reserved" | "admitted" | "unknown") => {
        await db.insert(dotRunnerOperations).values({
          companyId: f.company.id, assignmentId: assignment.id, requestId: randomUUID(),
          digest: "accept", command: { action: "accept" }, status,
        });
      };
      const notifications = () => f.received.filter(event => event.data?.kind === "assignment");
      const queued = state === "before send" || state === "before retry" || state === "revoked grant";
      if (state === "rejected") await acceptance("reserved");
      await f.tickDotEvents();
      expect(notifications()).toHaveLength(1);
      const first = await f.broker.mailbox(f.principal);
      if (state === "rejected") {
        await db.update(dotRunnerOperations).set({ status: "rejected" }).where(eq(dotRunnerOperations.assignmentId, assignment.id));
      } else if (!queued) {
        await acceptance(state === "late rejection" ? "reserved" : state);
      }
      now += 45_000;
      if (state === "unknown") {
        await db.update(dotRunnerAssignments).set({ acceptBy: new Date(now + 3_000) }).where(eq(dotRunnerAssignments.id, assignment.id));
      }
      await f.events.tick(null);
      const reminders = (await f.broker.mailbox(f.principal, first.nextCursor)).items;
      if (queued || state === "rejected") {
        expect(reminders).toMatchObject([{ kind: "assignment", assignmentId: assignment.id }]);
      } else {
        expect(reminders).toEqual([]);
      }
      if (state === "before retry") {
        const post = vi.fn(async () => new Response(null, { status: 503 }));
        const worker = createPublicMcpEvents(db, f.oauth, async () => { throw new Error("Unexpected personal dispatch"); }, {
          enableDotRunner: true, fetch: post, now: () => now,
        });
        try {
          await worker.tick({ after: null, ids: [`binding:${f.snapshot.bindingId}`] });
          expect(post).toHaveBeenCalledOnce();
        } finally {
          await worker.stop();
        }
        now += 5_000;
      }
      if (queued) await acceptance("admitted");
      if (state === "revoked grant") {
        await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
      }
      const authorization = vi.spyOn(f.oauth, "authorizeGrant");
      await f.tickDotEvents();
      expect(notifications()).toHaveLength(state === "rejected" ? 2 : 1);
      expect(authorization).toHaveBeenCalledTimes(state === "rejected" ? 1 : 0);
      if (state === "rejected") return;
      const item = queued ? reminders[0]! : first.items.find(item => item.assignmentId === assignment.id)!;
      const readDelivery = async () => (await db.select().from(mcpEventDeliveries)
        .where(eq(mcpEventDeliveries.mailboxItemId, item.id)))[0]!;
      const delivery = await readDelivery();
      if (state === "revoked grant") {
        expect(delivery).toMatchObject({ attempts: 1, finishedAt: expect.any(Date), outcome: "filtered" });
        return;
      }
      expect(delivery).toMatchObject({ attempts: queued && state !== "before retry" ? 0 : 1, finishedAt: null });
      expect(delivery.nextAttemptAt.getTime()).toBeGreaterThan(now);
      if (state === "unknown") expect(delivery.nextAttemptAt.getTime()).toBe(now + 3_000);
      now = delivery.nextAttemptAt.getTime();
      if (state === "late rejection" || queued) {
        await db.update(dotRunnerOperations).set({ status: "rejected" }).where(eq(dotRunnerOperations.assignmentId, assignment.id));
      } else if (state !== "unknown") {
        await db.update(dotRunnerAssignments).set({ status: "accepted" }).where(eq(dotRunnerAssignments.id, assignment.id));
      }
      await f.events.tick(null);
      await f.tickDotEvents();
      expect(notifications()).toHaveLength(state === "late rejection" || queued ? 2 : 1);
      expect(authorization).toHaveBeenCalledTimes(state === "late rejection" || queued ? 1 : 0);
      expect(await readDelivery()).toMatchObject({ finishedAt: expect.any(Date), outcome: "delivered" });
    },
  );

  it("drops a queued pickup reminder if the subscription expires during authorization", async () => {
    let now = Date.now();
    const f = await fixture({ now: () => now });
    await activeDotCallbackOffer(f);
    await f.tickDotEvents();
    now += 45_000;
    await f.events.tick(null);
    const expiry = now + 1_000;
    await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(expiry) })
      .where(eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId));
    const authorize = f.oauth.authorizeGrant.bind(f.oauth);
    const delayed = vi.spyOn(f.oauth, "authorizeGrant").mockImplementationOnce(async (...args) => {
      const principal = await authorize(...args);
      now = expiry;
      return principal;
    });
    try {
      await f.tickDotEvents();
      expect(now).toBe(expiry);
      expect(f.received.filter(event => event.data?.kind === "assignment")).toHaveLength(1);
    } finally {
      delayed.mockRestore();
    }
  });

  it("delivers deduplicated follow-up references only for the accepted current assignment", async () => {
    const f = await fixture(), { run, assignment } = await offeredWork(f);
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Follow-up fixture", assigneeAgentId: f.agent.id, executionRunId: run.id }).returning();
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

  it("stops only the selected scheduled Grok retry before dispatch", async () => {
    const f = await fixture({ provider: "grok_bot" }), active = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Waiting for setup",
      status: "in_progress", assigneeAgentId: f.agent.id }).returning();
    const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, issueId: issue!.id,
      status: "scheduled_retry", invocationSource: "automation", triggerDetail: "system",
      scheduledRetryAt: new Date(Date.now() + 30_000), scheduledRetryReason: "transient_failure" }).returning();
    await db.update(issues).set({ executionRunId: retry!.id }).where(eq(issues.id, issue!.id));
    const heartbeat = heartbeatService(db);
    const broker = dotRunnerBroker(db, { heartbeat });
    await broker.stopGrokWork(f.company.id, f.agent.id, f.userId, retry!.id);
    expect(await heartbeat.getRun(retry!.id)).toMatchObject({ status: "cancelled", startedAt: null, resultJson: {
      cancelledByActorType: "user", cancelledByUserId: f.userId,
      executionCancellation: { state: "acknowledged", proof: "cancelled_before_start" },
    } });
    await expect(broker.stopGrokWork(f.company.id, f.agent.id, f.userId, retry!.id)).rejects.toThrow("changed");
    expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, active.assignment.id)))[0]!.status).toBe("offered");
    expect(await grokRoutineService(db).recoveryNeeded(f.company.id, f.agent.id)).toBe(false);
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

  it.each(["failed", "timed_out"])("keeps the Duet revocation after late progress fences a %s run", async status => {
    const f = await fixture({ provider: "claude_duet" });
    const { run, assignment } = await offeredWork(f);
    const companyId = f.company.id, agentId = f.agent.id;
    const port = f.broker.port({ binding: { companyId, agentId, runId: run.id }, provider: { kind: "claude_duet", binding: f.snapshot } });
    const binding = { ...f.snapshot, runId: run.id, normalizedSessionId: assignment.normalizedSessionId,
      turnId: assignment.turnId, assignmentRevision: assignment.revision };
    try {
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Late progress", status: "blocked", assigneeAgentId: agentId });
      await db.update(heartbeatRuns).set({ status, issueId, nativeIssueId: issueId, resultJson: {} }).where(eq(heartbeatRuns.id, run.id));
      const requestId = randomUUID();
      await db.insert(dotRunnerOperations).values({ companyId, assignmentId: assignment.id, requestId,
        digest: "test", command: { action: "progress" }, status: "admitted" });
      await port.settle({ sourceEventId: randomUUID(), payload: { requestId, binding, outcome: { status: "completed" } } });
      const [row] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id));
      expect(row?.status).toBe("fenced");
      const event = { sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding } };
      await port.dispatch(event);
      await port.dispatch(event);
      await port.dispatch({ ...event, sourceEventId: randomUUID() });
      const items = (await f.broker.mailbox(f.principal)).items.filter(item => item.kind === "authority_revoked");
      expect(items).toHaveLength(1);
      expect(items[0]?.references).toMatchObject({ assignmentId: assignment.id, runId: run.id, externalStopConfirmed: false });
    } finally { await f.events.stop(); }
  });

  it.each(["restart", "acknowledged", "board retry", "late receipt", "before audit", "first fence", "correlated",
    "detached restart", "detached board", "recycled controller", "recycled Runner"] as const)(
    "settles an interrupted local Duet Stop without claiming external termination (%s)", async route => {
    const f = await fixture({ provider: "claude_duet" });
    const companyId = f.company.id, agentId = f.agent.id;
    const { run, assignment } = await offeredWork(f);
    const issueId = randomUUID(), intentAuditId = randomUUID();
    const operator = { cancelledByActorType: "user", cancelledByUserId: f.userId };
    const cancellation = requestedRunCancellation(operator, "Cancelled by a user");
    const intent = { schema: "paperclip.native-cancellation.v1", runId: run.id, companyId, issueId,
      scope: "run", reasonCode: "cancellation_run_only", effects: ["release_run_resources"], intentId: "native-cancellation:" + randomUUID(),
      intentAuditId, dispatchState: "pending", dispatched: false };
    const acknowledgementAuditId = randomUUID();
    const beforeIntent = route === "before audit" || route === "first fence" || route === "correlated";
    const cancellationRequestId = randomUUID();
    const startupCancellation = { requestedAt: cancellation.recordedAt, beforeNativeSelection: false };
    const nativeCancellation = beforeIntent ? undefined : route === "acknowledged" ? { ...intent, dispatchState: "acknowledged", acknowledgementAuditId } : intent;
    const host = currentProcessSpaceHash();
    const deadPid = 2_000_000_001;
    const now = new Date();
    await db.insert(issues).values({ id: issueId, companyId, title: "Await an operator decision", status: "in_progress",
      assigneeAgentId: agentId, executionRunId: run.id, checkoutRunId: run.id });
    await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: now }).where(eq(dotRunnerAssignments.id, assignment.id));
    await db.update(heartbeatRuns).set({ status: "running", startedAt: now, runtimeMode: "native", nativeIssueId: issueId,
      issueId, driverKind: "claude_duet_mcp", nativeSessionId: assignment.normalizedSessionId, responsibleUserId: f.userId,
      contextSnapshot: { issueId }, processPid: deadPid, processGroupId: deadPid, processStartedAt: now, processHostHash: host,
      resultJson: { ...operator, nativeCancellation, executionCancellation: { state: "requested", requestedAt: cancellation.recordedAt },
        ...(route === "first fence" ? {} : route === "correlated"
          ? { startupCancellation: { ...startupCancellation, cancellationRequestId, requestedBy: { type: "board", userId: f.userId } } }
          : { cancellation, startupCancellation: { ...startupCancellation, errorCode: "cancelled" } }) },
    }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId, issueId, phase: "observed", attempt: 1,
      controllerGeneration: 1, controllerBootId: randomUUID(), controllerHostHash: host, controllerPid: deadPid + 1,
      controllerProcessStartedAt: now, leaseOwner: randomUUID(), leaseExpiresAt: new Date(Date.now() + 600_000) });
    if (!beforeIntent) await db.insert(activityLog).values({ id: intentAuditId, companyId, actorType: "system", actorId: "native-session-cancellation",
      action: "native.cancellation_intent_recorded", entityType: "heartbeat_run", entityId: run.id, runId: run.id, agentId,
      details: { intentId: intent.intentId, scope: "run", reasonCode: intent.reasonCode, effects: intent.effects } });
    if (route === "acknowledged") {
      await db.insert(activityLog).values({ id: acknowledgementAuditId, companyId, actorType: "system", actorId: "native-session-cancellation",
        action: "native.cancellation_dispatch_acknowledged", entityType: "heartbeat_run", entityId: run.id, runId: run.id, agentId,
        details: { intentId: intent.intentId, intentAuditId, dispatched: false } });
    }
    const port = f.broker.port({ binding: { companyId, agentId, runId: run.id }, provider: { kind: "claude_duet", binding: f.snapshot } });
    const binding = { ...f.snapshot, runId: run.id, normalizedSessionId: assignment.normalizedSessionId,
      turnId: assignment.turnId, assignmentRevision: assignment.revision };
    const heartbeat = heartbeatService(db);
    const recover = () => heartbeat.recoverNativeRunsAfterRestart(new Date(), [run.id]);
    const readAssignment = async () => (await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment.id)))[0];
    try {
      if (route === "late receipt") {
        const requestId = randomUUID();
        await db.insert(dotRunnerOperations).values({ companyId, assignmentId: assignment.id, requestId,
          digest: "test", command: { action: "progress" }, status: "admitted" });
        await port.settle({ sourceEventId: randomUUID(), payload: { requestId, binding, outcome: { status: "completed" } } });
      }
      if (route === "recycled controller" || route === "recycled Runner") {
        const controller = await currentNativeControllerIdentity();
        const older = new Date(controller.processStartedAt.getTime() - 60_000);
        if (route === "recycled controller") {
          await db.update(nativeRunFinalizations).set({ controllerPid: process.pid, controllerProcessStartedAt: older })
            .where(eq(nativeRunFinalizations.runId, run.id));
        } else {
          await db.update(heartbeatRuns).set({ processPid: process.pid, processGroupId: process.pid, processStartedAt: older })
            .where(eq(heartbeatRuns.id, run.id));
        }
        expect((await recover()).claims).toHaveLength(0);
      } else if (route === "detached restart" || route === "detached board") {
        const controller = await currentNativeControllerIdentity();
        const retry = () => heartbeat.cancelRun(run.id, cancellation.reason, { resultJson: operator });
        await db.update(nativeRunFinalizations).set({ controllerBootId: controller.bootId, controllerPid: controller.pid,
          controllerProcessStartedAt: controller.processStartedAt }).where(eq(nativeRunFinalizations.runId, run.id));
        await expect(retry()).rejects.toThrow(/Stop is recorded/);
        await db.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(now.getTime() - 1_000) })
          .where(eq(nativeRunFinalizations.runId, run.id));
        setNativeExecutionActive(run.id, true);
        try {
          expect((await recover()).claims).toHaveLength(0);
          await expect(retry()).rejects.toThrow(/Stop is recorded/);
          expect((await readAssignment())?.status).toBe("accepted");
        } finally { setNativeExecutionActive(run.id, false); }
        await db.update(nativeRunFinalizations).set({ recoveryHistory: sql`'[{"disposition":"restart_suspended"}]'::jsonb` })
          .where(eq(nativeRunFinalizations.runId, run.id));
        await expect(retry()).rejects.toThrow(/Stop is recorded/);
        await db.update(nativeRunFinalizations).set({ recoveryHistory: [] }).where(eq(nativeRunFinalizations.runId, run.id));
        if (route === "detached restart") expect((await recover()).claims).toHaveLength(0);
        else await retry();
      } else if (beforeIntent) {
        if (route === "first fence") {
          const expired = new Date(now.getTime() - 180_000);
          await db.update(nativeRunFinalizations).set({ controllerHostHash: "another-host", leaseExpiresAt: expired })
            .where(eq(nativeRunFinalizations.runId, run.id));
          const otherHost = await recover();
          expect(otherHost.claims).toHaveLength(0);
          expect((await heartbeat.getRun(run.id))?.status).toBe("running");
          const [task] = await db.select().from(issues).where(eq(issues.id, issueId));
          expect(task).toMatchObject({ executionRunId: run.id, checkoutRunId: run.id });
          expect(await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
            eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
          ))).toHaveLength(0);
          await db.update(nativeRunFinalizations).set({ controllerHostHash: host }).where(eq(nativeRunFinalizations.runId, run.id));
        }
        if (route === "correlated") {
          const setOperator = (userId: string) => db.update(heartbeatRuns).set({
            resultJson: sql`jsonb_set(${heartbeatRuns.resultJson}, '{startupCancellation,requestedBy,userId}', to_jsonb(${userId}::text))`,
          }).where(eq(heartbeatRuns.id, run.id));
          await setOperator(randomUUID());
          expect((await recover()).claims).toHaveLength(0);
          expect((await heartbeat.getRun(run.id))?.status).toBe("running");
          await setOperator(f.userId);
        }
        expect((await recover()).claims).toHaveLength(0);
      } else if (route === "restart" || route === "acknowledged") {
        await db.update(heartbeatRuns).set({ processPid: process.pid, processGroupId: process.pid }).where(eq(heartbeatRuns.id, run.id));
        const waiting = await recover();
        expect(waiting.claims).toHaveLength(0);
        expect(waiting.dispositions).toContainEqual(expect.objectContaining({ runId: run.id, reason: "local_stop_awaiting_exit", retryAt: expect.any(Date) }));
        if (route === "restart") {
          const expired = new Date(now.getTime() - 180_000);
          await db.update(nativeRunFinalizations).set({ leaseExpiresAt: expired, failureDetail: { restartEvidenceWaitSince: expired.toISOString() } })
            .where(eq(nativeRunFinalizations.runId, run.id));
          const later = await heartbeat.recoverNativeRunsAfterRestart(new Date(now.getTime() + 180_000), [run.id]);
          expect((await heartbeat.getRun(run.id))?.status).toBe("running");
          expect(later.dispositions[0]).toMatchObject({ kind: "blocked", reason: "local_stop_awaiting_exit" });
          expect(later.dispositions[0]).not.toHaveProperty("retryAt", expect.any(Date));
          expect(await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
            eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
          ))).toHaveLength(0);
        }
        await db.update(heartbeatRuns).set({ processPid: deadPid, processGroupId: deadPid, processHostHash: "another-host" }).where(eq(heartbeatRuns.id, run.id));
        expect((await recover()).claims).toHaveLength(0);
        expect((await heartbeat.getRun(run.id))?.status).toBe("running");
        expect((await readAssignment())?.status).toBe("accepted");
        await db.update(heartbeatRuns).set({ processHostHash: host }).where(eq(heartbeatRuns.id, run.id));
        expect((await recover()).claims).toHaveLength(0);
      } else {
        if (route === "board retry") {
          await db.update(heartbeatRuns).set({ processPid: process.pid, processGroupId: process.pid }).where(eq(heartbeatRuns.id, run.id));
          await expect(heartbeat.cancelRun(run.id, cancellation.reason, { resultJson: operator })).rejects.toThrow(/Stop is recorded/);
          expect((await heartbeat.getRun(run.id))?.status).toBe("running");
          expect((await readAssignment())?.status).toBe("accepted");
          await db.update(heartbeatRuns).set({ processPid: deadPid, processGroupId: deadPid }).where(eq(heartbeatRuns.id, run.id));
          const controller = await currentNativeControllerIdentity();
          await db.update(nativeRunFinalizations).set({ controllerPid: process.pid, controllerProcessStartedAt: controller.processStartedAt })
            .where(eq(nativeRunFinalizations.runId, run.id));
          await expect(heartbeat.cancelRun(run.id, cancellation.reason, { resultJson: operator })).rejects.toThrow(/Stop is recorded/);
          expect((await readAssignment())?.status).toBe("accepted");
          await db.update(nativeRunFinalizations).set({ controllerProcessStartedAt: new Date(controller.processStartedAt.getTime() - 60_000) })
            .where(eq(nativeRunFinalizations.runId, run.id));
        }
        await heartbeat.cancelRun(run.id, cancellation.reason, { resultJson: operator });
      }
      expect(await heartbeat.getRun(run.id)).toMatchObject({ status: "cancelled", resultJson: {
        nativeCancellation: { ...(!beforeIntent ? { intentId: intent.intentId, intentAuditId } : {}), dispatchState: "acknowledged", dispatched: false },
        cancellation: route === "restart" || route === "acknowledged" || route === "before audit"
          ? cancellation : { initiator: cancellation.initiator, source: "operator" },
      } });
      expect((await readAssignment())?.status).toBe("fenced");
      expect((await f.broker.mailbox(f.principal)).items.filter(item => item.kind === "authority_revoked")).toHaveLength(1);
      await port.dispatch({ sourceEventId: randomUUID(), payload: { kind: "authority_revoked", binding } });
      await heartbeat.cancelRun(run.id, cancellation.reason, { resultJson: operator,
        ...(route === "correlated" ? { cancellationRequestId, cancellationRequestedByUserId: f.userId } : {}) });
      if (route === "correlated") expect((await heartbeat.getRun(run.id))?.resultJson?.nativeCancellation).toMatchObject({
        intentId: "native-cancellation:" + cancellationRequestId,
      });
      expect((await recover()).claims).toHaveLength(0);
      const fences = (await f.broker.mailbox(f.principal)).items.filter(item => item.kind === "authority_revoked");
      expect(fences).toHaveLength(1);
      expect(fences[0]?.references).toMatchObject({ assignmentId: assignment.id, runId: run.id, externalStopConfirmed: false });
      const call = grokTestClient(f);
      const ack = { assignmentId: assignment.id, requestId: randomUUID() };
      const receipt = await call("paperclip_duet_control_ack", ack);
      expect(receipt).toMatchObject({ status: "acknowledged", externalStopConfirmed: false });
      expect(await call("paperclip_duet_control_ack", ack)).toEqual(receipt);
      expect((await call.send("paperclip_duet_progress", { assignmentId: assignment.id, requestId: randomUUID(), text: "Late" })).body.result.isError).toBe(true);
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toEqual([{ id: run.id }]);
    } finally { await f.events.stop(); }
  }, 30_000);

  it.each([
    ["openai_dot", 8, 7], ["claude_duet", 8, 8], ["grok_bot", 13, 10],
  ] as const)("bounds the database work for idle %s startup", async (provider, statements, waits) => {
    const f = await fixture({ provider });
    const { companyId, agentId, bindingId } = f.snapshot;
    const databaseUrl = externalUrl ?? temporary.connectionString;
    const client = createDb(databaseUrl);
    const meter = meterDatabaseStatements(client, databaseUrl);
    const broker = dotRunnerBroker(client);
    const snapshot = () => broker.snapshot(companyId, agentId, bindingId, provider);
    try {
      await snapshot();
      const before = meter.read();
      await expect(snapshot()).resolves.toMatchObject({ companyId, agentId, bindingId, bindingGeneration: f.snapshot.bindingGeneration });
      const after = meter.read();
      expect(after.waits).toBeGreaterThan(before.waits);
      expect(after.waits - before.waits).toBeLessThanOrEqual(waits);
      expect(after.statements - before.statements).toBeLessThanOrEqual(statements);
    } finally {
      meter.uninstall();
      await client.$client.end({ timeout: 1 });
      await f.events.stop();
    }
  }, 30_000);

  it.each([
    ["openai_dot", "terminal"], ["claude_duet", "live"], ["grok_bot", "recovery"],
    ["openai_dot", "revoked"], ["claude_duet", "replaced"],
  ] as const)("rechecks idle %s startup after a concurrent writer commits (%s)", async (provider, change) => {
    const f = await fixture({ provider });
    const { companyId, agentId, bindingId } = f.snapshot;
    try {
      const { pending } = await db.transaction(async tx => {
        const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const lockBinding = () => tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings)
          .where(eq(dotAgentBindings.id, bindingId)).for("update", { noWait: true });
        const startDuringWrite = async () => {
          const pending = f.broker.snapshot(companyId, agentId, bindingId, provider)
            .then(result => result.bindingId, (error: Error) => error.message);
          await vi.waitFor(async () => {
            const [blocked] = await db.execute(sql`select pid from pg_stat_activity where datname = current_database()
              and wait_event_type = 'Lock' and ${holder!.pid} = any(pg_blocking_pids(pid))`);
            expect(blocked).toBeDefined();
          }, { timeout: 5000, interval: 20 });
          return { pending };
        };
        if (change === "recovery") {
          await lockBinding();
          const started = await startDuringWrite();
          await tx.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "dispatch" })
            .where(eq(grokBotRoutines.bindingId, bindingId));
          return started;
        }
        return withExternalAdmissionGuard(tx, companyId, agentId, async () => {
          const started = await startDuringWrite();
          await lockBinding();
          if (change === "revoked" || change === "replaced") {
            await tx.update(dotAgentBindings).set(change === "revoked" ? { revokedAt: new Date() }
              : { generation: f.snapshot.bindingGeneration + 1 }).where(eq(dotAgentBindings.id, bindingId));
            return started;
          }
          const { run } = await offeredWork({ ...f, db: tx as unknown as typeof db });
          if (change === "terminal") await tx.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
          return started;
        });
      });
      if (change === "terminal") {
        expect(await pending).toEqual(bindingId);
        const inbox = await f.broker.mailbox(f.principal);
        expect(inbox.items.filter(item => item.kind === "authority_revoked")).toHaveLength(1);
      } else if (change === "revoked" || change === "replaced") {
        expect(await pending).toContain("Binding authority changed");
      } else {
        expect(await pending).toContain(change === "recovery" ? "Recover remote activity" : "active assignment");
      }
    } finally {
      await f.events.stop();
    }
  }, 30_000);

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

  it.each([
    ["claude_duet", "paperclip_duet"], ["grok_bot", "paperclip_grok"], ["openai_dot", "paperclip_dot"],
  ] as const)("attributes a %s Stop acknowledgement to its actual connection once", async (provider, prefix) => {
    const f = await fixture({ provider });
    try {
      const { run, assignment } = await offeredWork(f);
      const tools = createDotRunnerMcpTools(db);
      const input = { assignmentId: assignment.id, requestId: randomUUID() };
      const acknowledge = (args = input) => tools.callTool(f.principal, `${prefix}_control_ack`, args);
      await expect(acknowledge()).rejects.toThrow("fenced assignment");
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
      await f.broker.reconcileTerminalAssignments(f.company.id, f.agent.id, f.snapshot.bindingId);
      const receipt = await acknowledge();
      if (provider !== "openai_dot") expect(JSON.stringify(receipt)).not.toContain("Dot");
      expect(receipt).toMatchObject({ result: {
        status: "acknowledged", provider, assignmentId: assignment.id, externalStopConfirmed: false,
      } });
      expect(await acknowledge()).toEqual(receipt);
      expect(await acknowledge({ ...input, requestId: randomUUID() })).toEqual(receipt);
      await expect(tools.callTool(f.principal, `${prefix}_accept`, { ...input, requestId: randomUUID() })).rejects.toThrow();
      await f.broker.revoke(f.company.id, f.agent.id, f.userId);
      const events = await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, f.agent.id),
        sql`${activityLog.action} ~ '^(dot|duet|grok)[.](pairing_created|paired|assignment_fenced|authority_fence_acknowledged|binding_revoked)$'`,
      ));
      const key = prefix.slice("paperclip_".length);
      expect(events.map(event => event.action).sort()).toEqual([
        `${key}.assignment_fenced`, `${key}.authority_fence_acknowledged`, `${key}.binding_revoked`, `${key}.paired`, `${key}.pairing_created`,
      ]);
      for (const event of events) expect(event.details).toMatchObject({ provider });
      expect(events.find(event => event.action === `${key}.authority_fence_acknowledged`)?.details).toEqual({
        provider, assignmentId: assignment.id, externalStopConfirmed: false,
      });
    } finally { await f.events.stop(); }
  }, 30_000);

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

  it("keeps Duet pickup scoped to the admitted reviewer while the worker owns checkout", async () => {
    const { f, companyId, issueId, interaction, run, assignment } = await offeredNativeReview("claude_duet");
    try {
      const project = async () => (await executionProjectionsForRuns(db, companyId, [run.id])).get(run.id);
      const pickup = () => f.broker.collectDuetWork(f.principal, run.id);
      const current = { runId: run.id, assignment: { id: assignment.id, status: "offered" } };
      expect(await pickup()).toMatchObject(current);
      expect(await project()).toMatchObject({ manualPickup: "claude_duet" });
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      expect(await project()).toMatchObject({ cause: "duet_assignment_unavailable" });
      await expect(pickup()).rejects.toMatchObject({ code: "access_denied" });
      await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByAgentId: f.agent.id, resolvedByRunId: run.id })
        .where(eq(issueThreadInteractions.id, interaction!.id));
      expect(await pickup()).toMatchObject(current);
      expect(await project()).toMatchObject({ manualPickup: "claude_duet" });
    } finally {
      await f.events.stop();
    }
  }, 30_000);

  it("shows a Grok reviewer reconnecting only while it still holds the review", async () => {
    const { f, companyId, issueId, interaction, run, assignment, contextSnapshot } = await offeredNativeReview("grok_bot");
    try {
      const now = new Date();
      await db.update(dotRunnerAssignments).set({ status: "accepted", acceptedAt: now }).where(eq(dotRunnerAssignments.id, assignment.id));
      await db.update(nativeRunFinalizations).set({
        controllerGeneration: assignment.controllerGeneration + 1, recoveryState: "awaiting_runner_reattach",
        recoveryHistory: [{ disposition: "reattach_remote_runner", at: now.toISOString() }],
      }).where(eq(nativeRunFinalizations.runId, run.id));
      const projection = async () => (await executionProjectionsForRuns(db, companyId, [run.id], now)).get(run.id);
      const read = () => createDotRunnerMcpTools(db).callTool(f.principal, "paperclip_grok_read", { assignmentId: assignment.id });
      const reconnecting = { phase: "reconnecting", label: "Reconnecting", canStop: true };
      const working = { phase: "working", label: "Working" };
      expect(await projection()).toMatchObject(reconnecting);
      await expect(read()).resolves.toMatchObject({ result: { phase: "reconnecting" } });
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      expect(await projection()).toMatchObject(working);
      await expect(read()).rejects.toThrow("execution authority");
      await db.update(issueThreadInteractions).set({ status: "accepted", resolvedByAgentId: f.agent.id, resolvedByRunId: run.id })
        .where(eq(issueThreadInteractions.id, interaction!.id));
      expect(await projection()).toMatchObject(reconnecting);
      await expect(read()).resolves.toMatchObject({ result: { phase: "reconnecting" } });
      await db.update(heartbeatRuns).set({ contextSnapshot: { ...contextSnapshot, nativeReviewDecisionId: randomUUID() } }).where(eq(heartbeatRuns.id, run.id));
      expect(await projection()).toMatchObject(working);
      await expect(read()).rejects.toThrow("execution authority");
    } finally {
      await f.events.stop();
    }
  }, 30_000);

  it("authorizes admitted Dot reviews while preserving the worker and rejecting stale review authority", async () => {
    const { f, issueId, worker, interaction, run, assignment, contextSnapshot } = await offeredNativeReview("openai_dot");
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

  async function prepareOffer(provider: "openai_dot" | "claude_duet") {
    const f = await fixture({ provider });
    const companyId = f.company.id, agentId = f.agent.id;
    const [task] = await db.insert(issues).values({
      companyId, title: "Check assignment progress", assigneeAgentId: agentId, status: "in_progress",
    }).returning({ id: issues.id });
    const issueId = task!.id, runId = randomUUID(), normalizedSessionId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId, scopeKind: "issue", invocationSource: "assignment", status: "queued",
    });
    if (provider === "claude_duet") await pickUpDuetRun(db, f.principal, runId);
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), runtimeMode: "native",
      nativeIssueId: issueId, nativeSessionId: normalizedSessionId, driverKind: `${provider}_mcp` }).where(eq(heartbeatRuns.id, runId));
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "observed",
      controllerGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000) });
    const port = f.broker.port({ binding: { companyId, agentId, runId, issueId }, provider: { kind: provider, binding: f.snapshot } });
    const binding = { ...f.snapshot, runId, normalizedSessionId, turnId: randomUUID(), assignmentRevision: 1 };
    const offer = { sourceEventId: randomUUID(), payload: { binding, tools: [],
      acceptByUnixMs: Date.now() + 60_000, expiresAtUnixMs: Date.now() + 120_000 } };
    return { f, companyId, agentId, issueId, runId, port, binding, offer };
  }

  it.each(["checkout loss", "turn_stopping", "terminal_failure", "session replacement", "controller replacement"] as const)(
    "withdraws Duet pickup after %s with an active lease", async change => {
    const { f, companyId, agentId, issueId, runId, port, offer } = await prepareOffer("claude_duet");
    try {
      const tools = createDotRunnerMcpTools(db);
      const pickup = () => tools.callTool(f.principal, "paperclip_duet_pick_up", { runId });
      const capabilities = () => tools.callTool(f.principal, "paperclip_duet_capabilities", {});
      const project = async () => (await executionProjectionsForRuns(db, companyId, [runId])).get(runId);
      expect(await pickup()).toMatchObject({ result: { runId, status: "running", assignment: null } });
      await port.dispatch(offer);
      const [assignment] = await db.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments)
        .where(eq(dotRunnerAssignments.runId, runId));
      const assignmentId = assignment!.id;
      const offered = { id: assignmentId, status: "offered" };
      expect(await pickup()).toMatchObject({ result: { runId, assignment: offered } });
      expect(await capabilities()).toMatchObject({ result: { ready: true, assignment: { ...offered, runId } } });
      expect(await project()).toMatchObject({ manualPickup: "claude_duet" });
      if (change === "checkout loss") {
        await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issueId));
      } else if (change === "session replacement") {
        await db.update(heartbeatRuns).set({ nativeSessionId: randomUUID() }).where(eq(heartbeatRuns.id, runId));
      } else if (change === "controller replacement") {
        await db.update(nativeRunFinalizations).set({ controllerGeneration: 2 }).where(eq(nativeRunFinalizations.runId, runId));
      } else {
        await db.update(heartbeatRuns).set({ nativePhase: change }).where(eq(heartbeatRuns.id, runId));
      }
      expect(await f.broker.tasks(f.principal)).toContainEqual(expect.objectContaining({ id: issueId }));
      await expect(f.broker.read(f.principal, assignmentId)).rejects.toThrow("execution authority");
      await expect(f.broker.operation(f.principal, assignmentId, randomUUID(), "accept", {})).rejects.toThrow("execution authority");
      const projection = await project();
      expect(projection?.manualPickup).toBeUndefined();
      expect(projection?.manualPickupExpiresAt).toBeUndefined();
      expect(projection).toMatchObject(change === "turn_stopping"
        ? { phase: "finishing", cause: "duet_stopping", canStop: false }
        : { phase: "waiting_for_provider", cause: "duet_assignment_unavailable", canStop: true });
      expect(await capabilities()).toMatchObject({ result: { ready: false, assignment: null } });
      await expect(pickup()).rejects.toMatchObject({ code: "access_denied" });
      expect(await f.broker.canStartNewWork(companyId, agentId, f.snapshot.bindingId, "claude_duet")).toBe(false);
      if (change === "turn_stopping") {
        await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignmentId));
        await expect(pickup()).rejects.toMatchObject({ code: "access_denied" });
      } else if (change === "checkout loss") {
        await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
        expect(await pickup()).toMatchObject({ result: { runId, assignment: offered } });
        expect(await project()).toMatchObject({ manualPickup: "claude_duet" });
      } else if (change === "controller replacement") {
        await db.update(nativeRunFinalizations).set({ recoveryState: "awaiting_runner_reattach",
          recoveryHistory: [{ disposition: "reattach_remote_runner", at: new Date().toISOString() }],
        }).where(eq(nativeRunFinalizations.runId, runId));
        expect(await project()).toMatchObject({ phase: "reconnecting" });
        expect(await pickup()).toMatchObject({ result: { runId, status: "running", assignment: null } });
        expect(await capabilities()).toMatchObject({ result: { assignment: { id: assignmentId, runId } } });
        expect(await tools.callTool(f.principal, "paperclip_duet_read", { assignmentId }))
          .toMatchObject({ result: { status: "pending", phase: "reconnecting" } });
      }
    } finally {
      await f.events.stop();
    }
  }, 30_000);

  it.each(["openai_dot", "claude_duet"] as const)("refreshes chat once per committed %s offer and acceptance", async provider => {
    const { f, companyId, agentId, issueId, runId, port, binding, offer } = await prepareOffer(provider);
    const updates: Array<Promise<string | undefined>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, event => {
      if (event.type !== "heartbeat.run.progress" || event.payload.executionProjectionChanged !== true) return;
      expect(event.payload).toMatchObject({ issueId, runId, agentId });
      updates.push(executionProjectionsForRuns(db, companyId, [runId]).then(rows => rows.get(runId)?.phase));
    });
    try {
      await port.dispatch(offer);
      expect.soft(await Promise.all(updates)).toEqual(["waiting_for_provider"]);
      const activeSubscription = and(
        eq(mcpEventSubscriptions.companyId, companyId),
        eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId),
      );
      const [original] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, runId));
      if (provider === "openai_dot") {
        await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(Date.now() - 1) }).where(activeSubscription);
      }
      await port.dispatch(offer);
      expect.soft(updates).toHaveLength(1);
      const assignments = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, runId));
      expect(assignments).toEqual([original]);
      const [assignment] = assignments;
      if (provider === "openai_dot") {
        const references = await db.select({ sourceEventId: dotMailboxItems.sourceEventId }).from(dotMailboxItems)
          .where(and(eq(dotMailboxItems.bindingId, f.snapshot.bindingId), eq(dotMailboxItems.kind, "assignment")));
        expect(references).toEqual([{ sourceEventId: offer.sourceEventId }]);
        await f.events.subscribe(f.principal, f.subscription);
      }
      const inbox = await f.broker.mailbox(f.principal);
      if (provider === "openai_dot") expect(inbox).toMatchObject({ pendingOffer: { assignmentId: assignment!.id } });
      else expect(inbox).not.toHaveProperty("pendingOffer");
      const requestId = randomUUID();
      await f.broker.operation(f.principal, assignment!.id, requestId, "accept", {});
      const acceptance = { sourceEventId: randomUUID(), payload: { binding, requestId, outcome: { status: "accepted" } } };
      await port.settle(acceptance);
      expect(await Promise.all(updates)).toEqual(["waiting_for_provider", "working"]);
      expect(await f.broker.mailbox(f.principal, inbox.nextCursor)).not.toHaveProperty("pendingOffer");
      await port.settle(acceptance);
      expect(updates).toHaveLength(2);
      await db.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } })
        .where(eq(heartbeatRuns.id, runId));
      await expect(port.dispatch(offer)).rejects.toThrow(provider === "claude_duet" ? "no longer has authority" : "no longer owns");
      expect(updates).toHaveLength(2);
    } finally {
      unsubscribe();
      await f.events.stop();
    }
  }, 30_000);

  it.each([["grok_bot", "grok"], ["claude_duet", "duet"], ["openai_dot", "dot"]] as const)(
    "keeps a pending %s acceptance fenced and recoverable through controller handoff", async (provider, prefix) => {
    const f = await fixture({ provider });
    const { run, assignment } = await offeredWork(f);
    const [task] = await db.insert(issues).values({
      companyId: f.company.id, title: "Recover a single pending acceptance", status: "in_progress",
      assigneeAgentId: f.agent.id, executionRunId: run.id,
    }).returning({ id: issues.id });
    const issueId = task!.id;
    const companyId = f.company.id;
    const owner = and(eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, run.id));
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issueId,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId, issueId, phase: "observed",
      controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    const requestId = randomUUID();
    const assignmentId = assignment.id;
    const tools = createDotRunnerMcpTools(db);
    const status = () => tools.callTool(f.principal, `paperclip_${prefix}_operation_status`, { assignmentId, requestId });
    const read = () => tools.callTool(f.principal, `paperclip_${prefix}_read`, { assignmentId });
    const port = f.broker.port({ binding: { companyId, agentId: f.agent.id, runId: run.id, issueId },
      provider: { kind: provider, binding: f.snapshot } });
    const send = vi.fn(async () => {});
    let detach: (() => Promise<void>) | undefined;
    try {
      const inbox = await f.broker.mailbox(f.principal);
      if (provider === "openai_dot") expect(inbox).toMatchObject({ pendingOffer: { assignmentId } });
      else expect(inbox).not.toHaveProperty("pendingOffer");
      await expect(f.broker.operation(f.principal, assignmentId, requestId, "accept", {}))
        .resolves.toMatchObject({ status: "pending", requestId });
      const unresolved = (state: "reserved" | "admitted") => ({
        outcome: "completed",
        result: {
          status: state, assignmentId, requestId,
          message: expect.stringMatching(new RegExp(`only paperclip_${prefix}_operation_status.*same assignmentId and requestId`)),
        },
      });
      await expect(status()).resolves.toEqual(unresolved("reserved"));
      const disconnect = await port.attach(async () => {}, undefined, true);
      try {
        await vi.waitFor(async () => expect(await status()).toEqual(unresolved("admitted")), { timeout: 4_000 });
      } finally {
        await disconnect();
      }
      await port.settle({ sourceEventId: randomUUID(), payload: { requestId, binding: { ...f.snapshot, runId: run.id,
        normalizedSessionId: assignment.normalizedSessionId, turnId: assignment.turnId, assignmentRevision: assignment.revision },
        outcome: { status: "accepted" } } } as Parameters<typeof port.settle>[0]);
      const reconnecting = { outcome: "completed", result: { status: "pending", phase: "reconnecting",
        retryAfterMs: 5000, message: expect.stringContaining("same") } };
      await db.update(nativeRunFinalizations).set({ recoveryState: "awaiting_runner_reattach",
        recoveryHistory: [{ disposition: "restart_suspended", at: new Date().toISOString() }], leaseExpiresAt: new Date(Date.now() - 100) }).where(owner);
      await expect(status()).resolves.toMatchObject(reconnecting);
      await db.update(nativeRunFinalizations).set({ controllerGeneration: assignment.controllerGeneration + 1,
        recoveryHistory: [{ disposition: "reattach_remote_runner", at: new Date().toISOString() }], leaseExpiresAt: new Date(Date.now() + 60_000) }).where(owner);
      await expect(status()).resolves.toMatchObject(reconnecting);
      await expect(read()).resolves.toMatchObject(reconnecting);
      await expect(f.broker.operation(f.principal, assignmentId, randomUUID(), "finish", {})).rejects.toThrow();
      const receipts = () => db.select({ requestId: dotRunnerOperations.requestId, observedAt: dotRunnerOperations.observedAt })
        .from(dotRunnerOperations).where(and(eq(dotRunnerOperations.companyId, companyId), eq(dotRunnerOperations.assignmentId, assignmentId)));
      expect(await receipts()).toEqual([{ requestId, observedAt: null }]);
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      await expect(status()).rejects.toThrow("execution authority");
      await db.update(issues).set({ executionRunId: run.id }).where(eq(issues.id, issueId));
      const stop = { executionCancellation: { state: "requested", requestedAt: new Date().toISOString() } };
      await db.update(heartbeatRuns).set({ resultJson: stop }).where(eq(heartbeatRuns.id, run.id));
      await expect(read()).rejects.toThrow("execution authority");
      await expect(status()).rejects.toThrow("execution authority");
      await db.update(heartbeatRuns).set({ resultJson: null }).where(eq(heartbeatRuns.id, run.id));
      await expect(port.attach(send, undefined, false)).rejects.toThrow("checkpoint");
      await expect(status()).resolves.toMatchObject(reconnecting);
      const progress = vi.fn();
      const unsubscribe = subscribeCompanyLiveEvents(companyId, progress);
      try {
        detach = await port.attach(send, undefined, true);
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({
          type: "heartbeat.run.progress", payload: expect.objectContaining({ issueId, runId: run.id, executionProjectionChanged: true }),
        }));
      } finally {
        unsubscribe();
      }
      await expect(status()).resolves.toEqual({ outcome: "completed", result: { status: "accepted" } });
      expect(await receipts()).toEqual([{ requestId, observedAt: provider === "grok_bot" ? expect.any(Date) : null }]);
      expect(send).not.toHaveBeenCalled();
      await db.update(heartbeatRuns).set({ resultJson: stop }).where(eq(heartbeatRuns.id, run.id));
      await expect(read()).rejects.toThrow("execution authority");
      await expect(status()).rejects.toThrow("execution authority");
      await expect(f.broker.operation(f.principal, assignmentId, randomUUID(), "finish", {})).rejects.toThrow();
      await db.update(dotRunnerAssignments).set({ status: "fenced" }).where(eq(dotRunnerAssignments.id, assignmentId));
      await expect(status()).rejects.toThrow("Assignment authority");
    } finally {
      await detach?.();
      await f.events.stop();
    }
  }, 30_000);

  async function grokAdmissionFixture() {
    const f = await fixture({ provider: "grok_bot" }), { run, assignment } = await offeredWork(f);
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Current controller task",
      assigneeAgentId: f.agent.id, executionRunId: run.id, status: "in_progress" }).returning({ id: issues.id });
    const issueId = issue!.id;
    await db.update(heartbeatRuns).set({ status: "running", runtimeMode: "native", nativeIssueId: issueId,
      nativeSessionId: assignment.normalizedSessionId }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ runId: run.id, companyId: f.company.id, issueId,
      phase: "observed", controllerGeneration: assignment.controllerGeneration, leaseExpiresAt: new Date(Date.now() + 60_000) });
    onTestFinished(() => f.events.stop());
    return { f, run, assignment, issueId };
  }

  it("checks for remote Grok reservations when the notification listener reconnects", async () => {
    const { f, run, assignment, issueId } = await grokAdmissionFixture();
    const replica = createDb(externalUrl ?? temporary.connectionString);
    const port = f.broker.port({
      binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id, issueId },
      provider: { kind: "grok_bot", binding: f.snapshot },
    });
    const requestId = randomUUID();
    const send = vi.fn(async () => {});
    let detach: (() => Promise<void>) | undefined;
    // Keep the periodic drain asleep. A reconnect carries no receipt ID.
    const timers = vi.spyOn(globalThis, "setTimeout");
    const drainTimer = () => timers.mock.calls.findIndex(([callback, ms]) =>
      ms === 2_000 && typeof callback === "function" && callback.name === "kick");
    try {
      detach = await port.attach(send, undefined, true);
      await vi.waitFor(() => expect(drainTimer()).toBeGreaterThanOrEqual(0), { timeout: 5_000 });
      clearTimeout(timers.mock.results[drainTimer()]!.value);
      timers.mockRestore();
      await dotRunnerBroker(replica).operation(f.principal, assignment.id, requestId, "accept", {}, undefined, { deadline: 0 });
      expect(send).not.toHaveBeenCalled();
      reconcileDatabaseWorkNotifications(db);
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ requestId })), { timeout: 5_000 });
    } finally {
      timers.mockRestore();
      await detach?.();
      await replica.$client.end({ timeout: 2 });
    }
  }, 30_000);

  it("delivers a remote Grok reservation without replaying other sends on that run", async () => {
    const { f, run, assignment, issueId } = await grokAdmissionFixture();
    const replica = createDb(externalUrl ?? temporary.connectionString);
    const remote = dotRunnerBroker(replica);
    const port = f.broker.port({
      binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id, issueId },
      provider: { kind: "grok_bot", binding: f.snapshot },
    });
    const pending = Promise.withResolvers<void>();
    const admitted = randomUUID(), sending = randomUUID(), fresh = randomUUID();
    const sent: string[] = [];
    let detach: (() => Promise<void>) | undefined;
    try {
      detach = await port.attach(async command => {
        sent.push(command.requestId);
        if (command.requestId !== admitted) await pending.promise;
      }, undefined, true);
      const progress = (broker: typeof f.broker, requestId: string) =>
        broker.operation(f.principal, assignment.id, requestId, "progress", {}, undefined, { deadline: 0 });
      await progress(f.broker, admitted);
      await vi.waitFor(async () => {
        const [row] = await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.requestId, admitted));
        expect(row?.status).toBe("admitted");
      });
      await progress(f.broker, sending);
      await vi.waitFor(() => expect(sent).toContain(sending), { timeout: 5_000 });
      enableDatabaseWorkNotifications(replica);
      await replica.$client.listen(DATABASE_WORK_CHANNEL, payload => receiveDatabaseWorkNotification(db, payload));
      await progress(remote, fresh);
      // The drain blocks at "sending", so only the hint can deliver "fresh".
      // Both paths must make progress before we release either send.
      await vi.waitFor(() => {
        expect(sent).toContain(fresh);
        expect(sent.filter(id => id === admitted).length).toBeGreaterThanOrEqual(2);
      }, { timeout: 7_000 });
    } finally {
      pending.resolve();
      await detach?.();
      await replica.$client.end({ timeout: 2 });
    }
  }, 30_000);

  it.each(["replacement", "recovery"] as const)("shares an in-flight Runner send during controller %s", async mode => {
    const { f, run, assignment, issueId } = await grokAdmissionFixture();
    const requestId = randomUUID();
    const accept = () => f.broker.operation(f.principal, assignment.id, requestId, "accept", {});
    const port = f.broker.port({
      binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id, issueId },
      provider: { kind: "grok_bot", binding: f.snapshot },
    });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const send = vi.fn(() => second.promise).mockImplementationOnce(() => first.promise);
    if (mode === "replacement") await expect(accept()).resolves.toMatchObject({ status: "pending" });
    let detach = await port.attach(send, undefined, true);
    try {
      if (mode === "replacement") {
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const retries = await Promise.all([accept(), accept(), accept()]);
        expect(retries.map(result => result.status)).toEqual(["pending", "pending", "pending"]);
        expect(send).toHaveBeenCalledOnce();
        await detach();
        detach = await port.attach(send, undefined, true);
      } else {
        await expect(accept()).resolves.toMatchObject({ status: "pending" });
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 7_000 });
      first.reject(new Error("lost acknowledgement"));
      await expect(accept()).resolves.toMatchObject({ status: "pending" });
      expect(send).toHaveBeenCalledTimes(2);
      await port.settle({ sourceEventId: randomUUID(), payload: { requestId, binding: { ...f.snapshot, runId: run.id,
        normalizedSessionId: assignment.normalizedSessionId, turnId: assignment.turnId, assignmentRevision: assignment.revision },
        outcome: { status: "accepted" } } } as Parameters<typeof port.settle>[0]);
      await expect(accept()).resolves.toMatchObject({ status: "accepted" });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      first.resolve();
      second.resolve();
      await detach();
    }
  }, 30_000);

  it.each(["concurrent retry", "detach during lookup", "detach during admission"] as const)(
    "sends only on the current controller after a %s", async mode => {
      const { f, run, assignment, issueId } = await grokAdmissionFixture();
      const measured = installDatabaseWorkSignals(drizzle(db.$client, { schema: db._.fullSchema }) as typeof db);
      const broker = dotRunnerBroker(measured);
      const port = broker.port({
        binding: { companyId: f.company.id, agentId: f.agent.id, runId: run.id, issueId },
        provider: { kind: "grok_bot", binding: f.snapshot },
      });
      const requestId = randomUUID();
      const accept = () => broker.operation(f.principal, assignment.id, requestId, "accept", {}, undefined, { deadline: 0 });
      const concurrent = mode === "concurrent retry";
      if (!concurrent) await expect(accept()).resolves.toMatchObject({ status: "pending" });
      const resume = Promise.withResolvers<void>();
      const delivered = Promise.withResolvers<void>();
      const pause = vi.fn(() => resume.promise);
      const send = vi.fn(() => delivered.promise);
      const stale = vi.fn(async () => {});
      if (mode === "detach during lookup") {
        const execute = measured.execute.bind(measured);
        let recovering = false;
        vi.spyOn(measured, "execute").mockImplementation((async (query: Parameters<typeof execute>[0]) => {
          const rows = await execute(query);
          if (rows[0]?.requestId === requestId) recovering = true;
          if (recovering && rows[0]?.id === assignment.id && !pause.mock.calls.length) await pause();
          return rows;
        }) as typeof measured.execute);
      }
      const transaction = measured.transaction.bind(measured);
      const admission = vi.spyOn(measured, "transaction").mockImplementation(async (work, config) => {
        const result = await transaction(work, config);
        if (result === true && mode !== "detach during lookup" && !pause.mock.calls.length) await pause();
        return result;
      });
      let detach = await port.attach(concurrent ? send : stale, undefined, true);
      try {
        if (concurrent) await expect(accept()).resolves.toMatchObject({ status: "pending" });
        await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
        if (concurrent) {
          await expect(accept()).resolves.toMatchObject({ status: "pending" });
        } else {
          await detach();
          detach = await port.attach(send, undefined, true);
        }
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const before = admission.mock.calls.length;
        resume.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(admission).toHaveBeenCalledTimes(before);
        expect(stale).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledOnce();
      } finally {
        resume.resolve();
        delivered.resolve();
        await detach();
      }
    }, 30_000,
  );

  async function admitWhileLocked(
    { f, assignment, issueId }: Awaited<ReturnType<typeof grokAdmissionFixture>>,
    change: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>,
  ) {
    const requestId = randomUUID();
    let attempt: Promise<unknown> | undefined;
    await db.transaction(async tx => {
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
      const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      attempt = f.broker.operation(f.principal, assignment.id, requestId, "accept", {})
        .then(result => ({ result }), error => ({ error }));
      await vi.waitFor(async () => {
        const [state] = await db.execute<{ waiting: boolean }>(sql`select exists (
          select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'
            and query ilike '%issues%' and ${holder!.pid}=any(pg_blocking_pids(pid))
        ) as waiting`);
        expect(state?.waiting).toBe(true);
      }, { timeout: 5_000, interval: 20 });
      await change(tx);
    });
    return attempt;
  }

  it.each(["grant", "permission", "membership", "agent scope", "agent purpose", "legacy access"] as const)(
    "refuses Grok admission when the operator loses %s during the issue lock wait", async loss => {
      const state = await grokAdmissionFixture();
      const { f, assignment } = state;
      if (loss === "legacy access") {
        await db.update(mcpOauthGrants).set({ scopes: ["paperclip:agent"] }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
      }
      const result = await admitWhileLocked(state, async tx => {
        if (loss === "grant") {
          await tx.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        } else if (loss === "agent scope") {
          await tx.update(mcpOauthGrants).set({ scopes: ["offline_access"] }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        } else if (loss === "agent purpose") {
          await tx.update(mcpOauthGrants).set({ purpose: "personal" }).where(eq(mcpOauthGrants.id, f.principal.grant.id));
        } else if (loss === "legacy access") {
          await tx.update(mcpOauthTokens).set({ expiresAt: new Date(0) }).where(and(
            eq(mcpOauthTokens.grantId, f.principal.grant.id), eq(mcpOauthTokens.kind, "access"),
          ));
        } else if (loss === "permission") {
          await tx.delete(principalPermissionGrants).where(and(
            eq(principalPermissionGrants.companyId, f.company.id), eq(principalPermissionGrants.principalType, "user"),
            eq(principalPermissionGrants.principalId, f.userId), eq(principalPermissionGrants.permissionKey, "agents:create"),
          ));
        } else {
          await tx.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
            eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, f.userId),
          ));
        }
      });
      expect(result).toMatchObject({ error: { status: 403 } });
      expect(await db.select({ id: dotRunnerOperations.id }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignment.id))).toEqual([]);
    }, 30_000,
  );

  it("checks the Grok controller in one read and rechecks the lease after waiting for the issue lock", async () => {
    const state = await grokAdmissionFixture();
    const { f, run, assignment } = state;
    const databaseUrl = externalUrl ?? temporary.connectionString;
    const meteredDb = createDb(databaseUrl);
    const meter = meterDatabaseStatements(meteredDb, databaseUrl);
    const requestId = randomUUID();
    try {
      meter.startLog();
      await expect(dotRunnerBroker(meteredDb).operation(f.principal, assignment.id, requestId, "accept", {}))
        .resolves.toMatchObject({ status: "pending", requestId });
      const admission = meter.stopLog().filter(statement => statement.inTransaction);

      const expiredOperation = await admitWhileLocked(state, async tx => {
        await tx.update(nativeRunFinalizations).set({ leaseExpiresAt: new Date(0) }).where(eq(nativeRunFinalizations.runId, run.id));
      });
      expect(expiredOperation).toMatchObject({ error: { message: "Native controller no longer owns this exact assignment." } });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignment.id))).toEqual([{ requestId }]);

      const assignmentLock = admission.findIndex(statement => /from "?dot_runner_assignments"?\s+where.*for update/i.test(statement.sql));
      expect(assignmentLock).toBeGreaterThanOrEqual(0);
      const authorityReads = admission.slice(0, assignmentLock).filter(statement =>
        /"(company_memberships|mcp_oauth_grants|principal_permission_grants)"/.test(statement.sql));
      expect(authorityReads).toHaveLength(1);
      const receiptLookup = admission.findIndex(statement => /from "?dot_runner_operations"?\s+where.*request_id/i.test(statement.sql));
      expect(receiptLookup).toBeGreaterThan(assignmentLock);
      const controllerReads = admission.slice(assignmentLock + 1, receiptLookup).map(statement => statement.sql);
      expect(controllerReads).toHaveLength(1);
      expect(controllerReads[0]).toMatch(/from "heartbeat_runs" inner join "native_run_finalizations".*left join "issues"/i);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  }, 30_000);

  it("verifies reconnects and wakes the same outstanding assignment after exhausted delivery", async () => {
    const f = await fixture();
    const { assignment } = await activeDotCallbackOffer(f);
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

  it.each([
    ["openai_dot", "targeted", "paperclip"], ["openai_dot", "paged", "paperclip"],
    ["openai_dot", "paged", "after_reset"],
    ["claude_duet", "paged", "paperclip"], ["claude_duet", "paged", "after_reset"],
  ] as const)("returns one %s chat reply after corrections on both sides of acceptance (%s, %s)", async (provider, delivery, origin) => {
    const prefix = provider === "claude_duet" ? "paperclip_duet" : "paperclip_dot";
    const acceptId = randomUUID();
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close, status, recordTiming } =
      await startExternalChatAssignment(provider, "What is ten plus one?", origin, acceptId, false, false, 25_000);
    const { db } = f;
    const service = issueService(db);
    const send = async (body: string) => {
      const issue = (await service.getById(issueId))!;
      const comment = await service.addComment(issueId, body, { userId: f.userId }, { clientRequestId: randomUUID() });
      if (origin === "after_reset") expect(comment.conversationSessionGeneration).toBeNull();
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
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id));
      expect(runs).toEqual(Array(origin === "after_reset" ? 2 : 1).fill({ status: "succeeded" }));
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
      expect(await f.broker.capabilities(f.principal)).toMatchObject({ ready: true, assignment: { id: assignmentId, status: "accepted" } });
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
      expect(await f.broker.capabilities(f.principal)).toMatchObject({ ready: false, assignment: null });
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
      expect(work.completionInstructions).toMatch(/pending, reserved or admitted.*paperclip_duet_operation_status.*result\.completionReport.*paperclip_duet_finish/);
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
        if (scenario === "first reply" || scenario === "lost response" || scenario === "correction" || scenario === "Stop") {
          expect(await call("paperclip_dot_inbox", { includeAssignment: true, assignmentView: "compact_direct_chat" }))
            .toMatchObject({ pendingOffer: { assignment: { offerView: "compact_direct_chat", assignmentId,
              completionContract: work.completionContract } } });
        }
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
      const assigneeAgentId = randomUUID();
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
          await db.insert(agents).values({ id: assigneeAgentId, companyId: company.id, name: "Report owner", status: "idle" });
          await db.insert(issues).values([
            { ...task, id: ids[0]!, identifier: `${identifier}0`, status: "todo" },
            { ...task, id: taskId, identifier, assigneeAgentId },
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
          const inbox = await call("paperclip_dot_inbox", { includeAssignment: true, assignmentView: "compact_direct_chat" });
          expect(inbox.pendingOffer.assignment).toMatchObject({ offerView: "compact_direct_chat", assignmentId,
            tools: work.tools, currentMessage: work.currentMessage, completionContract: work.completionContract });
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
          expect(lookup).toMatchObject({ ok: true, data: { id: taskId, identifier, status: "done", assigneeAgentId, commentCount: 12 } });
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
          expect(await invoke("get_agent", { actorId: assigneeAgentId }))
            .toMatchObject({ actor: { id: assigneeAgentId, name: "Report owner" } });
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
