import { describe, expect, it } from "vitest";
import { DISCORD_TOOLS, discordToolCallSchema } from "./discord-tools.js";

describe("DISCORD_TOOLS", () => {
  it("exposes the reviewed 18-tool allowlist with strict schemas and governed actions", () => {
    const names = DISCORD_TOOLS.map((tool) => tool.name);
    expect(names).toEqual([
      "discord_delivery",
      "discord_channels",
      "discord_channel_info",
      "discord_members",
      "discord_history",
      "discord_thread",
      "discord_message",
      "discord_file",
      "discord_search",
      "discord_open_dm",
      "discord_post_message",
      "discord_update_message",
      "discord_upload_file",
      "discord_add_reaction",
      "discord_remove_reaction",
      "discord_pin_message",
      "discord_delete_message",
      "discord_unpin_message",
    ]);

    for (const tool of DISCORD_TOOLS) {
      expect(tool.name.startsWith("discord_")).toBe(true);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeTypeOf("object");
    }

    const approvalTools = DISCORD_TOOLS.filter(
      (tool) => tool.risk === "approval",
    ).map((tool) => tool.name);
    expect(approvalTools).toEqual([
      "discord_delete_message",
      "discord_unpin_message",
    ]);
  });

  it("enforces snowflake IDs, UUID idempotency keys, bounded search, and no arbitrary user DM target", () => {
    const openDm = DISCORD_TOOLS.find((t) => t.name === "discord_open_dm")!;
    expect(
      openDm.schema.safeParse({
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
      }).success,
    ).toBe(true);
    expect(
      openDm.schema.safeParse({
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
        userId: "123456789012345678",
      }).success,
    ).toBe(false);
    expect(
      openDm.schema.safeParse({
        idempotencyKey: "not-a-uuid",
      }).success,
    ).toBe(false);

    const post = DISCORD_TOOLS.find((t) => t.name === "discord_post_message")!;
    expect(
      post.schema.safeParse({
        channel: "123456789012345678",
        text: "Hello Discord",
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
      }).success,
    ).toBe(true);
    expect(
      post.schema.safeParse({
        channel: "#general",
        text: "Hello Discord",
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
      }).success,
    ).toBe(false);
    expect(
      post.schema.safeParse({
        channel: "123456789012345678",
        text: "a".repeat(2001),
        idempotencyKey: "9c0dc094-41b6-4d84-a2f1-1df331774489",
      }).success,
    ).toBe(false);

    const search = DISCORD_TOOLS.find((t) => t.name === "discord_search")!;
    expect(
      search.schema.safeParse({
        channels: ["123456789012345678"],
        query: "deploy",
        limit: 20,
      }).success,
    ).toBe(true);
    expect(
      search.schema.safeParse({
        channels: [
          "123456789012345671",
          "123456789012345672",
          "123456789012345673",
          "123456789012345674",
          "123456789012345675",
          "123456789012345676",
        ],
      }).success,
    ).toBe(false);
    expect(
      search.schema.safeParse({
        channels: ["123456789012345678"],
        limit: 21,
      }).success,
    ).toBe(false);
  });

  it("validates discordToolCallSchema strictly", () => {
    expect(
      discordToolCallSchema.safeParse({
        tool: "discord_history",
        endpointId: "9c0dc094-41b6-4d84-a2f1-1df331774489",
        arguments: { channel: "123456789012345678" },
      }).success,
    ).toBe(true);
    expect(
      discordToolCallSchema.safeParse({
        tool: "discord_history",
        arguments: {},
        extraField: true,
      }).success,
    ).toBe(false);
  });
});
