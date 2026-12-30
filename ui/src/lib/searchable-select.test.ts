import { describe, expect, it } from "vitest";
import {
  fuzzyTextMatchesQuery,
  prepareProjectRepository,
  scoreFuzzyTextFields,
  scorePreparedProjectRepository,
  scoreProjectRepositoryMatch,
  type SearchableProjectRepository,
} from "./searchable-select";

function repo(fullName: string, connections: string[] = ["Paperclip GitHub"]): SearchableProjectRepository {
  return { fullName, connections };
}

describe("scoreFuzzyTextFields / fuzzyTextMatchesQuery", () => {
  it("does not allow multiple query tokens to match the same overlapping word", () => {
    expect(fuzzyTextMatchesQuery("paperclipai/.github", "paperclipai/paperclip")).toBe(false);
    expect(fuzzyTextMatchesQuery("paperclipai/agent-plugins", "paperclipai/paperclip")).toBe(false);
    expect(fuzzyTextMatchesQuery("paperclipai setup", "paperclipai paperclip")).toBe(false);

    expect(fuzzyTextMatchesQuery("paperclipai/paperclip", "paperclipai/paperclip")).toBe(true);
    expect(fuzzyTextMatchesQuery("paperclipai/paperclip-docs", "paperclipai/paperclip")).toBe(true);
    expect(fuzzyTextMatchesQuery("paperclipai paperclip", "paperclipai paperclip")).toBe(true);
  });

  it("still allows non-overlapping tokens within a compound word", () => {
    expect(fuzzyTextMatchesQuery("paperclipai", "paperclip ai")).toBe(true);
    expect(fuzzyTextMatchesQuery("Thread 240", "Thread 240")).toBe(true);
  });

  it("ranks exact and prefix title matches ahead of secondary field matches", () => {
    const exactTitle = scoreFuzzyTextFields(
      [{ text: "Launch plan", weight: 0 }, { text: "PAP-10", weight: 10 }],
      "Launch plan",
    );
    const prefixTitle = scoreFuzzyTextFields(
      [{ text: "Launch plan v2", weight: 0 }, { text: "PAP-11", weight: 10 }],
      "Launch plan",
    );
    const secondaryOnly = scoreFuzzyTextFields(
      [{ text: "Weekly sync", weight: 0 }, { text: "Launch plan follow-up", weight: 20 }],
      "Launch plan",
    );

    expect(exactTitle).not.toBeNull();
    expect(prefixTitle).not.toBeNull();
    expect(secondaryOnly).not.toBeNull();
    expect(exactTitle!).toBeLessThan(prefixTitle!);
    expect(prefixTitle!).toBeLessThan(secondaryOnly!);
  });
});

describe("scoreProjectRepositoryMatch", () => {
  const catalog = [
    repo("acme/my-paperclip-app", ["Acme GitHub"]),
    repo("cryppadotta/paperclip-ceo", ["Cryppadotta GitHub"]),
    repo("other/unrelated", ["Paperclip GitHub"]),
    repo("other/completely-different", ["Other GitHub"]),
    repo("paperclipai/.github"),
    repo("paperclipai/agent-plugins"),
    repo("paperclipai/agentcompanies.io"),
    repo("paperclipai/aixiv"),
    repo("paperclipai/my-paperclip"),
    repo("paperclipai/paperclip"),
    repo("paperclipai/paperclip-content"),
    repo("paperclipai/paperclip-docs"),
  ];

  function rank(query: string) {
    return catalog
      .map((entry, index) => ({
        fullName: entry.fullName,
        index,
        score: scorePreparedProjectRepository(prepareProjectRepository(entry), query),
      }))
      .filter((entry): entry is { fullName: string; index: number; score: number } => entry.score !== null)
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => entry.fullName);
  }

  it("ranks partial repo query 'paperclip' with exact match first, then repo prefix, repo substring, owner, and connection", () => {
    const results = rank("paperclip");

    expect(results).not.toContain("other/completely-different");
    expect(results[0]).toBe("paperclipai/paperclip");
    expect(results.slice(1, 4)).toEqual([
      "cryppadotta/paperclip-ceo",
      "paperclipai/paperclip-docs",
      "paperclipai/paperclip-content",
    ]);

    const substringIndices = [
      results.indexOf("acme/my-paperclip-app"),
      results.indexOf("paperclipai/my-paperclip"),
    ];
    const ownerOnlyIndices = [
      results.indexOf("paperclipai/.github"),
      results.indexOf("paperclipai/agent-plugins"),
      results.indexOf("paperclipai/agentcompanies.io"),
      results.indexOf("paperclipai/aixiv"),
    ];
    const connectionOnlyIndex = results.indexOf("other/unrelated");

    for (const idx of substringIndices) {
      expect(idx).toBeGreaterThan(3);
      for (const ownerIdx of ownerOnlyIndices) {
        expect(idx).toBeLessThan(ownerIdx);
      }
    }
    for (const ownerIdx of ownerOnlyIndices) {
      expect(ownerIdx).toBeLessThan(connectionOnlyIndex);
    }
  });

  it("strictly filters and ranks full owner/repo query 'paperclipai/paperclip'", () => {
    expect(rank("paperclipai/paperclip")).toEqual([
      "paperclipai/paperclip",
      "paperclipai/paperclip-docs",
      "paperclipai/paperclip-content",
      "paperclipai/my-paperclip",
    ]);
  });

  it("handles case-insensitive owner/repo queries", () => {
    expect(rank("PaperclipAI/Paperclip")).toEqual([
      "paperclipai/paperclip",
      "paperclipai/paperclip-docs",
      "paperclipai/paperclip-content",
      "paperclipai/my-paperclip",
    ]);
  });

  it("supports trailing slash owner queries and leading slash repo queries", () => {
    const ownerResults = rank("paperclipai/");
    expect(ownerResults).toHaveLength(8);
    expect(ownerResults.every((name) => name.startsWith("paperclipai/"))).toBe(true);

    const repoOnlyResults = rank("/paperclip");
    expect(repoOnlyResults).toEqual([
      "paperclipai/paperclip",
      "cryppadotta/paperclip-ceo",
      "paperclipai/paperclip-docs",
      "paperclipai/paperclip-content",
      "paperclipai/my-paperclip",
      "acme/my-paperclip-app",
    ]);
  });

  it("does not match unrelated org repos for space-separated 'paperclipai paperclip' even with matching connection name", () => {
    const results = rank("paperclipai paperclip");
    expect(results).toContain("paperclipai/paperclip");
    expect(results).toContain("paperclipai/paperclip-docs");
    expect(results).not.toContain("paperclipai/.github");
    expect(results).not.toContain("paperclipai/agent-plugins");
    expect(results).not.toContain("other/unrelated");
    expect(results[0]).toBe("paperclipai/paperclip");
  });

  it("handles punctuation-only repo prefixes like 'paperclipai/.' without matching every repo", () => {
    expect(rank("paperclipai/.")).toEqual(["paperclipai/.github", "paperclipai/agentcompanies.io"]);
    expect(scoreProjectRepositoryMatch(repo("paperclipai/.github"), "paperclipai/.github")).toBe(0);
    expect(scoreProjectRepositoryMatch(repo("paperclipai/agent-plugins"), "paperclipai/.github")).toBeNull();
  });

  it("preserves lower-ranked cross-field searches spanning repository name or owner and connection", () => {
    const workService = repo("org/service", ["Work GitHub"]);
    const personalService = repo("org/service-personal", ["Personal GitHub"]);
    const directWorkService = repo("org/service-work", ["Personal GitHub"]);

    const directScore = scoreProjectRepositoryMatch(directWorkService, "service Work");
    const mixedRepoConnScore = scoreProjectRepositoryMatch(workService, "service Work");
    const mixedOwnerConnScore = scoreProjectRepositoryMatch(workService, "org Work");
    const nonMatchingScore = scoreProjectRepositoryMatch(personalService, "service Work");

    expect(directScore).not.toBeNull();
    expect(mixedRepoConnScore).not.toBeNull();
    expect(mixedOwnerConnScore).not.toBeNull();
    expect(nonMatchingScore).toBeNull();
    expect(directScore!).toBeLessThan(mixedRepoConnScore!);
    expect(mixedRepoConnScore!).toBeLessThan(mixedOwnerConnScore!);
  });
});
