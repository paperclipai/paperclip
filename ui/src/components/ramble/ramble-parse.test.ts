import { describe, expect, it } from "vitest";
import { applyRamble, interpretSentence, splitRamble, type RambleCard } from "./ramble-parse";

const ctx = {
  agents: [
    { id: "a-codex", name: "Codex" },
    { id: "a-claude", name: "Claude Code" },
  ],
  projects: [
    { id: "p-widgets", name: "widgets" },
    { id: "p-site", name: "Marketing Site" },
  ],
};

let n = 0;
const key = () => `k${(n += 1)}`;

describe("splitRamble", () => {
  it("splits on sentence ends and spoken separators", () => {
    expect(splitRamble("Fix the login bug. Next task update the docs! That's all.")).toEqual([
      "Fix the login bug",
      "update the docs",
      "That's all",
    ]);
  });
});

describe("agent phrasing", () => {
  it("hears 'Codex should do it'", () => {
    const result = applyRamble("We need to rename the billing table and Codex should do it.", [], ctx, key);
    expect(result.cards.map((card) => [card.title, card.agentId])).toEqual([["Rename the billing table", "a-codex"]]);
  });
});

describe("interpretSentence", () => {
  it("pulls agent, project and priority out of a task", () => {
    expect(interpretSentence("I need to fix the login bug in widgets, high priority, give it to Codex", ctx, false)).toEqual({
      kind: "add",
      card: { title: "Fix the login bug", priority: "high", agentId: "a-codex", projectId: "p-widgets" },
    });
  });

  it("keeps words that only look like priorities in the title", () => {
    const action = interpretSentence("Look into the high CPU usage on the Marketing Site", ctx, false);
    expect(action).toEqual({
      kind: "add",
      card: { title: "Look into the high CPU usage", priority: null, agentId: null, projectId: "p-site" },
    });
  });

  it("amends the last card", () => {
    expect(interpretSentence("Actually make that urgent", ctx, true)).toEqual({ kind: "amend", patch: { priority: "critical" } });
    expect(interpretSentence("Make it Claude Code", ctx, true)).toEqual({ kind: "amend", patch: { agentId: "a-claude" } });
  });

  it("knows scratch and file commands", () => {
    expect(interpretSentence("Scratch that", ctx, true)).toEqual({ kind: "scratch" });
    expect(interpretSentence("That's all", ctx, true)).toEqual({ kind: "file" });
  });
});

describe("applyRamble", () => {
  it("builds cards from a whole ramble", () => {
    const start: RambleCard[] = [];
    const result = applyRamble(
      "Fix the login bug in widgets. Update the pricing page for Codex. Scratch that. Write the launch post. Actually make that urgent.",
      start,
      ctx,
      key,
    );
    expect(result.cards.map((card) => [card.title, card.priority, card.agentId, card.projectId])).toEqual([
      ["Fix the login bug", null, null, "p-widgets"],
      ["Write the launch post", "critical", null, null],
    ]);
    expect(result.file).toBe(false);
  });
});
