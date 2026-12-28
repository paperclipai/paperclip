// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { agentChatPinKey } from "./AgentChatPin";
import {
  SidebarPinnedAgentGrid,
  buildPinnedAgentGridItems,
  mergeReorderedAgentPinKeys,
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
    expect(items[0]).toMatchObject({ unreadCount: 0, isUnread: true, isRunning: false });
    expect(items[1]).toMatchObject({ unreadCount: 3, isUnread: true, isRunning: true });
    expect(items[2]).toMatchObject({ unreadCount: 0, isUnread: false, isPaused: true });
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

  it("renders pinned agents as chat links with unread/status indicators and unpin buttons", () => {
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
    expect(container.querySelector('[aria-label="3 unread messages from Codie"]')?.textContent).toBe("3");
    expect(container.querySelector('[aria-label="Unread messages from Mayer"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Codie is working"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Speko is paused"]')).not.toBeNull();

    const unpinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Mayer"]');
    expect(unpinButton).not.toBeNull();
    act(() => {
      unpinButton!.click();
    });
    expect(onUnpin).toHaveBeenCalledWith(agentChatPinKey(COMPANY_ID, "agent-mayer"));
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
});
