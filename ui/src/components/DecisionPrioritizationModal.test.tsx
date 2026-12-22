// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { computeGuidanceDiff } from "./DecisionPrioritizationModal";

describe("computeGuidanceDiff", () => {
  it("marks all lines as added when there is no previous profile", () => {
    const diff = computeGuidanceDiff(null, "- Prioritize billing\n- Defer docs");
    expect(diff).toEqual([
      { kind: "added", text: "- Prioritize billing" },
      { kind: "added", text: "- Defer docs" },
    ]);
  });

  it("reports removed, unchanged context, and added lines between versions", () => {
    const diff = computeGuidanceDiff(
      "- High urgency: infra\n- Medium: PR reviews",
      "- High urgency: infra\n- High leverage: agent unblocks",
    );
    expect(diff).toEqual([
      { kind: "removed", text: "- Medium: PR reviews" },
      { kind: "context", text: "- High urgency: infra" },
      { kind: "added", text: "- High leverage: agent unblocks" },
    ]);
  });

  it("returns an empty list when both inputs are blank", () => {
    expect(computeGuidanceDiff("", "   \n")).toEqual([]);
  });
});
