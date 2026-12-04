import { describe, expect, it } from "vitest";
import { nextCronTickFromExpression } from "./cron.js";

describe("nextCronTick day matching", () => {
  it.each([
    ["0 9 15 * 5", "2026-12-04T00:00:00Z", "2026-12-04T09:00:00.000Z"],
    ["0 9 15 * 5", "2026-12-11T09:00:00Z", "2026-12-15T09:00:00.000Z"],
    ["0 9 15 * 5", "2027-01-15T09:00:00Z", "2027-01-22T09:00:00.000Z"],
    ["0 9 * * 1", "2026-12-04T00:00:00Z", "2026-12-07T09:00:00.000Z"],
    ["0 9 15 * *", "2026-12-04T00:00:00Z", "2026-12-15T09:00:00.000Z"],
    ["0 9 */2 * 5", "2026-12-04T00:00:00Z", "2026-12-11T09:00:00.000Z"],
    ["0 9 1-31 * 5", "2026-12-04T09:00:00Z", "2026-12-05T09:00:00.000Z"],
    ["0 9 15 1 5", "2026-12-04T00:00:00Z", "2027-01-01T09:00:00.000Z"],
  ])("matches %s strictly after %s", (expression, after, expected) => {
    expect(nextCronTickFromExpression(expression, new Date(after))?.toISOString()).toBe(expected);
  });
});
