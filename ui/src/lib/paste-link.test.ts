import { describe, expect, it } from "vitest";
import { applyTextareaPasteLink, extractPastedLinkUrl } from "./paste-link";

describe("extractPastedLinkUrl", () => {
  it.each([
    ["https://example.com/docs?q=1#top", "https://example.com/docs?q=1#top"],
    ["  https://example.com/docs \n", "https://example.com/docs"],
    ["http://example.com", "http://example.com"],
    ["mailto:user@example.com", "mailto:user@example.com"],
    ["www.example.com", "www.example.com"],
    ["//cdn.example.com/asset.png", "//cdn.example.com/asset.png"],
    ["user@example.com", "user@example.com"],
  ])("extracts trimmed URL for %j", (input, expected) => {
    expect(extractPastedLinkUrl(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "plain text",
    "https://a.com https://b.com",
    "https://a.com\nhttps://b.com",
    "javascript:alert(1)",
    "javascript://alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "https://",
    "www.",
    "/relative/path",
  ])("returns null for non-URL or unsafe input %j", (input) => {
    expect(extractPastedLinkUrl(input)).toBeNull();
  });
});

describe("applyTextareaPasteLink", () => {
  it("wraps selected text in a Markdown link when pasting a URL", () => {
    const result = applyTextareaPasteLink(
      { value: "Check the docs now", selectionStart: 10, selectionEnd: 14 },
      "  https://example.com/docs  ",
    );
    expect(result).toEqual({
      value: "Check the [docs](https://example.com/docs) now",
      selectionStart: 42,
      selectionEnd: 42,
    });
  });

  it("escapes brackets in selected text", () => {
    const result = applyTextareaPasteLink(
      { value: "See [ref] here", selectionStart: 4, selectionEnd: 9 },
      "https://example.com",
    );
    expect(result?.value).toBe("See [\\[ref\\]](https://example.com) here");
  });

  it("returns null when selection is collapsed or pasted text is not a URL", () => {
    expect(
      applyTextareaPasteLink(
        { value: "Hello", selectionStart: 5, selectionEnd: 5 },
        "https://example.com",
      ),
    ).toBeNull();
    expect(
      applyTextareaPasteLink(
        { value: "Hello", selectionStart: 0, selectionEnd: 5 },
        "replacement text",
      ),
    ).toBeNull();
  });

  it("returns null for multi-line or whitespace-only selections", () => {
    expect(
      applyTextareaPasteLink(
        { value: "line 1\nline 2", selectionStart: 0, selectionEnd: 13 },
        "https://example.com",
      ),
    ).toBeNull();
    expect(
      applyTextareaPasteLink(
        { value: "   ", selectionStart: 0, selectionEnd: 3 },
        "https://example.com",
      ),
    ).toBeNull();
  });
});
