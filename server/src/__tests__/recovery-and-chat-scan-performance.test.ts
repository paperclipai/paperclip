import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatExternalPrincipals,
  chatMessageLinks,
  chatPublications,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  notifyDeferredExecutionEligibility,
} from "../services/deferred-execution-notifications.js";
import {
  LEGACY_RECOVERY_CAUSE,
  settleInterruptedNativeBootstrap,
} from "../services/legacy-execution-recovery.js";
import {
  REHOME_RECOVERY_WAKE,
  deliverPendingRecoveryWakesForKinds,
} from "../services/recovery/legacy-workspace-rehome.js";
import {
  RELEASED_WRITER_RECOVERY_WAKE,
  continueTasksAfterWorkspaceWriterReleased,
} from "../services/recovery/released-writer-escalation.js";
import { REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE } from "../services/remote-workspace-writer-hold.js";
import {
  conversationTurnAnswered,
  pendingNativeGovernance,
} from "../services/native-runtime/native-governance.js";
import { createInboundWakeNotices } from "../services/chat-channels/inbound/wakeup-notices.js";
import { inboundWakePublicationKey } from "../services/chat-inbound-wakeup-publications.js";
import { nextWorkspaceRecoveryAt } from "../services/system-recovery.js";
import { retainedWorkspaceCandidates } from "../services/workspace-recovery.js";
import { heldExecutionsAwaitingFreshContinuation } from "../services/fresh-continuation-fallback.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("recovery-actions and chat scan optimizations", () => {
  let db: Db;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-chat-perf-");
    db = createDb(tempDb.connectionString);
    cleanup = tempDb.cleanup;
  }, 60_000);

  afterAll(async () => {
    await cleanup?.();
  });

  async function seedCompanyAndAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Perf Co ${companyId.slice(0, 8)}`,
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      adapterType: "claude_local",
    });
    return { companyId, agentId };
  }

  it("caches empty preparation-continuation checks in notifyDeferredExecutionEligibility and invalidates via settleInterruptedNativeBootstrap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Historical recovery issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    const [prepRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId,
      invocationSource: "on_demand",
      runtimeMode: "legacy",
      executionStage: "preparing",
      status: "failed",
      errorCode: "process_lost",
      finishedAt: new Date(),
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: { issueId },
    }).returning();
    await db.insert(issueRecoveryActions).values([
      ...Array.from({ length: 120 }, (_, idx) => ({
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "resolved",
        cause: "native_workspace_sync_out_unrecoverable",
        fingerprint: `hist-${idx}`,
        nextAction: "Done",
        evidence: { systemRecovery: { state: "complete" } },
      })),
      {
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "active",
        cause: LEGACY_RECOVERY_CAUSE,
        fingerprint: `legacy-execution:${prepRun.id}`,
        nextAction: "Wait for preparation settlement",
        evidence: {
          runId: prepRun.id,
          systemRecovery: { state: "complete" },
        },
      },
    ]);

    let recoveryCheckCount = 0;
    for (let i = 0; i < 15; i += 1) {
      await db.transaction(async (tx) => {
        const origExecute = tx.execute.bind(tx);
        tx.execute = ((query: Parameters<typeof tx.execute>[0]) => {
          if (JSON.stringify(query).includes("bootstrapPreparationSettledAt")) {
            recoveryCheckCount += 1;
          }
          return origExecute(query);
        }) as typeof tx.execute;
        await notifyDeferredExecutionEligibility(tx, { companyId });
      });
    }
    expect(recoveryCheckCount).toBe(1);

    // Invoke the real production writer without manual cache invalidation;
    // it must invalidate the negative cache so the next check immediately sees the pending row.
    const settled = await settleInterruptedNativeBootstrap(db, {
      run: prepRun,
      providerDispatchStarted: false,
    });
    expect(settled).not.toBeNull();

    await db.transaction(async (tx) => {
      const origExecute = tx.execute.bind(tx);
      tx.execute = ((query: Parameters<typeof tx.execute>[0]) => {
        if (JSON.stringify(query).includes("bootstrapPreparationSettledAt")) {
          recoveryCheckCount += 1;
        }
        return origExecute(query);
      }) as typeof tx.execute;
      await notifyDeferredExecutionEligibility(tx, { companyId });
    });
    expect(recoveryCheckCount).toBe(2);
  });

  it("caches empty pending recovery wakes in deliverPendingRecoveryWakesForKinds and invalidates via continueTasksAfterWorkspaceWriterReleased", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const now = new Date();
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      name: "Task workspace",
      mode: "isolated_workspace",
      strategyType: "project_primary",
      status: "active",
      providerType: "cloud_sandbox",
      metadata: {
        remoteWorkspace: {
          schema: "paperclip.remote-workspace.v1",
          epoch: 2,
          snapshotId: randomUUID(),
          source: { kind: "empty" },
          writerRunId: null,
          dirty: false,
          location: null,
        },
      },
    }).returning();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stranded writer-release issue",
      status: "blocked",
      assigneeAgentId: agentId,
      executionWorkspaceId: workspace.id,
      blockedTransitionAt: now,
    });
    const [failedRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId,
      invocationSource: "on_demand",
      runtimeMode: "legacy",
      status: "failed",
      errorCode: "setup_failed",
      error: REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE,
      finishedAt: now,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: { issueId },
    }).returning();
    await db.insert(issueRecoveryActions).values([
      ...Array.from({ length: 80 }, (_, idx) => ({
        companyId,
        sourceIssueId: issueId,
        kind: "stranded_assigned_issue",
        status: "resolved",
        cause: "stranded_assigned_issue",
        fingerprint: `stranded-${idx}`,
        nextAction: "Resolved",
        evidence: {},
      })),
      {
        companyId,
        sourceIssueId: issueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "board",
        cause: "stranded_assigned_issue",
        fingerprint: `stranded-active-${issueId}`,
        nextAction: "Waiting on released workspace writer",
        evidence: {
          routingPolicy: "board_escalation_no_takeover_v1",
          latestRunErrorCode: "setup_failed",
          latestRunId: failedRun.id,
        },
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const wake = vi.fn(async () => ({ id: randomUUID() }));
    const selectSpy = vi.spyOn(db, "select");
    try {
      for (let i = 0; i < 10; i += 1) {
        await deliverPendingRecoveryWakesForKinds(
          db,
          wake,
          { companyId },
          [REHOME_RECOVERY_WAKE, RELEASED_WRITER_RECOVERY_WAKE],
        );
      }
      expect(selectSpy).toHaveBeenCalledTimes(1);
      expect(wake).not.toHaveBeenCalled();

      // Invoke the real production writer without manual cache invalidation;
      // it must clear the cached empty result so deliverPendingRecoveryWakesForKinds delivers immediately.
      const continued = await continueTasksAfterWorkspaceWriterReleased(db, null, {
        companyId,
        skipPendingWakes: true,
      });
      expect(continued.continued).toEqual([issueId]);

      await deliverPendingRecoveryWakesForKinds(
        db,
        wake,
        { companyId },
        [REHOME_RECOVERY_WAKE, RELEASED_WRITER_RECOVERY_WAKE],
      );
      expect(wake).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("preserves exact semantics for pendingNativeGovernance and conversationTurnAnswered via prepared statements", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const conversationIssueId = randomUUID();
    const taskIssueId = randomUUID();
    const priorRunId = randomUUID();
    const currentRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: priorRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "succeeded",
      },
      {
        id: currentRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "running",
      },
    ]);

    await db.insert(issues).values([
      {
        id: conversationIssueId,
        companyId,
        title: "Conversation",
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: "user-1",
        conversationState: "active",
      },
      {
        id: taskIssueId,
        companyId,
        title: "Regular task",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
    ]);

    // No pending interactions: both return clean defaults.
    expect(
      await pendingNativeGovernance({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
        executionState: null,
      }),
    ).toBeNull();
    expect(
      await conversationTurnAnswered({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
      }),
    ).toBe(true);

    // Prior-turn ordinary question on a conversation issue does NOT gate the current turn,
    // while the same card on a non-conversation task DOES gate.
    const priorConvQuestionId = randomUUID();
    const priorTaskQuestionId = randomUUID();
    await db.insert(issueThreadInteractions).values([
      {
        id: priorConvQuestionId,
        companyId,
        issueId: conversationIssueId,
        sourceRunId: priorRunId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Prior question",
        payload: { version: 1, questions: [] },
        effectiveResolverPolicy: "anyone",
        effectiveResolverPolicySource: "requested",
      },
      {
        id: priorTaskQuestionId,
        companyId,
        issueId: taskIssueId,
        sourceRunId: priorRunId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Prior task question",
        payload: { version: 1, questions: [] },
        effectiveResolverPolicy: "anyone",
        effectiveResolverPolicySource: "requested",
      },
    ]);

    expect(
      await pendingNativeGovernance({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
        executionState: null,
      }),
    ).toBeNull();
    expect(
      await pendingNativeGovernance({
        db,
        companyId,
        issueId: taskIssueId,
        runId: currentRunId,
        executionState: null,
      }),
    ).toEqual({ kind: "interaction", id: priorTaskQuestionId });

    // A connection_intent card created by currentRun does NOT prevent conversationTurnAnswered,
    // though it DOES gate pendingNativeGovernance; a question card created by currentRun blocks both.
    const connectionIntentId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: connectionIntentId,
      companyId,
      issueId: conversationIssueId,
      sourceRunId: currentRunId,
      kind: "connection_intent",
      status: "pending",
      title: "Connect app",
      payload: { version: 1, questions: [] } as never,
      effectiveResolverPolicy: "anyone",
      effectiveResolverPolicySource: "requested",
    });
    expect(
      await conversationTurnAnswered({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
      }),
    ).toBe(true);
    expect(
      await pendingNativeGovernance({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
        executionState: null,
      }),
    ).toEqual({ kind: "interaction", id: connectionIntentId });

    const currentQuestionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: currentQuestionId,
      companyId,
      issueId: conversationIssueId,
      sourceRunId: currentRunId,
      kind: "ask_user_questions",
      status: "pending",
      title: "Current question",
      payload: { version: 1, questions: [] },
      effectiveResolverPolicy: "anyone",
      effectiveResolverPolicySource: "requested",
    });
    expect(
      await conversationTurnAnswered({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
      }),
    ).toBe(false);
    expect(
      await pendingNativeGovernance({
        db,
        companyId,
        issueId: conversationIssueId,
        runId: currentRunId,
        executionState: null,
        ignoredInteractionIds: [connectionIntentId],
      }),
    ).toEqual({ kind: "interaction", id: currentQuestionId });
  });

  it("filters permanently-ineligible inbound wakeups out of noticeCandidateQuery before authorizeInboundWakeup", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const appId = randomUUID();
    const activeConnId = randomUUID();
    const pausedConnId = randomUUID();
    const activeEndpointId = randomUUID();
    const pausedEndpointId = randomUUID();
    const principalId = randomUUID();

    await db.insert(toolApplications).values({
      id: appId,
      companyId,
      name: "Slack Test",
      type: "mcp_http",
    });
    await db.insert(toolConnections).values([
      {
        id: activeConnId,
        companyId,
        applicationId: appId,
        uid: `uid-${activeConnId.slice(0, 8)}`,
        name: "Slack Active Conn",
        transport: "rest_api",
      },
      {
        id: pausedConnId,
        companyId,
        applicationId: appId,
        uid: `uid-${pausedConnId.slice(0, 8)}`,
        name: "Slack Paused Conn",
        transport: "rest_api",
      },
    ]);
    await db.insert(chatEndpoints).values([
      {
        id: activeEndpointId,
        companyId,
        connectionId: activeConnId,
        provider: "slack",
        publicId: `pub-active-${activeEndpointId.slice(0, 8)}`,
        assignedAgentId: agentId,
        status: "active",
      },
      {
        id: pausedEndpointId,
        companyId,
        connectionId: pausedConnId,
        provider: "slack",
        publicId: `pub-paused-${pausedEndpointId.slice(0, 8)}`,
        assignedAgentId: agentId,
        status: "paused",
      },
    ]);
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "T12345",
      externalId: "U12345",
      displayName: "Alice",
    });

    async function seedInboundWake(opts: {
      issueStatus: string;
      endpointId: string;
      withVisibleQueuedNotice?: boolean;
    }) {
      const issueId = randomUUID();
      const conversationId = randomUUID();
      const deliveryId = randomUUID();
      const commentId = randomUUID();
      const actionId = randomUUID();

      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Task ${opts.issueStatus}`,
        status: opts.issueStatus,
        assigneeAgentId: agentId,
      });
      await db.insert(chatConversations).values({
        id: conversationId,
        companyId,
        endpointId: opts.endpointId,
        externalConversationId: `C-${conversationId.slice(0, 8)}`,
        externalThreadId: `thread-${conversationId.slice(0, 8)}`,
        externalLabel: "#general",
        issueId,
        state: "active",
        sessionGeneration: 1,
      });
      await db.insert(chatDeliveries).values({
        id: deliveryId,
        companyId,
        endpointId: opts.endpointId,
        conversationId,
        principalId,
        providerEventId: `evt-${deliveryId.slice(0, 8)}`,
        deduplicationKey: `dedup-${deliveryId.slice(0, 8)}`,
        eventKind: "message",
        state: "processed",
        normalizedEvent: {},
      });
      await db.insert(issueComments).values({
        id: commentId,
        companyId,
        issueId,
        authorType: "user",
        authorUserId: "user-1",
        body: "hello",
      });
      await db.insert(chatActions).values({
        id: actionId,
        companyId,
        endpointId: opts.endpointId,
        deliveryId,
        conversationId,
        principalId,
        kind: "inbound_wakeup",
        providerActionId: `inbound_wakeup:${deliveryId}`,
        status: "processed",
        payload: {
          version: 1,
          issueId,
          agentId,
          commentId,
          sessionGeneration: 1,
          requestedByActorType: "user",
          requestedByActorId: "user-1",
        },
      });
      await db.insert(agentWakeupRequests).values({
        id: actionId,
        companyId,
        agentId,
        source: "on_demand",
        status: opts.withVisibleQueuedNotice ? "cancelled" : "deferred_issue_execution",
        payload: { issueId },
      });

      if (opts.withVisibleQueuedNotice) {
        const pubId = randomUUID();
        const queuedKey = inboundWakePublicationKey(actionId, "queued", opts.endpointId, conversationId);
        await db.insert(chatPublications).values({
          id: pubId,
          companyId,
          endpointId: opts.endpointId,
          conversationId,
          issueId,
          commentId,
          idempotencyKey: queuedKey,
          state: "published",
          providerMessageId: `msg-${pubId.slice(0, 8)}`,
          payload: { text: "Queued" },
        });
        await db.insert(chatMessageLinks).values({
          companyId,
          endpointId: opts.endpointId,
          conversationId,
          publicationId: pubId,
          providerMessageId: `msg-${pubId.slice(0, 8)}`,
          direction: "outbound",
          commentId: null,
        });
      }

      return { issueId, actionId };
    }

    const doneNoNotice = await seedInboundWake({ issueStatus: "done", endpointId: activeEndpointId });
    const pausedEp = await seedInboundWake({ issueStatus: "in_progress", endpointId: pausedEndpointId });
    const eligible = await seedInboundWake({ issueStatus: "in_progress", endpointId: activeEndpointId });
    const doneWithVisibleNotice = await seedInboundWake({
      issueStatus: "done",
      endpointId: activeEndpointId,
      withVisibleQueuedNotice: true,
    });

    const authorizeInboundWakeup = vi.fn(async () => {
      throw new Error("should not be called during scope discovery");
    });
    const notices = createInboundWakeNotices(db, {
      authorizeInboundWakeup: authorizeInboundWakeup as never,
      enqueueFailedChatRetryPublications: async () => 0,
      authorizeRetainedChatSourcePublication: async () => false,
      isExternalActionAuthorizationChange: () => false,
      isShuttingDown: () => false,
    });

    const scopes = await notices.loadInboundWakeNoticeScopes({ companyId });
    const issueIds = new Set(scopes.map((s) => s.issueId));

    expect(issueIds.has(doneNoNotice.issueId)).toBe(false);
    expect(issueIds.has(pausedEp.issueId)).toBe(false);
    expect(issueIds.has(eligible.issueId)).toBe(true);
    expect(issueIds.has(doneWithVisibleNotice.issueId)).toBe(true);
    expect(authorizeInboundWakeup).not.toHaveBeenCalled();
  });

  async function captureAndExplain(fn: () => Promise<unknown>) {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const session = (db as unknown as {
      session: { prepareQuery: (query: { sql: string; params: unknown[] }, ...rest: unknown[]) => unknown };
    }).session;
    const origPrepare = session.prepareQuery.bind(session);
    session.prepareQuery = (query, ...rest) => {
      captured.push({ sql: query.sql, params: query.params });
      return origPrepare(query, ...rest);
    };
    try {
      await fn();
    } finally {
      session.prepareQuery = origPrepare;
    }
    const client = (db as unknown as {
      $client: {
        begin: <T>(
          cb: (tx: { unsafe: (q: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>> }) => Promise<T>,
        ) => Promise<T>;
      };
    }).$client;
    const plans: string[] = [];
    await client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = 'force_generic_plan'");
      for (const item of captured) {
        const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${item.sql}`, item.params);
        plans.push(rows.map((r) => String(r["QUERY PLAN"])).join("\n"));
      }
    });
    return { captured, plans };
  }

  it("materializes recovery_candidates before joining heartbeat_runs in nextWorkspaceRecoveryAt and retainedWorkspaceCandidates", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Historical workspace recovery issue",
      status: "done",
      assigneeAgentId: agentId,
    });
    const histRuns = Array.from({ length: 400 }, () => ({
      id: randomUUID(),
      companyId,
      agentId,
      issueId,
      invocationSource: "on_demand" as const,
      status: "failed" as const,
      finishedAt: new Date("2026-10-01T00:00:00.000Z"),
    }));
    await db.insert(heartbeatRuns).values(histRuns);
    await db.insert(issueRecoveryActions).values(
      histRuns.map((run, idx) => ({
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "resolved",
        cause: "native_workspace_sync_out_unrecoverable",
        fingerprint: `completed-recovery-${idx}`,
        nextAction: "Done",
        evidence: {
          runId: run.id,
          systemRecovery: {
            schema: "paperclip.system-recovery.v1",
            policyVersion: 1,
            sourceRunId: run.id,
            state: "complete",
            nextAttemptAt: null,
          },
          workspaceRecovery: {
            schema: "paperclip.workspace-recovery.v1",
            runId: run.id,
            status: "recovered",
          },
        },
      })),
    );
    await db.execute(sql`ANALYZE issue_recovery_actions`);
    await db.execute(sql`ANALYZE heartbeat_runs`);

    const nextPlan = await captureAndExplain(async () => {
      const at = await nextWorkspaceRecoveryAt(db);
      expect(at).toBeNull();
    });
    expect(nextPlan.captured).toHaveLength(1);
    expect(nextPlan.captured[0]!.sql).toContain('"recovery_candidates"');
    expect(nextPlan.plans[0]!).toMatch(/on heartbeat_runs[^\n]*\(never executed\)/);

    const unfinishedPlan = await captureAndExplain(async () => {
      const rows = await retainedWorkspaceCandidates(db, undefined, true, false, []);
      expect(rows).toEqual([]);
    });
    expect(unfinishedPlan.captured).toHaveLength(1);
    expect(unfinishedPlan.captured[0]!.sql).toContain('"recovery_candidates"');
    expect(unfinishedPlan.plans[0]!).toMatch(/on heartbeat_runs[^\n]*\(never executed\)/);

    // Seed one active scheduled recovery action and verify both queries find it.
    const activeRunId = randomUUID();
    const nextAttemptAt = Date.now() - 1_000;
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      issueId,
      invocationSource: "on_demand",
      status: "failed",
      finishedAt: new Date(),
    });
    const [activeAction] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      status: "active",
      cause: "native_workspace_sync_out_unrecoverable",
      fingerprint: `active-recovery-${activeRunId}`,
      nextAction: "Preserve files",
      evidence: {
        runId: activeRunId,
        systemRecovery: {
          schema: "paperclip.system-recovery.v1",
          policyVersion: 1,
          sourceRunId: activeRunId,
          state: "scheduled",
          nextAttemptAt,
        },
        workspaceRecovery: {
          schema: "paperclip.workspace-recovery.v1",
          runId: activeRunId,
          status: "queued",
        },
      },
    }).returning();

    expect(await nextWorkspaceRecoveryAt(db)).toBe(nextAttemptAt);
    const found = await retainedWorkspaceCandidates(db, undefined, true, false, []);
    expect(found.map((row) => row.action.id)).toContain(activeAction.id);
  });

  it("uses issue_recovery_actions_held_fresh_continuation_idx in heldExecutionsAwaitingFreshContinuation", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Held continuation perf issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(issueRecoveryActions).values(
      Array.from({ length: 400 }, (_, idx) => ({
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "resolved",
        cause: "legacy_execution_requires_reconciliation",
        fingerprint: `reconciled-hist-${idx}`,
        nextAction: "Done",
        evidence: {
          runId: randomUUID(),
          executionReconciliation: { settled: true },
        },
      })),
    );
    await db.execute(sql`ANALYZE issue_recovery_actions`);
    await db.execute(sql`ANALYZE issues`);

    const now = new Date();
    const { captured, plans } = await captureAndExplain(async () => {
      await heldExecutionsAwaitingFreshContinuation(db, now, 5);
    });
    expect(captured).toHaveLength(1);
    expect(plans[0]!).toContain("issue_recovery_actions_held_fresh_continuation_idx");
    expect(plans[0]!).not.toContain("Seq Scan on issue_recovery_actions");
  });

  it("drives loadInboundWakeNoticeScopes from active deferred owners and published queued notices, including coalesced wakes", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const appId = randomUUID();
    const connId = randomUUID();
    const endpointId = randomUUID();
    const principalId = randomUUID();
    await db.insert(toolApplications).values({
      id: appId,
      companyId,
      name: "Slack Seed",
      type: "mcp_http",
    });
    await db.insert(toolConnections).values({
      id: connId,
      companyId,
      applicationId: appId,
      uid: `uid-${connId.slice(0, 8)}`,
      name: "Slack Seed Conn",
      transport: "rest_api",
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId: connId,
      provider: "slack",
      publicId: `pub-seed-${endpointId.slice(0, 8)}`,
      assignedAgentId: agentId,
      status: "active",
    });
    await db.insert(chatExternalPrincipals).values({
      id: principalId,
      companyId,
      provider: "slack",
      providerAccountId: "T-SEED",
      externalId: "U-SEED",
      displayName: "Bob",
    });

    // Seed 1,500 historical completed inbound_wakeup actions + completed wakeup requests
    const histIssueId = randomUUID();
    const histConvId = randomUUID();
    const histRunId = randomUUID();
    await db.insert(issues).values({
      id: histIssueId,
      companyId,
      title: "Historical chat issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: histRunId,
      companyId,
      agentId,
      issueId: histIssueId,
      invocationSource: "on_demand",
      status: "succeeded",
      finishedAt: new Date(),
    });
    await db.insert(chatConversations).values({
      id: histConvId,
      companyId,
      endpointId,
      externalConversationId: `C-hist-${histConvId.slice(0, 8)}`,
      externalThreadId: `T-hist-${histConvId.slice(0, 8)}`,
      externalLabel: "#hist",
      issueId: histIssueId,
      state: "active",
      sessionGeneration: 1,
    });
    const histDeliveries: Array<typeof chatDeliveries.$inferInsert> = [];
    const histComments: Array<typeof issueComments.$inferInsert> = [];
    const histActions: Array<typeof chatActions.$inferInsert> = [];
    const histWakes: Array<typeof agentWakeupRequests.$inferInsert> = [];
    for (let i = 0; i < 1_500; i += 1) {
      const deliveryId = randomUUID();
      const commentId = randomUUID();
      const actionId = randomUUID();
      histDeliveries.push({
        id: deliveryId,
        companyId,
        endpointId,
        conversationId: histConvId,
        principalId,
        providerEventId: `hist-evt-${i}-${deliveryId.slice(0, 8)}`,
        deduplicationKey: `hist-dedup-${i}-${deliveryId.slice(0, 8)}`,
        eventKind: "message",
        state: "processed",
        normalizedEvent: {},
      });
      histComments.push({
        id: commentId,
        companyId,
        issueId: histIssueId,
        authorType: "user",
        authorUserId: "user-1",
        body: `hist ${i}`,
      });
      histActions.push({
        id: actionId,
        companyId,
        endpointId,
        deliveryId,
        conversationId: histConvId,
        principalId,
        kind: "inbound_wakeup",
        providerActionId: `inbound_wakeup:${deliveryId}`,
        status: "processed",
        payload: {
          version: 1,
          issueId: histIssueId,
          agentId,
          commentId,
          sessionGeneration: 1,
          requestedByActorType: "user",
          requestedByActorId: "user-1",
        },
      });
      histWakes.push({
        id: actionId,
        companyId,
        agentId,
        source: "on_demand",
        status: "completed",
        runId: histRunId,
        payload: { issueId: histIssueId },
      });
    }
    await db.insert(chatDeliveries).values(histDeliveries);
    await db.insert(issueComments).values(histComments);
    await db.insert(chatActions).values(histActions);
    await db.insert(agentWakeupRequests).values(histWakes);

    // Seed one coalesced deferred_issue_execution wake
    const coalescedIssueId = randomUUID();
    const coalescedConvId = randomUUID();
    const coalescedDeliveryId = randomUUID();
    const coalescedCommentId = randomUUID();
    const ownerWakeId = randomUUID();
    const coalescedActionId = randomUUID();
    await db.insert(issues).values({
      id: coalescedIssueId,
      companyId,
      title: "Coalesced wake issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(chatConversations).values({
      id: coalescedConvId,
      companyId,
      endpointId,
      externalConversationId: `C-coal-${coalescedConvId.slice(0, 8)}`,
      externalThreadId: `T-coal-${coalescedConvId.slice(0, 8)}`,
      externalLabel: "#coal",
      issueId: coalescedIssueId,
      state: "active",
      sessionGeneration: 1,
    });
    await db.insert(chatDeliveries).values({
      id: coalescedDeliveryId,
      companyId,
      endpointId,
      conversationId: coalescedConvId,
      principalId,
      providerEventId: `coal-evt-${coalescedDeliveryId.slice(0, 8)}`,
      deduplicationKey: `coal-dedup-${coalescedDeliveryId.slice(0, 8)}`,
      eventKind: "message",
      state: "processed",
      normalizedEvent: {},
    });
    await db.insert(issueComments).values({
      id: coalescedCommentId,
      companyId,
      issueId: coalescedIssueId,
      authorType: "user",
      authorUserId: "user-1",
      body: "follow-up",
    });
    await db.insert(chatActions).values({
      id: coalescedActionId,
      companyId,
      endpointId,
      deliveryId: coalescedDeliveryId,
      conversationId: coalescedConvId,
      principalId,
      kind: "inbound_wakeup",
      providerActionId: `inbound_wakeup:${coalescedDeliveryId}`,
      status: "processed",
      payload: {
        version: 1,
        issueId: coalescedIssueId,
        agentId,
        commentId: coalescedCommentId,
        sessionGeneration: 1,
        requestedByActorType: "user",
        requestedByActorId: "user-1",
      },
    });
    await db.insert(agentWakeupRequests).values([
      {
        id: ownerWakeId,
        companyId,
        agentId,
        source: "on_demand",
        status: "deferred_issue_execution",
        payload: { issueId: coalescedIssueId },
      },
      {
        id: coalescedActionId,
        companyId,
        agentId,
        source: "on_demand",
        status: "coalesced",
        payload: { issueId: coalescedIssueId, coalescedIntoWakeupRequestId: ownerWakeId },
      },
    ]);

    await db.execute(sql`ANALYZE chat_actions`);
    await db.execute(sql`ANALYZE agent_wakeup_requests`);
    await db.execute(sql`ANALYZE chat_publications`);

    const notices = createInboundWakeNotices(db, {
      authorizeInboundWakeup: vi.fn() as never,
      enqueueFailedChatRetryPublications: async () => 0,
      authorizeRetainedChatSourcePublication: async () => false,
      isExternalActionAuthorizationChange: () => false,
      isShuttingDown: () => false,
    });

    let scopes: Array<{ companyId: string; issueId: string }> = [];
    const { captured, plans } = await captureAndExplain(async () => {
      scopes = await notices.loadInboundWakeNoticeScopes({ companyId });
    });

    expect(scopes.map((s) => s.issueId)).toEqual([coalescedIssueId]);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.sql).toContain('"notice_candidate_ids"');
    expect(plans[0]!).toContain("agent_wakeup_requests_active_status_idx");
  });
});
