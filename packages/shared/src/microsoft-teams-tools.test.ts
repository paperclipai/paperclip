import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MICROSOFT_TEAMS_RSC_PERMISSIONS,
  MICROSOFT_TEAMS_TOOLS,
  microsoftTeamsToolCallSchema,
} from "./microsoft-teams-tools.js";

describe("MICROSOFT_TEAMS_TOOLS", () => {
  it("exposes the exact 16 reviewed tools without admin-consent-only mutations", () => {
    expect(MICROSOFT_TEAMS_TOOLS.map((tool) => tool.name)).toEqual([
      "teams_delivery",
      "teams_conversations",
      "teams_conversation_info",
      "teams_members",
      "teams_user",
      "teams_history",
      "teams_thread",
      "teams_message",
      "teams_permalink",
      "teams_file",
      "teams_search",
      "teams_open_dm",
      "teams_post_message",
      "teams_update_message",
      "teams_upload_file",
      "teams_delete_message",
    ]);

    const names = new Set<string>(MICROSOFT_TEAMS_TOOLS.map((t) => t.name));
    for (const forbiddenTool of [
      "teams_add_reaction",
      "teams_remove_reaction",
      "teams_add_pin",
      "teams_remove_pin",
      "teams_create_channel",
      "teams_invite",
      "teams_set_topic",
    ]) {
      expect(names.has(forbiddenTool)).toBe(false);
    }

    expect(
      MICROSOFT_TEAMS_TOOLS.filter((t) => t.risk === "approval").map(
        (t) => t.name,
      ),
    ).toEqual(["teams_delete_message"]);
    expect(MICROSOFT_TEAMS_RSC_PERMISSIONS).toEqual([
      "ChannelMessage.Read.Group",
      "ChatMessage.Read.Chat",
      "ChannelSettings.Read.Group",
    ]);
  });

  it("enforces strict Zod schemas, optional UUID endpointId, and UUID idempotencyKey on writes", () => {
    const endpointId = randomUUID();
    const idempotencyKey = randomUUID();

    for (const tool of MICROSOFT_TEAMS_TOOLS) {
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
    }

    const postTool = MICROSOFT_TEAMS_TOOLS.find(
      (t) => t.name === "teams_post_message",
    )!;
    expect(
      postTool.schema.parse({
        conversation: "19:general@thread.tacv2",
        text: "Hello Teams",
        replyToId: "1700000000000",
        idempotencyKey,
        endpointId,
      }),
    ).toMatchObject({
      conversation: "19:general@thread.tacv2",
      text: "Hello Teams",
      idempotencyKey,
      endpointId,
    });

    // Reject forged extra properties such as token, serviceUrl, or tenantId.
    expect(
      postTool.schema.safeParse({
        conversation: "19:general@thread.tacv2",
        text: "Hello Teams",
        idempotencyKey,
        token: "forged-token",
      }).success,
    ).toBe(false);
    expect(
      postTool.schema.safeParse({
        conversation: "19:general@thread.tacv2",
        text: "Hello Teams",
        idempotencyKey,
        serviceUrl: "https://evil.example",
      }).success,
    ).toBe(false);

    // Reject non-UUID idempotency keys and URL-shaped conversation IDs.
    expect(
      postTool.schema.safeParse({
        conversation: "19:general@thread.tacv2",
        text: "Hello Teams",
        idempotencyKey: "not-a-uuid",
      }).success,
    ).toBe(false);
    expect(
      postTool.schema.safeParse({
        conversation: "https://graph.microsoft.com/v1.0/me",
        text: "Hello Teams",
        idempotencyKey,
      }).success,
    ).toBe(false);

    const searchTool = MICROSOFT_TEAMS_TOOLS.find(
      (t) => t.name === "teams_search",
    )!;
    expect(
      searchTool.schema.safeParse({
        conversations: ["19:general@thread.tacv2"],
        query: "release",
        limit: 20,
      }).success,
    ).toBe(true);
    expect(
      searchTool.schema.safeParse({
        conversations: Array.from({ length: 6 }, (_, i) => `19:c${i}@thread.v2`),
        query: "release",
      }).success,
    ).toBe(false);
    expect(
      searchTool.schema.safeParse({
        conversations: ["19:general@thread.tacv2"],
        limit: 21,
      }).success,
    ).toBe(false);
  });

  it("validates HTTP tool call envelopes strictly", () => {
    expect(
      microsoftTeamsToolCallSchema.safeParse({
        tool: "teams_history",
        endpointId: randomUUID(),
        arguments: { conversation: "19:general@thread.tacv2" },
      }).success,
    ).toBe(true);

    expect(
      microsoftTeamsToolCallSchema.safeParse({
        tool: "teams_history",
        arguments: { conversation: "19:general@thread.tacv2" },
        forged: true,
      }).success,
    ).toBe(false);
  });
});
