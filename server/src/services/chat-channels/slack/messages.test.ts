import { describe, expect, it } from "vitest";
import { stripSlackTitleMentions } from "./messages.js";

describe("stripSlackTitleMentions", () => {
  it("removes Discord role and nickname mentions while keeping the rest of the title", () => {
    expect(stripSlackTitleMentions("<@&123456789012345678> Check status")).toBe("Check status");
    expect(stripSlackTitleMentions("<@123456789012345678> Check status")).toBe("Check status");
    expect(stripSlackTitleMentions("<@!123456789012345678> Check status")).toBe("Check status");
  });

  it("removes mixed Discord mentions", () => {
    expect(stripSlackTitleMentions("<@123><@!456> and <@&789>review")).toBe("and review");
  });

  it("still removes Slack mentions", () => {
    expect(stripSlackTitleMentions("<@U012ABCDEF> ping")).toBe("ping");
  });

  it("leaves nothing behind when a title is only mentions", () => {
    expect(stripSlackTitleMentions("<@&123> <@!456>")).toBe("");
  });
});