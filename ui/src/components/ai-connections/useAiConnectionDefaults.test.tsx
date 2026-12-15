// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { useAiConnectionDefaults } from "./useAiConnectionDefaults";

const list = vi.hoisted(() => vi.fn());
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list, setDefault: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let store: ConnectivityStore;
let current: ReturnType<typeof useAiConnectionDefaults>;
const reportError = vi.fn();

function Harness({ userId }: { userId: string }) {
  current = useAiConnectionDefaults("company-1", { userId, settled: true });
  // Subscribe to the fields the tests read, as a page rendering the list does.
  void [current.accounts.status, current.accounts.fetchStatus, current.accounts.error];
  return null;
}

async function render(userId: string) {
  await act(async () => root.render(<QueryClientProvider client={client}><Harness userId={userId} /></QueryClientProvider>));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(current.accounts.fetchStatus).toBe("idle");
  });
}

function listFor(currentUserId: string) {
  return { currentUserId, connections: [], pools: [], canManageConnections: true };
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  reportError.mockReset();
  list.mockReset();
  store = createConnectivityStore({ probe: async () => ({ reachable: true }), browserOnline: true });
  client = createAppQueryClient({ connectivity: store, reportError });
  client.setQueryData(queryKeys.auth.session, { user: { id: "account-a" } });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
  store.dispose();
});

it("rechecks the session instead of reporting a stale signed-in account to Sentry", async () => {
  list.mockResolvedValue(listFor("account-b"));
  await render("account-a");

  expect(current.accounts.isError).toBe(true);
  expect(current.accounts.error).toMatchObject({ message: "Your account changed. Refresh your connections.", status: 409 });
  expect(current.data).toBeUndefined();
  expect(reportError).not.toHaveBeenCalled();
  expect(client.getQueryState(queryKeys.auth.session)?.isInvalidated).toBe(true);

  // The refreshed session moves the query to the new account, which loads normally.
  await render("account-b");
  expect(current.data?.currentUserId).toBe("account-b");
  expect(reportError).not.toHaveBeenCalled();
});

it("loads the list for the signed-in account without touching the session", async () => {
  list.mockResolvedValue(listFor("account-a"));
  await render("account-a");

  expect(current.data?.currentUserId).toBe("account-a");
  expect(client.getQueryState(queryKeys.auth.session)?.isInvalidated).toBe(false);
  expect(reportError).not.toHaveBeenCalled();
});
