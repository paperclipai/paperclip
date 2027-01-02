import { describe, expect, it } from "vitest";
import { LIVE_EVENT_TYPES, type LiveEventType } from "@paperclipai/shared";
import {
  ATTENTION_NEUTRAL_LIVE_EVENT_TYPES,
  attentionNeutralRunUpdate,
  attentionNeutralWakeupUpdate,
  attentionSummaryClearCauseForLiveEvent,
  attentionSummaryClearCauseForMutation,
  mutationChangedNoRows,
  shouldInvalidateAttentionSummaryForAgentUpdate,
  shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert,
  shouldInvalidateAttentionSummaryForHeartbeatRunUpdate,
  shouldInvalidateAttentionSummaryForLiveEvent,
  shouldInvalidateAttentionSummaryForWakeupUpdate,
} from "./attention-live-invalidation.js";

describe("shouldInvalidateAttentionSummaryForLiveEvent", () => {
  it("skips invalidation for high-frequency run streaming telemetry events", () => {
    const neutralEvents: LiveEventType[] = [
      "heartbeat.run.log",
      "heartbeat.run.event",
      "heartbeat.run.progress",
      "heartbeat.run.startup_stage",
      "heartbeat.run.activity",
      "heartbeat.run.tool_progress",
    ];
    for (const type of neutralEvents) {
      expect(shouldInvalidateAttentionSummaryForLiveEvent({ type })).toBe(false);
    }
    expect(ATTENTION_NEUTRAL_LIVE_EVENT_TYPES.size).toBe(neutralEvents.length);
    expect(
      shouldInvalidateAttentionSummaryForLiveEvent({
        type: "agent.session.goal.changed",
        payload: { issueId: "i1", goalStatusChanged: false },
      }),
    ).toBe(false);
    expect(
      shouldInvalidateAttentionSummaryForLiveEvent({
        type: "agent.session.goal.changed",
        payload: { issueId: "i1", goalStatusChanged: true },
      }),
    ).toBe(true);
    expect(
      shouldInvalidateAttentionSummaryForLiveEvent({
        type: "agent.session.goal.changed",
        payload: { issueId: "i1" },
      }),
    ).toBe(true);
  });

  it("invalidates immediately for state-changing live events", () => {
    const stateChangingEvents: LiveEventType[] = [
      "heartbeat.run.queued",
      "heartbeat.run.status",
      "agent.status",
      "agent.runtime_state.updated",
      "agent.session.goal.changed",
      "activity.logged",
      "external_object.updated",
      "plugin.ui.updated",
      "plugin.worker.crashed",
      "plugin.worker.restarted",
      "agent_setup_progress.updated",
      "ai_provider.budget_exhausted",
      "cloud_trial.status.updated",
      "team.break_glass_read",
    ];
    for (const type of stateChangingEvents) {
      expect(shouldInvalidateAttentionSummaryForLiveEvent({ type })).toBe(true);
    }
    // Every declared LIVE_EVENT_TYPE must be accounted for in either set.
    expect(stateChangingEvents.length + ATTENTION_NEUTRAL_LIVE_EVENT_TYPES.size).toBe(
      LIVE_EVENT_TYPES.length,
    );
  });

  it("fails closed for unknown, missing, or empty event types", () => {
    expect(shouldInvalidateAttentionSummaryForLiveEvent({ type: "unknown.future.event" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForLiveEvent({ type: "" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForLiveEvent({ type: null })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForLiveEvent(undefined)).toBe(true);
  });
});

describe("shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert", () => {
  it("skips invalidation for streaming non-exhausted heartbeatRunEvents inserts", () => {
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "item.completed", message: "done" })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "tool.execution.started", message: null })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "lifecycle", message: "Run started" })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "lifecycle", message: null })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "lifecycle" })).toBe(false);
    expect(
      shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert([
        { eventType: "item.completed", message: "chunk 1" },
        { eventType: "lifecycle", message: "heartbeat tick" },
      ]),
    ).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert([])).toBe(false);
  });

  it("invalidates immediately for bounded retry exhaustion and fails closed on unknown shapes", () => {
    expect(
      shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 3 scheduled attempts",
      }),
    ).toBe(true);
    expect(
      shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert([
        { eventType: "item.completed", message: "chunk 1" },
        { eventType: "lifecycle", message: "Bounded retry exhausted" },
      ]),
    ).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "lifecycle", message: { sql: "expr" } })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: "" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert({ eventType: 123 })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert(null)).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert(undefined)).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunEventInsert(new Date())).toBe(true);
  });
});

describe("shouldInvalidateAttentionSummaryForHeartbeatRunUpdate", () => {
  const updatedAt = new Date(0);

  it("skips invalidation for the bookkeeping that each run event and output chunk writes", () => {
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ nextEventSeq: 7, updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ lastOutputAt: updatedAt, lastOutputSeq: 3, updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ nextEventSeq: 7, status: undefined, updatedAt })).toBe(false);
  });

  it("skips invalidation for lease renewals, process and log references, and usage accounting", () => {
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ controllerLeaseExpiresAt: updatedAt, updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ processPid: 1, processGroupId: 1, legacyProcessSettlement: null, nextEventSeq: 2, updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ logStore: "local", logRef: "a", updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ usageJson: {} })).toBe(false);
  });

  it("invalidates when any other column changes and fails closed on unknown shapes", () => {
    for (const column of ["status", "error", "errorCode", "resultJson", "contextSnapshot", "finishedAt", "nativeIssueId", "futureColumn"]) {
      expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ nextEventSeq: 7, [column]: "x", updatedAt }), column).toBe(true);
    }
    for (const payload of [null, undefined, {}, { updatedAt }, [], new Map()]) {
      expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate(payload)).toBe(true);
    }
  });
});

describe("shouldInvalidateAttentionSummaryForAgentUpdate", () => {
  const updatedAt = new Date(0);

  it("skips invalidation for the setup lease and error note that background verification writes", () => {
    expect(shouldInvalidateAttentionSummaryForAgentUpdate({ lifecycleOperation: {} })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForAgentUpdate({ lifecycleError: null, lifecycleOperation: {}, updatedAt })).toBe(false);
  });

  it("invalidates when any other column changes and fails closed on unknown shapes", () => {
    for (const column of ["status", "lifecycleState", "errorReason", "visibility", "reportsTo", "name", "futureColumn"]) {
      expect(shouldInvalidateAttentionSummaryForAgentUpdate({ lifecycleOperation: {}, [column]: "x", updatedAt }), column).toBe(true);
    }
    for (const payload of [null, undefined, {}, { updatedAt }, [], new Map()]) {
      expect(shouldInvalidateAttentionSummaryForAgentUpdate(payload)).toBe(true);
    }
  });
});

describe("attention summary clear causes", () => {
  it("names the table, method, and columns without values", () => {
    expect(attentionSummaryClearCauseForMutation("issues", "insert", { title: "secret" })).toBe("issues.insert");
    expect(attentionSummaryClearCauseForMutation("issues", "update", { status: "secret", updatedAt: 1, title: undefined })).toBe("issues.update(status)");
    expect(attentionSummaryClearCauseForMutation("issues", "update", { a: 1, b: 1, c: 1, d: 1, e: 1 })).toBe("issues.update(a+b+c+d+more)");
  });

  it("names live events and drops names that are not plain identifiers", () => {
    expect(attentionSummaryClearCauseForLiveEvent({ type: "activity.logged", payload: { action: "issue.updated" } })).toBe("event.activity.logged(issue.updated)");
    expect(attentionSummaryClearCauseForLiveEvent({ type: "agent.status", payload: {} })).toBe("event.agent.status");
    expect(attentionSummaryClearCauseForLiveEvent({ type: 'x", y', payload: { action: "a b" } })).toBe("event.unknown(unknown)");
  });
});

describe("mutationChangedNoRows", () => {
  it("is true only when the result proves that no row changed", () => {
    expect(mutationChangedNoRows(Object.assign([], { count: 0 }), false)).toBe(true);
    expect(mutationChangedNoRows(Object.assign([], { count: 2 }), false)).toBe(false);
    expect(mutationChangedNoRows([], true)).toBe(true);
    expect(mutationChangedNoRows([{}], true)).toBe(false);
    for (const unknown of [[], undefined, null, {}]) expect(mutationChangedNoRows(unknown, false)).toBe(false);
  });
});

describe("writes that cannot change the attention summary", () => {
  it("skips tool gateway audit, asset.created, cost.reported, and environment lease bookkeeping activity while keeping attention-affecting actions", () => {
    const logged = (action: unknown) => shouldInvalidateAttentionSummaryForLiveEvent({ type: "activity.logged", payload: { action } });
    for (const action of ["call_allowed", "call_completed", "discovery", "session_created"]) {
      expect(logged(`tool_gateway.${action}`)).toBe(false);
    }
    expect(logged("asset.created")).toBe(false);
    expect(logged("cost.reported")).toBe(false);
    expect(logged("environment.lease_acquired")).toBe(false);
    expect(logged("environment.lease_released")).toBe(false);
    expect(logged("environment.lease_replacement_requested")).toBe(false);
    expect(logged("asset.evicted")).toBe(true);
    expect(logged("issue.attachment_added")).toBe(true);
    expect(logged("attention.transferred")).toBe(true);
    expect(logged("tool_gateway.call_deferred")).toBe(true);
    expect(logged("budget.soft_threshold_crossed")).toBe(true);
    expect(logged("budget.hard_threshold_crossed")).toBe(true);
    expect(logged("budget.incident_resolved")).toBe(true);
    expect(logged("issue.updated")).toBe(true);
    expect(logged("unknown.future_action")).toBe(true);
    expect(logged(undefined)).toBe(true);
  });

  it("skips neutral wakeup bookkeeping columns and marked comment-list payload normalization while failing closed on state or unmarked payload writes", () => {
    const updatedAt = new Date(0);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ coalescedCount: 2 })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ coalescedCount: 3, claimedAt: updatedAt, finishedAt: null, error: null, triggerDetail: "system", updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ requestedByActorType: "user", requestedByActorId: "u1", updatedAt })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, status: "queued" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, runId: "run-1" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, agentId: "agent-1" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, reason: "issue_commented" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, idempotencyKey: "tool-action-response:1" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, requestedAt: updatedAt })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt, payload: {} })).toBe(true);
    const markedWakeSet = { payload: { issueId: "i1", _paperclipWakeContext: { wakeCommentIds: ["c1"] } }, updatedAt };
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate(markedWakeSet)).toBe(true);
    expect(attentionNeutralWakeupUpdate(markedWakeSet)).toBe(markedWakeSet);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate(markedWakeSet)).toBe(false);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ ...markedWakeSet })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({})).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate({ updatedAt: undefined })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForWakeupUpdate(undefined)).toBe(true);
  });

  it("skips a run result write only when the writer marks that object", () => {
    const set = { resultJson: { apiToolReceipts: {} } };
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate(set)).toBe(true);
    expect(attentionNeutralRunUpdate(set)).toBe(set);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate(set)).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ ...set })).toBe(true);
  });

  it("skips session, delivery, and run-liveness classification bookkeeping on runs", () => {
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ sessionIdAfter: "s", nativePhase: "p" })).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ executionStatusDeliveryId: null })).toBe(false);
    expect(
      shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({
        livenessState: "advanced",
        livenessReason: "completed",
        continuationAttempt: 0,
        lastUsefulActionAt: new Date(0),
        nextAction: null,
        updatedAt: new Date(0),
      }),
    ).toBe(false);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ executionStatusDeliveryId: null, status: "failed" })).toBe(true);
    expect(shouldInvalidateAttentionSummaryForHeartbeatRunUpdate({ livenessState: "failed", status: "failed" })).toBe(true);
  });
});
