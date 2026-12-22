import { describe, expect, it } from "vitest";

import {
  detectUnprovenFactClaims,
  type ProofWatchdogFinding,
} from "../services/pre-post-proof-watchdog";

describe("detectUnprovenFactClaims", () => {
  it("flags a done claim with no proof", () => {
    const findings = detectUnprovenFactClaims(
      "The fix is done. I cleaned up the branch as well.",
    );
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.kind === "claim" && f.term === "done")).toBe(true);

    const commandOnlyFence = detectUnprovenFactClaims(
      "The fix is done.\n\n```\n$ npm test\n```\n",
    );
    expect(
      commandOnlyFence.some((f) => f.kind === "claim" && f.term === "done"),
    ).toBe(true);

    const countOnlyProof = detectUnprovenFactClaims("Measured 1000000 rows.");
    expect(
      countOnlyProof.some((f) => f.kind === "claim" && f.term === "measured"),
    ).toBe(true);

    const relativePath = detectUnprovenFactClaims(
      "The fix is done; inspect ../pull/42/files",
    );
    expect(
      relativePath.some((f) => f.kind === "claim" && f.term === "done"),
    ).toBe(true);

    const pastBesideCue = detectUnprovenFactClaims(
      "The next check passed. I can confirm the fix is done.",
    );
    expect(pastBesideCue.some((f) => f.term === "passed")).toBe(true);
    expect(pastBesideCue.some((f) => f.term === "done")).toBe(true);

    const startedAt = performance.now();
    const longBody = detectUnprovenFactClaims("done ".repeat(20000));
    const elapsedMs = performance.now() - startedAt;
    expect(longBody.length).toBeGreaterThanOrEqual(20000);
    expect(elapsedMs).toBeLessThan(10000);
  });

  it("flags a negative claim with no proof", () => {
    const findings = detectUnprovenFactClaims(
      "There are zero errors and no occurrences of the old path in the logs.",
    );
    expect(
      findings.some((f) => f.kind === "negative_claim" && f.term === "zero"),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.kind === "negative_claim" && f.term === "no occurrences",
      ),
    ).toBe(true);
  });

  it("does not flag claims backed by a fenced command and output", () => {
    const body = [
      "The fix is done.",
      "",
      "```",
      "$ npx vitest run server/src/__tests__/pre-post-proof-watchdog.test.ts",
      "",
      "Test Files  1 passed (1)",
      "Tests  7 passed (7)",
      "```",
    ].join("\n");
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });

  it("does not flag claims backed by a file:line reference", () => {
    const body =
      "The hook is wired at server/src/services/issues.ts:13560 and the check is done.";
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });

  it("passes a comment whose claim carries a commit or PR link", () => {
    const withSha =
      "The fix is done, committed as 42cb83c46b789d0e57ee06974f07f432f714daee.";
    expect(detectUnprovenFactClaims(withSha)).toEqual([]);
    const withPull =
      "The fix is done, see https://github.com/paperclipai/paperclip/pull/123";
    expect(detectUnprovenFactClaims(withPull)).toEqual([]);
  });

  it("does not flag questions or future-tense statements", () => {
    const body =
      "Is the fix done yet? It will be fixed tomorrow once review lands.";
    expect(detectUnprovenFactClaims(body)).toEqual([]);
    const wrapped = "Is the fix done\nyet? The fix will be\ncomplete tomorrow.";
    expect(detectUnprovenFactClaims(wrapped)).toEqual([]);
  });

  it("does not flag comments without claim words", () => {
    const body =
      "I read the logs this morning and added a note about the timeout.";
    expect(detectUnprovenFactClaims(body)).toEqual([]);
  });
});
