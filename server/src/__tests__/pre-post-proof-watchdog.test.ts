import { describe, expect, it } from "vitest";

import { detectUnprovenFactClaims } from "../services/pre-post-proof-watchdog.js";

describe("detectUnprovenFactClaims", () => {
  it("flags a done claim with no proof", () => {
    const findings = detectUnprovenFactClaims(
      "The fix is done. I cleaned up the branch as well.",
    );
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.kind === "claim" && f.term === "done")).toBe(true);
  });

  it("flags a negative claim with no proof", () => {
    const findings = detectUnprovenFactClaims(
      "There are zero errors and no occurrences of the old path in the logs.",
    );
    expect(findings.length).toBeGreaterThan(0);
    expect(
      findings.some((f) => f.kind === "negative_claim" && f.term === "zero"),
    ).toBe(true);
    expect(
      findings.some((f) => f.kind === "negative_claim" && f.term === "no occurrences"),
    ).toBe(true);
  });

  it("passes a comment whose claim carries fenced command and output", () => {
    const body = [
      "The fix is done.",
      "",
      "```",
      "$ npx vitest run server/src/__tests__/pre-post-proof-watchdog.test.ts",
      "Test Files  1 passed",
      "Tests  7 passed",
      "```",
    ].join("\n");
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });

  it("passes a comment whose claim carries file:line proof", () => {
    const body =
      "The hook is wired at server/src/services/issues.ts:13560 and the check is done.";
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });

  it("passes a comment whose claim carries a commit or PR link", () => {
    const withPullLink =
      "The fix is done and shipped in https://github.com/paperclipai/paperclip/pull/123";
    expect(detectUnprovenFactClaims(withPullLink)).toEqual([]);
    const withCommitSha =
      "The fix is done, committed as 42cb83c46b789d0e57ee06974f07f432f714daee.";
    expect(detectUnprovenFactClaims(withCommitSha)).toEqual([]);
  });

  it("does not flag questions or future-tense statements", () => {
    const body =
      "Is the fix done yet? It will be fixed tomorrow once review lands.";
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });

  it("does not flag comments without any claim word", () => {
    const body =
      "I read the logs this morning and added a note about the timeout.";
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });
});
