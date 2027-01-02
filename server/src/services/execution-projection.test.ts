import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { MUSE_ASLEEP_LIMIT_MS } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, nativeRunFinalizations } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { executionProjectionsForRuns, projectExecution } from "./execution-projection.js";
import { startTaskDrain, stopTaskDrain } from "./task-admission.js";
import { resetStartupRecoveryStateForTests, setStartupRecoveryPhase } from "../startup-recovery-state.js";

type Run = Parameters<typeof projectExecution>[0];
type Coordinator = NonNullable<Parameters<typeof projectExecution>[1]>;
const now = new Date("2026-09-08T12:00:00Z");
const run = (values: Partial<Run> = {}) =>
  ({
    status: "running",
    runtimeMode: "native",
    errorCode: null,
    nextAction: null,
    lastUsefulActionAt: now,
    lastOutputAt: null,
    startedAt: now,
    scheduledRetryAt: null,
    scheduledRetryAttempt: 1,
    retryOfRunId: null,
    executionControlDeadlineAt: null,
    ...values,
  }) as Run;
const coordinator = (values: Partial<Coordinator> = {}) =>
  ({
    phase: "observed",
    attempt: 1,
    failureCode: null,
    failureDetail: {},
    nextAttemptAt: null,
    leaseExpiresAt: new Date(now.getTime() + 30_000),
    controlDeadlineAt: null,
    ...values,
  }) as Coordinator;
const project = (
  r = run(),
  c: Coordinator | undefined = coordinator(),
  pending: { kind: string }[] = [],
) => projectExecution(r, c, pending, undefined, now);

describe("execution truth projection", () => {
  it("tracks Muse detector silence and recovery during the same unaccepted offer", () => {
    const offeredAt = new Date(now.getTime() - 30_000);
    const initialContact = new Date(now.getTime() - 90_000);
    const silence = new Date(now.getTime() + 1);
    const view = (at: Date, receiverContactAt: Date | null, held = false) =>
      projectExecution(run(), coordinator(), [], undefined, at, { provider: "muse", offeredAt, receiverContactAt, state: held ? "held" : "waiting" });
    const waiting = {
      phase: "waiting_for_provider", label: "Waiting for Muse", cause: null, canStop: true,
      lastConfirmedActivityAt: offeredAt.toISOString(),
    };
    expect(view(now, initialContact)).toMatchObject(waiting);
    expect(view(silence, initialContact)).toMatchObject({
      ...waiting, label: "Waiting for Muse to wake", cause: "muse_receiver_wait", museAsleep: true,
      nextAction: expect.stringContaining("within 10 minutes"),
    });
    expect(view(now, new Date(now.getTime() - MUSE_ASLEEP_LIMIT_MS)).museAsleep).toBe(true);
    const missedWakes = view(now, new Date(now.getTime() - MUSE_ASLEEP_LIMIT_MS - 1));
    expect(missedWakes).not.toHaveProperty("museAsleep");
    expect(missedWakes).toMatchObject({
      ...waiting, label: "No recent Muse detector check", cause: "muse_receiver_wait",
      nextAction: expect.stringContaining("Runtime"),
    });
    expect(view(silence, initialContact, true)).toMatchObject({
      label: "Muse paused for review", cause: "muse_offer_held", canStop: true,
    });
    expect(view(silence, silence)).toMatchObject(waiting);
    expect(view(silence, null)).toMatchObject(waiting);
  });

  it("distinguishes a reported Muse review hold from an ordinary wait and preserves Stop", () => {
    const decision = (held: boolean, r = run()) =>
      projectExecution(r, undefined, [], undefined, now, { provider: "muse", offeredAt: now, state: held ? "held" : "waiting" });
    expect(decision(false)).toMatchObject({ phase: "waiting_for_provider", label: "Waiting for Muse", cause: null });
    expect(decision(true)).toMatchObject({
      phase: "waiting_for_provider", cause: "muse_offer_held", label: "Muse paused for review",
      canStop: true, nextAction: expect.stringContaining("Stop in Paperclip"),
    });
    expect(decision(true, run({ status: "cancelled", finishedAt: now })).phase).not.toBe("waiting_for_provider");
  });

  it.each([
    ["worker", "Confirm earlier Muse worker stopped"],
    ["effects", "Review unresolved Muse effects"],
  ] as const)("explains a Muse Stop hold for %s without overriding another wait", (wait, label) => {
    const queued = (errorCode: string | null) => projectExecution(
      run({ status: "queued", startedAt: null, errorCode }), undefined, [], undefined, now, undefined,
      false, undefined, false, undefined, undefined, false, null, null, wait,
    );
    expect(queued(null)).toMatchObject({ phase: "queued", cause: "muse_stop_wait", label, canStop: true });
    expect(queued("existing_wait").cause).toBe("existing_wait");
  });

  it.each(["requested", "acknowledged"])("shows a %s operator Stop without calling it a failed attempt", state => {
    const stopped = run({ status: "cancelled", runtimeMode: "legacy", finishedAt: now, errorCode: "cancelled",
      resultJson: { cancellation: { source: "operator", expected: true, initiator: { type: "user", id: "board" },
        reason: "Cancelled by a user", recordedAt: now.toISOString() }, executionCancellation: { state, proof: "preparation_settled" } } });
    if (state === "acknowledged") {
      expect(project(stopped, undefined)).toMatchObject({ phase: "completed", label: "Stopped", cause: null,
        nextAction: "Send a new message to continue from saved work." });
    } else {
      expect(project(stopped, undefined).phase).not.toBe("completed");
    }
    // Unrelated provider failures and recovery holds remain visible.
    expect(project(run({ ...stopped, resultJson: {} }), undefined).phase).toBe("failed");
    expect(projectExecution(stopped, undefined, [], { cause: "workspace_restore_failed", nextAction: "Save files" }, now).phase)
      .toBe("recovery_needed");
  });
  it.each([undefined, "unknown", "provider_api_stop_receipt"])("retains failure presentation for an unqualified legacy Stop proof: %s", proof => {
    const stopped = run({ status: "cancelled", runtimeMode: "legacy", finishedAt: now,
      resultJson: { cancellation: { source: "operator", expected: true, initiator: { type: "user" },
        reason: "Stop", recordedAt: now.toISOString() }, executionCancellation: { state: "acknowledged", proof } } });
    expect(project(stopped, undefined).phase).toBe("failed");
  });
  it.each(["contained", "ordinary", "wrong-source", "continued"] as const)("projects controller containment without inventing queued work: %s", state => {
    const stopped = run({ id: "old", status: "failed" });
    const action = { status: "resolved" as const, cause: "native_restart_recovery_blocked", nextAction: "Inspect the original owner",
      evidence: { reason: "controller_process_space_unverified", continuationDelivery: "not_requested",
        executionReconciliation: { runId: state === "wrong-source" ? "another-run" : "old", providerStopped: true,
          ...(state === "ordinary" ? {} : { controllerStopped: true, controllerAuthorityDigest: "a".repeat(64) }) },
        ...(state === "continued" ? { explicitUserContinuation: { previousRunId: "old", runId: "new" } } : {}),
      } };
    const projected = projectExecution(stopped, coordinator({ phase: "terminal_failure" }), [], action, now);
    expect(projected.phase).toBe(state === "contained" ? "failed" : state === "continued" ? "completed" : "queued");
    if (state === "contained") {
      expect(projected.label).toBe("Execution contained");
      expect(projected.nextAction).toContain("Use Retry");
      expect(projected.successorRunId).toBeNull();
    }
    if (state === "continued") expect(projected.successorRunId).toBe("new");
  });

  it("preserves legacy failure deadlines but excludes historical deadlines after retry promotion or Stop", () => {
    const scheduledRetryAt = new Date(now.getTime() + 30_000);
    const deadline = (status: string, scheduledRetryReason: string | null) =>
      projectExecution(run({ status, scheduledRetryAt, scheduledRetryReason }), undefined, [], undefined, now).retryAt;
    expect(deadline("failed", null)).toBe(scheduledRetryAt.toISOString());
    expect(deadline("scheduled_retry", "transient_failure")).toBe(scheduledRetryAt.toISOString());
    for (const status of ["queued", "running", "cancelled", "failed", "succeeded"]) {
      expect(deadline(status, "transient_failure")).toBeNull();
    }
  });

  it("offers Stop for every live run, including a long-silent native turn", () => {
    const silentSince = new Date(now.getTime() - 35 * 60_000);
    const silent = run({ lastUsefulActionAt: silentSince, startedAt: silentSince });
    expect(project(silent)).toMatchObject({ phase: "working", canStop: true });
    expect(project(run({ runtimeMode: "legacy" }), undefined).canStop).toBe(true);
    expect(projectExecution(run({ status: "queued", startedAt: null }), undefined, [], undefined, now).canStop).toBe(true);
    const retry = run({ status: "scheduled_retry", runtimeMode: "legacy", startedAt: null,
      retryOfRunId: "previous", scheduledRetryReason: "transient_failure", scheduledRetryAt: new Date(now.getTime() + 30_000) });
    expect(projectExecution(retry, undefined, [], undefined, now)).toMatchObject({ phase: "retry_scheduled", canStop: true });
    expect(projectExecution(retry, undefined, [], undefined, new Date(now.getTime() + 31_000)))
      .toMatchObject({ phase: "reconnecting", canStop: true });
    for (const status of ["succeeded", "cancelled", "timed_out", "failed"] as const) {
      expect(project(run({ status }), undefined).canStop).toBe(false);
    }
  });
  it("shows setup progress without overriding real holds or started work", () => {
    const queued = run({ status: "queued", startedAt: null });
    const setup = { lifecycleState: "verifying", lifecycleHolds: [], lifecycleError: null };
    const projectSetup = (r = queued, agent = setup) => projectExecution(r, undefined, [], undefined, now, undefined, false, agent);
    expect(projectSetup()).toMatchObject({ label: "Waiting for agent setup", cause: "agent_setup_pending" });
    expect(projectSetup(queued, { ...setup, lifecycleState: "paused" })).toMatchObject({ label: "Queued", cause: null });
    expect(projectExecution(queued, undefined, [], undefined, now, undefined, false,
      { ...setup, lifecycleHolds: ["budget"] })).toMatchObject({ label: "Queued", cause: null });
    expect(projectSetup(run({ status: "queued", startedAt: now }))).toMatchObject({ label: "Queued", cause: null });
    expect(projectSetup(run({ status: "running" })).label).toBe("Confirming execution");
  });

  it("shows maintenance only for admission that has not started", () => {
    startTaskDrain();
    try {
      expect(projectExecution(run({ status: "queued", startedAt: null }), undefined, [], undefined, now))
        .toMatchObject({ phase: "queued", label: "Waiting for maintenance", cause: "task_drain" });
      expect(project().phase).toBe("working");
    } finally { stopTaskDrain(); }
    expect(projectExecution(run({ status: "queued", startedAt: null }), undefined, [], undefined, now))
      .toMatchObject({ phase: "queued", label: "Queued", cause: null });
  });
  it.each(["starting", "recovering", "draining"] as const)("names a server restart while it holds queued work: %s", phase => {
    setStartupRecoveryPhase(phase);
    try {
      for (const queued of [run({ status: "queued", startedAt: null }), run({ status: "queued", startedAt: now, retryOfRunId: "prior" })]) {
        const projection = projectExecution(queued, undefined, [], undefined, now);
        expect(projection).toMatchObject({ phase: "queued", label: "Waiting for server restart", cause: "server_restarting" });
        expect(projection.nextAction).toMatch(/starts automatically/);
      }
      // A live run is not relabelled; restart recovery owns its own state.
      expect(project().phase).toBe("working");
    } finally { resetStartupRecoveryStateForTests(); }
    expect(projectExecution(run({ status: "queued", startedAt: null }), undefined, [], undefined, now))
      .toMatchObject({ label: "Queued", cause: null });
  });
  it("keeps the maintenance hold reason while a restarted server is still recovering", () => {
    setStartupRecoveryPhase("recovering");
    startTaskDrain();
    try {
      expect(projectExecution(run({ status: "queued", startedAt: null }), undefined, [], undefined, now))
        .toMatchObject({ label: "Waiting for maintenance", cause: "task_drain" });
    } finally { stopTaskDrain(); resetStartupRecoveryStateForTests(); }
  });
  it.each(["queued", "recovering", "blocked", "recovered"] as const)("shows the exact saved workspace recovery state instead of stale repair instructions: %s", status => {
    const sourceRunId = "ec036e06-90a3-4b69-81db-a8eab7dbfbac";
    const source = run({ id: sourceRunId, status: "failed", errorCode: "native_continuation_requires_reconciliation" });
    const action = {
      status: "resolved" as const,
      cause: "native_continuation_requires_reconciliation",
      nextAction: "The original sandbox is retained for workspace repair.",
      evidence: {
        runId: sourceRunId,
        automaticRecovery: { policy: "preserve_without_replay_v1", actionOutcome: "unknown", replay: "blocked" },
        continuationDelivery: "invalidated",
        workspaceRecovery: {
          schema: "paperclip.workspace-recovery.v1", runId: sourceRunId, status,
          stage: "saving_receipts", attempt: 1, requestIds: [],
          ...(status === "blocked" ? { message: "The saved source cannot be read safely." } : {}),
        },
      },
    };
    const projected = projectExecution(source, coordinator({ phase: "terminal_failure" }), [], action, now);
    expect(projected).toMatchObject({
      phase: "recovery_needed", label: "Stopped", cause: action.cause,
      nextAction: status === "recovered" ? "Saved work recovered."
        : status === "blocked" ? "The saved source cannot be read safely." : "Recovering saved work…",
      permittedActions: ["inspect_run"], successorRunId: null,
    });
    expect(source.status).toBe("failed");
    expect(action.evidence.automaticRecovery.replay).toBe("blocked");
    if (status === "recovered") {
      expect(projectExecution({ ...source, status: "timed_out" }, coordinator({ phase: "terminal_failure" }), [], action, now)
        .nextAction).toBe("Saved work recovered.");
      expect(projectExecution({ ...source, errorCode: "native_session_cleanup_quarantined" },
        coordinator({ phase: "terminal_failure" }), [], action, now).nextAction).toBe("Saved work recovered.");
    }
    expect(projectExecution(source, undefined, [], { ...action,
      evidence: { ...action.evidence, workspaceRecovery: { ...action.evidence.workspaceRecovery,
        runId: "5f227d75-b314-4511-bf23-9c615277e69b" } },
    }, now).nextAction).toBe(action.nextAction);
  });

  it("projects acpx_stalled_tool through the same checking-recovery window as native_provider_terminal_failed", () => {
    const failed = run({
      id: "stalled-run",
      status: "failed",
      errorCode: "acpx_stalled_tool",
      finishedAt: new Date(now.getTime() - 10_000),
    });
    expect(
      projectExecution(
        failed,
        coordinator({ phase: "terminal_failure", failureCode: "acpx_stalled_tool" }),
        [],
        undefined,
        now,
      ),
    ).toMatchObject({
      phase: "reconnecting",
      label: "Checking recovery",
      recoveryOwner: "agent",
    });
    expect(
      projectExecution(
        failed,
        coordinator({
          phase: "terminal_failure",
          failureCode: "acpx_stalled_tool",
          failureDetail: { replacementDenied: "uncertain_external_action" },
        }),
        [],
        undefined,
        now,
      ),
    ).toMatchObject({
      phase: "recovery_needed",
      recoveryOwner: "board",
      cause: "uncertain_external_action",
    });
  });

  it("keeps cleanup quarantine visible without a coordinator or recovery row", () => {
    const stopped = run({ id: "stopped", status: "failed", errorCode: "native_session_cleanup_quarantined" });
    expect(projectExecution(stopped, undefined, [], undefined, now)).toMatchObject({
      phase: "recovery_needed", cause: "native_session_cleanup_quarantined", recoveryOwner: "board",
      permittedActions: ["inspect_run", "inspect_recovery"],
    });
    expect(projectExecution(stopped, coordinator({ phase: "retryable_failure" }), [], undefined, now).phase).toBe("recovery_needed");
    expect(projectExecution({ ...stopped, finishedAt: now }, coordinator({
      phase: "terminal_failure", failureCode: "native_provider_terminal_failed",
    }), [], undefined, now)).toMatchObject({ phase: "recovery_needed", recoveryOwner: "board" });
    expect(projectExecution({ ...stopped, errorCode: "provider_frame_too_large" }, undefined, [], undefined, now).phase).toBe("failed");
    expect(projectExecution(stopped, undefined, [], { status: "resolved", cause: "native_session_cleanup_quarantined", nextAction: "Verify prior execution",
      evidence: { executionReconciliation: { providerStopped: true }, continuationRunId: "successor" } }, now))
      .toMatchObject({ phase: "completed", successorRunId: "successor", cause: null });
  });
  it("shows subscription contention as a resource wait without failed provider attempts", () => {
    expect(projectExecution(run({ runtimeMode: "legacy", status: "scheduled_retry", scheduledRetryReason: "ai_connection_busy",
      scheduledRetryAttempt: 12, contextSnapshot: { failureRetriesBeforeAiConnectionWait: 0 } }), undefined, [], undefined, now))
      .toMatchObject({ label: "Waiting for AI subscription", phase: "retry_scheduled", attempt: 1, recoveryOwner: null });
  });
  it("shows a provider usage limit recheck without promising work will start then", () => {
    const scheduledRetryAt = new Date("2026-11-05T13:47:50.375Z");
    expect(projectExecution(run({ runtimeMode: "native", status: "scheduled_retry", scheduledRetryReason: "ai_connection_pool_wait",
      scheduledRetryAt, scheduledRetryAttempt: 3, contextSnapshot: { wakeReason: "provider_limit_retry", failureRetriesBeforeAiConnectionWait: 0 } }),
    undefined, [], undefined, now)).toMatchObject({
      label: "Waiting for provider usage", phase: "retry_scheduled", attempt: 1, recoveryOwner: null,
      nextAction: expect.stringContaining(scheduledRetryAt.toISOString()),
    });
  });
  it("shows a workspace wait without presenting its deferral count as failed attempts", () => {
    expect(projectExecution(run({ runtimeMode: "legacy", status: "scheduled_retry", scheduledRetryReason: "workspace_busy",
      scheduledRetryAttempt: 12, contextSnapshot: { failureRetriesBeforeWorkspaceWait: 1 } }), undefined, [], undefined, now))
      .toMatchObject({ label: "Waiting for workspace", phase: "retry_scheduled", attempt: 2, recoveryOwner: null });
  });
  it.each([
    { status: "resolved", previousRunId: "old", nextRunId: "next", continued: true },
    { status: "active", previousRunId: "old", nextRunId: "next", continued: false },
    { status: "resolved", previousRunId: "other", nextRunId: "next", continued: false },
    { status: "resolved", previousRunId: "old", nextRunId: "old", continued: false },
    { status: "resolved", previousRunId: "old", nextRunId: null, continued: false },
  ])("projects the recorded explicit successor without hiding unresolved recovery: $status/$previousRunId/$nextRunId", ({ status, previousRunId, nextRunId, continued }) => {
    const source = run({ id: "old", status: "failed", errorCode: "adapter_failed" });
    expect(projectExecution(source, coordinator({ phase: "terminal_failure" }), [], {
      status,
      cause: "native_continuation_requires_reconciliation",
      nextAction: "Inspect the stopped execution.",
      evidence: {
        automaticRecovery: { policy: "preserve_without_replay_v1" },
        explicitUserContinuation: { previousRunId, runId: nextRunId },
      },
    }, now)).toMatchObject(continued ? {
      phase: "completed", label: "Continued in another run", successorRunId: "next",
      cause: "native_continuation_requires_reconciliation", nextAction: null,
    } : { phase: "recovery_needed", successorRunId: null });
    expect(source.status).toBe("failed");
  });

  it("shows a reconciled continuation as queued until its durable delivery is recorded", () => {
    const action = {
      cause: "native_session_retry_exhausted",
      nextAction: "Old recovery action",
      status: "resolved" as const,
      evidence: {
        executionReconciliation: { runId: "old" },
        continuationDelivery: "pending",
      },
    };
    expect(
      projectExecution(
        run({ status: "failed" }),
        coordinator({ phase: "terminal_failure" }),
        [],
        action,
        now,
      ),
    ).toMatchObject({
      phase: "queued",
      label: "Continuation queued",
      cause: null,
    });
    expect(
      projectExecution(
        run({ status: "failed" }),
        coordinator({ phase: "terminal_failure" }),
        [],
        {
          ...action,
          evidence: { ...action.evidence, continuationRunId: "next" },
        },
        now,
      ),
    ).toMatchObject({ phase: "completed", successorRunId: "next" });
    expect(
      projectExecution(
        run({ status: "failed" }),
        coordinator({ phase: "terminal_failure" }),
        [],
        {
          ...action,
          evidence: { ...action.evidence, continuationDelivery: "invalidated" },
        },
        now,
      ),
    ).toMatchObject({ phase: "failed", label: "Continuation cancelled" });
  });
  it("requires current execution evidence, without treating output silence as failure", () => {
    expect(project(run({ lastOutputAt: new Date(0) })).phase).toBe("working");
    expect(
      project(run(), coordinator({ leaseExpiresAt: new Date(0) })),
    ).toMatchObject({ phase: "reconnecting", label: "Confirming execution" });
    expect(
      project(
        run({ runtimeMode: "legacy", processPid: process.pid }),
        undefined,
      ).phase,
    ).toBe("working");
  });
  it("distinguishes provider work, finalization and timed retry", () => {
    expect(
      project(
        run({ executionControlDeadlineAt: new Date(now.getTime() + 60_000) }),
      ).phase,
    ).toBe("finishing");
    expect(
      project(
        run({ status: "failed" }),
        coordinator({
          phase: "retryable_failure",
          nextAttemptAt: new Date(now.getTime() + 30_000),
          attempt: 2,
        }),
      ),
    ).toMatchObject({ phase: "retry_scheduled", attempt: 2, maxAttempts: 3 });
    expect(
      project(
        run({ status: "failed" }),
        coordinator({ phase: "retryable_failure", nextAttemptAt: new Date(0) }),
      ).phase,
    ).toBe("reconnecting");
  });
  it("includes the original legacy attempt in the displayed incident budget", () => {
    expect(projectExecution(run({ runtimeMode: "legacy", status: "scheduled_retry", scheduledRetryAttempt: 1 }), undefined, [], undefined, now)).toMatchObject({ attempt: 2, maxAttempts: 3 });
  });
  it("keeps saved governed work in shutdown reconciliation without offering a new attempt", () => {
    expect(project(
      run({ status: "failed", errorCode: "native_governed_wait_settlement_pending" }),
      coordinator({ phase: "retryable_failure", failureCode: "native_governed_wait_settlement_pending",
        nextAttemptAt: new Date(now.getTime() + 30_000) }),
    )).toMatchObject({ phase: "finishing", label: "Finishing shutdown", permittedActions: ["inspect_run"],
      nextAction: "The work and waiting state are saved. Paperclip is confirming shutdown before continuing." });
  });
  it("shows pending interaction only after productive work has stopped", () => {
    expect(
      project(run(), coordinator(), [{ kind: "connection_intent" }]).phase,
    ).toBe("working");
    expect(
      project(run({ status: "succeeded" }), undefined, [
        { kind: "connection_intent" },
      ]).phase,
    ).toBe("waiting_for_access");
    expect(
      project(run({ status: "succeeded" }), undefined, [
        { kind: "ask_user_questions" },
      ]).phase,
    ).toBe("waiting_for_answer");
  });
  it("retains replacement lineage and exposes operator-owned failures for legacy runs", () => {
    expect(
      project(
        run({ status: "failed" }),
        coordinator({
          phase: "terminal_failure",
          failureDetail: { successorRunId: "replacement" },
        }),
      ),
    ).toMatchObject({ phase: "completed", successorRunId: "replacement" });
    expect(
      projectExecution(
        run({ runtimeMode: "legacy", status: "failed" }),
        undefined,
        [],
        {
          cause: "uncertain_external_action",
          nextAction: "Reconcile the email delivery.",
        },
        now,
      ),
    ).toMatchObject({
      phase: "recovery_needed",
      recoveryOwner: "board",
      nextAction: "Reconcile the email delivery.",
    });
  });
  it("bounds recovery checking and surfaces its next action if verification never finishes", () => {
    const c = coordinator({
      phase: "terminal_failure",
      failureCode: "native_provider_terminal_failed",
    });
    expect(project(run({ status: "failed", finishedAt: now }), c).label).toBe(
      "Checking recovery",
    );
    expect(
      project(
        run({ status: "failed", finishedAt: new Date(now.getTime() - 60_000) }),
        c,
      ).phase,
    ).toBe("recovery_needed");
    expect(
      project(
        run({ status: "failed", finishedAt: now }),
        coordinator({
          ...c,
          failureDetail: { replacementDenied: "uncertain_provider_action" },
        }),
      ).phase,
    ).toBe("recovery_needed");
  });

  it("projects runner_revision_mismatch as completed when a bounded retry successor exists", () => {
    const parent = run({ id: "parent-run", status: "failed", errorCode: "runner_revision_mismatch" });
    const c = coordinator({
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
      failureDetail: {},
    });
    expect(projectExecution(parent, c, [], undefined, now, undefined, false, undefined, false, undefined, undefined, false, "retry-run"))
      .toMatchObject({
        phase: "completed",
        label: "Continued in another run",
        successorRunId: "retry-run",
        recoveryOwner: null,
      });
    // Without any successor (e.g. retries exhausted), recovery_needed remains visible.
    expect(projectExecution(parent, c, [], undefined, now)).toMatchObject({
      phase: "recovery_needed",
      recoveryOwner: "board",
    });
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("runner_revision_wait parent execution projection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("runner-revision-projection-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  it("does not project recovery_needed on a runner_revision_mismatch parent once a runner_revision_wait child exists", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const parentId = randomUUID();
    const childId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Revision wait projection", issuePrefix: `R${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner agent", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Runner mismatch retry", assigneeAgentId: agentId, status: "in_progress" });
    await db.insert(heartbeatRuns).values({
      id: parentId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: "failed",
      errorCode: "runner_revision_mismatch",
      startedAt: now,
      finishedAt: now,
    });
    await db.insert(nativeRunFinalizations).values({
      runId: parentId,
      companyId,
      issueId,
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
      failureDetail: {},
    });
    await db.insert(heartbeatRuns).values({
      id: childId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: "scheduled_retry",
      retryOfRunId: parentId,
      scheduledRetryReason: "runner_revision_wait",
      scheduledRetryAttempt: 1,
    });

    const scheduledProjections = await executionProjectionsForRuns(db, companyId, [parentId], now);
    expect(scheduledProjections.get(parentId)).toMatchObject({
      phase: "completed",
      label: "Continued in another run",
      successorRunId: childId,
      recoveryOwner: null,
    });

    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: now }).where(eq(heartbeatRuns.id, childId));
    const succeededProjections = await executionProjectionsForRuns(db, companyId, [parentId], now);
    expect(succeededProjections.get(parentId)).toMatchObject({
      phase: "completed",
      label: "Continued in another run",
      successorRunId: childId,
      recoveryOwner: null,
    });
  });

  it("uses a bounded partial index on runner_revision_wait successor lookups regardless of company history", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const parentId = randomUUID();
    const childId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Revision plan check", issuePrefix: `Q${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner plan agent", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Plan test issue", assigneeAgentId: agentId, status: "in_progress" });

    const history = Array.from({ length: 500 }, () => ({
      id: randomUUID(),
      companyId,
      agentId,
      issueId,
      runtimeMode: "native" as const,
      status: "succeeded" as const,
      startedAt: now,
      finishedAt: now,
    }));
    await db.insert(heartbeatRuns).values(history);

    await db.insert(heartbeatRuns).values({
      id: parentId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: "failed",
      errorCode: "runner_revision_mismatch",
      startedAt: now,
      finishedAt: now,
    });
    await db.insert(heartbeatRuns).values({
      id: childId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: "succeeded",
      retryOfRunId: parentId,
      scheduledRetryReason: "runner_revision_wait",
      scheduledRetryAttempt: 1,
      startedAt: now,
      finishedAt: now,
    });

    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const session = (db as unknown as { session: { prepareQuery: (query: { sql: string; params: unknown[] }, ...rest: unknown[]) => unknown } }).session;
    const originalPrepare = session.prepareQuery.bind(session);
    session.prepareQuery = (query, ...rest) => {
      if (
        query.sql.includes("scheduled_retry_reason") &&
        (query.sql.includes("runner_revision_wait") || query.params.includes("runner_revision_wait"))
      ) {
        captured.push({ sql: query.sql, params: query.params });
      }
      return originalPrepare(query, ...rest);
    };
    try {
      const projections = await executionProjectionsForRuns(db, companyId, [parentId], now);
      expect(projections.get(parentId)?.successorRunId).toBe(childId);
    } finally {
      session.prepareQuery = originalPrepare;
    }

    expect(captured.length).toBe(1);
    const targetQuery = captured[0]!;
    await db.execute(sql`ANALYZE heartbeat_runs`);

    const literal = (value: unknown): string => {
      if (Array.isArray(value)) {
        const isUuid = value.length > 0 && typeof value[0] === "string" && /^[0-9a-f-]{36}$/i.test(value[0]);
        return isUuid
          ? `ARRAY[${value.map((v) => `'${String(v)}'::uuid`).join(",")}]::uuid[]`
          : `ARRAY[${value.map((v) => `'${String(v).replaceAll("'", "''")}'::text`).join(",")}]::text[]`;
      }
      if (typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value)) return `'${value}'::uuid`;
      return `'${String(value).replaceAll("'", "''")}'::text`;
    };
    const paramTypes = targetQuery.params.map((value) => {
      if (Array.isArray(value)) {
        const isUuid = value.length > 0 && typeof value[0] === "string" && /^[0-9a-f-]{36}$/i.test(value[0]);
        return isUuid ? "uuid[]" : "text[]";
      }
      if (typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value)) return "uuid";
      return "text";
    });

    const client = (db as unknown as {
      $client: {
        begin: <T>(fn: (tx: { unsafe: (q: string, p?: unknown[]) => Promise<Array<{ "QUERY PLAN": string }>> }) => Promise<T>) => Promise<T>;
      };
    }).$client;
    const planText = await client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = 'force_generic_plan'");
      const prepName = `rev_wait_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      await tx.unsafe(`PREPARE ${prepName} (${paramTypes.join(", ")}) AS ${targetQuery.sql}`);
      const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}(${targetQuery.params.map(literal).join(", ")})`);
      await tx.unsafe(`DEALLOCATE ${prepName}`);
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    });

    expect(planText).toContain("heartbeat_runs_company_revision_wait_retry_of_idx");
    expect(planText).not.toContain("Seq Scan on heartbeat_runs");
  });
});
