import type { ExternalInboxActionKind, ExternalInboxSource } from "@paperclipai/shared";

/** The buttons each outside source offers in the inbox. */
export function externalInboxActions(source: ExternalInboxSource): ExternalInboxActionKind[] {
  switch (source) {
    case "gmail":
      return ["reply", "archive", "mark_read"];
    case "calendar":
      return ["accept", "tentative", "decline"];
    case "linear":
      return ["comment"];
    case "slack":
    case "agentmail":
    // Texts are read-only: archive and snooze come from the inbox row itself.
    case "sms":
      return [];
  }
}

export const EXTERNAL_ACTION_LABELS: Record<ExternalInboxActionKind, string> = {
  reply: "Reply",
  archive: "Archive",
  mark_read: "Mark read",
  accept: "Accept",
  decline: "Decline",
  tentative: "Maybe",
  comment: "Comment",
};

export const EXTERNAL_SOURCE_LABELS: Record<ExternalInboxSource, string> = {
  gmail: "Gmail",
  linear: "Linear",
  calendar: "Calendar",
  slack: "Slack",
  agentmail: "AgentMail",
  sms: "Texts",
};

/** What a fetched outside item looks like before it is stored. */
export interface ExternalInboxFetchedItem {
  externalId: string;
  threadId: string | null;
  title: string | null;
  sender: string | null;
  snippet: string | null;
  url: string | null;
  receivedAt: Date | null;
  payload: Record<string, unknown>;
}

export interface ExternalInboxFetchResult {
  items: ExternalInboxFetchedItem[];
  /** True when the fetch returned everything the query matches. */
  complete: boolean;
}
