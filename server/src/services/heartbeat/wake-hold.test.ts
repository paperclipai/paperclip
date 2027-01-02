import { describe, expect, it } from "vitest";
import { DEFAULT_WAKE_HOLD_MINUTES } from "@paperclipai/shared";
import { normalizeGeneralSettings } from "../instance-settings.js";
import { PERSON_WAKE_REASONS } from "./queued-run-dispatch-order.js";
import { mergeCoalescedContextSnapshot } from "./run-preparation.js";
import {
  WAKE_HOLD_CONTEXT_KEY,
  classifyWakeHold,
  isWakeHeld,
  readWakeHoldUntil,
  wakeHoldOffByEnv,
  wakeHoldUntil,
  type WakeHoldFacts,
} from "./wake-hold.js";

const MINUTE = 60_000;
const wake = (facts: Partial<WakeHoldFacts> = {}): WakeHoldFacts => ({
  source: "automation", triggerDetail: "system", reason: "issue_monitor_due", issueId: "issue-1", ...facts,
});
const on = { holdBackgroundWakes: true, holdCommentWakes: true, wakeHoldMinutes: 5 };

describe("wakeHoldOffByEnv", () => {
  it.each([
    [undefined, false], ["", false], ["on", false], ["offline", false],
    ["off", true], ["OFF", true], ["  Off \n", true],
  ])("PAPERCLIP_WAKE_HOLD=%j is off: %s", (value, off) => {
    expect(wakeHoldOffByEnv(value === undefined ? {} : { PAPERCLIP_WAKE_HOLD: value })).toBe(off);
  });
});

describe("classifyWakeHold", () => {
  it.each(["issue_commented", "issue_reopened_via_comment", "issue_comment_mentioned"])("holds %s as a comment wake", (reason) => {
    expect(classifyWakeHold(wake({ reason }))).toBe("comment");
  });

  it.each(["issue_monitor_due", "issue_disposition_repair", "retry_failed_run"])("holds %s as a background wake", (reason) => {
    expect(classifyWakeHold(wake({ reason }))).toBe("background");
  });

  it.each([
    "issue_assigned", "approval_approved", "approval_rejected", "approval_cancelled", "approval_pending",
    "execution_approval_requested", ...PERSON_WAKE_REASONS,
  ])("never holds %s", (reason) => {
    expect(classifyWakeHold(wake({ reason }))).toBeNull();
  });

  it.each<[string, Partial<WakeHoldFacts>]>([
    ["has no task", { issueId: null }],
    ["is a manual wake by a person", { manualUserWake: true }],
    ["answers an exact receipt", { hasExactReceipt: true }],
    ["is not an automation wake", { source: "on_demand" }],
    ["has a manual trigger", { triggerDetail: "manual" }],
    ["has no reason", { reason: null }],
    ["has an empty reason", { reason: "" }],
  ])("does not hold a wake that %s", (_name, facts) => {
    expect(classifyWakeHold(wake({ reason: "issue_commented", ...facts }))).toBeNull();
    expect(classifyWakeHold(wake({ reason: "issue_monitor_due", ...facts }))).toBeNull();
  });

  it("holds a wake with each opt-out flag left false", () => {
    expect(classifyWakeHold(wake({ manualUserWake: false, hasExactReceipt: false, triggerDetail: null }))).toBe("background");
  });
});

describe("wakeHoldUntil", () => {
  const now = 1_000_000;

  it("returns nothing for a wake that is not held", () => {
    expect(wakeHoldUntil(null, on, now)).toBeNull();
  });

  it.each([["comment", "holdCommentWakes"], ["background", "holdBackgroundWakes"]] as const)(
    "holds a %s wake for the set minutes unless %s is off",
    (kind, setting) => {
      expect(wakeHoldUntil(kind, { ...on, wakeHoldMinutes: 7 }, now)).toEqual(new Date(now + 7 * MINUTE));
      expect(wakeHoldUntil(kind, { ...on, [setting]: false }, now)).toBeNull();
    },
  );

  it("keeps a comment hold when only background holds are off, and the other way round", () => {
    expect(wakeHoldUntil("comment", { ...on, holdBackgroundWakes: false }, now)).toEqual(new Date(now + 5 * MINUTE));
    expect(wakeHoldUntil("background", { ...on, holdCommentWakes: false }, now)).toEqual(new Date(now + 5 * MINUTE));
  });

  it("uses the default minutes when none are set and no hold for zero minutes", () => {
    const unset = { ...on, wakeHoldMinutes: undefined as unknown as number };
    expect(wakeHoldUntil("comment", unset, now)).toEqual(new Date(now + DEFAULT_WAKE_HOLD_MINUTES * MINUTE));
    expect(wakeHoldUntil("comment", { ...on, wakeHoldMinutes: 0 }, now)).toBeNull();
    expect(wakeHoldUntil("comment", { ...on, wakeHoldMinutes: 1 }, now)).toEqual(new Date(now + MINUTE));
  });
});

describe("readWakeHoldUntil and isWakeHeld", () => {
  const at = Date.parse("2026-12-14T10:00:00.000Z");
  const held = { [WAKE_HOLD_CONTEXT_KEY]: "2026-12-14T10:00:00.000Z" };

  it("reads the hold end from a run context", () => {
    expect(readWakeHoldUntil(held)).toBe(at);
  });

  it.each([[null], [undefined], ["text"], [{}], [{ [WAKE_HOLD_CONTEXT_KEY]: 5 }], [{ [WAKE_HOLD_CONTEXT_KEY]: "soon" }]])(
    "reads no hold end from %j",
    (context) => {
      expect(readWakeHoldUntil(context)).toBeNull();
      expect(isWakeHeld(context, 0, {})).toBe(false);
    },
  );

  it("is held only before the hold end", () => {
    expect(isWakeHeld(held, at - 1, {})).toBe(true);
    expect(isWakeHeld(held, at, {})).toBe(false);
    expect(isWakeHeld(held, at + 1, {})).toBe(false);
  });

  it("is not held when PAPERCLIP_WAKE_HOLD is off", () => {
    expect(isWakeHeld(held, at - 1, { PAPERCLIP_WAKE_HOLD: "off" })).toBe(false);
  });
});

describe("normalizeGeneralSettings wake hold fields", () => {
  it("turns both holds on with the default minutes when nothing is stored", () => {
    for (const stored of [undefined, null, {}]) {
      expect(normalizeGeneralSettings(stored)).toMatchObject({
        holdBackgroundWakes: true, holdCommentWakes: true, wakeHoldMinutes: DEFAULT_WAKE_HOLD_MINUTES,
      });
    }
  });

  it("keeps stored values", () => {
    expect(normalizeGeneralSettings({ holdBackgroundWakes: false, holdCommentWakes: false, wakeHoldMinutes: 12 }))
      .toMatchObject({ holdBackgroundWakes: false, holdCommentWakes: false, wakeHoldMinutes: 12 });
  });

  it("falls back to the defaults when the stored settings are not valid", () => {
    expect(normalizeGeneralSettings({ holdBackgroundWakes: false, wakeHoldMinutes: 0 })).toMatchObject({
      holdBackgroundWakes: true, holdCommentWakes: true, wakeHoldMinutes: DEFAULT_WAKE_HOLD_MINUTES,
    });
  });
});

describe("a wake that joins a held run", () => {
  const held = { issueId: "issue-1", wakeReason: "issue_commented", wakeHoldUntil: "2026-12-15T10:05:00.000Z" };
  it("ends the hold when the joining wake does not wait, and keeps it otherwise", () => {
    const cleared = mergeCoalescedContextSnapshot(held, { issueId: "issue-1", wakeReason: "approval_approved" },
      { endsWakeHold: true });
    expect(cleared).not.toHaveProperty("wakeHoldUntil");
    expect(mergeCoalescedContextSnapshot(held, { issueId: "issue-1", wakeReason: "issue_monitor_due" }))
      .toMatchObject({ wakeHoldUntil: held.wakeHoldUntil });
  });
});
