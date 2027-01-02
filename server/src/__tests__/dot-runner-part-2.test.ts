import { grokRoutineService } from "../services/grok-bot/routine.js";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createPublicMcpTransfers } from "../services/public-mcp/file-transfers.js";
import { externalObjectService } from "../services/external-objects.js";
import { issueService } from "../services/issues.js";
import { issueReferenceService } from "../services/issue-references.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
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
import { heartbeatService } from "../services/heartbeat.js";
import * as dotFeedback from "../services/dot-assignment-follow-up.js";
import { createQueuedCommentQueue } from "../modules/wake-queue/index.js";
import { grokOperationRequestId } from "../modules/external-agents/grok-wake-offer.js";
import { hasAcknowledgedExternalReplyDecline } from "../modules/external-agents/index.js";
import { db, externalUrl, fixture, gateway, grokChatReplyInput, grokTestClient, holdGrokOperation, offeredWork, receiveGrokOffer, root, startGrokChatAssignment, startRunnerTestServer, temporary, uploadGrantUrl, useDotRunnerHarness, type DotBroker } from "./helpers/dot-runner-harness.js";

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

});
