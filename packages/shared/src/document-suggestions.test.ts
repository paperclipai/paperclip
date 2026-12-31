import { describe, expect, it } from "vitest";
import { applyDocumentSuggestion, applyDocumentSuggestions, locateDocumentSuggestion } from "./document-suggestions.js";

const MAX_BODY_LENGTH = 524_288;

describe("document suggestion location", () => {
  it("picks the repeated text whose context matches best", () => {
    const markdown = "Ship the beta. Then ship the beta to everyone.";
    expect(applyDocumentSuggestion(markdown, {
      original: "beta",
      replacement: "launch",
      prefix: "Then ship the ",
      suffix: " to everyone",
    })).toBe("Ship the beta. Then ship the launch to everyone.");
  });

  it("uses the known start to choose between equal matches", () => {
    expect(applyDocumentSuggestion("one one one", { original: "one", replacement: "two", start: 5 })).toBe("one two one");
  });

  it("refuses equal matches and missing text", () => {
    expect(locateDocumentSuggestion("one one", { original: "one", replacement: "two" })).toEqual({ ok: false, reason: "ambiguous" });
    expect(locateDocumentSuggestion("one", { original: "three", replacement: "two" })).toEqual({ ok: false, reason: "missing" });
  });

  it("does not move to the same word in another place", () => {
    const markdown = "We tell customers on Monday. We tell staff on Monday.";
    const located = locateDocumentSuggestion(markdown, {
      original: "Monday", replacement: "Friday", start: markdown.indexOf("Monday"), prefix: "We tell customers on ", suffix: ". We tell staff on Monday.",
    });
    expect(located.ok).toBe(true);
    if (!located.ok) return;
    expect(locateDocumentSuggestion("We tell staff on Monday.", located.patch)).toEqual({ ok: false, reason: "missing" });
    expect(applyDocumentSuggestion("Soon: We tell customers on Monday. We tell staff on Monday.", located.patch))
      .toBe("Soon: We tell customers on Friday. We tell staff on Monday.");
  });

  it("finds an insertion by the context that is left", () => {
    expect(applyDocumentSuggestion("Edited. We will ship this on Friday.", {
      original: "",
      replacement: " at noon",
      prefix: "Original. We will ship this on Friday",
      suffix: ".",
    })).toBe("Edited. We will ship this on Friday at noon.");
  });

  it("applies several suggestions and skips one that overlaps", () => {
    expect(applyDocumentSuggestions("alpha beta gamma", [
      { original: "gamma", replacement: "delta" },
      { original: "alpha beta", replacement: "first" },
      { original: "beta", replacement: "second" },
    ])).toEqual({ markdown: "first delta", applied: [{ index: 1, start: 0 }, { index: 0, start: 11 }] });
  });

  it.each([
    ["short text with long context", { original: "a", prefix: "a".repeat(1_000), suffix: "a".repeat(1_000) }],
    ["long text that overlaps itself", { original: "a".repeat(200_000) }],
    ["an insertion with long context", { original: "", prefix: "a".repeat(1_000), suffix: "a".repeat(1_000) }],
  ])("stays fast on a repetitive document of the largest size: %s", (_name, input) => {
    const startedAt = performance.now();
    const result = locateDocumentSuggestion("a".repeat(MAX_BODY_LENGTH), { ...input, replacement: "b" });
    expect(result).toEqual({ ok: false, reason: "ambiguous" });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });
});
