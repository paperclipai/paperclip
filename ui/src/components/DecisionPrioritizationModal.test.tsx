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

  it("reports removed, unchanged context, and added lines in order", () => {
    const diff = computeGuidanceDiff(
      "- High urgency: infra\n- Medium: PR reviews",
      "- High urgency: infra\n- High leverage: agent unblocks",
    );
    expect(diff).toEqual([
      { kind: "context", text: "- High urgency: infra" },
      { kind: "removed", text: "- Medium: PR reviews" },
      { kind: "added", text: "- High leverage: agent unblocks" },
    ]);
  });

  it("detects reordered lines, duplicate deletions, and Markdown indentation changes", () => {
    const reordered = computeGuidanceDiff("- First\n- Second", "- Second\n- First");
    expect(reordered.some((l) => l.kind === "added")).toBe(true);
    expect(reordered.some((l) => l.kind === "removed")).toBe(true);

    const dupRemoved = computeGuidanceDiff("- Item\n- Item", "- Item");
    expect(dupRemoved).toEqual([
      { kind: "context", text: "- Item" },
      { kind: "removed", text: "- Item" },
    ]);

    const indented = computeGuidanceDiff("- Child", "  - Child");
    expect(indented).toEqual([
      { kind: "removed", text: "- Child" },
      { kind: "added", text: "  - Child" },
    ]);
  });

  it("returns an empty list when both inputs are blank", () => {
    expect(computeGuidanceDiff("", "   \n")).toEqual([]);
  });

  it("handles large identical and large differing guidance inputs in bounded memory", () => {
    const identical = Array.from({ length: 4000 }, (_, i) => `- Rule ${i}`).join("\n");
    const sameDiff = computeGuidanceDiff(identical, identical);
    expect(sameDiff).toHaveLength(4000);
    expect(sameDiff.every((l) => l.kind === "context")).toBe(true);

    const changedA = Array.from({ length: 300 }, (_, i) => `- Old ${i}`).join("\n");
    const changedB = Array.from({ length: 300 }, (_, i) => `- New ${i}`).join("\n");
    const largeDiff = computeGuidanceDiff(changedA, changedB);
    expect(largeDiff).toHaveLength(600);
  });
});
