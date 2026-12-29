// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUnreadDirectChatCount } from "./useUnreadDirectChatCount";

const state = vi.hoisted(() => ({ sharing: true, list: vi.fn() }));
vi.mock("@/hooks/useChatSharingEnabled", () => ({ useChatSharingEnabled: () => state.sharing }));
vi.mock("@/api/directChats", () => ({ directChatsApi: { list: state.list } }));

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
    state.list.mockReset();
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

  it("counts the conversations that hold something unread", async () => {
    state.list.mockResolvedValue([{ id: "a", unreadCount: 3 }, { id: "b", unreadCount: 0 }, { id: "c", unreadCount: 1 }]);
    expect(await mount()).toBe("2");
  });

  it("is zero and requests nothing while Chat sharing is off", async () => {
    state.sharing = false;
    expect(await mount()).toBe("0");
    expect(state.list).not.toHaveBeenCalled();
  });
});
