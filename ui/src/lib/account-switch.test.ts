// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "./queryKeys";

const auth = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("@/api/auth", () => ({ authApi: auth }));
vi.mock("./staged-issue-files", () => ({
  STAGED_FILES_PENDING_DELETE_KEY: "paperclip:browser-data-pending-delete",
  deleteStagedIssueFileStore: async () => true,
}));

const { QUERY_CACHE_PREFIX, startPersistedQueryCache } = await import("./persisted-query-cache");
const { BROWSER_DATA_OWNER_KEY, startBrowserDataOwnerGuard } = await import("./account-browser-data");

const session = (id: string) => ({ session: { id: `session-${id}`, userId: id }, user: { id, name: id, email: `${id}@example.test`, image: null } });

/** One browser tab as main.tsx wires it: the saved-page cache first, then the owner guard. */
function openTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const cache = startPersistedQueryCache(client, { storage: localStorage, buildId: "build-one", eventTarget: null, debounceMs: 100_000 });
  const guard = startBrowserDataOwnerGuard(client, null);
  return { client, cache, close: () => { guard(); cache.dispose(); client.clear(); } };
}

async function signIn(client: QueryClient, userId: string) {
  await client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: async () => session(userId), staleTime: 0 });
}

function seedPages(client: QueryClient, userId: string) {
  client.setQueryData(queryKeys.companies.list(userId), { companies: [{ id: "company-one", name: "Example" }], unauthorized: false });
  client.setQueryData(queryKeys.health, { status: "ok", deploymentMode: "authenticated" });
  client.setQueryData([...queryKeys.access.currentBoardAccess, userId], { userId, companyIds: ["company-one"], isInstanceAdmin: false });
  client.setQueryData([...queryKeys.issues.detail("task-one"), "core"], { id: "task-one", companyId: "company-one", title: "Private task" });
}

const savedPagesOf = (userId: string) => Object.keys(localStorage).filter(key => key.startsWith(`${QUERY_CACHE_PREFIX}${userId}:`));

describe("account switch across tabs", () => {
  const tabs: Array<{ close: () => void }> = [];
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
  afterEach(() => { for (const tab of tabs.splice(0)) tab.close(); localStorage.clear(); sessionStorage.clear(); });

  it("stops a tab still showing the previous account from saving its pages again", async () => {
    const stale = openTab(); tabs.push(stale);
    await signIn(stale.client, "alice");
    seedPages(stale.client, "alice");
    stale.cache.flush();
    await vi.waitFor(() => expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("alice"));
    expect(savedPagesOf("alice")).not.toEqual([]);

    const current = openTab(); tabs.push(current);
    await signIn(current.client, "alice");
    // The server now reports another account in this tab.
    await signIn(current.client, "bob");
    await vi.waitFor(() => expect(localStorage.getItem(BROWSER_DATA_OWNER_KEY)).toBe("bob"));
    expect(savedPagesOf("alice")).toEqual([]);

    stale.cache.flush();
    expect(savedPagesOf("alice")).toEqual([]);
    expect(stale.client.getQueryData(queryKeys.auth.session)).toBeNull();
  });
});
