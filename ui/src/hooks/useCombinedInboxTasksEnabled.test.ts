import { describe, expect, it } from "vitest";
import { resolveCombinedInboxTasksEnabled } from "./useCombinedInboxTasksEnabled";

describe("resolveCombinedInboxTasksEnabled", () => {
  it("is on by default unless explicitly opted out", () => {
    expect(resolveCombinedInboxTasksEnabled(undefined)).toBe(true);
    expect(resolveCombinedInboxTasksEnabled({})).toBe(true);
    expect(resolveCombinedInboxTasksEnabled({ enableCombinedInboxTasks: true })).toBe(true);
    expect(resolveCombinedInboxTasksEnabled({ enableCombinedInboxTasks: false })).toBe(false);
  });

  it("ignores retired enableStreamlinedUi compatibility values", () => {
    expect(resolveCombinedInboxTasksEnabled({ enableCombinedInboxTasks: true, enableStreamlinedUi: false })).toBe(true);
    expect(resolveCombinedInboxTasksEnabled({ enableCombinedInboxTasks: false, enableStreamlinedUi: true })).toBe(false);
  });
});
