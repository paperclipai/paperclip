import { describe, expect, it, vi } from "vitest";
import type { IssueExecutionMonitorTarget, MonitorTargetFingerprint } from "@paperclipai/shared";
import {
  DEFAULT_MONITOR_RECHECK_INTERVAL_MS,
  MAX_MONITOR_CONSECUTIVE_SKIPS,
  decideMonitorGate,
  monitorTargetKey,
  nextUnchangedMonitorCheckAt,
  prefetchMonitorTargetReads,
} from "./issue-monitor-change-gate.js";

const target: IssueExecutionMonitorTarget = { forge: "github", repo: "acme/app", pr: 7 };
const key = monitorTargetKey(target);
const now = new Date("2026-04-11T12:30:00.000Z");
const fp: MonitorTargetFingerprint = { head: "h1", state: "open", ci: "success", reviews: 2, base: "b1" };

function decide(current: Partial<MonitorTargetFingerprint>, overrides: Partial<Parameters<typeof decideMonitorGate>[0]> = {}) {
  return decideMonitorGate({
    targets: [target],
    current: { [key]: { ...fp, ...current } },
    previous: { [key]: fp },
    nextAttemptCount: 1,
    maxAttempts: null,
    timeoutAt: null,
    skipCount: 0,
    now,
    ...overrides,
  });
}

describe("decideMonitorGate", () => {
  it("skips when every target is unchanged", () => {
    expect(decide({})).toEqual({ action: "skip", reason: "unchanged" });
  });

  it("wakes on the first check (no stored snapshot)", () => {
    expect(decide({}, { previous: null })).toEqual({ action: "wake", reason: "first_check" });
  });

  it("wakes on the first check of a target missing from the snapshot", () => {
    expect(decide({}, { previous: { other: fp } })).toEqual({ action: "wake", reason: "first_check" });
  });

  it("wakes on the last attempt", () => {
    expect(decide({}, { nextAttemptCount: 3, maxAttempts: 3 })).toEqual({ action: "wake", reason: "last_attempt" });
  });

  it("wakes once the timeout is reached", () => {
    expect(decide({}, { timeoutAt: now.toISOString() })).toEqual({ action: "wake", reason: "timeout" });
  });

  it("wakes when the head changed", () => {
    expect(decide({ head: "h2" })).toEqual({ action: "wake", reason: "head_changed" });
  });

  it("wakes when the state changed", () => {
    expect(decide({ state: "merged" })).toEqual({ action: "wake", reason: "state_changed" });
  });

  it("wakes when CI changed", () => {
    expect(decide({ ci: "pending" })).toEqual({ action: "wake", reason: "ci_changed" });
  });

  it("wakes when reviews changed", () => {
    expect(decide({ reviews: 3 })).toEqual({ action: "wake", reason: "reviews_changed" });
  });

  it("wakes while an open target's CI is failing, even if unchanged", () => {
    const failing = { ...fp, ci: "failure" as const };
    expect(decideMonitorGate({
      targets: [target], current: { [key]: failing }, previous: { [key]: failing },
      nextAttemptCount: 1, maxAttempts: null, timeoutAt: null, skipCount: 0, now,
    })).toEqual({ action: "wake", reason: "ci_failing" });
  });

  it("wakes when the base moved while CI is not pending", () => {
    expect(decide({ base: "b2" })).toEqual({ action: "wake", reason: "base_changed" });
  });

  it("skips when the base moved while CI is pending", () => {
    const pending = { ...fp, ci: "pending" as const };
    expect(decideMonitorGate({
      targets: [target], current: { [key]: { ...pending, base: "b2" } }, previous: { [key]: pending },
      nextAttemptCount: 1, maxAttempts: null, timeoutAt: null, skipCount: 0, now,
    })).toEqual({ action: "skip", reason: "unchanged" });
  });

  it("wakes once the skip limit is reached", () => {
    expect(decide({}, { skipCount: MAX_MONITOR_CONSECUTIVE_SKIPS - 1 })).toEqual({ action: "skip", reason: "unchanged" });
    expect(decide({}, { skipCount: MAX_MONITOR_CONSECUTIVE_SKIPS })).toEqual({ action: "wake", reason: "skip_limit" });
  });

  it("wakes instead of skipping when every target is merged or closed", () => {
    const merged = { ...fp, state: "merged" as const };
    expect(decideMonitorGate({
      targets: [target], current: { [key]: merged }, previous: { [key]: merged },
      nextAttemptCount: 1, maxAttempts: null, timeoutAt: null, skipCount: 0, now,
    })).toEqual({ action: "wake", reason: "targets_closed" });
  });

  it("keeps skipping while one target is still open and unchanged", () => {
    const other: IssueExecutionMonitorTarget = { forge: "github", repo: "acme/app", pr: 8 };
    const merged = { ...fp, state: "merged" as const };
    const snapshot = { [key]: merged, [monitorTargetKey(other)]: fp };
    expect(decideMonitorGate({
      targets: [target, other], current: snapshot, previous: snapshot,
      nextAttemptCount: 1, maxAttempts: null, timeoutAt: null, skipCount: 0, now,
    })).toEqual({ action: "skip", reason: "unchanged" });
  });
});

describe("nextUnchangedMonitorCheckAt", () => {
  const minutes = (count: number) => count * 60_000;
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

  it("doubles the armed interval", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: at(-minutes(10)), lastTriggeredAt: null, timeoutAt: null,
    })).toEqual(at(minutes(20)));
  });

  it("stops doubling at one hour", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: at(-minutes(40)), lastTriggeredAt: null, timeoutAt: null,
    })).toEqual(at(minutes(60)));
  });

  it("keeps an armed interval longer than one hour", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: at(-minutes(180)), lastTriggeredAt: null, timeoutAt: null,
    })).toEqual(at(minutes(180)));
  });

  it("falls back to the last trigger when the check has no scheduledAt", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: null, lastTriggeredAt: at(-minutes(5)), timeoutAt: null,
    })).toEqual(at(minutes(10)));
  });

  it("uses the 15 minute default when there is no anchor", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: null, lastTriggeredAt: null, timeoutAt: null,
    })).toEqual(at(DEFAULT_MONITOR_RECHECK_INTERVAL_MS * 2));
  });

  it("clamps a very short interval to one minute before doubling", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: at(-5_000), lastTriggeredAt: null, timeoutAt: null,
    })).toEqual(at(minutes(2)));
  });

  it("caps the next check at timeoutAt", () => {
    expect(nextUnchangedMonitorCheckAt({
      now, nextCheckAt: now, scheduledAt: at(-minutes(30)), lastTriggeredAt: null, timeoutAt: at(minutes(7)),
    })).toEqual(at(minutes(7)));
  });
});

describe("prefetchMonitorTargetReads", () => {
  it("reads at most the given number of monitors at once", async () => {
    let active = 0;
    let peak = 0;
    const provider = {
      fingerprint: vi.fn(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return fp;
      }),
    };
    const rows = Array.from({ length: 6 }, (_, index) => ({ id: `issue-${index}`, targets: [{ ...target, pr: index + 1 }] }));
    const reads = prefetchMonitorTargetReads(provider, rows, { concurrency: 2 });
    const results = await Promise.all([...reads.values()].map((entry) => entry.read));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(peak).toBe(2);
  });

  it("reads each forge target once per tick, across and within monitors", async () => {
    const other = { ...target, pr: target.pr + 1 };
    const provider = { fingerprint: vi.fn(async () => fp) };
    const reads = prefetchMonitorTargetReads(provider, [
      { id: "a", targets: [target, target, other] },
      { id: "b", targets: [target, other] },
      { id: "c", targets: [target] },
    ], { concurrency: 2 });
    const results = await Promise.all([...reads.values()].map((entry) => entry.read));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(provider.fingerprint).toHaveBeenCalledTimes(2);
    expect(results[0]).toEqual({ ok: true, snapshot: { [monitorTargetKey(target)]: fp, [monitorTargetKey(other)]: fp } });
  });

  it("does not read monitors without targets", () => {
    const provider = { fingerprint: vi.fn(async () => fp) };
    expect(prefetchMonitorTargetReads(provider, [{ id: "plain", targets: [] }]).size).toBe(0);
    expect(provider.fingerprint).not.toHaveBeenCalled();
  });

  it("fails a forge read that outlasts the read stage, so the monitor wakes", async () => {
    const provider = { fingerprint: vi.fn(() => new Promise<MonitorTargetFingerprint>(() => undefined)) };
    const reads = prefetchMonitorTargetReads(provider, [
      { id: "slow", targets: [target] },
      { id: "queued", targets: [target] },
    ], { concurrency: 1, stageMs: 20 });
    await expect(reads.get("slow")!.read).resolves.toMatchObject({ ok: false });
    await expect(reads.get("queued")!.read).resolves.toMatchObject({ ok: false });
    expect(provider.fingerprint).toHaveBeenCalledTimes(1);
  });
});
