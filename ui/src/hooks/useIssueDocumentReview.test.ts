import { describe, expect, it } from "vitest";
import { buildDocumentMessage } from "./useIssueDocumentReview";

describe("buildDocumentMessage", () => {
  it("quotes the text and the comments before the question", () => {
    expect(buildDocumentMessage({
      body: "Is this still right?",
      quote: "First line\nSecond line",
      earlier: [{ author: "Sam", body: "I think so." }],
    })).toBe("> First line\n> Second line\n\n> **Sam:** I think so.\n\nIs this still right?");
  });

  it("shortens a long quote, keeps the last five comments and leaves out a missing quote", () => {
    expect(buildDocumentMessage({ body: "Why?", quote: null, earlier: [] })).toBe("Why?");
    expect(buildDocumentMessage({ body: "Why?", quote: "a".repeat(900), earlier: [] })).toContain(`> ${"a".repeat(600)}…`);
    const earlier = Array.from({ length: 7 }, (_, index) => ({ author: "Sam", body: `Comment ${index}` }));
    const message = buildDocumentMessage({ body: "Why?", quote: null, earlier });
    expect(message).not.toContain("Comment 1");
    expect(message).toContain("Comment 2");
  });
});
