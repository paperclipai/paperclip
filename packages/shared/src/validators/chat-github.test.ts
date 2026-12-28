import { describe, expect, it } from "vitest";
import { MAX_GITHUB_REVIEW_EXTENSIONS, MAX_GITHUB_REVIEW_EXTENSION_CHARS } from "../github-review-extension.js";
import { githubReviewAssessmentSchema } from "./chat-github.js";

describe("githubReviewAssessmentSchema extensions", () => {
  const assessment = {
    reviewedCommit: "a".repeat(40), score: 5, complete: true, summary: "Summary", rationale: "Rationale",
    coverage: { reviewedPaths: ["a.ts"], omittedPaths: [], limitations: [] }, findings: [],
  };
  it.each([
    ["none", undefined, true],
    ["one of any shape", { "acme.walkthrough": { steps: [1] } }, true],
    ["too many", Object.fromEntries(Array.from({ length: MAX_GITHUB_REVIEW_EXTENSIONS + 1 }, (_, i) => [`acme.${i}`, 1])), false],
    ["one that is too large", { "acme.walkthrough": "x".repeat(MAX_GITHUB_REVIEW_EXTENSION_CHARS) }, false],
  ])("bounds plugin data: %s", (_name, extensions, success) => {
    expect(githubReviewAssessmentSchema.safeParse({ ...assessment, extensions }).success).toBe(success);
  });
});
