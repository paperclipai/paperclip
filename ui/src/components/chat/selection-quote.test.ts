import { describe, expect, it } from "vitest";

import { buildQuotedBody, normalizeQuotedSelection } from "./selection-quote";

describe("normalizeQuotedSelection", () => {
  it("collapses whitespace within lines and drops empty lines", () => {
    expect(
      normalizeQuotedSelection("  hello   world  \n\n\nnext   line "),
    ).toBe("hello world\nnext line");
  });

  it("caps lines with an ellipsis marker", () => {
    expect(normalizeQuotedSelection("a\nb\nc\nd\ne", { maxLines: 3 })).toBe(
      "a\nb\nc …",
    );
  });

  it("caps characters with an ellipsis", () => {
    const out = normalizeQuotedSelection("x".repeat(50), { maxChars: 10 });
    expect(out.length).toBe(10);
    expect(out.endsWith("…")).toBe(true);
  });

  it("keeps the line-cap suffix inside the character limit", () => {
    const out = normalizeQuotedSelection(`${"x".repeat(396)}\na\nb\nc`);
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns empty text for whitespace-only selections", () => {
    expect(normalizeQuotedSelection("   \n  ")).toBe("");
  });
});

describe("buildQuotedBody", () => {
  it("prefixes the author on the first quoted line", () => {
    expect(
      buildQuotedBody(
        { text: "line one\nline two", author: "Nexus" },
        "please fix",
      ),
    ).toBe("> **Nexus:** line one\n> line two\n\nplease fix");
  });

  it("omits the author prefix when absent", () => {
    expect(buildQuotedBody({ text: "only line", author: null }, "reply")).toBe(
      "> only line\n\nreply",
    );
  });

  it("supports an attachments-only send with no reply body", () => {
    expect(buildQuotedBody({ text: "quoted", author: null }, "")).toBe("> quoted");
  });

  it("passes the body through when the quote is empty", () => {
    expect(buildQuotedBody({ text: "", author: null }, "  body  ")).toBe("body");
  });

  it("escapes markdown in the selected text and author", () => {
    expect(buildQuotedBody({ text: "*name*", author: "A*B" }, "ok")).toBe(
      "> **A\\*B:** \\*name\\*\n\nok",
    );
  });

  it("escapes leading block markers", () => {
    expect(buildQuotedBody({ text: "- item\n> quoted", author: null }, "ok")).toBe(
      "> \\- item\n> \\> quoted\n\nok",
    );
  });
});
