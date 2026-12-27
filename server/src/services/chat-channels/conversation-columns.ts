import { chatConversations } from "@paperclipai/db";

/**
 * Explicit projection for `chat_conversations` that omits the wide
 * `communication_guidance` column (~1.4 KB avg), which is only needed during
 * agent run preparation (`heartbeat/run-preparation.ts`).
 */
export const chatConversationColumnsWithoutGuidance = {
  id: chatConversations.id,
  companyId: chatConversations.companyId,
  endpointId: chatConversations.endpointId,
  resourceId: chatConversations.resourceId,
  issueId: chatConversations.issueId,
  externalConversationId: chatConversations.externalConversationId,
  externalThreadId: chatConversations.externalThreadId,
  sessionGeneration: chatConversations.sessionGeneration,
  externalLabel: chatConversations.externalLabel,
  providerUrl: chatConversations.providerUrl,
  isDirectMessage: chatConversations.isDirectMessage,
  state: chatConversations.state,
  lastActivityAt: chatConversations.lastActivityAt,
  createdAt: chatConversations.createdAt,
  updatedAt: chatConversations.updatedAt,
};

export type ChatConversationWithoutGuidance = Omit<
  typeof chatConversations.$inferSelect,
  "communicationGuidance"
>;
