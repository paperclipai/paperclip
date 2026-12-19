import { describe, expect, it } from "vitest";
import { wakeNeedsConnectionGuidance } from "../services/heartbeat/connection-guidance.js";

const base = { hasIssue: true, wakeInteractionKind: null, issueHasConnectionCard: false };

describe("wakeNeedsConnectionGuidance", () => {
  it("leaves the block out of an ordinary task wake", () => {
    expect(wakeNeedsConnectionGuidance({ ...base, texts: ["Fix the flaky upload test", "Please rebase onto main"] })).toBe(false);
  });

  it("keeps the block when the task has a connection or access-request card", () => {
    expect(wakeNeedsConnectionGuidance({ ...base, issueHasConnectionCard: true, texts: ["Post the weekly summary"] })).toBe(true);
  });

  it("keeps the block when a connection card wakes the agent", () => {
    expect(wakeNeedsConnectionGuidance({ ...base, wakeInteractionKind: "connection_intent", texts: [] })).toBe(true);
  });

  it.each([
    "Connect Slack so you can post updates",
    "Set up the GitHub integration",
    "Store the Stripe API key",
    "Grant access to the Linear tools",
    "Finish the OAuth sign-in for Gmail",
  ])("keeps the block when the task text asks for a connection: %s", (text) => {
    expect(wakeNeedsConnectionGuidance({ ...base, texts: [null, text] })).toBe(true);
  });

  it("keeps the block for a wake with no task", () => {
    expect(wakeNeedsConnectionGuidance({ ...base, hasIssue: false, texts: [] })).toBe(true);
  });
});
