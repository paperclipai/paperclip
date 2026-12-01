import { describe, expect, it } from "vitest";
import { DEFAULT_QUICK_ADD_PREFS, moveQuickAddField, normalizeQuickAddPrefs } from "./quick-add-prefs";

describe("quick add prefs", () => {
  it("falls back to the defaults for anything it can't read", () => {
    expect(normalizeQuickAddPrefs(null)).toEqual(DEFAULT_QUICK_ADD_PREFS);
    expect(normalizeQuickAddPrefs({ shown: ["Priority", "Model", "Priority"], labels: "yes" })).toEqual({
      shown: ["Priority"],
      labels: true,
      desc: false,
    });
  });

  it("moves a chip one step and stops at the ends", () => {
    expect(moveQuickAddField(["Assignee", "Priority", "Labels"], "Labels", -1)).toEqual(["Assignee", "Labels", "Priority"]);
    expect(moveQuickAddField(["Assignee", "Priority"], "Assignee", -1)).toEqual(["Assignee", "Priority"]);
  });
});
