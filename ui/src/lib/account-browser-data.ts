import { hashKey, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";
import { QUERY_CACHE_ACTIVE, QUERY_CACHE_PREFIX } from "./persisted-query-cache";
import { deleteStagedIssueFileStore } from "./staged-issue-files";

/**
 * Account data that the UI keeps in this browser: unsent drafts, the staged
 * files of a new task, and the saved page cache. It must not outlive the
 * account that wrote it.
 *
 * Sign-out clears it. Sign-out can also happen where this page cannot see it
 * (another site, another device, an expired session), so the account that owns
 * the data is recorded too. When the server reports a different account, or no
 * account, the data is cleared before the next account can read it.
 */
export const BROWSER_DATA_OWNER_KEY = "paperclip:browser-data-owner";
export const SIGNED_OUT_OWNER = "signed-out";

/** Storage key prefixes that hold unsent text, unsent messages or other typed input. */
export const ACCOUNT_DRAFT_KEY_PREFIXES: readonly string[] = [
  "paperclip:issue-draft",
  "paperclip:issue-comment-draft:",
  "paperclip:document-draft:",
  "paperclip:new-document-draft:",
  "paperclip:inline-draft:",
  "paperclip:revise-drafts",
  "paperclip:mcp-intent-draft:",
  "paperclip:mcp-access-draft:",
  "paperclip:task-input:",
  "paperclip:agent-chat-draft:",
  "paperclip:agent-chat-pending:",
  "paperclip:board-send:",
  "paperclip:question:",
  "paperclip:recent-searches:",
];

type KeyStorage = Pick<Storage, "length" | "key" | "removeItem">;

function storageArea(name: "localStorage" | "sessionStorage"): Storage | null {
  try { return typeof window === "undefined" ? null : window[name]; } catch { return null; }
}

function removeMatching(storage: KeyStorage | null, matches: (key: string) => boolean) {
  if (!storage) return;
  try {
    // Read every key first: removal can reorder native Storage enumeration.
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i))
      .filter((key): key is string => key !== null && matches(key));
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage can be unavailable (private windows). Nothing was saved then.
  }
}

const isDraftKey = (key: string) => ACCOUNT_DRAFT_KEY_PREFIXES.some(prefix => key.startsWith(prefix));

/**
 * Removes drafts, staged task files and the saved page cache from this browser.
 * `keepUserId` keeps the saved page cache of that account only.
 */
export async function clearAccountBrowserData(options: { keepUserId?: string | null } = {}): Promise<void> {
  const keepPrefix = options.keepUserId ? `${QUERY_CACHE_PREFIX}${encodeURIComponent(options.keepUserId)}:` : null;
  const local = storageArea("localStorage");
  removeMatching(local, key => isDraftKey(key)
    || (key.startsWith(QUERY_CACHE_PREFIX) && key !== QUERY_CACHE_ACTIVE && (!keepPrefix || !key.startsWith(keepPrefix))));
  try {
    if (local && local.getItem(QUERY_CACHE_ACTIVE) !== (options.keepUserId ?? null)) local.removeItem(QUERY_CACHE_ACTIVE);
  } catch { /* Storage unavailable. */ }
  removeMatching(storageArea("sessionStorage"), isDraftKey);
  await deleteStagedIssueFileStore();
}

function readOwner(): string | null {
  try { return storageArea("localStorage")?.getItem(BROWSER_DATA_OWNER_KEY) ?? null; } catch { return null; }
}

function writeOwner(owner: string) {
  try { storageArea("localStorage")?.setItem(BROWSER_DATA_OWNER_KEY, owner); } catch { /* Storage unavailable. */ }
}

/** Sign-out: clears the account's browser data and records that no account owns it. */
export async function clearBrowserDataForSignOut(): Promise<void> {
  writeOwner(SIGNED_OUT_OWNER);
  await clearAccountBrowserData();
}

/**
 * Compares the account the server reports (`null` when signed out) with the
 * account that owns the stored data, and clears the data when they differ.
 * Data saved before the owner was recorded is adopted by the first account the
 * server reports, so an upgrade does not discard that account's drafts.
 */
export async function reconcileBrowserDataOwner(userId: string | null): Promise<void> {
  const next = userId ?? SIGNED_OUT_OWNER;
  const previous = readOwner();
  if (previous === next) return;
  writeOwner(next);
  if (previous === null && userId) return;
  await clearAccountBrowserData({ keepUserId: userId });
}

function sessionUserId(session: unknown): string | null {
  if (!session || typeof session !== "object") return null;
  const value = session as { user?: { id?: unknown } | null; session?: { userId?: unknown } | null };
  const id = value.user?.id ?? value.session?.userId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Watches the session the server reports. Restored or locally written session
 * data does not count: only a completed session read decides the owner.
 */
export function startBrowserDataOwnerGuard(client: QueryClient): () => void {
  const sessionHash = hashKey(queryKeys.auth.session);
  return client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
    if (hashKey(event.query.queryKey) !== sessionHash) return;
    void reconcileBrowserDataOwner(sessionUserId(event.query.state.data));
  });
}
