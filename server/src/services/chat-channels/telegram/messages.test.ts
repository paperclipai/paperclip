import { describe, expect, it } from "vitest";
import { telegramReplyMetadata } from "./messages.js";

const sender = { id: 77, is_bot: false, first_name: "Sam" };
const bot = { id: 900, is_bot: true, username: "Example_Bot" };

const row = (reply: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  telegramReplyMetadata({ message_id: 2, from: sender, reply_to_message: reply, ...extra }, "example_bot");

describe("telegramReplyMetadata", () => {
  it.each([
    ["this bot", bot, "Replying to your message"],
    ["the sender", sender, "Replying to their own message"],
    ["another person", { id: 78, is_bot: false }, "Replying to someone else's message"],
    ["another bot", { id: 901, is_bot: true, username: "other_bot" }, "Replying to someone else's message"],
    ["an anonymous author", undefined, "Replying to someone else's message"],
  ])("names a reply to %s", (_label, from, label) => {
    expect(row({ message_id: 1, from, text: "Draft headline" })).toEqual([
      { type: "key_value", label, value: "Draft headline" },
    ]);
  });

  it("prefers the part of the message that the sender selected", () => {
    const [metadata] = row(
      { message_id: 1, from: bot, text: "Option A or option B" },
      { quote: { text: "option B" } },
    );
    expect(metadata?.value).toBe("option B");
  });

  it("uses a caption and says when the message has no text", () => {
    expect(row({ message_id: 1, from: bot, caption: "Photo of the desk" })[0]?.value).toBe("Photo of the desk");
    expect(row({ message_id: 1, from: bot, sticker: {} })[0]?.value).toBe("(a message without text)");
  });

  it("limits a long message to 1,000 characters", () => {
    const value = row({ message_id: 1, from: bot, text: "a".repeat(5_000) })[0]!.value;
    expect(value).toHaveLength(1_000);
    expect(value.endsWith("…")).toBe(true);
  });

  it("does not cut an emoji in half", () => {
    const value = row({ message_id: 1, from: bot, text: `${"a".repeat(998)}😀x` })[0]!.value;
    expect(value).toBe(`${"a".repeat(998)}…`);
  });

  it("returns nothing for a message that is not a reply", () => {
    expect(telegramReplyMetadata({ message_id: 2, from: sender }, "example_bot")).toEqual([]);
    expect(row({ message_id: 1, from: sender, forum_topic_created: { name: "Launch" } })).toEqual([]);
  });

  it("restores the row from a saved delivery", () => {
    const [saved] = row({ message_id: 1, from: bot, text: "Draft headline" });
    expect(telegramReplyMetadata({ telegramReply: saved }, "example_bot")).toEqual([saved]);
  });
});
