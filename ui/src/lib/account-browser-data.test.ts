// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";
import { QUERY_CACHE_ACTIVE, QUERY_CACHE_CLEARED, QUERY_CACHE_PREFIX } from "./persisted-query-cache";

const staged = vi.hoisted(() => ({ result: true, calls: 0 }));
vi.mock("./staged-issue-files", () => ({
  STAGED_FILES_PENDING_DELETE_KEY: "paperclip:browser-data-pending-delete",
  deleteStagedIssueFileStore: async () => { staged.calls += 1; return staged.result; },
}));

const {
  BROWSER_DATA_OWNER_KEY,
  SIGNED_OUT_OWNER,
  clearBrowserDataForSignOut,
  reconcileBrowserDataOwner,
  startBrowserDataOwnerGuard,
} = await import("./account-browser-data");
const STAGED_FILES_PENDING_DELETE_KEY = "paperclip:browser-data-pending-delete";

const DEVICE_KEYS = ["paperclip:pending-invite-token", "paperclip.theme", "paperclip:panel-visible", "paperclip.cloud-sign-in-attempt"];

/** Account data under several key styles, including keys no list names. */
function seedAccountData(userId: string) {
  localStorage.setItem("paperclip:issue-draft", `${userId} task draft`);
  localStorage.setItem(`paperclip:inline-draft:v2:${userId}:issue-1`, `${userId} inline`);
  localStorage.setItem("paperclip.boardChat.draft.company-a", `${userId} board chat`);
  localStorage.setItem("paperclip-onboarding-state", `${userId} onboarding`);
  localStorage.setItem("paperclip.cloud-oauth-handoff.v1", `${userId} handoff`);
  localStorage.setItem("paperclip.muse-invitation.company.operator", `${userId} invitation`);
  localStorage.setItem("paperclip:some-future-draft", `${userId} future`);
  sessionStorage.setItem(`paperclip:agent-chat-draft:company-a:${userId}:agent-1`, `${userId} chat`);
  sessionStorage.setItem("paperclip.skill-source-draft:company-a", `${userId} repository`);
  sessionStorage.setItem("paperclip.agentmail-setup:company-a", `${userId} mailbox`);
  localStorage.setItem(`${QUERY_CACHE_PREFIX}${userId}:root`, `${userId} saved pages`);
  localStorage.setItem(`${QUERY_CACHE_PREFIX}${userId}:company-a`, `${userId} saved tasks`);
  localStorage.setItem(QUERY_CACHE_ACTIVE, userId);
}

function seedDeviceSettings() {
  localStorage.setItem("paperclip:pending-invite-token", "invite");
  localStorage.setItem("paperclip.theme", "dark");
  localStorage.setItem("paperclip:panel-visible", "true");
  sessionStorage.setItem("paperclip.cloud-sign-in-attempt", "attempt");
}

const ownKeys = (storage: Storage) => Object.keys(storage).filter(key =>
  key !== BROWSER_DATA_OWNER_KEY && key !== STAGED_FILES_PENDING_DELETE_KEY && !key.startsWith("paperclip:query-cache") && !DEVICE_KEYS.includes(key));
const accountKeys = () => [...ownKeys(localStorage), ...ownKeys(sessionStorage)];
const savedPageKeys = () => Object.keys(localStorage)
  .filter(key => key.startsWith(QUERY_CACHE_PREFIX) && key !== QUERY_CACHE_ACTIVE);

function expectDeviceSettingsKept() {
  expect(localStorage.getItem("paperclip:pending-invite-token")).toBe("invite");
  expect(localStorage.getItem("paperclip.theme")).toBe("dark");
  expect(localStorage.getItem("paperclip:panel-visible")).toBe("true");
  expect(sessionStorage.getItem("paperclip.cloud-sign-in-attempt")).toBe("attempt");
}

function setOwners(shared: string | null, tab: string | null) {
  if (shared !== null) localStorage.setItem(BROWSER_DATA_OWNER_KEY, shared);
  if (tab !== null) sessionStorage.setItem(BROWSER_DATA_OWNER_KEY, tab);
}

describe("account browser data", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    staged.result = true;
    staged.calls = 0;
  });
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("sign-out clears all account data, revokes saved pages and keeps device settings", async () => {
    setOwners("alice", "alice");
    seedAccountData("alice");
    seedDeviceSettings();

    await clearBrowserDataForSignOut();

    expect(accountKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(QUERY_CACHE_CLEARED)!).userId).toBe("alice");
    expect(staged.calls).toBe(1);
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
    expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
    expectDeviceSettingsKept();
  });

  it("clears another account's data when the server reports a different account", async () => {
    setOwners("alice", "alice");
    seedAccountData("alice");
    seedDeviceSettings();
    localStorage.setItem(`${QUERY_CACHE_PREFIX}bob:root`, "bob saved pages");

    await reconcileBrowserDataOwner("bob");

    expect(accountKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([`${QUERY_CACHE_PREFIX}bob:root`]);
    expect(localStorage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();
    expect(staged.calls).toBe(1);
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    expectDeviceSettingsKept();
  });

  it("publishes the previous owner's revocation even when its saved pages are already gone", async () => {
    setOwners("alice", "alice");
    // The saved-page cache's own session listener removed alice's records first.
    localStorage.setItem(QUERY_CACHE_ACTIVE, "alice");

    await reconcileBrowserDataOwner("bob");

    expect(JSON.parse(localStorage.getItem(QUERY_CACHE_CLEARED) ?? "null")).toMatchObject({ userId: "alice" });
    expect(localStorage.getItem("paperclip:query-cache-revision:alice")).not.toBeNull();
  });

  it("keeps a local board's operator sign-in when a fresh browser's first session check runs", async () => {
    // The sign-in redirect stores the operator token before any owner is recorded.
    window.history.replaceState(null, "", "/#paperclip-local-operator=v1.token");
    const { captureLocalOperatorToken, localOperatorToken } = await import("./local-operator");
    captureLocalOperatorToken();
    expect(localOperatorToken()).toBe("v1.token");

    await reconcileBrowserDataOwner(null);

    expect(localOperatorToken()).toBe("v1.token");
    window.history.replaceState(null, "", "/");
  });

  it("clears the data when the server reports that no account is signed in", async () => {
    setOwners("alice", "alice");
    seedAccountData("alice");

    await reconcileBrowserDataOwner(null);

    expect(accountKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([]);
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
  });

  it("keeps the data of the account that saved it", async () => {
    setOwners("alice", "alice");
    seedAccountData("alice");
    const before = accountKeys().length;

    await reconcileBrowserDataOwner("alice");

    expect(accountKeys()).toHaveLength(before);
    expect(savedPageKeys()).toHaveLength(2);
    expect(staged.calls).toBe(0);
  });

  it("clears a previous account's drafts left by an earlier build when another account signs in", async () => {
    // An earlier build recorded no owner and left alice's drafts behind on sign-out.
    seedAccountData("alice");
    localStorage.setItem("paperclip:issue-comment-draft:issue-x", "alice comment");

    await reconcileBrowserDataOwner("bob");

    expect(accountKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([]);
    expect(staged.calls).toBe(1);
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
  });

  it("clears unowned data when the server reports that no account is signed in", async () => {
    seedAccountData("alice");

    await reconcileBrowserDataOwner(null);

    expect(accountKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([]);
  });

  it("clears an unowned tab's drafts once another tab has recorded the shared owner", async () => {
    // A tab opened before this change: drafts but no owner of its own.
    sessionStorage.setItem("paperclip:agent-chat-draft:company-a:alice:agent-1", "alice chat");
    setOwners(SIGNED_OUT_OWNER, null);

    await reconcileBrowserDataOwner(null);

    expect(ownKeys(sessionStorage)).toEqual([]);
    expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
  });

  it("clears this tab's drafts when another tab already moved the shared owner", async () => {
    setOwners(SIGNED_OUT_OWNER, "alice");
    sessionStorage.setItem("paperclip:agent-chat-draft:company-a:alice:agent-1", "alice chat");

    await reconcileBrowserDataOwner(null);

    expect(ownKeys(sessionStorage)).toEqual([]);
  });

  it("records the owner after clearing, even when the staged-file deletion is unconfirmed", async () => {
    setOwners("alice", "alice");
    seedAccountData("alice");
    staged.result = false;

    await reconcileBrowserDataOwner("bob");

    expect(accountKeys()).toEqual([]);
    expect(staged.calls).toBe(1);
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
  });

  it("acts only on a session the server reported, not on restored or local session data", async () => {
    setOwners("alice", "alice");
    seedAccountData("alice");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stop = startBrowserDataOwnerGuard(client, null);
    try {
      client.setQueryData(queryKeys.auth.session, { user: { id: "bob" } });
      await Promise.resolve();
      expect(accountKeys().length).toBeGreaterThan(0);

      await client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: async () => ({ user: { id: "bob" } }), staleTime: 0 });
      await vi.waitFor(() => expect(accountKeys()).toEqual([]));
      expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    } finally {
      stop();
      client.clear();
    }
  });

  it("clears this tab's data as soon as another tab records a different owner", () => {
    setOwners("alice", "alice");
    sessionStorage.setItem("paperclip:agent-chat-draft:company-a:alice:agent-1", "alice chat");
    sessionStorage.setItem("paperclip.cloud-sign-in-attempt", "attempt");
    const stop = startBrowserDataOwnerGuard(new QueryClient(), window);
    try {
      window.dispatchEvent(new StorageEvent("storage", { key: BROWSER_DATA_OWNER_KEY, newValue: "bob" }));
      expect(sessionStorage.getItem("paperclip:agent-chat-draft:company-a:alice:agent-1")).toBeNull();
      expect(sessionStorage.getItem("paperclip.cloud-sign-in-attempt")).toBe("attempt");
      expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    } finally {
      stop();
    }
  });
});
