import { hashKey, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";
import { revokeSavedReads } from "./persisted-query-cache";
import { deleteStagedIssueFileStore } from "./staged-issue-files";

/**
 * Account data that the UI keeps in this browser: drafts, setup state, staged
 * task files, the saved page cache and anything else a page writes to Web
 * Storage. It must not outlive the account that wrote it.
 *
 * Sign-out clears it. Sign-out can also happen where this page cannot see it
 * (another tab or site, another device, an expired session), so the account
 * that owns the data is recorded too. When the server reports a different
 * account, or no account, the data is cleared before the next account can
 * read it.
 *
 * The rule fails closed: every Web Storage key is account data unless it is on
 * `DEVICE_STORAGE_KEY_PREFIXES`. A key added later is cleared unless someone
 * deliberately lists it there.
 *
 * Two owners are recorded, because the data lives in two scopes. The owner in
 * `localStorage` covers data shared by every tab. The owner in
 * `sessionStorage` covers this tab's own data, which another tab cannot reach
 * and therefore cannot clear.
 */
export const BROWSER_DATA_OWNER_KEY = "paperclip:browser-data-owner";
/** Set while the staged-file store still has to be deleted; the next load retries. */
export const STAGED_FILES_PENDING_DELETE_KEY = "paperclip:browser-data-pending-delete";
export const SIGNED_OUT_OWNER = "signed-out";

/**
 * Keys that describe this device or a sign-in in progress, not an account's
 * data. Everything else is cleared. The saved page cache is listed because it
 * has its own revocation protocol, which `revokeSavedReads` follows.
 */
export const DEVICE_STORAGE_KEY_PREFIXES: readonly string[] = [
  BROWSER_DATA_OWNER_KEY,
  STAGED_FILES_PENDING_DELETE_KEY,
  "paperclip:query-cache",
  // Kept across sign-in so an invite opened while signed out can be accepted.
  "paperclip:pending-invite-token",
  "paperclip.cloud-sign-in-attempt",
  // Build reload guard and cross-tab poll coordination.
  "paperclip:chunk-load-reload",
  "paperclip:shared-poll:",
  // Device display preferences and consent.
  "paperclip.theme",
  "paperclip.analyticsConsent",
  "paperclip.sidebar.",
  "paperclip:panel-visible",
  "paperclip.skills.folderRail.",
  "paperclip.artifacts.layout",
  "paperclip.coordinator.sidebar-width",
  "paperclip.design-proposal",
  "skillStudio.paneSizes",
  "taskChatRedesign.taskDetailPropertiesPaneWidth",
  // Developer switches.
  "paperclipSimulateOutage",
  "paperclipDebugSelection",
];

type StorageName = "localStorage" | "sessionStorage";

function storageArea(name: StorageName): Storage | null {
  try { return typeof window === "undefined" ? null : window[name]; } catch { return null; }
}

export const isAccountStorageKey = (key: string) =>
  !DEVICE_STORAGE_KEY_PREFIXES.some(prefix => key.startsWith(prefix));

/** Removes every account key from one storage area. */
function clearAccountKeys(name: StorageName) {
  const storage = storageArea(name);
  if (!storage) return;
  try {
    // Read every key first: removal can reorder native Storage enumeration.
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i))
      .filter((key): key is string => key !== null && isAccountStorageKey(key));
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage can be unavailable (private windows). Nothing was saved then.
  }
}

function read(name: StorageName, key: string): string | null {
  try { return storageArea(name)?.getItem(key) ?? null; } catch { return null; }
}

function write(name: StorageName, key: string, value: string | null) {
  try {
    const storage = storageArea(name);
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch { /* Storage unavailable. */ }
}

/** Deletes the staged-file store, and keeps a marker until the browser confirms it. */
async function deleteStagedFiles(): Promise<void> {
  write("localStorage", STAGED_FILES_PENDING_DELETE_KEY, "1");
  if (await deleteStagedIssueFileStore()) write("localStorage", STAGED_FILES_PENDING_DELETE_KEY, null);
}

/**
 * Clears the data every tab shares, keeping the saved pages of `keepUserId`.
 * Web Storage is cleared before this returns; the staged-file store is
 * deleted afterwards and retried on the next load if it does not finish.
 */
function clearSharedAccountData(keepUserId: string | null): Promise<void> {
  clearAccountKeys("localStorage");
  revokeSavedReads(keepUserId);
  return deleteStagedFiles();
}

/** Sign-out: clears the account's browser data and records that no account owns it. */
export async function clearBrowserDataForSignOut(): Promise<void> {
  clearAccountKeys("sessionStorage");
  write("sessionStorage", BROWSER_DATA_OWNER_KEY, SIGNED_OUT_OWNER);
  const deleting = clearSharedAccountData(null);
  write("localStorage", BROWSER_DATA_OWNER_KEY, SIGNED_OUT_OWNER);
  await deleting;
}

/**
 * Compares the account the server reports (`null` when signed out) with the
 * accounts that own the stored data, and clears the data whose owner differs
 * or is unknown. Data saved before any owner was recorded is adopted only by
 * a signed-in account, so an upgrade does not discard that account's drafts.
 * Each owner is written only after its data is cleared.
 */
export async function reconcileBrowserDataOwner(userId: string | null): Promise<void> {
  const next = userId ?? SIGNED_OUT_OWNER;
  const shared = read("localStorage", BROWSER_DATA_OWNER_KEY);
  const tab = read("sessionStorage", BROWSER_DATA_OWNER_KEY);
  const adopt = userId !== null && shared === null;

  if (tab !== next && !(adopt && tab === null)) clearAccountKeys("sessionStorage");
  write("sessionStorage", BROWSER_DATA_OWNER_KEY, next);

  if (shared === next || adopt) {
    write("localStorage", BROWSER_DATA_OWNER_KEY, next);
    if (read("localStorage", STAGED_FILES_PENDING_DELETE_KEY)) await deleteStagedFiles();
    return;
  }
  const deleting = clearSharedAccountData(userId);
  write("localStorage", BROWSER_DATA_OWNER_KEY, next);
  await deleting;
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
 * another tab records a different owner, this tab clears its own data at
 * once, because the other tab cannot reach it. A staged-file deletion that did
 * not finish on an earlier page is retried at start.
 */
export function startBrowserDataOwnerGuard(
  client: QueryClient,
  eventTarget: Window | null = typeof window === "undefined" ? null : window,
): () => void {
  if (read("localStorage", STAGED_FILES_PENDING_DELETE_KEY)) void deleteStagedFiles();
  const sessionHash = hashKey(queryKeys.auth.session);
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
    if (hashKey(event.query.queryKey) !== sessionHash) return;
    void reconcileBrowserDataOwner(sessionUserId(event.query.state.data));
  });
  const onStorage = (event: StorageEvent) => {
    if (event.key !== BROWSER_DATA_OWNER_KEY || event.newValue === null) return;
    if (read("sessionStorage", BROWSER_DATA_OWNER_KEY) === event.newValue) return;
    clearAccountKeys("sessionStorage");
    write("sessionStorage", BROWSER_DATA_OWNER_KEY, event.newValue);
  };
  eventTarget?.addEventListener("storage", onStorage);
  return () => {
    unsubscribe();
    eventTarget?.removeEventListener("storage", onStorage);
  };
}
