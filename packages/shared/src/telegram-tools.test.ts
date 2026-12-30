import { describe, expect, it } from "vitest";
import {
  TELEGRAM_TOOLS,
  telegramToolCallSchema,
} from "./telegram-tools.js";

describe("TELEGRAM_TOOLS", () => {
  it("exposes the reviewed provider-truthful Telegram tool set with strict schemas", () => {
    const names = TELEGRAM_TOOLS.map((tool) => tool.name);
    expect(names).toEqual([
      "telegram_delivery",
      "telegram_chats",
      "telegram_chat_info",
      "telegram_chat_member",
      "telegram_chat_admins",
      "telegram_history",
      "telegram_search",
      "telegram_file",
      "telegram_open_dm",
      "telegram_post_message",
      "telegram_edit_message",
      "telegram_upload_file",
      "telegram_set_reaction",
      "telegram_create_forum_topic",
      "telegram_delete_message",
      "telegram_pin_message",
      "telegram_unpin_message",
    ]);

    for (const tool of TELEGRAM_TOOLS) {
      expect(tool.inputSchema).toHaveProperty("additionalProperties", false);
    }
  });

  it("classifies read, write, and approval risks accurately", () => {
    const byName = new Map(TELEGRAM_TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get("telegram_chats")?.risk).toBe("read");
    expect(byName.get("telegram_history")?.risk).toBe("read");
    expect(byName.get("telegram_search")?.risk).toBe("read");
    expect(byName.get("telegram_file")?.risk).toBe("read");
    expect(byName.get("telegram_open_dm")?.risk).toBe("write");
    expect(byName.get("telegram_post_message")?.risk).toBe("write");
    expect(byName.get("telegram_edit_message")?.risk).toBe("write");
    expect(byName.get("telegram_upload_file")?.risk).toBe("write");
    expect(byName.get("telegram_set_reaction")?.risk).toBe("write");
    expect(byName.get("telegram_create_forum_topic")?.risk).toBe("write");
    expect(byName.get("telegram_delete_message")?.risk).toBe("approval");
    expect(byName.get("telegram_pin_message")?.risk).toBe("approval");
    expect(byName.get("telegram_unpin_message")?.risk).toBe("approval");
  });

  it("rejects non-numeric chatIds, non-UUID idempotency keys, and unknown fields", () => {
    const post = TELEGRAM_TOOLS.find((t) => t.name === "telegram_post_message")!;
    expect(
      post.schema.safeParse({
        chatId: "@mygroup",
        text: "hello",
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
      }).success,
    ).toBe(false);
    expect(
      post.schema.safeParse({
        chatId: "-1001234567890",
        text: "hello",
        idempotencyKey: "not-a-uuid",
      }).success,
    ).toBe(false);
    expect(
      post.schema.safeParse({
        chatId: "-1001234567890",
        text: "hello",
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
        forged: true,
      }).success,
    ).toBe(false);
    expect(
      post.schema.safeParse({
        chatId: "-1001234567890",
        text: "hello",
        messageThreadId: 42,
        replyToMessageId: 101,
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
      }).success,
    ).toBe(true);
  });

  it("enforces bounded search limits (1-5 chats, <=20 matches)", () => {
    const search = TELEGRAM_TOOLS.find((t) => t.name === "telegram_search")!;
    expect(
      search.schema.safeParse({
        chatIds: ["-1001", "-1002", "-1003", "-1004", "-1005", "-1006"],
      }).success,
    ).toBe(false);
    expect(
      search.schema.safeParse({
        chatIds: ["-1001"],
        limit: 21,
      }).success,
    ).toBe(false);
    expect(
      search.schema.safeParse({
        chatIds: ["-1001", "-1002"],
        query: "deploy",
        limit: 20,
      }).success,
    ).toBe(true);
  });

  it("validates telegramToolCallSchema strictly", () => {
    expect(
      telegramToolCallSchema.safeParse({
        tool: "telegram_chats",
        arguments: {},
      }).success,
    ).toBe(true);
    expect(
      telegramToolCallSchema.safeParse({
        tool: "telegram_chats",
        arguments: {},
        extra: "nope",
      }).success,
    ).toBe(false);
  });
});
