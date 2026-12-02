// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiConnectionList, AiManagedConnectionSummary } from "@paperclipai/shared";
import { SubscriptionRecovery } from "./SubscriptionRecovery";
import { aiConnectionsApi } from "@/api/ai-connections";
import { ApiError } from "@/api/api-error";
import { toolsApi } from "@/api/tools";

vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list: vi.fn() } }));
vi.mock("@/api/tools", () => ({ toolsApi: { archiveConnection: vi.fn() } }));

const account: AiManagedConnectionSummary = { id: "connection", grantId: "grant", companyId: "company", provider: "anthropic",
  method: "subscription", name: "Claude personal", ownership: "personal", ownerUserId: "user", status: "connected", isDefault: true };
let root: Root, host: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});
afterEach(async () => { await act(() => root.unmount()); client.clear(); host.remove(); });
async function render(connections: AiManagedConnectionSummary[] = [account]) {
  const data: AiConnectionList = { currentUserId: "user", canManageConnections: true, connections };
  client.setQueryData(["ai-connections", "company"], data);
  vi.mocked(aiConnectionsApi.list).mockResolvedValue(data);
  const choose = vi.fn(), provider = vi.fn();
  await act(() => root.render(<QueryClientProvider client={client}><SubscriptionRecovery companyId="company"
    provider="anthropic" disabled={false} onChoose={choose} onChangeProvider={provider} /></QueryClientProvider>));
  return { choose, provider };
}
function button(text: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === text);
  expect(found, `Missing button: ${text}`).toBeTruthy();
  return found!;
}

it("lets users select their other subscription, sign in afresh, or change providers", async () => {
  const other = { ...account, id: "other", grantId: "other-grant", name: "Claude backup", isDefault: false };
  const { choose, provider } = await render([account, other,
    { ...other, grantId: "foreign", name: "Another member", ownerUserId: "other-user" },
    { ...other, grantId: "shared", name: "Company account", ownership: "shared" },
    { ...other, grantId: "different-provider", name: "Codex account", provider: "openai" },
    { ...other, grantId: "foreign-company", companyId: "foreign-company", name: "Foreign company" },
  ]);
  await act(() => button("Use another subscription").click());
  expect(host.textContent).not.toMatch(/Another member|Company account|Codex account|Foreign company/);
  await act(() => button("Use Claude backup").click());
  expect(choose).toHaveBeenLastCalledWith(other);
  await act(() => button("Sign in to another account").click());
  expect(choose).toHaveBeenLastCalledWith(null);
  await act(() => button("Change provider").click());
  expect(provider).toHaveBeenCalledOnce();
});

it("requires confirmation and successful canonical teardown before requesting a new sign-in", async () => {
  const { choose } = await render();
  let complete!: (value: Awaited<ReturnType<typeof toolsApi.archiveConnection>>) => void;
  vi.mocked(toolsApi.archiveConnection).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  await act(() => button("Remove this connection").click());
  expect(toolsApi.archiveConnection).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Your paid subscription stays active");
  await act(() => button("Remove connection").click());
  expect(toolsApi.archiveConnection).toHaveBeenCalledExactlyOnceWith(account.id);
  expect(choose).not.toHaveBeenCalled();
  await act(async () => { complete({} as Awaited<ReturnType<typeof toolsApi.archiveConnection>>); });
  expect(choose).toHaveBeenCalledExactlyOnceWith(null);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("keeps the old account and shows deletion failures without starting another login", async () => {
  const { choose } = await render();
  vi.mocked(toolsApi.archiveConnection).mockRejectedValue(new Error("Unable to remove connection"));
  await act(() => button("Remove this connection").click());
  await act(() => button("Remove connection").click());
  expect(choose).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain("Unable to remove connection");
});

it("keeps provider switching and fresh sign-in available when account discovery fails", async () => {
  vi.mocked(aiConnectionsApi.list).mockRejectedValue(new Error("Offline"));
  const choose = vi.fn(), provider = vi.fn();
  await act(() => root.render(<QueryClientProvider client={client}><SubscriptionRecovery companyId="company"
    provider="anthropic" disabled={false} onChoose={choose} onChangeProvider={provider} /></QueryClientProvider>));
  await vi.waitFor(() => expect(host.textContent).toContain("Couldn't load saved subscriptions"));
  expect(button("Retry")).toBeTruthy();
  await act(() => button("Use another subscription").click());
  await act(() => button("Sign in to another account").click());
  await act(() => button("Change provider").click());
  expect(choose).toHaveBeenCalledWith(null);
  expect(provider).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Remove this connection");
});

it("keeps cached subscriptions available without an error alert when a refresh fails transiently", async () => {
  const other = { ...account, id: "other", grantId: "other-grant", name: "Claude backup", isDefault: false };
  const { choose } = await render([account, other]);
  vi.mocked(aiConnectionsApi.list).mockRejectedValue(new ApiError("Unavailable", 503, {}));
  await act(async () => {
    await client.refetchQueries({ queryKey: ["ai-connections", "company"] });
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(client.getQueryState(["ai-connections", "company"])?.status).toBe("error");
  expect(host.textContent).toContain("Connected subscription: Claude personal");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(() => button("Use another subscription").click());
  await act(() => button("Use Claude backup").click());
  expect(choose).toHaveBeenCalledExactlyOnceWith(other);
});


it("does not reset a later onboarding screen when a removed connection finishes after navigation", async () => {
  const { choose } = await render();
  let complete!: (value: Awaited<ReturnType<typeof toolsApi.archiveConnection>>) => void;
  vi.mocked(toolsApi.archiveConnection).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  await act(() => button("Remove this connection").click());
  await act(() => button("Remove connection").click());
  await act(() => root.render(<div>Another provider</div>));
  await act(async () => { complete({} as Awaited<ReturnType<typeof toolsApi.archiveConnection>>); });
  expect(choose).not.toHaveBeenCalled();
  expect(host.textContent).toBe("Another provider");
});
