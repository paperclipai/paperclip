import { describe, expect, it } from "vitest";
import { matchNamed, parseQuickAdd, splitQuickAddLines, stripQuickAddToken } from "./quick-add-parse";

const ctx = {
  agents: [
    { id: "a1", name: "Claude Code" },
    { id: "a2", name: "Codex" },
  ],
  projects: [
    { id: "p1", name: "widgets" },
    { id: "p2", name: "billing-service" },
  ],
  labels: [
    { id: "l1", name: "bug" },
    { id: "l2", name: "Frontend" },
  ],
};

describe("parseQuickAdd", () => {
  it("reads priority, project, assignee and labels out of the title", () => {
    const parsed = parseQuickAdd("Fix the flaky retry test p1 #widgets +codex @bug @frontend", ctx);
    expect(parsed).toEqual({
      title: "Fix the flaky retry test",
      priority: "critical",
      projectId: "p1",
      agentId: "a2",
      labelIds: ["l1", "l2"],
      unmatched: [],
    });
  });

  it("matches names by prefix and ignores spaces and dashes", () => {
    const parsed = parseQuickAdd("Ship it #billing +claude-code !!4", ctx);
    expect(parsed.projectId).toBe("p2");
    expect(parsed.agentId).toBe("a1");
    expect(parsed.priority).toBe("low");
    expect(parsed.title).toBe("Ship it");
  });

  it("flags tokens that name nothing and keeps them out of the title", () => {
    const parsed = parseQuickAdd("Write notes #nope +nobody @missing", ctx);
    expect(parsed.title).toBe("Write notes");
    expect(parsed.projectId).toBeNull();
    expect(parsed.agentId).toBeNull();
    expect(parsed.unmatched).toEqual(["#nope", "+nobody", "@missing"]);
  });

  it("leaves words that only look like tokens alone", () => {
    const parsed = parseQuickAdd("Email bob@example.com about p10 and c#", ctx);
    expect(parsed.title).toBe("Email bob@example.com about p10 and c#");
    expect(parsed.priority).toBeNull();
    expect(parsed.labelIds).toEqual([]);
  });
});

describe("helpers", () => {
  it("prefers an exact name over a prefix", () => {
    expect(matchNamed("code", [{ id: "x", name: "codex" }, { id: "y", name: "code" }])?.id).toBe("y");
  });

  it("strips one token kind when a chip takes over", () => {
    expect(stripQuickAddToken("Fix it p2 #widgets", "priority")).toBe("Fix it #widgets");
    expect(stripQuickAddToken("Fix it #widgets now", "project")).toBe("Fix it now");
  });

  it("splits notes into one task per line", () => {
    expect(splitQuickAddLines("- Fix the test\n\n1. Add headers\n[ ] Write the note\n")).toEqual([
      "Fix the test",
      "Add headers",
      "Write the note",
    ]);
  });
});
