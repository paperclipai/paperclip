// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { SlashCommandOption } from "../context/EditorAutocompleteContext";
import {
  buildTriggerMenu,
  findMentionMatch,
  fuzzyMatchScore,
  parseScopedQuery,
  type MentionOption,
} from "./MarkdownEditor";

const mentions: MentionOption[] = [
  { id: "user:u1", name: "Taylor Reed", kind: "user", userId: "u1", description: "taylor@example.com" },
  { id: "agent:a1", name: "Release Captain", kind: "agent", agentId: "a1" },
  { id: "agent:a2", name: "Research Bot", kind: "agent", agentId: "a2" },
  { id: "project:p1", name: "Paperclip App", kind: "project", projectId: "p1" },
  { id: "issue:i1", name: "PAP-12 Fix release notes", kind: "issue", issueId: "i1", issueIdentifier: "PAP-12" },
];

const slashCommands: SlashCommandOption[] = [
  {
    id: "action:plan",
    kind: "action",
    command: "plan",
    name: "Plan",
    description: "Switch to planning mode",
    aliases: ["plan"],
  },
  {
    id: "skill:s1",
    kind: "skill",
    skillId: "s1",
    key: "release-notes",
    name: "Release notes",
    slug: "release-notes",
    description: "Drafts release notes",
    href: "skill://s1",
    aliases: ["release-notes", "Release notes", "release-notes"],
  },
  {
    id: "skill:s2",
    kind: "skill",
    skillId: "s2",
    key: "triage",
    name: "Triage",
    slug: "triage",
    description: null,
    href: "skill://s2",
    aliases: ["triage", "Triage", "triage"],
  },
  {
    id: "routine:r1",
    kind: "routine",
    routineId: "r1",
    name: "Weekly release review",
    status: "active",
    href: "routine://r1",
    aliases: ["routine:Weekly release review", "Weekly release review", "r1"],
  },
];

describe("findMentionMatch triggers", () => {
  it("opens after sentence punctuation like !@", () => {
    expect(findMentionMatch("!@", 2)).toMatchObject({ trigger: "mention", query: "" });
    expect(findMentionMatch("(/tri", 5)).toMatchObject({ trigger: "skill", query: "tri" });
  });

  it("does not open inside emails, paths or words", () => {
    expect(findMentionMatch("me@example", 10)).toBeNull();
    expect(findMentionMatch("src/app", 7)).toBeNull();
  });

  it("allows spaces after a slash category", () => {
    expect(findMentionMatch("/skills:release no", 18)).toMatchObject({
      trigger: "skill",
      query: "skills:release no",
    });
    expect(findMentionMatch("/open issue", 11)).toBeNull();
  });
});

describe("parseScopedQuery", () => {
  it("reads a category prefix and its aliases", () => {
    expect(parseScopedQuery("mention", "people:tay")).toMatchObject({
      category: { key: "people" },
      subQuery: "tay",
    });
    expect(parseScopedQuery("mention", "issues:")).toMatchObject({ category: { key: "tasks" }, subQuery: "" });
    expect(parseScopedQuery("skill", "routine:Weekly")).toMatchObject({ category: { key: "routines" } });
  });

  it("ignores unknown prefixes", () => {
    expect(parseScopedQuery("mention", "foo:bar")).toBeNull();
    expect(parseScopedQuery("mention", "people")).toBeNull();
  });
});

describe("fuzzyMatchScore", () => {
  it("ranks prefix over word start over substring over subsequence", () => {
    const prefix = fuzzyMatchScore("Release Captain", "rel")!;
    const wordStart = fuzzyMatchScore("Fix release notes", "rel")!;
    const substring = fuzzyMatchScore("Unrelated", "rel")!;
    const subsequence = fuzzyMatchScore("Research Bot", "rsb")!;
    expect(prefix).toBeGreaterThan(wordStart);
    expect(wordStart).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(subsequence);
    expect(fuzzyMatchScore("Triage", "zz")).toBeNull();
  });
});

describe("buildTriggerMenu", () => {
  it("shows categories with counts at the @ root", () => {
    const menu = buildTriggerMenu("mention", "", mentions, slashCommands);
    expect(menu.mode).toBe("root");
    expect(menu.options.map((option) => option.kind === "category" && [option.key, option.count])).toEqual([
      ["agents", 2],
      ["people", 1],
      ["projects", 1],
      ["tasks", 1],
    ]);
  });

  it("shows actions then categories at the / root", () => {
    const menu = buildTriggerMenu("skill", "", mentions, slashCommands);
    expect(menu.options.map((option) => option.id)).toEqual([
      "action:plan",
      expect.stringContaining("skills"),
      expect.stringContaining("routines"),
    ]);
  });

  it("drills into one category", () => {
    const menu = buildTriggerMenu("mention", "agents:", mentions, slashCommands);
    expect(menu.mode).toBe("scoped");
    expect(menu.category?.key).toBe("agents");
    expect(menu.options.map((option) => option.id)).toEqual(["agent:a1", "agent:a2"]);

    const filtered = buildTriggerMenu("mention", "agents:res", mentions, slashCommands);
    expect(filtered.options.map((option) => option.id)).toEqual(["agent:a2"]);

    const empty = buildTriggerMenu("mention", "people:zzz", mentions, slashCommands);
    expect(empty.mode).toBe("scoped");
    expect(empty.options).toEqual([]);
  });

  it("searches across groups in a fixed order", () => {
    const menu = buildTriggerMenu("mention", "rel", mentions, slashCommands);
    expect(menu.mode).toBe("search");
    expect(menu.options.map((option) => option.id)).toEqual(["agent:a1", "issue:i1"]);
  });

  it("matches a person by email", () => {
    const menu = buildTriggerMenu("mention", "example", mentions, slashCommands);
    expect(menu.options.map((option) => option.id)).toEqual(["user:u1"]);
  });

  it("keeps old routine: queries working", () => {
    const menu = buildTriggerMenu("skill", "routine:Weekly release", mentions, slashCommands);
    expect(menu.options.map((option) => option.id)).toEqual(["routine:r1"]);
  });
});
