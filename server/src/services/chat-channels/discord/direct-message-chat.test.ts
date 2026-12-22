import { describe, expect, it } from "vitest";
import {
  directMessageChatControlText,
  directMessageChatIssueInput,
  directMessageChatOwnerMismatch,
  routesDirectMessageToChat,
} from "./direct-message-chat.js";

const endpoint = { provider: "discord" as const, routeDirectMessagesToChat: true, assignedAgentId: "agent-1" };

describe("routesDirectMessageToChat", () => {
  it("routes only a linked person's Discord direct message when the setting is on", () => {
    expect(routesDirectMessageToChat(endpoint, { isDM: true }, "user-1")).toBe(true);
    expect(routesDirectMessageToChat({ ...endpoint, routeDirectMessagesToChat: false }, { isDM: true }, "user-1")).toBe(false);
    expect(routesDirectMessageToChat(endpoint, { isDM: false }, "user-1")).toBe(false);
    expect(routesDirectMessageToChat(endpoint, {}, "user-1")).toBe(false);
    expect(routesDirectMessageToChat(endpoint, { isDM: true }, null)).toBe(false);
    expect(routesDirectMessageToChat({ ...endpoint, provider: "slack" }, { isDM: true }, "user-1")).toBe(false);
  });
});

describe("directMessageChatIssueInput", () => {
  it("matches the web chat identity for the assigned agent and person", () => {
    expect(directMessageChatIssueInput(endpoint, "user-1")).toEqual({
      title: "Chat",
      generateConversationTitle: true,
      assigneeAgentId: "agent-1",
      conversationAgentId: "agent-1",
      conversationUserId: "user-1",
      conversationState: "waiting",
      status: "in_review",
      createdByUserId: "user-1",
    });
  });
});

describe("directMessageChatOwnerMismatch", () => {
  it("rejects only a chat owned by someone else", () => {
    expect(directMessageChatOwnerMismatch({ conversationAgentId: null, conversationUserId: null }, null)).toBe(false);
    expect(directMessageChatOwnerMismatch({ conversationAgentId: "agent-1", conversationUserId: "user-1" }, "user-1")).toBe(false);
    expect(directMessageChatOwnerMismatch({ conversationAgentId: "agent-1", conversationUserId: "user-1" }, "user-2")).toBe(true);
    expect(directMessageChatOwnerMismatch({ conversationAgentId: "agent-1", conversationUserId: "user-1" }, null)).toBe(true);
  });
});

describe("directMessageChatControlText", () => {
  it("tells the person the chat continues", () => {
    expect(directMessageChatControlText("new")).toContain("continues your Paperclip chat");
    expect(directMessageChatControlText("close")).toContain("continues your Paperclip chat");
  });
});
