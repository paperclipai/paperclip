import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { deliverReconciledExecutions } from "./execution-recovery-resolution.js";
import {
  nativeSessionFailureDisposition,
  nativeSessionFailureSourceCode,
} from "./native-runtime/native-session-executor.js";
import { isSystemOwnedFailureCode } from "./continuation-cause.js";
import { isTransientWorkspacePreparationCode } from "./failed-preparation-retry.js";
import {
  classifyAutomaticRunOutcome,
  automaticRunBrake,
} from "./recovery/automatic-run-brake.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

describe("plugin RPC error classification and retryability", () => {
  it("classifies retryable plugin RPC worker_error as plugin_task_operation_unavailable instead of native_session_interrupted", () => {
    const error = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        pluginTaskError: {
          operation: "describe",
          rpcErrorCode: "worker_error",
          cause: "worker_timeout",
          retryable: true,
        },
      },
    );

    const code = nativeSessionFailureSourceCode(error);
    expect(code).toBe("plugin_task_operation_unavailable");
    expect(isTransientWorkspacePreparationCode(code)).toBe(true);
    expect(
      classifyAutomaticRunOutcome(
        {
          status: "failed",
          errorCode: code,
          runtimeMode: "native",
          executionStage: "preparing",
          startedAt: new Date(),
          hasOutput: false,
          providerWorkStarted: null,
        },
        {
          isTransientSetupCode: isTransientWorkspacePreparationCode,
          hasNativePreDispatchFailureRecord: () => false,
          listPersonOriginSourceRunIds: async () => [],
        },
      ),
    ).toBe("failed_before_starting");
  });

  it("classifies non-retryable plugin RPC failures as permanent plugin_task_operation_failed", () => {
    const error = Object.assign(
      new Error('Plugin-provided Runner execution operation "describe" failed (upstream_auth_error); automatic retry is disabled'),
      {
        pluginTaskError: {
          operation: "describe",
          rpcErrorCode: "worker_error",
          cause: "upstream_auth_error",
          retryable: false,
        },
      },
    );

    const code = nativeSessionFailureSourceCode(error);
    expect(code).toBe("plugin_task_operation_failed");
    expect(isSystemOwnedFailureCode(code)).toBe(false);
    const disposition = nativeSessionFailureDisposition(1, new Date(), code);
    expect(disposition.phase).toBe("terminal_failure");
    expect(disposition.failureCode).toBe("plugin_task_operation_failed");
    expect(disposition.nextAttemptAt).toBeNull();
  });

  it("does not classify workspace binding_mismatch as permanent plugin_task_operation_failed so fresh workspace recovery still runs", () => {
    const error = Object.assign(
      new Error("Saved workspace storage no longer matches this workspace; retrying the same workspace will not help"),
      {
        pluginTaskError: {
          operation: "prepare",
          rpcErrorCode: "worker_error",
          workspaceFailureReason: "binding_mismatch",
          retryable: true,
        },
      },
    );

    expect(nativeSessionFailureSourceCode(error)).not.toBe("plugin_task_operation_failed");
  });
});

suite("plugin RPC recovery exponential backoff and bounded cap", () => {
  type Database = ReturnType<typeof createDb>;
  type Wakeup = Parameters<typeof deliverReconciledExecutions>[1];
  let db!: Database;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-plugin-rpc-backoff-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Test Co",
      issuePrefix: "RPC",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Runner Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    automaticRunBrake.reset();
    await db.execute(
      sql`truncate table issue_recovery_actions, native_run_finalizations, activity_log, agent_wakeup_requests, heartbeat_runs, issues cascade`,
    );
  });

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  async function seedConsecutivePluginRpcFailures(input: {
    count: number;
    lastFinishedAt: Date;
    errorCode?: string;
    pluginTaskError?: Record<string, unknown>;
    precededBySucceededRun?: boolean;
    lastIsUserRetry?: boolean;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Plugin RPC recovery test task",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    if (input.precededBySucceededRun) {
      const okAt = new Date(input.lastFinishedAt.getTime() - (input.count + 2) * 60_000);
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        issueId,
        nativeIssueId: issueId,
        runtimeMode: "native",
        status: "succeeded",
        startedAt: okAt,
        finishedAt: okAt,
        createdAt: okAt,
        updatedAt: okAt,
        contextSnapshot: { issueId },
      });
    }

    let lastRunId = "";
    const pluginTaskError = input.pluginTaskError ?? {
      operation: "describe",
      rpcErrorCode: "worker_error",
      cause: "worker_timeout",
      retryable: true,
    };

    for (let i = 0; i < input.count; i += 1) {
      const runId = randomUUID();
      const finishedAt = new Date(
        input.lastFinishedAt.getTime() - (input.count - 1 - i) * 35_000,
      );
      const isLast = i === input.count - 1;
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        issueId,
        nativeIssueId: issueId,
        runtimeMode: "native",
        nativePhase: "terminal_failure",
        status: "failed",
        errorCode: input.errorCode ?? "native_session_interrupted",
        error: "Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying",
        resultJson: { pluginTaskError },
        startedAt: new Date(finishedAt.getTime() - 10_000),
        finishedAt,
        createdAt: new Date(finishedAt.getTime() - 10_000),
        updatedAt: finishedAt,
        contextSnapshot: isLast && input.lastIsUserRetry
          ? { issueId, wakeReason: "task_retry", explicitUserContinuation: true }
          : { issueId, wakeReason: i === 0 ? "issue_assigned" : "issue_recovery_action_restored" },
      });
      lastRunId = runId;
    }

    const [action] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId: issueId,
        kind: "active_run_watchdog",
        status: "resolved",
        outcome: "restored",
        resolvedAt: input.lastFinishedAt,
        ownerType: "system",
        returnOwnerAgentId: agentId,
        cause: "native_continuation_requires_reconciliation",
        fingerprint: `native-continuation:${lastRunId}`,
        nextAction: "Continue the task.",
        evidence: {
          runId: lastRunId,
          continuationDelivery: "pending",
          executionReconciliation: {
            runId: lastRunId,
            providerStopped: true,
            actionOutcome: "unknown",
          },
          freshContinuation: {
            sourceRunId: lastRunId,
            recordedAt: input.lastFinishedAt.toISOString(),
          },
        },
      })
      .returning();

    return { issueId, lastRunId, actionId: action!.id };
  }

  function makeWakeSpy() {
    return vi.fn(async () => ({ id: randomUUID() })) as unknown as Wakeup & ReturnType<typeof vi.fn>;
  }

  it("defers immediate execution.reconciled retries with exponential backoff instead of storming every 30s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date("2026-12-18T12:00:00.000Z");

    // 1st failure: 30s later should be deferred until +60s (1m)
    const first = await seedConsecutivePluginRpcFailures({ count: 1, lastFinishedAt: base });
    vi.setSystemTime(new Date(base.getTime() + 30_000));
    const wake1 = makeWakeSpy();
    await deliverReconciledExecutions(db, wake1);
    expect(wake1).not.toHaveBeenCalled();

    const [deferred1] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, first.actionId));
    expect(deferred1?.evidence.continuationDelivery).toBe("pending");
    expect(deferred1?.evidence.continuationDeliveryRetryAt).toBe(
      new Date(base.getTime() + 60_000).toISOString(),
    );

    // At +60s, delivery proceeds
    vi.setSystemTime(new Date(base.getTime() + 60_000));
    await deliverReconciledExecutions(db, wake1);
    expect(wake1).toHaveBeenCalledTimes(1);

    // 3rd consecutive failure: should back off to +240s (4m), not +60s
    const third = await seedConsecutivePluginRpcFailures({ count: 3, lastFinishedAt: base });
    vi.setSystemTime(new Date(base.getTime() + 90_000));
    const wake3 = makeWakeSpy();
    await deliverReconciledExecutions(db, wake3);
    expect(wake3).not.toHaveBeenCalled();

    const [deferred3] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, third.actionId));
    expect(deferred3?.evidence.continuationDeliveryRetryAt).toBe(
      new Date(base.getTime() + 240_000).toISOString(),
    );
  });

  it("stops automatic execution.reconciled retries after the bounded consecutive plugin RPC failure cap", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date("2026-12-18T12:00:00.000Z");
    const seeded = await seedConsecutivePluginRpcFailures({ count: 5, lastFinishedAt: base });

    // Even well past any backoff window, the 5th consecutive failure stops automatic retries
    vi.setSystemTime(new Date(base.getTime() + 30 * 60_000));
    const wake = makeWakeSpy();
    await deliverReconciledExecutions(db, wake);
    expect(wake).not.toHaveBeenCalled();

    const [updatedAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, seeded.actionId));
    expect(updatedAction?.evidence.continuationDelivery).toBe("exhausted");
    expect(updatedAction?.evidence.pluginRpcRecoveryStopped).toMatchObject({
      reason: "plugin_rpc_retry_exhausted",
      consecutiveFailures: 5,
    });

    const [updatedIssue] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, seeded.issueId));
    expect(updatedIssue?.status).toBe("blocked");
  });

  it("stops immediately without retrying when pluginTaskError is non-retryable", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date("2026-12-18T12:00:00.000Z");
    const seeded = await seedConsecutivePluginRpcFailures({
      count: 1,
      lastFinishedAt: base,
      errorCode: "plugin_task_operation_failed",
      pluginTaskError: {
        operation: "describe",
        rpcErrorCode: "capability_denied",
        cause: "capability_denied",
        retryable: false,
      },
    });

    vi.setSystemTime(new Date(base.getTime() + 10 * 60_000));
    const wake = makeWakeSpy();
    await deliverReconciledExecutions(db, wake);
    expect(wake).not.toHaveBeenCalled();

    const [updatedAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, seeded.actionId));
    expect(updatedAction?.evidence.continuationDelivery).toBe("exhausted");
    expect(updatedAction?.evidence.pluginRpcRecoveryStopped).toMatchObject({
      reason: "non_retryable_plugin_rpc",
    });
  });

  it("resets the consecutive plugin RPC failure streak after an explicit user retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date("2026-12-18T12:00:00.000Z");
    // 5 failures, but the 5th was an explicit user retry -> streak resets to 1 (60s backoff, not exhausted)
    const seeded = await seedConsecutivePluginRpcFailures({
      count: 5,
      lastFinishedAt: base,
      lastIsUserRetry: true,
    });

    vi.setSystemTime(new Date(base.getTime() + 60_000));
    const wake = makeWakeSpy();
    await deliverReconciledExecutions(db, wake);
    expect(wake).toHaveBeenCalledTimes(1);

    const [updatedAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, seeded.actionId));
    expect(updatedAction?.evidence.continuationDelivery).toBe("delivered");
  });

  it("does not overwrite a newer execution owner or completed status when stopping exhausted plugin RPC retries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date("2026-12-18T12:00:00.000Z");
    const seeded = await seedConsecutivePluginRpcFailures({ count: 5, lastFinishedAt: base });
    const newerRunId = randomUUID();
    // Insert a running run owned by another execution (with createdAt earlier than recordedAt
    // so deliverReconciledExecutions reaches the plugin-RPC stop transaction and tests its lock+ownership check).
    await db.insert(heartbeatRuns).values({
      id: newerRunId,
      companyId,
      agentId,
      issueId: seeded.issueId,
      nativeIssueId: seeded.issueId,
      runtimeMode: "native",
      status: "running",
      startedAt: new Date(base.getTime() - 5_000),
      createdAt: new Date(base.getTime() - 5_000),
      updatedAt: new Date(base.getTime() - 5_000),
      contextSnapshot: { issueId: seeded.issueId },
    });
    await db
      .update(issues)
      .set({
        status: "in_progress",
        executionRunId: newerRunId,
        checkoutRunId: newerRunId,
      })
      .where(eq(issues.id, seeded.issueId));

    vi.setSystemTime(new Date(base.getTime() + 30 * 60_000));
    const wake = makeWakeSpy();
    await deliverReconciledExecutions(db, wake);
    expect(wake).not.toHaveBeenCalled();

    const [updatedIssue] = await db
      .select()
      .from(issues)
      .where(eq(issues.id, seeded.issueId));
    expect(updatedIssue?.status).toBe("in_progress");
    expect(updatedIssue?.executionRunId).toBe(newerRunId);
    expect(updatedIssue?.checkoutRunId).toBe(newerRunId);

    const [updatedAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, seeded.actionId));
    expect(updatedAction?.evidence.continuationDelivery).toBe("invalidated");
  });
});
