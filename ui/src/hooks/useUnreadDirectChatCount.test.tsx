// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUnreadDirectChatCount } from "./useUnreadDirectChatCount";

const state = vi.hoisted(() => ({ sharing: true, unreadCount: vi.fn() }));
vi.mock("@/hooks/useChatSharingEnabled", () => ({ useChatSharingEnabled: () => state.sharing }));
vi.mock("@/api/directChats", () => ({ directChatsApi: { unreadCount: state.unreadCount } }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Count() {
  return <output>{useUnreadDirectChatCount("company-1")}</output>;
}

describe("useUnreadDirectChatCount", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = root = null;
    state.sharing = true;
    state.unreadCount.mockReset();
  });
  const mount = async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root!.render(<QueryClientProvider client={client}><Count /></QueryClientProvider>); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    return container.textContent;
  };

  it("shows the server's count of conversations that hold something unread", async () => {
    state.unreadCount.mockResolvedValue({ count: 2 });
    expect(await mount()).toBe("2");
    expect(state.unreadCount).toHaveBeenCalledWith("company-1");
  });

  it("is zero and requests nothing while Chat sharing is off", async () => {
    state.sharing = false;
    expect(await mount()).toBe("0");
    expect(state.unreadCount).not.toHaveBeenCalled();
  });
});
