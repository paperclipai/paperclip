import { describe, expect, it } from "vitest";
import { stripDiscordTitleMentions } from "./messages.js";

describe("stripDiscordTitleMentions", () => {
  it.each([
    ["<@123456789012345678> Check status", " Check status"],
    ["<@!123456789012345678> Check status", " Check status"],
    ["<@&123456789012345678> Check status", " Check status"],
    ["<@&1> <@!2> <@3> Check status", "   Check status"],
    ["<@&123456789012345678>", ""],
  ])("removes mention tokens from %j", (input, expected) => {
    expect(stripDiscordTitleMentions(input)).toBe(expected);
  });

  it("keeps text that only looks like a mention", () => {
    expect(stripDiscordTitleMentions("email a@b.c <@> <#123> <@&> <@U012ABCDEF>")).toBe("email a@b.c <@> <#123> <@&> <@U012ABCDEF>");
  });
});
