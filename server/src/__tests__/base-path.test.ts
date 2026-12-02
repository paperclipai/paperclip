import { describe, expect, it } from "vitest";

import { InvalidBasePathError, resolveBasePath } from "../base-path.js";

describe("resolveBasePath", () => {
  it("treats an unset value as the site root", () => {
    expect(resolveBasePath(undefined)).toBe("");
  });

  it("treats an empty or blank value as the site root", () => {
    expect(resolveBasePath("")).toBe("");
    expect(resolveBasePath("   ")).toBe("");
  });

  it("treats a lone slash as the site root", () => {
    expect(resolveBasePath("/")).toBe("");
  });

  it("adds the leading slash", () => {
    expect(resolveBasePath("paperclip")).toBe("/paperclip");
  });

  it("removes the trailing slash", () => {
    expect(resolveBasePath("/paperclip/")).toBe("/paperclip");
  });

  it("keeps a nested path", () => {
    expect(resolveBasePath("/tools/paperclip")).toBe("/tools/paperclip");
  });

  it("collapses repeated slashes", () => {
    expect(resolveBasePath("//tools//paperclip//")).toBe("/tools/paperclip");
  });

  it("trims surrounding whitespace", () => {
    expect(resolveBasePath("  /paperclip  ")).toBe("/paperclip");
  });

  it("accepts the underscore prefix operators use behind a proxy", () => {
    expect(resolveBasePath("/_paperclip")).toBe("/_paperclip");
  });

  it("accepts digits, dots, dashes and tildes", () => {
    expect(resolveBasePath("/a-b.c~d/9")).toBe("/a-b.c~d/9");
  });

  it("rejects a relative segment", () => {
    expect(() => resolveBasePath("/tools/../etc")).toThrow(InvalidBasePathError);
    expect(() => resolveBasePath("/./paperclip")).toThrow(InvalidBasePathError);
  });

  it("rejects a query string or a fragment", () => {
    expect(() => resolveBasePath("/paperclip?a=1")).toThrow(InvalidBasePathError);
    expect(() => resolveBasePath("/paperclip#top")).toThrow(InvalidBasePathError);
  });

  it("rejects an absolute URL", () => {
    expect(() => resolveBasePath("https://example.com/paperclip")).toThrow(InvalidBasePathError);
  });

  it("reduces a protocol-relative value to a local path instead of a host", () => {
    expect(resolveBasePath("//example.com/paperclip")).toBe("/example.com/paperclip");
  });

  it("rejects a backslash", () => {
    expect(() => resolveBasePath("\\paperclip")).toThrow(InvalidBasePathError);
  });

  it("rejects whitespace and control characters inside the path", () => {
    expect(() => resolveBasePath("/pa perclip")).toThrow(InvalidBasePathError);
    expect(() => resolveBasePath("/paperclip\nX")).toThrow(InvalidBasePathError);
    expect(() => resolveBasePath("/paperclip\u0000")).toThrow(InvalidBasePathError);
  });

  it("rejects characters that would need escaping in HTML or a URL", () => {
    expect(() => resolveBasePath("/pap<script>")).toThrow(InvalidBasePathError);
    expect(() => resolveBasePath('/pap"erclip')).toThrow(InvalidBasePathError);
    expect(() => resolveBasePath("/pap%2e%2e")).toThrow(InvalidBasePathError);
  });

  it("rejects a base path that collides with a route the server serves at the root", () => {
    for (const reserved of ["/api", "/assets", "/fonts", "/mcp", "/dot-mcp", "/.well-known", "/_plugins"]) {
      expect(() => resolveBasePath(reserved)).toThrow(InvalidBasePathError);
    }
    expect(() => resolveBasePath("/API/v2")).toThrow(InvalidBasePathError);
  });

  it("allows a reserved word below the first segment", () => {
    expect(resolveBasePath("/tools/api")).toBe("/tools/api");
  });

  it("names the offending value in the error", () => {
    expect(() => resolveBasePath("/pa perclip")).toThrow(/pa perclip/);
  });
});
