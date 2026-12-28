import { DIRECT_CHAT_LIST_LIMIT, type DirectChatSummary } from "@paperclipai/shared";

/**
 * The `before` that requests the conversations older than `page`, or null
 * when `page` is the last one. A full page ends at entry number
 * `DIRECT_CHAT_LIST_LIMIT`; entries after it share its millisecond.
 */
export function olderDirectChatsCursor(page: readonly DirectChatSummary[]): string | null {
  return page.length >= DIRECT_CHAT_LIST_LIMIT ? page[DIRECT_CHAT_LIST_LIMIT - 1]!.lastMessageAt : null;
}
