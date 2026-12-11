// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";
import { QUERY_CACHE_ACTIVE, QUERY_CACHE_PREFIX } from "./persisted-query-cache";

const mockDeleteStagedFiles = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./staged-issue-files", () => ({ deleteStagedIssueFileStore: mockDeleteStagedFiles }));

const {
  BROWSER_DATA_OWNER_KEY,
  SIGNED_OUT_OWNER,
  clearBrowserDataForSignOut,
  reconcileBrowserDataOwner,
  startBrowserDataOwnerGuard,
} = await import("./account-browser-data");

function seedAccountData(userId: string) {
  localStorage.setItem("paperclip:issue-draft", JSON.stringify({ title: `${userId} task draft` }));
  localStorage.setItem("paperclip:issue-comment-draft:issue-1", `${userId} comment`);
  localStorage.setItem(`paperclip:inline-draft:v2:${userId}:issue-1`, `${userId} inline`);
  localStorage.setItem(`paperclip:board-send:v2:["${userId}","company-a"]`, "{}");
  sessionStorage.setItem(`paperclip:agent-chat-draft:company-a:${userId}:agent-1`, `${userId} chat`);
  localStorage.setItem(`${QUERY_CACHE_PREFIX}${userId}:root`, `${userId} saved pages`);
  localStorage.setItem(`${QUERY_CACHE_PREFIX}${userId}:company-a`, `${userId} saved tasks`);
  localStorage.setItem(QUERY_CACHE_ACTIVE, userId);
  sessionStorage.setItem(`paperclip.skill-source-draft:company-a`, `${userId} repository`);
  sessionStorage.setItem(`paperclip.agentmail-setup:company-a`, `${userId} mailbox`);
  localStorage.setItem(`paperclip.boardChat.draft.company-a`, `${userId} board chat`);
}

const draftKeys = () => [...Object.keys(localStorage), ...Object.keys(sessionStorage)]
  .filter(key => /draft|board-send/.test(key));
const savedPageKeys = () => Object.keys(localStorage).filter(key => key.startsWith(QUERY_CACHE_PREFIX) && key !== QUERY_CACHE_ACTIVE);

describe("account browser data", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockDeleteStagedFiles.mockClear();
  });
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("sign-out clears drafts, staged files and saved pages, and keeps instance settings", async () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    seedAccountData("alice");
    localStorage.setItem("paperclip:pending-invite-token", "invite");
    localStorage.setItem("paperclip:panel-visible", "true");

    await clearBrowserDataForSignOut();

    expect(draftKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([]);
    expect(mockDeleteStagedFiles).toHaveBeenCalledOnce();
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
    expect(localStorage.getItem("paperclip:pending-invite-token")).toBe("invite");
    expect(localStorage.getItem("paperclip:panel-visible")).toBe("true");
  });

  it("clears another account's data when the server reports a different account", async () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    seedAccountData("alice");
    localStorage.setItem(`${QUERY_CACHE_PREFIX}bob:root`, "bob saved pages");

    await reconcileBrowserDataOwner("bob");

    expect(draftKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([`${QUERY_CACHE_PREFIX}bob:root`]);
    expect(localStorage.getItem(QUERY_CACHE_ACTIVE)).toBeNull();
    expect(mockDeleteStagedFiles).toHaveBeenCalledOnce();
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
  });

  it("clears the data when the server reports that no account is signed in", async () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    seedAccountData("alice");

    await reconcileBrowserDataOwner(null);

    expect(draftKeys()).toEqual([]);
    expect(savedPageKeys()).toEqual([]);
    expect(mockDeleteStagedFiles).toHaveBeenCalledOnce();
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
  });

  it("keeps the data of the account that saved it", async () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    seedAccountData("alice");
    const before = draftKeys().length;

    await reconcileBrowserDataOwner("alice");

    expect(draftKeys()).toHaveLength(before);
    expect(savedPageKeys()).toHaveLength(2);
    expect(mockDeleteStagedFiles).not.toHaveBeenCalled();
  });

  it("adopts data saved before an owner was recorded", async () => {
    seedAccountData("alice");
    const before = draftKeys().length;

    await reconcileBrowserDataOwner("alice");

    expect(draftKeys()).toHaveLength(before);
    expect(mockDeleteStagedFiles).not.toHaveBeenCalled();
    expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("alice");
  });

  it("acts only on a session the server reported, not on restored or local session data", async () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    seedAccountData("alice");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stop = startBrowserDataOwnerGuard(client);
    try {
      client.setQueryData(queryKeys.auth.session, { user: { id: "bob" } });
      await Promise.resolve();
      expect(draftKeys().length).toBeGreaterThan(0);

      await client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: async () => ({ user: { id: "bob" } }), staleTime: 0 });
      await vi.waitFor(() => expect(draftKeys()).toEqual([]));
      expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    } finally {
      stop();
      client.clear();
    }
  });
  it("clears this tab's drafts when another tab already moved the shared owner", async () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    sessionStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    seedAccountData("alice");
    // Another tab signed out: the shared owner is already "signed-out", and
    // that tab cleared the shared data, but it cannot reach this tab's drafts.
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, SIGNED_OUT_OWNER);

    await reconcileBrowserDataOwner(null);

    expect(Object.keys(sessionStorage).filter(key => key !== BROWSER_DATA_OWNER_KEY)).toEqual([]);
    expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe(SIGNED_OUT_OWNER);
  });

  it("clears this tab's drafts as soon as another tab records a different owner", () => {
    localStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    sessionStorage.setItem(BROWSER_DATA_OWNER_KEY, "alice");
    sessionStorage.setItem("paperclip:agent-chat-draft:company-a:alice:agent-1", "alice chat");
    sessionStorage.setItem("paperclip:panel-visible", "true");
    const client = new QueryClient();
    const stop = startBrowserDataOwnerGuard(client, window);
    try {
      window.dispatchEvent(new StorageEvent("storage", { key: BROWSER_DATA_OWNER_KEY, newValue: "bob" }));
      expect(sessionStorage.getItem("paperclip:agent-chat-draft:company-a:alice:agent-1")).toBeNull();
      expect(sessionStorage.getItem("paperclip:panel-visible")).toBe("true");
      expect(sessionStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob");
    } finally {
      stop();
    }
  });
});
