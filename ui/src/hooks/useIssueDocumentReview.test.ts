import { describe, expect, it } from "vitest";
import { buildDocumentMessage } from "./useIssueDocumentReview";

describe("buildDocumentMessage", () => {
  it("quotes the text and leaves out the agent the comment starts with", () => {
    expect(buildDocumentMessage("[@Writer](agent://a1?i=code) Is this still right?", "First line\nSecond line"))
      .toBe("> First line\n> Second line\n\nIs this still right?");
    expect(buildDocumentMessage("Why? [@Editor](agent://a2) knows.", null)).toBe("Why? [@Editor](agent://a2) knows.");
  });

  it("shortens a long quote", () => {
    expect(buildDocumentMessage("Why?", "a".repeat(900))).toBe(`> ${"a".repeat(600)}…\n\nWhy?`);
  });
});
