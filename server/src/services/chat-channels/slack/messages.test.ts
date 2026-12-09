import { describe, expect, it } from "vitest";
import { stripSlackTitleMentions } from "./messages.js";

describe("stripSlackTitleMentions", () => {
  it.each([
    ["<@123456789012345678> Check status", " Check status"],
    ["<@!123456789012345678> Check status", " Check status"],
    ["<@&123456789012345678> Check status", " Check status"],
    ["<@&1> <@!2> <@3> Check status", "   Check status"],
    ["<@U012ABCDEF> Check status", " Check status"],
    ["<@&123456789012345678>", ""],
  ])("removes mention tokens from %j", (input, expected) => {
    expect(stripSlackTitleMentions(input)).toBe(expected);
  });

  it("keeps text that only looks like a mention", () => {
    expect(stripSlackTitleMentions("email a@b.c <@> <#123> <@&>")).toBe("email a@b.c <@> <#123> <@&>");
  });
});
