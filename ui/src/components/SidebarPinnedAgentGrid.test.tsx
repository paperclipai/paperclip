// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SIDEBAR_SHORTCUT_HINT_DELAY_MS } from "@/hooks/useSidebarNumberShortcuts";
import { motionMilliseconds } from "@/lib/onboarding-motion-tokens";
import * as AgentChatPinModule from "./AgentChatPin";
import { SidebarNumberShortcuts } from "./SidebarNumberShortcuts";
import { agentChatPinKey } from "./AgentChatPin";
import {
  PIN_PICKER_PAGE_SIZE,
  PINNED_AGENT_GRID_PAGE_SIZE,
  SidebarPinnedAgentGrid,
  buildPinnedAgentGridItems,
  mergeReorderedAgentPinKeys,
  shouldShowPinnedAgentGridAddTile,
} from "./SidebarPinnedAgentGrid";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    isMobile: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";

function makeAgent(id: string, name: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    companyId: COMPANY_ID,
    name,
    urlKey: id,
    role: "engineer",
    title: "Engineer",
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "claude_local",
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: { canCreateAgents: false },
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date(1_000),
    updatedAt: new Date(1_000),
    ...overrides,
  };
}

const agents: Agent[] = [
  makeAgent("agent-codie", "Codie", { status: "running", title: "Staff Engineer" }),
  makeAgent("agent-mayer", "Mayer", { status: "idle", title: "Chief of Staff" }),
  makeAgent("agent-speko", "Speko", { status: "paused", title: "Designer" }),
  makeAgent("agent-nova", "Nova", { status: "idle", title: "Researcher" }),
  makeAgent("agent-retired", "Retired", { status: "terminated", title: "Former" }),
];

const chats = [
  { conversationAgentId: "agent-codie", isUnreadForMe: true, unreadMessageCount: 3 },
  { conversationAgentId: "agent-mayer", isUnreadForMe: true, unreadMessageCount: 0 },
  { conversationAgentId: "agent-speko", isUnreadForMe: false, unreadMessageCount: 0 },
] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount">[];


describe("buildPinnedAgentGridItems", () => {
  it("preserves pin order, attaches unread and status metadata, and skips terminated agents", () => {
    const pins = [
      "/apps",
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
      agentChatPinKey(COMPANY_ID, "agent-retired"),
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-speko"),
    ];
    const items = buildPinnedAgentGridItems(pins, agents, chats);
    expect(items.map((item) => item.agent.id)).toEqual(["agent-mayer", "agent-codie", "agent-speko"]);
    expect(items[0]).toMatchObject({ unreadCount: 0, isUnread: true, isRunning: false, isPinned: true });
    expect(items[1]).toMatchObject({ unreadCount: 3, isUnread: true, isRunning: true, isPinned: true });
    expect(items[2]).toMatchObject({ unreadCount: 0, isUnread: false, isPaused: true, isPinned: true });
  });

  it("does not force a primary or first active agent into the grid and only auto-surfaces unread unpinned agents newest first", () => {
    const unreadChats = [
      { conversationAgentId: "agent-nova", isUnreadForMe: true, unreadMessageCount: 2, updatedAt: new Date(9_000) },
      { conversationAgentId: "agent-speko", isUnreadForMe: true, unreadMessageCount: 0, updatedAt: new Date(5_000) },
      { conversationAgentId: "agent-retired", isUnreadForMe: true, unreadMessageCount: 4, updatedAt: new Date(12_000) },
    ] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount" | "updatedAt">[];

    // No pins, unread chats -> only Nova (9000) and Speko (5000); Mayer (Chief of Staff) and Codie are NOT forced in.
    const unreadOnly = buildPinnedAgentGridItems([], agents, unreadChats);
    expect(unreadOnly.map((item) => item.agent.id)).toEqual(["agent-nova", "agent-speko"]);
    expect(unreadOnly[0]).toMatchObject({ isPinned: false, isUnread: true, unreadCount: 2 });
    expect(unreadOnly[1]).toMatchObject({ isPinned: false, isUnread: true, unreadCount: 0 });

    // No pins, no unread chats -> empty list (no forced default agent).
    const empty = buildPinnedAgentGridItems([], agents, []);
    expect(empty).toEqual([]);
  });

  it("keeps an active unpinned agent visible after unread clears, skips terminated active agents, and drops it when navigating away", () => {
    const pins = [agentChatPinKey(COMPANY_ID, "agent-mayer")];
    const readChats = [
      { conversationAgentId: "agent-nova", isUnreadForMe: false, unreadMessageCount: 0, updatedAt: new Date(9_000) },
      { conversationAgentId: "agent-speko", isUnreadForMe: true, unreadMessageCount: 1, updatedAt: new Date(5_000) },
    ] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount" | "updatedAt">[];

    // While viewing Nova's chat after it is marked read, Nova stays in the grid in its recency position.
    const whileViewingNova = buildPinnedAgentGridItems(pins, agents, readChats, {
      activeAgentId: "agent-nova",
    });
    expect(whileViewingNova.map((item) => item.agent.id)).toEqual(["agent-mayer", "agent-nova", "agent-speko"]);
    expect(whileViewingNova[1]).toMatchObject({ isPinned: false, isUnread: false, unreadCount: 0 });

    // Navigating away removes Nova while keeping pinned Mayer and unread Speko.
    const afterLeavingNova = buildPinnedAgentGridItems(pins, agents, readChats, {
      activeAgentId: null,
    });
    expect(afterLeavingNova.map((item) => item.agent.id)).toEqual(["agent-mayer", "agent-speko"]);

    // Active agent that is already pinned is not duplicated.
    const activePinned = buildPinnedAgentGridItems(pins, agents, readChats, {
      activeAgentId: "agent-mayer",
    });
    expect(activePinned.map((item) => item.agent.id)).toEqual(["agent-mayer", "agent-speko"]);

    // Active unpinned agent with no chat history yet still surfaces; terminated agents never surface.
    const activeWithoutChat = buildPinnedAgentGridItems([], agents, [], {
      activeAgentId: "agent-codie",
    });
    expect(activeWithoutChat.map((item) => item.agent.id)).toEqual(["agent-codie"]);
    expect(activeWithoutChat[0]).toMatchObject({ isPinned: false, isUnread: false, unreadCount: 0 });

    const activeTerminated = buildPinnedAgentGridItems([], agents, [], {
      activeAgentId: "agent-retired",
    });
    expect(activeTerminated).toEqual([]);
  });
});

describe("mergeReorderedAgentPinKeys", () => {
  it("reorders only agent chat pin slots while keeping non-agent pins in place", () => {
    const allPins = [
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      "/apps",
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
      "/routines",
      agentChatPinKey(COMPANY_ID, "agent-speko"),
    ];
    const next = mergeReorderedAgentPinKeys(allPins, [
      agentChatPinKey(COMPANY_ID, "agent-speko"),
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
    ]);
    expect(next).toEqual([
      agentChatPinKey(COMPANY_ID, "agent-speko"),
      "/apps",
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      "/routines",
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
    ]);
  });
});

function openTileMenu(container: HTMLElement, agentName: string) {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="Open actions for ${agentName}"]`);
  expect(trigger, `expected kebab trigger for ${agentName}`).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    trigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
  });
  return trigger!;
}

function findMenuItemByText(text: string): HTMLElement | null {
  const items = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  return items.find((item) => item.textContent?.trim() === text) ?? null;
}

describe("SidebarPinnedAgentGrid", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders pinned agents with bottom-right unread dots, working blue glow, no numbered top-right badge, and kebab menu actions", () => {
    const onUnpin = vi.fn();
    const pins = [
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
      agentChatPinKey(COMPANY_ID, "agent-speko"),
    ];
    const items = buildPinnedAgentGridItems(pins, agents, chats);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/chats/agent-codie"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[agents[3]!]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={onUnpin}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'));
    expect(links).toHaveLength(3);
    expect(links[0]?.getAttribute("href")).toBe("/PAP/chats/agent-codie");
    expect(links[0]?.getAttribute("aria-current")).toBe("page");

    // Top-right numbered badge is removed; bottom-right dot indicates unread state.
    expect(container.querySelector(".count-badge")).toBeNull();
    const codieUnreadDot = container.querySelector('[data-slot="pinned-agent-unread"][aria-label="3 unread messages from Codie"]');
    expect(codieUnreadDot).not.toBeNull();
    expect(codieUnreadDot?.textContent).toBe("");
    expect(container.querySelector('[data-slot="pinned-agent-unread"][aria-label="Unread messages from Mayer"]')).not.toBeNull();

    // Working agent (Codie) applies a shape-hugging blue glow to the character itself
    // rather than an outline on the rectangular tile container; idle/paused agents do not.
    expect(links[0]?.getAttribute("data-working")).toBe("true");
    expect(links[0]?.className).not.toContain("pinned-agent-tile-working");
    const codieGlow = links[0]?.querySelector('[data-slot="pinned-agent-working-glow"]');
    expect(codieGlow).not.toBeNull();
    expect(codieGlow?.className).toContain("pinned-agent-working-character");
    expect(codieGlow?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
    expect(codieGlow?.querySelector('[data-slot="pinned-agent-unread"]')).toBeNull();
    expect(links[1]?.getAttribute("data-working")).toBeNull();
    expect(links[1]?.querySelector('[data-slot="pinned-agent-working-glow"]')).toBeNull();
    expect(container.querySelector('[aria-label="Codie is working"]')).toBeNull();
    expect(container.querySelector('[aria-label="Speko is paused"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="sidebar-group-label"]')).toBeNull();
    // 3 visible agents fill a complete 3-column row, so the Add tile is omitted.
    expect(container.querySelector('[data-slot="pin-agent-tile"]')).toBeNull();

    // Direct hover "x" unpin button is gone; unpinning is inside the kebab menu.
    expect(container.querySelector('button[aria-label="Unpin Mayer"]')).toBeNull();
    openTileMenu(container, "Mayer");
    const profileLink = findMenuItemByText("Agent profile");
    const settingsLink = findMenuItemByText("Agent settings");
    const unpinItem = findMenuItemByText("Unpin");
    expect(profileLink?.getAttribute("href")).toBe("/PAP/agents/agent-mayer");
    expect(settingsLink?.getAttribute("href")).toBe("/PAP/agents/agent-mayer/configuration");
    expect(unpinItem).not.toBeNull();
    act(() => {
      unpinItem!.click();
    });
    expect(onUnpin).toHaveBeenCalledWith(agentChatPinKey(COMPANY_ID, "agent-mayer"));
  });

  it("allows unpinning Chief of Staff via the kebab menu without re-injecting it and offers Pin on auto-surfaced unread tiles", () => {
    function StatefulGrid() {
      const [pins, setPins] = useState<string[]>([
        agentChatPinKey(COMPANY_ID, "agent-mayer"),
        agentChatPinKey(COMPANY_ID, "agent-codie"),
      ]);
      const unreadChats = [
        { conversationAgentId: "agent-nova", isUnreadForMe: true, unreadMessageCount: 2 },
      ] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount">[];
      const items = buildPinnedAgentGridItems(pins, agents, unreadChats);
      const itemKeys = new Set(items.map((item) => item.key));
      const available = agents.filter(
        (agent) => agent.status !== "terminated" && !itemKeys.has(agentChatPinKey(COMPANY_ID, agent.id)),
      );
      return (
        <SidebarPinnedAgentGrid
          items={items}
          availableAgents={available}
          canPin={true}
          onPin={(key) => setPins((prev) => [...prev, key])}
          onUnpin={(key) => setPins((prev) => prev.filter((entry) => entry !== key))}
          onReorder={setPins}
        />
      );
    }

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <StatefulGrid />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    // Chief of Staff (Mayer) is at slot 0 and unpins via its kebab menu.
    expect(container.querySelector('button[aria-label="Unpin Mayer"]')).toBeNull();
    openTileMenu(container, "Mayer");
    const unpinMayer = findMenuItemByText("Unpin");
    expect(unpinMayer).not.toBeNull();
    act(() => {
      unpinMayer!.click();
    });

    // Mayer is removed and NOT silently re-injected.
    const remainingIds = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'),
    ).map((el) => el.getAttribute("data-agent-id"));
    expect(remainingIds).toEqual(["agent-codie", "agent-nova"]);

    // Auto-surfaced unread tile (Nova) offers a Pin button; after pinning, Unpin appears in its kebab menu.
    const pinNova = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Nova"]');
    expect(pinNova).not.toBeNull();
    act(() => {
      pinNova!.click();
    });
    expect(container.querySelector('button[aria-label="Pin Nova"]')).toBeNull();
    openTileMenu(container, "Nova");
    expect(findMenuItemByText("Unpin")).not.toBeNull();
  });

  it("reorders pinned tiles via mouse drag with animated DragOverlay, suppresses native dragstart, and keeps + Add at the end", () => {
    vi.useFakeTimers();
    try {
      const onReorder = vi.fn();
      let currentPath = "";
      function LocationProbe() {
        currentPath = useLocation().pathname;
        return null;
      }
      const pins = [
        agentChatPinKey(COMPANY_ID, "agent-mayer"),
        agentChatPinKey(COMPANY_ID, "agent-codie"),
        agentChatPinKey(COMPANY_ID, "agent-speko"),
      ];
      const items = buildPinnedAgentGridItems(pins, agents, []);

      root = createRoot(container);
      act(() => {
        root!.render(
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <LocationProbe />
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={items}
                availableAgents={[agents[3]!]}
                canPin={true}
                onPin={vi.fn()}
                onUnpin={vi.fn()}
                onReorder={onReorder}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });

      const wrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-slot="pinned-agent-tile-wrapper"]'));
      const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'));
      const avatarImgs = Array.from(container.querySelectorAll<HTMLImageElement>('[data-slot="pinned-agent-tile"] img'));
      expect(wrappers).toHaveLength(3);

      for (const link of links) {
        expect(link.getAttribute("draggable")).toBe("false");
      }
      for (const img of avatarImgs) {
        expect(img.getAttribute("draggable")).toBe("false");
      }
      const nativeDragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
      wrappers[0]!.dispatchEvent(nativeDragEvent);
      expect(nativeDragEvent.defaultPrevented).toBe(true);

      // Mock 3-column horizontal tile layout for dnd-kit collision detection.
      wrappers.forEach((el, index) => {
        el.getBoundingClientRect = () =>
          ({
            x: index * 80,
            y: 0,
            left: index * 80,
            top: 0,
            right: index * 80 + 72,
            bottom: 72,
            width: 72,
            height: 72,
            toJSON: () => ({}),
          }) as DOMRect;
      });

      // Drag Speko (index 2) onto Mayer (index 0).
      act(() => {
        wrappers[2]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 196, clientY: 36 }));
      });
      act(() => {
        document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 180, clientY: 36 }));
      });
      // DragOverlay mounts in document.body with inertia mood tracking, and the inner tile surface dims without Motion inline opacity override.
      const overlay = document.body.querySelector<HTMLElement>('[data-slot="pinned-agent-drag-overlay"]');
      expect(overlay).not.toBeNull();
      expect(overlay?.getAttribute("data-agent-id")).toBe("agent-speko");
      expect(overlay?.getAttribute("data-inertia-mood")).toBeTruthy();
      const draggedSurface = wrappers[2]?.querySelector<HTMLElement>('[data-slot="pinned-agent-tile-surface"]');
      expect(draggedSurface?.className).toContain("opacity-25");
      expect(draggedSurface?.style.opacity).toBe("");

      act(() => {
        document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 36, clientY: 36 }));
      });
      act(() => {
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 36, clientY: 36 }));
      });

      const postDropClick = new MouseEvent("click", { bubbles: true, cancelable: true });
      act(() => {
        links[2]!.dispatchEvent(postDropClick);
      });
      expect(postDropClick.defaultPrevented).toBe(true);
      expect(currentPath).toBe("/PAP/issues");

      expect(onReorder).toHaveBeenCalledWith([
        agentChatPinKey(COMPANY_ID, "agent-speko"),
        agentChatPinKey(COMPANY_ID, "agent-mayer"),
        agentChatPinKey(COMPANY_ID, "agent-codie"),
      ]);

      const gridChildren = Array.from(wrappers[0]!.parentElement!.children);
      expect(gridChildren).toHaveLength(3);
      expect(container.querySelector('[data-slot="pin-agent-tile"]')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(120);
      });

      const normalClick = new MouseEvent("click", { bubbles: true, cancelable: true });
      act(() => {
        links[0]!.dispatchEvent(normalClick);
      });
      expect(normalClick.defaultPrevented).toBe(true);
      expect(currentPath).toBe("/PAP/chats/agent-mayer");

      act(() => {
        wrappers[1]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 116, clientY: 36 }));
      });
      act(() => {
        document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 100, clientY: 36 }));
      });
      act(() => {
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 36 }));
      });
      act(() => {
        vi.advanceTimersByTime(120);
      });

      const postTimeoutClick = new MouseEvent("click", { bubbles: true, cancelable: true });
      act(() => {
        links[1]!.dispatchEvent(postTimeoutClick);
      });
      expect(postTimeoutClick.defaultPrevented).toBe(true);
      expect(currentPath).toBe("/PAP/chats/agent-codie");
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects prefers-reduced-motion during drag overlay and drop settle", () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    const matchMediaMock = vi.fn((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: matchMediaMock,
    });

    try {
      const pins = [
        agentChatPinKey(COMPANY_ID, "agent-mayer"),
        agentChatPinKey(COMPANY_ID, "agent-codie"),
      ];
      const items = buildPinnedAgentGridItems(pins, agents, []);

      root = createRoot(container);
      act(() => {
        root!.render(
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={items}
                availableAgents={[]}
                canPin={true}
                onPin={vi.fn()}
                onUnpin={vi.fn()}
                onReorder={vi.fn()}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });

      const wrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-slot="pinned-agent-tile-wrapper"]'));
      act(() => {
        wrappers[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
      });
      act(() => {
        document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 50, clientY: 20 }));
      });

      const overlay = document.body.querySelector<HTMLElement>('[data-slot="pinned-agent-drag-overlay"]');
      expect(overlay).not.toBeNull();
      expect(overlay?.getAttribute("data-inertia-mood")).toBe("reduced");

      act(() => {
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 50, clientY: 20 }));
      });
      act(() => {
        vi.advanceTimersByTime(60);
      });
      expect(matchMediaMock).toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
      vi.useRealTimers();
    }
  });

  it("shows an empty-state pin trigger when no agents are pinned", () => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={[]}
              availableAgents={[agents[0]!, agents[1]!]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    expect(container.querySelector('[data-slot="pinned-agent-grid-empty"]')?.textContent).toContain("Pin agents to top");
  });

  it("leaves tiles without touch-none so touch swipes can scroll an overflowing grid", () => {
    const pins = [
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
    ];
    const items = buildPinnedAgentGridItems(pins, agents, chats);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[agents[3]!]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const grid = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]')!;
    expect(grid.querySelector(".touch-none")).toBeNull();
  });

  it("keeps the picker search input visible when pinning drops available choices from seven to six while a filter is active", () => {
    const initialPinned = makeAgent("agent-pinned", "Pinned Lead");
    const initialAvailable = [
      makeAgent("agent-1", "Alpha"),
      makeAgent("agent-2", "Bravo"),
      makeAgent("agent-3", "Charlie"),
      makeAgent("agent-4", "Delta"),
      makeAgent("agent-5", "Echo"),
      makeAgent("agent-6", "Foxtrot"),
      makeAgent("agent-7", "Zebra"),
    ];
    const allAgents = [initialPinned, ...initialAvailable];

    function StatefulHarness() {
      const [pins, setPins] = useState<string[]>([agentChatPinKey(COMPANY_ID, initialPinned.id)]);
      const items = buildPinnedAgentGridItems(pins, allAgents, []);
      const pinnedKeySet = new Set(pins);
      const available = allAgents.filter((agent) => !pinnedKeySet.has(agentChatPinKey(COMPANY_ID, agent.id)));
      return (
        <SidebarPinnedAgentGrid
          items={items}
          availableAgents={available}
          canPin={true}
          onPin={(key) => setPins((prev) => [...prev, key])}
          onUnpin={(key) => setPins((prev) => prev.filter((item) => item !== key))}
          onReorder={setPins}
        />
      );
    }

    function setInputValue(input: HTMLInputElement, value: string) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <StatefulHarness />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const openPicker = container.querySelector<HTMLButtonElement>('button[aria-label="Pin agent"]')!;
    act(() => {
      openPicker.click();
    });

    const searchInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Filter agents"]');
    expect(searchInput).not.toBeNull();

    act(() => {
      setInputValue(searchInput!, "zebra");
    });

    const filteredOptions = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-slot="pin-agent-option"]'));
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0]?.textContent).toContain("Zebra");

    // Pin Zebra: available choices fall from 7 to 6 while "zebra" is still active.
    act(() => {
      filteredOptions[0]!.click();
    });

    const searchAfterPin = document.body.querySelector<HTMLInputElement>('input[aria-label="Filter agents"]');
    expect(searchAfterPin).not.toBeNull();
    expect(searchAfterPin?.value).toBe("zebra");

    // Clearing the filter restores all 6 remaining choices.
    act(() => {
      setInputValue(searchAfterPin!, "");
    });

    const remainingOptions = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-slot="pin-agent-option"]'));
    expect(remainingOptions).toHaveLength(6);
    expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Filter agents"]')).toBeNull();
  });

  it("caps initial picker mounts and stays within a linear work budget for a hundreds-of-agents roster", () => {
    const totalAgents = 300;
    const pinnedCount = 8;
    const largeRoster: Agent[] = Array.from({ length: totalAgents }, (_, index) =>
      makeAgent(`agent-${String(index).padStart(3, "0")}`, `Agent ${String(index).padStart(3, "0")}`, {
        status: index === 0 ? "running" : index === 1 ? "error" : "idle",
        title: `Role ${index}`,
      }),
    );
    const largeChats = largeRoster.map((agent, index) => ({
      conversationAgentId: agent.id,
      isUnreadForMe: index < 3,
      unreadMessageCount: index === 0 ? 2 : 0,
    })) as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount">[];
    const pins = largeRoster.slice(0, pinnedCount).map((agent) => agentChatPinKey(COMPANY_ID, agent.id));

    const maxPinKeyCalls = totalAgents * 3;
    let pinKeyCalls = 0;
    const realPinKey = AgentChatPinModule.agentChatPinKey;
    vi.spyOn(AgentChatPinModule, "agentChatPinKey").mockImplementation((companyId, agentId) => {
      pinKeyCalls += 1;
      if (pinKeyCalls > maxPinKeyCalls) {
        throw new Error(`Exceeded deterministic work limit (${maxPinKeyCalls} agentChatPinKey calls)`);
      }
      return realPinKey(companyId, agentId);
    });

    const items = buildPinnedAgentGridItems(pins, largeRoster, largeChats);
    const availableAgents = largeRoster.slice(pinnedCount);
    expect(items).toHaveLength(pinnedCount);
    expect(items[1]?.hasError).toBe(true);
    expect(pinKeyCalls).toBe(totalAgents);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={availableAgents}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    expect(container.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(pinnedCount);
    // Agent 001 has both an error status and an unread message; both cues stay visible.
    expect(container.querySelector('[data-slot="pinned-agent-status"][aria-label="Agent 001 needs attention"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="pinned-agent-unread"][aria-label="Unread messages from Agent 001"]')).not.toBeNull();

    const openPicker = container.querySelector<HTMLButtonElement>('button[aria-label="Pin agent"]')!;
    act(() => {
      openPicker.click();
    });

    const initialOptions = document.body.querySelectorAll('[data-slot="pin-agent-option"]');
    expect(initialOptions).toHaveLength(PIN_PICKER_PAGE_SIZE);

    const showMoreButton = document.body.querySelector<HTMLButtonElement>('[data-slot="pin-agent-show-more"]');
    expect(showMoreButton?.textContent).toContain(`${availableAgents.length - PIN_PICKER_PAGE_SIZE} remaining`);

    act(() => {
      showMoreButton!.click();
    });

    expect(document.body.querySelectorAll('[data-slot="pin-agent-option"]')).toHaveLength(PIN_PICKER_PAGE_SIZE * 2);
    expect(pinKeyCalls).toBeLessThanOrEqual(maxPinKeyCalls);
  });

  it("caps initial grid tile mounts when many unread agents auto-surface and loads more on demand", () => {
    const totalAgents = 60;
    const largeRoster: Agent[] = Array.from({ length: totalAgents }, (_, index) =>
      makeAgent(`agent-${String(index).padStart(3, "0")}`, `Agent ${String(index).padStart(3, "0")}`),
    );
    const unreadChats = largeRoster.map((agent, index) => ({
      conversationAgentId: agent.id,
      isUnreadForMe: true,
      unreadMessageCount: 1,
      updatedAt: new Date(100_000 - index * 1000),
    })) as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount" | "updatedAt">[];

    const items = buildPinnedAgentGridItems([], largeRoster, unreadChats);
    expect(items).toHaveLength(totalAgents);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    expect(container.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(PINNED_AGENT_GRID_PAGE_SIZE);
    const gridSection = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]')!;
    expect(gridSection.querySelector(".overflow-y-auto")).toBeNull();
    const showMore = container.querySelector<HTMLButtonElement>('[data-slot="pinned-agent-grid-show-more"]');
    expect(showMore).not.toBeNull();
    expect(showMore?.textContent).toContain(`${totalAgents - PINNED_AGENT_GRID_PAGE_SIZE} remaining`);

    act(() => {
      showMore!.click();
    });

    expect(container.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(PINNED_AGENT_GRID_PAGE_SIZE * 2);
    expect(gridSection.querySelector(".overflow-y-auto")).not.toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-slot="pinned-agent-grid-show-more"]')?.textContent,
    ).toContain(`${totalAgents - PINNED_AGENT_GRID_PAGE_SIZE * 2} remaining`);
  });

  it("animates actively working agents in the sidebar grid, respects reduced motion, and settles smoothly back to idle", () => {
    vi.useFakeTimers();
    let reducedMatches = false;
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("reduced-motion") ? reducedMatches : false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    );

    const pins = [
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
    ];

    function StatusToggleGrid({ codieStatus }: { codieStatus: Agent["status"] }) {
      const currentAgents = agents.map((agent) =>
        agent.id === "agent-codie" ? { ...agent, status: codieStatus } : agent,
      );
      const items = buildPinnedAgentGridItems(pins, currentAgents, chats);
      return (
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>
      );
    }

    try {
      root = createRoot(container);
      act(() => {
        root!.render(<StatusToggleGrid codieStatus="running" />);
      });

      const codieTile = container.querySelector('[data-agent-id="agent-codie"]')!;
      const mayerTile = container.querySelector('[data-agent-id="agent-mayer"]')!;
      const animatedWrapper = codieTile.querySelector('[data-working-animated="true"]')!;
      expect(animatedWrapper).not.toBeNull();
      expect(mayerTile.querySelector('[data-working-animated="true"]')).toBeNull();
      const characterRootBeforeIdle = animatedWrapper.querySelector('[data-facing="right"]');
      expect(characterRootBeforeIdle).not.toBeNull();
      expect(codieTile.querySelector('[data-slot="pinned-agent-working-glow"]')).not.toBeNull();

      act(() => {
        root!.render(<StatusToggleGrid codieStatus="idle" />);
      });
      const animatedWrapperWhileSettling = codieTile.querySelector('[data-working-animated="true"]')!;
      expect(animatedWrapperWhileSettling).not.toBeNull();
      expect(animatedWrapperWhileSettling.querySelector('[data-facing="right"]')).toBe(characterRootBeforeIdle);
      expect(codieTile.querySelector('[data-slot="pinned-agent-working-glow"]')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(codieTile.querySelector('[data-working-animated="true"]')).toBeNull();

      reducedMatches = true;
      act(() => {
        root!.unmount();
      });
      root = createRoot(container);
      act(() => {
        root!.render(<StatusToggleGrid codieStatus="running" />);
      });
      const reducedCodieTile = container.querySelector('[data-agent-id="agent-codie"]')!;
      expect(reducedCodieTile.querySelector('[data-working-animated="true"]')).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("keeps an active unpinned agent visible with a Pin button after unread clears, fades it out when navigating away, and allows pinning it permanently", () => {
    function Harness({
      initialPath,
      initialUnread,
    }: {
      initialPath: string;
      initialUnread: boolean;
    }) {
      const [pins, setPins] = useState<string[]>([agentChatPinKey(COMPANY_ID, "agent-mayer")]);
      const [activeAgentId, setActiveAgentId] = useState<string | null>(
        initialPath.endsWith("/agent-nova") ? "agent-nova" : null,
      );
      const [novaUnread, setNovaUnread] = useState(initialUnread);
      const currentChats = [
        {
          conversationAgentId: "agent-nova",
          isUnreadForMe: novaUnread,
          unreadMessageCount: novaUnread ? 1 : 0,
          updatedAt: new Date(9_000),
        },
      ] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount" | "updatedAt">[];
      const items = buildPinnedAgentGridItems(pins, agents, currentChats, { activeAgentId });
      const itemKeys = new Set(items.map((item) => item.key));
      const available = agents.filter(
        (agent) => agent.status !== "terminated" && !itemKeys.has(agentChatPinKey(COMPANY_ID, agent.id)),
      );
      return (
        <div>
          <SidebarPinnedAgentGrid
            items={items}
            availableAgents={available}
            canPin={true}
            onPin={(key) => setPins((prev) => (prev.includes(key) ? prev : [...prev, key]))}
            onUnpin={(key) => setPins((prev) => prev.filter((entry) => entry !== key))}
            onReorder={setPins}
          />
          <button
            type="button"
            data-testid="open-nova"
            onClick={() => {
              setActiveAgentId("agent-nova");
              setNovaUnread(false);
            }}
          >
            Open Nova
          </button>
          <button
            type="button"
            data-testid="leave-nova"
            onClick={() => setActiveAgentId(null)}
          >
            Leave Nova
          </button>
        </div>
      );
    }

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/chats/agent-nova"]}>
          <TooltipProvider>
            <Harness initialPath="/PAP/chats/agent-nova" initialUnread={true} />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    // Opening Nova's chat marks it read, but Nova stays visible and active with a Pin button (not Unpin).
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="open-nova"]')!.click();
    });

    const activeTiles = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]'),
    );
    expect(activeTiles.map((el) => el.getAttribute("data-agent-id"))).toEqual(["agent-mayer", "agent-nova"]);
    expect(activeTiles[1]?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector('button[aria-label="Pin Nova"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Unpin Nova"]')).toBeNull();

    // Navigating away removes Nova from live tiles and marks its wrapper as exiting for fade-out.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="leave-nova"]')!.click();
    });
    expect(
      Array.from(container.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]')).map((el) =>
        el.getAttribute("data-agent-id"),
      ),
    ).toEqual(["agent-mayer"]);
    const exitingWrapper = container.querySelector<HTMLElement>(
      '[data-slot="pinned-agent-tile-wrapper"][data-agent-id="agent-nova"][data-exiting="true"]',
    );
    expect(exitingWrapper).not.toBeNull();
    expect(exitingWrapper?.getAttribute("aria-hidden")).toBe("true");
    // + Add tile stays mounted in the grid so layout reflow animates it smoothly.
    expect(container.querySelector('[data-slot="pin-agent-tile"]')).not.toBeNull();

    // Returning to Nova and clicking Pin converts it to a permanent pinned tile that stays after leaving.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="open-nova"]')!.click();
    });
    const pinNova = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Nova"]');
    expect(pinNova).not.toBeNull();
    act(() => {
      pinNova!.click();
    });
    expect(container.querySelector('button[aria-label="Pin Nova"]')).toBeNull();
    openTileMenu(container, "Nova");
    expect(findMenuItemByText("Unpin")).not.toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="leave-nova"]')!.click();
    });
    expect(
      Array.from(container.querySelectorAll<HTMLAnchorElement>('[data-slot="pinned-agent-tile"]')).map((el) =>
        el.getAttribute("data-agent-id"),
      ),
    ).toEqual(["agent-mayer", "agent-nova"]);
  });

  it("switches immediately to empty state when the last unpinned item leaves under prefers-reduced-motion", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const novaItems = buildPinnedAgentGridItems([], agents, [], { activeAgentId: "agent-nova" });
      root = createRoot(container);
      act(() => {
        root!.render(
          <MemoryRouter initialEntries={["/PAP/chats/agent-nova"]}>
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={novaItems}
                availableAgents={[agents[0]!]}
                canPin={true}
                onPin={vi.fn()}
                onUnpin={vi.fn()}
                onReorder={vi.fn()}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });
      expect(container.querySelector('[data-slot="pinned-agent-grid"]')).not.toBeNull();

      act(() => {
        root!.render(
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={[]}
                availableAgents={[agents[0]!]}
                canPin={true}
                onPin={vi.fn()}
                onUnpin={vi.fn()}
                onReorder={vi.fn()}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });
      expect(container.querySelector('[data-slot="pinned-agent-grid"]')).toBeNull();
      expect(container.querySelector('[data-slot="pinned-agent-grid-empty"]')).not.toBeNull();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("animates the + Add tile out when no available agents remain and back in when an agent becomes available", () => {
    const items = buildPinnedAgentGridItems(
      [agentChatPinKey(COMPANY_ID, "agent-mayer")],
      agents,
      [],
    );
    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[agents[1]!]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const addTile = container.querySelector<HTMLElement>('[data-slot="pin-agent-tile"]');
    expect(addTile).not.toBeNull();
    expect(addTile?.getAttribute("data-exiting")).toBeNull();

    // When all agents are pinned (availableAgents becomes empty), + Add fades out via AnimatePresence.
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const exitingAddTile = container.querySelector<HTMLElement>('[data-slot="pin-agent-tile"][data-exiting="true"]');
    expect(exitingAddTile).not.toBeNull();
    expect(exitingAddTile?.getAttribute("aria-hidden")).toBe("true");
  });

  it("shows the Add tile only in spot 2 or 3 (never on an empty row for 3n visible agents)", () => {
    expect(shouldShowPinnedAgentGridAddTile(0, true, 2)).toBe(false);
    expect(shouldShowPinnedAgentGridAddTile(1, true, 2)).toBe(true);
    expect(shouldShowPinnedAgentGridAddTile(2, true, 2)).toBe(true);
    expect(shouldShowPinnedAgentGridAddTile(3, true, 2)).toBe(false);
    expect(shouldShowPinnedAgentGridAddTile(4, true, 2)).toBe(true);
    expect(shouldShowPinnedAgentGridAddTile(5, true, 2)).toBe(true);
    expect(shouldShowPinnedAgentGridAddTile(6, true, 2)).toBe(false);
    expect(shouldShowPinnedAgentGridAddTile(9, true, 2)).toBe(false);
    expect(shouldShowPinnedAgentGridAddTile(10, false, 2)).toBe(false);
    expect(shouldShowPinnedAgentGridAddTile(8, true, 2)).toBe(true);
    expect(shouldShowPinnedAgentGridAddTile(2, false, 2)).toBe(false);
    expect(shouldShowPinnedAgentGridAddTile(2, true, 0)).toBe(false);

    const roster = Array.from({ length: 10 }, (_, index) =>
      makeAgent(`agent-${index}`, `Agent ${index}`),
    );
    const available = [makeAgent("agent-extra", "Extra")];

    root = createRoot(container);
    for (const count of [1, 2, 3, 4, 5, 6, 9]) {
      const subset = roster.slice(0, count);
      const pins = subset.map((agent) => agentChatPinKey(COMPANY_ID, agent.id));
      const items = buildPinnedAgentGridItems(pins, subset, []);

      act(() => {
        root!.render(
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={items}
                availableAgents={available}
                canPin={true}
                onPin={vi.fn()}
                onUnpin={vi.fn()}
                onReorder={vi.fn()}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });

      const activeAddTile = container.querySelector<HTMLElement>('[data-slot="pin-agent-tile"]:not([data-exiting="true"])');
      if (count % 3 === 0) {
        expect(activeAddTile, `expected no Add tile for ${count} visible agents`).toBeNull();
      } else {
        expect(activeAddTile, `expected Add tile for ${count} visible agents`).not.toBeNull();
      }
    }
  });

  it("renders the Add tile with a dashed cliptoon silhouette and hover-only/focus-visible reveal", () => {
    const pins = [
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
    ];
    const items = buildPinnedAgentGridItems(pins, agents, []);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[agents[3]!]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const section = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]')!;
    expect(section.className).toContain("group/agent-grid");

    const addButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pin agent"]')!;
    expect(addButton).not.toBeNull();
    expect(addButton.className).toContain("opacity-0");
    expect(addButton.className).toContain("group-hover/agent-grid:opacity-100");
    expect(addButton.className).toContain("focus-visible:opacity-100");
    expect(addButton.className).toContain("data-[state=open]:opacity-100");
    expect(addButton.className).toContain("pointer-coarse:opacity-100");

    const silhouette = addButton.querySelector<HTMLElement>('[data-slot="pin-agent-tile-silhouette"]')!;
    expect(silhouette).not.toBeNull();
    expect(silhouette.className).not.toContain("rounded-xl");
    expect(silhouette.className).not.toContain("border-dashed");

    const svg = silhouette.querySelector("svg");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 48 48");
    const path = svg?.querySelector("path");
    expect(path?.getAttribute("d")).toBeTruthy();
    expect(path?.getAttribute("stroke-dasharray")).toBeTruthy();
  });

  it("keeps the picker open with its search filter when pinning fills a 3-column row (2 -> 3), then removes Add on close", () => {
    const roster = [
      makeAgent("agent-1", "Alpha"),
      makeAgent("agent-2", "Bravo"),
      makeAgent("agent-3", "Charlie"),
      makeAgent("agent-4", "Delta"),
      makeAgent("agent-5", "Echo"),
      makeAgent("agent-6", "Foxtrot"),
      makeAgent("agent-7", "Golf"),
      makeAgent("agent-8", "Hotel"),
      makeAgent("agent-9", "Charlie Two"),
    ];

    function StatefulPickerHarness() {
      const [pins, setPins] = useState<string[]>([
        agentChatPinKey(COMPANY_ID, "agent-1"),
        agentChatPinKey(COMPANY_ID, "agent-2"),
      ]);
      const items = buildPinnedAgentGridItems(pins, roster, []);
      const pinnedSet = new Set(pins);
      const available = roster.filter((agent) => !pinnedSet.has(agentChatPinKey(COMPANY_ID, agent.id)));
      return (
        <SidebarPinnedAgentGrid
          items={items}
          availableAgents={available}
          canPin={true}
          onPin={(key) => setPins((prev) => [...prev, key])}
          onUnpin={(key) => setPins((prev) => prev.filter((entry) => entry !== key))}
          onReorder={setPins}
        />
      );
    }

    function setInputValue(input: HTMLInputElement, value: string) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <StatefulPickerHarness />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const addButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pin agent"]')!;
    act(() => {
      addButton.click();
    });

    const searchInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Filter agents"]')!;
    expect(searchInput).not.toBeNull();
    act(() => {
      setInputValue(searchInput, "charlie");
    });

    const matchesBefore = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-slot="pin-agent-option"]'));
    expect(matchesBefore).toHaveLength(2);

    // Pin Charlie: visible count moves from 2 to 3 (a full 3-column row).
    act(() => {
      matchesBefore[0]!.click();
    });

    expect(container.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(3);
    // Picker remains open and keeps the active search query so the user can continue pinning.
    const searchAfter = document.body.querySelector<HTMLInputElement>('input[aria-label="Filter agents"]');
    expect(searchAfter).not.toBeNull();
    expect(searchAfter?.value).toBe("charlie");
    expect(document.body.querySelectorAll('[data-slot="pin-agent-option"]')).toHaveLength(1);

    // Closing the picker removes the Add tile since the 3-column row is now full.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Pin agent"]')!.click();
    });
    expect(document.body.querySelector('input[aria-label="Filter agents"]')).toBeNull();
    expect(container.querySelector('[data-slot="pin-agent-tile"]:not([data-exiting="true"])')).toBeNull();
  });

  it("does not render a redundant tooltip on hover or focus while preserving visible label, keyboard focus, and kebab menu", () => {
    const pins = [
      agentChatPinKey(COMPANY_ID, "agent-codie"),
      agentChatPinKey(COMPANY_ID, "agent-mayer"),
    ];
    const items = buildPinnedAgentGridItems(pins, agents, chats);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/chats/agent-codie"]}>
          <TooltipProvider delayDuration={0}>
            <SidebarPinnedAgentGrid
              items={items}
              availableAgents={[agents[2]!]}
              canPin={true}
              onPin={vi.fn()}
              onUnpin={vi.fn()}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    const codieTile = container.querySelector<HTMLAnchorElement>('[data-slot="pinned-agent-tile"][data-agent-id="agent-codie"]');
    expect(codieTile).not.toBeNull();
    expect(codieTile?.textContent).toContain("Codie");
    expect(codieTile?.getAttribute("title")).toBeNull();
    expect(codieTile?.getAttribute("data-state")).toBeNull();

    act(() => {
      codieTile!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      codieTile!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      codieTile!.focus();
    });

    expect(document.activeElement).toBe(codieTile);
    expect(document.body.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    // Hover/focus kebab menu remains accessible and functional.
    openTileMenu(container, "Codie");
    expect(findMenuItemByText("Agent profile")?.getAttribute("href")).toBe("/PAP/agents/agent-codie");
    expect(findMenuItemByText("Agent settings")?.getAttribute("href")).toBe("/PAP/agents/agent-codie/configuration");
    expect(findMenuItemByText("Unpin")).not.toBeNull();
  });

  it("hides permanent kebab and pin overlays on touch/mobile, supports long-press action menu without navigating, and reveals controls in edit mode", () => {
    vi.useFakeTimers();
    try {
      const onUnpin = vi.fn();
      const pins = [agentChatPinKey(COMPANY_ID, "agent-codie")];
      const unreadChats = [
        { conversationAgentId: "agent-nova", isUnreadForMe: true, unreadMessageCount: 1 },
      ] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount">[];
      const items = buildPinnedAgentGridItems(pins, agents, unreadChats);

      function LocationTracker() {
        const location = useLocation();
        return <output data-testid="grid-location">{location.pathname}</output>;
      }

      function Harness({ editMode }: { editMode: boolean }) {
        return (
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={items}
                availableAgents={[agents[1]!]}
                canPin={true}
                touchMode={true}
                editMode={editMode}
                onPin={vi.fn()}
                onUnpin={onUnpin}
                onReorder={vi.fn()}
              />
              <LocationTracker />
            </TooltipProvider>
          </MemoryRouter>
        );
      }

      root = createRoot(container);
      act(() => {
        root!.render(<Harness editMode={false} />);
      });

      const codieTile = container.querySelector<HTMLAnchorElement>('[data-slot="pinned-agent-tile"][data-agent-id="agent-codie"]')!;
      const codieMenuTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open actions for Codie"]')!;
      expect(codieTile.className).toContain("touch-no-callout");
      expect(codieMenuTrigger.className).not.toContain("pointer-coarse:opacity-100");
      expect(codieMenuTrigger.className).toContain("opacity-0");
      expect(codieMenuTrigger.className).toContain("pointer-events-none");
      // Ephemeral Pin overlay pill is hidden outside edit mode on touch.
      expect(container.querySelector('button[aria-label="Pin Nova"]')).toBeNull();

      const createTouchPointerEvent = (type: string, pointerId: number, clientX: number, clientY: number) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
        Object.defineProperties(event, {
          pointerType: { value: "touch", configurable: true },
          pointerId: { value: pointerId, configurable: true },
          isPrimary: { value: true, configurable: true },
        });
        return event;
      };

      // Moving finger past tolerance cancels long-press (prevents triggering during scroll).
      act(() => {
        codieTile.dispatchEvent(createTouchPointerEvent("pointerdown", 1, 10, 10));
        codieTile.dispatchEvent(createTouchPointerEvent("pointermove", 1, 10, 40));
        vi.advanceTimersByTime(500);
        codieTile.dispatchEvent(createTouchPointerEvent("pointerup", 1, 10, 40));
      });
      expect(findMenuItemByText("Agent settings")).toBeNull();

      // Long-pressing past 850ms (holding after menu opens) still suppresses release click navigation.
      act(() => {
        codieTile.dispatchEvent(createTouchPointerEvent("pointerdown", 2, 20, 20));
        vi.advanceTimersByTime(1000);
        codieTile.dispatchEvent(createTouchPointerEvent("pointerup", 2, 20, 20));
        codieTile.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[data-testid="grid-location"]')?.textContent).toBe("/PAP/issues");
      expect(findMenuItemByText("Agent profile")?.getAttribute("href")).toBe("/PAP/agents/agent-codie");
      expect(findMenuItemByText("Agent settings")?.getAttribute("href")).toBe("/PAP/agents/agent-codie/configuration");
      expect(findMenuItemByText("Unpin")).not.toBeNull();

      // Normal tap navigates straight to the agent chat.
      act(() => {
        vi.advanceTimersByTime(500);
        codieTile.click();
      });
      expect(container.querySelector('[data-testid="grid-location"]')?.textContent).toBe("/PAP/chats/agent-codie");

      // In edit mode, kebab trigger and ephemeral Pin pill become visible and interactive.
      act(() => {
        root!.render(<Harness editMode={true} />);
      });
      const editMenuTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open actions for Codie"]')!;
      expect(editMenuTrigger.className).toContain("opacity-100");
      expect(editMenuTrigger.className).toContain("pointer-events-auto");
      const editPinNova = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Nova"]');
      expect(editPinNova).not.toBeNull();
      expect(editPinNova?.className).toContain("opacity-100");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders without any internal vertical scroll container or max-height clipping across 7, 8, and 9 pinned agents", () => {
    const roster = Array.from({ length: 10 }, (_, index) =>
      makeAgent(`agent-${index}`, `Agent ${index}`),
    );
    const available = [makeAgent("agent-extra", "Extra")];

    root = createRoot(container);
    for (const count of [7, 8, 9]) {
      const subset = roster.slice(0, count);
      const pins = subset.map((agent) => agentChatPinKey(COMPANY_ID, agent.id));
      const items = buildPinnedAgentGridItems(pins, subset, []);

      act(() => {
        root!.render(
          <MemoryRouter initialEntries={["/PAP/issues"]}>
            <TooltipProvider>
              <SidebarPinnedAgentGrid
                items={items}
                availableAgents={available}
                canPin={true}
                onPin={vi.fn()}
                onUnpin={vi.fn()}
                onReorder={vi.fn()}
              />
            </TooltipProvider>
          </MemoryRouter>,
        );
      });

      const section = container.querySelector<HTMLElement>('[data-slot="pinned-agent-grid"]')!;
      expect(section).not.toBeNull();
      expect(section.querySelector(".max-h-60")).toBeNull();
      expect(section.querySelector(".overflow-y-auto")).toBeNull();
      expect(section.querySelector(".scrollbar-while-scrolling")).toBeNull();
      expect(section.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(count);
    }
  });

  it("enforces the 9-agent pin cap in buildPinnedAgentGridItems, hides + Add at 9 pinned agents even with unread tiles, and disables pinning a 10th agent", () => {
    const roster = Array.from({ length: 12 }, (_, index) =>
      makeAgent(`agent-${index}`, `Agent ${index}`),
    );
    const elevenPins = roster.slice(0, 11).map((agent) => agentChatPinKey(COMPANY_ID, agent.id));

    // buildPinnedAgentGridItems caps explicitly pinned agents at 9.
    const cappedItems = buildPinnedAgentGridItems(elevenPins, roster, []);
    expect(cappedItems.filter((item) => item.isPinned)).toHaveLength(9);
    expect(cappedItems.map((item) => item.agent.id)).toEqual(
      roster.slice(0, 9).map((agent) => agent.id),
    );

    // 9 pinned agents + 1 unread unpinned agent = 10 visible items (10 % 3 !== 0),
    // yet + Add must stay hidden and pinning the unread 10th agent must be blocked.
    const ninePins = roster.slice(0, 9).map((agent) => agentChatPinKey(COMPANY_ID, agent.id));
    const unreadChats = [
      { conversationAgentId: "agent-9", isUnreadForMe: true, unreadMessageCount: 1, updatedAt: new Date(9_000) },
    ] as unknown as Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount" | "updatedAt">[];
    const itemsAtLimitWithUnread = buildPinnedAgentGridItems(ninePins, roster, unreadChats);
    expect(itemsAtLimitWithUnread).toHaveLength(10);

    const onPin = vi.fn();
    const onUnpin = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <SidebarPinnedAgentGrid
              items={itemsAtLimitWithUnread}
              availableAgents={[roster[10]!, roster[11]!]}
              canPin={true}
              onPin={onPin}
              onUnpin={onUnpin}
              onReorder={vi.fn()}
            />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });

    // Initially capped at 9 visible tiles so unread overflow does not crowd desktop navigation.
    expect(container.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(9);
    const showMoreBtn = container.querySelector<HTMLButtonElement>('[data-slot="pinned-agent-grid-show-more"]');
    expect(showMoreBtn?.textContent).toContain("1 remaining");
    act(() => {
      showMoreBtn!.click();
    });
    expect(container.querySelectorAll('[data-slot="pinned-agent-tile"]')).toHaveLength(10);

    // + Add is hidden at 9 pinned agents even though visible items = 10.
    expect(container.querySelector('[data-slot="pin-agent-tile"]:not([data-exiting="true"])')).toBeNull();
    // Hover quick-pin button on the unread unpinned 10th agent is hidden at limit.
    expect(container.querySelector('button[aria-label="Pin Agent 9"]')).toBeNull();
    // Kebab menu Pin option on the unread unpinned 10th agent is disabled.
    openTileMenu(container, "Agent 9");
    const disabledPinItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((el) => el.textContent?.includes("Pin"));
    expect(disabledPinItem).not.toBeNull();
    expect(disabledPinItem?.getAttribute("aria-disabled")).toBe("true");
    act(() => {
      disabledPinItem?.click();
    });
    expect(onPin).not.toHaveBeenCalled();

    // Unpinning one of the 9 pinned agents still works.
    openTileMenu(container, "Agent 0");
    const unpinItem = findMenuItemByText("Unpin");
    expect(unpinItem).not.toBeNull();
    act(() => {
      unpinItem!.click();
    });
    expect(onUnpin).toHaveBeenCalledWith(agentChatPinKey(COMPANY_ID, "agent-0"));
  });
});

describe("SidebarPinnedAgentGrid Cmd+number shortcuts", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
  const originalTouchPoints = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
  let container: HTMLDivElement;
  let root: Root;
  let pathname = "";
  let setPins: (pins: string[]) => void = () => {};

  const pin = (id: string) => agentChatPinKey(COMPANY_ID, id);

  function setPlatform(value: string) {
    Object.defineProperty(navigator, "platform", { value, configurable: true });
  }

  function setIPad({ homeScreenApp = false } = {}) {
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
    Object.defineProperty(navigator, "standalone", { value: homeScreenApp, configurable: true });
  }

  function Harness({ initialPins, roster }: { initialPins: string[]; roster: Agent[] }) {
    const [pins, updatePins] = useState(initialPins);
    setPins = updatePins;
    pathname = useLocation().pathname;
    const items = buildPinnedAgentGridItems(pins, roster, []);
    return (
      <SidebarNumberShortcuts keys={items.map((item) => item.key)}>
        <SidebarPinnedAgentGrid
          items={items}
          availableAgents={[agents[3]!]}
          canPin={true}
          onPin={vi.fn()}
          onUnpin={vi.fn()}
          onReorder={vi.fn()}
        />
        <textarea aria-label="Message" onKeyDown={(event) => event.stopPropagation()} />
      </SidebarNumberShortcuts>
    );
  }

  function mount(ids: string[], roster: Agent[] = agents) {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/PAP/issues"]}>
          <TooltipProvider>
            <Harness initialPins={ids.map(pin)} roster={roster} />
          </TooltipProvider>
        </MemoryRouter>,
      );
    });
  }

  function key(type: "keydown" | "keyup", init: KeyboardEventInit, target: EventTarget = document.body) {
    const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  const pressNumber = (n: number, init: KeyboardEventInit = {}, target?: EventTarget) =>
    key("keydown", { key: String(n), code: `Digit${n}`, metaKey: true, ...init }, target);

  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  function holdCommand() {
    key("keydown", { key: "Meta", metaKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS);
  }

  /** Agent ID to number, read from what is on screen. */
  function hints() {
    return Array.from(container.querySelectorAll<HTMLElement>('[data-slot="sidebar-shortcut-hint"]')).map(
      (hint) => [
        hint.closest<HTMLElement>('[data-slot="pinned-agent-tile-wrapper"]')?.dataset.agentId,
        hint.textContent,
      ],
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    setPlatform("MacIntel");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
    else Reflect.deleteProperty(navigator, "platform");
    if (originalTouchPoints) Object.defineProperty(navigator, "maxTouchPoints", originalTouchPoints);
    else Reflect.deleteProperty(navigator, "maxTouchPoints");
    Reflect.deleteProperty(navigator, "standalone");
  });

  it("opens the agent at that position at once, also from a text field that stops key events", () => {
    mount(["agent-codie", "agent-mayer", "agent-speko"]);

    expect(pressNumber(2).defaultPrevented).toBe(true);
    expect(pathname).toBe("/PAP/chats/agent-mayer");

    pressNumber(3, {}, container.querySelector("textarea")!);
    expect(pathname).toBe("/PAP/chats/agent-speko");

    // AZERTY: the unshifted "1" key types "&".
    pressNumber(1, { key: "&" });
    expect(pathname).toBe("/PAP/chats/agent-codie");
  });

  it("numbers follow the tile order after a reorder, a pin and an unpin", () => {
    mount(["agent-codie", "agent-mayer", "agent-speko"]);
    holdCommand();
    expect(hints()).toEqual([["agent-codie", "⌘1"], ["agent-mayer", "⌘2"], ["agent-speko", "⌘3"]]);

    act(() => setPins(["agent-speko", "agent-codie", "agent-mayer"].map(pin)));
    expect(hints()).toEqual([["agent-speko", "⌘1"], ["agent-codie", "⌘2"], ["agent-mayer", "⌘3"]]);
    pressNumber(1);
    expect(pathname).toBe("/PAP/chats/agent-speko");

    act(() => setPins(["agent-nova", "agent-speko", "agent-mayer"].map(pin)));
    expect(hints()).toEqual([["agent-nova", "⌘1"], ["agent-speko", "⌘2"], ["agent-mayer", "⌘3"]]);
    pressNumber(3);
    expect(pathname).toBe("/PAP/chats/agent-mayer");
  });

  it("numbers only the first nine agents", () => {
    const roster = Array.from({ length: 10 }, (_, index) => makeAgent(`agent-${index + 1}`, `Agent ${index + 1}`));
    mount(roster.map((agent) => agent.id), roster);
    holdCommand();
    expect(hints().map(([, label]) => label)).toEqual(["⌘1", "⌘2", "⌘3", "⌘4", "⌘5", "⌘6", "⌘7", "⌘8", "⌘9"]);
    pressNumber(9);
    expect(pathname).toBe("/PAP/chats/agent-9");
  });

  it("shows the hints only after a short hold and hides them on release", () => {
    mount(["agent-codie", "agent-mayer"]);
    key("keydown", { key: "Meta", metaKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS - 1);
    expect(hints()).toEqual([]);
    wait(1);
    expect(hints()).toHaveLength(2);
    key("keyup", { key: "Meta" });
    expect(hints()).toEqual([]);
  });

  /** Agents whose character is reacting to being picked. */
  const pickedAgents = () =>
    Array.from(container.querySelectorAll<HTMLElement>(".pinned-agent-picked-hop")).map(
      (character) => character.closest<HTMLElement>('[data-slot="pinned-agent-tile-wrapper"]')?.dataset.agentId,
    );

  it("puts the hint in the tile's top-right corner and hides the actions button under it", () => {
    mount(["agent-codie"]);
    const menuButton = container.querySelector('[data-slot="pinned-agent-tile-menu-trigger"]')!;
    holdCommand();
    const hint = container.querySelector('[data-slot="sidebar-shortcut-hint"]')!;
    expect(hint.className).toMatch(/\bright-0\.5\b.*\btop-0\.5\b/);
    expect(hint.className).not.toMatch(/\bleft-/);
    // `peer` only reaches later siblings.
    expect(hint.classList.contains("peer")).toBe(true);
    expect(hint.compareDocumentPosition(menuButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hint.parentElement).toBe(menuButton.parentElement);
    // Not just see-through: a click on the hint must reach the agent link, and Tab must skip the button.
    expect(menuButton.classList.contains("peer-data-[slot=sidebar-shortcut-hint]:invisible")).toBe(true);
  });

  it("makes the picked agent hop, moves the hop to the next pick, then settles", () => {
    mount(["agent-codie", "agent-mayer"]);
    expect(pickedAgents()).toEqual([]);

    // Codie is working, Mayer is idle; both light up.
    const face = (id: string) => container.querySelector(`a[data-agent-id="${id}"] img`)?.getAttribute("src");
    pressNumber(1);
    expect(pickedAgents()).toEqual(["agent-codie"]);
    expect(face("agent-codie")).toContain("/success.png");
    expect(face("agent-mayer")).toContain("/rest.png?size=48");
    pressNumber(2);
    expect(pickedAgents()).toEqual(["agent-mayer"]);
    expect(face("agent-codie")).toContain("/working.png");
    expect(face("agent-mayer")).toContain("/success.png?size=48");
    // Holding the key down must not keep it going.
    wait(motionMilliseconds("--motion-sidebar-agent-picked") - 1);
    pressNumber(2, { repeat: true });
    expect(pickedAgents()).toEqual(["agent-mayer"]);
    wait(1);
    expect(pickedAgents()).toEqual([]);
    expect(face("agent-mayer")).toContain("/rest.png?size=48");

    pressNumber(2);
    expect(pickedAgents()).toEqual(["agent-mayer"]);
  });

  it("hops again and stays happy for the full time when the same agent is picked twice", () => {
    mount(["agent-codie", "agent-mayer"]);
    const pickedMs = motionMilliseconds("--motion-sidebar-agent-picked");
    const restarted = () => container.querySelector(".pinned-agent-picked-hop")!.classList.contains("pinned-agent-picked-hop-again");
    pressNumber(2);
    const first = restarted();
    wait(pickedMs - 1);
    // A held key is not a new pick.
    pressNumber(2, { repeat: true });
    expect(restarted()).toBe(first);
    pressNumber(2);
    // CSS restarts an animation only when its name changes.
    expect(restarted()).toBe(!first);
    wait(pickedMs - 1);
    expect(pickedAgents()).toEqual(["agent-mayer"]);
    pressNumber(2);
    expect(restarted()).toBe(first);
    wait(pickedMs);
    expect(pickedAgents()).toEqual([]);
  });

  it("does not hop for a mouse click", () => {
    mount(["agent-codie", "agent-mayer"]);
    act(() => container.querySelector<HTMLElement>('a[data-agent-id="agent-mayer"]')!.click());
    expect(pathname).toBe("/PAP/chats/agent-mayer");
    expect(pickedAgents()).toEqual([]);
  });

  it("does not hop when the person prefers reduced motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduced-motion"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      mount(["agent-codie"]);
      pressNumber(1);
      expect(pathname).toBe("/PAP/chats/agent-codie");
      expect(pickedAgents()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never shows the hints for Cmd+C, even when Cmd stays down", () => {
    mount(["agent-codie"]);
    key("keydown", { key: "Meta", metaKey: true });
    key("keydown", { key: "c", code: "KeyC", metaKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS * 2);
    expect(hints()).toEqual([]);
  });

  it("clears shown and pending hints when the window loses focus", () => {
    mount(["agent-codie"]);
    holdCommand();
    expect(hints()).toHaveLength(1);
    act(() => void window.dispatchEvent(new Event("blur")));
    expect(hints()).toEqual([]);

    key("keydown", { key: "Meta", metaKey: true });
    act(() => void window.dispatchEvent(new Event("blur")));
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS * 2);
    expect(hints()).toEqual([]);
  });

  it("clears the hints when the pointer moves without Cmd after a missed release", () => {
    mount(["agent-codie"]);
    holdCommand();
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { metaKey: true })));
    expect(hints()).toHaveLength(1);
    act(() => void window.dispatchEvent(new MouseEvent("pointermove")));
    expect(hints()).toEqual([]);
  });

  it("leaves the key alone for an empty position, other modifiers and an open dialog", () => {
    mount(["agent-codie"]);
    expect(pressNumber(2).defaultPrevented).toBe(false);
    for (const modifier of ["shiftKey", "altKey", "ctrlKey"] as const) {
      expect(pressNumber(1, { [modifier]: true }).defaultPrevented).toBe(false);
    }
    expect(pressNumber(1, { metaKey: false }).defaultPrevented).toBe(false);

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    expect(pressNumber(1).defaultPrevented).toBe(false);
    dialog.remove();
    expect(pathname).toBe("/PAP/issues");
  });

  it.each([
    ["confirmation", <AlertDialog open><AlertDialogContent><AlertDialogTitle>Undo to this point?</AlertDialogTitle></AlertDialogContent></AlertDialog>],
    ["dialog", <Dialog open><DialogContent><DialogTitle>Rename</DialogTitle></DialogContent></Dialog>],
  ])("does nothing while the app's own %s is open", (_name, overlay) => {
    mount(["agent-codie"]);
    const overlayHost = document.createElement("div");
    document.body.appendChild(overlayHost);
    const overlayRoot = createRoot(overlayHost);
    act(() => overlayRoot.render(overlay));

    expect(pressNumber(1).defaultPrevented).toBe(false);
    expect(pathname).toBe("/PAP/issues");
    holdCommand();
    expect(hints()).toEqual([]);
    key("keyup", { key: "Meta" });

    act(() => overlayRoot.unmount());
    overlayHost.remove();
    expect(pressNumber(1).defaultPrevented).toBe(true);
    expect(pathname).toBe("/PAP/chats/agent-codie");
  });

  it("stays off outside macOS, where Ctrl+number and Alt+number belong to the browser", () => {
    setPlatform("Win32");
    mount(["agent-codie"]);
    key("keydown", { key: "Control", ctrlKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS);
    expect(hints()).toEqual([]);
    expect(pressNumber(1, { metaKey: false, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(pathname).toBe("/PAP/issues");
    expect(container.querySelector("[aria-keyshortcuts]")).toBeNull();
  });

  it("clears the hints on a tap without the modifier, because iPadOS can drop the release", () => {
    setIPad();
    mount(["agent-codie"]);
    key("keydown", { key: "Control", ctrlKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS);
    const tap = (init: MouseEventInit) =>
      act(() => void document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, ...init })));
    tap({ ctrlKey: true });
    expect(hints()).toHaveLength(1);
    tap({});
    expect(hints()).toEqual([]);
  });

  it("opens agents with Ctrl+number on an iPad, where Safari keeps Cmd+number for its tabs", () => {
    setIPad();
    mount(["agent-codie", "agent-mayer"]);
    const control = { metaKey: false, ctrlKey: true };

    expect(pressNumber(2, control, container.querySelector("textarea")!).defaultPrevented).toBe(true);
    expect(pathname).toBe("/PAP/chats/agent-mayer");
    expect(pressNumber(1, { ...control, metaKey: true }).defaultPrevented).toBe(false);
    expect(pressNumber(1, { ...control, altKey: true }).defaultPrevented).toBe(false);
    expect(pressNumber(1).defaultPrevented).toBe(true);
    expect(pathname).toBe("/PAP/chats/agent-codie");
  });

  it.each([
    ["Ctrl in a Safari tab", false, "⌃", "Control+1 Meta+1"],
    ["Cmd in a Home Screen app", true, "⌘", "Meta+1 Control+1"],
  ])("tells iPad users to press %s, whichever of the two they hold", (_case, homeScreenApp, symbol, keyshortcuts) => {
    setIPad({ homeScreenApp });
    mount(["agent-codie"]);
    expect(container.querySelector("[aria-keyshortcuts]")!.getAttribute("aria-keyshortcuts")).toBe(keyshortcuts);

    for (const [name, modifier] of [["Control", "ctrlKey"], ["Meta", "metaKey"]] as const) {
      key("keydown", { key: name, [modifier]: true });
      wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS);
      act(() => void window.dispatchEvent(new MouseEvent("pointermove", { [modifier]: true })));
      expect(hints()).toEqual([["agent-codie", `${symbol}1`]]);
      key("keyup", { key: name });
      expect(hints()).toEqual([]);
    }
  });

  it("keeps the hints while one of the two iPad modifiers is still down", () => {
    setIPad();
    mount(["agent-codie"]);
    const shown = [["agent-codie", "⌃1"]];
    key("keydown", { key: "Meta", metaKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS);
    key("keydown", { key: "Control", metaKey: true, ctrlKey: true });
    key("keyup", { key: "Meta", ctrlKey: true });
    expect(hints()).toEqual(shown);

    key("keydown", { key: "Meta", metaKey: true, ctrlKey: true });
    key("keyup", { key: "Control", metaKey: true });
    expect(hints()).toEqual(shown);
    key("keyup", { key: "Meta" });
    expect(hints()).toEqual([]);
  });

  it.each([
    ["Ctrl", { metaKey: false, ctrlKey: true }],
    ["Cmd", {}],
  ])("leaves %s+number to an input method that is composing text", (_name, modifier) => {
    setIPad();
    mount(["agent-codie"]);
    const textarea = container.querySelector("textarea")!;
    expect(pressNumber(1, { ...modifier, isComposing: true }, textarea).defaultPrevented).toBe(false);
    expect(pathname).toBe("/PAP/issues");
    expect(pressNumber(1, modifier, textarea).defaultPrevented).toBe(true);
    expect(pathname).toBe("/PAP/chats/agent-codie");
  });

  it("leaves Ctrl+number alone on a Mac", () => {
    mount(["agent-codie"]);
    key("keydown", { key: "Control", ctrlKey: true });
    wait(SIDEBAR_SHORTCUT_HINT_DELAY_MS);
    expect(hints()).toEqual([]);
    expect(pressNumber(1, { metaKey: false, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(pathname).toBe("/PAP/issues");
  });
});
