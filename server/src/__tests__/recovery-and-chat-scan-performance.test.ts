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
});
