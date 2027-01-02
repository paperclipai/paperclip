import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, dotAgentBindings, dotMailboxItems, dotRunnerAssignments,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, executionWorkspaces, externalAgentHolds, heartbeatRunEvents, heartbeatRuns,
  issueComments, issues, mcpEventSubscriptions, mcpOauthClients, mcpOauthGrants, mcpOauthTokens, museAgentBindings, museRunnerAssignments, museRunnerOperations, nativeRunFinalizations,
  principalPermissionGrants, projects, projectWorkspaces,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const guardedDbs = vi.hoisted(() => new WeakSet<object>());
vi.mock("../recovery/task-automatic-attempts.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../recovery/task-automatic-attempts.js")>();
  return {
    ...original,
    transientRetryWithinTaskCap: vi.fn(async (...args: Parameters<typeof original.transientRetryWithinTaskCap>) =>
      guardedDbs.has(args[0] as object) ? true : original.transientRetryWithinTaskCap(...args)),
  };
});
import { writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { environmentTaskErrorCodeData, JsonRpcCallError, PluginEnvironmentTaskError } from "@paperclipai/plugin-sdk";
import { HttpError } from "../../errors.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { queuedCommentIdsFromWakePayload, withQueuedCommentIdsInWakePayload } from "../../lib/queued-comment-context.js";
import { isDirectOperatorChatMessage, readDirectOperatorChatMessage } from "../../modules/external-agents/direct-chat.js";
import { externalChatRetryIsCurrent, museExternalAgents } from "../../modules/external-agents/index.js";
import { collectedDuetRuns, pendingDuetPickup } from "../../modules/external-agents/duet-pickup.js";
import { createRunDispatch, isResolvedInteractionContinuationWakeContext, type PostCommitEffect } from "../../modules/run-dispatch/index.js";
import { acknowledgeExternalChatFeedback } from "../dot-assignment-follow-up.js";
import { instanceSettingsService } from "../instance-settings.js";
import { accessService } from "../access.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { legacyControllerBootId } from "../legacy-controller-lease.js";
import * as legacy from "../heartbeat.js";
import { recordLegacyPreparationSettlement } from "./legacy-process-settlement.js";
import { createHeartbeatRunCompletion, type HeartbeatRunCompletionDependencies } from "./run-completion.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";
import { createHeartbeatRunPreparation } from "./run-preparation.js";
import { buildEffectiveRunSessionConfigMetadata } from "./workspaces.js";
import { createHeartbeatRunState } from "./run-state.js";
import * as extracted from "./retries.js";
import { REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE } from "../remote-workspace-writer-hold.js";
import type { HeartbeatRetryDependencies } from "./retries.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

function callbacks() {
  return {
    getRun: vi.fn<HeartbeatRetryDependencies["getRun"]>(async () => null),
    getAgent: vi.fn<HeartbeatRetryDependencies["getAgent"]>(async () => undefined),
    resolveSessionBeforeForWakeup: vi.fn(async () => null),
    resolveResponsibleUserIdForRunContext: vi.fn(async () => "retry-user"),
    getAgentInvokability: vi.fn<HeartbeatRetryDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
    appendRunEvent: vi.fn<HeartbeatRetryDependencies["appendRunEvent"]>(async () => undefined),
    escalatePlanApprovalResumeFailureNeedsAttention: vi.fn(async () => null),
    recordPlanApprovalResumeFailureRetry: vi.fn(async () => null),
    setRunStatusIfRunning: vi.fn<HeartbeatRetryDependencies["setRunStatusIfRunning"]>(async () => ({ updated: false, run: null })),
    setWakeupStatus: vi.fn(async () => undefined),
    releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
    finalizeAgentStatus: vi.fn(async () => undefined),
    getWorktreeExecutionCutoff: vi.fn(async (): Promise<Date | null> => null),
    applyRunDispatchPostCommitEffects: vi.fn<(effects: PostCommitEffect[]) => void>(),
    runDispatch: {
      nextScheduledRetryAt: vi.fn(async () => null),
      evaluateScheduledRetryGate: vi.fn<HeartbeatRetryDependencies["runDispatch"]["evaluateScheduledRetryGate"]>(async () => ({ allowed: true })),
      promoteDueScheduledRetries: vi.fn<HeartbeatRetryDependencies["runDispatch"]["promoteDueScheduledRetries"]>(async () => ({ promoted: 0, runIds: [], postCommitEffects: [] })),
      promoteScheduledRetry: vi.fn<HeartbeatRetryDependencies["runDispatch"]["promoteScheduledRetry"]>(async () => ({ outcome: "not_promoted" })),
    },
  } satisfies HeartbeatRetryDependencies;
}

// These tests must never query: only the injected lifecycle callbacks may run.
function guardedDatabase() {
  const access = vi.fn(() => { throw new Error("Unexpected retry database access"); });
  const db = new Proxy({}, { get: access }) as Db;
  guardedDbs.add(db);
  return { db, access };
}

function unitRun(): Run {
  const run: Partial<Run> = {
    id: "run", companyId: "company", agentId: "agent", status: "running",
    scopeKind: "issue", issueId: "issue",
    wakeupRequestId: "wake", scheduledRetryAttempt: 0,
    contextSnapshot: { issueId: "issue", timerClaimWasFirstHeartbeat: true },
  };
  return run as Run;
}

function deferral() {
  return new extracted.WorkspaceBusyDeferral({
    holder: { runId: "holder", agentId: "other-agent", issueId: "other-issue", issueIdentifier: "T-2" },
    projectWorkspaceId: "workspace", deferralAttempt: 0, wasIssueAssignee: true,
  });
}

describe("heartbeat retry module callbacks", () => {
  it("preserves legacy helper and error-class identity", () => {
    expect(legacy.computeBoundedTransientHeartbeatRetrySchedule).toBe(extracted.computeBoundedTransientHeartbeatRetrySchedule);
    expect(legacy.computeWorkspaceBusyRetryDelayMs).toBe(extracted.computeWorkspaceBusyRetryDelayMs);
    expect(legacy.BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS).toBe(extracted.BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS);
    expect(legacy.WorkspaceBusyDeferral).toBe(extracted.WorkspaceBusyDeferral);
    expect(deferral()).toBeInstanceOf(legacy.WorkspaceBusyDeferral);
  });

  it("constructs without database access or lifecycle effects", () => {
    const database = guardedDatabase();
    const deps = callbacks();
    extracted.createHeartbeatRetries(database.db, deps);
    expect(database.access).not.toHaveBeenCalled();
    for (const callback of Object.values(deps)) {
      if (typeof callback === "function") expect(callback).not.toHaveBeenCalled();
    }
    for (const callback of Object.values(deps.runDispatch)) expect(callback).not.toHaveBeenCalled();
  });

  it("does not schedule provider work for a quota that needs account repair", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), errorCode: "provider_quota", resultJson: { errorFamily: "provider_quota",
      providerFailure: { schema: "paperclip.provider-failure.v1", provider: "openai", phase: "turn",
        category: "quota_exhausted", message: "Check billing", retryability: "requires_action" } } } as Run;
    const result = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(run, {} as Agent);
    expect(result).toMatchObject({ outcome: "not_scheduled", issueId: "issue" });
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
  });

  it.each(["authentication", "permission"] as const)("does not schedule provider work for %s failures that require user action", async (category) => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), errorCode: "adapter_failed", resultJson: { errorFamily: "transient_upstream",
      providerFailure: { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "turn",
        category, message: "Not logged in · Please run /login", retryability: "requires_action" } } } as Run;
    const result = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(run, {} as Agent);
    expect(result).toMatchObject({ outcome: "not_scheduled", issueId: "issue" });
    expect(database.access).not.toHaveBeenCalled();
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
  });

  it.each(["missing_run", "missing_agent"] as const)("keeps %s lookup behavior and requests the full source result", async (outcome) => {
    const database = guardedDatabase();
    const deps = callbacks();
    if (outcome === "missing_agent") deps.getRun.mockResolvedValue(unitRun());
    expect(await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetry("run")).toEqual({ outcome });
    expect(deps.getRun).toHaveBeenCalledWith("run", { unsafeFullResultJson: true });
    expect(deps.getAgent).toHaveBeenCalledTimes(outcome === "missing_agent" ? 1 : 0);
    expect(database.access).not.toHaveBeenCalled();
  });

  it("records exhaustion before escalating a plan-resume failure", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = unitRun();
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "codex_local" } as Agent,
      { retryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON, maxAttempts: 0 },
    );
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: 1, maxAttempts: 0 });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      retryExhaustion: { retryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON, scheduledRetryAttempt: 0, maxAttempts: 0 },
    }));
    expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).toHaveBeenCalledAfter(deps.appendRunEvent);
    expect(database.access).not.toHaveBeenCalled();
  });

  it("gives every caller the Runner wait budget for a Runner mismatch and reports its exhaustion", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), status: "failed", errorCode: "runner_revision_mismatch", scheduledRetryReason: "runner_revision_wait", scheduledRetryAttempt: 10,
      contextSnapshot: { issueId: "issue", executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0 } } } as Run;
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(run, { adapterType: "codex_local" } as Agent);
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: 11, maxAttempts: 10 });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      retryExhaustion: { retryReason: "runner_revision_wait", scheduledRetryAttempt: 10, maxAttempts: 10 },
    }));
    expect(extracted.failedRunRetryBudgetSpent(run)).toBe(true);
    expect(extracted.failedRunRetryBudgetSpent({ ...run, scheduledRetryAttempt: 9 })).toBe(false);
    expect(extracted.failedRunRetryBudgetSpent({ ...run, errorCode: "setup_failed" })).toBe(false);
    expect(database.access).not.toHaveBeenCalled();
  });

  it.each([
    { errorCode: "workspace_runtime_updating", reason: "runtime_update_wait", max: 30 },
    { errorCode: "workspace_runtime_capacity_unavailable", reason: "runtime_capacity_wait", max: 120 },
  ])("gives every caller the $reason budget and reports its exhaustion", async ({ errorCode, reason, max }) => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), status: "failed", errorCode, scheduledRetryReason: reason, scheduledRetryAttempt: max,
      contextSnapshot: { issueId: "issue", executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0 } } } as Run;
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(run, { adapterType: "codex_local" } as Agent);
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: max + 1, maxAttempts: max });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      retryExhaustion: { retryReason: reason, scheduledRetryAttempt: max, maxAttempts: max },
    }));
    expect(extracted.failedRunRetryBudgetSpent(run)).toBe(true);
    // Two transient failures before the wait began do not shorten the wait.
    expect(extracted.failedRunRetryBudgetSpent({ ...run, scheduledRetryAttempt: max - 1, contextSnapshot: { issueId: "issue",
      executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 } } })).toBe(false);
    expect(extracted.failedRunRetryBudgetSpent({ ...run, scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 2,
      contextSnapshot: { issueId: "issue", executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 } } })).toBe(false);
    expect(database.access).not.toHaveBeenCalled();
  });

  it("ends an answered interaction's storage wait at its limit and escalates it", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), status: "failed", errorCode: "storage_unavailable", scheduledRetryReason: "storage_unavailable_wait", scheduledRetryAttempt: 10,
      contextSnapshot: { issueId: "issue", interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions",
        mutation: "interaction", retryReason: "storage_unavailable_wait",
        executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0 } } } as Run;
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(run, { adapterType: "codex_local" } as Agent);
    expect(retry).toMatchObject({ outcome: "retry_exhausted", maxAttempts: 10 });
    expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).toHaveBeenCalledWith(expect.objectContaining({ run, maxAttempts: 10 }));
  });

  it.each([
    { errorCode: "workspace_runtime_updating", reason: "runtime_update_wait", max: 30 },
    { errorCode: "workspace_runtime_capacity_unavailable", reason: "runtime_capacity_wait", max: 120 },
  ])("ends an answered interaction's $reason at its limit and escalates it", async ({ errorCode, reason, max }) => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), status: "failed", errorCode, scheduledRetryReason: reason, scheduledRetryAttempt: max,
      contextSnapshot: { issueId: "issue", interactionId: "interaction-1", interactionStatus: "accepted", interactionKind: "request_confirmation",
        mutation: "interaction", retryReason: reason,
        executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0 } } } as Run;
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(run, { adapterType: "codex_local" } as Agent);
    expect(retry).toMatchObject({ outcome: "retry_exhausted", maxAttempts: max });
    expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).toHaveBeenCalledWith(expect.objectContaining({ run, maxAttempts: max }));
  });

  it("does not schedule a transient retry for a run cancelled by issue reassignment", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = {
      ...unitRun(),
      status: "cancelled",
      errorCode: "issue_reassigned",
      error: "Cancelled before issue reassignment",
    } as Run;
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run,
      { adapterType: "codex_local" } as Agent,
    );
    expect(retry).toMatchObject({
      outcome: "not_scheduled",
      errorCode: "issue_reassigned",
      issueId: "issue",
    });
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
    expect(database.access).not.toHaveBeenCalled();
  });

  it.each([
    "project_access_denied",
    "permission_denied",
    "low_trust_boundary_mismatch",
  ] as const)("does not schedule a bounded retry for non-retryable preflight failure %s", async (errorCode) => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = {
      ...unitRun(),
      status: "failed",
      errorCode,
      error: "Access denied",
    } as Run;
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run,
      { adapterType: "codex_local" } as Agent,
    );
    expect(retry).toMatchObject({
      outcome: "not_scheduled",
      errorCode: "non_retryable_preflight_failure",
      issueId: "issue",
    });
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
    expect(database.access).not.toHaveBeenCalled();
  });

  it("passes the service's worktree cutoff and publishes only returned effects", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const now = new Date("2026-10-08T12:00:00Z");
    const cutoff = new Date("2026-10-08T11:00:00Z");
    const effect: PostCommitEffect = {
      kind: "run_queued", runId: "retry", companyId: "company", agentId: "agent",
      invocationSource: "automation", triggerDetail: "system", wakeupRequestId: "wake",
    };
    deps.getWorktreeExecutionCutoff.mockResolvedValue(cutoff);
    deps.runDispatch.promoteDueScheduledRetries.mockResolvedValue({ promoted: 1, runIds: ["retry"], postCommitEffects: [effect] });
    expect(await extracted.createHeartbeatRetries(database.db, deps).promoteDueScheduledRetries(now)).toEqual({ promoted: 1, runIds: ["retry"] });
    expect(deps.runDispatch.promoteDueScheduledRetries).toHaveBeenCalledWith({ now, cutoff });
    expect(deps.applyRunDispatchPostCommitEffects).toHaveBeenCalledWith([effect]);
    expect(deps.applyRunDispatchPostCommitEffects).toHaveBeenCalledAfter(deps.runDispatch.promoteDueScheduledRetries);
    expect(database.access).not.toHaveBeenCalled();
  });

  it("does not publish effects when promotion rejects", async () => {
    const deps = callbacks();
    deps.runDispatch.promoteDueScheduledRetries.mockRejectedValue(new Error("promotion failed"));
    await expect(extracted.createHeartbeatRetries(guardedDatabase().db, deps).promoteDueScheduledRetries()).rejects.toThrow("promotion failed");
    expect(deps.applyRunDispatchPostCommitEffects).not.toHaveBeenCalled();
  });

  it.each(["workspace", "connection"] as const)("leaves a %s cancellation race winner alone", async (kind) => {
    const database = guardedDatabase();
    const deps = callbacks();
    const retries = extracted.createHeartbeatRetries(database.db, deps);
    if (kind === "workspace") await retries.finalizeWorkspaceBusyDeferral(unitRun(), deferral());
    else await retries.finalizeAiConnectionBusyDeferral(unitRun(), new HttpError(409, "busy"), true);
    expect(deps.setRunStatusIfRunning).toHaveBeenCalledTimes(1);
    expect(deps.setWakeupStatus).not.toHaveBeenCalled();
    expect(deps.getAgent).not.toHaveBeenCalled();
    expect(deps.releaseIssueExecutionAndPromote).not.toHaveBeenCalled();
    expect(deps.finalizeAgentStatus).not.toHaveBeenCalled();
    expect(database.access).not.toHaveBeenCalled();
  });

  it.each(["workspace", "connection"] as const)("settles the agent after a %s deferral cannot keep its issue lock", async (kind) => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), status: "cancelled" };
    deps.setRunStatusIfRunning.mockResolvedValue({ updated: true, run });
    deps.releaseIssueExecutionAndPromote.mockRejectedValue(new Error("release failed"));
    const retries = extracted.createHeartbeatRetries(database.db, deps);
    if (kind === "workspace") await retries.finalizeWorkspaceBusyDeferral(run, deferral());
    else await expect(retries.finalizeAiConnectionBusyDeferral(run, new HttpError(409, "busy"), true)).rejects.toThrow("release failed");
    expect(deps.setWakeupStatus).toHaveBeenCalledWith("wake", "cancelled", expect.any(Object));
    expect(deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(run);
    expect(deps.finalizeAgentStatus).toHaveBeenCalledWith("agent", "cancelled", null, { wasFirstHeartbeat: true });
    expect(deps.finalizeAgentStatus).toHaveBeenCalledAfter(deps.releaseIssueExecutionAndPromote);
    expect(database.access).not.toHaveBeenCalled();
  });

  describe("readLimitResetRetryAt", () => {
    it("returns undefined when run is not a provider quota failure", () => {
      const now = new Date("2026-11-06T14:00:00.000Z");
      expect(extracted.readLimitResetRetryAt({ errorCode: null, resultJson: null }, now)).toBeUndefined();
      expect(extracted.readLimitResetRetryAt({ errorCode: "other_error", resultJson: { errorMessage: "timeout" } }, now)).toBeUndefined();
    });

    it("returns null when provider quota failure has no retryNotBefore", () => {
      const now = new Date("2026-11-06T14:00:00.000Z");
      expect(extracted.readLimitResetRetryAt({ errorCode: "provider_quota", resultJson: null }, now)).toBeNull();
      expect(extracted.readLimitResetRetryAt({ errorCode: null, resultJson: { errorFamily: "provider_quota" } }, now)).toBeNull();
    });

    it("returns undefined for temporary model capacity failures without retryNotBefore", () => {
      const now = new Date("2026-11-06T14:00:00.000Z");
      expect(
        extracted.readLimitResetRetryAt(
          {
            errorCode: "provider_quota",
            resultJson: {
              errorFamily: "provider_quota",
              errorMessage:
                "The requested model is at capacity. Please try again later.",
            },
          },
          now,
        ),
      ).toBeUndefined();
      expect(
        extracted.readLimitResetRetryAt(
          {
            errorCode: "provider_quota",
            error: "Selected model is at capacity. Please try a different model.",
            resultJson: { errorFamily: "provider_quota" },
          },
          now,
        ),
      ).toBeUndefined();
      expect(
        extracted.readLimitResetRetryAt(
          {
            errorCode: "provider_quota",
            resultJson: {
              errorFamily: "provider_quota",
              terminalSessionFailure: {
                title: "We're at capacity for this model. Try again soon.",
              },
            },
          },
          now,
        ),
      ).toBeUndefined();
    });

    it.each(["retryNotBefore", "transientRetryNotBefore", "providerQuotaRetryNotBefore"])(
      "returns %s plus a one-minute cushion when present", (field) => {
        const now = new Date("2026-11-06T14:30:00.000Z");
        const structured = new Date("2026-11-06T15:00:00.000Z");
        const run = {
          errorCode: "provider_quota",
          resultJson: { errorFamily: "provider_quota", [field]: structured.toISOString() },
        };
        expect(extracted.readLimitResetRetryAt(run, now)).toEqual(new Date("2026-11-06T15:01:00.000Z"));
      },
    );

    it("keeps the cushion when the reset passed less than a minute ago", () => {
      const now = new Date("2026-11-06T15:00:30.000Z");
      const run = {
        errorCode: "provider_quota",
        resultJson: { errorFamily: "provider_quota", retryNotBefore: "2026-11-06T15:00:00.000Z" },
      };
      expect(extracted.readLimitResetRetryAt(run, now)).toEqual(new Date("2026-11-06T15:01:00.000Z"));
    });

    it("ensures retry date is in the future when retryNotBefore was in the past", () => {
      const now = new Date("2026-11-06T15:30:00.000Z");
      const past = new Date("2026-11-06T15:00:00.000Z");
      const run = {
        errorCode: "provider_quota",
        resultJson: { errorFamily: "provider_quota", retryNotBefore: past.toISOString() },
      };
      expect(extracted.readLimitResetRetryAt(run, now)).toEqual(new Date("2026-11-06T15:30:01.000Z"));
    });
  });

  it("suppresses automatic fast retry when limit reset time is ambiguous", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = { ...unitRun(), errorCode: "provider_quota", resultJson: { errorFamily: "provider_quota" } };
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "claude_local" } as Agent,
    );
    expect(retry).toEqual({
      outcome: "not_scheduled",
      reason: "Limit reset time is ambiguous; automatic fast retry suppressed.",
      issueId: "issue",
    });
    expect(database.access).not.toHaveBeenCalled();
  });

  it("reports exhaustion when the reset time is ambiguous but the failure budget is spent", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = {
      ...unitRun(),
      errorCode: "provider_quota",
      resultJson: { errorFamily: "provider_quota" },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
      contextSnapshot: { issueId: "issue", executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 } },
    };
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "claude_local" } as Agent,
    );
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: 3, maxAttempts: 2 });
    expect(database.access).not.toHaveBeenCalled();
  });

  it("reports exhaustion when the reset time is ambiguous but the quota retry is spent", async () => {
    const database = guardedDatabase();
    const run = {
      ...unitRun(),
      errorCode: "provider_quota",
      resultJson: { errorFamily: "provider_quota" },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
      contextSnapshot: { issueId: "issue", providerQuotaRetryAttempt: 1 },
    };
    const retry = await extracted.createHeartbeatRetries(database.db, callbacks()).scheduleBoundedRetryForRun(
      run, { adapterType: "claude_local" } as Agent,
    );
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: 2, maxAttempts: 1 });
    expect(database.access).not.toHaveBeenCalled();
  });

  it("preserves bounded retries for temporary capacity failures", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    deps.getAgentInvokability = vi.fn<HeartbeatRetryDependencies["getAgentInvokability"]>(async () => ({
      invokable: false,
      reason: "paused",
      message: "agent is paused",
      details: {},
      invalidOrgChain: false,
    }));
    const run = {
      ...unitRun(),
      errorCode: "provider_quota",
      resultJson: {
        errorFamily: "provider_quota",
        errorMessage: "The requested model is at capacity. Please try again later.",
      },
    };
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "codex_local" } as Agent,
    );
    expect(retry).toEqual({
      outcome: "not_scheduled",
      reason: "Scheduled retry suppressed because the agent is not invokable",
      errorCode: "agent_not_invokable",
      issueId: "issue",
    });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      payload: expect.objectContaining({ scheduledRetryAttempt: 1, maxAttempts: 2 }),
    }));
    expect(database.access).not.toHaveBeenCalled();
  });

  it("schedules quota retry when earlier transient retry occurred without blocking", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    deps.getAgentInvokability = vi.fn<HeartbeatRetryDependencies["getAgentInvokability"]>(async () => ({
      invokable: false,
      reason: "paused",
      message: "agent is paused",
      details: {},
      invalidOrgChain: false,
    }));
    const resetAt = new Date("2026-11-06T15:00:00.000Z");
    const run = {
      ...unitRun(),
      errorCode: "provider_quota",
      resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt.toISOString() },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
      contextSnapshot: { issueId: "issue", executionRetryAccounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0 } },
    };
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "claude_local" } as Agent, { now: new Date("2026-11-06T14:30:00.000Z") },
    );
    expect(retry).toEqual({
      outcome: "not_scheduled",
      reason: "Scheduled retry suppressed because the agent is not invokable",
      errorCode: "agent_not_invokable",
      issueId: "issue",
    });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      payload: expect.objectContaining({ scheduledRetryAttempt: 2, maxAttempts: 2 }),
    }));
    expect(database.access).not.toHaveBeenCalled();
  });

  it("caps limit reset retries at 1 attempt and reports exhaustion on attempt 2", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = {
      ...unitRun(),
      errorCode: "provider_quota",
      resultJson: { errorFamily: "provider_quota", retryNotBefore: "2026-11-06T15:00:00.000Z" },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
      contextSnapshot: {
        issueId: "issue",
        providerQuotaRetryAttempt: 1,
        providerQuotaRetryNotBefore: "2026-11-06T15:00:00.000Z",
      },
    };
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "claude_local" } as Agent,
    );
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: 2, maxAttempts: 1 });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      retryExhaustion: { retryReason: "transient_failure", scheduledRetryAttempt: 1, maxAttempts: 1 },
    }));
    expect(database.access).not.toHaveBeenCalled();
  });

  it("preserves overall failure budget when overall attempts are spent", async () => {
    const database = guardedDatabase();
    const deps = callbacks();
    const run = {
      ...unitRun(),
      errorCode: "provider_quota",
      resultJson: { errorFamily: "provider_quota", retryNotBefore: "2026-11-06T15:00:00.000Z" },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
      contextSnapshot: { issueId: "issue", executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 } },
    };
    const retry = await extracted.createHeartbeatRetries(database.db, deps).scheduleBoundedRetryForRun(
      run, { adapterType: "claude_local" } as Agent,
    );
    expect(retry).toMatchObject({ outcome: "retry_exhausted", attempt: 3, maxAttempts: 2 });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({
      retryExhaustion: { retryReason: "transient_failure", scheduledRetryAttempt: 2, maxAttempts: 2 },
    }));
    expect(database.access).not.toHaveBeenCalled();
  });

  it("decides an interaction continuation retry from a refused exact resume's refusal, not its earlier spawn failure", async () => {
    const refusal = "Plugin Runner retained session is not authorized";
    const interaction = { issueId: "issue", interactionId: "interaction-1", interactionStatus: "answered", mutation: "interaction",
      wakeReason: "issue_commented", timerClaimWasFirstHeartbeat: true };
    // The retry budget is spent, so an eligible run reports exhaustion
    // without scheduling, and an ineligible one escalates directly.
    const failed = { ...unitRun(), status: "failed", errorCode: "adapter_failed", scheduledRetryAttempt: 2,
      scheduledRetryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON, contextSnapshot: interaction } as Run;
    const refused = { ...failed,
      error: `native_session_interrupted: failed to start command: spawn agent ENOENT; exact checkpoint resume refused: ${refusal}`,
      resultJson: { nativeExactResumeRefusal: { originalFailureCode: "native_session_interrupted",
        originalMessage: "failed to start command: spawn agent ENOENT", interruptedAttempt: 1, refusal } } } as Run;
    const spawnFailure = { ...failed, error: "failed to start command: spawn agent ENOENT", resultJson: {} } as Run;
    const exhaustion = expect.objectContaining({ retryExhaustion: expect.objectContaining({
      retryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON }) });

    const database = guardedDatabase();
    const refusedDeps = callbacks();
    await expect(extracted.createHeartbeatRetries(database.db, refusedDeps)
      .scheduleInteractionContinuationInfrastructureRetryIfEligible(refused, { adapterType: "codex_local" } as Agent)).resolves.toBeNull();
    expect(refusedDeps.appendRunEvent).not.toHaveBeenCalledWith(refused, exhaustion);
    expect(refusedDeps.escalatePlanApprovalResumeFailureNeedsAttention).toHaveBeenCalledOnce();

    const spawnDeps = callbacks();
    await extracted.createHeartbeatRetries(database.db, spawnDeps)
      .scheduleInteractionContinuationInfrastructureRetryIfEligible(spawnFailure, { adapterType: "codex_local" } as Agent);
    expect(spawnDeps.appendRunEvent).toHaveBeenCalledWith(spawnFailure, exhaustion);
    expect(database.access).not.toHaveBeenCalled();  });
});

import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_HEARTBEAT_RETRIES_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping retry PostgreSQL tests: ${support.reason ?? "unsupported host"}`);

describePostgres("heartbeat retry module database wiring", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  const now = new Date("2026-10-08T12:00:00Z");

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("heartbeat-retries-");
    db = createDb(external ?? database.connectionString, { maxConnections: 6 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  afterEach(async () => {
    await db.delete(nativeRunFinalizations);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  function boundRetries() {
    const state = createHeartbeatRunState(db);
    const deps = {
      ...callbacks(), getRun: state.getRun, getAgent: state.getAgent,
      resolveSessionBeforeForWakeup: state.resolveSessionBeforeForWakeup,
      getAgentInvokability: (agent: Agent | null | undefined) => evaluateAgentInvokabilityFromDb(db, agent),
      runDispatch: createRunDispatch(db),
    };
    return { retries: extracted.createHeartbeatRetries(db, deps), deps };
  }

  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retries", issuePrefix: `R${companyId.slice(0, 8)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Retry agent", adapterType: "codex_local", status: "active" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Retry task", status: "in_progress", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, scopeKind: "issue", issueId: issue.id,
      status: "failed", errorCode: "codex_transient_upstream", finishedAt: now,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: { issueId: issue.id },
    }).returning();
    await db.update(issues).set({ executionRunId: run.id, checkoutRunId: run.id }).where(eq(issues.id, issue.id));
    return { companyId, agent, issue, run };
  }

  it.each([false, true])("records a workspace wait only for the deferral's workspace (task moved after cancel: %s)", async (moved) => {
    const { run, agent, issue, companyId } = await fixture();
    const [project] = await db.insert(projects).values({ companyId, name: "Shared" }).returning();
    const [deferredOn, movedTo] = await db.insert(projectWorkspaces).values([
      { companyId, projectId: project.id, name: "Deferred", sourceType: "local_path", cwd: "/tmp/deferred" },
      { companyId, projectId: project.id, name: "Moved", sourceType: "local_path", cwd: "/tmp/moved" },
    ]).returning();
    try {
      await db.update(issues).set({ projectId: project.id, projectWorkspaceId: deferredOn.id }).where(eq(issues.id, issue.id));
      await db.update(heartbeatRuns).set({ status: "running", finishedAt: null, errorCode: null }).where(eq(heartbeatRuns.id, run.id));
      const { retries, deps } = boundRetries();
      // The move lands in the gap after the cancellation commits, as a user edit can.
      deps.setRunStatusIfRunning.mockImplementation(async (runId, status, patch) => {
        const [cancelled] = await db.update(heartbeatRuns).set({ status, ...patch }).where(eq(heartbeatRuns.id, runId)).returning();
        if (moved) await db.update(issues).set({ projectWorkspaceId: movedTo.id }).where(eq(issues.id, issue.id));
        return { updated: true, run: cancelled! };
      });
      await retries.finalizeWorkspaceBusyDeferral({ ...run, status: "running" }, new extracted.WorkspaceBusyDeferral({
        holder: { runId: randomUUID(), agentId: agent.id, issueId: randomUUID(), issueIdentifier: null },
        projectWorkspaceId: deferredOn.id, deferralAttempt: 0, wasIssueAssignee: true,
      }));
      const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      expect(successor?.status).toBe("scheduled_retry");
      const wait = (successor!.contextSnapshot as Record<string, unknown>).workspaceBusyWait;
      if (moved) expect(wait).toBeUndefined();
      else expect(wait).toMatchObject({ key: `project:${deferredOn.id}`, issueProjectWorkspaceId: deferredOn.id, issueExecutionWorkspaceId: null });
    } finally {
      await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, companyId));
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      await db.delete(issues).where(eq(issues.companyId, companyId));
      await db.delete(projectWorkspaces).where(eq(projectWorkspaces.companyId, companyId));
      await db.delete(projects).where(eq(projects.companyId, companyId));
    }
  });

  it("does not retry a setup failure while its workspace's writer hold refuses a start, and retries once it is free", async () => {
    const { run, agent, issue, companyId } = await fixture();
    const [writer] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, scopeKind: "issue", issueId: issue.id,
      status: "failed", errorCode: "native_finalization_superseded", finishedAt: new Date(now.getTime() - 9 * 3_600_000),
      contextSnapshot: { issueId: issue.id } }).returning();
    const remoteWorkspace = { schema: "paperclip.remote-workspace.v1", epoch: 3, snapshotId: randomUUID(), source: { kind: "empty" },
      writerRunId: writer!.id, dirty: true, location: null };
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId, sourceIssueId: issue.id, name: "Task workspace",
      mode: "isolated_workspace", strategyType: "project_primary", status: "active", providerType: "cloud_sandbox",
      metadata: { remoteWorkspace } }).returning();
    try {
      await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, issue.id));
      const [failed] = await db.update(heartbeatRuns).set({ errorCode: "setup_failed", error: REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE })
        .where(eq(heartbeatRuns.id, run.id)).returning();
      const { retries } = boundRetries();
      expect(await retries.scheduleBoundedRetryForRun(failed!, agent, { now }))
        .toMatchObject({ outcome: "not_scheduled", errorCode: "remote_workspace_writer_pending", issueId: issue.id });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id))).toEqual([]);

      await db.update(executionWorkspaces).set({ metadata: { remoteWorkspace: { ...remoteWorkspace, epoch: 4, writerRunId: null, dirty: false } } })
        .where(eq(executionWorkspaces.id, workspace!.id));
      expect(await retries.scheduleBoundedRetryForRun(failed!, agent, { now })).toMatchObject({ outcome: "scheduled" });
    } finally {
      await db.update(issues).set({ executionWorkspaceId: null }).where(eq(issues.id, issue.id));
      await db.delete(executionWorkspaces).where(eq(executionWorkspaces.companyId, companyId));
    }
  });

  // A run that could not retire its predecessor re-queues in the uncharged lane
  // with the answered interaction's own wake, so the retry still carries it.
  it("keeps an answered interaction in an uncharged interrupted-preparation retry that keeps its wake", async () => {
    const { run, agent, companyId } = await fixture();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: agent.id,
      runId: run.id, source: "automation", status: "failed" }).returning();
    const contextSnapshot = { ...run.contextSnapshot, interactionId: randomUUID(), interactionStatus: "answered",
      interactionKind: "ask_user_questions", mutation: "interaction", wakeReason: "issue_commented" };
    const [failed] = await db.update(heartbeatRuns).set({ wakeupRequestId: wake!.id, runtimeMode: "native",
      errorCode: "adapter_failed", contextSnapshot }).where(eq(heartbeatRuns.id, run.id)).returning();
    const { retries } = boundRetries();
    expect(isResolvedInteractionContinuationWakeContext(failed!.contextSnapshot)).toBe(true);
    const scheduled = await retries.scheduleBoundedRetryForRun(failed!, agent,
      { now, retryReason: "interrupted_preparation", wakeReason: "issue_commented" });
    expect(scheduled.outcome).toBe("scheduled");
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(isResolvedInteractionContinuationWakeContext(successor!.contextSnapshot)).toBe(true);
    expect(successor!.contextSnapshot).toMatchObject({ interactionId: contextSnapshot.interactionId,
      retryReason: "interrupted_preparation", executionRetryAccounting: { failureRetries: 0 } });
  });

  it("bounds answered chat attestation retries across restarts and escalates their exhaustion", async () => {
    const { run, agent, companyId } = await fixture();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: agent.id,
      runId: run.id, source: "automation", status: "failed" }).returning();
    const contextSnapshot = { ...run.contextSnapshot, source: "issue.interaction.respond", externalChatContinuation: true,
      interactionId: randomUUID(), interactionStatus: "answered", interactionKind: "ask_user_questions",
      mutation: "interaction", wakeReason: "issue_commented", wakeCommentIds: [randomUUID()] };
    const [failed] = await db.update(heartbeatRuns).set({ wakeupRequestId: wake!.id,
      errorCode: "reviewed_chat_execution_binding_not_ready", contextSnapshot,
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    let predecessor = failed!;
    for (const attempt of [1, 2]) {
      const { retries, deps } = boundRetries();
      expect(await retries.scheduleInteractionContinuationInfrastructureRetryIfEligible(predecessor, agent))
        .toMatchObject({ outcome: "scheduled", attempt, maxAttempts: 2 });
      const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, predecessor.id));
      expect(successors).toHaveLength(1);
      const successor = successors[0]!;
      expect(successor).toMatchObject({ status: "scheduled_retry", scheduledRetryAttempt: attempt,
        scheduledRetryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON,
        contextSnapshot: { ...contextSnapshot, wakeReason: legacy.INTERACTION_CONTINUATION_INFRA_WAKE_REASON } });
      expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).not.toHaveBeenCalled();
      const [next] = await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(),
        errorCode: "reviewed_chat_execution_binding_not_ready", resultJson: run.resultJson,
      }).where(eq(heartbeatRuns.id, successor.id)).returning();
      predecessor = next!;
    }
    const { retries, deps } = boundRetries();
    expect(await retries.scheduleInteractionContinuationInfrastructureRetryIfEligible(predecessor, agent))
      .toMatchObject({ outcome: "retry_exhausted", maxAttempts: 2 });
    expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).toHaveBeenCalledOnce();
    expect(deps.escalatePlanApprovalResumeFailureNeedsAttention)
      .toHaveBeenCalledWith(expect.objectContaining({ attempt: 2, maxAttempts: 2, run: predecessor }));
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(3);
  });

  it("a lasting outage gets at most the task's hourly cap of automatic attempts across the sweep and the transient lane", async () => {
    const { run, agent, issue, companyId } = await fixture();
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const failed = { ...run, errorCode: "repository_catalog_unavailable",
      resultJson: { errorFamily: "transient_upstream", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };
    const priorTransient = (minutes: number) => db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, scopeKind: "issue",
      issueId: issue.id, status: "failed", errorCode: "repository_catalog_unavailable", scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1, contextSnapshot: { issueId: issue.id }, createdAt: minutesAgo(minutes), finishedAt: minutesAgo(minutes) });
    for (const minutes of [50, 40, 30, 20, 10]) await priorTransient(minutes);
    expect(await boundRetries().retries.scheduleBoundedRetryForRun(failed, agent, { now, random: () => 0 }))
      .toMatchObject({ outcome: "scheduled" });
    await db.delete(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, run.id)));
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "system", action: "issue.continued_automatically",
      entityType: "issue", entityId: issue.id, details: {}, createdAt: minutesAgo(55) });
    expect(await boundRetries().retries.scheduleBoundedRetryForRun(failed, agent, { now, random: () => 0 }))
      .toMatchObject({ outcome: "retry_exhausted" });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id))).toHaveLength(0);
  });

  it("re-checks the task's hourly cap under the task lock when the sweep records an attempt while the retry is being prepared", async () => {
    const { run, agent, issue, companyId } = await fixture();
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const failed = { ...run, errorCode: "repository_catalog_unavailable",
      resultJson: { errorFamily: "transient_upstream", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };
    for (const minutes of [50, 40, 30, 20]) await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, scopeKind: "issue",
      issueId: issue.id, status: "failed", errorCode: "repository_catalog_unavailable", scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1, contextSnapshot: { issueId: issue.id }, createdAt: minutesAgo(minutes), finishedAt: minutesAgo(minutes) });
    const sweepContinuation = (createdAt: Date) => db.insert(activityLog).values({ companyId, actorType: "system", actorId: "system",
      action: "issue.continued_automatically", entityType: "issue", entityId: issue.id, details: {}, createdAt });
    await sweepContinuation(minutesAgo(55));
    const { deps } = boundRetries();
    const racing = extracted.createHeartbeatRetries(db, { ...deps, getAgentInvokability: async (target: Agent | null | undefined) => {
      await db.transaction(async tx => {
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issue.id)).for("update");
        await tx.insert(activityLog).values({ companyId, actorType: "system", actorId: "system",
          action: "issue.continued_automatically", entityType: "issue", entityId: issue.id, details: {}, createdAt: minutesAgo(1) });
      });
      return deps.getAgentInvokability(target);
    } });
    expect(await racing.scheduleBoundedRetryForRun(failed, agent, { now, random: () => 0 }))
      .toMatchObject({ outcome: "retry_exhausted" });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id))).toHaveLength(0);
  });

  it("keeps the accepted interaction owner and its catalog provider deadline", async () => {
    const { run, agent } = await fixture();
    const retryAt = new Date(now.getTime() + 3600_000);
    const [failed] = await db.update(heartbeatRuns).set({ errorCode: "repository_catalog_unavailable",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        errorFamily: "transient_upstream", retryNotBefore: retryAt.toISOString() },
      contextSnapshot: { ...run.contextSnapshot, interactionId: "answered-question", interactionStatus: "answered",
        interactionKind: "ask_user_questions", mutation: "interaction", wakeReason: "issue_commented" },
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    expect(await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, {
      now, random: () => 0, retryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON, maxAttempts: 2,
    })).toMatchObject({ outcome: "scheduled" });
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(retryAt.getTime());
    expect(successor).toMatchObject({ scheduledRetryReason: legacy.INTERACTION_CONTINUATION_INFRA_RETRY_REASON });
    expect(isResolvedInteractionContinuationWakeContext(successor!.contextSnapshot)).toBe(true);
    expect(successor!.contextSnapshot?.codexTransientFallbackMode).toBeUndefined();
  });

  it("waits for a Runner update without spending failure retries and keeps an answered interaction", async () => {
    const { run, agent } = await fixture();
    const snapshot = { ...run.contextSnapshot, interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions",
      mutation: "interaction", wakeReason: "issue_commented", executionRetryAccounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0 } };
    const [failed] = await db.update(heartbeatRuns).set({ errorCode: "runner_revision_mismatch", contextSnapshot: snapshot })
      .where(eq(heartbeatRuns.id, run.id)).returning();
    const result = await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, { now });
    expect(result.outcome).toBe("scheduled");
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "runner_revision_wait", scheduledRetryAttempt: 1 });
    expect(successor!.contextSnapshot).toMatchObject({ mutation: "interaction", interactionId: "interaction-1",
      executionRetryAccounting: { failureRetries: 1 } });
    expect(isResolvedInteractionContinuationWakeContext(successor!.contextSnapshot)).toBe(true);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, successor!.wakeupRequestId!));
    expect(wake!.payload).toMatchObject({ mutation: "interaction", interactionId: "interaction-1", retryReason: "runner_revision_wait" });
  });

  it.each(["muse", "openai_dot"] as const)(
    "schedules runner_revision_wait for %s when runner_revision_mismatch stopped before provider work",
    async (provider) => {
      const { run, agent } = await fixture();
      const [externalAgent] = await db.update(agents).set({
        adapterType: "paperclip_runner",
        adapterConfig: { provider },
      }).where(eq(agents.id, agent.id)).returning();
      const [failed] = await db.update(heartbeatRuns).set({
        runtimeMode: "native",
        errorCode: "runner_revision_mismatch",
        runnerProfileJson: {
          adapterDispatch: { adapterType: "paperclip_runner" },
          nativeExecutionInput: { provider: { kind: provider } },
        },
        resultJson: {
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        },
      }).where(eq(heartbeatRuns.id, run.id)).returning();

      const scheduled = await boundRetries().retries.scheduleBoundedRetryForRun(failed!, externalAgent!, { now });
      expect(scheduled).toMatchObject({ outcome: "scheduled", attempt: 1, maxAttempts: 10 });
      const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      expect(successor).toMatchObject({
        status: "scheduled_retry",
        scheduledRetryReason: "runner_revision_wait",
        scheduledRetryAttempt: 1,
      });
    },
  );

  describe("external chat sandbox preparation", () => {
    const operatorId = "retry-user";
    const clientId = randomUUID();

    let publicOrigin = "https://example.test";

    beforeAll(async () => {
      museExternalAgents(db, { publicOrigin: () => publicOrigin });
      await instanceSettingsService(db).updateExperimental({ enableMuse: true, enableNativeRunner: true });
      await db.insert(authUsers).values({ id: operatorId, name: "Retry operator",
        email: "retry-user@example.test", createdAt: now, updatedAt: now });
      await db.insert(mcpOauthClients).values({ id: clientId, name: "Chat client", redirectUris: ["https://example.test/callback"] });
    });

    afterAll(async () => {
      await db.delete(mcpOauthClients).where(eq(mcpOauthClients.id, clientId));
      await db.delete(authUsers).where(eq(authUsers.id, operatorId));
    });

    async function failedChat(provider: "muse" | "openai_dot" | "claude_duet") {
      const { companyId, agent, issue, run } = await fixture();
      const agentId = agent.id, issueId = issue.id, bindingId = randomUUID(), commentId = randomUUID();
      const failedAt = new Date(), startedAt = new Date(failedAt.getTime() - 100);
      const sent = new Date(startedAt.getTime() - 100);
      const [grant] = await db.insert(mcpOauthGrants).values({
        companyId, agentId, userId: operatorId, clientId, purpose: "agent", scopes: ["paperclip:agent", "offline_access"],
        resource: provider === "muse" ? "https://example.test/api/muse/v1" : "https://example.test/mcp/runner", createdAt: sent,
      }).returning();
      const binding = { id: bindingId, companyId, agentId, operatorId, grantId: grant.id, status: "ready" as const, createdAt: sent };
      await db.insert(companyMemberships).values([
        { companyId, principalType: "user", principalId: operatorId, membershipRole: "owner", status: "active" },
        { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
      ]);
      const expiresAt = new Date(Date.now() + 3_600_000);
      if (provider === "muse") {
        await db.insert(museAgentBindings).values({ ...binding, pairedAt: sent, workerActivityAt: sent, receiverContactAt: sent, verifiedReplyAt: sent });
        await db.insert(mcpOauthTokens).values({ grantId: grant.id, kind: "refresh", tokenHash: randomUUID(), expiresAt });
      } else {
        await db.insert(dotAgentBindings).values({ ...binding, providerKind: provider, readyAt: sent });
        if (provider === "openai_dot") await db.insert(mcpEventSubscriptions).values({
          id: randomUUID(), companyId, bindingId, grantId: grant.id, name: "paperclip.dot.mailbox_updated",
          arguments: {}, deliveryMaterial: {}, verifiedAt: sent, startsAt: sent, expiresAt,
        });
      }
      const key = provider === "muse" ? "museBindingId" : provider === "openai_dot" ? "dotBindingId" : "externalBindingId";
      const [externalAgent] = await db.update(agents).set({
        adapterType: "paperclip_runner", adapterConfig: { provider, [key]: bindingId }, status: "running",
      }).where(eq(agents.id, agentId)).returning();
      await db.update(issues).set({
        conversationAgentId: agentId, conversationUserId: operatorId, conversationState: "active",
        responsibleUserId: operatorId, createdByUserId: operatorId,
      }).where(eq(issues.id, issueId));
      const sentAt = sql`${startedAt.toISOString()}::timestamptz + interval '100 microseconds'`;
      await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: operatorId,
        body: "Answer in this chat", createdAt: sentAt, updatedAt: sentAt });
      const [wake] = await db.insert(agentWakeupRequests).values({
        companyId, agentId, runId: run.id, source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
        idempotencyKey: `conversation-comment:${commentId}`, requestedByActorType: "user", requestedByActorId: operatorId,
        payload: withQueuedCommentIdsInWakePayload({ issueId, commentId }, [commentId]),
        status: "failed", requestedAt: sent, claimedAt: startedAt, finishedAt: failedAt,
      }).returning();
      const [failed] = await db.update(heartbeatRuns).set({
        invocationSource: "on_demand", triggerDetail: "manual", responsibleUserId: operatorId, wakeupRequestId: wake.id,
        executionStage: "preparing", createdAt: sentAt, startedAt: sql`${sentAt} + interval '200 microseconds'`,
        finishedAt: failedAt, controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: new Date(failedAt.getTime() + 60_000), errorCode: "plugin_worker_unavailable",
        resultJson: { ...run.resultJson, autoRetryDecisionPending: true },
        runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" } },
        contextSnapshot: { source: "issue.comment", issueId, commentId, wakeCommentId: commentId, wakeCommentIds: [commentId],
          conversationMode: true, conversationSessionGeneration: 0 },
      }).where(eq(heartbeatRuns.id, run.id)).returning();
      const schedule = (source = failed) => boundRetries().retries.scheduleBoundedRetryForRun(source, externalAgent, { now: failedAt });
      const children = () => db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, run.id)));
      return { companyId, agentId, issueId, bindingId, grantId: grant.id, commentId, failed, schedule, children };
    }

    it.each(["muse", "openai_dot", "claude_duet"] as const)("schedules one automatic %s retry for the original message", async provider => {
      const { schedule, children, issueId, failed, commentId } = await failedChat(provider);
      const results = await Promise.all([schedule(), schedule()]);
      const successors = await children();
      expect(successors).toMatchObject([{ status: "scheduled_retry", issueId, invocationSource: "automation",
        triggerDetail: "system", responsibleUserId: operatorId, scheduledRetryReason: "transient_failure",
        scheduledRetryAttempt: 1, startedAt: null, contextSnapshot: { wakeCommentIds: [commentId], retryOfRunId: failed.id } }]);
      for (const result of results) expect(result).toMatchObject({ outcome: "scheduled", run: { id: successors[0].id } });
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, successors[0].id));
      expect(wakes).toMatchObject([{ status: "queued", source: "automation", requestedByActorType: "system",
        requestedByActorId: null, payload: { issueId, retryOfRunId: failed.id, commentId } }]);
      expect(queuedCommentIdsFromWakePayload(wakes[0].payload)).toEqual([commentId]);
    });

    it("rechecks the configured live Muse resource before promotion", async () => {
      const { schedule, children } = await failedChat("muse");
      expect(await schedule()).toMatchObject({ outcome: "scheduled" });
      const [retry] = await children();
      try {
        publicOrigin = "https://changed.example.test";
        expect((await boundRetries().retries.promoteDueScheduledRetries(retry.scheduledRetryAt!)).runIds).toEqual([]);
        expect(await children()).toMatchObject([{ status: "cancelled", startedAt: null, errorCode: "agent_interaction_delivery_denied" }]);
      } finally {
        publicOrigin = "https://example.test";
      }
    });

    it("refuses an extra wake linked to the retry before promotion", async () => {
      const { companyId, agentId, issueId, commentId, schedule, children } = await failedChat("openai_dot");
      expect(await schedule()).toMatchObject({ outcome: "scheduled" });
      const [retry] = await children();
      await db.insert(agentWakeupRequests).values({ companyId, agentId, runId: retry.id, source: "on_demand",
        triggerDetail: "manual", status: "coalesced", finishedAt: new Date(), payload: { issueId, commentId } });
      expect((await boundRetries().retries.promoteDueScheduledRetries(retry.scheduledRetryAt!)).runIds).toEqual([]);
      expect(await children()).toMatchObject([{ status: "cancelled", startedAt: null, errorCode: "agent_interaction_delivery_denied" }]);
    });

    it("requires a new manual Duet pickup after promoting a failed chat's retry", async () => {
      const { companyId, agentId, bindingId, failed, schedule, children } = await failedChat("claude_duet");
      const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, bindingId));
      try {
        await accessService(db).setPrincipalPermission(companyId, "user", operatorId, "agents:create", true, operatorId);
        await db.insert(dotMailboxItems).values({ companyId, bindingId, bindingGeneration: binding.generation,
          kind: "pickup", sourceEventId: `duet-pickup:${failed.id}`, references: { runId: failed.id } });
        expect(await schedule()).toMatchObject({ outcome: "scheduled" });
        const [retry] = await children();
        expect(await pendingDuetPickup(db, binding)).toBeNull();
        const { retries, deps } = boundRetries();
        expect(await retries.promoteDueScheduledRetries(retry.scheduledRetryAt!)).toEqual({ promoted: 1, runIds: [retry.id] });
        expect(await pendingDuetPickup(db, binding)).toEqual({ runId: retry.id });
        expect(await collectedDuetRuns(db, companyId, agentId, bindingId, [failed.id, retry.id])).toEqual(new Set([failed.id]));
        expect(await children()).toMatchObject([{ id: retry.id, status: "queued", startedAt: null }]);
        expect(await deps.getRun(failed.id)).toMatchObject({ status: "failed", errorCode: "plugin_worker_unavailable" });
      } finally {
        await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.companyId, companyId));
        await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
      }
    });

    async function nativeChatRetry(provider: Parameters<typeof failedChat>[0]) {
      const chat = await failedChat(provider);
      expect(await chat.schedule()).toMatchObject({ outcome: "scheduled" });
      const [child] = await chat.children();
      expect(child.runnerProfileJson?.externalChatRetry).toBeDefined();
      const startedAt = child.scheduledRetryAt!;
      await db.update(heartbeatRuns).set({
        status: "running", runtimeMode: "native", nativeIssueId: chat.issueId, nativeSessionId: randomUUID(), startedAt,
        driverKind: provider === "muse" ? "muse_external" : provider === "openai_dot" ? "openai_dot_mcp" : "claude_duet_mcp",
      }).where(eq(heartbeatRuns.id, child.id));
      await db.update(agentWakeupRequests).set({ status: "claimed", claimedAt: startedAt })
        .where(eq(agentWakeupRequests.runId, child.id));
      async function attribution() {
        const [run] = await chat.children();
        const [issue] = await db.select().from(issues).where(eq(issues.id, chat.issueId));
        const [binding] = provider === "muse"
          ? await db.select().from(museAgentBindings).where(eq(museAgentBindings.id, chat.bindingId))
          : await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, chat.bindingId));
        return {
          direct: await isDirectOperatorChatMessage(db, binding, issue, run),
          message: await readDirectOperatorChatMessage(db, binding, issue, run),
        };
      }
      return { ...chat, child, attribution };
    }

    it.each(["muse", "openai_dot", "claude_duet"] as const)(
      "attributes the native %s automation retry to the original operator message", async provider => {
        const { attribution, commentId } = await nativeChatRetry(provider);
        expect(await attribution()).toEqual({ direct: true, message: { id: commentId, plainText: true } });
      },
    );

    it("retains the original Dot sender after acknowledging a separate correction", async () => {
      const { companyId, agentId, bindingId, issueId, child, attribution, commentId } = await nativeChatRetry("openai_dot");
      const [binding] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, bindingId));
      const [assignment] = await db.insert(dotRunnerAssignments).values({ companyId, agentId, runId: child.id, bindingId,
        bindingGeneration: binding.generation, normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1,
        status: "accepted", catalogDigest: "test", projection: {}, acceptedAt: new Date(), acceptBy: new Date(),
        expiresAt: new Date(Date.now() + 60_000) }).returning();
      const [correction] = await db.insert(issueComments).values({ companyId, issueId, authorUserId: operatorId, body: "Use blue." }).returning();
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "on_demand", triggerDetail: "manual",
        requestedByActorType: "user", requestedByActorId: operatorId, reason: "issue_commented", status: "deferred_issue_execution",
        payload: withQueuedCommentIdsInWakePayload({ issueId, dotAssignmentFollowUp: assignment.id }, [correction.id]) }).returning();
      expect((await attribution()).direct).toBe(true);
      await db.transaction(tx => acknowledgeExternalChatFeedback(tx, binding, assignment, [correction.id]));
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))
        .toMatchObject([{ status: "coalesced", runId: child.id }]);
      expect(await externalChatRetryIsCurrent(db, db, child, { binding, issueId })).toBe(true);
      expect(await attribution()).toEqual({ direct: true, message: { id: commentId, plainText: true } });
    });

    it.each(["expired subscription", "expired refresh", "removed operator"] as const)("refuses setup after %s", async change => {
      const { companyId, bindingId, grantId, schedule } = await failedChat(change === "expired subscription" ? "openai_dot" : "muse");
      if (change === "expired subscription") await db.update(mcpEventSubscriptions).set({ expiresAt: new Date(0) })
        .where(eq(mcpEventSubscriptions.bindingId, bindingId));
      if (change === "expired refresh") await db.update(mcpOauthTokens).set({ expiresAt: new Date(0) }).where(eq(mcpOauthTokens.grantId, grantId));
      if (change === "removed operator") await db.delete(companyMemberships).where(and(
        eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, operatorId)));
      expect(await schedule()).toMatchObject({ outcome: "not_scheduled" });
    });

    it.each(["cancelled user wake", "changed sender", "revoked grant", "replacement grant", "binding generation",
      "new session", "edited message", "grouped messages", "coalesced retry", "missing proof", "forged context", "Stop"] as const)(
      "withholds direct chat attribution from a native retry after %s", async change => {
        const { child, failed, bindingId, grantId, issueId, commentId, attribution } = await nativeChatRetry("muse");
        const originalWake = eq(agentWakeupRequests.runId, failed.id);
        const update = (patch: Partial<Run>) => db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, child.id));
        if (change === "cancelled user wake") await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(originalWake);
        if (change === "changed sender") await db.update(agentWakeupRequests).set({ requestedByActorId: "someone-else" }).where(originalWake);
        if (change === "revoked grant") await db.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, grantId));
        if (change === "replacement grant") {
          const [grant] = await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.id, grantId));
          const [replacement] = await db.insert(mcpOauthGrants).values({ ...grant, id: randomUUID() }).returning();
          await db.update(museAgentBindings).set({ grantId: replacement.id }).where(eq(museAgentBindings.id, bindingId));
        }
        if (change === "binding generation") await db.update(museAgentBindings).set({ generation: 2 }).where(eq(museAgentBindings.id, bindingId));
        if (change === "new session") await db.update(issues).set({ conversationSessionGeneration: 1 }).where(eq(issues.id, issueId));
        if (change === "edited message") await db.update(issueComments).set({ body: "A different request", updatedAt: new Date() })
          .where(eq(issueComments.id, commentId));
        if (change === "grouped messages") await update({ contextSnapshot: { ...child.contextSnapshot, wakeCommentIds: [randomUUID(), commentId] } });
        if (change === "coalesced retry") await db.update(agentWakeupRequests).set({ coalescedCount: 1 }).where(eq(agentWakeupRequests.runId, child.id));
        if (change === "missing proof") await update({ runnerProfileJson: null });
        if (change === "forged context") await update({ runnerProfileJson: null,
          contextSnapshot: { ...child.contextSnapshot, externalChatRetry: child.runnerProfileJson?.externalChatRetry } });
        if (change === "Stop") await update({ resultJson: { operatorInterrupted: true } });
        expect(await attribution()).toEqual({ direct: false, message: undefined });
      },
    );

    it.each(["exact", "missing", "malformed", "mismatched"] as const)(
      "checks the %s preparation receipt after the controller lease clears", async proof => {
        const { failed, schedule, children } = await failedChat("muse");
        const source = and(eq(heartbeatRuns.companyId, failed.companyId), eq(heartbeatRuns.id, failed.id));
        const [released] = await db.update(heartbeatRuns).set({
          controllerLeaseExpiresAt: null, startedAt: new Date(failed.startedAt!.getTime() + 1),
          resultJson: sql`${heartbeatRuns.resultJson} - 'autoRetryDecisionPending'`,
        }).where(source).returning();
        if (proof !== "missing") {
          expect(await recordLegacyPreparationSettlement(db, released, () => true)).toBe(true);
          if (proof === "malformed") await db.update(heartbeatRuns).set({
            legacyProcessSettlement: sql`${heartbeatRuns.legacyProcessSettlement} - 'adapterDispatched'`,
          }).where(source);
          if (proof === "mismatched") await db.update(heartbeatRuns).set({
            legacyProcessSettlement: sql`${heartbeatRuns.legacyProcessSettlement} || jsonb_build_object('runId', ${randomUUID()}::text)`,
          }).where(source);
        }
        const [current] = await db.select().from(heartbeatRuns).where(source);
        expect(await schedule(current)).toMatchObject({ outcome: proof === "exact" ? "scheduled" : "not_scheduled" });
        expect(await children()).toHaveLength(proof === "exact" ? 1 : 0);
      },
    );

    it.each(["Stop", "interruption", "missing proof", "native run", "provider event", "lost checkout", "changed owner",
      "new session", "edited message", "newer reply", "revocation", "coalesced wake", "provider work", "unknown dispatch",
      "revoked grant", "foreign active lease", "Stop hold", "fenced", "settled", "pending operation"] as const)(
      "refuses a stale scheduler snapshot after %s", async change => {
        const { schedule, children, failed, companyId, agentId, issueId, commentId, bindingId, grantId } =
          await failedChat(change === "settled" ? "openai_dot" : "muse");
        const runId = failed.id;
        const changeRun = (patch: Partial<Run>) => db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, runId));
        const changeIssue = (patch: Partial<typeof issues.$inferSelect>) => db.update(issues).set(patch).where(eq(issues.id, issueId));
        if (change === "Stop") await changeRun({ resultJson: { ...failed.resultJson, startupCancellation: { requested: true } } });
        if (change === "interruption") await changeRun({ resultJson: { ...failed.resultJson, operatorInterrupted: true } });
        if (change === "missing proof") await changeRun({ resultJson: { autoRetryDecisionPending: true } });
        if (change === "foreign active lease") await changeRun({ controllerBootId: randomUUID() });
        if (change === "native run") await changeRun({ runtimeMode: "native" });
        if (change === "provider work") await changeRun({ resultJson: { ...failed.resultJson,
          executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } });
        if (change === "unknown dispatch") await changeRun({ processPid: 1234 });
        if (change === "coalesced wake") await db.update(agentWakeupRequests).set({ coalescedCount: 1 })
          .where(eq(agentWakeupRequests.runId, runId));
        if (change === "newer reply") await db.insert(issueComments).values({ companyId, issueId, authorUserId: operatorId, body: "Wait" });
        if (change === "revocation") await db.update(museAgentBindings).set({ status: "revoked", revokedAt: new Date() })
          .where(eq(museAgentBindings.id, bindingId));
        if (change === "revoked grant") await db.update(mcpOauthGrants).set({ revokedAt: new Date() })
          .where(eq(mcpOauthGrants.id, grantId));
        if (change === "provider event") await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1, eventType: "turn.accepted" });
        if (change === "lost checkout") await changeIssue({ executionRunId: null, checkoutRunId: null });
        if (change === "changed owner") await changeIssue({ conversationUserId: "new-owner" });
        if (change === "new session") await changeIssue({ conversationSessionGeneration: 1 });
        if (change === "edited message") await db.update(issueComments).set({ body: "A different request", updatedAt: new Date() })
          .where(eq(issueComments.id, commentId));
        if (change === "Stop hold") await db.insert(externalAgentHolds).values({ companyId, agentId, provider: "muse",
          bindingId, bindingGeneration: 1, runId, assignmentId: randomUUID(), workerUnknown: true });
        if (change === "fenced" || change === "settled" || change === "pending operation") {
          const assignment = { id: randomUUID(), companyId, agentId, runId, bindingId, bindingGeneration: 1,
            normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1,
            catalogDigest: "test", projection: {}, acceptBy: new Date(), expiresAt: new Date() };
          if (change === "settled") await db.insert(dotRunnerAssignments).values({ ...assignment, status: "settled" });
          else await db.insert(museRunnerAssignments).values({ ...assignment, status: "fenced" });
          if (change === "pending operation") await db.insert(museRunnerOperations).values({ companyId, assignmentId: assignment.id,
            requestId: randomUUID(), digest: "test", command: { command: "tool" }, status: "pending" });
        }
        expect(await schedule()).toMatchObject({ outcome: "not_scheduled" });
        expect(await children()).toEqual([]);
      },
    );
  });

  it("does not create an automatic retry or exhausted-retry attention card for expired Duet work", async () => {
    const { agent, run } = await fixture();
    const [duet] = await db.update(agents).set({ adapterType: "paperclip_runner", adapterConfig: { provider: "claude_duet" } })
      .where(eq(agents.id, agent.id)).returning();
    const [failed] = await db.update(heartbeatRuns).set({ runtimeMode: "native", driverKind: "claude_duet_mcp",
      errorCode: "native_provider_terminal_failed", resultJson: { originalFailureCode: "dot_assignment_expired",
        executionRecovery: { providerWorkStarted: true } } }).where(eq(heartbeatRuns.id, run.id)).returning();
    const { retries, deps } = boundRetries();
    const retry = await retries.scheduleBoundedRetryForRun(failed!, duet!, { now, maxAttempts: 0 });
    expect(retry.outcome).toBe("not_scheduled");
    expect(deps.appendRunEvent).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id))).toEqual([]);
  });

  it.each([
    { label: "providerWorkStarted is true", errorCode: "runner_revision_mismatch", resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
    { label: "executionRecovery is absent", errorCode: "runner_revision_mismatch", resultJson: {} },
    { label: "executionRecovery is non-bootstrap", errorCode: "runner_revision_mismatch", resultJson: { executionRecovery: { kind: "interrupted", providerWorkStarted: false } } },
    { label: "non-revision-mismatch failure", errorCode: "reusable_sandbox_resume_failed", resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } },
  ])(
    "keeps external-execution refusal for muse/openai_dot when $label",
    async ({ errorCode, resultJson }) => {
      const { run, agent } = await fixture();
      const [externalAgent] = await db.update(agents).set({
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "muse" },
      }).where(eq(agents.id, agent.id)).returning();
      const [failed] = await db.update(heartbeatRuns).set({
        runtimeMode: "native",
        errorCode,
        runnerProfileJson: {
          adapterDispatch: { adapterType: "paperclip_runner" },
          nativeExecutionInput: { provider: { kind: "muse" } },
        },
        resultJson,
      }).where(eq(heartbeatRuns.id, run.id)).returning();

      const result = await boundRetries().retries.scheduleBoundedRetryForRun(failed!, externalAgent!, { now });
      expect(result).toMatchObject({
        outcome: "not_scheduled",
        reason: "Dot external execution must be reconciled before a new assignment; Paperclip cannot confirm its external stop.",
      });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id))).toEqual([]);
    },
  );

  it.each([
    { provider: "muse", turnStarted: false },
    { provider: "openai_dot", turnStarted: false },
    { provider: "muse", turnStarted: true },
  ] as const)(
    "routes native failRun runner_revision_mismatch through scheduleBoundedRetryForRun for $provider (turnStarted=$turnStarted)",
    async ({ provider, turnStarted }) => {
      const { companyId, agent, issue } = await fixture();
      const [externalAgent] = await db.update(agents).set({
        adapterType: "paperclip_runner",
        adapterConfig: { provider },
      }).where(eq(agents.id, agent.id)).returning();
      const [wake] = await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: agent.id,
        source: "on_demand",
        status: "claimed",
      }).returning();
      const [nativeRun] = await db.insert(heartbeatRuns).values({
        companyId,
        agentId: agent.id,
        scopeKind: "issue",
        issueId: issue.id,
        nativeIssueId: issue.id,
        wakeupRequestId: wake!.id,
        status: "running",
        runtimeMode: "native",
        runnerProfileJson: {
          adapterDispatch: { adapterType: "paperclip_runner" },
          nativeExecutionInput: { provider: { kind: provider } },
        },
        contextSnapshot: { issueId: issue.id },
      }).returning();
      await db.update(issues).set({ executionRunId: nativeRun!.id, checkoutRunId: nativeRun!.id }).where(eq(issues.id, issue.id));
      await db.insert(nativeRunFinalizations).values({
        companyId,
        issueId: issue.id,
        runId: nativeRun!.id,
        phase: "terminal_failure",
        failureCode: "runner_revision_mismatch",
        leaseOwner: null,
        resultId: null,
        recoveryState: null,
      });
      if (turnStarted) {
        await appendHeartbeatRunEvent(db, {
          companyId,
          agentId: agent.id,
          runId: nativeRun!.id,
          eventType: "turn.started",
          stream: "system",
          level: "info",
          message: "Provider started",
        });
      }

      const state = createHeartbeatRunState(db);
      const { retries } = boundRetries();
      const lifecycleDeps: HeartbeatLifecycleDependencies = {
        ...state,
        ...createHeartbeatRunPreparation(db),
        issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
        recovery: { escalateStrandedAssignedIssue: vi.fn() },
        companySkills: { completeTestRunForIssue: vi.fn() },
        budgets: { getInvocationBlock: vi.fn(async () => null) },
        treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
        enqueueWakeup: vi.fn(),
        getCurrentUserRedactionOptions: vi.fn(async () => ({ enabled: false })),
        getAgentInvokability: (target: Agent | null | undefined) => evaluateAgentInvokabilityFromDb(db, target),
        emitTerminalAgentTaskRun: vi.fn(),
        budgetHooks: {},
      };
      const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
      const completionDeps: HeartbeatRunCompletionDependencies = {
        ...state,
        ...lifecycle,
        classifyAndPersistRunLiveness: async r => r,
        completeSkillTestRunForHeartbeatOutcome: async () => null,
        refreshContinuationSummaryForRun: async () => null,
        findRunIssueComment: async () => null,
        findLatestCompletedFinalAgentMessage: async () => null,
        finalizeIssueCommentPolicy: async () => ({ outcome: "not_applicable", queuedRun: null }),
        handleIssueReviewPathDisposition: async () => undefined,
        handleRunLivenessContinuation: vi.fn(),
        handleSuccessfulRunHandoff: vi.fn(),
        updateRuntimeState: vi.fn(),
        scheduleBoundedRetryForRun: retries.scheduleBoundedRetryForRun,
        scheduleInteractionContinuationInfrastructureRetryIfEligible: async () => null,
        timerClaimWasFirstHeartbeat: () => undefined,
        releaseIssueExecutionAndPromote: async () => undefined,
        finalizeAgentStatus: async () => undefined,
        enqueueWakeup: vi.fn(),
        issuesSvc: { addComment: vi.fn() },
        recovery: { reconcileLegacyContinuation: vi.fn(), reconcileResolvedDependencyWakeBackstop: vi.fn() },
        getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
        budgetHooks: {},
        runLogStore: { finalize: async () => ({ bytes: 0, sha256: "log", compressed: false }) },
        traceStore: { finalize: vi.fn() },
        processRunCancellationSettlements: new Map(),
        failedProcessRunCancellations: new Map(),
      };
      const completion = createHeartbeatRunCompletion(db, completionDeps);
      const mismatch = Object.assign(
        new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
        {
          data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
          pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
        },
      );
      const rpcMismatch = new Error("Plugin Runner task failed", {
        cause: new JsonRpcCallError({
          code: -32002,
          message: mismatch.message,
          data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        }),
      });
      const sessionConfigMetadata = await buildEffectiveRunSessionConfigMetadata({
        adapterType: externalAgent!.adapterType,
        effectiveAdapterConfig: externalAgent!.adapterConfig as Record<string, unknown>,
        agentRuntimeConfig: {},
        issueOverrides: null,
        workspaceConfig: null,
        environment: null,
        environmentEnv: null,
        projectEnv: null,
        routineEnv: null,
        runtimeSkills: [],
      });
      await completion.failRun({
        run: nativeRun!,
        runId: nativeRun!.id,
        agent: externalAgent!,
        issueId: issue.id,
        issueRef: null,
        signal: new AbortController().signal,
        err: rpcMismatch,
        output: {
          handle: { store: "local_file", logRef: "test-log" },
          outputProgressState: { pending: null },
          flushOutputProgress: async () => {},
          stdoutExcerpt: "",
          stderrExcerpt: "",
        },
        session: {
          runtimeForAdapter: { sessionId: null, sessionDisplayId: null },
          previousSessionParams: null,
          taskKey: null,
          configuredModel: null,
          sessionConfigMetadata,
        },
        readFailureReportSecrets: () => [],
        identityRedactor: createAgentIdentityRedactor(),
        requiredWorkspaceRestoreEvidence: {},
        legacyAdapterEntered: false,
        goalCheckpointSession: { current: null },
        previousSessionDisplayId: null,
        taskSession: null,
      });

      const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, nativeRun!.id));
      expect(updatedRun).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
      const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, nativeRun!.id));
      if (turnStarted) {
        expect(successors).toEqual([]);
        expect(updatedRun!.error).toContain("not retrying automatically");
      } else {
        expect(successors).toHaveLength(1);
        expect(successors[0]).toMatchObject({
          status: "scheduled_retry",
          scheduledRetryReason: "runner_revision_wait",
          scheduledRetryAttempt: 1,
        });
        const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, nativeRun!.id));
        expect(coordinator?.failureDetail).toMatchObject({ successorRunId: successors[0]!.id });
      }
    },
  );

  it("waits out a storage outage in its own lane without spending failure retries", async () => {
    const { run, agent } = await fixture();
    const ledger = { executionRetryAccounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0 } };
    let [failed] = await db.update(heartbeatRuns).set({ status: "failed", errorCode: "storage_unavailable",
      contextSnapshot: { ...run.contextSnapshot, ...ledger } }).where(eq(heartbeatRuns.id, run.id)).returning();
    for (let attempt = 1; attempt <= 10; attempt++) {
      const result = await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, { now });
      expect(result.outcome).toBe("scheduled");
      const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, failed!.id));
      expect(successor).toMatchObject({ scheduledRetryReason: "storage_unavailable_wait", scheduledRetryAttempt: attempt });
      expect(successor!.contextSnapshot).toMatchObject({ executionRetryAccounting: { failureRetries: 1 } });
      [failed] = await db.update(heartbeatRuns).set({ status: "failed", errorCode: "storage_unavailable", finishedAt: now,
        resultJson: run.resultJson })
        .where(eq(heartbeatRuns.id, successor!.id)).returning();
      await db.update(issues).set({ executionRunId: successor!.id, checkoutRunId: successor!.id }).where(eq(issues.id, run.issueId!));
    }
    expect(await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, { now }))
      .toMatchObject({ outcome: "retry_exhausted", maxAttempts: 10 });
  });

  it("keeps an answered interaction through a storage outage wait", async () => {
    const { run, agent } = await fixture();
    const snapshot = { ...run.contextSnapshot, interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions",
      mutation: "interaction", wakeReason: "issue_commented" };
    const [failed] = await db.update(heartbeatRuns).set({ errorCode: "storage_unavailable", contextSnapshot: snapshot })
      .where(eq(heartbeatRuns.id, run.id)).returning();
    expect((await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, { now })).outcome).toBe("scheduled");
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor).toMatchObject({ scheduledRetryReason: "storage_unavailable_wait" });
    expect(isResolvedInteractionContinuationWakeContext(successor!.contextSnapshot)).toBe(true);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, successor!.wakeupRequestId!));
    expect(wake!.payload).toMatchObject({ mutation: "interaction", interactionId: "interaction-1", retryReason: "storage_unavailable_wait" });
  });

  it("resolves current skills on a retry while retaining the failed attempt snapshot", async () => {
    const {run,agent}=await fixture();
    const snapshot={...run.contextSnapshot,skillVersions:{"company/review":"v1"},skillSelectionSnapshot:true,shadowedSkills:[{key:"old",shadowedBy:"company/review"}]};
    await db.update(heartbeatRuns).set({contextSnapshot:snapshot}).where(eq(heartbeatRuns.id,run.id));
    await db.update(agents).set({adapterConfig:writePaperclipSkillSyncPreference({},[{key:"company/review",versionId:"v2"}])}).where(eq(agents.id,agent.id));
    const result=await boundRetries().retries.scheduleBoundedRetryForRun({...run,contextSnapshot:snapshot},agent,{now,random:()=>0});
    expect(result.outcome).toBe("scheduled");
    const [successor]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId,run.id));
    expect(successor!.contextSnapshot).not.toHaveProperty("skillVersions");
    expect(successor!.contextSnapshot).not.toHaveProperty("skillSelectionSnapshot");
    expect(successor!.contextSnapshot).not.toHaveProperty("shadowedSkills");
    const [history]=await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id,run.id));
    expect(history!.contextSnapshot).toEqual(snapshot);
  });

  it("reuses one successor across concurrent factories and keeps writes committed before callbacks", async () => {
    const { run, agent, issue, companyId } = await fixture();
    const first = boundRetries(), second = boundRetries();
    for (const binding of [first, second]) {
      binding.deps.appendRunEvent.mockImplementation(async (_source, event) => {
        const retryId = event.payload?.retryRunId;
        expect(typeof retryId).toBe("string");
        expect(await binding.deps.getRun(retryId as string)).toMatchObject({ retryOfRunId: run.id });
      });
    }
    const results = await Promise.all([
      first.retries.scheduleBoundedRetryForRun(run, agent, { now, random: () => 0 }),
      second.retries.scheduleBoundedRetryForRun(run, agent, { now, random: () => 0 }),
    ]);
    expect(results.every((result) => result.outcome === "scheduled")).toBe(true);
    const successors = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, run.id)));
    expect(successors).toHaveLength(1);
    const successor = successors[0];
    expect(successor).toMatchObject({
      status: "scheduled_retry", issueId: issue.id, responsibleUserId: "retry-user",
      scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure",
    });
    expect(successor.contextSnapshot).toMatchObject({ retryOfRunId: run.id, codexTransientFallbackMode: "same_session" });
    expect(first.deps.resolveResponsibleUserIdForRunContext).toHaveBeenCalledWith(run, expect.objectContaining({ retryOfRunId: run.id }));
    const [locked] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(locked).toMatchObject({ executionRunId: successor.id, checkoutRunId: null });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, successor.id))).toHaveLength(1);
    expect(await boundRetries().retries.scheduleBoundedRetry(run.id, { now })).toMatchObject({ outcome: "scheduled", run: { id: successor.id }, reusedExisting: true });
    expect(first.deps.appendRunEvent).toHaveBeenCalledTimes(1);
    expect(second.deps.appendRunEvent).toHaveBeenCalledTimes(1);
  });

  it("promotes only due retries and publishes after commit", async () => {
    const { run } = await fixture();
    const { retries, deps } = boundRetries();
    const scheduled = await retries.scheduleBoundedRetry(run.id, { now, delayMs: 60_000 });
    expect(scheduled.outcome).toBe("scheduled");
    if (scheduled.outcome !== "scheduled") throw new Error("Expected retry");
    expect(await retries.promoteDueScheduledRetries(now)).toEqual({ promoted: 0, runIds: [] });
    deps.applyRunDispatchPostCommitEffects.mockClear();
    const committedStatuses: string[] = [];
    const reads: Promise<void>[] = [];
    deps.applyRunDispatchPostCommitEffects.mockImplementation(() => {
      // Read outside the dispatch transaction after the callback is invoked.
      // The assertion below waits for that read without making publication async.
      reads.push(deps.getRun(scheduled.run.id).then((row) => { committedStatuses.push(row!.status); }));
    });
    expect(await retries.promoteDueScheduledRetries(scheduled.dueAt)).toEqual({ promoted: 1, runIds: [scheduled.run.id] });
    await Promise.all(reads);
    expect(committedStatuses).toEqual(["queued"]);
    expect(deps.applyRunDispatchPostCommitEffects).toHaveBeenCalledWith([expect.objectContaining({ kind: "run_queued", runId: scheduled.run.id })]);
  });

  it("binds retry-now to the requested issue and persists its actor before promotion", async () => {
    const selected = await fixture(), other = await fixture();
    const { retries, deps } = boundRetries();
    const scheduled = await retries.scheduleBoundedRetry(selected.run.id, { now, delayMs: 60_000 });
    const foreign = await retries.scheduleBoundedRetry(other.run.id, { now, delayMs: 60_000 });
    if (scheduled.outcome !== "scheduled" || foreign.outcome !== "scheduled") throw new Error("Expected retries");
    expect(await retries.retryScheduledRetryNow({ issueId: selected.issue.id, actor: { actorType: "user", actorId: "retry-user" }, now })).toMatchObject({
      outcome: "promoted", scheduledRetry: { runId: scheduled.run.id, status: "queued" },
    });
    expect(await deps.getRun(scheduled.run.id)).toMatchObject({ contextSnapshot: {
      retryNowRequestedByActorType: "user", retryNowRequestedByActorId: "retry-user", retryNowRequestedAt: now.toISOString(),
    } });
    expect(await deps.getRun(foreign.run.id)).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: foreign.dueAt });
    expect(await retries.retryScheduledRetryNow({ issueId: selected.issue.id, now })).toMatchObject({ outcome: "already_promoted" });
  });

  it("schedules a single retry one minute after reset for a limit reset error", async () => {
    const { run, agent } = await fixture();
    const testNow = new Date("2026-10-08T14:00:00Z");
    const [failed] = await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "provider_quota",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        errorFamily: "provider_quota",
        retryNotBefore: "2026-10-08T15:00:00.000Z",
      },
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    const result = await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, { now: testNow });
    expect(result.outcome).toBe("scheduled");
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
      scheduledRetryAt: new Date("2026-10-08T15:01:00.000Z"),
    });
  });

  it("schedules quota retry when earlier transient retry occurred in database", async () => {
    const { run, agent } = await fixture();
    const testNow = new Date("2026-10-08T14:00:00Z");
    const [failed] = await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "provider_quota",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
      contextSnapshot: {
        issueId: run.issueId,
        executionRetryAccounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0 },
      },
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        errorFamily: "provider_quota",
        retryNotBefore: "2026-10-08T15:00:00.000Z",
      },
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    const result = await boundRetries().retries.scheduleBoundedRetryForRun(failed!, agent, { now: testNow });
    expect(result.outcome).toBe("scheduled");
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
      scheduledRetryAt: new Date("2026-10-08T15:01:00.000Z"),
    });
    expect((successor?.contextSnapshot as Record<string, unknown> | null)?.providerQuotaRetryAttempt).toBe(1);
  });

  it.each([undefined, "2026-10-08T15:00:00.000Z"])(
    "counts a quota retry and exhausts it when the reset time becomes known (initial reset: %s)",
    async (retryNotBefore) => {
      const { run, agent, issue } = await fixture();
      const testNow = new Date("2026-10-08T14:00:00Z");
      const [failed] = await db.update(heartbeatRuns).set({
        errorCode: "provider_quota",
        resultJson: { ...run.resultJson, errorFamily: "provider_quota", ...(retryNotBefore ? { retryNotBefore } : {}) },
      }).where(eq(heartbeatRuns.id, run.id)).returning();
      const { retries } = boundRetries();
      const result = await retries.scheduleBoundedRetryForRun(failed!, agent, { now: testNow, quotaWaitElapsed: true });
      expect(result.outcome).toBe("scheduled");
      const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      expect(successor!.contextSnapshot).toMatchObject({ providerQuotaRetryAttempt: 1 });
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, successor!.wakeupRequestId!));
      expect(wake!.payload).toMatchObject({ providerQuotaRetryAttempt: 1 });
      if (retryNotBefore) {
        expect(successor!.contextSnapshot).toHaveProperty("providerQuotaRetryNotBefore", retryNotBefore);
      } else {
        expect(successor!.contextSnapshot).not.toHaveProperty("providerQuotaRetryNotBefore");
      }
      const [retried] = await db.update(heartbeatRuns).set({
        status: "failed", finishedAt: testNow, errorCode: "provider_quota",
        resultJson: { ...run.resultJson, errorFamily: "provider_quota", retryNotBefore: "2026-10-08T16:00:00.000Z" },
      }).where(eq(heartbeatRuns.id, successor!.id)).returning();
      await db.update(issues).set({ executionRunId: successor!.id, checkoutRunId: successor!.id }).where(eq(issues.id, issue.id));
      expect(await retries.scheduleBoundedRetryForRun(retried!, agent, { now: testNow }))
        .toMatchObject({ outcome: "retry_exhausted", attempt: 2, maxAttempts: 1 });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, successor!.id))).toEqual([]);
    },
  );

  it("schedules standard bounded retry for temporary model capacity failure and preserves quota retry for successor usage-limit failure", async () => {
    const { run, agent, issue } = await fixture();
    const testNow = new Date("2026-10-08T14:00:00Z");
    const [failed] = await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "provider_quota",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        errorFamily: "provider_quota",
        errorMessage: "The requested model is at capacity. Please try again later.",
      },
    }).where(eq(heartbeatRuns.id, run.id)).returning();
    const { retries, deps } = boundRetries();
    const result = await retries.scheduleBoundedRetryForRun(failed!, agent, { now: testNow, random: () => 0 });
    expect(result.outcome).toBe("scheduled");
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
      scheduledRetryAt: new Date(testNow.getTime() + 24_000),
    });
    expect(successor!.contextSnapshot).not.toHaveProperty("providerQuotaRetryAttempt");
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, successor!.wakeupRequestId!));
    expect(wake!.payload).not.toHaveProperty("providerQuotaRetryAttempt");
    expect(deps.appendRunEvent).toHaveBeenCalledWith(failed, expect.objectContaining({
      eventType: "lifecycle",
      payload: expect.not.objectContaining({ providerQuotaRetryAttempt: expect.anything() }),
    }));

    const [retried] = await db.update(heartbeatRuns).set({
      status: "failed",
      finishedAt: testNow,
      errorCode: "provider_quota",
      resultJson: { ...run.resultJson, errorFamily: "provider_quota", retryNotBefore: "2026-10-08T15:00:00.000Z" },
    }).where(eq(heartbeatRuns.id, successor!.id)).returning();
    await db.update(issues).set({ executionRunId: successor!.id, checkoutRunId: successor!.id }).where(eq(issues.id, issue.id));

    const result2 = await retries.scheduleBoundedRetryForRun(retried!, agent, { now: testNow });
    expect(result2.outcome).toBe("scheduled");
    const [successor2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, successor!.id));
    expect(successor2).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
      scheduledRetryAt: new Date("2026-10-08T15:01:00.000Z"),
    });
    expect(successor2!.contextSnapshot).toMatchObject({
      providerQuotaRetryAttempt: 1,
      providerQuotaRetryNotBefore: "2026-10-08T15:00:00.000Z",
    });
    const [wake2] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, successor2!.wakeupRequestId!));
    expect(wake2!.payload).toMatchObject({
      providerQuotaRetryAttempt: 1,
      providerQuotaRetryNotBefore: "2026-10-08T15:00:00.000Z",
    });
    expect(deps.appendRunEvent).toHaveBeenCalledWith(retried, expect.objectContaining({
      eventType: "lifecycle",
      payload: expect.objectContaining({
        providerQuotaRetryAttempt: 1,
        providerQuotaRetryNotBefore: "2026-10-08T15:00:00.000Z",
      }),
    }));

    const [retried2] = await db.update(heartbeatRuns).set({
      status: "failed",
      finishedAt: testNow,
      errorCode: "provider_quota",
      resultJson: { ...run.resultJson, errorFamily: "provider_quota", retryNotBefore: "2026-10-08T16:00:00.000Z" },
    }).where(eq(heartbeatRuns.id, successor2!.id)).returning();
    await db.update(issues).set({ executionRunId: successor2!.id, checkoutRunId: successor2!.id }).where(eq(issues.id, issue.id));

    expect(await retries.scheduleBoundedRetryForRun(retried2!, agent, { now: testNow }))
      .toMatchObject({ outcome: "retry_exhausted", attempt: 2, maxAttempts: 1 });
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, successor2!.id))).toEqual([]);
  });

  it("drops stale retained executionPolicy from retry contextSnapshot so updated agent trustPreset applies", async () => {
    const { companyId, agent, issue, run } = await fixture();
    const staleBoundary = {
      mode: "low_trust_review",
      companyId,
      rootIssueId: issue.id,
    };
    const staleSnapshot = {
      issueId: issue.id,
      executionPolicy: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustPreset: "low_trust_review",
          trustBoundary: staleBoundary,
        },
      },
    };
    await db.update(heartbeatRuns).set({ contextSnapshot: staleSnapshot }).where(eq(heartbeatRuns.id, run.id));
    await db.update(agents).set({ permissions: { trustPreset: "standard" } }).where(eq(agents.id, agent.id));
    const [updatedAgent] = await db.select().from(agents).where(eq(agents.id, agent.id));
    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    const { retries } = boundRetries();
    const scheduled = await retries.scheduleBoundedRetryForRun(updatedRun!, updatedAgent!, { now, random: () => 0 });
    expect(scheduled.outcome).toBe("scheduled");
    if (scheduled.outcome !== "scheduled") throw new Error("Expected scheduled retry");
    const retryContext = scheduled.run.contextSnapshot as Record<string, unknown>;
    expect(retryContext).not.toHaveProperty("executionPolicy");
    const { resolveCoreTrustPreset } = await import("../trust-preset-resolver.js");
    expect(resolveCoreTrustPreset({
      companyId,
      agent: updatedAgent!,
      run: { companyId, executionPolicy: retryContext.executionPolicy },
    })).toMatchObject({ kind: "standard", preset: "standard" });
  });
});

describe("interrupted preparation retry schedule", () => {
  it("retries a preparation a restart interrupted at once, and backs off only if it keeps being interrupted", () => {
    const now = new Date("2026-11-09T11:09:41.846Z");
    const first = extracted.computeInterruptedPreparationRetrySchedule(1, now, () => 0.5);
    expect(first).toMatchObject({ attempt: 1, delayMs: 0, dueAt: now });
    const second = extracted.computeInterruptedPreparationRetrySchedule(2, now, () => 0.5);
    expect(second?.delayMs).toBeGreaterThan(0);
    expect(second).toMatchObject({ attempt: 2, baseDelayMs: extracted.BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS[0] });
    // Later attempts keep the longest transient delay.
    expect(extracted.computeInterruptedPreparationRetrySchedule(5, now, () => 0.5))
      .toMatchObject({ attempt: 5, baseDelayMs: extracted.BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS.at(-1) });
    expect(extracted.computeInterruptedPreparationRetrySchedule(0, now)).toBeNull();
  });
});

