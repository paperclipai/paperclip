import { grokRoutineService } from "../services/grok-bot/routine.js";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createPublicMcpTransfers } from "../services/public-mcp/file-transfers.js";
import { externalObjectService } from "../services/external-objects.js";
import { conflict } from "../errors.js";
import { issueService } from "../services/issues.js";
import { issueReferenceService } from "../services/issue-references.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { assets, budgetPolicies, costEvents, grokBotDispatches, grokBotRoutines, agents, companies, companyMemberships, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, heartbeatRunEvents, heartbeatRuns, mcpOauthGrants, issueAttachments, issueRecoveryActions, agentWakeupRequests, issueComments, issueThreadInteractions, issues, nativeRunResults, nativeRunFinalizations, completionContracts, workspaceOperations } from "@paperclipai/db";
import { canonicalNativeRuntimeContextDigest, DurablePrpControlPlane, externalOperationDigest, type StrictCompletionContractInput } from "../vendor/paperclip-runner/index.js";
import { createDotRunnerMcpTools, dotRunnerBroker } from "../services/dot-runner-broker.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { prepareNativeHeartbeatRun } from "../services/native-runtime/prepare-native-run.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { executePaperclipNativeSession } from "../services/native-runtime/native-session-executor.js";
import { registerAssignedMcpGateway } from "../services/native-runtime/assigned-mcp-tools.js";
import { type ToolGatewayService } from "../services/tool-gateway.js";
import { documentService } from "../services/documents.js";
import { explicitlyRequestsFileOutput } from "../services/native-runtime/native-deliverable-feedback.js";
import { finalizeNativeRun } from "../services/native-runtime/native-run-finalizer.js";
import { deliverConversationComments } from "../services/agent-conversations.js";
import { readGrokOutboxCarryover } from "../services/grok-bot/outbox.js";
import { prepareConnectorSkillDelivery } from "../services/connector-runtime.js";
import { heartbeatService } from "../services/heartbeat.js";
import * as dotFeedback from "../services/dot-assignment-follow-up.js";
import { createQueuedCommentQueue } from "../modules/wake-queue/index.js";
import { grokOperationRequestId } from "../modules/external-agents/grok-wake-offer.js";
import { hasAcknowledgedExternalReplyDecline } from "../modules/external-agents/index.js";
import { db, externalUrl, fixture, gateway, grokChatReplyInput, grokTestClient, holdGrokOperation, offeredNativeReview, offeredWork, receiveGrokOffer, root, startGrokChatAssignment, startRunnerTestServer, temporary, uploadGrantUrl, useDotRunnerHarness, type DotBroker } from "./helpers/dot-runner-harness.js";

vi.mock("../services/connector-runtime.js", { spy: true });

describe("durable Dot Runner integration (part 2)", () => {
  useDotRunnerHarness("paperclip-dot-runner-p2-");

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
      await startGrokChatAssignment("What is thirteen plus twenty-nine?", { includeAssignment: "default", install: held.install });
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
            expect((await call.send("paperclip_grok_tool", work.declineCall)).body.result).toMatchObject({ isError: true });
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
      expect((await call.send("paperclip_grok_tool", work.declineCall)).body.result).toMatchObject({ isError: true });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId),
          eq(dotRunnerOperations.requestId, work.declineCall.requestId)))).toEqual([]);
    } finally {
      await close();
    }
  }, 30_000);

  it.each(["accept", "report", "finish"] as const)("resumes a compact Grok reply from the pending %s receipt", async phase => {
    let heldId = "";
    const held = holdGrokOperation(() => heldId);
    const { heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment("What is 14 times 3?", { includeAssignment: true, accept: false, install: held.install });
    try {
      const input = { ...work.replyCall, arguments: { ...work.replyCall.arguments, summary: "42" } };
      heldId = phase === "finish" ? input.requestId : grokOperationRequestId(`${assignmentId}:${input.requestId}`, phase);
      const [pending] = await Promise.all([
        call("paperclip_grok_tool", input),
        held.waitForForward().then(() => held.setDisconnected(true)),
      ]);
      expect(pending).toMatchObject({ phase, status: "pending", assignmentId, requestId: heldId });
      const replay = { ...input, assignmentId: assignmentId.toUpperCase(), requestId: input.requestId.toUpperCase() };
      expect(await call("paperclip_grok_tool", replay)).toEqual(pending);
      if (phase === "report") {
        const changed = { ...replay, arguments: { ...input.arguments, summary: "43" } };
        expect((await call.send("paperclip_grok_tool", changed)).body.result).toMatchObject({ isError: true });
      }
      held.setDisconnected(false);
      if (phase !== "finish") {
        expect(heldId).not.toBe(input.requestId);
        const missing = await call.send("paperclip_grok_operation_status", { assignmentId, requestId: input.requestId });
        expect(missing.body.result).toMatchObject({ isError: true });
      }
      expect(["reserved", "admitted"]).toContain((await status(pending.requestId)).status);
      held.release();
      const outcome = phase === "accept" ? { status: "accepted" } : phase === "report"
        ? { status: "completed", isError: false, result: { accepted: true } } : { status: "completed" };
      await vi.waitFor(async () => expect(await status(pending.requestId)).toMatchObject(outcome), { timeout: 5_000 });
      if (phase !== "finish") {
        expect(await call("paperclip_grok_tool", input)).toMatchObject({ phase: "finish", status: "completed" });
      }
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" });
      expect(await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId))).toHaveLength(3);
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: "42" }]);
      expect(work.completionInstructions).toMatch(/pending[^.]*returned requestId/i);
      expect(work.completionInstructions).toMatch(/lost[^.]*replyCall\.requestId/i);
    } finally {
      held.release();
      await close();
    }
  }, 30_000);

  it("keeps a compact Grok reply on the same receipts across UUID spellings and settlement", async () => {
    const { f, heartbeat, issueId, assignment, assignmentId, call, work, close } =
      await startGrokChatAssignment("What is 19 plus 23?", { includeAssignment: "default", accept: false });
    try {
      // The chat reserved its wake at run start, and the offer filled that wake.
      expect(await db.select({ source: grokBotDispatches.sourceEventId, assignmentId: grokBotDispatches.assignmentId })
        .from(grokBotDispatches).where(and(eq(grokBotDispatches.bindingId, assignment.bindingId), eq(grokBotDispatches.kind, "mailbox_updated"))))
        .toEqual([{ source: `early-chat-run:${assignment.runId}`, assignmentId }]);
      const input = { ...work.replyCall, assignmentId: assignmentId.toUpperCase(),
        requestId: "aBcDEf12-3456-4789-ABcD-ef1234567890", arguments: { ...work.replyCall.arguments, summary: "42" } };
      const requestId = input.requestId.toLowerCase();
      const finish = await call("paperclip_grok_tool", input);
      expect(finish).toMatchObject({ phase: "finish", status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" });
      expect(await call("paperclip_grok_tool", input)).toEqual(finish);
      expect(await call("paperclip_grok_tool", { ...input, assignmentId, requestId })).toEqual(finish);
      const changed = { ...input, assignmentId, requestId, arguments: { ...input.arguments, summary: "43" } };
      expect((await call.send("paperclip_grok_tool", changed)).body.result).toMatchObject({ isError: true });
      const scope = `${assignmentId}:${requestId}`;
      const saved = await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId));
      expect(saved.map(row => row.id).sort()).toEqual([requestId, grokOperationRequestId(scope, "accept"),
        grokOperationRequestId(scope, "report")].sort());
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: "42" }]);
      await f.broker.revoke(f.company.id, f.agent.id, f.userId);
      expect((await call.send("paperclip_grok_tool", input)).status).toBe(401);
    } finally {
      await close();
    }
  }, 30_000);

  it("keeps a rejected legacy Grok acceptance rejected on exact retry", async () => {
    const { f, assignmentId, call, work, close } =
      await startGrokChatAssignment("What is six times seven?", { includeAssignment: "default", accept: false });
    try {
      const input = { ...work.replyCall, assignmentId: assignmentId.toUpperCase(),
        requestId: "8DA4663a-0754-441C-9d6A-c85397a550fd", arguments: { ...work.replyCall.arguments, summary: "42" } };
      const requestId = grokOperationRequestId(`${input.assignmentId}:${input.requestId}`, "accept");
      const outcome = { status: "rejected", message: "Runner rejected this operation." };
      const digest = externalOperationDigest("accept", {});
      await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId, requestId, digest,
        command: { requestId, action: "accept", input: {}, digest }, status: "rejected", outcome });
      expect(await call("paperclip_grok_tool", input)).toEqual({ ...outcome, phase: "accept", requestId });
      expect(await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId))).toEqual([{ id: requestId }]);
    } finally {
      await close();
    }
  }, 30_000);

  it.each(["accept", "finish"] as const)("recovers a pending legacy Grok %s without replacing its UUIDs", async phase => {
    const legacyRequestId = "8DA4663a-0754-441C-9d6A-c85397a550fd";
    let heldId = "";
    const held = holdGrokOperation(() => heldId);
    const { heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment("What is six times seven?", { includeAssignment: "default", accept: false, install: held.install });
    try {
      const scope = `${assignmentId.toUpperCase()}:${legacyRequestId}`;
      const acceptId = grokOperationRequestId(scope, "accept");
      const reportId = grokOperationRequestId(scope, "report");
      const requestId = legacyRequestId.toLowerCase();
      const input = { ...work.replyCall, assignmentId, requestId, arguments: { ...work.replyCall.arguments, summary: "42" } };
      heldId = phase === "accept" ? acceptId : legacyRequestId;
      const submit = async () => {
        const acceptance = await call("paperclip_grok_accept", { assignmentId, requestId: acceptId });
        if (phase === "accept") return acceptance;
        const { report } = grokChatReplyInput(assignmentId, legacyRequestId, reportId, work, "42").arguments;
        for (const criterion of report.arguments.completionClaim.criteria) criterion.status = "satisfied";
        return call("paperclip_grok_finish", { assignmentId, requestId: legacyRequestId, reportRequestId: reportId, report });
      };
      const [pending] = await Promise.all([submit(), held.waitForForward().then(() => held.setDisconnected(true))]);
      expect(pending).toMatchObject({ status: "pending" });
      const original = { ...input, assignmentId: assignmentId.toUpperCase(), requestId: legacyRequestId };
      expect(await call("paperclip_grok_tool", phase === "accept" ? original : input)).toMatchObject({ phase, status: "pending" });
      held.setDisconnected(false);
      held.release();
      await vi.waitFor(async () => expect(await status(heldId)).toMatchObject({
        status: phase === "accept" ? "accepted" : "completed",
      }), { timeout: 5_000 });
      if (phase === "accept") expect(await call("paperclip_grok_tool", original)).toMatchObject({ status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      const finish = await status(requestId);
      expect(await call("paperclip_grok_tool", input)).toEqual({ ...finish, phase: "finish" });
      const changed = { ...input, arguments: { ...input.arguments, summary: "43" } };
      expect((await call.send("paperclip_grok_tool", changed)).body.result).toMatchObject({ isError: true });
      const saved = await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId));
      expect(saved.map(row => row.id).sort()).toEqual([acceptId, reportId, requestId].sort());
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: "42" }]);
    } finally {
      held.release();
      await close();
    }
  }, 30_000);

  it.each([["grok_bot", "grok"], ["openai_dot", "dot"], ["claude_duet", "duet"]] as const)(
    "reports only an authorized missing %s operation through MCP", async (provider, prefix) => {
      const { f, run, assignment } = await offeredNativeReview(provider);
      const client = grokTestClient(f);
      const name = `paperclip_${prefix}_operation_status`;
      const assignmentId = assignment.id, requestId = randomUUID();
      const lookup = () => client.send(name, { assignmentId, requestId });
      try {
        expect((await lookup().unset("Authorization")).status).toBe(401);
        const denied = await client.send(name, { assignmentId: randomUUID(), requestId });
        expect(denied.body.result.isError).toBe(true);
        expect(denied.body.result).not.toHaveProperty("structuredContent");
        const unrelated = vi.spyOn(f.broker, "operationStatus").mockRejectedValueOnce(conflict("Operation does not exist."));
        try {
          const ambiguous = (await lookup()).body.result;
          expect(ambiguous).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("could not confirm") }] });
          expect(ambiguous).not.toHaveProperty("structuredContent");
        } finally {
          unrelated.mockRestore();
        }
        const missing = (await lookup()).body.result;
        expect(missing).toMatchObject({
          isError: true,
          structuredContent: { outcome: "rejected", code: "operation_not_found", message: expect.stringContaining("Operation does not exist.") },
        });
        expect(JSON.parse(missing.content[0].text)).toEqual(missing.structuredContent);
        expect(missing.structuredContent.message).toContain("same IDs and arguments");
        const unknown = randomUUID();
        await db.insert(dotRunnerOperations).values({
          companyId: f.company.id, assignmentId, requestId: unknown, status: "unknown", command: {}, digest: "test",
        });
        expect(await client(name, { assignmentId, requestId: unknown })).toEqual({ status: "unknown", requestId: unknown });
        await db.update(nativeRunFinalizations).set({
          recoveryState: "awaiting_runner_reattach", leaseExpiresAt: new Date(Date.now() - 100),
          recoveryHistory: [{ disposition: "restart_suspended", at: new Date().toISOString() }],
        }).where(eq(nativeRunFinalizations.runId, run.id));
        expect(await client(name, { assignmentId, requestId })).toMatchObject({ status: "pending", phase: "reconnecting" });
        await db.update(heartbeatRuns).set({ resultJson: {
          executionCancellation: { state: "requested", requestedAt: new Date().toISOString() },
        } }).where(eq(heartbeatRuns.id, run.id));
        const stopped = (await lookup()).body.result;
        expect(stopped).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("execution authority") }] });
        expect(stopped).not.toHaveProperty("structuredContent");
        expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
          .where(eq(dotRunnerOperations.assignmentId, assignmentId))).toEqual([{ requestId: unknown }]);
      } finally {
        await f.events.stop();
      }
    },
  );

  it("recovers a lost pending corrected Grok reply using only the advertised IDs", async () => {
    let reportId = "";
    const held = holdGrokOperation(() => reportId);
    const { f, heartbeat, issueId, assignment, call, work, close } =
      await startGrokChatAssignment("What is 17 plus 25?", { includeAssignment: "default", accept: false, install: held.install });
    try {
      const issue = (await issueService(db).getById(issueId))!;
      const correction = "Use 17 plus 26 instead.";
      await issueService(db).addComment(issueId, correction, { userId: f.userId }, { clientRequestId: randomUUID() });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      const { assignmentId, requestId } = work.replyCall;
      const reply = (summary: string, feedbackReceipt?: string) => ({
        ...work.replyCall, arguments: { ...work.replyCall.arguments, summary, feedbackReceipt },
      });
      const feedback = await call("paperclip_grok_tool", reply("42"));
      expect(feedback).toMatchObject({ status: "feedback_required", feedbackReceipt: expect.any(String), comments: [{ body: correction }] });
      const corrected = reply("43", feedback.feedbackReceipt);
      reportId = grokOperationRequestId(`${assignmentId}:${requestId}`, "report");
      const [lost] = await Promise.all([
        call.send("paperclip_grok_tool", corrected).set("X-Test-Drop-Response", "1")
          .then(() => null, (error: NodeJS.ErrnoException) => error.code),
        held.waitForForward().then(() => held.setDisconnected(true)),
      ]);
      expect(lost).toBe("ECONNRESET");
      const missing = await call.send("paperclip_grok_operation_status", { assignmentId, requestId });
      expect(missing.body.result).toMatchObject({ isError: true, structuredContent: { code: "operation_not_found" } });
      const pending = await call("paperclip_grok_tool", corrected);
      expect(pending).toMatchObject({ phase: "report", status: "pending", assignmentId, requestId: reportId });
      held.setDisconnected(false);
      const poll = () => call("paperclip_grok_operation_status", { assignmentId, requestId: pending.requestId });
      expect(["reserved", "admitted"]).toContain((await poll()).status);
      held.release();
      await vi.waitFor(async () => expect(await poll()).toMatchObject({
        status: "completed", isError: false, result: { accepted: true },
      }), { timeout: 5_000 });
      expect(await call("paperclip_grok_tool", corrected)).toMatchObject({ phase: "finish", status: "completed" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await heartbeat.getRun(assignment.runId)).toMatchObject({ status: "succeeded" });
      expect(await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId))).toHaveLength(3);
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)))).toEqual([{ body: "43" }]);
    } finally {
      held.setDisconnected(false);
      held.release();
      await close();
    }
  }, 30_000);

  it("recovers an exact compact Grok reply after a lost finish response", async () => {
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
      const dropped = await call.send("paperclip_grok_tool", input).set("X-Test-Drop-Response", "1")
        .then(() => null, (error: NodeJS.ErrnoException) => error.code);
      expect(dropped).toBe("ECONNRESET");
      const finish = await vi.waitFor(async () => {
        const receipt = await status(assignmentId);
        expect(receipt).toMatchObject({ status: "completed" });
        return receipt;
      }, { timeout: 8_000 });
      expect(await call("paperclip_grok_tool", input)).toEqual({ ...finish, phase: "finish" });
      const receipts = await operations();
      expect(receipts).toHaveLength(3);
      expect(new Set(receipts.map(row => row.id)).size).toBe(3);
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await call("paperclip_grok_tool", input)).toEqual({ ...finish, phase: "finish" });
      for (const changed of [
        { ...input, requestId: randomUUID() },
        { ...input, arguments: { ...input.arguments, summary: "43" } },
        { ...input, arguments: { ...input.arguments, satisfiedContract: "wrong" } },
        { ...input, arguments: { ...input.arguments, feedbackReceipt: randomUUID() } },
        { ...input, arguments: { ...input.arguments, feedbackCursor: randomUUID() } },
      ]) {
        expect((await call.send("paperclip_grok_tool", changed)).body.result).toMatchObject({ isError: true });
      }
      expect(new Set((await operations()).map(row => row.id))).toEqual(new Set(receipts.map(row => row.id)));
      expect(await db.select({ body: issueComments.body }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.createdByRunId, assignment.runId))))
        .toEqual([{ body: answer }]);
    } finally {
      await close();
    }
  }, 30_000);

  it("keeps the one-call Grok reply when the Runner masks the sample header in a connector guide", async () => {
    const guide = await readFile(new URL("../../../skills/microsoft-teams/SKILL.md", import.meta.url), "utf8");
    vi.mocked(prepareConnectorSkillDelivery).mockImplementation(async config => ({ config, instructions: guide }));
    onTestFinished(() => { vi.mocked(prepareConnectorSkillDelivery).mockReset(); });
    const { assignmentId, heartbeat, assignment, call, work, close } = await startGrokChatAssignment(
      "What is twenty-one plus twenty-one?", { includeAssignment: "default", accept: false });
    try {
      expect(work).toMatchObject({ offerView: "compact_direct_chat",
        replyCall: { assignmentId, name: "paperclip_grok_accept_and_reply" } });
      const { prompt } = JSON.parse(work.text).task;
      expect(prompt).toContain("# Microsoft Teams task tools");
      expect(prompt).toContain("Authorization: Bearer [REDACTED]");
      expect(prompt).not.toContain("Bearer $PAPERCLIP_API_KEY");
      expect(await call("paperclip_grok_tool", { ...work.replyCall, arguments: { ...work.replyCall.arguments, summary: "42" } }))
        .toMatchObject({ phase: "finish" });
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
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
      for (const duplicate of [reportRequestId, acceptRequestId]) {
        expect((await call.send("paperclip_grok_tool", { ...input, requestId: duplicate.toUpperCase() })).body.result)
          .toMatchObject({ isError: true });
      }
      expect(await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(eq(dotRunnerOperations.assignmentId, assignmentId))).toEqual([]);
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
      const spans = await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.runId, assignment.runId), eq(heartbeatRunEvents.eventType, "run.performance.span"),
        sql`${heartbeatRunEvents.payload}->>'span' = 'runner.turn.submit'`,
      ));
      expect(spans).toHaveLength(1);
      const timing = spans[0]!.payload!;
      for (const field of ["sessionAdmissionMs", "initialSnapshotMs", "initialCheckpointMs",
        "checkpointToInputsMs", "firstTurnInputsMs", "sessionAppendMs", "dispatchAppendMs"]) {
        expect(timing[field]).toBeGreaterThanOrEqual(0);
      }
    } finally { await close(); }
  }, 30_000);

  it("settles a declined compact Grok reply without publishing and answers the next human message", async () => {
    const acceptId = randomUUID();
    const { f, heartbeat, issueId, assignment, assignmentId, call, status, work, close } =
      await startGrokChatAssignment("Reply with one only if I approve.", { includeAssignment: "default", accept: false });
    try {
      const requestId = grokOperationRequestId(assignmentId, "decline");
      const decline = { assignmentId, requestId, name: "paperclip_grok_decline_reply", arguments: { reason: "user_declined" } };
      expect(work.declineCall).toEqual(decline);
      const receipts = () => db.select({ requestId: dotRunnerOperations.requestId, status: dotRunnerOperations.status,
        outcome: dotRunnerOperations.outcome }).from(dotRunnerOperations).where(eq(dotRunnerOperations.assignmentId, assignmentId));
      expect((await call.send("paperclip_grok_tool", decline)).body.result).toMatchObject({ isError: true });
      expect(await receipts()).toEqual([]);
      await call("paperclip_grok_accept", { assignmentId, requestId: acceptId });
      await vi.waitFor(async () => expect(await status(acceptId)).toMatchObject({ status: "accepted" }));
      for (const invalid of [
        { ...decline, arguments: { reason: "completed" } },
        { ...decline, arguments: { ...decline.arguments, summary: "One." } },
        { ...decline, requestId: acceptId },
      ]) {
        expect((await call.send("paperclip_grok_tool", invalid)).body.result).toMatchObject({ isError: true });
      }
      expect(await receipts()).toMatchObject([{ requestId: acceptId, status: "completed" }]);
      const expected = { status: "declined", requestId, reason: "user_declined", reportedBy: "grok_bot", replyPublished: false };
      const first = await call("paperclip_grok_tool", decline);
      if (first.status === "pending") {
        await vi.waitFor(async () => expect(await status(requestId)).toEqual(expected), { timeout: 8_000 });
      } else {
        expect(first).toEqual(expected);
      }
      await heartbeat.waitForRunExecutionDrain(assignment.runId, { timeoutMs: 8_000 });
      expect(await call("paperclip_grok_tool", decline)).toEqual(expected);
      expect(await status(requestId)).toEqual(expected);
      expect((await call.send("paperclip_grok_tool", { ...decline, arguments: { reason: "completed" } })).body.result)
        .toMatchObject({ isError: true });
      expect((await receipts()).filter(row => row.requestId === requestId)).toEqual([
        { requestId, status: "completed", outcome: expected },
      ]);
      expect(await receipts()).toHaveLength(2);
      expect(await db.select({ status: dotRunnerAssignments.status }).from(dotRunnerAssignments)
        .where(eq(dotRunnerAssignments.id, assignmentId))).toEqual([{ status: "settled" }]);
      const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, assignment.runId));
      expect(cancelled).toMatchObject({
        status: "cancelled", resultJson: { cancelledByActorType: "agent" },
      });
      expect(await hasAcknowledgedExternalReplyDecline(db, cancelled!)).toBe(true);
      expect(await hasAcknowledgedExternalReplyDecline(db, { ...cancelled!,
        resultJson: { ...cancelled!.resultJson, nativeCancellation: null } })).toBe(false);
      expect(await hasAcknowledgedExternalReplyDecline(db, { ...cancelled!, nativeSessionId: randomUUID() })).toBe(false);
      expect(await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, f.company.id), eq(issueRecoveryActions.sourceIssueId, issueId),
      ))).toEqual([]);
      expect(await db.select({ recoveryRequiredAt: grokBotRoutines.recoveryRequiredAt, recoveryReason: grokBotRoutines.recoveryReason })
        .from(grokBotRoutines).where(eq(grokBotRoutines.bindingId, assignment.bindingId)))
        .toEqual([{ recoveryRequiredAt: null, recoveryReason: null }]);
      expect(await db.select({ id: nativeRunResults.id }).from(nativeRunResults)
        .where(eq(nativeRunResults.runId, assignment.runId))).toEqual([]);
      expect(await db.select({ seq: heartbeatRunEvents.seq }).from(heartbeatRunEvents).where(and(
        eq(heartbeatRunEvents.runId, assignment.runId), eq(heartbeatRunEvents.eventType, "item.completed"),
        sql`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,kind}' = 'agentMessage'`,
      ))).toEqual([]);
      const replies = () => db.select({ body: issueComments.body, runId: issueComments.createdByRunId }).from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorAgentId, f.agent.id)));
      const service = issueService(db);
      const issue = (await service.getById(issueId))!;
      expect(issue.executionRunId).toBeNull();
      expect(issue.status).not.toBe("blocked");
      expect(await replies()).toEqual([]);
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id)))
        .toEqual([{ id: assignment.runId }]);
      const nextPrompt = "New question: what is three plus four?";
      const comment = await service.addComment(issueId, nextPrompt, { userId: f.userId }, { clientRequestId: randomUUID() });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      const successor = await vi.waitFor(async () => {
        const [wake] = await db.select({ runId: agentWakeupRequests.runId }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, f.company.id), eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${comment.id}`),
        ));
        expect(wake?.runId).toEqual(expect.any(String));
        const [offer] = await db.select().from(dotRunnerAssignments).where(and(
          eq(dotRunnerAssignments.bindingId, assignment.bindingId), eq(dotRunnerAssignments.runId, wake!.runId!),
        ));
        expect(offer?.status).toBe("offered");
        return offer!;
      }, { timeout: 18_000 });
      const { work: next } = await receiveGrokOffer(f, successor.id, call, "default");
      expect(next.text).toContain(nextPrompt);
      const answer = "Seven.";
      const reply = { ...next.replyCall, arguments: { ...next.replyCall.arguments, summary: answer } };
      expect(await call("paperclip_grok_tool", reply)).toMatchObject({ phase: "finish", status: "completed" });
      await heartbeat.waitForRunExecutionDrain(successor.runId, { timeoutMs: 8_000 });
      expect(await replies()).toEqual([{ body: answer, runId: successor.runId }]);
      const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.agentId, f.agent.id));
      expect(runs).toHaveLength(2);
      expect(runs).toEqual(expect.arrayContaining([
        { id: assignment.runId, status: "cancelled" }, { id: successor.runId, status: "succeeded" },
      ]));
      expect(await status(requestId)).toEqual(expected);
    } finally {
      await close();
    }
  }, 50_000);

  it("rejects compact Grok reply and decline shortcuts for an already accepted assigned task", async () => {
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
      expect(work).not.toHaveProperty("declineCall");
      const declineId = grokOperationRequestId(assignmentId, "decline");
      const declined = await call.send("paperclip_grok_tool", {
        assignmentId, requestId: declineId, name: "paperclip_grok_decline_reply", arguments: { reason: "user_declined" },
      });
      expect(declined.body.result).toMatchObject({ isError: true });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), inArray(dotRunnerOperations.requestId,
          [acceptRequestId, reportRequestId, finishRequestId, declineId])))).toEqual([{ requestId: acceptId }]);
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
      for (const finishId of [requestId, requestId.toUpperCase()]) {
        const invalid = await call.send("paperclip_grok_tool", {
          ...input, requestId: finishId, arguments: { ...input.arguments, reportRequestId: requestId },
        });
        expect(invalid.body.result).toMatchObject({ isError: true });
      }
      expect(await db.select({ id: dotRunnerOperations.requestId }).from(dotRunnerOperations)
        .where(and(eq(dotRunnerOperations.assignmentId, assignmentId), eq(dotRunnerOperations.requestId, requestId))))
        .toEqual([]);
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

  it.each(["short", "explicit"])("recognizes current feedback on an accepted legacy Grok reply (%s)", async format => {
    const { f, heartbeat, issueId, assignmentId, call, work, close } =
      await startGrokChatAssignment("What is ten plus one?", { includeAssignment: "default", accept: false });
    try {
      const issue = (await issueService(db).getById(issueId))!;
      const correction = await issueService(db).addComment(issueId, "Use ten plus two.",
        { userId: f.userId }, { clientRequestId: randomUUID() });
      await deliverConversationComments(db, issue, heartbeat.wakeup);
      const original = assignmentId.toUpperCase();
      const scope = `${original}:${original}`;
      const acceptRequestId = grokOperationRequestId(scope, "accept");
      const reportRequestId = format === "short" ? grokOperationRequestId(scope, "report") : randomUUID().toUpperCase();
      expect(await call("paperclip_grok_accept", { assignmentId, requestId: acceptRequestId }))
        .toMatchObject({ status: "accepted" });
      const feedback = JSON.stringify([{ id: correction.id, body: correction.body, updatedAt: correction.updatedAt.toISOString() }]);
      const feedbackReceipt = grokOperationRequestId(original, JSON.stringify(["feedback",
        reportRequestId, original, feedback]));
      const full = grokChatReplyInput(original, original, reportRequestId, work, "Twelve.");
      const updated = format === "short" ? { ...work.replyCall, assignmentId, requestId: assignmentId,
        arguments: { ...work.replyCall.arguments, summary: "Twelve.", feedbackReceipt } } : {
        ...full, name: "paperclip_grok_accept_and_reply", arguments: { ...full.arguments, acceptRequestId, feedbackReceipt },
      };
      expect(await call("paperclip_grok_tool", updated)).toMatchObject({ phase: "finish", status: "completed" });
    } finally {
      await close();
    }
  }, 30_000);

  it("requires the current feedback receipt for the short Grok reply", async () => {
    const { f, heartbeat, issueId, assignmentId, assignment, call, status, work, close } =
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
      const stale = await call("paperclip_grok_tool", { ...reply("Eleven."),
        assignmentId: assignmentId.toUpperCase(), requestId: work.replyCall.requestId.toUpperCase() });
      expect(await call("paperclip_grok_tool", reply("Eleven."))).toEqual(stale);
      expect(stale).toMatchObject({ phase: "feedback", status: "feedback_required", feedbackReceipt: expect.any(String),
        comments: [{ id: correction.id, body: correction.body }],
      });
      const canary = "compact-test-canary";
      await db.update(issueComments).set({ body: `Authorization: Bearer ${canary}` })
        .where(eq(issueComments.id, correction.id));
      const protectedFeedback = await call("paperclip_grok_tool", reply("Twelve.", stale.feedbackReceipt));
      expect(protectedFeedback).toMatchObject({
        phase: "feedback", status: "feedback_required", retryAfterMs: 15_000,
        message: expect.stringContaining("same reply call"),
      });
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
      const question = {
        assignmentId, requestId: randomUUID(), name: "request_human_input",
        arguments: {
          idempotencyKey: randomUUID(), interactionKind: "questions", continuationPolicy: "wake_assignee",
          title: "Edit the correction", prompt: "Please remove the secret.",
          payload: { version: 1, questionSet: { schema: "paperclip.question_set.v1", questions: [
            { id: "revised", prompt: "What is the correction?", answerMode: "text", required: true },
          ] } },
        },
      };
      await call("paperclip_grok_tool", question);
      const refused = await vi.waitFor(async () => {
        const receipt = await status(question.requestId);
        expect(receipt).toMatchObject({
          status: "completed", isError: true,
          result: { outcome: "failed", code: "newer_comment_not_delivered" },
        });
        return receipt;
      }, { timeout: 3_000 });
      expect(JSON.stringify(refused)).not.toContain(editedBody);
      expect(await status(question.requestId)).toEqual(refused);
      expect(await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, issueId))).toEqual([]);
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
      expect(commands).toHaveLength(4);
      expect(commands).toEqual(expect.arrayContaining([
          { command: expect.objectContaining({ action: "accept" }) },
          { command: expect.objectContaining({ action: "tool", input: expect.objectContaining({ name: "request_human_input" }) }) },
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
      expect((await call.send("paperclip_grok_tool", work.declineCall)).body.result).toMatchObject({ isError: true });
      expect(await db.select({ requestId: dotRunnerOperations.requestId }).from(dotRunnerOperations).where(and(
        eq(dotRunnerOperations.assignmentId, assignment.id), eq(dotRunnerOperations.requestId, work.declineCall.requestId),
      ))).toEqual([]);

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

  it.each(["paperclip", "after_reset"] as const)("settles silently while the daily limit holds a Grok correction, then replies once after release (%s)", async origin => {
    const original = "What is twenty-six plus six?";
    const corrected = "Correction: use twenty-nine instead of twenty-six.";
    const { f, heartbeat, issueId, assignmentId, assignment, call, status, work, close } =
      await startGrokChatAssignment(original, { origin });
    try {
      await db.update(agents).set({
        runtimeConfig: { ...f.agent.runtimeConfig, heartbeat: { maxDailyRuns: origin === "after_reset" ? 2 : 1 } },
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
      expect(work.instructions).toContain("replyCall accepts, reports and finishes together");
      expect(work.instructions).not.toContain("then submit the same structured result with paperclip_grok_finish");
      expect(work.instructions).toContain("Never use another Paperclip connection or identity to bypass a denial");
      const full = await call("paperclip_grok_read", { assignmentId });
      expect(full.instructions).toEqual(assignment.projection.instructions);
      expect(full.instructions).toContain("then submit the same structured result with paperclip_grok_finish");
      expect(JSON.parse(work.text).completionContract).toEqual(JSON.parse(String(assignment.projection.text)).completionContract);
      expect(JSON.parse(work.text).task.prompt.split(prompt)).toHaveLength(2);
      expect(Buffer.byteLength(JSON.stringify(work))).toBeLessThan(13_000);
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

  it.each(["normal", "lost event acknowledgement"])("blocks a proactive Grok offer after Stop commits but before Runner cancellation (%s)", async mode => {
    const f = await fixture({ provider: "grok_bot" });
    const heartbeat = heartbeatService(db);
    const broker = dotRunnerBroker(db, { heartbeat });
    const routines = grokRoutineService(db, async () => ({ delivery: "accepted", httpStatus: 200 }));
    const app = express();
    const listener = startRunnerTestServer(app);
    const call = grokTestClient(f, app);
    const originalPort = broker.port;
    const revokeStarted = Promise.withResolvers<void>();
    const allowRevoke = Promise.withResolvers<void>();
    let stopping: ReturnType<typeof broker.stopGrokWork> | undefined;
    let cancellationObserved = false;
    let runId: string | undefined;
    let lostAck = false;
    const decisions: string[] = [];
    const queueCommand = DurablePrpControlPlane.prototype.queueCommand;
    const command = vi.spyOn(DurablePrpControlPlane.prototype, "queueCommand").mockImplementation(function (
      this: DurablePrpControlPlane, ...args: Parameters<typeof queueCommand>
    ) {
      const result = queueCommand.call(this, ...args);
      if (mode === "lost event acknowledgement" && !lostAck && args[0] === "run.cancel" && this.store.state.identity.runId === runId) {
        lostAck = true;
        throw new Error("Disconnect after journaling cancellation, before acknowledging the offer");
      }
      return result;
    });
    const stub = vi.spyOn(broker, "port").mockImplementation(execution => {
      const port = originalPort(execution);
      return {
        ...port,
        attach: (send, revoke, checkpoint, connected) => port.attach(send, async () => {
          revokeStarted.resolve();
          await allowRevoke.promise;
          await revoke?.();
        }, checkpoint, connected),
        dispatch: async event => {
          if (event.payload.kind === "authority_revoked") {
            allowRevoke.resolve();
            const result = await port.dispatch(event);
            cancellationObserved = true;
            return result;
          }
          if (!stopping) {
            runId = execution.binding.runId;
            stopping = broker.stopGrokWork(f.company.id, f.agent.id, f.userId, runId);
            await Promise.race([revokeStarted.promise, stopping]);
            expect(await routines.recoveryNeeded(f.company.id, f.agent.id)).toBe(true);
            expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, runId))).toHaveLength(0);
          }
          const decision = await port.dispatch(event);
          decisions.push(decision);
          return decision;
        },
      };
    });
    const previousSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    try {
      await listener.listening;
      const request = { prompt: "Save the result of 22 plus 19 as a document.", requestId: randomUUID(), includeAssignment: true };
      const receipt = await call("paperclip_grok_request_turn", request);
      await vi.waitFor(() => expect(cancellationObserved).toBe(true), { timeout: 8_000 });
      expect(lostAck).toBe(mode === "lost event acknowledgement");
      expect(decisions).toEqual(lostAck ? ["cancel", "acknowledge"] : ["cancel"]);
      expect(receipt).toMatchObject({ runId, assignment: null });
      expect(receipt).not.toHaveProperty("offer");
      await expect(broker.requestWork(f.principal, receipt.issueId, request.requestId, { receiptOnly: true }))
        .rejects.toThrow("admission is unavailable");
      expect(await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.runId, runId!))).toHaveLength(0);
      expect(await db.select().from(dotMailboxItems).where(eq(dotMailboxItems.bindingId, f.snapshot.bindingId))).toHaveLength(0);
    } finally {
      allowRevoke.resolve();
      command.mockRestore();
      stub.mockRestore();
      try {
        await stopping;
        if (runId) await heartbeat.waitForRunExecutionDrain(runId, { timeoutMs: 15_000 });
      } finally {
        if (previousSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
        else process.env.PAPERCLIP_AGENT_JWT_SECRET = previousSecret;
        await Promise.all([listener.close(), f.events.stop()]);
      }
    }
    const { company: { id: companyId }, agent: { id: agentId }, snapshot: { bindingId } } = f;
    const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    expect(runs).toEqual([{ id: runId, status: "cancelled" }]);
    expect(await db.select().from(grokBotDispatches).where(and(eq(grokBotDispatches.bindingId, bindingId),
      eq(grokBotDispatches.kind, "mailbox_updated")))).toHaveLength(0);
    expect(await routines.recoveryNeeded(companyId, agentId)).toBe(true);
    await expect(routines.recover(companyId, agentId, f.userId)).resolves.toMatchObject({ requiresVerification: true });
    expect(await routines.recoveryNeeded(companyId, agentId)).toBe(false);
    expect(await broker.bindingForAgent(companyId, agentId)).toMatchObject({ wakeVerified: false });
    const wake = await routines.reserve({ companyId, agentId, bindingId, sourceEventId: randomUUID(), kind: "verify" });
    await routines.send(companyId, agentId, wake.id);
    await routines.acknowledge(f.principal, { correlationId: wake.id, bindingId, bindingGeneration: wake.bindingGeneration,
      challenge: String(wake.payload.challenge) });
    expect(await broker.bindingForAgent(companyId, agentId)).toMatchObject({ wakeVerified: true });
  }, 45_000);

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
        expect(work.tools).not.toContainEqual(expect.objectContaining({ operationId: "read_current_wake_comments" }));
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
        if (provider === "openai_dot" && !managed) {
          const idempotencyKey = randomUUID();
          const future = new Date(Date.now() + 300_000).toISOString();
          const schedule = async (nextCheckAt: string, isError: boolean) => {
            const requestId = randomUUID();
            const input = { name: "set_task_monitor", arguments: { idempotencyKey, monitor: { nextCheckAt, notes: "Check the report." } } };
            await f.broker.operation(f.principal, assignment!.id, requestId, "tool", input);
            await vi.waitFor(async () => {
              expect(await f.broker.operationStatus(f.principal, assignment!.id, requestId)).toMatchObject({
                status: "completed", isError, result: isError
                  ? { outcome: "failed", code: "invalid_task_monitor" }
                  : { monitor: { nextCheckAt: future } },
              });
            }, { timeout: 5000 });
          };
          await schedule(future.replace("Z", "+00:00"), true);
          await schedule(new Date(0).toISOString(), true);
          expect((await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]?.monitorNextCheckAt).toBeNull();
          const [blockedTarget] = await db.insert(issues).values({ companyId: f.company.id, title: "Blocked monitor target",
            status: "blocked", workMode: "standard", assigneeAgentId: f.agent.id }).returning();
          const blockedRequestId = randomUUID();
          const blockedKey = randomUUID();
          const blockedInput = { name: "set_task_monitor", arguments: {
            taskId: blockedTarget!.id, idempotencyKey: blockedKey, monitor: { nextCheckAt: future, notes: "Check the report." },
          } };
          let releaseDelivery!: () => void;
          const deliveryHeld = new Promise<void>(resolve => { releaseDelivery = resolve; });
          let decided: unknown;
          const execute = PaperclipRunnerToolAuthority.prototype.execute;
          const delayDelivery = vi.spyOn(PaperclipRunnerToolAuthority.prototype, "execute")
            .mockImplementation(async function (this: PaperclipRunnerToolAuthority, call) {
              const result = await execute.call(this, call);
              if (call.tool === "set_task_monitor" && call.callId === blockedRequestId) {
                decided = result;
                await deliveryHeld;
              }
              return result;
            });
          try {
            expect(await f.broker.operation(f.principal, assignment!.id, blockedRequestId, "tool", blockedInput))
              .toMatchObject({ status: "pending", requestId: blockedRequestId });
            expect(decided).toMatchObject({ outcome: "failed", code: "task_monitor_target_ineligible" });
            expect(await f.broker.operationStatus(f.principal, assignment!.id, blockedRequestId))
              .toMatchObject({ status: "admitted", requestId: blockedRequestId });
            expect(await db.select({ status: dotRunnerOperations.status, outcome: dotRunnerOperations.outcome })
              .from(dotRunnerOperations).where(and(eq(dotRunnerOperations.assignmentId, assignment!.id),
                eq(dotRunnerOperations.requestId, blockedRequestId))))
              .toEqual([{ status: "admitted", outcome: null }]);
            expect((await db.select().from(issues).where(eq(issues.id, blockedTarget!.id)))[0]?.monitorNextCheckAt).toBeNull();
            const [whileHeld] = await db.select({ result: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
            expect(whileHeld?.result ?? {}).not.toHaveProperty(["semanticToolReceipts", blockedKey]);
          } finally {
            releaseDelivery();
            delayDelivery.mockRestore();
          }
          await vi.waitFor(async () => {
            expect(await f.broker.operationStatus(f.principal, assignment!.id, blockedRequestId)).toMatchObject({
              status: "completed", isError: true,
              result: { outcome: "failed", code: "task_monitor_target_ineligible", retryable: false },
            });
          }, { timeout: 5000 });
          expect((await db.select().from(issues).where(eq(issues.id, blockedTarget!.id)))[0]?.monitorNextCheckAt).toBeNull();
          await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, blockedTarget!.id));
          expect(await f.broker.operation(f.principal, assignment!.id, blockedRequestId, "tool", blockedInput))
            .toMatchObject({ status: "completed", isError: true, result: { code: "task_monitor_target_ineligible" } });
          expect((await db.select().from(issues).where(eq(issues.id, blockedTarget!.id)))[0]?.monitorNextCheckAt).toBeNull();
          const successfulRequestId = randomUUID();
          const monitorInput = { name: "set_task_monitor", arguments: {
            taskId: blockedTarget!.id, idempotencyKey: randomUUID(), monitor: { nextCheckAt: future, notes: "Check the report." },
          } };
          await f.broker.operation(f.principal, assignment!.id, successfulRequestId, "tool", monitorInput);
          await vi.waitFor(async () => {
            expect(await f.broker.operationStatus(f.principal, assignment!.id, successfulRequestId)).toMatchObject({
              status: "completed", isError: false, result: { monitor: { nextCheckAt: future } },
            });
          }, { timeout: 5000 });
          await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, blockedTarget!.id));
          expect(await f.broker.operation(f.principal, assignment!.id, successfulRequestId, "tool", monitorInput))
            .toMatchObject({ status: "completed", isError: false, result: { monitor: { nextCheckAt: future } } });
          await schedule(future, false);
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
        const completionReceipt = await f.broker.operationStatus(f.principal, assignment!.id, completionId);
        expect(completionReceipt).toMatchObject({ result: { completionReport: {
          schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", artifacts: [], attentionRequests: [],
          verification: [{ commandOrCheck: "17 + 25", status: "passed" }],
        } } });
        if (provider === "grok_bot") {
          await call("paperclip_grok_finish", { assignmentId: assignment!.id, requestId: randomUUID(), result });
        } else {
          const finishId = randomUUID();
          const { completionReport } = (completionReceipt as { result: { completionReport: Record<string, unknown> } }).result;
          await f.broker.operation(f.principal, assignment!.id, finishId, "finish", { result: completionReport });
          await vi.waitFor(async () => {
            expect(await f.broker.operationStatus(f.principal, assignment!.id, finishId)).toMatchObject({ status: "completed" });
            expect((await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, assignment!.id)))[0]?.status)
              .toBe("settled");
          }, { timeout: 10000 });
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
