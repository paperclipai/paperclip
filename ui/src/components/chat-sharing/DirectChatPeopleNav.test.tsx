// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectChatPeopleNav } from "./DirectChatPeopleNav";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ list: vi.fn(), directory: vi.fn() }));

vi.mock("@/api/directChats", () => ({ directChatsApi: { list: api.list } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: api.directory } }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: async () => ({ user: { id: "user-0" }, session: { userId: "user-0" } }) } }));
vi.mock("@/hooks/useChatSharingEnabled", () => ({ useChatSharingEnabled: () => true }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/chats" }),
  Link: ({ children, to, onClick }: { children: ReactNode; to: string; onClick?: () => void }) => <a href={to} onClick={onClick}>{children}</a>,
}));

const people = (count: number) => ({
  users: Array.from({ length: count }, (_unused, index) => ({
    principalId: `user-${index + 1}`,
    status: "active",
    user: { id: `user-${index + 1}`, name: `Person ${String(index + 1).padStart(2, "0")}`, email: null, image: null },
  })),
});

describe("DirectChatPeopleNav", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
    });
    for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it("mounts people in batches and closes a picker when one is opened", async () => {
    api.directory.mockResolvedValue(people(10));
    api.list.mockResolvedValue([]);
    const onNavigate = vi.fn();
    await render(<DirectChatPeopleNav companyId="company-1" batchSize={4} onNavigate={onNavigate} />);

    expect(container.querySelectorAll("a")).toHaveLength(4);
    const more = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Show 4 more"))!;
    await act(async () => more.click());
    expect(container.querySelectorAll("a")).toHaveLength(8);
    await act(async () => container.querySelector("a")!.click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("keeps the people it has and shows the failure when conversations fail to load", async () => {
    api.directory.mockResolvedValue(people(2));
    api.list.mockRejectedValue(new Error("boom"));
    await render(<DirectChatPeopleNav companyId="company-1" />);

    expect(container.querySelectorAll("a")).toHaveLength(2);
    expect(container.textContent).toContain("boom");
    expect([...container.querySelectorAll("button")].some((button) => /retry|try again/i.test(button.textContent ?? ""))).toBe(true);
  });
});
