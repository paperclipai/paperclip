// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryKeys } from "@/lib/queryKeys";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileBottomNav } from "./MobileBottomNav";

const flags = vi.hoisted(() => ({ agentChat: false, coordinator: true }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { issuePrefix: "PAP" } }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("@/hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: flags.agentChat }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: flags.coordinator }),
}));

vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({
  useCombinedInboxTasksEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useCompanyHomePath", () => ({
  useCompanyHomePath: () => ({ path: "/dashboard" }),
}));

vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));

vi.mock("../hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 96 }),
}));

vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({
  useCoordinatorAttentionCount: () => 96,
}));

describe("MobileBottomNav", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient();
    flags.agentChat = false;
    flags.coordinator = true;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    client.clear();
    container.remove();
  });

  function renderNav() {
    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <MobileBottomNav visible />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it.each(["coordinator", "classic"])("tracks cached unread conversations on the %s Chat tab", async (workspace) => {
    flags.coordinator = workspace === "coordinator";
    flags.agentChat = !flags.coordinator;
    const key = queryKeys.agentChats.list("company-1", "viewer");
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" } });
    client.setQueryData(key, [
      { isUnreadForMe: true, unreadMessageCount: 4 },
      { isUnreadForMe: false, unreadMessageCount: 0 },
    ]);
    renderNav();

    const chat = container.querySelector('a[href$="/chats"]')!;
    const badge = () => chat.querySelector('[data-slot="mobile-nav-badge"]');
    expect(badge()?.textContent).toBe("1");
    client.setQueryData(key, Array.from({ length: 103 }, () => ({ isUnreadForMe: true })));
    await vi.waitFor(() => expect(badge()?.textContent).toBe("99+"));
    expect(chat.getAttribute("aria-label")).toBe("Chat, 103 unread conversations");
    client.setQueryData(key, []);
    await vi.waitFor(() => expect(badge()).toBeNull());
    expect(chat.getAttribute("aria-label")).toBeNull();
  });

  it("ignores unread chats for terminated or removed agents when the company agent roster is cached", () => {
    flags.coordinator = true;
    flags.agentChat = false;
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" } });
    client.setQueryData(queryKeys.agents.list("company-1"), [
      { id: "agent-active", status: "idle" },
      { id: "agent-terminated", status: "terminated" },
    ]);
    client.setQueryData(queryKeys.agentChats.list("company-1", "viewer"), [
      { conversationAgentId: "agent-active", isUnreadForMe: true },
      { conversationAgentId: "agent-terminated", isUnreadForMe: true },
      { conversationAgentId: "agent-removed", isUnreadForMe: true },
    ]);
    renderNav();

    const chat = container.querySelector('a[href$="/chats"]')!;
    const badge = chat.querySelector('[data-slot="mobile-nav-badge"]');
    expect(badge?.textContent).toBe("1");
    expect(chat.getAttribute("aria-label")).toBe("Chat, 1 unread conversation");
  });

  it("leaves fetching to the existing navigation when the chat list is missing or stale", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" } });
      renderNav();
      await client.invalidateQueries({ queryKey: queryKeys.agentChats.list("company-1", "viewer") });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(["coordinator", "classic"])("counts a large chat list with a cached agent roster in one pass in %s navigation", (workspace) => {
    flags.coordinator = workspace === "coordinator";
    flags.agentChat = !flags.coordinator;
    const size = 1_000;
    let chatReads = 0;
    let agentReads = 0;
    const agents = Array.from({ length: size }, (_, index) => ({
      id: `agent-${index}`,
      get status() {
        if (++agentReads > size) throw new Error("Roster scan exceeded one read per agent");
        return index % 4 === 0 ? "terminated" : "idle";
      },
    }));
    const chats = Array.from({ length: size }, (_, index) => ({
      conversationAgentId: `agent-${index}`,
      get isUnreadForMe() {
        if (++chatReads > size) throw new Error("Unread count exceeded one read per conversation");
        return index % 2 === 0;
      },
    }));
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" } });
    client.setQueryData(queryKeys.agents.list("company-1"), agents);
    client.setQueryData(queryKeys.agentChats.list("company-1", "viewer"), chats);

    renderNav();

    const chat = container.querySelector('a[href$="/chats"]');
    // Even indices are unread (500), and multiples of 4 are terminated (250), leaving 250 visible unread chats.
    expect(chat?.getAttribute("aria-label")).toBe("Chat, 250 unread conversations");
    expect(agentReads).toBeLessThanOrEqual(size);
    expect(chatReads).toBeLessThanOrEqual(size);
  });

  it("anchors the unread badge to the top-right edge so two-digit counts expand outward without covering the icon center", () => {
    renderNav();

    const badge = container.querySelector('[data-slot="mobile-nav-badge"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("96");
    expect(badge?.className).toContain("left-full");
    expect(badge?.className).not.toContain("-right-2");
  });

  it("renders a floating Liquid Glass capsule with a sliding active-tab indicator", async () => {
    renderNav();

    const nav = container.querySelector("nav.mobile-bottom-nav");
    const pill = container.querySelector('[data-slot="mobile-nav-pill"]');
    const indicator = container.querySelector<HTMLElement>('[data-slot="mobile-nav-indicator"]');
    const activeTab = container.querySelector('a[aria-current="page"]');
    expect(nav).not.toBeNull();
    expect(pill).not.toBeNull();
    expect(pill?.className).toContain("mobile-bottom-nav-pill");
    expect(activeTab?.className).toContain("mobile-bottom-nav-item");
    expect(activeTab?.textContent).toContain("Tasks");

    // Initial mount snaps to the active tab (index 1: Tasks) without flying in.
    expect(indicator).not.toBeNull();
    expect(indicator?.dataset.active).toBe("true");
    expect(indicator?.dataset.activeIndex).toBe("1");
    expect(indicator?.dataset.animated).toBe("false");
    expect(indicator?.style.width).toBe("25%");
    expect(indicator?.style.transform).toBe("translate3d(100%, 0, 0)");

    // Clicking another tab slides the indicator with spring animation enabled.
    const inboxTab = container.querySelector<HTMLAnchorElement>('a[href$="/decisions"]');
    expect(inboxTab).not.toBeNull();
    inboxTab!.click();

    await vi.waitFor(() => {
      expect(indicator?.dataset.activeIndex).toBe("2");
      expect(indicator?.dataset.animated).toBe("true");
    });
    expect(indicator?.style.transform).toBe("translate3d(200%, 0, 0)");
    expect(indicator?.querySelector('[data-gliding="true"]')).not.toBeNull();
  });
});
