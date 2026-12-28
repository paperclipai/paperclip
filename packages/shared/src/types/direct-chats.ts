import type { ChatShare } from "./chat-shares.js";

export const DIRECT_CHAT_MAX_MESSAGE_LENGTH = 10_000;
export const DIRECT_CHAT_PAGE_SIZE = 100;
export const DIRECT_CHAT_LIST_LIMIT = 200;

/**
 * One message in a conversation between two people. It carries text, a share,
 * or both: a share's note is the message text.
 */
export interface DirectChatMessage {
  id: string;
  authorUserId: string;
  body: string | null;
  /** Set when the message delivers a share, even if the reader can no longer open it. */
  shareId: string | null;
  /** The shared content, or null when the reader can no longer open the task it came from. */
  share: ChatShare | null;
  createdAt: string;
}

/** The newest message of a conversation, as the chat list shows it. Never the shared content. */
export interface DirectChatLastMessage {
  authorUserId: string;
  body: string | null;
  /**
   * True when `body` is only the start of a longer message. A cut can split a
   * credential so that it is no longer recognized: show such text masked in
   * session replay, not as work content.
   */
  bodyCut: boolean;
  shareId: string | null;
  createdAt: string;
}

/** One row of the caller's list of conversations with people. */
export interface DirectChatSummary {
  id: string;
  companyId: string;
  /** The other person. */
  userId: string;
  lastMessageAt: string;
  lastMessage: DirectChatLastMessage | null;
  /** Messages from the other person that arrived after the caller last read the conversation. */
  unreadCount: number;
  /**
   * The unread text messages among them, for the Inbox: how many, and the
   * newest. Null when none is unread. A share has its own Inbox row.
   */
  unreadText: { count: number; latestBody: string; /** True when `latestBody` is only the start of the message; see `bodyCut`. */ latestBodyCut: boolean; latestAt: string } | null;
}

/**
 * One page of a conversation, oldest first. `chatId` is null until the first
 * message is sent. `nextBefore` is the cursor for the page of older messages,
 * or null when there are none.
 */
export interface DirectChatThread {
  chatId: string | null;
  userId: string;
  messages: DirectChatMessage[];
  nextBefore: string | null;
}
