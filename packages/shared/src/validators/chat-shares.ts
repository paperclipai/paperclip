import { z } from "zod";
import {
  CHAT_SHARE_ITEM_TYPES,
  CHAT_SHARE_MAX_ITEMS,
  CHAT_SHARE_MAX_NOTE_LENGTH,
  CHAT_SHARE_MAX_RECIPIENTS,
  CHAT_SHARE_RECIPIENT_TYPES,
} from "../types/chat-shares.js";

export const chatShareItemRefSchema = z.object({
  type: z.enum(CHAT_SHARE_ITEM_TYPES),
  id: z.string().uuid(),
});

export const chatShareRecipientRefSchema = z.object({
  type: z.enum(CHAT_SHARE_RECIPIENT_TYPES),
  id: z.string().trim().min(1).max(200),
});

const recipientsSchema = z.array(chatShareRecipientRefSchema).min(1).max(CHAT_SHARE_MAX_RECIPIENTS);

export const checkChatShareRecipientsSchema = z.object({
  issueId: z.string().uuid(),
  recipients: recipientsSchema,
});
export type CheckChatShareRecipientsInput = z.infer<typeof checkChatShareRecipientsSchema>;

export const listReceivedChatSharesQuerySchema = z.object({
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListReceivedChatSharesQuery = z.infer<typeof listReceivedChatSharesQuerySchema>;

export const createChatShareSchema = z.object({
  issueId: z.string().uuid(),
  items: z.array(chatShareItemRefSchema).min(1).max(CHAT_SHARE_MAX_ITEMS),
  recipients: recipientsSchema,
  note: z.string().trim().max(CHAT_SHARE_MAX_NOTE_LENGTH).nullable().optional(),
  /**
   * Names this request. A repeat with the same id from the same sender
   * returns the share the first one made, and makes no second share.
   */
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type CreateChatShareInput = z.infer<typeof createChatShareSchema>;
