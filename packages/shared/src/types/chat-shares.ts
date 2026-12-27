export const CHAT_SHARE_ITEM_TYPES = ["comment", "document", "work_product", "attachment"] as const;
export type ChatShareItemType = (typeof CHAT_SHARE_ITEM_TYPES)[number];

export const CHAT_SHARE_RECIPIENT_TYPES = ["user", "agent"] as const;
export type ChatShareRecipientType = (typeof CHAT_SHARE_RECIPIENT_TYPES)[number];

export const CHAT_SHARE_MAX_ITEMS = 100;
export const CHAT_SHARE_MAX_RECIPIENTS = 25;
export const CHAT_SHARE_MAX_NOTE_LENGTH = 4000;

/** A file that was attached to a shared message. Named only; the file is not copied. */
export interface ChatShareAttachmentRef {
  name: string;
  contentType: string | null;
}

/**
 * What a shared item looked like when it was shared. The server builds this
 * from the source rows, so a later edit or delete in the task does not change
 * what the recipient was sent.
 */
export interface ChatShareItemSnapshot {
  authorType: "user" | "agent" | null;
  authorUserId: string | null;
  authorAgentId: string | null;
  /** Message body (markdown) for a comment; null for other item types. */
  body: string | null;
  /** Display name for a document, work product or attachment; null for a comment. */
  title: string | null;
  /** Short type label for a non-comment item, e.g. "Markdown", "Pull request", "CSV". */
  detail: string | null;
  createdAt: string | null;
  attachments: ChatShareAttachmentRef[];
}

export interface ChatShareItem {
  id: string;
  type: ChatShareItemType;
  sourceId: string;
  position: number;
  snapshot: ChatShareItemSnapshot;
}

export interface ChatShareRecipientRef {
  type: ChatShareRecipientType;
  id: string;
}

export interface ChatShareRecipient extends ChatShareRecipientRef {
  readAt: string | null;
}

export interface ChatShare {
  id: string;
  companyId: string;
  issueId: string;
  issueIdentifier: string | null;
  issueTitle: string;
  note: string | null;
  createdByUserId: string;
  createdAt: string;
  items: ChatShareItem[];
  recipients: ChatShareRecipient[];
}

/** A share as its recipient sees it in the Inbox. */
export interface ReceivedChatShare extends ChatShare {
  readAt: string | null;
}

/** Recipients who cannot open the source task and so cannot be sent the share. */
export interface ChatShareRecipientCheck {
  blocked: ChatShareRecipientRef[];
}
