import { notifyChatRunMilestones } from "../chat-run-milestone-notifications.js";
import { notifyNativeFinalizationWork } from "../native-finalization-notifications.js";
import { accessService } from "../access.js";
import { initializeRunIdentity } from "../run-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "../../__tests__/helpers/full-database-response-capture.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  approvals,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatGitHubConfigurations,
  chatGitHubReviews,
  chatIdentityLinks,
  chatMessageLinks,
  chatPublications,
  companies,
  companyMemberships,
  completionContracts,
  closeRegisteredClients,
  createDb,
  subscribeDatabaseWork,
  heartbeatRuns,
  issueComments,
  issueAttachments,
  issueApprovals,
  issueThreadInteractions,
  issueQuestionResponseDeliveries,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  runIdentityContexts,
  statusDecisions,
  toolApplications,
  toolConnections,
  toolOauthStates,
  chatVoiceSessions, chatVoiceReplies, chatVoiceToolCalls,
  workspaceOperations,
} from "@paperclipai/db";
import { validatePrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import type {
  PrpStructuredRunResult,
  PrpTerminalState,
} from "../../vendor/paperclip-runner/index.js";

import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { finalizeNativeRun, recoverCommittedNativeReviewResponse } from "./native-run-finalizer.js";
import { commitNativeStatusDecision } from "./status-decision-committer.js";
import { configureAgentLifecycle, createAgentLifecycle, processAgentLifecycle } from "../agent-lifecycle.js";
import { createOAuthStateStore } from "../tool-access/oauth/state.js";
import { approvalRecords } from "../approvals.js";
import { issueApprovalService } from "../issue-approvals.js";
import { NativeRunCoordinatorStore } from "./native-run-coordinator-store.js";
import { nativeReviewResponseWork } from "./native-review-response-work.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { idleWorkSnapshot } from "../task-admission.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { hasPublishedGitHubReview, readInheritedGitHubReviewWait } from "../chat-channels/github/review-wait.js";
import * as chatWaitAuthority from "./chat-attachment-reuse.js";
import * as publishedReviewAuthority from "../chat-channels/github/review-wait.js";
import { toolAccessService } from "../tool-access.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import {
  authorizeNativeChatReviewPresentation,
  hasMaterializedNativeReviewResponse,
} from "./native-chat-review-presentation.js";
import * as nativeChatReviewPresentation from "./native-chat-review-presentation.js";
import { resolveChatRunPresentationAuthorizationReason } from "../chat-run-publications.js";
import { resolveHeartbeatRunResponse } from "../heartbeat-run-summary.js";
import { issueService } from "../issues.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { reconcileNativeFinalizations } from "./native-finalization-reconciler.js";
import { recoveryService } from "../recovery/service.js";
import {
  authorizeChatConversationForBoundRun,
  isExternalChatWaitAuthorizationContention,
  resolveExternalChatResponseWaitAuthorization,
} from "./chat-attachment-reuse.js";
import { attestReviewedExternalChatRun, buildPaperclipWakePayload, heartbeatService } from "../heartbeat.js";
import { voiceCredentialFingerprint } from "../voice/voice-session-store.js";
import { nativeSha256 } from "./canonical.js";
import { questionResponseDeliveryValues } from "../question-response-delivery.js";
import { resolveExternalChatQuestionResponse } from "./external-chat-question-response.js";
import { listExternalReviewWaits } from "./external-review-wait.js";
import { materializeExternalChatQuestionResponseInput } from "./external-chat-question-response-input.js";
import * as nativeInteractionBridge from "./native-interaction-bridge.js";
import { defaultGitHubReviewPolicy, type AskUserQuestionsInteraction } from "@paperclipai/shared";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { createLocalDiskStorageProvider } from "../../storage/local-disk-provider.js";
import { createStorageService } from "../../storage/service.js";
import { subscribeAllCompanyLiveEvents } from "../live-events.js";

import {
  db,
  externalTestDatabaseUrl,
  finishReviewResponse,
  placeWaitTurnInSetupTest,
  seedPriorCompletionReview,
  seedWaitTurn,
  temporary,
  useExternalChatWaitHarness,
} from "./__tests__/external-chat-wait-harness.js";

describe("native external-chat response wait (part 2)", () => {
  useExternalChatWaitHarness();

  async function seedRecoverableReviewResponse() {
    const fixture = await seedWaitTurn();
    const gate = await seedPriorCompletionReview(fixture);
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: false });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, fixture.runId));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, fixture.runId));
    expect(coordinator!.phase).toBe("committed");
    const input = { companyId: fixture.companyId, issueId: fixture.issueId, runId: fixture.runId,
      decisionId: coordinator!.decisionId!, resultId: coordinator!.resultId!, assessmentId: coordinator!.assessmentId!, onlyWhenDue: true };
    return { ...fixture, gate, input };
  }

  it.each(["reconciler", "finalizer"] as const)("defers periodic governed-response %s repair to its registered worker", async path => {
    const fixture = await seedRecoverableReviewResponse();
    await db.update(heartbeatRuns).set({ resultJson: sql`${heartbeatRuns.resultJson} - 'externalChatReviewPresentation'` })
      .where(eq(heartbeatRuns.id, fixture.runId));
    if (path === "reconciler") await reconcileNativeFinalizations(db, [fixture.runId], { skipNativeReviewResponse: true });
    else await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true, skipNativeReviewResponse: true });
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    expect(run.resultJson?.externalChatReviewPresentation).toBeUndefined();
    const work = nativeReviewResponseWork(db);
    const [entry] = await work.load({ companyId: fixture.companyId, runId: fixture.runId });
    expect(entry?.id).toBe(fixture.runId);
    expect(await work.check(entry)).toBeNull();
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(1);
  });

  it("recovers scheduled governed responses once under concurrent callers and preserves deleted receipts", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const work = nativeReviewResponseWork(db);
    const [entry] = await work.load({ companyId: fixture.companyId });
    expect(entry?.id).toBe(fixture.runId);
    expect(await Promise.all([recoverCommittedNativeReviewResponse(db, fixture.input),
      recoverCommittedNativeReviewResponse(db, fixture.input)])).toEqual(expect.arrayContaining([true, false]));
    const comments = await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    expect(comments).toHaveLength(1);
    expect(await db.select().from(chatPublications).where(eq(chatPublications.commentId, comments[0].id))).toHaveLength(1);
    expect(await work.load({ companyId: fixture.companyId })).toEqual([]);
    await db.update(issueComments).set({ deletedAt: new Date() }).where(eq(issueComments.id, comments[0].id));
    expect(await work.load({ companyId: fixture.companyId })).toEqual([]);
    expect(await recoverCommittedNativeReviewResponse(db, fixture.input)).toBe(false);
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(1);
  });

  it("lets status replay finish while governed response recovery waits for its coordinator", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const [issue] = await db.select().from(issues).where(eq(issues.id, fixture.issueId));
    const [decision] = await db.select().from(statusDecisions).where(eq(statusDecisions.id, fixture.input.decisionId));
    let recovery: Promise<{ value?: boolean; error?: unknown }> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select().from(nativeRunFinalizations)
          .where(eq(nativeRunFinalizations.runId, fixture.runId)).for("update");
        const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        recovery = recoverCommittedNativeReviewResponse(db, fixture.input)
          .then(value => ({ value }), error => ({ error }));
        await vi.waitFor(async () => {
          const [waiting] = await db.execute<{ count: number }>(sql`
            select count(*)::int as count from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and ${backend.pid} = any(pg_blocking_pids(pid))`);
          expect(waiting.count).toBe(1);
        });


        await tx.execute(sql`set local lock_timeout = '500ms'`);
        const replay = await commitNativeStatusDecision({
          db: tx as unknown as typeof db, companyId: fixture.companyId,
          issueId: fixture.issueId, runId: fixture.runId,
          assessmentId: fixture.input.assessmentId,
          priorStatus: issue.status, priorStatusVersion: issue.statusVersion,
          priorDecisionId: issue.lastStatusDecisionId,
          decision: decision.decisionJson as unknown as Parameters<typeof commitNativeStatusDecision>[0]["decision"],
        });
        expect(replay.replayed).toBe(true);
      });
    } finally {
      if (recovery) {
        const result = await recovery;
        expect(result.error).toBeUndefined();
        expect(result.value).toBe(true);
      }
    }
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(1);
    expect(await recoverCommittedNativeReviewResponse(db, fixture.input)).toBe(false);
  });

  it.each(["future", "claim"])("defers scheduled governed responses behind a new %s under the owner lock", async kind => {
    const fixture = await seedRecoverableReviewResponse();
    const work = nativeReviewResponseWork(db);
    const [entry] = await work.load({ companyId: fixture.companyId });
    const at = new Date(Date.now() + 60_000);
    const transaction = db.transaction.bind(db);
    const intercept = vi.spyOn(db, "transaction").mockImplementationOnce((async (callback, options) => {
      await transaction(async tx => {
        await tx.update(nativeRunFinalizations).set(kind === "future" ? { nextAttemptAt: at }
          : { leaseOwner: "another-finalizer", leaseExpiresAt: at }).where(eq(nativeRunFinalizations.runId, fixture.runId));
      });
      return transaction(callback, options);
    }) as typeof db.transaction);
    try {
      expect(await work.check(entry)).toEqual(kind === "future" ? { ...entry, dueAt: at.getTime() } : null);
    } finally { intercept.mockRestore(); }
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
    await db.update(nativeRunFinalizations).set({ nextAttemptAt: null, leaseOwner: null, leaseExpiresAt: null })
      .where(eq(nativeRunFinalizations.runId, fixture.runId));
    expect(await recoverCommittedNativeReviewResponse(db, fixture.input)).toBe(true);
  });

  it("propagates scheduled governed response contention and rolls back its proof restoration", async () => {
    const fixture = await seedRecoverableReviewResponse();
    await db.update(heartbeatRuns).set({ resultJson: sql`${heartbeatRuns.resultJson} - 'externalChatReviewPresentation'` })
      .where(eq(heartbeatRuns.id, fixture.runId));
    let release!: () => void, observed!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { observed = resolve; });
    const holder = db.transaction(async tx => {
      await tx.select().from(chatEndpoints).where(eq(chatEndpoints.id, fixture.endpointId)).for("update");
      observed(); await hold;
    });
    await locked;
    try {
      await expect(recoverCommittedNativeReviewResponse(db, fixture.input)).rejects.toBeDefined();
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
      expect(run.resultJson?.externalChatReviewPresentation).toBeUndefined();
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
    } finally { release(); await holder; }
    expect(await recoverCommittedNativeReviewResponse(db, fixture.input)).toBe(true);
  });

  it.each(["gate", "agent", "principal", "company"])("leaves scheduled governed response authority with its owner after %s changes", async kind => {
    const fixture = await seedRecoverableReviewResponse();
    if (kind === "gate") await db.update(issueThreadInteractions).set({ status: "accepted" }).where(eq(issueThreadInteractions.id, fixture.gate.id));
    if (kind === "agent") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, fixture.agentId));
    if (kind === "principal") await db.update(companyMemberships).set({ status: "suspended" })
      .where(and(eq(companyMemberships.companyId, fixture.companyId), eq(companyMemberships.principalId, fixture.userId)));
    expect(await recoverCommittedNativeReviewResponse(db, { ...fixture.input,
      ...(kind === "company" ? { companyId: randomUUID() } : {}) })).toBe(false);
    expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
  });

  it.each(["milestone", "finalization"] as const)("ignores repeated unscoped routine %s hints without reconstructing dormant governed responses", async source => {
    const fixture = await seedRecoverableReviewResponse();
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(
      eq(companyMemberships.companyId, fixture.companyId), eq(companyMemberships.principalId, fixture.userId)));
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }), { timeout: 10_000 })
        .toEqual({ active: 0, next: null });
      const debug = db.$client.options.debug;
      const queries: string[] = [];
      db.$client.options.debug = (_connection, query) => {
        if (query.startsWith("select") && query.includes("native_run_finalizations")) queries.push(query);
      };
      try {
        for (let i = 0; i < 3; i++) {
          await db.transaction(tx => source === "milestone" ? notifyChatRunMilestones(tx, { companyId: fixture.companyId })
            : notifyNativeFinalizationWork(tx, { companyId: fixture.companyId }));
          await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }), { timeout: 5000 })
            .toEqual({ active: 0, next: null });
        }
        expect(queries).toEqual([]);
      } finally { db.$client.options.debug = debug; }
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it("wakes dormant governed responses through the real company membership restoration owner", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const [member] = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, fixture.companyId), eq(companyMemberships.principalId, fixture.userId)));
    await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.id, member.id));
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }), { timeout: 10_000 })
        .toEqual({ active: 0, next: null });
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
      await accessService(db).updateMember(fixture.companyId, member.id, { status: "active" });
      await expect.poll(async () => ({ count: (await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).length,
        active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }), { timeout: 5000 })
        .toEqual({ count: 1, active: 0, next: null });
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it.each(["approve", "reject", "cancel", "unlink"] as const)("reactivates dormant governed responses after approval %s", async action => {
    const fixture = await seedRecoverableReviewResponse();
    const [approval] = await db.insert(approvals).values({ companyId: fixture.companyId,
      type: "hire_agent", status: "pending", payload: {} }).returning();
    await issueApprovalService(db).link(fixture.issueId, approval.id);
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await comments()).toHaveLength(0);
      if (action === "unlink") await issueApprovalService(db).unlink(fixture.issueId, approval.id);
      else if (action === "cancel") await approvalRecords(db).cancel(approval.id);
      else await approvalRecords(db).resolveApproval(approval.id, action === "approve" ? "approved" : "rejected", fixture.userId, null);
      await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it.each([
    ["resolver", "single"], ["resolver", "bulk"],
    ["linker", "single"], ["linker", "bulk"],
  ] as const)("retains a settled task wake when %s starts first during concurrent %s approval linking", async (first, kind) => {
    const fixture = await seedWaitTurn();
    const [approval] = await db.insert(approvals).values({ companyId: fixture.companyId,
      type: "request_board_approval", status: "pending", payload: {} }).returning();
    const observed: string[] = [];
    const reads: Promise<void>[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.nativeReviewResponse, (event, hints) => {
      if (event !== "settled" || ![...(hints ?? [])].some(hint => {
        const scope = JSON.parse(hint);
        return scope.companyId === fixture.companyId && scope.issueId === fixture.issueId;
      })) return;
      reads.push(db.select({ status: approvals.status }).from(issueApprovals)
        .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
        .where(and(eq(issueApprovals.issueId, fixture.issueId), eq(approvals.id, approval.id)))
        .then(rows => { for (const row of rows) observed.push(row.status); }));
    });
    let release!: () => void, ready!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { ready = resolve; });
    let holderPid = 0, resolverPid = 0, linkerPid = 0;
    let linked = false, resolved = false;
    const link = async (tx: typeof db) => {
      if (kind === "single") await issueApprovalService(tx).link(fixture.issueId, approval.id);
      else await issueApprovalService(tx).linkManyForApproval(approval.id, [fixture.issueId]);
    };
    const holder = db.transaction(async tx => {
      const [backend] = await tx.execute(sql`select pg_backend_pid() as pid`);
      holderPid = Number(backend.pid);
      if (first === "resolver") {


        await tx.execute(sql`lock table approvals in share mode`);
      } else {
        await link(tx as unknown as typeof db);
      }
      ready();
      await hold;
    });
    let resolver: Promise<unknown> | undefined, linker: Promise<unknown> | undefined;
    const blocked = async (pid: number, by: number) => {
      if (!pid || !by) return false;
      const [row] = await db.execute(sql`select ${by} = any(pg_blocking_pids(${pid})) as blocked`);
      return row.blocked === true;
    };
    try {
      await held;
      resolver = db.transaction(async tx => {
        const [backend] = await tx.execute(sql`select pg_backend_pid() as pid`);
        resolverPid = Number(backend.pid);
        await approvalRecords(tx as unknown as typeof db).resolveApproval(approval.id, "approved", fixture.userId, null);
      }).then(() => { resolved = true; });
      await expect.poll(async () => resolved || await blocked(resolverPid, holderPid), { timeout: 5000 }).toBe(true);
      if (first === "resolver") {
        linker = db.transaction(async tx => {
          const [backend] = await tx.execute(sql`select pg_backend_pid() as pid`);
          linkerPid = Number(backend.pid);
          await link(tx as unknown as typeof db);
        }).then(() => { linked = true; });
        await expect.poll(async () => linked || await blocked(linkerPid, resolverPid), { timeout: 5000 }).toBe(true);
      }


      await Promise.all(reads);
      release();
      await Promise.all([holder, resolver, linker]);
      await Promise.all(reads);
      expect(observed).toContain("approved");
    } finally {
      release();
      await Promise.allSettled([holder, resolver, linker]);
      await Promise.all(reads);
      unsubscribe();
    }
  });

  it.each(["cancel", "unlink"] as const)("keeps governed response approval %s behind outer commit and scoped to linked tasks", async action => {
    const fixture = await seedRecoverableReviewResponse();
    const [approval, unrelated] = await db.insert(approvals).values([
      { companyId: fixture.companyId, type: "hire_agent", status: "pending", payload: {} },
      { companyId: fixture.companyId, type: "hire_agent", status: "pending", payload: {} },
    ]).returning();
    await issueApprovalService(db).link(fixture.issueId, approval.id);
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    const mutate = async (tx: typeof db) => {
      if (action === "cancel") await approvalRecords(tx).cancel(approval.id);
      else await issueApprovalService(tx).unlink(fixture.issueId, approval.id);
    };
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      const previousDebug = db.$client.options.debug;
      const queries: string[] = [];
      db.$client.options.debug = (_connection, query) => { if (query.includes('"native_run_finalizations"')) queries.push(query); };
      try {
        await approvalRecords(db).cancel(unrelated.id);
        await expect.poll(() => idleWorkSnapshot().active).toBe(0);
        expect(queries).toEqual([]);
      } finally { db.$client.options.debug = previousDebug; }
      const rollback = new Error("rollback governed approval change");
      await expect(db.transaction(async tx => {
        await mutate(tx as unknown as typeof db);
        expect(await comments()).toHaveLength(0);
        throw rollback;
      })).rejects.toBe(rollback);
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await comments()).toHaveLength(0);
      await db.transaction(async tx => {
        await mutate(tx as unknown as typeof db);
        expect(await comments()).toHaveLength(0);
      });
      await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it("wakes dormant governed response recovery after real agent resume", async () => {
    const fixture = await seedRecoverableReviewResponse();
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], lifecycleOperation: null })
      .where(eq(agents.id, fixture.agentId));
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const lifecycle = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runHost: async () => "complete", runPlugin: async () => "complete",
    });
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(0);
      await createAgentLifecycle(db).resumeAgent(fixture.agentId);
      await processAgentLifecycle(db, fixture.agentId);
      await expect.poll(async () => (await db.select().from(agents).where(eq(agents.id, fixture.agentId)))[0].status).toBe("idle");
      await expect.poll(async () => (await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).length,
        { timeout: 5_000 }).toBe(1);
      expect(errors).toEqual([]);
    } finally { await lifecycle.stop(); await coordinator.stop(); }
  });

  it.each(["skip", "withdraw", "reject_suggestions", "complete_verdicts", "decline_connection"] as const)(
    "reactivates governed responses after competing interaction %s", async action => {
      const fixture = await seedRecoverableReviewResponse();
      const service = issueThreadInteractionService(db);
      const issue = { id: fixture.issueId, companyId: fixture.companyId };
      const actor = { userId: fixture.userId };
      const competing = action === "decline_connection"
        ? await service.createConnectionIntent(issue, { sourceRunId: fixture.runId,
            addresseeUserId: fixture.userId, idempotencyKey: `review-competing:${randomUUID()}`,
            payload: { version: 1, serviceSlug: "notion", serviceName: "Notion", serviceLogoUrl: null,
              requestingAgentId: fixture.agentId, requestingAgentName: "Agent", phase: "requested" } })
        : action === "complete_verdicts"
          ? await service.create(issue, { kind: "request_item_verdicts", payload: { version: 1,
              prompt: "Review this item", items: [{ id: "one", label: "One" }] } }, actor)
          : await service.create(issue, { kind: "suggest_tasks", payload: { version: 1,
              tasks: [{ clientKey: "child", title: "A suggested task" }] } }, actor);
      const errors: unknown[] = [];
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
      const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
      const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
      try {
        await worker.ready;
        await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
          { timeout: 10_000 }).toEqual({ active: 0, next: null });
        expect(await comments()).toHaveLength(0);
        if (action === "skip") await service.skipInteraction(issue, competing.id, {}, actor);
        else if (action === "withdraw") await service.withdrawInteraction(issue, competing.id, {}, actor);
        else if (action === "reject_suggestions") await service.rejectInteraction(issue, competing.id, {}, actor);
        else if (action === "complete_verdicts") await service.submitItemVerdicts(issue, competing.id,
          { verdicts: [{ id: "one", verdict: "approve" }] }, actor);
        else await service.resolveConnectionIntent(issue, competing.id, { version: 1, outcome: "declined" }, actor);
        await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
        expect(errors).toEqual([]);
      } finally { await coordinator.stop(); }
    });

  it.each(["status", "assignment"] as const)("preserves governed response policy through task %s changes", async change => {
    const fixture = await seedRecoverableReviewResponse();
    await db.update(issues).set(change === "status" ? { status: "blocked" } : { assigneeAgentId: null })
      .where(eq(issues.id, fixture.issueId));
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await comments()).toHaveLength(0);
      if (change === "assignment") {
        await expect(issueService(db).update(fixture.issueId, { assigneeAgentId: fixture.agentId }))
          .rejects.toThrow("Agent assignment cannot change while this task is bound to an external channel");
        expect(await comments()).toHaveLength(0);
      } else {
        await issueService(db).update(fixture.issueId, { status: "in_review" });
        await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
      }
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it("reactivates governed responses after OAuth confirmation denial", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.companyId, fixture.companyId));
    const competing = await issueThreadInteractionService(db).create({ id: fixture.issueId, companyId: fixture.companyId },
      { kind: "request_confirmation", payload: { version: 1, prompt: "Connect your account", target: {
        type: "custom", key: `connection:${connection.id}`, revisionId: randomUUID(), label: "Connect account" } } },
      { userId: fixture.userId });
    const [state] = await db.insert(toolOauthStates).values({ state: randomUUID(), companyId: fixture.companyId,
      connectionId: connection.id, codeVerifier: "test-verifier", issueId: fixture.issueId, interactionId: competing.id,
      subjectUserId: fixture.userId, expiresAt: new Date(Date.now() + 60_000) }).returning();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await comments()).toHaveLength(0);
      const rollback = new Error("rollback OAuth denial");
      await expect(db.transaction(async tx => {
        await createOAuthStateStore(tx as unknown as typeof db).rejectPendingOAuthInteraction(state,
          { actorType: "user", actorId: fixture.userId });
        expect(await comments()).toHaveLength(0);
        throw rollback;
      })).rejects.toBe(rollback);
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, competing.id)))[0].status).toBe("pending");
      await db.transaction(async tx => {
        await createOAuthStateStore(tx as unknown as typeof db).rejectPendingOAuthInteraction(state,
          { actorType: "user", actorId: fixture.userId });
        expect(await comments()).toHaveLength(0);
      });
      await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it("reactivates governed responses when pending execution policy is cleared without changing task status", async () => {
    const fixture = await seedRecoverableReviewResponse();
    await db.update(issues).set({ executionState: { status: "pending", currentStageId: randomUUID(),
      currentStageIndex: 0, currentStageType: "review", currentParticipant: { type: "user", userId: fixture.userId, agentId: null },
      returnAssignee: { type: "agent", agentId: fixture.agentId, userId: null }, reviewRequest: null,
      completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null, monitor: null, changesRequestedCount: 0 } })
      .where(eq(issues.id, fixture.issueId));
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await comments()).toHaveLength(0);
      await issueService(db).updateForCompany(fixture.issueId, fixture.companyId, { executionState: null });
      expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0].status).toBe("in_review");
      await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it("wakes governed responses from the real coordinator retry release", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const store = new NativeRunCoordinatorStore(db, fixture.storeBinding);
    await store.claimFinalization({ leaseOwner: "review-response-fixture", leaseTtlMs: 30_000 });
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await comments()).toHaveLength(0);
      await store.markFinalizationRetry({ leaseOwner: "review-response-fixture", failureCode: "review_response_retry", retryAfterMs: 1000 });
      expect(await comments()).toHaveLength(0);
      await expect.poll(async () => (await comments()).length, { timeout: 5_000 }).toBe(1);
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); }
  });

  it("retains the first governed-response wake through idle drain without passive SQL", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const [approval] = await db.insert(approvals).values({ companyId: fixture.companyId,
      type: "hire_agent", status: "pending", payload: {} }).returning();
    await issueApprovalService(db).link(fixture.issueId, approval.id);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    let canRun = true;
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => canRun,
      canReconcile: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => canRun);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      canRun = false;
      await approvalRecords(db).cancel(approval.id);
      await expect.poll(() => idleWorkSnapshot().active).toBe(0);
      expect(await comments()).toHaveLength(0);
      expect(coordinator.nextWakeAt()).not.toBeNull();
      const previousDebug = db.$client.options.debug;
      const queries: string[] = [];
      db.$client.options.debug = (_connection, query) => { queries.push(query); };
      try { await vi.advanceTimersByTimeAsync(120_000); expect(queries).toEqual([]); }
      finally { db.$client.options.debug = previousDebug; }
      canRun = true; worker.wake();
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(await comments()).toHaveLength(1);
        expect(idleWorkSnapshot().active).toBe(0);
        expect(coordinator.nextWakeAt()).toBeNull();
      }, { timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); vi.useRealTimers(); }
  });

  it("retains failed governed-response recovery across drain and retries after resume", async () => {
    const fixture = await seedRecoverableReviewResponse();
    let release!: () => void, observed!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { observed = resolve; });
    const holder = db.transaction(async tx => {
      await tx.select().from(chatEndpoints).where(eq(chatEndpoints.id, fixture.endpointId)).for("update");
      observed(); await hold;
    });
    await locked;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    let canRun = true;
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => canRun,
      canReconcile: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => canRun);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    try {
      await worker.ready;
      await expect.poll(() => ({ errors: errors.length, active: idleWorkSnapshot().active }),
        { timeout: 10_000 }).toEqual({ errors: 1, active: 0 });
      expect(await comments()).toHaveLength(0);
      expect(coordinator.nextWakeAt()).toBeGreaterThan(Date.now());
      canRun = false;
      worker.wake();
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(0));
      const previousDebug = db.$client.options.debug;
      const queries: string[] = [];
      db.$client.options.debug = (_connection, query) => { queries.push(query); };
      try { await vi.advanceTimersByTimeAsync(120_000); expect(queries).toEqual([]); }
      finally { db.$client.options.debug = previousDebug; }
      release(); await holder;
      canRun = true; worker.wake();
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(await comments()).toHaveLength(1);
        expect(idleWorkSnapshot().active).toBe(0);
        expect(coordinator.nextWakeAt()).toBeNull();
      }, { timeout: 10_000 });
      expect(errors).toHaveLength(1);
    } finally { release(); await holder; await coordinator.stop(); vi.useRealTimers(); }
  });

  it("reconstructs the governed-response deadline after shutdown without early presentation", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const store = new NativeRunCoordinatorStore(db, fixture.storeBinding);
    await store.claimFinalization({ leaseOwner: "review-future", leaseTtlMs: 30_000 });
    await store.markFinalizationRetry({ leaseOwner: "review-future", failureCode: "review_fixture", retryAfterMs: 60_000 });
    const [state] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, fixture.runId));
    const at = state.nextAttemptAt!.getTime();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    const comments = () => db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId));
    await worker.ready;
    await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
      { timeout: 10_000 }).toEqual({ active: 0, next: at });
    await coordinator.stop();
    expect(coordinator.nextWakeAt()).toBeNull();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const previousDebug = db.$client.options.debug;
    const queries: string[] = [];
    db.$client.options.debug = (_connection, query) => { queries.push(query); };
    try { await vi.advanceTimersByTimeAsync(30_000); expect(queries).toEqual([]); }
    finally { db.$client.options.debug = previousDebug; }
    const resumed = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    try {
      const restarted = nativeReviewResponseWork(db).register(resumed, () => true);
      await restarted.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: resumed.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: at });
      expect(await comments()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(Math.max(0, at - Date.now()));
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(await comments()).toHaveLength(1);
        expect(idleWorkSnapshot().active).toBe(0);
        expect(resumed.nextWakeAt()).toBeNull();
      }, { timeout: 10_000 });
      expect(errors).toEqual([]);
    } finally { await resumed.stop(); vi.useRealTimers(); }
  });

  it("reconstructs scheduled governed responses at startup and leaves their history quiet", async () => {
    const fixture = await seedRecoverableReviewResponse();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const worker = nativeReviewResponseWork(db).register(coordinator, () => true);
    try {
      await worker.ready;
      await expect.poll(() => ({ active: idleWorkSnapshot().active, next: coordinator.nextWakeAt() }),
        { timeout: 10_000 }).toEqual({ active: 0, next: null });
      expect(await db.select().from(issueComments).where(eq(issueComments.createdByRunId, fixture.runId))).toHaveLength(1);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const previousDebug = db.$client.options.debug;
      const queries: string[] = [];
      db.$client.options.debug = (_connection, query) => { queries.push(query); };
      try { await vi.advanceTimersByTimeAsync(120_000); expect(queries).toEqual([]); }
      finally { db.$client.options.debug = previousDebug; }
      expect(errors).toEqual([]);
    } finally { await coordinator.stop(); vi.useRealTimers(); }
  });

  it.each([
    ["telegram", "agent"],
    ["discord", "agent"],
    ["telegram", "legacy_system"],
  ] as const)(
    "presents the exact %s response without resolving a pre-existing native completion review with %s provenance",
    async (provider, provenance) => {
      const fixture = await seedWaitTurn(provider);
      const gate = await seedPriorCompletionReview(fixture);
      if (provenance === "legacy_system") {
        await db.update(issueThreadInteractions).set({ createdByAgentId: null })
          .where(eq(issueThreadInteractions.id, gate.id));
      }
      const selectedComment = await issueService(db).addComment(
        fixture.issueId,
        "Prepared exactly these files for this chat response.",
        { agentId: fixture.agentId, runId: fixture.runId },
        { authorizationReason: "paperclip_runner_protocol" },
      );
      const selected = [];
      for (const [originalFilename, contentType] of [
        ["original-cat.png", "image/png"],
        ["original-notes.txt", "text/plain"],
      ]) {
        selected.push(
          await issueService(db).createAttachment({
            issueId: fixture.issueId,
            issueCommentId: selectedComment.id,
            provider: "local_disk",
            objectKey: `issues/${fixture.issueId}/${originalFilename}`,
            contentType: contentType!,
            byteSize: 128,
            sha256: "a".repeat(64),
            originalFilename,
            createdByAgentId: fixture.agentId,
            createdByRunId: fixture.runId,
          }),
        );
      }
      expect(
        await db
          .select()
          .from(chatPublications)
          .where(eq(chatPublications.issueId, fixture.issueId)),
      ).toEqual([]);
      const resultJson = await finishReviewResponse(fixture);
      expect(resultJson).toMatchObject({
        finalizationPhase: "committed",
        finalizationReasonCode: "governed_response_waiting",
        externalChatReviewPresentation: {
          runId: fixture.runId,
          gateId: gate.id,
          gateDecisionId: (gate.payload as { target: { revisionId: string } })
            .target.revisionId,
        },
      });
      expect(
        await authorizeNativeChatReviewPresentation(db, {
          ...fixture,
          resultJson,
        }),
      ).toBe(true);
      expect(
        await resolveChatRunPresentationAuthorizationReason(db, fixture),
      ).toBe("allow_chat_run_presentation");
      const response = resolveHeartbeatRunResponse({
        resultJson,
        preferFinalResponseOverExistingComment: true,
        externalChatResponseWakeSummaryAuthorized: true,
        externalChatReviewResponseSummaryAuthorized: true,
      });
      expect(response.text).toBe(
        "The requested photo is prepared. I will wait for your next message.",
      );
      const first = await issueService(db).addComment(
        fixture.issueId,
        response.text!,
        { agentId: fixture.agentId, runId: fixture.runId },
        { authorizationReason: "allow_chat_run_presentation" },
      );
      const second = await issueService(db).addComment(
        fixture.issueId,
        response.text!,
        { agentId: fixture.agentId, runId: fixture.runId },
        { authorizationReason: "allow_chat_run_presentation" },
      );
      expect(second.id).toBe(first.id);
      const publications = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.issueId, fixture.issueId));
      expect(publications).toHaveLength(3);
      expect(publications).toEqual(
        expect.arrayContaining(
          selected.map((attachment) =>
            expect.objectContaining({
              commentId: selectedComment.id,
              state: "pending",
              idempotencyKey: `attachment:${attachment.id}:${fixture.endpointId}`,
              payload: expect.objectContaining({
                attachmentIds: [attachment.id],
              }),
            }),
          ),
        ),
      );
      await expect(
        issueService(db).addComment(
          fixture.issueId,
          "Not the accepted summary",
          { agentId: fixture.agentId, runId: fixture.runId },
          { authorizationReason: "allow_chat_run_presentation" },
        ),
      ).rejects.toMatchObject({
        status: 409,
        details: { code: "chat_review_response_presentation_denied" },
      });
      expect(
        await db
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, gate.id)),
      ).toEqual([
        expect.objectContaining({ status: "pending", resolvedAt: null }),
      ]);
      expect(
        await db.select().from(issues).where(eq(issues.id, fixture.issueId)),
      ).toEqual([expect.objectContaining({ status: "in_review" })]);
      expect(
        await db
          .select()
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.companyId, fixture.companyId)),
      ).toEqual([]);
    },
  );

  it.each([
    "approval",
    "agent_gate",
    "new_attention",
    "semantic_attention",
    "revoked_endpoint",
  ] as const)(
    "does not mint a review-presentation grant for %s",
    async (kind) => {
      const fixture = await seedWaitTurn(
        "telegram",
        kind === "semantic_attention"
          ? [
              {
                kind: "approval",
                summary: "Approve a separate action",
                ownerClass: "human",
              },
            ]
          : [],
      );
      const gate = await seedPriorCompletionReview(fixture);
      if (kind === "approval") {
        const [approval] = await db
          .insert(approvals)
          .values({
            companyId: fixture.companyId,
            type: "hire_agent",
            status: "pending",
            payload: {},
          })
          .returning();
        await db.insert(issueApprovals).values({
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          approvalId: approval!.id,
        });
      } else if (kind === "agent_gate") {
        const [otherAgent] = await db.insert(agents).values({
          companyId: fixture.companyId,
          name: "Unrelated review author",
          adapterType: "process",
        }).returning();
        await db
          .update(issueThreadInteractions)
          .set({ createdByAgentId: otherAgent!.id })
          .where(eq(issueThreadInteractions.id, gate.id));
      } else if (kind === "new_attention") {
        await db.insert(issueThreadInteractions).values({
          companyId: fixture.companyId,
          issueId: fixture.issueId,
          kind: "request_confirmation",
          status: "pending",
          sourceRunId: fixture.runId,
          createdByAgentId: fixture.agentId,
          title: "Current confirmation",
          payload: gate.payload,
        });
      } else if (kind === "revoked_endpoint") {
        await db
          .update(chatEndpoints)
          .set({ status: "paused" })
          .where(eq(chatEndpoints.id, fixture.endpointId));
      }
      const resultJson = await finishReviewResponse(fixture);
      expect(resultJson.externalChatReviewPresentation).toBeNull();
      expect(
        await authorizeNativeChatReviewPresentation(db, {
          ...fixture,
          resultJson,
        }),
      ).toBe(false);
      expect(
        await resolveChatRunPresentationAuthorizationReason(db, fixture),
      ).toBe("internal_agent_write");
      expect(
        await db
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, gate.id)),
      ).toEqual([expect.objectContaining({ status: "pending" })]);
    },
  );

  it.each(["next_run", "concurrent_other_issue"] as const)(
    "keeps a committed successful response authorized after runtime failure in %s",
    async (failureScope) => {
      const fixture = await seedWaitTurn("discord");
      const gate = await seedPriorCompletionReview(fixture);
      const resultJson = await finishReviewResponse(fixture);
      const laterIssueId =
        failureScope === "next_run" ? fixture.issueId : randomUUID();
      const laterRunId = randomUUID();
      if (laterIssueId !== fixture.issueId) {
        await db
          .insert(issues)
          .values({
            id: laterIssueId,
            companyId: fixture.companyId,
            title: "Concurrent task",
            status: "in_progress",
            assigneeAgentId: fixture.agentId,
          });
      }
      await db
        .insert(heartbeatRuns)
        .values({
          id: laterRunId,
          companyId: fixture.companyId,
          agentId: fixture.agentId,
          runtimeMode: "native",
          nativeIssueId: laterIssueId,
          status: "running",
          startedAt: new Date(),
        });
      await db
        .update(issues)
        .set({ executionRunId: laterRunId })
        .where(eq(issues.id, laterIssueId));
      const failRun = async (tx: typeof db) => {
        await tx
          .update(heartbeatRuns)
          .set({
            status: "failed",
            errorCode: "adapter_failed",
            finishedAt: new Date(),
          })
          .where(eq(heartbeatRuns.id, laterRunId));
        await tx
          .update(issues)
          .set({ executionRunId: null })
          .where(eq(issues.id, laterIssueId));
        // This is finalizeAgentStatus's failed-last-running-run projection,
        // not a user pause, termination, or permission change.
        await tx
          .update(agents)
          .set({ status: "error", errorReason: "Later runner startup failed" })
          .where(eq(agents.id, fixture.agentId));
      };
      if (failureScope === "concurrent_other_issue") {
        let ready!: () => void;
        let release!: () => void;
        const observed = new Promise<void>((resolve) => {
          ready = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const holder = db.transaction(async (tx) => {
          await failRun(tx as unknown as typeof db);
          ready();
          await released;
        });
        await observed;
        try {
          const attempt = await db
            .transaction((tx) =>
              authorizeNativeChatReviewPresentation(
                tx as unknown as typeof db,
                { ...fixture, resultJson },
                "nonblocking",
              ),
            )
            .then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            );
          expect(attempt).toHaveProperty("error");
          if ("error" in attempt)
            expect(
              isExternalChatWaitAuthorizationContention(attempt.error),
            ).toBe(true);
        } finally {
          release();
          await holder;
        }
      } else {
        await db.transaction((tx) => failRun(tx as unknown as typeof db));
      }
      expect(
        await db.transaction((tx) =>
          authorizeNativeChatReviewPresentation(
            tx as unknown as typeof db,
            { ...fixture, resultJson },
            "nonblocking",
          ),
        ),
      ).toBe(true);
      const summary = (resultJson.nativeResult as { summary: string }).summary;
      const append = () =>
        issueService(db).addComment(
          fixture.issueId,
          summary,
          { agentId: fixture.agentId, runId: fixture.runId },
          { authorizationReason: "allow_chat_run_presentation" },
        );
      const first = await append();
      expect((await append()).id).toBe(first.id);
      expect(
        await db
          .select()
          .from(chatPublications)
          .where(eq(chatPublications.commentId, first.id)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.id, gate.id)),
      ).toEqual([gate]);
      expect(
        await db
          .select({ status: agents.status })
          .from(agents)
          .where(eq(agents.id, fixture.agentId)),
      ).toEqual([{ status: "error" }]);
      expect(
        await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, laterRunId)),
      ).toEqual([{ status: "failed" }]);
      expect(
        await db
          .select()
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.companyId, fixture.companyId)),
      ).toEqual([]);
      expect(
        await authorizeNativeChatReviewPresentation(db, {
          ...fixture,
          runId: laterRunId,
          issueId: laterIssueId,
          resultJson,
        }),
      ).toBe(false);
      await db
        .update(companyMemberships)
        .set({ status: "suspended" })
        .where(eq(companyMemberships.principalId, fixture.userId));
      expect(
        await authorizeNativeChatReviewPresentation(db, {
          ...fixture,
          resultJson,
        }),
      ).toBe(false);
    },
  );

  it.each([
    "gate_changed",
    "gate_policy_changed",
    "failed_run",
    "status_changed",
    "revoked_endpoint",
    "revoked_principal",
    "agent_paused",
    "agent_budget_paused",
    "agent_terminated",
    "agent_pending_approval",
    "spoofed_marker",
    "changed_summary",
    "changed_context",
    "wrong_destination",
  ] as const)(
    "rejects a stale or forged committed response grant: %s",
    async (kind) => {
      const fixture = await seedWaitTurn();
      const gate = await seedPriorCompletionReview(fixture);
      const resultJson = await finishReviewResponse(fixture);
      expect(
        await authorizeNativeChatReviewPresentation(db, {
          ...fixture,
          resultJson,
        }),
      ).toBe(true);
      if (kind === "gate_changed")
        await db
          .update(issueThreadInteractions)
          .set({ status: "accepted" })
          .where(eq(issueThreadInteractions.id, gate.id));
      if (kind === "status_changed")
        await db
          .update(issues)
          .set({ status: "cancelled" })
          .where(eq(issues.id, fixture.issueId));
      if (kind === "gate_policy_changed")
        await db
          .update(issueThreadInteractions)
          .set({ effectiveResolverPolicy: "anyone" })
          .where(eq(issueThreadInteractions.id, gate.id));
      if (kind === "failed_run")
        await db
          .update(heartbeatRuns)
          .set({ status: "failed" })
          .where(eq(heartbeatRuns.id, fixture.runId));
      if (kind === "revoked_endpoint")
        await db
          .update(chatEndpoints)
          .set({ status: "paused" })
          .where(eq(chatEndpoints.id, fixture.endpointId));
      if (kind === "revoked_principal")
        await db
          .update(companyMemberships)
          .set({ status: "suspended" })
          .where(eq(companyMemberships.principalId, fixture.userId));
      if (
        [
          "agent_paused",
          "agent_budget_paused",
          "agent_terminated",
          "agent_pending_approval",
        ].includes(kind)
      )
        await db
          .update(agents)
          .set({
            status:
              kind === "agent_terminated"
                ? "terminated"
                : kind === "agent_pending_approval"
                  ? "pending_approval"
                  : "paused",
            pauseReason:
              kind === "agent_budget_paused"
                ? "budget"
                : kind === "agent_paused"
                  ? "manual"
                  : null,
          })
          .where(eq(agents.id, fixture.agentId));
      if (kind === "spoofed_marker")
        resultJson.externalChatReviewPresentation = {
          ...(resultJson.externalChatReviewPresentation as object),
          gateId: randomUUID(),
        };
      if (kind === "changed_summary")
        resultJson.nativeResult = {
          ...(resultJson.nativeResult as object),
          summary: "Unapproved replacement prose",
        };
      if (kind === "changed_context")
        await db
          .update(heartbeatRuns)
          .set({ contextSnapshot: { source: "chat:github" } })
          .where(eq(heartbeatRuns.id, fixture.runId));
      expect(
        await authorizeNativeChatReviewPresentation(db, {
          ...fixture,
          resultJson,
          ...(kind === "wrong_destination"
            ? {
                destination: {
                  endpointId: fixture.endpointId,
                  conversationId: randomUUID(),
                },
              }
            : {}),
        }),
      ).toBe(false);
      if (
        [
          "gate_changed",
          "gate_policy_changed",
          "failed_run",
          "status_changed",
          "revoked_endpoint",
          "revoked_principal",
          "agent_paused",
          "agent_budget_paused",
          "agent_terminated",
          "agent_pending_approval",
          "changed_context",
        ].includes(kind)
      ) {
        await expect(
          issueService(db).addComment(
            fixture.issueId,
            "Must remain private",
            { agentId: fixture.agentId, runId: fixture.runId },
            { authorizationReason: "allow_chat_run_presentation" },
          ),
        ).rejects.toMatchObject({
          status: 409,
          details: { code: "chat_review_response_presentation_denied" },
        });
      }
    },
  );

  it("retries a contended review-response comment outside issue and governance locks", async () => {
    const fixture = await seedWaitTurn();
    await seedPriorCompletionReview(fixture);
    const resultJson = await finishReviewResponse(fixture);
    let release!: () => void;
    let locked!: () => void;
    const lockObserved = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const lockRelease = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = db.transaction(async (tx) => {
      await tx
        .select()
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, fixture.endpointId))
        .for("update");
      locked();
      await lockRelease;
    });
    await lockObserved;
    let observeBackoff!: () => void;
    let releaseBackoff!: () => void;
    const backoffObserved = new Promise<void>((resolve) => {
      observeBackoff = resolve;
    });
    const backoffRelease = new Promise<void>((resolve) => {
      releaseBackoff = resolve;
    });
    const originalRetry =
      nativeChatReviewPresentation.retryNativeChatReviewPresentation;
    const retry = vi
      .spyOn(nativeChatReviewPresentation, "retryNativeChatReviewPresentation")
      .mockImplementation((attempt) =>
        originalRetry(async () => {
          try {
            return await attempt();
          } catch (error) {
            if (isExternalChatWaitAuthorizationContention(error)) {
              // Observe the actual rollback/backoff boundary, not a wall-clock
              // instant that may land inside a subsequent short transaction.
              observeBackoff();
              await backoffRelease;
            }
            throw error;
          }
        }),
      );
    let finished = false;
    const append = issueService(db)
      .addComment(
        fixture.issueId,
        (resultJson.nativeResult as { summary: string }).summary,
        { agentId: fixture.agentId, runId: fixture.runId },
        { authorizationReason: "allow_chat_run_presentation" },
      )
      .finally(() => {
        finished = true;
      });
    const appendOutcome = append.then(
      (comment) => ({ comment }),
      (error: unknown) => ({ error }),
    );
    try {
      await backoffObserved;
      expect(finished).toBe(false);
      await db.transaction(async (tx) => {
        await tx
          .select()
          .from(issues)
          .where(eq(issues.id, fixture.issueId))
          .for("update", { noWait: true });
        await tx
          .select()
          .from(nativeRunFinalizations)
          .where(eq(nativeRunFinalizations.runId, fixture.runId))
          .for("update", { noWait: true });
        await tx
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.issueId, fixture.issueId))
          .for("update", { noWait: true });
      });
    } finally {
      release();
      releaseBackoff();
      await Promise.allSettled([holding, appendOutcome]);
      retry.mockRestore();
    }
    const outcome = await appendOutcome;
    if ("error" in outcome) throw outcome.error;
    const { comment } = outcome;
    expect(
      await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.commentId, comment.id)),
    ).toHaveLength(1);
  });

  it("keeps earlier queued response files authorized after another wait retains the same review", async () => {
    const fixture = await seedWaitTurn();
    await seedPriorCompletionReview(fixture);
    const resultJson = await finishReviewResponse(fixture);
    const [current] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    const [accepted] = await db
      .select()
      .from(nativeRunResults)
      .where(eq(nativeRunResults.runId, fixture.runId));
    const runId = randomUUID();
    const sessionId = randomUUID();
    const runnerInstanceId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      runtimeMode: "native",
      nativeIssueId: fixture.issueId,
      nativeSessionId: sessionId,
      runnerInstanceId,
      status: "running",
      completionContractId: current!.completionContractId,
      completionContractSha256: current!.completionContractSha256,
      contextSnapshot: current!.contextSnapshot,
      resultJson: { nativeResult: accepted!.resultJson.result },
      startedAt: new Date(),
    });
    await db
      .update(issues)
      .set({ executionRunId: runId })
      .where(eq(issues.id, fixture.issueId));
    const port = new PaperclipControlPlanePort(db, {
      companyId: fixture.companyId,
      issueId: fixture.issueId,
      agentId: fixture.agentId,
      runId,
      sessionId,
      completionContractId: current!.completionContractId!,
      completionContractSha256: current!.completionContractSha256!,
      sourceInstanceId: runnerInstanceId,
      controlPlaneSourceInstanceId: `later-control-${runId}`,
    });
    await port.openRun({
      identity: {
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        agentId: fixture.agentId,
        runId,
        sessionId,
      },
      backendKind: "mock",
      sourceInstanceId: runnerInstanceId,
    });
    await port.completeRun({
      result: accepted!.resultJson.result as PrpStructuredRunResult,
      terminal: accepted!.resultJson.terminal as PrpTerminalState,
    });
    const laterResult = await finishReviewResponse({ ...fixture, runId });
    expect(laterResult.externalChatReviewPresentation).toBeTruthy();
    expect(
      await authorizeNativeChatReviewPresentation(
        db,
        {
          ...fixture,
          resultJson,
          destination: {
            endpointId: fixture.endpointId,
            conversationId: fixture.conversationId,
          },
        },
        "read",
      ),
    ).toBe(true);
    const [firstComment] = await db
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.createdByRunId, fixture.runId),
          eq(issueComments.authorType, "agent"),
        ),
      );
    await db
      .delete(chatPublications)
      .where(eq(chatPublications.commentId, firstComment!.id));
    await db
      .delete(issueComments)
      .where(eq(issueComments.id, firstComment!.id));
    await db
      .update(heartbeatRuns)
      .set({ resultJson: { keepUnrelatedMetadata: "yes" } })
      .where(eq(heartbeatRuns.id, fixture.runId));
    await reconcileNativeFinalizations(db, [fixture.runId]);
    await reconcileNativeFinalizations(db, [fixture.runId]);
    const [repaired] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(repaired!.resultJson).toMatchObject({
      keepUnrelatedMetadata: "yes",
      externalChatReviewPresentation: resultJson.externalChatReviewPresentation,
    });
    const comments = await db
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.createdByRunId, fixture.runId),
          eq(issueComments.authorType, "agent"),
        ),
      );
    expect(comments).toHaveLength(1);
    expect(
      await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.commentId, comments[0]!.id)),
    ).toHaveLength(1);
    expect(
      await hasMaterializedNativeReviewResponse(db, {
        ...fixture,
        decisionId: String(resultJson.decisionId),
      }),
    ).toBe(true);
    expect(
      await hasMaterializedNativeReviewResponse(db, {
        ...fixture,
        decisionId: randomUUID(),
      }),
    ).toBe(false);
    const updatedAt = repaired!.updatedAt;
    await db
      .update(issueComments)
      .set({ deletedAt: new Date() })
      .where(eq(issueComments.id, comments[0]!.id));
    await reconcileNativeFinalizations(db, [fixture.runId]);
    const [unchanged] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(unchanged!.updatedAt).toEqual(updatedAt);
    expect(
      await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.createdByRunId, fixture.runId)),
    ).toEqual([
      expect.objectContaining({
        id: comments[0]!.id,
        deletedAt: expect.any(Date),
      }),
    ]);
  });

  it.each(["running", "succeeded", "gate_changed", "ownership_held"] as const)(
    "repairs the committed presentation crash boundary exactly once: %s",
    async (state) => {
      const fixture = await seedWaitTurn();
      const gate = await seedPriorCompletionReview(fixture);
      const selectedComment = await issueService(db).addComment(
        fixture.issueId,
        "Prepared the original file",
        { agentId: fixture.agentId, runId: fixture.runId },
        { authorizationReason: "paperclip_runner_protocol" },
      );
      const attachment = await issueService(db).createAttachment({
        issueId: fixture.issueId,
        issueCommentId: selectedComment.id,
        provider: "local_disk",
        objectKey: `issues/${fixture.issueId}/original.txt`,
        contentType: "text/plain",
        byteSize: 128,
        sha256: "b".repeat(64),
        originalFilename: "original.txt",
        createdByAgentId: fixture.agentId,
        createdByRunId: fixture.runId,
      });
      // Live finalization commits the grant while heartbeat still owns terminal
      // status/presentation. Simulate its process dying before those later steps.
      await finalizeNativeRun({
        db,
        runId: fixture.runId,
        workspaceFinalizeStatus: "succeeded",
        projectRunStatus: false,
      });
      const [committed] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, fixture.runId));
      expect(
        committed!.resultJson?.externalChatReviewPresentation,
      ).toBeTruthy();
      const marker = committed!.resultJson!.externalChatReviewPresentation;
      await db
        .update(heartbeatRuns)
        .set({
          status:
            state === "succeeded" || state === "gate_changed"
              ? "succeeded"
              : "running",
          resultJson: { keepUnrelatedMetadata: "yes" },
          ...(state === "ownership_held"
            ? {
                nativePhase: "terminal_failure",
                errorCode: "native_execution_ownership_unverified",
              }
            : {}),
        })
        .where(eq(heartbeatRuns.id, fixture.runId));
      if (state === "gate_changed")
        await db
          .update(issueThreadInteractions)
          .set({ status: "accepted" })
          .where(eq(issueThreadInteractions.id, gate.id));
      const presentationSignals: Array<Record<string, unknown>> = [];
      const visibilityChecks: Array<Promise<Array<{ runId: string | null }>>> = [];
      const unsubscribe = subscribeAllCompanyLiveEvents((event) => {
        if (
          event.companyId !== fixture.companyId ||
          event.type !== "heartbeat.run.event" ||
          event.payload.runId !== fixture.runId ||
          event.payload.eventType !== "run.presentation.resolved"
        ) return;
        presentationSignals.push(event.payload);
        visibilityChecks.push(
          db
            .select({ runId: issueComments.createdByRunId })
            .from(issueComments)
            .where(and(
              eq(issueComments.createdByRunId, fixture.runId),
              eq(issueComments.authorType, "agent"),
              ne(issueComments.id, selectedComment.id),
            )),
        );
      });
      try {
        await finalizeNativeRun({
          db,
          runId: fixture.runId,
          workspaceFinalizeStatus: "succeeded",
          projectRunStatus: true,
        });
        await finalizeNativeRun({
          db,
          runId: fixture.runId,
          workspaceFinalizeStatus: "succeeded",
          projectRunStatus: true,
        });
      } finally {
        unsubscribe();
      }
      const [repaired] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, fixture.runId));
      expect(repaired!.resultJson?.keepUnrelatedMetadata).toBe("yes");
      if (state === "ownership_held") {
        expect(repaired).toMatchObject({
          status: "running",
          nativePhase: "terminal_failure",
          errorCode: "native_execution_ownership_unverified",
        });
      } else {
        expect(repaired!.resultJson?.externalChatReviewPresentation).toEqual(
          marker,
        );
        expect(repaired!.status).toBe("succeeded");
      }
      const publications = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.issueId, fixture.issueId));
      if (state === "gate_changed" || state === "ownership_held")
        expect(publications).toEqual([]);
      else {
        expect(publications).toHaveLength(2);
        expect(publications).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              idempotencyKey: `attachment:${attachment.id}:${fixture.endpointId}`,
            }),
          ]),
        );
      }
      if (state === "gate_changed" || state === "ownership_held") {
        expect(presentationSignals).toEqual([]);
        expect(visibilityChecks).toEqual([]);
      } else {
        expect(presentationSignals).toEqual([{
          runId: fixture.runId,
          agentId: fixture.agentId,
          issueId: fixture.issueId,
          eventType: "run.presentation.resolved",
        }]);
        await expect(Promise.all(visibilityChecks)).resolves.toEqual([
          [{ runId: fixture.runId }],
        ]);
      }
      expect(
        await db
          .select()
          .from(statusDecisions)
          .where(eq(statusDecisions.issueId, fixture.issueId)),
      ).toHaveLength(2);
      expect(
        await db
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.issueId, fixture.issueId)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.companyId, fixture.companyId)),
      ).toEqual([]);
    },
  );

  it("does not overwrite an ownership hold racing the committed replay projection", async () => {
    const fixture = await seedWaitTurn();
    await seedPriorCompletionReview(fixture);
    await finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: false,
    });
    // Arrange the retained execution lock explicitly: the earlier review
    // status projection is allowed to have released the normal run lock.
    await db
      .update(issues)
      .set({ executionRunId: fixture.runId })
      .where(eq(issues.id, fixture.issueId));
    let locked!: () => void;
    let release!: () => void;
    const lockObserved = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const lockRelease = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, fixture.runId))
        .for("update");
      locked();
      await lockRelease;
      await tx
        .update(heartbeatRuns)
        .set({
          status: "running",
          nativePhase: "terminal_failure",
          errorCode: "native_execution_ownership_unverified",
        })
        .where(eq(heartbeatRuns.id, fixture.runId));
    });
    await lockObserved;
    const replay = finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    try {
      await vi.waitFor(
        async () => {
          let coordinatorOwned = false;
          try {
            await db.transaction((tx) =>
              tx
                .select()
                .from(nativeRunFinalizations)
                .where(eq(nativeRunFinalizations.runId, fixture.runId))
                .for("update", { noWait: true }),
            );
          } catch (error) {
            coordinatorOwned = isExternalChatWaitAuthorizationContention(error);
          }
          expect(coordinatorOwned).toBe(true);
        },
        { interval: 5, timeout: 1_000 },
      );
    } finally {
      release();
      await holder;
    }
    await replay;
    const [run] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(run).toMatchObject({
      status: "running",
      nativePhase: "terminal_failure",
      errorCode: "native_execution_ownership_unverified",
    });
    const [issue] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, fixture.issueId));
    expect(issue!.executionRunId).toBe(fixture.runId);
    expect(
      await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.issueId, fixture.issueId)),
    ).toEqual([]);
  });

  it("keeps presentation authority when heartbeat appends only adapter runtime-service display metadata", async () => {
    const fixture = await seedWaitTurn();
    await seedPriorCompletionReview(fixture);
    const resultJson = await finishReviewResponse(fixture);
    const [run] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    const context = {
      ...run!.contextSnapshot,
      paperclipRuntimeServices: [
        { name: "preview", url: "http://127.0.0.1:9000" },
      ],
      paperclipRuntimePrimaryUrl: "http://127.0.0.1:9000",
    };
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: context })
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(
      await authorizeNativeChatReviewPresentation(db, {
        ...fixture,
        resultJson,
      }),
    ).toBe(true);
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { ...context, wakeCommentIds: [randomUUID()] } })
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(
      await authorizeNativeChatReviewPresentation(db, {
        ...fixture,
        resultJson,
      }),
    ).toBe(false);
  });

  it("does not rewrite an already-materialized latest response during real reconciliation", async () => {
    const fixture = await seedWaitTurn();
    await seedPriorCompletionReview(fixture);
    await finishReviewResponse(fixture);
    await db
      .insert(workspaceOperations)
      .values({
        companyId: fixture.companyId,
        issueId: fixture.issueId,
        heartbeatRunId: fixture.runId,
        phase: "workspace_finalize",
        status: "succeeded",
        finishedAt: new Date(),
      });
    const [before] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    await reconcileNativeFinalizations(db, [fixture.runId]);
    await reconcileNativeFinalizations(db, [fixture.runId]);
    const [after] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(after!.updatedAt).toEqual(before!.updatedAt);
    expect(after!.resultJson).toEqual(before!.resultJson);
    expect(
      await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.issueId, fixture.issueId)),
    ).toHaveLength(1);
  });

  it.each([
    ["Slack fresh setup", "slack", 1],
    ["GitHub fresh setup", "github", 1],
    ["Discord fresh setup", "discord", 1],
    ["Teams fresh setup", "microsoft-teams", 1],
    ["Telegram fresh setup", "telegram", 1],
    ["GitHub reconnect setup", "github", 8],
  ])(
    "authorizes an exact response wait during the current %s test window",
    async (_label, provider, generation) => {
      const fixture = await seedWaitTurn(
        provider as Parameters<typeof seedWaitTurn>[0],
      );
      if (provider === "github") {
        // Only upgraded GitHub bots keep the selected final internal. Legacy
        // connection fixtures retain their automatic presentation behavior.
        await db.insert(chatGitHubConfigurations).values({
          companyId: fixture.companyId,
          endpointId: fixture.endpointId,
          configuration: {
            version: 1,
            toolsEnabled: true,
            responsibleUserId: fixture.userId,
            memberAccess: "all_linked",
            people: [],
            defaults: defaultGitHubReviewPolicy(),
            repositories: {},
          },
          updatedByUserId: fixture.userId,
        });
      }
      await placeWaitTurnInSetupTest(fixture, { generation });

      await expect(
        resolveExternalChatResponseWaitAuthorization({
          db,
          binding: fixture,
        }),
      ).resolves.toBe("authorized");
      await finalizeNativeRun({
        db,
        runId: fixture.runId,
        workspaceFinalizeStatus: "succeeded",
        projectRunStatus: true,
      });
      await expect(
        db
          .select()
          .from(statusDecisions)
          .where(eq(statusDecisions.issueId, fixture.issueId)),
      ).resolves.toEqual([
        expect.objectContaining({
          reasonCode: "external_chat_response_waiting",
          decisionJson: expect.objectContaining({ effects: [] }),
        }),
      ]);
      const [finalizedRun] = await db
        .select({ resultJson: heartbeatRuns.resultJson })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, fixture.runId));
      const authorizationReason = provider === "github"
        ? "internal_agent_write" : "allow_chat_run_presentation";
      await expect(
        resolveChatRunPresentationAuthorizationReason(db, fixture),
      ).resolves.toBe(authorizationReason);
      const response = resolveHeartbeatRunResponse({
        resultJson: finalizedRun!.resultJson,
        preferFinalResponseOverExistingComment: true,
        externalChatResponseWakeSummaryAuthorized: true,
      });
      expect(response).toEqual(
        expect.objectContaining({
          text: "The requested photo is prepared. I will wait for your next message.",
          decision: expect.objectContaining({ commentAction: "create" }),
        }),
      );
      const comment = await issueService(db).addComment(
        fixture.issueId,
        response.text!,
        { agentId: fixture.agentId, runId: fixture.runId },
        { authorizationReason },
      );
      await expect(
        db
          .select()
          .from(chatPublications)
          .where(eq(chatPublications.commentId, comment.id)),
      ).resolves.toEqual(provider === "github" ? [] : [
        expect.objectContaining({
          conversationId: fixture.conversationId,
          endpointId: fixture.endpointId,
          state: "pending",
        }),
      ]);
    },
  );

  it("rejects stale or revoked setup-test provenance without weakening active policy", async () => {
    type Fixture = Awaited<ReturnType<typeof seedWaitTurn>>;
    type Times = Awaited<ReturnType<typeof placeWaitTurnInSetupTest>>;
    const expectRevoked = async (
      label: string,
      mutate: (fixture: Fixture, times: Times) => Promise<void>,
    ) => {
      const fixture = await seedWaitTurn("github");
      const times = await placeWaitTurnInSetupTest(fixture, { generation: 4 });
      await mutate(fixture, times);
      await expect(
        resolveExternalChatResponseWaitAuthorization({
          db,
          binding: fixture,
        }),
        label,
      ).resolves.toBe("revoked");
    };

    await expectRevoked("received before the current test", async (fixture, times) => {
      await db
        .update(chatDeliveries)
        .set({ receivedAt: new Date(times.testStartedAt.getTime() - 1) })
        .where(eq(chatDeliveries.id, fixture.deliveryId));
    });
    await expectRevoked("processed before the current test", async (fixture, times) => {
      await db
        .update(chatDeliveries)
        .set({ processedAt: new Date(times.testStartedAt.getTime() - 1) })
        .where(eq(chatDeliveries.id, fixture.deliveryId));
    });
    await expectRevoked("prior runtime generation", async (fixture) => {
      await db
        .update(chatDeliveries)
        .set({
          normalizedEvent: {
            runtimeContext: {
              generation: 3,
              credentialFingerprint: "a".repeat(64),
            },
          },
        })
        .where(eq(chatDeliveries.id, fixture.deliveryId));
    });
    await expectRevoked("malformed runtime generation", async (fixture) => {
      await db.execute(sql`
        update chat_endpoints
        set setup = jsonb_set(setup, '{runtimeGeneration}', '"4"'::jsonb)
        where id = ${fixture.endpointId}
      `);
    });
    await expectRevoked("invalid runtime fingerprint", async (fixture) => {
      await db
        .update(chatDeliveries)
        .set({
          normalizedEvent: {
            runtimeContext: {
              generation: 4,
              credentialFingerprint: "not-a-runtime-fingerprint",
            },
          },
        })
        .where(eq(chatDeliveries.id, fixture.deliveryId));
    });
    await expectRevoked("missing runtime fence", async (fixture) => {
      await db
        .update(chatDeliveries)
        .set({ normalizedEvent: {} })
        .where(eq(chatDeliveries.id, fixture.deliveryId));
    });
    await expectRevoked("invalid test timestamp", async (fixture) => {
      await db
        .update(chatEndpoints)
        .set({
          setup: {
            step: "test",
            testStartedAt: "not-a-timestamp",
            runtimeGeneration: 4,
          } as (typeof chatEndpoints.$inferSelect)["setup"] & {
            runtimeGeneration: number;
          },
        })
        .where(eq(chatEndpoints.id, fixture.endpointId));
    });
    await expectRevoked("wrong setup step", async (fixture, times) => {
      await db
        .update(chatEndpoints)
        .set({
          setup: {
            step: "provider_setup",
            testStartedAt: times.testStartedAt.toISOString(),
            runtimeGeneration: 4,
          } as (typeof chatEndpoints.$inferSelect)["setup"] & {
            runtimeGeneration: number;
          },
        })
        .where(eq(chatEndpoints.id, fixture.endpointId));
    });
    for (const status of ["paused", "revoked"] as const) {
      await expectRevoked(`${status} endpoint`, async (fixture) => {
        await db
          .update(chatEndpoints)
          .set({ status })
          .where(eq(chatEndpoints.id, fixture.endpointId));
      });
    }
    await expectRevoked("expired principal link", async (fixture) => {
      await db
        .update(chatIdentityLinks)
        .set({ status: "expired", updatedAt: new Date() })
        .where(eq(chatIdentityLinks.principalId, fixture.principalId));
    });
    await expectRevoked("disabled current resource", async (fixture) => {
      await db
        .update(chatEndpointResources)
        .set({ enabled: false, updatedAt: new Date() })
        .where(eq(chatEndpointResources.id, fixture.resourceId));
    });
  });

  it("loses setup-test response authority when reconnect rotates the window before commit", async () => {
    const fixture = await seedWaitTurn("github");
    await placeWaitTurnInSetupTest(fixture, { generation: 4 });
    let releaseEndpoint!: () => void;
    let endpointLocked!: () => void;
    const endpointRelease = new Promise<void>((resolve) => {
      releaseEndpoint = resolve;
    });
    const endpointLockObserved = new Promise<void>((resolve) => {
      endpointLocked = resolve;
    });
    const endpointHolder = db.transaction(async (tx) => {
      await tx
        .select({ id: chatEndpoints.id })
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, fixture.endpointId))
        .for("update");
      await tx
        .update(chatEndpoints)
        .set({
          setup: {
            step: "test",
            testStartedAt: new Date().toISOString(),
            runtimeGeneration: 5,
          } as (typeof chatEndpoints.$inferSelect)["setup"] & {
            runtimeGeneration: number;
          },
          updatedAt: new Date(),
        })
        .where(eq(chatEndpoints.id, fixture.endpointId));
      endpointLocked();
      await endpointRelease;
    });
    await endpointLockObserved;
    const finalization = finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    const joined = Promise.allSettled([endpointHolder, finalization]);
    let waitError: unknown = null;
    try {
      await vi.waitFor(
        async () => {
          const [coordinator] = await db
            .select({ phase: nativeRunFinalizations.phase })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, fixture.runId));
          expect(coordinator?.phase).toBe("arbitrating");
        },
        { timeout: 1_000, interval: 5 },
      );
    } catch (error) {
      waitError = error;
    } finally {
      releaseEndpoint();
    }
    const [holderOutcome, finalizationOutcome] = await joined;
    if (waitError) throw waitError;
    if (holderOutcome.status === "rejected") throw holderOutcome.reason;
    if (finalizationOutcome.status === "rejected") {
      throw finalizationOutcome.reason;
    }

    await expect(
      db
        .select()
        .from(statusDecisions)
        .where(eq(statusDecisions.issueId, fixture.issueId)),
    ).resolves.toEqual([
      expect.objectContaining({
        reasonCode: "external_chat_response_wait_authorization_lost",
        decisionJson: expect.objectContaining({ effects: [] }),
      }),
    ]);
  });

  it("retains setup-test response authority when the endpoint activates before commit", async () => {
    const fixture = await seedWaitTurn("github");
    await placeWaitTurnInSetupTest(fixture, { generation: 4 });
    let releaseEndpoint!: () => void;
    let endpointLocked!: () => void;
    const endpointRelease = new Promise<void>((resolve) => {
      releaseEndpoint = resolve;
    });
    const endpointLockObserved = new Promise<void>((resolve) => {
      endpointLocked = resolve;
    });
    const endpointHolder = db.transaction(async (tx) => {
      await tx
        .select({ id: chatEndpoints.id })
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, fixture.endpointId))
        .for("update");
      await tx
        .update(chatEndpoints)
        .set({
          status: "active",
          setup: { step: "complete", testStartedAt: null },
          updatedAt: new Date(),
        })
        .where(eq(chatEndpoints.id, fixture.endpointId));
      endpointLocked();
      await endpointRelease;
    });
    await endpointLockObserved;
    const finalization = finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    const joined = Promise.allSettled([endpointHolder, finalization]);
    let waitError: unknown = null;
    try {
      await vi.waitFor(
        async () => {
          const [coordinator] = await db
            .select({ phase: nativeRunFinalizations.phase })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, fixture.runId));
          expect(coordinator?.phase).toBe("arbitrating");
        },
        { timeout: 1_000, interval: 5 },
      );
    } catch (error) {
      waitError = error;
    } finally {
      releaseEndpoint();
    }
    const [holderOutcome, finalizationOutcome] = await joined;
    if (waitError) throw waitError;
    if (holderOutcome.status === "rejected") throw holderOutcome.reason;
    if (finalizationOutcome.status === "rejected") {
      throw finalizationOutcome.reason;
    }

    await expect(
      db
        .select()
        .from(statusDecisions)
        .where(eq(statusDecisions.issueId, fixture.issueId)),
    ).resolves.toEqual([
      expect.objectContaining({
        reasonCode: "external_chat_response_waiting",
        decisionJson: expect.objectContaining({ effects: [] }),
      }),
    ]);
  });

  it("parks a verified external-chat response wait without scheduling work", async () => {
    const fixture = await seedWaitTurn();
    await finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });

    await expect(
      db.select().from(issues).where(eq(issues.id, fixture.issueId)),
    ).resolves.toEqual([
      expect.objectContaining({ status: "in_progress", statusVersion: 1 }),
    ]);
    await expect(
      db
        .select()
        .from(statusDecisions)
        .where(eq(statusDecisions.issueId, fixture.issueId)),
    ).resolves.toEqual([
      expect.objectContaining({
        toStatus: "in_progress",
        reasonCode: "external_chat_response_waiting",
        decisionJson: expect.objectContaining({ effects: [] }),
      }),
    ]);
    await expect(
      db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, fixture.companyId),
            eq(agentWakeupRequests.agentId, fixture.agentId),
          ),
        ),
    ).resolves.toEqual([]);
    await expect(
      db
        .select()
        .from(chatConversations)
        .where(eq(chatConversations.id, fixture.conversationId)),
    ).resolves.toEqual([
      expect.objectContaining({
        issueId: fixture.issueId,
        sessionGeneration: 1,
        state: "active",
      }),
    ]);
  });

  it.each([
    [3, "yielded", "in_review", "response_wake", false],
    [5, "yielded", "in_review", "response_wake", false],
    [5, "done", "done", null, false],
    [3, "yielded", "in_review", "monitor", false],
    [3, "yielded", "in_review", "response_wake", true],
    [3, "yielded", "in_review", "response_wake", false, "tree_resume"],
    [3, "yielded", "in_review", "response_wake", false, "continued_review"],
    [3, "yielded", "in_review", "monitor", false, "continued_review"],
    [3, "yielded", "in_progress", "response_wake", false, "new_head"],
  ] as const)("settles a published %s/5 review reporting %s in %s with %s, separate approval: %s, resume: %s", async (score, disposition, status, continuationKind, separateApproval, resumeMode?: "tree_resume" | "continued_review" | "new_head") => {
    const resumed = resumeMode !== undefined;
    const savedPublication = resumeMode === "continued_review" || resumeMode === "new_head";
    const unreviewedHead = resumeMode === "new_head";
    const fixture = await seedWaitTurn("github", [], {
      reportedWorkDisposition: disposition,
      summary: disposition === "done" ? "Review is complete at 5/5; CI results are unavailable." : "Review published; waiting for the next PR update.",
      ...(disposition === "done" ? { continuation: undefined } : {}),
      ...(continuationKind === "monitor" ? { continuation: { kind: "monitor", summary: "Wait for the saved check.", idempotencyKey: "review-monitor" } } : {}),
    });
    await db.update(issues).set({ title: "Review the pull request", originKind: "chat_channel",
      createdByUserId: fixture.userId, responsibleUserId: fixture.userId }).where(eq(issues.id, fixture.issueId));
    const oldRequest = score === 3 && !resumed ? await seedPriorCompletionReview(fixture) : null;
    if (continuationKind === "monitor") {
      await new PaperclipRunnerToolAuthority(db, fixture).execute({ tool: "set_task_monitor", callId: randomUUID(),
        arguments: { idempotencyKey: "review-monitor", monitor: { nextCheckAt: new Date(Date.now() + 60_000).toISOString(), notes: "Check PR status." } } });
    }
    const [review] = await db.insert(chatGitHubReviews).values({
      companyId: fixture.companyId, endpointId: fixture.endpointId, issueId: fixture.issueId,
      runId: fixture.runId, repositoryId: "1", repository: "paperclip/test-repository", pullNumber: 1,
      headSha: "a".repeat(40), deliveryId: fixture.deliveryId, configurationRevision: 1,
      policySnapshot: defaultGitHubReviewPolicy(), event: {
        event: "opened", deliveryId: fixture.deliveryId, repositoryId: "1", repository: "paperclip/test-repository",
        pullNumber: 1, title: "Review the pull request", body: "", baseSha: "b".repeat(40), headSha: "a".repeat(40),
        baseBranch: "master", author: { id: "1", login: "author", isBot: false }, sender: { id: "1", login: "author" },
        draft: false, labels: [],
      },
      state: "completed", assessment: { complete: true, score, reviewedCommit: "a".repeat(40),
        summary: "Review published", rationale: "Review complete", findings: [],
        coverage: { reviewedPaths: [], omittedPaths: [], limitations: [] },
      },
      checkId: "123",
    }).returning();
    await expect(hasPublishedGitHubReview(db, fixture)).resolves.toBe(false);
    // A completed but unpublished head must not hide another published head from this run.
    const [published] = await db.insert(chatGitHubReviews).values({ ...review!, id: randomUUID(), deliveryId: randomUUID(), headSha: "c".repeat(40), assessment: { ...review!.assessment!, reviewedCommit: "c".repeat(40) }, createdAt: new Date(Date.now() + 10) }).returning();
    await db.insert(chatActions).values({
      companyId: fixture.companyId, endpointId: fixture.endpointId, kind: "github_review_publication",
      providerActionId: `github_publication:${fixture.issueId}:assessment:${createHash("sha256").update(JSON.stringify(published!.id)).digest("hex")}`,
      status: "processed", payload: { operation: "assessment", reviewId: published!.id },
      result: { reviewId: published!.id, checkUrl: "https://github.com/paperclip/test-repository/runs/123" },
    });
    if (oldRequest) {
      const [older] = await db.insert(chatGitHubReviews).values({
        ...review!, id: randomUUID(), runId: oldRequest.sourceRunId, deliveryId: randomUUID(),
      }).returning();
      await db.insert(chatActions).values({ companyId: fixture.companyId, endpointId: fixture.endpointId,
        kind: "github_review_publication", status: "processed",
        providerActionId: `github_publication:${fixture.issueId}:assessment:${createHash("sha256").update(JSON.stringify(older!.id)).digest("hex")}`,
      });
    }
    let inheritedOriginalRunId: string | null = null;
    if (resumed) {
      await db.update(chatEndpointResources).set({ metadata: { providerRepositoryId: "1" } }).where(eq(chatEndpointResources.id, fixture.resourceId));
      await db.update(chatConversations).set({ externalThreadId: "github:paperclip/test-repository:1" }).where(eq(chatConversations.id, fixture.conversationId));
      // A tree resume inherits its requester through the accepted identity
      // ledger, while its immediate wake correctly has no chat envelope.
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
      const originalRunId = randomUUID();
      inheritedOriginalRunId = originalRunId;
      await db.insert(heartbeatRuns).values({ ...run!, id: originalRunId, activeIdentityContextId: null, status: "succeeded", finishedAt: new Date() });
      const [origin] = await db.insert(runIdentityContexts).values({
        companyId: fixture.companyId, runId: originalRunId, revision: 1,
        messageId: fixture.commentId, responsibleUserId: fixture.userId,
        cause: "chat_message", correlationId: "dispatch", status: "accepted",
      }).returning();
      const [continuation] = await db.insert(runIdentityContexts).values({
        companyId: fixture.companyId, runId: fixture.runId, revision: 1,
        parentContextId: origin!.id, responsibleUserId: fixture.userId,
        cause: "issue_tree_resumed", correlationId: "dispatch", status: "accepted",
      }).returning();
      await db.update(heartbeatRuns).set({ activeIdentityContextId: continuation!.id,
        responsibleUserId: fixture.userId, contextSnapshot: {
          source: "issue.tree_resume", wakeReason: "issue_tree_resumed",
          issueId: fixture.issueId, paperclipHarnessCheckedOut: true,
          paperclipWake: { checkedOutByHarness: true, issue: { id: fixture.issueId }, commentIds: [] },
        },
      }).where(eq(heartbeatRuns.id, fixture.runId));
    }
    await expect(hasPublishedGitHubReview(db, fixture)).resolves.toBe(true);
    await expect(hasPublishedGitHubReview(db, { ...fixture, runId: randomUUID() })).resolves.toBe(false);
    if (resumed) {
      const [inheritedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
      await expect(readInheritedGitHubReviewWait(db, inheritedRun!)).resolves.toMatchObject({ kind: "published" });
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.toBe("authorized");
      for (const binding of [
        { ...fixture, companyId: randomUUID() }, { ...fixture, issueId: randomUUID() },
        { ...fixture, agentId: randomUUID() },
      ]) await expect(resolveExternalChatResponseWaitAuthorization({ db, binding })).resolves.not.toBe("authorized");
      await db.update(chatActions).set({ status: "pending" }).where(eq(chatActions.companyId, fixture.companyId));
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.not.toBe("authorized");
      await db.update(chatActions).set({ status: "processed" }).where(eq(chatActions.companyId, fixture.companyId));
      await db.update(chatEndpointResources).set({ enabled: false }).where(eq(chatEndpointResources.endpointId, fixture.endpointId));
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.toBe("revoked");
      await db.update(chatEndpointResources).set({ enabled: true }).where(eq(chatEndpointResources.endpointId, fixture.endpointId));
      await db.update(heartbeatRuns).set({ responsibleUserId: "different-requester" }).where(eq(heartbeatRuns.id, fixture.runId));
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.not.toBe("authorized");
      await db.update(heartbeatRuns).set({ responsibleUserId: fixture.userId }).where(eq(heartbeatRuns.id, fixture.runId));
      await db.update(chatConversations).set({ externalThreadId: "github:paperclip/other-repository:1" }).where(eq(chatConversations.id, fixture.conversationId));
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.not.toBe("authorized");
      await db.update(chatConversations).set({ externalThreadId: "github:paperclip/test-repository:1" }).where(eq(chatConversations.id, fixture.conversationId));
      await db.update(chatEndpointResources).set({ metadata: { providerRepositoryId: "2" } }).where(eq(chatEndpointResources.id, fixture.resourceId));
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.not.toBe("authorized");
      await db.update(chatEndpointResources).set({ metadata: { providerRepositoryId: "1" } }).where(eq(chatEndpointResources.id, fixture.resourceId));
      const [newHead] = await db.insert(chatGitHubReviews).values({ ...review!, id: randomUUID(),
        deliveryId: randomUUID(), runId: null, headSha: "d".repeat(40), state: "queued", createdAt: new Date(Date.now() + 1000),
      }).returning();
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.not.toBe("authorized");
      await db.delete(chatGitHubReviews).where(eq(chatGitHubReviews.id, newHead!.id));
      if (savedPublication) {
        await db.update(chatGitHubReviews).set({ runId: inheritedOriginalRunId }).where(eq(chatGitHubReviews.issueId, fixture.issueId));
        await expect(hasPublishedGitHubReview(db, fixture)).resolves.toBe(false);
        await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.toBe("authorized");
      }
    }
    if (unreviewedHead) {
      await db.insert(chatGitHubReviews).values({ ...review!, id: randomUUID(), runId: null,
        deliveryId: randomUUID(), headSha: "e".repeat(40), state: "queued", createdAt: new Date(Date.now() + 1000),
      });
      await expect(resolveExternalChatResponseWaitAuthorization({ db, binding: fixture })).resolves.toBe("revoked");
    }
    const [stored] = await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, fixture.runId));
    await expect(nativeCompletionFeedback(db, fixture.runId, stored!.resultJson.result as PrpStructuredRunResult)).resolves.toContain("accepted");
    if (oldRequest) {
      const pending = async () => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, oldRequest.id)))[0]!.status;
      expect(await pending()).toBe("pending");
      const reported = stored!.resultJson.result as PrpStructuredRunResult;
      await expect(nativeCompletionFeedback(db, fixture.runId, { ...reported,
        completionClaim: { ...reported.completionClaim, contractRevision: "stale" } })).rejects.toThrow("Stale completionClaim");
      expect(await pending()).toBe("pending");
      if (separateApproval) {
        const [approval] = await db.insert(approvals).values({ companyId: fixture.companyId, type: "hire_agent", status: "pending", payload: {} }).returning();
        await db.insert(issueApprovals).values({ companyId: fixture.companyId, issueId: fixture.issueId, approvalId: approval!.id });
        await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
        expect(await pending()).toBe("pending");
        expect((await issueService(db).list(fixture.companyId, { touchedByUserId: fixture.userId })).map(issue => issue.id)).toContain(fixture.issueId);
        return;
      }
      expect(await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true,
        failpoint: "status_projection" })).toMatchObject({ phase: "retryable_failure" });
      expect(await pending()).toBe("pending");
    }
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    const all = await issueService(db).list(fixture.companyId);
    expect(all.find(issue => issue.id === fixture.issueId)).toMatchObject({ status,
      ...(status === "in_review" ? { reviewAttention: { state: "covered", paths: [expect.objectContaining({ kind: continuationKind === "monitor" ? "monitor" : "external_response" })] } } : {}),
    });
    expect(await issueService(db).list(fixture.companyId, { touchedByUserId: fixture.userId })).toEqual([]);
    expect(await db.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.issueId, fixture.issueId), eq(issueThreadInteractions.status, "pending"),
    ))).toEqual([]);
    if (oldRequest) expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, oldRequest.id)))
      .toEqual([expect.objectContaining({ status: "cancelled", result: expect.objectContaining({ outcome: "withdrawn" }) })]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toEqual([]);
    if (resumed) {
      await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toEqual([]);
      expect(await db.select().from(chatActions).where(and(eq(chatActions.companyId, fixture.companyId), eq(chatActions.kind, "github_review_publication")))).toHaveLength(1);
      if (unreviewedHead) {
        expect((await db.select().from(statusDecisions).where(eq(statusDecisions.runId, fixture.runId)))[0])
          .toMatchObject({ reasonCode: "external_chat_response_wait_authorization_lost" });
      }
    }
    if (status === "in_review" && continuationKind === "response_wake") {
      const attention = async () => (await issueService(db).listReviewAttention(fixture.companyId, [{ id: fixture.issueId, companyId: fixture.companyId, status }])).get(fixture.issueId)?.state;
      await db.update(chatEndpointResources).set({ enabled: false }).where(eq(chatEndpointResources.endpointId, fixture.endpointId));
      expect(await attention()).toBe("stalled");
      await db.update(chatEndpointResources).set({ enabled: true }).where(eq(chatEndpointResources.endpointId, fixture.endpointId));
      await db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.companyId, fixture.companyId));
      expect(await attention()).toBe("stalled");
      await db.update(companyMemberships).set({ status: "active" }).where(eq(companyMemberships.companyId, fixture.companyId));
      await db.update(chatEndpoints).set({ status: "revoked" }).where(eq(chatEndpoints.id, fixture.endpointId));
      expect((await issueService(db).listReviewAttention(fixture.companyId, [{
        id: fixture.issueId, companyId: fixture.companyId, status,
      }])).get(fixture.issueId)?.state).toBe("stalled");
    }
  });

  async function seedPublishedReviewCompletionTurn(contractOverride?: Parameters<typeof seedWaitTurn>[4]) {
    const fixture = await seedWaitTurn("github", [], {}, true, contractOverride);
    await db.update(chatEndpointResources).set({ metadata: { providerRepositoryId: "1" } })
      .where(eq(chatEndpointResources.id, fixture.resourceId));
    await db.update(chatConversations).set({ externalThreadId: "github:paperclip/test-repository:1" })
      .where(eq(chatConversations.id, fixture.conversationId));
    const [identity] = await db.insert(runIdentityContexts).values({ companyId: fixture.companyId,
      runId: fixture.runId, revision: 1, messageId: fixture.commentId, responsibleUserId: fixture.userId,
      cause: "chat_message", correlationId: "dispatch", status: "accepted" }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: identity!.id, responsibleUserId: fixture.userId })
      .where(eq(heartbeatRuns.id, fixture.runId));
    const [review] = await db.insert(chatGitHubReviews).values({ companyId: fixture.companyId,
      endpointId: fixture.endpointId, issueId: fixture.issueId, runId: fixture.runId,
      repositoryId: "1", repository: "paperclip/test-repository", pullNumber: 1, headSha: "a".repeat(40),
      deliveryId: fixture.deliveryId, configurationRevision: 1, policySnapshot: defaultGitHubReviewPolicy(),
      event: { event: "opened", deliveryId: fixture.deliveryId, repositoryId: "1", repository: "paperclip/test-repository",
        pullNumber: 1, title: "Review", body: "", baseSha: "b".repeat(40), headSha: "a".repeat(40),
        baseBranch: "master", author: { id: "1", login: "author", isBot: false }, sender: { id: "1", login: "author" }, draft: false, labels: [] },
      state: "completed", assessment: { complete: true, score: 3, reviewedCommit: "a".repeat(40),
        summary: "Quantity is ignored", rationale: "Review complete", findings: [],
        coverage: { reviewedPaths: [], omittedPaths: [], limitations: [] } }, checkId: "123" }).returning();
    await db.insert(chatActions).values({ companyId: fixture.companyId, endpointId: fixture.endpointId,
      kind: "github_review_publication", status: "processed", payload: { operation: "assessment", reviewId: review!.id },
      providerActionId: `github_publication:${fixture.issueId}:assessment:${createHash("sha256").update(JSON.stringify(review!.id)).digest("hex")}` });
    return { ...fixture, review: review! };
  }

  it.each([false, true])("binds a low-score Retry wait to its accepted newer source after a predecessor failed before identity: %s", async acceptedSource => {
    const objective = "Review the current head. A lower score stays In review with a passive response wake; only a merged PR or 5/5 with passing checks is Done.";
    const fixture = await seedPublishedReviewCompletionTurn({ objective,
      criteria: [{ id: "response", requirement: objective }] });
    await db.update(chatGitHubReviews).set({ policySnapshot: { ...fixture.review.policySnapshot, ratingThreshold: 5 },
      assessment: { ...fixture.review.assessment!, score: 2 } }).where(eq(chatGitHubReviews.id, fixture.review.id));
    const previousRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: previousRunId, companyId: fixture.companyId, agentId: fixture.agentId,
      issueId: fixture.issueId, status: "failed", errorCode: "chat_failed_run_retry_not_authorized",
      finishedAt: new Date(), contextSnapshot: { issueId: fixture.issueId, source: "chat:github" } });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    await db.update(heartbeatRuns).set({ activeIdentityContextId: null, retryOfRunId: previousRunId,
      contextSnapshot: { ...run!.contextSnapshot, retryOfRunId: previousRunId, wakeReason: "retry_failed_run" } })
      .where(eq(heartbeatRuns.id, fixture.runId));
    await db.delete(runIdentityContexts).where(eq(runIdentityContexts.id, run!.activeIdentityContextId!));
    await initializeRunIdentity(db, { companyId: fixture.companyId, issueId: fixture.issueId,
      runId: fixture.runId, responsibleUserId: fixture.userId, parentRunId: previousRunId,
      messageIds: acceptedSource ? [fixture.commentId] : [], cause: "retry_failed_run" });
    const authority = new PaperclipRunnerToolAuthority(db, fixture);
    const read = () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
    const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
    const report = { ...fixture.result, continuation: undefined, completionClaim: {
      ...fixture.result.completionClaim, objectiveSatisfied: false,
      criteria: [{ criterionId: "response", status: "unknown" as const, evidenceRefs: [] }],
      remainingWork: [{ description: "Author must fix the quantity defect before this review can reach the passing score.", blocksCompletion: true }],
    } };
    if (!acceptedSource) {
      await expect(resolveCompletionContinuation(report, fixture.runId, read)).rejects.toThrow("no eligible saved monitor");
      expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0].status).not.toBe("done");
      return;
    }
    const resolved = await resolveCompletionContinuation(report, fixture.runId, read) as PrpStructuredRunResult;
    expect(resolved).toMatchObject({ reportedWorkDisposition: "yielded", continuation: { kind: "response_wake" } });
    await expect(nativeCompletionFeedback(db, fixture.runId, resolved)).resolves.toContain("accepted");
    await fixture.port.completeRun({ result: resolved, terminal: fixture.terminal, callerResultId: `retry-wait-${fixture.runId}` });
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status: "in_review" });
    expect((await db.select().from(statusDecisions).where(eq(statusDecisions.runId, fixture.runId)))[0])
      .toMatchObject({ reasonCode: "external_chat_response_waiting", toStatus: "in_review", decisionJson: { effects: [] } });
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
    expect(await db.select().from(chatActions).where(and(eq(chatActions.companyId, fixture.companyId),
      eq(chatActions.kind, "github_review_publication")))).toHaveLength(1);
  });

  async function seedInheritedReviewCompletionTurn(resume: boolean) {
    const fixture = await seedPublishedReviewCompletionTurn();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    const predecessorId = randomUUID();
    await db.insert(heartbeatRuns).values({ ...run!, id: predecessorId, activeIdentityContextId: null,
      status: "succeeded", finishedAt: new Date() });
    await db.update(chatGitHubReviews).set({ runId: predecessorId }).where(eq(chatGitHubReviews.id, fixture.review.id));
    if (resume) {
      const [origin] = await db.insert(runIdentityContexts).values({ companyId: fixture.companyId,
        runId: predecessorId, revision: 1, messageId: fixture.commentId, responsibleUserId: fixture.userId,
        cause: "chat_message", correlationId: "dispatch", status: "accepted" }).returning();
      await db.update(runIdentityContexts).set({ messageId: null, parentContextId: origin!.id,
        cause: "issue_tree_resumed" }).where(eq(runIdentityContexts.id, run!.activeIdentityContextId!));
      await db.update(heartbeatRuns).set({ contextSnapshot: { source: "issue.tree_resume", wakeReason: "issue_tree_resumed",
        issueId: fixture.issueId, paperclipHarnessCheckedOut: true,
        paperclipWake: { checkedOutByHarness: true, issue: { id: fixture.issueId }, commentIds: [] } },
      }).where(eq(heartbeatRuns.id, fixture.runId));
    }
    return { ...fixture, predecessorId };
  }

  it.each([undefined, null, "malformed-first"] as const)("derives an omitted inherited GitHub review wait after normal tree resume: %s", async absent => {
    const fixture = await seedInheritedReviewCompletionTurn(true);
    const authority = new PaperclipRunnerToolAuthority(db, fixture);
    const read = () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
    const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
    const report = { ...fixture.result, continuation: absent === "malformed-first" ? "response_wake" : absent };
    if (absent === "malformed-first") {
      expect(await resolveCompletionContinuation(report, fixture.runId, read)).toEqual(report);
      expect(validatePrpStructuredRunResult(report).ok).toBe(false);
      delete report.continuation;
    }
    const resolved = await resolveCompletionContinuation(report, fixture.runId, read) as PrpStructuredRunResult;
    expect(resolved).toMatchObject({ reportedWorkDisposition: "yielded", continuation: { kind: "response_wake" } });
    await expect(nativeCompletionFeedback(db, fixture.runId, resolved)).resolves.toContain("accepted");
    await fixture.port.completeRun({ result: resolved, terminal: fixture.terminal, callerResultId: `wait-result-${fixture.runId}` });
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status: "in_review" });
    expect((await db.select().from(statusDecisions).where(eq(statusDecisions.runId, fixture.runId)))[0])
      .toMatchObject({ reasonCode: "external_chat_response_waiting", decisionJson: { effects: [] } });
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
    expect(await db.select().from(chatActions).where(and(eq(chatActions.companyId, fixture.companyId),
      eq(chatActions.kind, "github_review_publication")))).toHaveLength(1);
  });

  async function seedCurrentAuthorReply(fixture: Awaited<ReturnType<typeof seedInheritedReviewCompletionTurn>>) {
    const [reply] = await db.insert(chatActions).values({ companyId: fixture.companyId,
      endpointId: fixture.endpointId, conversationId: fixture.conversationId, deliveryId: fixture.deliveryId,
      kind: "github_review_publication", status: "processed", providerActionId: `github_publication:${fixture.issueId}:comment:${randomUUID()}`,
      payload: { operation: "comment", session: { companyId: fixture.companyId, issueId: fixture.issueId,
        runId: fixture.runId, agentId: fixture.agentId }, body: "Quantity is ignored by the current total calculation." },
      result: { id: "123", url: "https://github.com/paperclip/test-repository/pull/1#issuecomment-123" },
    }).returning();
    return reply!;
  }

  it.each([undefined, null] as const)("derives an omitted inherited review wait only after this author reply is delivered: %s", async continuation => {
    const fixture = await seedInheritedReviewCompletionTurn(false);
    await seedCurrentAuthorReply(fixture);
    const authority = new PaperclipRunnerToolAuthority(db, fixture);
    const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
    const resolved = await resolveCompletionContinuation({ ...fixture.result, continuation }, fixture.runId,
      () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} })) as PrpStructuredRunResult;
    expect(resolved).toMatchObject({ continuation: { kind: "response_wake" } });
    await expect(nativeCompletionFeedback(db, fixture.runId, resolved)).resolves.toContain("accepted");
    await fixture.port.completeRun({ result: resolved, terminal: fixture.terminal, callerResultId: `wait-result-${fixture.runId}` });
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status: "in_review" });
    expect((await db.select().from(statusDecisions).where(eq(statusDecisions.runId, fixture.runId)))[0])
      .toMatchObject({ reasonCode: "external_chat_response_waiting", decisionJson: { effects: [] } });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
  });

  it.each(["missing_parent", "wrong_cause", "principal_revoked", "new_head", "pending_publication"] as const)(
    "does not derive an inherited tree resume wait after %s", async gate => {
      const fixture = await seedInheritedReviewCompletionTurn(true);
      if (gate === "missing_parent" || gate === "wrong_cause") await db.update(runIdentityContexts)
        .set(gate === "missing_parent" ? { parentContextId: null } : { cause: "chat_message" })
        .where(eq(runIdentityContexts.runId, fixture.runId));
      if (gate === "principal_revoked") await db.update(companyMemberships).set({ status: "suspended" })
        .where(eq(companyMemberships.companyId, fixture.companyId));
      if (gate === "new_head") await db.insert(chatGitHubReviews).values({ ...fixture.review, id: randomUUID(),
        runId: null, deliveryId: randomUUID(), headSha: "c".repeat(40), state: "queued", assessment: null,
        createdAt: new Date(Date.now() + 1000) });
      if (gate === "pending_publication") await db.update(chatActions).set({ status: "received" })
        .where(eq(chatActions.companyId, fixture.companyId));
      const context = new PaperclipRunnerToolAuthority(db, fixture)
        .execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
      if (gate === "principal_revoked") await expect(context).rejects.toThrow("task is no longer available");
      else expect(await context).toMatchObject({ completionContinuation: null });
    });

  it.each(["missing", "pending", "unknown", "mixed_unknown", "mixed_missing_assessment", "other_run", "other_source", "ack_only", "partial_assessment", "new_head", "revoked"] as const)(
    "does not derive an inherited author reply wait after %s", async gate => {
      const fixture = await seedInheritedReviewCompletionTurn(false);
      const reply = await seedCurrentAuthorReply(fixture);
      if (gate === "missing") await db.delete(chatActions).where(eq(chatActions.id, reply.id));
      if (gate === "pending" || gate === "unknown") await db.update(chatActions)
        .set({ status: gate === "pending" ? "received" : "failed", result: { deliveryUnknown: true } })
        .where(eq(chatActions.id, reply.id));
      if (gate === "mixed_unknown") await db.insert(chatActions).values({ ...reply, id: randomUUID(),
        providerActionId: `github_publication:${randomUUID()}`, status: "failed", result: { deliveryUnknown: true } });
      if (gate === "mixed_missing_assessment") await db.insert(chatActions).values({ ...reply, id: randomUUID(),
        providerActionId: `github_publication:${randomUUID()}`, payload: { ...reply.payload,
          operation: "assessment", reviewId: fixture.review.id }, result: { published: 1, total: 2 } });
      if (gate === "other_run") await db.update(chatActions).set({ payload: { ...reply.payload,
        session: { companyId: fixture.companyId, issueId: fixture.issueId, runId: fixture.predecessorId, agentId: fixture.agentId } } })
        .where(eq(chatActions.id, reply.id));
      if (gate === "other_source") {
        const [source] = await db.select().from(chatDeliveries).where(eq(chatDeliveries.id, fixture.deliveryId));
        const [other] = await db.insert(chatDeliveries).values({ ...source!, id: randomUUID(), providerEventId: randomUUID(), deduplicationKey: randomUUID() }).returning();
        await db.update(chatActions).set({ deliveryId: other!.id }).where(eq(chatActions.id, reply.id));
      }
      if (gate === "partial_assessment") {
        const [partial] = await db.insert(chatGitHubReviews).values({ ...fixture.review, id: randomUUID(),
          runId: fixture.runId, deliveryId: randomUUID(), createdAt: new Date(Date.now() - 86_400_000), publicationReceipts: {
            partial: { id: "123", url: "https://github.com/paperclip/test-repository/pull/1#issuecomment-123", digest: "partial" },
          } }).returning();
        await db.update(chatActions).set({ status: "failed", payload: { ...reply.payload,
          operation: "assessment", reviewId: partial!.id }, result: { code: "publication_failed" } })
          .where(eq(chatActions.id, reply.id));
      }
      if (gate === "ack_only") await db.update(chatActions).set({ kind: "github_response_comment" })
        .where(eq(chatActions.id, reply.id));
      if (gate === "new_head") await db.insert(chatGitHubReviews).values({ ...fixture.review, id: randomUUID(),
        runId: null, deliveryId: randomUUID(), headSha: "c".repeat(40), state: "queued", assessment: null,
        createdAt: new Date(Date.now() + 1000) });
      if (gate === "revoked") await db.update(toolConnections).set({ enabled: false })
        .where(eq(toolConnections.companyId, fixture.companyId));
      const context = await new PaperclipRunnerToolAuthority(db, fixture)
        .execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
      expect(context).toMatchObject({ completionContinuation: null });
    });

  it.each(["current", "resume", "reply"] as const)("projects only bound authority while deriving a published GitHub completion wait: %s", async turn => {
    const fixture = turn === "current" ? await seedPublishedReviewCompletionTurn() : await seedInheritedReviewCompletionTurn(turn === "resume");
    const reply = turn === "reply" ? await seedCurrentAuthorReply(fixture as Awaited<ReturnType<typeof seedInheritedReviewCompletionTurn>>) : null;
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
    const payload = "unused-saved-review-rendering".repeat(32768);
    await db.update(heartbeatRuns).set({ runnerProfileJson: { retained: payload }, stdoutExcerpt: payload, stderrExcerpt: payload,
      contextSnapshot: { ...run.contextSnapshot, executionContinuation: { savedInput: payload },
        paperclipTaskMarkdown: payload, paperclipWake: { ...(run.contextSnapshot!.paperclipWake as object), retainedPayload: payload } },
    }).where(eq(heartbeatRuns.id, fixture.runId));
    if (reply) await db.update(chatActions).set({ result: { ...reply.result, savedProviderOutput: payload } }).where(eq(chatActions.id, reply.id));
    const observed = createDb(temporary?.connectionString ?? externalTestDatabaseUrl!);
    const events: Array<Record<string, unknown>> = [], now = Date.now();
    const capture = createFullDatabaseResponseCapture({ start: now - 100, end: now + 59_000 }, event => events.push(event));
    installDatabaseResponseCapture(observed, { heartbeatRuns, chatActions }, capture);
    try {
      const context = await new PaperclipRunnerToolAuthority(observed, fixture)
        .execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
      expect(context).toMatchObject({ completionContinuation: { kind: "response_wake" } });
      capture.flush();
      const reads = events.filter(event => event.table === "heartbeat_runs" && event.operation === "select");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.reduce((bytes, event) => bytes + Number(event.responseValueBytes), 0)).toBeLessThan(16 * 1024);
      const actionReads = events.filter(event => event.table === "chat_actions" && event.operation === "select");
      expect(actionReads.reduce((bytes, event) => bytes + Number(event.responseValueBytes), 0)).toBeLessThan(16 * 1024);
      expect(JSON.stringify(context)).not.toContain(payload);
    } finally { capture.flush(); await observed.$client.end(); }
  });

  it.each([undefined, null, "malformed-first"] as const)("derives an omitted published GitHub review wait through current task context: %s", async absent => {
    const fixture = await seedPublishedReviewCompletionTurn();
    const authority = new PaperclipRunnerToolAuthority(db, fixture);
    const read = () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
    const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
    const report = { ...fixture.result, continuation: absent === "malformed-first" ? "response_wake" : absent };
    if (absent === "malformed-first") {
      // Explicit malformed input remains invalid; the next omitted report can
      // recover from authoritative state without changing its disposition.
      expect(await resolveCompletionContinuation(report, fixture.runId, read)).toEqual(report);
      expect(validatePrpStructuredRunResult(report).ok).toBe(false);
      delete report.continuation;
    }
    const resolved = await resolveCompletionContinuation(report, fixture.runId, read) as PrpStructuredRunResult;
    expect(resolved).toMatchObject({ reportedWorkDisposition: "yielded", continuation: { kind: "response_wake" } });
    await expect(nativeCompletionFeedback(db, fixture.runId, resolved)).resolves.toContain("accepted");
    await fixture.port.completeRun({ result: resolved, terminal: fixture.terminal, callerResultId: `wait-result-${fixture.runId}` });
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status: "in_review" });
    expect((await db.select().from(statusDecisions).where(eq(statusDecisions.runId, fixture.runId)))[0])
      .toMatchObject({ reasonCode: "external_chat_response_waiting", decisionJson: { effects: [] } });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
  });

  it.each(["missing_publication", "pending_publication", "unknown_publication", "new_head", "other_run", "review_mismatch", "principal_revoked", "connection_revoked", "endpoint_revoked", "ownership_changed"] as const)(
    "does not derive a published GitHub completion wait after %s", async gate => {
      const fixture = await seedPublishedReviewCompletionTurn();
      if (gate === "missing_publication") await db.delete(chatActions).where(eq(chatActions.companyId, fixture.companyId));
      if (gate === "pending_publication" || gate === "unknown_publication") await db.update(chatActions)
        .set({ status: gate === "pending_publication" ? "received" : "failed", result: { deliveryUnknown: true } })
        .where(eq(chatActions.companyId, fixture.companyId));
      if (gate === "new_head") await db.insert(chatGitHubReviews).values({ ...fixture.review, id: randomUUID(),
        runId: null, deliveryId: randomUUID(), headSha: "c".repeat(40), state: "queued", assessment: null,
        createdAt: new Date(Date.now() + 1000) });
      if (gate === "other_run") {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId));
        const previousId = randomUUID();
        await db.insert(heartbeatRuns).values({ ...run!, id: previousId, activeIdentityContextId: null,
          status: "succeeded", finishedAt: new Date() });
        await db.update(chatGitHubReviews).set({ runId: previousId }).where(eq(chatGitHubReviews.id, fixture.review.id));
      }
      if (gate === "review_mismatch") await db.update(chatGitHubReviews).set({ assessment: {
        ...fixture.review.assessment!, reviewedCommit: "f".repeat(40),
      } }).where(eq(chatGitHubReviews.id, fixture.review.id));
      if (gate === "principal_revoked") await db.update(companyMemberships).set({ status: "suspended" })
        .where(eq(companyMemberships.companyId, fixture.companyId));
      if (gate === "connection_revoked") await db.update(toolConnections).set({ enabled: false })
        .where(eq(toolConnections.companyId, fixture.companyId));
      if (gate === "endpoint_revoked") await db.update(chatEndpoints).set({ status: "revoked" })
        .where(eq(chatEndpoints.id, fixture.endpointId));
      if (gate === "ownership_changed") await db.update(issues).set({ executionRunId: null })
        .where(eq(issues.id, fixture.issueId));
      const authority = new PaperclipRunnerToolAuthority(db, fixture);
      const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
      await expect(resolveCompletionContinuation({ ...fixture.result, continuation: undefined }, fixture.runId,
        () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} }))).rejects.toThrow();
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
    },
  );

  it("serializes an actual connection disable against the final status committer proof", async () => {
    const fixture = await seedPublishedReviewCompletionTurn();
    const authority = new PaperclipRunnerToolAuthority(db, fixture);
    const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
    const result = await resolveCompletionContinuation({ ...fixture.result, continuation: null }, fixture.runId,
      () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} })) as PrpStructuredRunResult;
    await nativeCompletionFeedback(db, fixture.runId, result);
    await fixture.port.completeRun({ result, terminal: fixture.terminal, callerResultId: `wait-result-${fixture.runId}` });
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.companyId, fixture.companyId));
    const applicationName = `review-wait-race-${fixture.runId}`;
    const writerDb = createDb(externalTestDatabaseUrl ?? temporary!.connectionString, { applicationName });
    let writer: Promise<unknown> | undefined;
    let writerFinished = false, serialized = false;
    const readProof = publishedReviewAuthority.readInheritedGitHubReviewWait;
    const readForCommit = chatWaitAuthority.readPublishedGitHubReviewCompletionContinuationInTransaction;
    const commitGuard = vi.spyOn(chatWaitAuthority, "readPublishedGitHubReviewCompletionContinuationInTransaction")
      .mockImplementationOnce(async (...args) => {
        const [committer] = await args[0].execute(sql`select pg_backend_pid() as pid`);
        const proofGuard = vi.spyOn(publishedReviewAuthority, "readInheritedGitHubReviewWait")
          .mockImplementationOnce(async (...proofArgs) => {
            const proof = await readProof(...proofArgs);
            // This is the same maintained writer used by PATCH tool-connections.
            // It does not borrow the task's issue lock to disable a chat connection.
            writer = toolAccessService(writerDb).updateConnection(connection!.id, { enabled: false })
              .finally(() => { writerFinished = true; });
            await vi.waitFor(async () => {
              const waiting = await db.execute(sql`select query from pg_stat_activity
                where application_name = ${applicationName} and wait_event_type = 'Lock'`);
              expect(writerFinished || waiting.length > 0).toBe(true);
              // The writer locks the connection before it updates it, so either statement may wait.
              if (waiting.length) expect(String(waiting[0]!.query)).toMatch(/update "tool_connections"|from "tool_connections" .*for update/s);
              serialized = !writerFinished && waiting.length > 0;
              if (serialized) {
                const blockers = await db.execute(sql`select pg_blocking_pids(pid) as blockers from pg_stat_activity where application_name = ${applicationName} and wait_event_type = 'Lock'`);
                expect(blockers[0]!.blockers).toContain(Number(committer!.pid));
              }
            });
            return proof;
          });
        try { return await readForCommit(...args); }
        finally { proofGuard.mockRestore(); }
      });
    try {
      await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
      await writer;
      expect(serialized).toBe(true);
      expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status: "in_review" });
      expect((await db.select().from(toolConnections).where(eq(toolConnections.id, connection!.id)))[0]).toMatchObject({ enabled: false });
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
    } finally { commitGuard.mockRestore(); await Promise.allSettled(writer ? [writer] : []); await writerDb.$client.end({ timeout: 1 }); }
  });

  it.each((["current", "resume", "reply"] as const).flatMap(turn =>
    (["before_feedback", "before_finalization", "during_commit"] as const).map(phase => ({ turn, phase }))))(
    "rechecks a projected GitHub completion wait $turn $phase", async ({ turn, phase }) => {
      const fixture = turn === "current" ? await seedPublishedReviewCompletionTurn() : await seedInheritedReviewCompletionTurn(turn === "resume");
      const reply = turn === "reply" ? await seedCurrentAuthorReply(fixture as Awaited<ReturnType<typeof seedInheritedReviewCompletionTurn>>) : null;
      const authority = new PaperclipRunnerToolAuthority(db, fixture);
      const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
      const result = await resolveCompletionContinuation({ ...fixture.result, continuation: null }, fixture.runId,
        () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} })) as PrpStructuredRunResult;
      const revoke = () => reply
        ? db.update(chatActions).set({ status: "failed", result: { deliveryUnknown: true } }).where(eq(chatActions.id, reply.id))
        : turn === "resume" ? db.update(chatActions).set({ status: "received" }).where(eq(chatActions.companyId, fixture.companyId))
        : db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.companyId, fixture.companyId));
      if (phase === "before_feedback") {
        await revoke();
        await expect(nativeCompletionFeedback(db, fixture.runId, result)).rejects.toThrow("no longer authorized");
        return;
      }
      await nativeCompletionFeedback(db, fixture.runId, result);
      await fixture.port.completeRun({ result, terminal: fixture.terminal, callerResultId: `wait-result-${fixture.runId}` });
      let guard: ReturnType<typeof vi.spyOn> | undefined;
      if (phase === "before_finalization") await revoke();
      if (phase === "during_commit") {
        const read = chatWaitAuthority.readPublishedGitHubReviewCompletionContinuationInTransaction;
        guard = vi.spyOn(chatWaitAuthority, "readPublishedGitHubReviewCompletionContinuationInTransaction")
          .mockImplementation(async (...args) => {
            if (reply) await args[0].update(chatActions).set({ status: "failed", result: { deliveryUnknown: true } }).where(eq(chatActions.id, reply.id));
            else if (turn === "resume") await args[0].update(chatActions).set({ status: "received" }).where(eq(chatActions.companyId, fixture.companyId));
            else await args[0].update(toolConnections).set({ enabled: false }).where(eq(toolConnections.companyId, fixture.companyId));
            return read(...args);
          });
      }
      try {
        const finalized = await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
        expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status: "in_progress" });
        const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.runId, fixture.runId));
        if (phase === "during_commit") {
          expect(finalized).toMatchObject({ phase: "retryable_failure" });
          expect(decisions).toHaveLength(0);
        } else expect(decisions.at(-1)).toMatchObject({ reasonCode: "external_chat_response_wait_authorization_lost" });
        expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, fixture.companyId))).toHaveLength(0);
      } finally { guard?.mockRestore(); }
    },
  );

  it("admits a real repository-access request to Mine until it is resolved", async () => {
    const fixture = await seedWaitTurn("github", [{ kind: "approval", ownerClass: "human", summary: "Grant repository access so I can read the diff." }], {
      reportedWorkDisposition: "needs_review", continuation: undefined,
    });
    await db.update(issues).set({ responsibleUserId: fixture.userId }).where(eq(issues.id, fixture.issueId));
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    expect((await issueService(db).list(fixture.companyId, { touchedByUserId: fixture.userId })).map(issue => issue.id)).toContain(fixture.issueId);
    const [request] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, fixture.issueId));
    expect(request).toMatchObject({ status: "pending", addresseeUserId: fixture.userId });
    await issueThreadInteractionService(db).withdrawInteraction(
      { id: fixture.issueId, companyId: fixture.companyId }, request!.id,
      { reason: "Repository access restored." }, { userId: fixture.userId },
    );
    expect(await issueService(db).list(fixture.companyId, { touchedByUserId: fixture.userId })).toEqual([]);
  });

  it("does not schedule a fallback run when current chat permission is revoked", async () => {
    const fixture = await seedWaitTurn();
    await db
      .update(companyMemberships)
      .set({ status: "suspended", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    await finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });

    await expect(
      db
        .select()
        .from(statusDecisions)
        .where(eq(statusDecisions.issueId, fixture.issueId)),
    ).resolves.toEqual([
      expect.objectContaining({
        reasonCode: "external_chat_response_wait_authorization_lost",
        decisionJson: expect.objectContaining({ effects: [] }),
      }),
    ]);
    await expect(
      db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, fixture.companyId),
            eq(agentWakeupRequests.agentId, fixture.agentId),
          ),
        ),
    ).resolves.toEqual([]);
  });

  it.each([
    ["run settled", { run: true, release: false }],
    ["execution released", { run: false, release: true }],
    ["run settled and execution released", { run: true, release: true }],
  ] as const)("keeps the response wait when a contended finalization is retried after the %s", async (_label, settle) => {
    const fixture = await seedWaitTurn();
    let releaseEndpoint!: () => void;
    let endpointLocked!: () => void;
    const endpointRelease = new Promise<void>((resolve) => { releaseEndpoint = resolve; });
    const endpointLockObserved = new Promise<void>((resolve) => { endpointLocked = resolve; });
    const endpointHolder = db.transaction(async (tx) => {
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints)
        .where(eq(chatEndpoints.id, fixture.endpointId)).for("update");
      endpointLocked();
      await endpointRelease;
    });
    await endpointLockObserved;
    try {
      // The live heartbeat finalizes without projecting the run status.
      await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded" });
    } finally {
      releaseEndpoint();
    }
    await endpointHolder;
    await expect(db.select({ phase: nativeRunFinalizations.phase, failureCode: nativeRunFinalizations.failureCode })
      .from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, fixture.runId)))
      .resolves.toEqual([{ phase: "retryable_failure", failureCode: "status_cas_exhausted" }]);
    // The heartbeat then settles its run and releases the task execution
    // before the scheduled finalization retry applies the saved result.
    if (settle.run) await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, fixture.runId));
    if (settle.release) await db.update(issues).set({ executionRunId: null, executionLockedAt: null })
      .where(eq(issues.id, fixture.issueId));
    await db.update(nativeRunFinalizations).set({ nextAttemptAt: new Date(0) })
      .where(eq(nativeRunFinalizations.runId, fixture.runId));

    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });

    await expect(db.select({ reasonCode: statusDecisions.reasonCode }).from(statusDecisions)
      .where(eq(statusDecisions.issueId, fixture.issueId))).resolves.toEqual([
      { reasonCode: "external_chat_response_waiting" },
    ]);
  });

  it.each([
    ["still allowed", true, 1],
    ["revoked", false, 0],
  ] as const)("continues a settled task whose response wait was lost while chat access is %s", async (_label, restoreAccess, wakes) => {
    // Tasks that settled before the retry fix keep the lost decision. Losing
    // access to the conversation still parks the task without a new run.
    const fixture = await seedWaitTurn();
    await db.update(companyMemberships).set({ status: "suspended", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    await expect(db.select({ reasonCode: statusDecisions.reasonCode }).from(statusDecisions)
      .where(eq(statusDecisions.issueId, fixture.issueId))).resolves.toEqual([
      { reasonCode: "external_chat_response_wait_authorization_lost" },
    ]);
    await db.update(issues).set({ executionRunId: null, executionLockedAt: null, checkoutRunId: null })
      .where(eq(issues.id, fixture.issueId));
    if (restoreAccess) await db.update(companyMemberships).set({ status: "active", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    const enqueueWakeup = vi.fn(async (agentId: string, wake: { contextSnapshot?: Record<string, unknown> }) =>
      db.insert(heartbeatRuns).values({ companyId: fixture.companyId, agentId, invocationSource: "automation",
        status: "queued", contextSnapshot: wake.contextSnapshot ?? {} }).returning().then(rows => rows[0]!));
    const recovery = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });

    for (let sweep = 0; sweep < 2; sweep += 1) {
      await recovery.reconcileStrandedAssignedIssues({ companyId: fixture.companyId, issueId: fixture.issueId });
    }

    expect(enqueueWakeup).toHaveBeenCalledTimes(wakes);
    if (wakes) expect(enqueueWakeup).toHaveBeenCalledWith(fixture.agentId, expect.objectContaining({
      reason: "issue_continuation_needed",
      payload: expect.objectContaining({ issueId: fixture.issueId, retryOfRunId: fixture.runId }),
    }));
  });

  it.each([
    ["no other owner", "authorized"],
    ["another execution run", "revoked"],
    ["another checkout run", "revoked"],
    ["a terminal finalization", "revoked"],
    ["a committed decision other than a lost wait", "revoked"],
  ] as const)("authorizes a settled run's lost wait only with %s", async (gate, expected) => {
    const fixture = await seedWaitTurn();
    await db.update(companyMemberships).set({ status: "suspended", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    await db.update(companyMemberships).set({ status: "active", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    const [run] = await db.select({ createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    // An older run, so only the named owner check can revoke the wait.
    const [other] = await db.insert(heartbeatRuns).values({ companyId: fixture.companyId, agentId: fixture.agentId,
      invocationSource: "automation", status: "succeeded", finishedAt: new Date(),
      createdAt: new Date(run!.createdAt.getTime() - 60_000), contextSnapshot: {} }).returning();
    await db.update(issues).set({
      executionRunId: gate === "another execution run" ? other!.id : null,
      checkoutRunId: gate === "another checkout run" ? other!.id : null,
    }).where(eq(issues.id, fixture.issueId));
    if (gate === "a terminal finalization") await db.update(nativeRunFinalizations).set({ phase: "terminal_failure" })
      .where(eq(nativeRunFinalizations.runId, fixture.runId));
    if (gate === "a committed decision other than a lost wait") await db.update(statusDecisions)
      .set({ reasonCode: "response_wake_waiting_for_input" }).where(eq(statusDecisions.runId, fixture.runId));

    await expect(chatWaitAuthority.resolveExternalChatResponseWaitAuthorization({ db, binding: {
      companyId: fixture.companyId, issueId: fixture.issueId, runId: fixture.runId, agentId: fixture.agentId,
    } })).resolves.toBe(expected);
  });

  it("queues one continuation for a lost wait when recovery passes overlap through the real queue", async () => {
    const fixture = await seedWaitTurn();
    await db.update(companyMemberships).set({ status: "suspended", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    await db.update(issues).set({ executionRunId: null, executionLockedAt: null, checkoutRunId: null })
      .where(eq(issues.id, fixture.issueId));
    await db.update(companyMemberships).set({ status: "active", updatedAt: new Date() })
      .where(eq(companyMemberships.principalId, fixture.userId));
    const heartbeat = heartbeatService(db);
    // Both passes read the task before either queues its continuation.
    let arrived = 0;
    let releasePasses!: () => void;
    const bothRead = new Promise<void>((resolve) => { releasePasses = resolve; });
    const enqueueWakeup = vi.fn(async (...args: Parameters<typeof heartbeat.wakeup>) => {
      arrived += 1;
      if (arrived === 2) releasePasses();
      await bothRead;
      return heartbeat.wakeup(...args);
    });
    const passes = [recoveryService(db, { enqueueWakeup: enqueueWakeup as never }),
      recoveryService(db, { enqueueWakeup: enqueueWakeup as never })];

    await Promise.all(passes.map(pass => pass.reconcileStrandedAssignedIssues({
      companyId: fixture.companyId, issueId: fixture.issueId, skipRelatedRecovery: true,
    })));

    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    const continuations = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, fixture.companyId),
      sql`${agentWakeupRequests.payload}->>'retryOfRunId' = ${fixture.runId}`,
      sql`${agentWakeupRequests.status} not in ('skipped', 'failed', 'cancelled')`,
    ));
    expect(continuations).toHaveLength(1);
    // Let the started continuation settle before the database closes.
    await vi.waitFor(async () => expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, fixture.companyId), sql`${heartbeatRuns.status} in ('queued', 'running')`,
    ))).toEqual([]), { timeout: 15_000, interval: 50 });
  });

  it.each([
    ["settled and released", false, "external_chat_response_waiting", "in_review"],
    ["settled and released with a newer queued run", true, "external_chat_response_wait_authorization_lost", "in_progress"],
  ] as const)("re-derives a published review wait when its contended finalization is retried after the run %s", async (_label, newerRun, reasonCode, status) => {
    const fixture = await seedPublishedReviewCompletionTurn();
    const authority = new PaperclipRunnerToolAuthority(db, fixture);
    const read = () => authority.execute({ tool: "get_task_context", callId: randomUUID(), arguments: {} });
    const { resolveCompletionContinuation } = await import(new URL("../../../../packages/paperclip-runner/src/drivers/completion-continuation.ts", import.meta.url).href);
    const resolved = await resolveCompletionContinuation({ ...fixture.result, continuation: undefined }, fixture.runId, read) as PrpStructuredRunResult;
    expect(resolved).toMatchObject({ reportedWorkDisposition: "yielded", continuation: { kind: "response_wake" } });
    await expect(nativeCompletionFeedback(db, fixture.runId, resolved)).resolves.toContain("accepted");
    await fixture.port.completeRun({ result: resolved, terminal: fixture.terminal, callerResultId: `wait-result-${fixture.runId}` });
    let releaseEndpoint!: () => void;
    let endpointLocked!: () => void;
    const endpointRelease = new Promise<void>((resolve) => { releaseEndpoint = resolve; });
    const endpointLockObserved = new Promise<void>((resolve) => { endpointLocked = resolve; });
    const endpointHolder = db.transaction(async (tx) => {
      await tx.select({ id: chatEndpoints.id }).from(chatEndpoints)
        .where(eq(chatEndpoints.id, fixture.endpointId)).for("update");
      endpointLocked();
      await endpointRelease;
    });
    await endpointLockObserved;
    try {
      await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded" });
    } finally {
      releaseEndpoint();
    }
    await endpointHolder;
    await expect(db.select({ phase: nativeRunFinalizations.phase }).from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, fixture.runId))).resolves.toEqual([{ phase: "retryable_failure" }]);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, fixture.runId));
    await db.update(issues).set({ executionRunId: null, executionLockedAt: null, checkoutRunId: null })
      .where(eq(issues.id, fixture.issueId));
    // A queued run of the task owns its next step before it records a decision.
    if (newerRun) await db.insert(heartbeatRuns).values({ companyId: fixture.companyId, agentId: fixture.agentId,
      invocationSource: "automation", status: "queued", contextSnapshot: { issueId: fixture.issueId } });

    await finalizeNativeRun({ db, runId: fixture.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });

    await expect(db.select({ reasonCode: statusDecisions.reasonCode }).from(statusDecisions)
      .where(eq(statusDecisions.runId, fixture.runId))).resolves.toEqual([{ reasonCode }]);
    expect((await db.select().from(issues).where(eq(issues.id, fixture.issueId)))[0]).toMatchObject({ status });
  });

  it("retries a contended endpoint proof without deadlocking or scheduling work", async () => {
    const fixture = await seedWaitTurn();
    let releaseEndpoint!: () => void;
    let endpointLocked!: () => void;
    const endpointRelease = new Promise<void>((resolve) => {
      releaseEndpoint = resolve;
    });
    const endpointLockObserved = new Promise<void>((resolve) => {
      endpointLocked = resolve;
    });
    const endpointHolder = db.transaction(async (tx) => {
      await tx
        .select({ id: chatEndpoints.id })
        .from(chatEndpoints)
        .where(eq(chatEndpoints.id, fixture.endpointId))
        .for("update");
      endpointLocked();
      await endpointRelease;
    });
    await endpointLockObserved;

    const finalization = finalizeNativeRun({
      db,
      runId: fixture.runId,
      workspaceFinalizeStatus: "succeeded",
      projectRunStatus: true,
    });
    let contentionAssertionError: unknown = null;
    try {
      let firstArbitrationUpdatedAt = 0;
      await vi.waitFor(
        async () => {
          const [coordinator] = await db
            .select({
              assessmentId: nativeRunFinalizations.assessmentId,
              phase: nativeRunFinalizations.phase,
              updatedAt: nativeRunFinalizations.updatedAt,
            })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, fixture.runId));
          expect(coordinator).toEqual(
            expect.objectContaining({
              assessmentId: expect.any(String),
              phase: "arbitrating",
            }),
          );
          firstArbitrationUpdatedAt = coordinator!.updatedAt.getTime();
        },
        { timeout: 1_000, interval: 5 },
      );
      await vi.waitFor(
        async () => {
          const [coordinator] = await db
            .select({ updatedAt: nativeRunFinalizations.updatedAt })
            .from(nativeRunFinalizations)
            .where(eq(nativeRunFinalizations.runId, fixture.runId));
          expect(coordinator!.updatedAt.getTime()).toBeGreaterThan(
            firstArbitrationUpdatedAt,
          );
        },
        { timeout: 1_000, interval: 5 },
      );
    } catch (error) {
      contentionAssertionError = error;
    } finally {
      releaseEndpoint();
    }
    await endpointHolder;
    if (contentionAssertionError) throw contentionAssertionError;
    await finalization;

    await expect(
      db
        .select()
        .from(statusDecisions)
        .where(eq(statusDecisions.issueId, fixture.issueId)),
    ).resolves.toEqual([
      expect.objectContaining({
        reasonCode: "external_chat_response_waiting",
        decisionJson: expect.objectContaining({ effects: [] }),
      }),
    ]);
    await expect(
      db
        .select()
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, fixture.companyId),
            eq(agentWakeupRequests.agentId, fixture.agentId),
          ),
        ),
    ).resolves.toEqual([]);
  });
});
