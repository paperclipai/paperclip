import { describe, expect, it } from "vitest";
import { nextPluginJobRunAt, validatePluginJobScheduleOverride } from "./plugin-job-schedule-override.js";

const now = new Date("2026-01-01T00:00:30Z");

describe("validatePluginJobScheduleOverride", () => {
  it("accepts schedules at or above the minimum interval", () => {
    expect(validatePluginJobScheduleOverride("*/5 * * * *", now)).toBeNull();
    expect(validatePluginJobScheduleOverride("0 3 * * 1", now)).toBeNull();
  });

  it("rejects invalid, empty and too-frequent schedules", () => {
    expect(validatePluginJobScheduleOverride("", now)).toMatch(/non-empty/);
    expect(validatePluginJobScheduleOverride("bad cron", now)).toMatch(/Invalid cron/);
    expect(validatePluginJobScheduleOverride("* * * * *", now)).toMatch(/more often/);
    expect(validatePluginJobScheduleOverride("0,2 3 * * *", now)).toMatch(/more often/);
  });
});

describe("nextPluginJobRunAt", () => {
  it("computes the next tick and null for empty or invalid schedules", () => {
    expect(nextPluginJobRunAt("*/15 * * * *", now)?.toISOString()).toBe("2026-01-01T00:15:00.000Z");
    expect(nextPluginJobRunAt("", now)).toBeNull();
    expect(nextPluginJobRunAt("nope", now)).toBeNull();
  });
});
