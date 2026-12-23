import { describe, expect, it } from "vitest";
import type { AiConnectionUsage } from "@paperclipai/shared";
import { providerLimitHoldFromUsage } from "./provider-limit-wait.js";

const base: AiConnectionUsage = {
  connectionId: "conn",
  grantId: "grant",
  provider: "openai",
  method: "subscription",
  status: "ok",
  checkedAt: new Date().toISOString(),
  source: null,
  planType: null,
  limits: [],
  overage: null,
};

describe("providerLimitHoldFromUsage", () => {
  const now = new Date("2026-11-05T12:00:00.000Z");

  it("holds only the matching quota scope with a reported reset", () => {
    const usage: AiConnectionUsage = {
      ...base,
      limits: [
        { id: "swarm", label: "Swarm", scope: "antigravity_cli", windowDurationSeconds: null, resetsAt: "2026-11-05T14:00:00.000Z", usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null },
        { id: "five_hour", label: "5-hour", scope: null, windowDurationSeconds: 14_400, resetsAt: "2026-11-05T13:00:00.000Z", usedPercent: 20, remainingPercent: 80, used: null, limit: null, remaining: null, unit: null, limitReached: false, allowed: true },
      ],
    };
    expect(providerLimitHoldFromUsage(usage, null, now)).toBeNull();
    expect(providerLimitHoldFromUsage(usage, "antigravity_cli", now)).toEqual({
      resetAt: new Date("2026-11-05T14:00:00.000Z"),
      resetReported: true,
    });
  });

  it("starts when the probe is unsupported or errored", () => {
    expect(providerLimitHoldFromUsage({ ...base, status: "unsupported", limits: [] }, null, now)).toBeNull();
    expect(providerLimitHoldFromUsage({ ...base, status: "error", limits: [] }, null, now)).toBeNull();
  });

  it("does not hold a full window when the provider still allows work", () => {
    const usage: AiConnectionUsage = {
      ...base,
      limits: [{
        id: "five_hour", label: "5-hour", scope: null, windowDurationSeconds: 14_400,
        resetsAt: "2026-11-05T18:00:00.000Z", usedPercent: 100, remainingPercent: 0,
        used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: true,
      }],
    };
    expect(providerLimitHoldFromUsage(usage, null, now)).toBeNull();
  });

  it("still holds spend control when credits cover quota windows", () => {
    const usage: AiConnectionUsage = {
      ...base,
      overage: { enabled: null, available: true, unlimited: true, used: null, limit: null, remaining: null, balance: null, unit: "credits" },
      limits: [{
        id: "spend_control", label: "Spend", scope: null, windowDurationSeconds: null,
        resetsAt: "2026-11-05T18:00:00.000Z", usedPercent: 100, remainingPercent: 0,
        used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null,
      }],
    };
    expect(providerLimitHoldFromUsage(usage, null, now)?.resetReported).toBe(true);
  });

  it("holds until every blocked window resets", () => {
    const usage: AiConnectionUsage = {
      ...base,
      limits: [
        { id: "five_hour", label: "5-hour", scope: null, windowDurationSeconds: 14_400, resetsAt: "2026-11-05T13:00:00.000Z", usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null },
        { id: "weekly", label: "Weekly", scope: null, windowDurationSeconds: 604_800, resetsAt: "2026-11-12T12:00:00.000Z", usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null },
      ],
    };
    expect(providerLimitHoldFromUsage(usage, null, now)).toEqual({
      resetAt: new Date("2026-11-12T12:00:00.000Z"),
      resetReported: true,
    });
  });

  it("holds only until the exhausted window resets when another window is partly used", () => {
    const usage: AiConnectionUsage = {
      ...base,
      limits: [
        { id: "codex.primary_window", label: "Codex · Primary", scope: null, windowDurationSeconds: 14_400, resetsAt: "2026-11-05T13:00:00.000Z", usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: "percent", limitReached: true, allowed: false },
        { id: "codex.secondary_window", label: "Codex · Secondary", scope: null, windowDurationSeconds: 604_800, resetsAt: "2026-11-12T12:00:00.000Z", usedPercent: 25, remainingPercent: 75, used: null, limit: null, remaining: null, unit: "percent", limitReached: false, allowed: false },
      ],
    };
    expect(providerLimitHoldFromUsage(usage, null, now)).toEqual({
      resetAt: new Date("2026-11-05T13:00:00.000Z"),
      resetReported: true,
    });
  });

  it("falls back to the default cooldown when no reset is reported", () => {
    const usage: AiConnectionUsage = {
      ...base,
      limits: [{ id: "five_hour", label: "5-hour", scope: null, windowDurationSeconds: null, resetsAt: null, usedPercent: 100, remainingPercent: 0, used: null, limit: null, remaining: null, unit: null, limitReached: true, allowed: null }],
    };
    const hold = providerLimitHoldFromUsage(usage, null, now);
    expect(hold?.resetReported).toBe(false);
    expect(hold?.resetAt.getTime()).toBe(now.getTime() + 60 * 60_000);
  });
});