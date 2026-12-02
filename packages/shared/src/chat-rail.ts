import { z } from "zod";

export const CHAT_RAIL_PIN_LIMIT = 3;
export const chatRailPinSchema = z.object({ issueId: z.string().uuid(), pinned: z.boolean() }).strict();
export const startChatThreadSchema = z.object({
  requestId: z.string().uuid(),
  title: z.string().trim().min(1).max(80),
}).strict();

export interface ChatRailPreferences {
  /** In order from oldest to newest pin. */
  pinnedIds: string[];
}
