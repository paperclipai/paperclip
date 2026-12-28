import { z } from "zod";
import { DIRECT_CHAT_MAX_MESSAGE_LENGTH } from "../types/direct-chats.js";

export const sendDirectChatMessageSchema = z.object({
  body: z.string().trim().min(1).max(DIRECT_CHAT_MAX_MESSAGE_LENGTH),
  /** Repeating a request with the same id returns the message it already made. */
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type SendDirectChatMessageInput = z.infer<typeof sendDirectChatMessageSchema>;

export const listDirectChatMessagesQuerySchema = z.object({
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListDirectChatMessagesQuery = z.infer<typeof listDirectChatMessagesQuerySchema>;

export const listDirectChatsQuerySchema = z.object({
  /** The `lastMessageAt` of entry number `limit` of the previous page, for conversations that are older. */
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListDirectChatsQuery = z.infer<typeof listDirectChatsQuerySchema>;

export const markDirectChatReadSchema = z.object({
  /**
   * The time of the newest message the reader has on screen. The conversation
   * is read up to it, so a message that arrives while the request is on its
   * way stays unread. Without it the conversation is read up to now.
   */
  through: z.string().datetime().optional(),
});
export type MarkDirectChatReadInput = z.infer<typeof markDirectChatReadSchema>;
