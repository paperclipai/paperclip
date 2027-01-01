import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { projectTaskInterruption } from "./task-interruption-presentation.js";
import { taskAttemptCondition } from "./task-retry-eligibility.js";

const issue = { id: "task", companyId: "11111111-1111-4111-8111-111111111111", status: "blocked", assigneeAgentId: "agent", projectId: "22222222-2222-4222-8222-222222222222" };
const run = { id: "run", agentId: "agent", status: "failed", scheduledRetryAt: null,
  errorCode: "project_access_denied", error: null, livenessState: null,
  resultJson: { projectAccessDenied: { projectId: "22222222-2222-4222-8222-222222222222" } } };
const agent = { status: "idle", pauseReason: null };

it("rechecks a failed run after the remaining provider recovery window", () => {
  const at = Date.parse("2026-12-01T10:00:00Z");
  const failure = { ...run, runtimeMode: "native", errorCode: "native_provider_terminal_failed",
    resultJson: null, finishedAt: new Date(at), providerRecoveryAt: new Date(at - 1_000) };
  const state = { run: failure, action: { updatedAt: new Date(at + 2_000), evidence: {} }, agent, paused: false, approval: false };
  expect(projectTaskInterruption(issue, state, at + 120_000)).toMatchObject({
    state: "working", observedRunStatus: "failed", canRetry: false, recheckAfterMs: 2_000,
  });
  const expired = projectTaskInterruption(issue, state, at + 122_000);
  expect(expired?.state).toBe("failed");
  expect(expired).not.toHaveProperty("recheckAfterMs");
  expect(projectTaskInterruption(issue, { ...state, automaticDispositionAt: at + 4_000 }, at + 122_000))
    .toMatchObject({ state: "working", recheckAfterMs: 2_000 });
  expect(projectTaskInterruption(issue, { ...state, run: { ...failure, status: "running" } }, at))
    .not.toHaveProperty("recheckAfterMs");
});

describe("pending question presentation", () => {
  const failed = { ...run, errorCode: "native_session_interrupted", resultJson: null };
  const input = { run: failed, agent, paused: false, approval: false, question: true };
  it("names the unanswered question instead of a historical failure, preserving an available manual Retry", () => {
    for (const previousRun of [failed, { ...failed, status: "succeeded" }, undefined]) {
      const presentation = projectTaskInterruption(issue, { ...input, run: previousRun });
      expect(presentation).toMatchObject({ responsibility: "user", state: "waiting_for_user", userAction: "question",
        canRetry: previousRun?.status === "failed" });
      expect(presentation?.providerFailure).toBeUndefined();
    }
  });
  it("does not offer another Retry while saved input or a Retry is pending", () => {
    const wait = { id: "saved-input", requestedAt: new Date(), sourceRunId: failed.id };
    for (const pending of [{ wait }, { retryWait: wait }])
      expect(projectTaskInterruption(issue, { ...input, ...pending })).toMatchObject({ canRetry: false });
  });
  it("shows the question while automatic continuation waits, without offering to move it forward", () => {
    for (const pendingSince of [undefined, Date.now() - 16 * 60_000])
      expect(projectTaskInterruption(issue, { ...input, freshContinuation: { state: "continuing", pendingSince } }))
        .toMatchObject({ state: "waiting_for_user", userAction: "question", canRetry: false });
  });
  it("preserves other current user gates", () => {
    for (const [gate, userAction] of [[{ approval: true }, "approval"], [{ paused: true }, "resume"],
      [{ ownerStopRequired: true }, "confirm_owner_stop"]] as const)
      expect(projectTaskInterruption(issue, { ...input, ...gate })).toMatchObject({ state: "waiting_for_user", userAction, canRetry: false });
  });
  it("preserves live work and terminal task states", () => {
    expect(projectTaskInterruption(issue, { ...input, run: { ...run, status: "running", errorCode: null } }))
      .toMatchObject({ state: "working", observedRunId: run.id, observedRunStatus: "running" });
    expect(projectTaskInterruption({ ...issue, status: "done" }, input)).toMatchObject({ state: "resolved" });
  });
});

describe("saved governed wait shutdown", () => {
  const now = Date.parse("2026-11-09T12:00:00Z");
  const pending = { ...run, runtimeMode: "native", errorCode: "native_governed_wait_settlement_pending", resultJson: null };
  it("names automatic shutdown settlement without offering a duplicate Retry", () => {
    expect(projectTaskInterruption(issue, { run: { ...pending, nativeResumeAt: new Date(now + 30_000) }, agent,
      paused: false, approval: false }, now)).toMatchObject({ state: "working", canRetry: false,
        retryWait: { reason: "governed_wait_settlement", message: "Your work is saved. Paperclip is finishing shutdown." } });
  });
  it("explains exhausted shutdown recovery while preserving the saved work", () => {
    expect(projectTaskInterruption(issue, { run: pending, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "failed", canRetry: false, retryWait: { reason: "governed_wait_settlement",
        message: "Paperclip couldn’t confirm shutdown. Your work is saved; continuation is paused." } });
  });
  it("keeps genuine approvals authoritative", () => {
    expect(projectTaskInterruption(issue, { run: pending, agent, paused: false, approval: true }, now))
      .toMatchObject({ state: "waiting_for_user", userAction: "approval" });
  });
});

describe("queued dependency wait presentation", () => {
  const waitingRun = { ...run, status: "cancelled", runtimeMode: "legacy" as const, startedAt: null,
    errorCode: "issue_dependencies_blocked", resultJson: {
      stopReason: "issue_dependencies_blocked", timeoutSource: "dependency_gate",
      cancellation: { source: "unknown", expected: false },
    } };

  it("keeps a dependency-gated wake out of the failed-attempt UI, including retained input", () => {
    for (const wait of [undefined, { id: "saved-input", requestedAt: new Date(0) }]) {
      expect(projectTaskInterruption(issue, { run: waitingRun, agent, wait, paused: false, approval: false }))
        .toMatchObject({ state: "resolved", canRetry: false });
    }
  });

  it.each(["legacy", "native"])("keeps an unstarted %s dispatcher dependency wait neutral", runtimeMode => {
    const dispatchedWait = { ...waitingRun, runtimeMode,
      resultJson: { ...waitingRun.resultJson, timeoutSource: "stale_queued_run_gate" } };
    expect(projectTaskInterruption(issue, { run: dispatchedWait, agent, paused: false, approval: false }))
      .toMatchObject({ state: "resolved", canRetry: false });
    expect(projectTaskInterruption(issue, { run: { ...dispatchedWait, startedAt: new Date() }, agent, paused: false, approval: false }))
      .toMatchObject({ state: "failed", canRetry: true });
  });

  it("keeps genuine failures and current user gates visible", () => {
    for (const changed of [{ status: "failed" }, { runtimeMode: "native" }, { startedAt: new Date() },
      { errorCode: "setup_failed" }, { resultJson: {} }, { resultJson: { ...waitingRun.resultJson, timeoutFired: true } }]) {
      expect(projectTaskInterruption(issue, { run: { ...waitingRun, ...changed }, agent, paused: false, approval: false }))
        .toMatchObject({ state: "failed", canRetry: true });
    }
    expect(projectTaskInterruption(issue, { run: waitingRun, agent, paused: true, approval: false }))
      .toMatchObject({ state: "waiting_for_user", userAction: "resume" });
    expect(projectTaskInterruption(issue, { run: waitingRun, agent, paused: false, approval: true }))
      .toMatchObject({ state: "waiting_for_user", userAction: "approval" });
    expect(projectTaskInterruption(issue, { run: waitingRun, agent, paused: false, approval: false,
      action: { evidence: {}, status: "active" } as never })).toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(issue, { run: waitingRun, agent, paused: false, approval: false,
      retryWait: { id: "retry", sourceRunId: waitingRun.id, requestedAt: new Date(), preparationStatus: "failed" } }))
      .toMatchObject({ state: "failed", canRetry: true });
  });
});

describe("suppressed disposition-repair cancellation presentation", () => {
  const suppressedLegacyRun = {
    ...run,
    status: "cancelled",
    runtimeMode: "legacy" as const,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    finishedAt: new Date("2026-12-01T10:00:01Z"),
    errorCode: "legacy_disposition_repair_suppressed",
    error: "Disposition repair suppressed: recorded_disposition",
    resultJson: null,
  };
  const supersededRetryRun = {
    ...run,
    status: "cancelled",
    runtimeMode: "legacy" as const,
    startedAt: null,
    finishedAt: new Date("2026-12-01T10:00:01Z"),
    errorCode: "issue_disposition_repair_superseded",
    error: "Scheduled disposition repair suppressed because the source state changed or gained a durable path",
    resultJson: null,
  };

  it("keeps suppressed legacy and unstarted superseded disposition-repair cancellations neutral", () => {
    for (const cancelledRun of [suppressedLegacyRun, supersededRetryRun]) {
      for (const wait of [undefined, { id: "saved-input", requestedAt: new Date(0) }]) {
        expect(projectTaskInterruption(issue, { run: cancelledRun, agent, wait, paused: false, approval: false }))
          .toMatchObject({ state: "resolved", canRetry: false });
      }
    }
  });

  it("preserves failure presentation if superseded repair somehow started or has active recovery/retry failures", () => {
    expect(projectTaskInterruption(issue, {
      run: { ...supersededRetryRun, startedAt: new Date() },
      agent,
      paused: false,
      approval: false,
    })).toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(issue, {
      run: suppressedLegacyRun,
      agent,
      paused: false,
      approval: false,
      action: { evidence: {}, status: "active" } as never,
    })).toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(issue, {
      run: suppressedLegacyRun,
      agent,
      paused: false,
      approval: false,
      retryWait: { id: "retry", sourceRunId: suppressedLegacyRun.id, requestedAt: new Date(), preparationStatus: "failed" },
    })).toMatchObject({ state: "failed", canRetry: true });
  });

  it("excludes suppressed and unstarted superseded disposition-repair runs in taskAttemptCondition", () => {
    const query = new PgDialect().sqlToQuery(taskAttemptCondition());
    const boundParams: Array<string | number | bigint | null> = [];
    const sqliteSql = query.sql.replace(/\$(\d+)/g, (_m, idx) => {
      const value = query.params[Number(idx) - 1];
      boundParams.push(value == null ? null : String(value));
      return "?";
    });
    const mem = new DatabaseSync(":memory:");
    try {
      mem.exec('CREATE TABLE "heartbeat_runs" ("id" TEXT, "status" TEXT, "started_at" TEXT, "error_code" TEXT)');
      const insert = mem.prepare('INSERT INTO "heartbeat_runs" ("id", "status", "started_at", "error_code") VALUES (?, ?, ?, ?)');
      insert.run("r1", "succeeded", "2026-12-01T10:00:00Z", null);
      insert.run("r2", "cancelled", null, "issue_disposition_repair_superseded");
      insert.run("r3", "cancelled", "2026-12-01T10:01:00Z", "legacy_disposition_repair_suppressed");
      insert.run("r4", "cancelled", null, "recovery_no_longer_needed");
      insert.run("r5", "cancelled", "2026-12-01T10:02:00Z", "recovery_no_longer_needed");
      insert.run("r6", "cancelled", "2026-12-01T10:03:00Z", "issue_disposition_repair_superseded");
      const rows = mem
        .prepare(`SELECT "id" FROM "heartbeat_runs" WHERE ${sqliteSql} ORDER BY "id" ASC`)
        .all(...boundParams) as Array<{ id: string }>;
      expect(rows.map((row) => row.id)).toEqual(["r1", "r5", "r6"]);
    } finally {
      mem.close();
    }
  });
});

describe("never-started task refused by admission", () => {
  const todo = { ...issue, status: "todo" };
  const admissionWait = { id: "wake", status: "skipped", reason: "budget.blocked", agentId: "agent" };
  it("names an accounting hold as an automatic wait without a Retry", () => {
    expect(projectTaskInterruption(todo, { agent, admissionWait, paused: false, approval: false })).toMatchObject({
      responsibility: "system", state: "working", canRetry: false,
      retryWait: { reason: "budget.blocked", message: expect.stringContaining("starts automatically") } });
  });
  it("keeps pauses and budget stops as user actions instead of promising an automatic start", () => {
    for (const [state, action] of [
      [{ project: { pausedAt: new Date(), pauseReason: null } }, "resume"],
      [{ company: { status: "paused", pauseReason: "manual" } }, "resume"],
      [{ paused: true }, "resume"],
      [{ agent: { status: "paused", pauseReason: "manual" } }, "resume"],
      [{ company: { status: "paused", pauseReason: "budget" } }, "budget"],
      [{ approval: true }, "approval"],
    ] as const) {
      expect(projectTaskInterruption(todo, { agent, admissionWait, paused: false, approval: false, ...state }))
        .toMatchObject({ responsibility: "user", state: "waiting_for_user", userAction: action });
    }
  });
  it("shows nothing for other refusals, started tasks or another assignee", () => {
    for (const changed of [{ reason: "agent.not_invokable" }, { status: "queued" }, { agentId: "other" }]) {
      expect(projectTaskInterruption(todo, { agent, admissionWait: { ...admissionWait, ...changed }, paused: false, approval: false }))
        .toBeNull();
    }
    expect(projectTaskInterruption({ ...todo, status: "cancelled" }, { agent, admissionWait, paused: false, approval: false })).toBeNull();
  });
});

describe("unadmitted chat Retry presentation", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null };
  const wait = { id: "retry", requestedAt: new Date(now), sourceRunId: run.id,
    preparationStatus: "issued", preparationRetryAt: now + 250 };
  const input = { run: failed, agent, wait, paused: false, approval: false };

  it.each(["issued", "processing"])("uses the persisted %s outbox deadline without implying provider work", status => {
    for (const offset of [0, 20_000]) expect(projectTaskInterruption(issue, {
      ...input, wait: { ...wait, preparationStatus: status },
    }, now + offset)).toMatchObject({ state: "retry_scheduled", canRetry: false,
      nextRetryAt: new Date(wait.preparationRetryAt).toISOString() });
  });

  it.each(["failed", "cancelled"])("keeps terminal %s preparation out of the working state", status => {
    expect(projectTaskInterruption(issue, { ...input, wait: { ...wait, preparationStatus: status,
      preparationRetryAt: null } }, now)).toMatchObject({ state: "failed", nextRetryAt: null });
  });

  it("keeps current gates and admitted execution authoritative", () => {
    expect(projectTaskInterruption(issue, { ...input, paused: true }, now))
      .toMatchObject({ state: "waiting_for_user", userAction: "resume" });
    expect(projectTaskInterruption(issue, { ...input, approval: true }, now))
      .toMatchObject({ state: "waiting_for_user", userAction: "approval" });
    for (const status of ["queued", "running"]) expect(projectTaskInterruption(issue, {
      ...input, run: { ...failed, id: "successor", status },
    }, now)).toMatchObject({ state: "working", nextRetryAt: null });
    expect(projectTaskInterruption(issue, { ...input, wait: { ...wait, sourceRunId: "old-run" } }, now))
      .toMatchObject({ state: "working", nextRetryAt: null });
  });
});

// The native coordinator resumes the same run itself after an attach failure.
// A manual Retry offered meanwhile would race that automatic resume.
it("shows a pending native same-run resume instead of a competing Retry", () => {
  const now = Date.parse("2026-11-06T15:25:50.000Z");
  const failed = { ...run, runtimeMode: "native" as const, errorCode: "native_session_interrupted", resultJson: null };
  const resumeAt = new Date("2026-11-06T15:26:18.687Z");
  expect(projectTaskInterruption(issue, { run: { ...failed, nativeResumeAt: resumeAt }, agent, paused: false, approval: false }, now))
    .toMatchObject({ state: "retry_scheduled", canRetry: false, nextRetryAt: resumeAt.toISOString() });
  // A due resume is being dispatched; it is still not the user's turn.
  expect(projectTaskInterruption(issue, { run: { ...failed, nativeResumeAt: new Date(now - 30_000) }, agent, paused: false, approval: false }, now))
    .toMatchObject({ state: "working", canRetry: false });
  // A resume that never ran, or no resume at all, leaves exactly one Retry.
  expect(projectTaskInterruption(issue, { run: { ...failed, nativeResumeAt: new Date(now - 10 * 60_000) }, agent, paused: false, approval: false }, now))
    .toMatchObject({ state: "failed", canRetry: true });
  expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false }, now))
    .toMatchObject({ state: "failed", canRetry: true });
});

it("explains a persisted Retry wait without exposing the saved payload", () => {
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null };
  const wait = { id: "retry", requestedAt: new Date(), sourceRunId: failed.id,
    executionWaitReason: "workspace_repair_required" };
  const presentation = projectTaskInterruption(issue, { run: failed, agent, wait, paused: false, approval: false });
  expect(presentation).toMatchObject({ state: "failed", canRetry: true,
    retryWait: { reason: "workspace_repair_required", message: "Retry is waiting for Paperclip to recover the saved files. Your message is saved." } });
  expect(projectTaskInterruption(issue, { run: failed, agent, wait: { ...wait, sourceRunId: "another-run" }, paused: false, approval: false }))
    .not.toHaveProperty("retryWait");
  expect(projectTaskInterruption(issue, { run: failed, agent, wait: { ...wait, executionWaitReason: "secret-payload" }, paused: false, approval: false }))
    .toMatchObject({ retryWait: { reason: "execution_recovery", message: "Retry is waiting for execution checks. Your message is saved." } });
  expect(projectTaskInterruption(issue, { run: failed, agent, wait, paused: true, approval: false }))
    .toMatchObject({ state: "waiting_for_user", userAction: "resume" });
});

it("names a budget gate instead of generic execution checks for a refused Retry", () => {
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null };
  expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false,
    wait: { id: "retry", requestedAt: new Date(), sourceRunId: failed.id, executionWaitReason: "budget.blocked" } }))
    .toMatchObject({ state: "failed", canRetry: true, retryWait: { reason: "budget.blocked",
      message: "Retry is waiting for the budget to allow new work. Check Costs for unrecorded or unpriced usage." } });
});

it.each(["cancelled_by_operator", "retry_source_changed"])("does not offer Retry for terminal Retry waits: %s", reason => {
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null };
  expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false,
    wait: { id: "retry", requestedAt: new Date(), sourceRunId: failed.id, executionWaitReason: reason } }))
    .toMatchObject({ state: "failed", canRetry: false, retryWait: { reason } });
});

it("holds a Retry on a cleanup gate only while an owner settles it", () => {
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null };
  const wait = { id: "retry", requestedAt: new Date(), sourceRunId: failed.id, executionWaitReason: "cleanup_quarantined" };
  expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false, wait, cleanupSettling: true }))
    .toMatchObject({ state: "failed", canRetry: false, retryWait: { reason: "cleanup_quarantined" } });
  expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false, wait }))
    .toMatchObject({ state: "failed", canRetry: true, retryWait: { reason: "cleanup_quarantined" } });
});

it("keeps Retry for a Retry declined for its requester's access, since a new click replaces it", () => {
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null };
  expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false,
    wait: { id: "retry", requestedAt: new Date(), sourceRunId: failed.id, executionWaitReason: "retry_authority_denied" } }))
    .toMatchObject({ state: "failed", canRetry: true, retryWait: { reason: "retry_authority_denied" } });
});

it("preserves the Duet expiry warning when a Retry waits for new authority", () => {
  const failed = { ...run, errorCode: "native_provider_terminal_failed", resultJson: null, expiredAcceptedAssignment: "claude_duet" as const };
  const state = { run: failed, agent, paused: false, approval: false };
  for (const [executionWaitReason, canRetry] of [["retry_authority_denied", true], ["previous_execution_unverified", false]] as const) {
    const retryWait = { id: "retry", requestedAt: new Date(), sourceRunId: failed.id, executionWaitReason };
    expect(projectTaskInterruption(issue, { ...state, retryWait })).toMatchObject({
      state: "failed", canRetry, expiredAcceptedAssignment: "claude_duet", retryWait: { reason: executionWaitReason },
    });
  }
  expect(projectTaskInterruption({ ...issue, status: "done" }, state)).not.toHaveProperty("expiredAcceptedAssignment");
});

it("preserves the actual workspace preparation error without changing retry authority", () => {
  const failedRun = { ...run, errorCode: "workspace_validation_failed",
    error: "The selected project has no repository source for a remote workspace.", resultJson: null };
  expect(projectTaskInterruption(issue, { run: failedRun, agent, paused: false, approval: false }))
    .toMatchObject({ state: "failed", canRetry: true, workspaceFailure: { message: failedRun.error } });
  for (const status of ["done", "cancelled"]) expect(projectTaskInterruption({ ...issue, status },
    { run: failedRun, agent, paused: false, approval: false })).not.toHaveProperty("workspaceFailure");
  expect(projectTaskInterruption(issue, { run: { ...failedRun, errorCode: "unrelated_failure" }, agent, paused: false, approval: false }))
    .not.toHaveProperty("workspaceFailure");
});

it("says in the task that its saved commits could not be restored", () => {
  const failedRun = { ...run, errorCode: "setup_failed", error: "made-up private text", resultJson: { savedCommitsNotRestored: true } };
  const shown = projectTaskInterruption(issue, { run: failedRun, agent, paused: false, approval: false });
  expect(shown?.workspaceFailure?.message).toBe("Paperclip could not restore the saved commits of this task, so the agent did not start. Paperclip keeps the save.");
  expect(projectTaskInterruption(issue, { run: { ...failedRun, resultJson: { savedCommitsNotRestored: false } }, agent, paused: false, approval: false })).not.toHaveProperty("workspaceFailure");
});

describe("setup command failure presentation (CF1)", () => {
  const setupError = "Execution workspace provision command \"bash ./scripts/provision-worktree.sh\" failed: bash: ./scripts/provision-worktree.sh: No such file or directory";
  const setupRun = { ...run, errorCode: "setup_failed", error: setupError, resultJson: { setupCommandFailure: {
    step: "workspace_provision", command: "bash ./scripts/provision-worktree.sh", exitCode: 127,
    output: "bash: ./scripts/provision-worktree.sh: No such file or directory" } } };

  it("names the broken setup command on the task without changing retry authority", () => {
    const withCause = projectTaskInterruption(issue, { run: setupRun, agent, paused: false, approval: false });
    const withoutCause = projectTaskInterruption(issue, { run: { ...setupRun, error: "x", resultJson: null }, agent, paused: false, approval: false });
    expect(withCause).toMatchObject({ state: "failed", canRetry: true, userAction: null, setupFailure: {
      step: "workspace_provision", command: "bash ./scripts/provision-worktree.sh", exitCode: 127,
      message: "The project's workspace provision command \"bash ./scripts/provision-worktree.sh\" failed with exit code 127: bash: ./scripts/provision-worktree.sh: No such file or directory" } });
    const { setupFailure: _named, ...rest } = withCause!;
    expect(rest).toEqual(withoutCause);
    expect(withCause).not.toHaveProperty("workspaceFailure");
  });

  it("recognizes a setup failure recorded before the structured cause existed", () => {
    expect(projectTaskInterruption(issue, { run: { ...setupRun, resultJson: null }, agent, paused: false, approval: false }))
      .toMatchObject({ state: "failed", setupFailure: { step: "workspace_provision", command: "bash ./scripts/provision-worktree.sh",
        exitCode: null, output: "bash: ./scripts/provision-worktree.sh: No such file or directory" } });
  });

  it("keeps a transient setup retry scheduled and only adds the name", () => {
    const retrying = { ...setupRun, status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 60_000), scheduledRetryReason: "transient_failure" };
    const named = projectTaskInterruption(issue, { run: retrying, agent, paused: false, approval: false });
    const unnamed = projectTaskInterruption(issue, { run: { ...retrying, error: "x", resultJson: null }, agent, paused: false, approval: false });
    expect(named?.setupFailure?.command).toBe("bash ./scripts/provision-worktree.sh");
    const { setupFailure: _named, ...rest } = named!;
    expect(rest).toEqual(unnamed);
  });

  it("bounds the output tail and strips credentials from the command", () => {
    const noisy = { ...setupRun, resultJson: { setupCommandFailure: { step: "workspace_provision",
      command: "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 ./setup.sh --password hunter22", exitCode: 1,
      output: `${"x".repeat(5_000)}\nfinal line` } } };
    const failure = projectTaskInterruption(issue, { run: noisy, agent, paused: false, approval: false })?.setupFailure;
    expect(failure?.command).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(failure?.command).not.toContain("hunter22");
    expect(failure?.output?.length).toBeLessThanOrEqual(300);
    expect(failure?.output).toMatch(/final line$/);
  });

  it("recognizes older quoted and multiline commands", () => {
    for (const command of ['bash "./scripts/provision-worktree.sh"', "set -e\n./setup.sh"]) {
      expect(projectTaskInterruption(issue, { run: { ...setupRun, resultJson: null,
        error: `Execution workspace provision command "${command}" failed with exit code 2` }, agent, paused: false, approval: false })?.setupFailure)
        .toMatchObject({ command, exitCode: 2 });
    }
  });

  it("does not name setup for other failures or settled tasks", () => {
    expect(projectTaskInterruption(issue, { run: { ...setupRun, errorCode: "adapter_failed" }, agent, paused: false, approval: false }))
      .not.toHaveProperty("setupFailure");
    expect(projectTaskInterruption({ ...issue, status: "done" }, { run: setupRun, agent, paused: false, approval: false }))
      .not.toHaveProperty("setupFailure");
  });
});

function operatorStoppedRun() {
  return { ...run, status: "cancelled", runtimeMode: "native" as const, companyId: issue.companyId,
    nativeIssueId: issue.id, errorCode: "cancelled", resultJson: {
      cancelledByActorType: "user", cancelledByUserId: "board",
      executionCancellation: { state: "requested" },
      nativeCancellation: { schema: "paperclip.native-cancellation.v1", runId: run.id,
        companyId: issue.companyId, issueId: issue.id, scope: "run",
        reasonCode: "cancellation_run_only", dispatched: true, dispatchState: "acknowledged",
        intentAuditId: "intent", acknowledgementAuditId: "ack" },
    } };
}

describe("intentional native Stop presentation", () => {
  const workingIssue = { ...issue, status: "in_progress" };
  it("does not offer a failed-attempt Retry for an audited operator Stop that keeps its task in progress", () => {
    expect(projectTaskInterruption(workingIssue, { run: operatorStoppedRun(), agent, paused: false, approval: false }))
      .toMatchObject({ state: "resolved", canRetry: false, userAction: null });
    expect(workingIssue.status).toBe("in_progress");
  });

  it.each([{ runId: "foreign" }, { companyId: "foreign" }, { issueId: "foreign" },
    { dispatchState: "pending" }, { dispatched: false }, { acknowledgementAuditId: undefined },
    { intentAuditId: 123 }, { acknowledgementAuditId: {} },
    { scope: "subtree" }])("retains failure presentation without the matching operator receipt %j", change => {
    const stopped = operatorStoppedRun();
    expect(projectTaskInterruption(workingIssue, { run: { ...stopped, resultJson: { ...stopped.resultJson,
      nativeCancellation: { ...stopped.resultJson.nativeCancellation, ...change } } }, agent, paused: false, approval: false }))
      .toMatchObject({ state: "failed", canRetry: true });
  });

  it("keeps pause, approval, non-user cancellation and new input authoritative", () => {
    const stopped = operatorStoppedRun();
    expect(projectTaskInterruption(workingIssue, { run: stopped, agent, paused: true, approval: false }))
      .toMatchObject({ state: "waiting_for_user", userAction: "resume" });
    expect(projectTaskInterruption(workingIssue, { run: stopped, agent, paused: false, approval: true }))
      .toMatchObject({ state: "waiting_for_user", userAction: "approval" });
    expect(projectTaskInterruption(workingIssue, { run: { ...stopped, resultJson: {
      ...stopped.resultJson, cancelledByActorType: "system" } }, agent, paused: false, approval: false }))
      .toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(workingIssue, { run: stopped, agent, paused: false, approval: false,
      wait: { id: "new-input", requestedAt: new Date() } }))
      .toMatchObject({ state: "working", canRetry: false });
  });
});

describe("intentional legacy Stop presentation", () => {
  it("shows the acknowledged Stop of an unstarted retry before and after its old deadline", () => {
    const now = Date.now();
    const stopped = { ...run, runtimeMode: "legacy", status: "cancelled", errorCode: "cancelled",
      startedAt: null, finishedAt: new Date(now), scheduledRetryReason: "transient_failure", scheduledRetryAt: new Date(now + 30_000),
      resultJson: {
        cancellation: { source: "operator", expected: true, initiator: { type: "user" }, reason: "Stop", recordedAt: new Date(now).toISOString() },
        executionCancellation: { state: "acknowledged", proof: "cancelled_before_start" },
      } };
    const input = { run: stopped, agent, paused: false, approval: false };
    for (const at of [now, now + 40_000]) {
      expect(projectTaskInterruption(issue, input, at)).toMatchObject({
        state: "resolved", retryStoppedBeforeStart: true, nextRetryAt: null, canRetry: false,
      });
    }
    expect(projectTaskInterruption(issue, { ...input, approval: true }, now)).toMatchObject({ userAction: "approval" });
    expect(projectTaskInterruption(issue, { ...input, run: { ...stopped, status: "queued" } }, now)).toMatchObject({ state: "working" });
    expect(projectTaskInterruption(issue, { ...input, retryWait: {
      id: "retry", requestedAt: new Date(now), sourceRunId: stopped.id, preparationStatus: "failed",
    } }, now)).toMatchObject({ state: "failed", nextRetryAt: null });
    for (const change of [
      { startedAt: new Date(now) },
      { resultJson: { ...stopped.resultJson, executionCancellation: { state: "requested" } } },
      { resultJson: { ...stopped.resultJson, cancellation: { ...stopped.resultJson.cancellation, source: "provider" } } },
    ]) {
      expect(projectTaskInterruption(issue, { ...input, run: { ...stopped, ...change } }, now))
        .toMatchObject({ state: "failed", nextRetryAt: null });
    }
  });

  it("clears the failed-attempt notice only after the requested Stop is acknowledged", () => {
    const stopped = { ...run, runtimeMode: "legacy" as const, status: "cancelled", finishedAt: new Date(), resultJson: {
      cancellation: { source: "operator", expected: true, initiator: { type: "user" }, reason: "Stop", recordedAt: new Date().toISOString() },
      executionCancellation: { state: "acknowledged", proof: "preparation_settled" },
    } };
    const input = { run: stopped, agent, paused: false, approval: false };
    expect(projectTaskInterruption(issue, input)).toMatchObject({ state: "resolved", canRetry: false });
    expect(projectTaskInterruption(issue, { ...input, run: { ...stopped, resultJson: { ...stopped.resultJson,
      executionCancellation: { state: "requested" } } } })).toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(issue, { ...input, paused: true })).toMatchObject({ userAction: "resume" });
    expect(projectTaskInterruption(issue, { ...input, approval: true })).toMatchObject({ userAction: "approval" });
  });
});

it("offers no Retry for a run whose message was undone, until a new message waits behind it", () => {
  const undone = { ...run, status: "cancelled", undone: true };
  const input = { run: undone, agent, paused: false, approval: false };
  expect(projectTaskInterruption(issue, input)).toMatchObject({ state: "resolved", canRetry: false });
  expect(projectTaskInterruption(issue, { ...input, run: { ...undone, undone: false } })).toMatchObject({ state: "failed", canRetry: true });
  expect(projectTaskInterruption(issue, { ...input, wait: { id: "new-message", requestedAt: new Date(0) } }))
    .toMatchObject({ state: "failed" });
});

it("preserves a provider explanation on a failed task without changing retry authority", () => {
  const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup",
    category: "rate_limit", message: "API error: 429 This request would exceed your account's rate limit.",
    httpStatus: 429, retryability: "unknown" };
  const failedRun = { ...run, errorCode: "native_session_interrupted", resultJson: { providerFailure } };
  const presentation = projectTaskInterruption(issue, { run: failedRun, agent, paused: false, approval: false });
  expect(presentation).toMatchObject({ state: "failed", canRetry: true, providerFailure });
  expect(projectTaskInterruption({ ...issue, status: "done" }, { run: failedRun, agent, paused: false, approval: false }))
    .not.toHaveProperty("providerFailure");
});

it("shows a refused /swarm's plain reason without a Retry that would meet the same refusal", () => {
  const providerFailure = { schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "startup",
    category: "model_unavailable", retryability: "requires_action",
    message: "Swarm is not available with Gemini 4 Neon (Low) yet, so nothing was changed: choose another model for this agent, such as Gemini 4 Argon, and send /swarm again." };
  const refused = { ...run, errorCode: "antigravity_swarm_unavailable", error: providerFailure.message, resultJson: { providerFailure } };
  expect(projectTaskInterruption(issue, { run: refused, agent, paused: false, approval: false }))
    .toMatchObject({ state: "failed", canRetry: false, providerFailure });
  // A swarm verification failure that may not repeat keeps its Retry.
  const mismatch = { ...providerFailure, category: "unknown", retryability: "unknown", message: "Swarm stopped before it started: the provider did not confirm auto mode. Nothing was changed." };
  expect(projectTaskInterruption(issue, { run: { ...refused, resultJson: { providerFailure: mismatch } }, agent, paused: false, approval: false }))
    .toMatchObject({ state: "failed", canRetry: true });
});

it("asks for billing action for an exhausted provider quota without inventing a retry time", () => {
  const failed = { ...run, errorCode: "native_provider_usage_limit", resultJson: { providerFailure: {
    schema: "paperclip.provider-failure.v1", provider: "openai", phase: "turn",
    category: "quota_exhausted", providerCode: "insufficient_quota", message: "Check your plan and billing details.",
    retryability: "requires_action",
  } } };
  const input = { run: failed, agent, paused: false, approval: false };
  expect(projectTaskInterruption(issue, input)).toMatchObject({ state: "waiting_for_user", responsibility: "user",
    userAction: "provider_billing", nextRetryAt: null });
  expect(projectTaskInterruption(issue, { ...input, paused: true })).toMatchObject({ userAction: "resume" });
  expect(projectTaskInterruption(issue, { ...input, approval: true })).toMatchObject({ userAction: "approval" });
  expect(projectTaskInterruption(issue, { ...input, run: { ...failed, resultJson: { providerFailure: {
    ...failed.resultJson.providerFailure, retryAt: new Date(Date.now() + 60_000).toISOString(),
  } } } })).not.toMatchObject({ userAction: "provider_billing" });
});

it("projects uncarded authentication and permission failures as user-owned without automatic retry", () => {
  const providerFailure = {
    schema: "paperclip.provider-failure.v1",
    provider: "anthropic",
    phase: "turn",
    category: "authentication",
    message: "Not logged in · Please run /login",
    retryability: "requires_action",
  };
  const failed = { ...run, errorCode: "adapter_failed", livenessState: "failed", resultJson: { providerFailure } };
  const input = { run: failed, agent, paused: false, approval: false };
  expect(projectTaskInterruption(issue, input)).toMatchObject({
    state: "waiting_for_user",
    responsibility: "user",
    userAction: "reconnect",
    canRetry: true,
    nextRetryAt: null,
    providerFailure,
  });
  expect(projectTaskInterruption(issue, { ...input, paused: true })).toMatchObject({ userAction: "resume" });
  expect(projectTaskInterruption(issue, { ...input, approval: true })).toMatchObject({ userAction: "approval" });
  // When an inline connection card owns recovery (livenessState === "blocked"), manual Retry stays off.
  expect(projectTaskInterruption(issue, { ...input, run: { ...failed, livenessState: "blocked" } }))
    .toMatchObject({ state: "waiting_for_user", responsibility: "user", userAction: "reconnect", canRetry: false });
  // Non-AI-signin refusals (403 permission denials and sandbox credentials) keep Retry without prescribing AI account reconnect.
  expect(projectTaskInterruption(issue, {
    ...input,
    run: { ...failed, resultJson: { providerFailure: { ...providerFailure, category: "permission", message: "403 Forbidden" } } },
  })).toMatchObject({ state: "failed", userAction: null, canRetry: true, nextRetryAt: null });
  expect(projectTaskInterruption(issue, {
    ...input,
    run: { ...failed, resultJson: { providerFailure: { ...providerFailure, provider: "sandbox", message: "Sandbox credentials rejected" } } },
  })).toMatchObject({ state: "failed", userAction: null, canRetry: true, nextRetryAt: null });
});

describe("task project-access interruption", () => {
  it("explains a project denial without offering a futile retry", () => {
    expect(projectTaskInterruption(issue, { run, agent, paused: false, approval: false })).toMatchObject({
      state: "waiting_for_user", responsibility: "user", userAction: "project_access", canRetry: false,
      projectAccess: { agentId: "agent", projectId: "22222222-2222-4222-8222-222222222222", ready: false },
    });
  });

  it("projects the historical setup denial without requiring another failed run", () => {
    expect(projectTaskInterruption(issue, { run: { ...run, errorCode: "setup_failed",
      error: "Project is outside this low-trust boundary.", resultJson: null }, agent, paused: false, approval: false }))
      .toMatchObject({ userAction: "project_access", canRetry: false });
  });

  it("offers an explicit retry after the project is added, without changing the failed run", () => {
    expect(projectTaskInterruption(issue, { run, agent, projectAccessAllowed: true, paused: false, approval: false }))
      .toMatchObject({ state: "failed", canRetry: true, projectAccess: { ready: true } });
    expect(run.status).toBe("failed");
  });

  it("shows an accepted retry as working after access is repaired", () => {
    const input = { run, agent, paused: false, approval: false, wait: { id: "request", requestedAt: new Date() } };
    expect(projectTaskInterruption(issue, { ...input, projectAccessAllowed: true }))
      .toMatchObject({ state: "working", canRetry: false });
    expect(projectTaskInterruption(issue, { ...input, projectAccessAllowed: true })).not.toHaveProperty("projectAccess");
    expect(projectTaskInterruption(issue, { ...input, projectAccessAllowed: false }))
      .toMatchObject({ state: "waiting_for_user", userAction: "project_access", canRetry: false });
  });

  it("does not reinterpret unrelated failures or an old assignee's denial", () => {
    for (const otherRun of [
      { ...run, errorCode: "setup_failed", error: "Disk full", resultJson: null },
      { ...run, agentId: "previous-agent" },
    ]) {
      expect(projectTaskInterruption(issue, { run: otherRun, agent, paused: false, approval: false }))
        .not.toHaveProperty("projectAccess");
    }
  });

  it("surfaces a human project-access approval card for private project access denials", () => {
    const privateDenial = {
      ...run,
      error: "Project is private and the actor is not an access member.",
      resultJson: { projectAccessDenied: { projectId: issue.projectId, reason: "private_project" } },
    };
    const pending = projectTaskInterruption(issue, {
      run: privateDenial,
      agent,
      paused: false,
      approval: false,
      projectAccessAllowed: false,
      projectAccessProjectId: issue.projectId,
    });
    expect(pending).toMatchObject({
      responsibility: "user",
      state: "waiting_for_user",
      userAction: "project_access",
      canRetry: false,
      projectAccess: {
        agentId: issue.assigneeAgentId,
        projectId: issue.projectId,
        ready: false,
        reason: "private_project",
      },
    });
    // Once access is granted, the card marks access ready and enables Retry.
    const ready = projectTaskInterruption(issue, {
      run: privateDenial,
      agent,
      paused: false,
      approval: false,
      projectAccessAllowed: true,
      projectAccessProjectId: issue.projectId,
    });
    expect(ready).toMatchObject({
      state: "failed",
      canRetry: true,
      projectAccess: {
        agentId: issue.assigneeAgentId,
        projectId: issue.projectId,
        ready: true,
        reason: "private_project",
      },
    });
    // An old assignee's private project denial does not blame the new assignee.
    expect(projectTaskInterruption(issue, { run: { ...privateDenial, agentId: "previous-agent" }, agent, paused: false, approval: false }))
      .not.toHaveProperty("projectAccess");
    // Active work and higher-priority user gates still win over the failed run card.
    expect(projectTaskInterruption(issue, { run: privateDenial, agent, paused: false, approval: true }))
      .toMatchObject({ userAction: "approval" });
    expect(projectTaskInterruption(issue, { run: privateDenial, agent, paused: true, approval: false }))
      .toMatchObject({ userAction: "resume" });
  });

  it("explains workspace_provider_failed credential failures instead of falling back to the generic failure message", () => {
    const credentialFailure = {
      ...run,
      errorCode: "workspace_provider_failed",
      error: "Workspace storage provider cannot use the project's Git credential; reconnect it before retrying",
      resultJson: {
        workspaceProviderFailure: {
          kind: "provider",
          reason: "credential_unavailable",
          retryable: false,
        },
      },
    };
    expect(projectTaskInterruption(issue, { run: credentialFailure, agent, paused: false, approval: false }))
      .toMatchObject({
        state: "failed",
        canRetry: true,
        retryWait: {
          reason: "workspace_provider_failed:credential_unavailable",
          message: expect.stringContaining("Git credential"),
        },
      });
    // Raw/unrecognized provider reasons never leak into task interruption messages.
    expect(projectTaskInterruption(issue, {
      run: {
        ...credentialFailure,
        error: "raw secret provider error",
        resultJson: { workspaceProviderFailure: { kind: "provider", reason: "unknown_raw", retryable: false } },
      },
      agent,
      paused: false,
      approval: false,
    })).not.toHaveProperty("retryWait");
  });

  it("explains github_auth_required and github_repo_not_accessible failures instead of showing a generic retry banner", () => {
    const githubAuthRun = {
      ...run,
      errorCode: "github_auth_required",
      error: "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=auth_failed exit=128 program=git",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        connectionFailure: {
          schemaVersion: 1,
          provider: "git",
          operation: "clone",
          reason: "authentication_failed",
        },
      },
    };
    expect(projectTaskInterruption(issue, { run: githubAuthRun, agent, paused: false, approval: false }))
      .toMatchObject({
        state: "failed",
        canRetry: true,
        retryWait: {
          reason: "github_auth_required",
          message: expect.stringContaining("GitHub"),
        },
      });
    const repoNotAccessibleRun = { ...githubAuthRun, errorCode: "github_repo_not_accessible" };
    expect(projectTaskInterruption(issue, { run: repoNotAccessibleRun, agent, paused: false, approval: false }))
      .toMatchObject({
        state: "failed",
        canRetry: true,
        retryWait: {
          reason: "github_repo_not_accessible",
          message: expect.stringContaining("GitHub"),
        },
      });
    // Old assignee failures do not blame the current assignee.
    expect(projectTaskInterruption(issue, { run: { ...githubAuthRun, agentId: "previous-agent" }, agent, paused: false, approval: false }))
      .not.toHaveProperty("retryWait");
    // Higher-priority user gates still win over the failed run banner.
    expect(projectTaskInterruption(issue, { run: githubAuthRun, agent, paused: false, approval: true }))
      .toMatchObject({ userAction: "approval" });
    expect(projectTaskInterruption(issue, { run: githubAuthRun, agent, paused: true, approval: false }))
      .toMatchObject({ userAction: "resume" });
  });

  it("keeps approval, pause, running and completed states authoritative", () => {
    expect(projectTaskInterruption(issue, { run, agent, paused: false, approval: true })).toMatchObject({ userAction: "approval" });
    expect(projectTaskInterruption(issue, { run, agent, paused: true, approval: false })).toMatchObject({ userAction: "resume" });
    expect(projectTaskInterruption(issue, { run: { ...run, status: "running" }, agent, paused: false, approval: false }))
      .toMatchObject({ state: "working" });
    expect(projectTaskInterruption({ ...issue, status: "done" }, { run, agent, paused: false, approval: false }))
      .toMatchObject({ state: "resolved" });
  });
});

describe("saved-work recovery step", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const failed = { ...run, errorCode: "setup_failed", resultJson: null };
  const system = (phase: string, state: string, nextAttemptAt: number | null) => ({
    schema: "paperclip.system-recovery.v1", policyVersion: 1, sourceRunId: "33333333-3333-4333-8333-333333333333", revision: 3,
    generationId: "44444444-4444-4444-8444-444444444444", intentId: null, phase, state, attemptId: null, attempts: 2,
    retriesUsed: 1, firstFailureAt: now - 60_000, nextAttemptAt, deadlineAt: now + 600_000, providerCooldownAt: null,
    failure: null, preservationOperationIds: [], freshAttemptRunId: null });
  const action = (evidence: Record<string, unknown>) => ({ evidence }) as never;

  it("names the step a scheduled recovery will retry", () => {
    expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false,
      action: action({ systemRecovery: system("verify_execution", "scheduled", now + 30_000) }) }, now))
      .toMatchObject({ state: "retry_scheduled", recoveryStep: "checking_previous_run" });
  });

  it("names the step a running recovery is on", () => {
    expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false,
      action: action({ systemRecovery: system("preserve_files", "running", null), systemRecoveryActiveAt: now - 1_000 }) }, now))
      .toMatchObject({ state: "working", recoveryStep: "saving_previous_files" });
  });

  it("names recovery over a pending chat preparation and keeps failed preparation authoritative", () => {
    const wait = { id: "retry", requestedAt: new Date(now), sourceRunId: failed.id, preparationStatus: "issued", preparationRetryAt: now + 250 };
    const running = action({ systemRecovery: system("preserve_files", "running", null), systemRecoveryActiveAt: now - 1_000 });
    expect(projectTaskInterruption(issue, { run: failed, agent, wait, paused: false, approval: false, action: running }, now))
      .toMatchObject({ state: "working", recoveryStep: "saving_previous_files" });
    const scheduled = action({ systemRecovery: system("verify_execution", "scheduled", now + 30_000) });
    expect(projectTaskInterruption(issue, { run: failed, agent, wait, paused: false, approval: false, action: scheduled }, now))
      .toMatchObject({ state: "retry_scheduled", recoveryStep: "checking_previous_run", canRetry: false });
    expect(projectTaskInterruption(issue, { run: failed, agent, paused: false, approval: false, action: scheduled }, now))
      .toMatchObject({ state: "retry_scheduled", canRetry: true });
    expect(projectTaskInterruption(issue, { run: failed, agent, wait: { ...wait, preparationStatus: "failed" },
      paused: false, approval: false, action: running }, now)).toMatchObject({ state: "failed" });
    expect(projectTaskInterruption(issue, { run: failed, agent, wait, paused: false, approval: false }, now))
      .toMatchObject({ state: "retry_scheduled", nextRetryAt: new Date(now + 250).toISOString() });
  });

  it("does not name a step for an ordinary scheduled retry", () => {
    const scheduled = projectTaskInterruption(issue, { run: { ...failed, status: "scheduled_retry", scheduledRetryAt: new Date(now + 30_000) }, agent,
      paused: false, approval: false }, now);
    expect(scheduled).toMatchObject({ state: "retry_scheduled", canRetry: false });
    expect(scheduled).not.toHaveProperty("recoveryStep");
  });
});

describe("scheduled resource wait presentation", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const waiting = { ...run, status: "scheduled_retry", errorCode: null, resultJson: null,
    scheduledRetryReason: "workspace_busy", scheduledRetryAt: new Date(now - 60_000) };

  it("keeps an overdue workspace wait out of the failed-attempt UI", () => {
    expect(projectTaskInterruption(issue, { run: waiting, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "working", canRetry: false });
  });

  it("keeps failure retries, user gates and failed Retry preparation authoritative", () => {
    expect(projectTaskInterruption(issue, { run: { ...waiting, scheduledRetryReason: "transient_failure",
      scheduledRetryAt: new Date(now - 10 * 60_000) }, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(issue, { run: waiting, agent, paused: true, approval: false }, now))
      .toMatchObject({ state: "waiting_for_user", userAction: "resume" });
    expect(projectTaskInterruption(issue, { run: waiting, agent, paused: false, approval: false,
      retryWait: { id: "retry", sourceRunId: run.id, requestedAt: new Date(now), preparationStatus: "failed" } }, now))
      .toMatchObject({ state: "failed", canRetry: true });
  });
});

describe("saved Retry held by dependencies", () => {
  const failedRun = { ...run, status: "failed", errorCode: "native_session_interrupted", resultJson: {} };
  const retryWait = { id: "retry", requestedAt: new Date(0), sourceRunId: "run" };
  const project = (retryDependencies: { count: number; blocked: boolean; cancelled: boolean; savingFilesOnly: boolean }) =>
    projectTaskInterruption(issue, { run: failedRun, agent, retryWait, paused: false, approval: false, retryDependencies });

  it.each([
    [{ count: 1, blocked: true, cancelled: false, savingFilesOnly: false }, "Retry or unblock it"],
    [{ count: 1, blocked: false, cancelled: true, savingFilesOnly: false }, "Remove or replace that dependency"],
    [{ count: 1, blocked: false, cancelled: false, savingFilesOnly: true }, "to save its files"],
    [{ count: 2, blocked: false, cancelled: false, savingFilesOnly: false }, "to finish"],
  ])("names what the saved Retry waits on (%o)", (dependencies, text) => {
    const presentation = project(dependencies);
    expect(presentation).toMatchObject({ state: "working", canRetry: false, intentId: "retry",
      retryWait: { reason: "dependency_blocked" } });
    expect(presentation?.retryWait?.message).toContain(text);
  });
});

describe("setup command failure evidence", () => {
  it("removes a registered secret that crosses the output cut before shortening", async () => {
    const { setupCommandFailureResultJson } = await import("./workspace-setup-command-failure.js");
    const secret = "registered-private-value-0123456789";
    const failure = Object.assign(new Error("setup failed"), { step: "workspace_provision", command: "./setup.sh", exitCode: 1,
      // The cut keeps the last 299 characters; it lands inside the secret.
      output: `${secret}${"y".repeat(299 - 10)}` });
    const recorded = setupCommandFailureResultJson(failure, [secret]);
    expect(recorded).toMatchObject({ setupCommandFailure: { step: "workspace_provision", exitCode: 1 } });
    const text = JSON.stringify(recorded);
    for (let index = 0; index + 8 <= secret.length; index += 1) expect(text).not.toContain(secret.slice(index, index + 8));
  });
});

describe("saved result that ran out of finalization retries", () => {
  const review = { ...issue, status: "in_review" };
  const succeeded = { ...run, status: "succeeded", runtimeMode: "native" as const, errorCode: null, resultJson: null };

  it("offers Retry for a succeeded run whose accepted result could not be finalized", () => {
    expect(projectTaskInterruption(review, { run: { ...succeeded, nativeFinalizationRetry: true }, agent,
      paused: false, approval: false })).toMatchObject({ state: "failed", canRetry: true, observedRunId: "run" });
  });

  it("shows the saved result being applied after Retry", () => {
    expect(projectTaskInterruption(review, { run: { ...succeeded, nativeFinalizationRetryPending: true }, agent,
      paused: false, approval: false })).toMatchObject({ state: "working", canRetry: false, recoveryStep: "finishing_recovery" });
  });

  it("keeps ordinary succeeded and failed runs unchanged", () => {
    expect(projectTaskInterruption(review, { run: succeeded, agent, paused: false, approval: false }))
      .toMatchObject({ state: "resolved", canRetry: false });
    expect(projectTaskInterruption(review, { run: { ...succeeded, status: "failed", errorCode: "adapter_failed" }, agent,
      paused: false, approval: false })).toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption({ ...review, status: "done" }, { run: { ...succeeded, nativeFinalizationRetry: true },
      agent, paused: false, approval: false })).toMatchObject({ state: "resolved", canRetry: false });
  });
});

// Remote native run shape: the provider turn completed and its work was
// saved, then a same-run recovery was refused by the cleanup gate. The task
// showed "Couldn't finish this attempt" with a Retry the server refuses (409).
describe("native cleanup quarantine presentation", () => {
  const quarantined = { ...run, runtimeMode: "native" as const, errorCode: "native_session_cleanup_quarantined",
    error: "native_session_cleanup_quarantined: prior session cleanup requires operator recovery; verify its retained process ownership and checkpoint before a controlled restart. Clearing a task session does not resolve this quarantine.",
    resultJson: null, finishedAt: new Date("2026-11-10T14:39:31.873Z") };

  it("shows the task's blocker wait, not a failed attempt, after a completed turn", () => {
    expect(projectTaskInterruption(issue, { run: { ...quarantined, completedTurnCleanup: true }, agent,
      waitingOnBlockers: true, paused: false, approval: false })).toMatchObject({ state: "resolved", canRetry: false });
  });

  it("waits without Retry while an owner settles the gate", () => {
    for (const completedTurnCleanup of [true, false]) {
      const presentation = projectTaskInterruption(issue, { run: { ...quarantined, completedTurnCleanup }, agent,
        cleanupSettling: true, paused: false, approval: false });
      expect(presentation).toMatchObject({ state: "failed", canRetry: false, retryWait: { reason: "cleanup_quarantined" } });
      expect(presentation?.retryWait?.message).not.toMatch(/operator|admin/i);
    }
    const preparation = { id: "retry", requestedAt: new Date(0), sourceRunId: quarantined.id, preparationStatus: "failed" };
    expect(projectTaskInterruption(issue, { run: quarantined, agent, retryWait: preparation, cleanupSettling: true,
      paused: false, approval: false })).toMatchObject({ canRetry: false });
  });

  it("offers Retry when nothing settles the gate by itself (s9107 t04/t05)", () => {
    // An operator-required gate, or one lost with a restarted process, has no
    // owner. Waiting would never end, so Retry is the way forward.
    for (const completedTurnCleanup of [true, false]) {
      const presentation = projectTaskInterruption(issue, { run: { ...quarantined, completedTurnCleanup }, agent,
        paused: false, approval: false });
      expect(presentation).toMatchObject({ state: "failed", canRetry: true });
      expect(presentation).not.toHaveProperty("retryWait");
    }
  });

  it("never leaves a failed task without Retry, a scheduled retry or a settling owner", () => {
    // Invariant: a failed presentation without Retry must name a wait that an
    // owner is settling. Enumerate the quarantine-related inputs.
    const waits = [undefined, ...["cleanup_quarantined", "local_cleanup", "execution_settling"].map(reason =>
      ({ id: "retry", requestedAt: new Date(0), sourceRunId: quarantined.id, executionWaitReason: reason }))];
    for (const completedTurnCleanup of [true, false]) for (const wait of waits) for (const settling of [true, false]) {
      const presentation = projectTaskInterruption(issue, { run: { ...quarantined, completedTurnCleanup }, agent,
        retryWait: wait, cleanupSettling: settling, paused: false, approval: false });
      if (presentation?.state !== "failed" || presentation.canRetry) continue;
      expect(presentation.retryWait, JSON.stringify({ completedTurnCleanup, wait: wait?.executionWaitReason, settling }))
        .toBeDefined();
      if (presentation.retryWait?.reason === "cleanup_quarantined") expect(settling).toBe(true);
    }
  });

  it("keeps Retry for ordinary failed native attempts", () => {
    expect(projectTaskInterruption(issue, { run: { ...quarantined, errorCode: "native_session_interrupted" }, agent,
      paused: false, approval: false })).toMatchObject({ state: "failed", canRetry: true });
  });
});

describe("automatic scheduled retry", () => {
  const now = Date.parse("2026-11-12T23:00:00Z");
  const scheduled = { ...run, status: "scheduled_retry", runtimeMode: "legacy", errorCode: null, resultJson: null,
    scheduledRetryReason: "transient_failure", scheduledRetryAt: new Date(now + 60_000) };

  it("shows a pending transient-failure retry as scheduled without a competing Retry", () => {
    expect(projectTaskInterruption(issue, { run: scheduled, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "retry_scheduled", canRetry: false, nextRetryAt: new Date(now + 60_000).toISOString() });
  });

  it.each(["transient_failure", "native_environment_blocker"])(
    "keeps a just-due %s retry working while the dispatcher promotes it", scheduledRetryReason => {
      for (const overdueMs of [0, 1_000, 30_000, 119_000]) {
        expect(projectTaskInterruption({ ...issue, status: "in_progress" }, { run: { ...scheduled, runtimeMode: "native",
          scheduledRetryReason, scheduledRetryAt: new Date(now - overdueMs) }, agent, paused: false, approval: false }, now))
          .toMatchObject({ state: "working", canRetry: false });
      }
    });

  it("offers Retry once the scheduled retry is past due with nothing else pending", () => {
    expect(projectTaskInterruption(issue, { run: { ...scheduled, scheduledRetryAt: new Date(now - 10 * 60_000) }, agent,
      paused: false, approval: false }, now)).toMatchObject({ state: "failed", canRetry: true });
  });

  it("offers Retry once the scheduled retries are exhausted", () => {
    expect(projectTaskInterruption(issue, { run: { ...scheduled, status: "failed", errorCode: "transient_failure_retry_exhausted",
      scheduledRetryAt: new Date(now - 60_000) }, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "failed", canRetry: true });
  });
});

describe("hand-off of a run that failed before any provider work", () => {
  const now = Date.parse("2026-11-13T15:08:12Z");
  const failedWithErrorCode = { ...run, runtimeMode: "native" as const, errorCode: "native_predecessor_retirement_unproven", finishedAt: new Date(now - 3_000),
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };
  const failed = { ...run, runtimeMode: "native" as const, errorCode: "adapter_failed", finishedAt: new Date(now - 3_000),
    resultJson: { failureCause: "native_predecessor_retirement_unproven", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };
  const inProgress = { ...issue, status: "in_progress" };

  it("shows the task as working while its fresh-sandbox continuation is being queued", () => {
    expect(projectTaskInterruption(inProgress, { run: failedWithErrorCode, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "working", canRetry: false, recheckAfterMs: 27_000 });
    for (const failureCause of ["native_predecessor_retirement_unproven", "native_failed_before_provider_turn"]) {
      expect(projectTaskInterruption(inProgress, { run: { ...failed, resultJson: { ...failed.resultJson, failureCause } },
        agent, paused: false, approval: false }, now)).toMatchObject({ state: "working", canRetry: false });
    }
  });

  it("keeps the task working after the fallback is recorded while its continuation is still being scheduled", () => {
    const recorded = { ...failedWithErrorCode, resultJson: { ...failedWithErrorCode.resultJson, predecessorRetirementFallback: { version: 1, providerWorkStarted: false } } };
    expect(projectTaskInterruption(inProgress, { run: recorded, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "working", canRetry: false });
  });

  it("offers Retry when the continuation was refused or never queued", () => {
    const refused = { ...failedWithErrorCode, resultJson: { ...failedWithErrorCode.resultJson, predecessorRetirementFallback: { version: 1, providerWorkStarted: false },
      continuationScheduling: "refused" } };
    expect(projectTaskInterruption(inProgress, { run: refused, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "failed", canRetry: true });
    expect(projectTaskInterruption(inProgress, { run: { ...failedWithErrorCode, finishedAt: new Date(now - 31_000) }, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "failed", canRetry: true });
  });

  it("hides the failed-attempt banner when a zero-provider-work fallback was suppressed by a task-owned wait gate", () => {
    const inReview = { ...issue, status: "in_review" };
    const suppressed = {
      ...failedWithErrorCode,
      resultJson: {
        ...failedWithErrorCode.resultJson,
        predecessorRetirementFallback: { version: 1, providerWorkStarted: false },
        continuationScheduling: "refused",
        preDispatchTaskWait: { version: 1, providerWorkStarted: false, errorCode: "issue_waiting_for_response" },
      },
    };
    expect(projectTaskInterruption(inReview, { run: suppressed, agent, paused: false, approval: false }, now))
      .toMatchObject({ state: "resolved", canRetry: false });
  });

  it("surfaces previous_run_cleanup_required on a queued run instead of showing working or move_forward", () => {
    const queuedRun = { ...run, status: "queued" as const, finishedAt: null };
    expect(projectTaskInterruption(inProgress, {
      run: queuedRun,
      agent,
      paused: false,
      approval: false,
      predecessorCleanupRequired: true,
      waitingContinuation: { queuedAt: now - 600_000, personRequested: false },
    }, now)).toMatchObject({
      state: "failed",
      canRetry: false,
      retryWait: {
        reason: "previous_run_cleanup_required",
        message: expect.stringContaining("cleanup did not finish automatically"),
      },
    });
    expect(projectTaskInterruption(inProgress, {
      run: queuedRun,
      agent,
      paused: false,
      approval: false,
      predecessorCleanupRequired: false,
    }, now)).toMatchObject({ state: "working", canRetry: false });
  });
});

describe("missing low-trust boundary setup failure", () => {
  it.each([
    ["typed error code", { errorCode: "missing_low_trust_boundary_scope", error: "Low-trust review requires a concrete project, root issue, or issue-id boundary." }],
    ["historical setup_failed", { errorCode: "setup_failed", error: "Low-trust review requires a concrete project, root issue, or issue-id boundary." }],
  ])("surfaces actionable agent-settings guidance for %s", (_label, failure) => {
    const presentation = projectTaskInterruption(issue, {
      run: { ...run, status: "failed", ...failure },
      agent,
      paused: false,
      approval: false,
    });
    expect(presentation).toMatchObject({
      state: "failed",
      canRetry: true,
      retryWait: {
        reason: "missing_low_trust_boundary_scope",
      },
    });
    expect(presentation?.retryWait?.message).toMatch(/low-trust review/i);
    expect(presentation?.retryWait?.message).toMatch(/boundary|Standard/i);
  });

  it("preserves pending Retry working state after a missing-boundary failure", () => {
    const now = Date.parse("2026-12-08T20:15:00Z");
    const presentation = projectTaskInterruption(issue, {
      run: {
        ...run,
        status: "failed",
        errorCode: "missing_low_trust_boundary_scope",
        error: "Low-trust review requires a concrete project, root issue, or issue-id boundary.",
      },
      agent,
      wait: { id: "retry-1", requestedAt: new Date(now - 2_000), sourceRunId: run.id },
      paused: false,
      approval: false,
    }, now);
    expect(presentation).toMatchObject({ state: "working", canRetry: false });
  });
});

describe("repaired AI authentication failure presentation", () => {
  const providerFailure = {
    schema: "paperclip.provider-failure.v1",
    provider: "anthropic",
    phase: "turn",
    category: "authentication",
    retryability: "requires_action",
    message: "Not logged in · Please run /login",
  };
  const authFailedRun = {
    ...run,
    status: "failed",
    errorCode: "native_provider_terminal_failed",
    livenessState: "blocked",
    resultJson: { providerFailure },
  };

  it("dismisses stale provider authentication warnings once the AI connection intent for the run is accepted", () => {
    expect(projectTaskInterruption(issue, {
      run: authFailedRun,
      agent,
      paused: false,
      approval: false,
    })).toMatchObject({
      responsibility: "user",
      state: "waiting_for_user",
      userAction: "reconnect",
      providerFailure,
    });

    const repaired = projectTaskInterruption(issue, {
      run: authFailedRun,
      agent,
      paused: false,
      approval: false,
      aiAuthenticationRepaired: true,
    } as never);
    expect(repaired).toMatchObject({
      responsibility: "system",
      state: "resolved",
      canRetry: false,
      userAction: null,
    });
    expect(repaired?.providerFailure).toBeUndefined();
  });

  it("keeps current pause, budget, approval, and question gates authoritative without the stale auth banner", () => {
    for (const [extra, expectedAction] of [
      [{ paused: true }, "resume"],
      [{ agent: { status: "paused", pauseReason: "budget" } }, "budget"],
      [{ approval: true }, "approval"],
      [{ question: true }, "question"],
    ] as const) {
      const presentation = projectTaskInterruption(issue, {
        run: authFailedRun,
        agent,
        paused: false,
        approval: false,
        aiAuthenticationRepaired: true,
        ...extra,
      } as never);
      expect(presentation).toMatchObject({
        responsibility: "user",
        state: "waiting_for_user",
        userAction: expectedAction,
      });
      expect(presentation?.providerFailure).toBeUndefined();
    }
  });

  it("keeps unfinished file recovery and Retry visible without the stale auth warning", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    const retainedFilesRun = {
      ...authFailedRun,
      resultJson: {
        providerFailure,
        workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" },
      },
    };
    const system = (state: string, nextAttemptAt: number | null) => ({
      schema: "paperclip.system-recovery.v1",
      policyVersion: 1,
      sourceRunId: "33333333-3333-4333-8333-333333333333",
      revision: 1,
      generationId: "44444444-4444-4444-8444-444444444444",
      intentId: null,
      phase: "preserve_files",
      state,
      attemptId: null,
      attempts: 1,
      retriesUsed: 0,
      firstFailureAt: now - 30_000,
      nextAttemptAt,
      deadlineAt: now + 600_000,
      providerCooldownAt: null,
      failure: null,
      preservationOperationIds: [],
      freshAttemptRunId: null,
    });

    const retainedOnly = projectTaskInterruption(issue, {
      run: retainedFilesRun, agent, paused: false, approval: false, aiAuthenticationRepaired: true,
    } as never, now);
    expect(retainedOnly).toMatchObject({ responsibility: "system", state: "failed", canRetry: true, userAction: null });
    expect(retainedOnly?.providerFailure).toBeUndefined();

    const runningRecovery = projectTaskInterruption(issue, {
      run: retainedFilesRun, agent, paused: false, approval: false, aiAuthenticationRepaired: true,
      action: { evidence: { systemRecovery: system("running", null), systemRecoveryActiveAt: now - 1_000 } } as never,
    } as never, now);
    expect(runningRecovery).toMatchObject({ responsibility: "system", state: "working", recoveryStep: "saving_previous_files" });
    expect(runningRecovery?.providerFailure).toBeUndefined();

    const scheduledRecovery = projectTaskInterruption(issue, {
      run: retainedFilesRun, agent, paused: false, approval: false, aiAuthenticationRepaired: true,
      action: { evidence: { systemRecovery: system("scheduled", now + 30_000) } } as never,
    } as never, now);
    expect(scheduledRecovery).toMatchObject({
      responsibility: "system", state: "retry_scheduled", recoveryStep: "saving_previous_files", canRetry: true,
    });
    expect(scheduledRecovery?.providerFailure).toBeUndefined();

    const exhaustedRecovery = projectTaskInterruption(issue, {
      run: authFailedRun, agent, paused: false, approval: false, aiAuthenticationRepaired: true,
      action: { evidence: { systemRecovery: system("exhausted", null) } } as never,
    } as never, now);
    expect(exhaustedRecovery).toMatchObject({ responsibility: "system", state: "failed", canRetry: true });
    expect(exhaustedRecovery?.providerFailure).toBeUndefined();
  });
});

describe("workspace storage environment incompatibility presentation", () => {
  it.each([
    [
      "project_storage_environment_incompatible",
      "The agent did not start because the project that stores this task's files uses workspace storage that the agent's environment cannot use.",
      "Assign the task to an agent whose environment can use this project's workspace storage, or choose a workspace from a project for this agent's environment, then press Retry.",
    ],
    [
      "remote_workspace_environment_incompatible",
      "The agent did not start because this task's saved workspace is kept in remote workspace storage, and the agent's environment cannot use it.",
      "Assign the task to an agent whose environment can use this saved workspace, or change this agent's environment, then press Retry.",
    ],
  ])("surfaces actionable workspace guidance for %s instead of a generic failure", (reason, bodyFragment, actionFragment) => {
    const failedRun = {
      ...run,
      status: "failed" as const,
      errorCode: "configuration_incomplete",
      error: "This project's workspace storage (Core / local) does not support the environment \"Agent Computer\".",
      resultJson: {
        configurationIncomplete: {
          reason,
          actionUrl: `/agents/${run.agentId}/runtime`,
        },
      },
    };
    const presentation = projectTaskInterruption(issue, {
      run: failedRun,
      agent,
      paused: false,
      approval: false,
    });
    expect(presentation).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      retryWait: { reason },
    });
    expect(presentation?.retryWait?.message).toContain(bodyFragment);
    expect(presentation?.retryWait?.message).toContain(actionFragment);
    for (const status of ["done", "cancelled"] as const) {
      expect(projectTaskInterruption({ ...issue, status }, {
        run: failedRun,
        agent,
        paused: false,
        approval: false,
      })).toMatchObject({ state: "resolved", canRetry: false });
    }
  });

  it("preserves pending Retry working state after a workspace storage incompatibility failure", () => {
    const now = Date.parse("2026-12-10T04:30:00Z");
    const presentation = projectTaskInterruption(issue, {
      run: {
        ...run,
        status: "failed",
        errorCode: "configuration_incomplete",
        resultJson: {
          configurationIncomplete: {
            reason: "project_storage_environment_incompatible",
          },
        },
      },
      agent,
      wait: { id: "retry-1", requestedAt: new Date(now - 2_000), sourceRunId: run.id },
      paused: false,
      approval: false,
    }, now);
    expect(presentation).toMatchObject({ state: "working", canRetry: false });
  });

  it("ignores unrelated configuration_incomplete reasons and non-configuration error codes", () => {
    expect(projectTaskInterruption(issue, {
      run: {
        ...run,
        status: "failed",
        errorCode: "configuration_incomplete",
        resultJson: { configurationIncomplete: { reason: "unknown_reason" } },
      },
      agent,
      paused: false,
      approval: false,
    })).not.toHaveProperty("retryWait");
    expect(projectTaskInterruption(issue, {
      run: {
        ...run,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: { configurationIncomplete: { reason: "project_storage_environment_incompatible" } },
      },
      agent,
      paused: false,
      approval: false,
    })).not.toHaveProperty("retryWait");
  });
});
