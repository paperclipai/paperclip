import type { EndpointRow } from "../runtime-types.js";

type DirectMessageChatEndpoint = Pick<EndpointRow, "provider" | "routeDirectMessagesToChat" | "assignedAgentId">;

/** Whether a new Discord direct message binding opens the linked person's chat with the assigned agent. */
export function routesDirectMessageToChat(
  endpoint: DirectMessageChatEndpoint,
  thread: { isDM?: boolean },
  linkedUserId: string | null,
): linkedUserId is string {
  return endpoint.provider === "discord"
    && endpoint.routeDirectMessagesToChat === true
    && thread.isDM === true
    && linkedUserId !== null;
}

/** Issue fields that open or reuse the same chat the web Chats page shows for this person and agent. */
export function directMessageChatIssueInput(endpoint: DirectMessageChatEndpoint, userId: string) {
  return {
    title: "Chat",
    generateConversationTitle: true,
    assigneeAgentId: endpoint.assignedAgentId,
    conversationAgentId: endpoint.assignedAgentId,
    conversationUserId: userId,
    conversationState: "waiting" as const,
    status: "in_review" as const,
    createdByUserId: userId,
  };
}

/** Reply to a new or close control in a direct message bound to a Paperclip chat. */
export function directMessageChatControlText(command: "new" | "close") {
  return command === "new"
    ? "This Discord conversation was reset. Your next message continues your Paperclip chat; send /new there to start a fresh session."
    : "This Discord conversation is closed. Your next message continues your Paperclip chat.";
}

/** A bound chat may only receive messages from the person who owns it. */
export function directMessageChatOwnerMismatch(
  issue: { conversationAgentId: string | null; conversationUserId: string | null },
  linkedUserId: string | null,
) {
  return issue.conversationAgentId !== null && issue.conversationUserId !== linkedUserId;
}
