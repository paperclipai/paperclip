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
 * (another tab or site, another device, an expired session), so the account
 * that owns the data is recorded too. When the server reports a different
 * account, or no account, the data is cleared before the next account can
 * read it.
 *
 * Two owners are recorded, because the data lives in two scopes. The owner in
 * `localStorage` covers data shared by every tab (local drafts, saved pages,
 * staged files). The owner in `sessionStorage` covers this tab's own drafts,
 * which another tab cannot reach and therefore cannot clear.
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
  "paperclip.boardChat.draft.",
  "paperclip.skill-source-draft:",
  "paperclip.agentmail-setup:",
  "paperclip.agentmail-inline:",
  "paperclip.machine-sign-in-draft.",
];

type StorageName = "localStorage" | "sessionStorage";

function storageArea(name: StorageName): Storage | null {
  try { return typeof window === "undefined" ? null : window[name]; } catch { return null; }
}

function removeMatching(storage: Storage | null, matches: (key: string) => boolean) {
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

function readOwner(name: StorageName): string | null {
  try { return storageArea(name)?.getItem(BROWSER_DATA_OWNER_KEY) ?? null; } catch { return null; }
}

function writeOwner(name: StorageName, owner: string) {
  try { storageArea(name)?.setItem(BROWSER_DATA_OWNER_KEY, owner); } catch { /* Storage unavailable. */ }
}

/** Removes this tab's drafts. */
function clearTabDrafts() {
  removeMatching(storageArea("sessionStorage"), isDraftKey);
}

/**
 * Removes drafts, staged task files and the saved page cache that every tab
 * shares. `keepUserId` keeps the saved page cache of that account only.
 */
async function clearSharedAccountData(keepUserId: string | null): Promise<void> {
  const keepPrefix = keepUserId ? `${QUERY_CACHE_PREFIX}${encodeURIComponent(keepUserId)}:` : null;
  const local = storageArea("localStorage");
  removeMatching(local, key => isDraftKey(key)
    || (key.startsWith(QUERY_CACHE_PREFIX) && key !== QUERY_CACHE_ACTIVE && (!keepPrefix || !key.startsWith(keepPrefix))));
  try {
    if (local && local.getItem(QUERY_CACHE_ACTIVE) !== keepUserId) local.removeItem(QUERY_CACHE_ACTIVE);
  } catch { /* Storage unavailable. */ }
  await deleteStagedIssueFileStore();
}

/** Removes drafts, staged task files and the saved page cache from this browser. */
export async function clearAccountBrowserData(options: { keepUserId?: string | null } = {}): Promise<void> {
  clearTabDrafts();
  await clearSharedAccountData(options.keepUserId ?? null);
}

/** Sign-out: clears the account's browser data and records that no account owns it. */
export async function clearBrowserDataForSignOut(): Promise<void> {
  writeOwner("localStorage", SIGNED_OUT_OWNER);
  writeOwner("sessionStorage", SIGNED_OUT_OWNER);
  await clearAccountBrowserData();
}

/**
 * Compares the account the server reports (`null` when signed out) with the
 * accounts that own the stored data, and clears the data whose owner differs.
 * Data saved before an owner was recorded is adopted by the first account the
 * server reports, so an upgrade does not discard that account's drafts.
 */
export async function reconcileBrowserDataOwner(userId: string | null): Promise<void> {
  const next = userId ?? SIGNED_OUT_OWNER;
  const shared = readOwner("localStorage");
  // A new tab has no owner of its own. A duplicated tab copies the drafts of
  // the tab it came from, so it inherits the shared owner.
  const tab = readOwner("sessionStorage") ?? shared;
  writeOwner("sessionStorage", next);
  if (tab !== null && tab !== next) clearTabDrafts();
  if (shared === next) return;
  writeOwner("localStorage", next);
  if (shared === null && userId) return;
  await clearSharedAccountData(userId);
}

function sessionUserId(session: unknown): string | null {
  if (!session || typeof session !== "object") return null;
  const value = session as { user?: { id?: unknown } | null; session?: { userId?: unknown } | null };
  const id = value.user?.id ?? value.session?.userId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Watches the session the server reports. Restored or locally written session
 * data does not count: only a completed session read decides the owner. When
 * another tab records a different owner, this tab clears its own drafts at
 * once, because the other tab cannot reach them.
 */
export function startBrowserDataOwnerGuard(
  client: QueryClient,
  eventTarget: Window | null = typeof window === "undefined" ? null : window,
): () => void {
  const sessionHash = hashKey(queryKeys.auth.session);
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
    if (hashKey(event.query.queryKey) !== sessionHash) return;
    void reconcileBrowserDataOwner(sessionUserId(event.query.state.data));
  });
  const onStorage = (event: StorageEvent) => {
    if (event.key !== BROWSER_DATA_OWNER_KEY || event.newValue === null) return;
    const tab = readOwner("sessionStorage");
    if (tab === null || tab === event.newValue) return;
    clearTabDrafts();
    writeOwner("sessionStorage", event.newValue);
  };
  eventTarget?.addEventListener("storage", onStorage);
  return () => {
    unsubscribe();
    eventTarget?.removeEventListener("storage", onStorage);
  };
}
