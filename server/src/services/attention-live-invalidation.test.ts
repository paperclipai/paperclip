import { describe, expect, it } from "vitest";
import { LIVE_EVENT_TYPES, type LiveEventType } from "@paperclipai/shared";
import {
  ATTENTION_NEUTRAL_LIVE_EVENT_TYPES,
  shouldInvalidateAttentionSummaryForLiveEvent,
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
      "cloud_trial.status.updated",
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
