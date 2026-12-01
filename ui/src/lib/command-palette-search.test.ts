import { describe, expect, it } from "vitest";
import { matchToken, scorePaletteEntry, splitByRanges } from "./command-palette-search";

function rank(query: string, entries: Array<{ title: string; context?: string; keywords?: string[] }>) {
  return entries
    .map((entry) => ({ entry, match: scorePaletteEntry(query, entry) }))
    .filter((row) => row.match !== null)
    .sort((a, b) => b.match!.score - a.match!.score)
    .map((row) => (row.entry.context ? `${row.entry.context} › ${row.entry.title}` : row.entry.title));
}

const ENTRIES = [
  { title: "Settings", context: "Company", keywords: ["general", "preferences", "config"] },
  { title: "Secrets", context: "Settings", keywords: ["keys", "env"] },
  { title: "Members", context: "Settings", keywords: ["people", "invites"] },
  { title: "Inbox", keywords: ["decisions", "approvals"] },
  { title: "Harness / Runtime", context: "Chief of Staff", keywords: ["agent settings", "model"] },
  { title: "Permissions / Trust", context: "Chief of Staff", keywords: ["agent settings"] },
  { title: "Chief of Staff", context: "Agent", keywords: ["coordinator"] },
  { title: "Product Lead", context: "Agent" },
];

describe("command palette ranking", () => {
  it("puts the Settings page first for 'settings'", () => {
    expect(rank("settings", ENTRIES)[0]).toBe("Company › Settings");
    expect(rank("settings", ENTRIES)).toContain("Settings › Secrets");
  });

  it("finds pages by a prefix of their name", () => {
    expect(rank("set", ENTRIES)[0]).toBe("Company › Settings");
    expect(rank("inb", ENTRIES)[0]).toBe("Inbox");
  });

  it("matches agents by acronym", () => {
    expect(rank("cos", ENTRIES)[0]).toBe("Agent › Chief of Staff");
  });

  it("combines an agent name with one of its pages", () => {
    expect(rank("chief perm", ENTRIES)[0]).toBe("Chief of Staff › Permissions / Trust");
    expect(rank("chief runtime", ENTRIES)[0]).toBe("Chief of Staff › Harness / Runtime");
  });

  it("tolerates small typos through fuzzy matching", () => {
    expect(rank("inbx", ENTRIES)[0]).toBe("Inbox");
  });

  it("drops entries when any token misses", () => {
    expect(rank("product perm", ENTRIES)).toEqual([]);
    expect(rank("zzz", ENTRIES)).toEqual([]);
  });

  it("does not fuzzy-match single letters", () => {
    expect(matchToken("q", "Inbox")).toBeNull();
  });

  it("highlights the matched part of the title", () => {
    const match = scorePaletteEntry("set", { title: "Settings" })!;
    expect(splitByRanges("Settings", match.titleRanges)).toEqual([
      { text: "Set", match: true },
      { text: "tings", match: false },
    ]);
  });
});
