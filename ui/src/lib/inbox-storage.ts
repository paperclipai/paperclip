import type { InboxDismissal } from "@paperclipai/shared";

export const DISMISSED_KEY = "paperclip:inbox:dismissed";
export const READ_ITEMS_KEY = "paperclip:inbox:read-items";
export const INBOX_LAST_TAB_KEY = "paperclip:inbox:last-tab";
export type InboxTab = "mine" | "recent" | "unread" | "blocked" | "all";

export function normalizeTimestamp(value: string | Date | null | undefined): number {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function loadDismissedInboxAlerts(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === "string" && value.startsWith("alert:")));
  } catch {
    return new Set();
  }
}

export function saveDismissedInboxAlerts(ids: Set<string>) {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...ids]));
  } catch {
    // Ignore localStorage failures.
  }
}

/** Row kinds of Chat sharing: a received share and a conversation with unread text. */
const CHAT_SHARING_KEY = /^(share|dm):/;

export function buildInboxDismissedAtByKey(dismissals: InboxDismissal[], now: number = Date.now()): Map<string, number> {
  const entries: Array<[string, number]> = [];
  for (const dismissal of dismissals) {
    // For a share or a conversation the server counts a snooze as hidden only
    // until it ends, whatever arrives meanwhile. The rows follow the same
    // rule, so the badge never counts a row the Inbox does not show.
    if (dismissal.kind === "snooze" && CHAT_SHARING_KEY.test(dismissal.itemKey)) {
      const until = dismissal.snoozedUntil ? normalizeTimestamp(dismissal.snoozedUntil) : 0;
      if (until > now) entries.push([dismissal.itemKey, Number.POSITIVE_INFINITY]);
      continue;
    }
    entries.push([dismissal.itemKey, normalizeTimestamp(dismissal.dismissedAt)]);
  }
  return new Map(entries);
}

/**
 * When the next snooze of a share or a conversation ends, or null when none
 * is running. The map above hides such a row only until then, so whoever
 * holds the map builds it again at this time.
 */
export function nextChatSharingSnoozeEnd(dismissals: InboxDismissal[], now: number = Date.now()): number | null {
  let next: number | null = null;
  for (const dismissal of dismissals) {
    if (dismissal.kind !== "snooze" || !dismissal.snoozedUntil || !CHAT_SHARING_KEY.test(dismissal.itemKey)) continue;
    const until = normalizeTimestamp(dismissal.snoozedUntil);
    if (until > now && (next === null || until < next)) next = until;
  }
  return next;
}

export function loadReadInboxItems(): Set<string> {
  try {
    const raw = localStorage.getItem(READ_ITEMS_KEY);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}

export function saveReadInboxItems(ids: Set<string>) {
  try {
    localStorage.setItem(READ_ITEMS_KEY, JSON.stringify([...ids]));
  } catch {
    // Ignore localStorage failures.
  }
}

export function loadLastInboxTab(): InboxTab {
  try {
    const raw = localStorage.getItem(INBOX_LAST_TAB_KEY);
    if (
      raw === "all"
      || raw === "unread"
      || raw === "recent"
      || raw === "mine"
      || raw === "blocked"
    ) return raw;
    if (raw === "new") return "mine";
    return "mine";
  } catch {
    return "mine";
  }
}
