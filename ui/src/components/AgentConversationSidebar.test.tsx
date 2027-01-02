// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import * as refresh from "@/lib/ui-refresh";
import * as character from "./AgentCharacter";
import { AgentConversationSidebar } from "./AgentConversationSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

if (typeof PointerEvent === "undefined") {
  (globalThis as { PointerEvent?: typeof MouseEvent }).PointerEvent = MouseEvent;
}
if (typeof ResizeObserver === "undefined") {
  (globalThis as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof HTMLElement !== "undefined" && !HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = () => {};
}

const makeAgent = (overrides: Partial<Agent> & { id: string; name: string }): Agent =>
  ({
    companyId: "company-1",
    urlKey: overrides.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    role: "general",
    title: null,
    status: "active",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    ...overrides,
  }) as Agent;

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

describe("AgentConversationSidebar row kebab menu", () => {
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
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function renderSidebar(props: Partial<React.ComponentProps<typeof AgentConversationSidebar>> = {}) {
    const agents = props.agents ?? [
      makeAgent({ id: "agent-1", name: "Antigravity", urlKey: "antigravity" }),
      makeAgent({ id: "agent-2", name: "Second Helper", urlKey: "second-helper" }),
    ];
    root = createRoot(container);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/PAP/chats/antigravity"]}>
          <Routes>
            <Route
              path="/:companyPrefix/*"
              element={
                <>
                  <AgentConversationSidebar
                    agents={agents}
                    activeId="agent-1"
                    renderAgentAction={(agent) => (
                      <button
                        type="button"
                        aria-label={`Pin ${agent.name}`}
                      />
                    )}
                    {...props}
                  />
                  <LocationProbe />
                </>
              }
            />
          </Routes>
        </MemoryRouter>,
      );
    });
  }

  function openMenu(agentName: string) {
    const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="More actions for ${agentName}"]`);
    expect(trigger).toBeTruthy();
    act(() => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      trigger!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    });
    return trigger!;
  }

  it.each(["Escape", "button"])("clears the shared search with %s and keeps focus in the chat list", (action) => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(true);
    renderSidebar({ initialSearch: "Second" });
    const input = container.querySelector<HTMLInputElement>('[data-toolbar-search] input[aria-label="Search chats"]')!;
    expect(input.value).toBe("Second");
    expect(container.querySelectorAll("nav a")).toHaveLength(1);
    act(() => {
      if (action === "button") {
        container.querySelector<HTMLButtonElement>("[data-toolbar-clear]")!.click();
      } else {
        input.focus();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
    });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(container.querySelectorAll("nav a")).toHaveLength(2);
  });

  it("tracks the page pointer only for the current chat with UI Refresh enabled", () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(true);
    const live = vi.spyOn(character, "AgentCharacter");
    renderSidebar();
    expect(live).toHaveBeenCalledTimes(1);
    expect(live.mock.calls[0]?.[0]).toMatchObject({
      agent: { id: "agent-1" }, trackingScope: "page", followCursor: true, size: 40,
    });
  });

  it("keeps the selected portrait static with UI Refresh off", () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(false);
    const live = vi.spyOn(character, "AgentCharacter");
    renderSidebar();
    expect(live).not.toHaveBeenCalled();
  });

  it("places the kebab menu to the left of the pin and shows 'Configure <Agent name>' and 'View <Agent name>'s Tasks'", () => {
    const onSelect = vi.fn();
    const onConfigureAgent = vi.fn();
    const onViewAgentTasks = vi.fn();
    renderSidebar({ onSelect, onConfigureAgent, onViewAgentTasks });

    const nav = container.querySelector('nav[aria-label="Agent conversations"]');
    expect(nav?.querySelectorAll("a")).toHaveLength(2);

    const trigger = openMenu("Antigravity");
    expect(onSelect).not.toHaveBeenCalled();

    const row = trigger.closest(".agent-contact-pin-row");
    expect(row?.getAttribute("data-menu-open")).toBe("true");
    const actionLabels = [...(row?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(actionLabels).toEqual(["More actions for Antigravity", "Pin Antigravity"]);

    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe("Configure Antigravity");
    expect(items[0]?.getAttribute("href")).toBe("/PAP/agents/antigravity/runtime");
    expect(items[1]?.textContent).toBe("View Antigravity's Tasks");
    expect(items[1]?.getAttribute("href")).toBe("/PAP/issues?participantAgentId=agent-1&view=all");

    act(() => {
      items[0]!.click();
    });
    expect(onConfigureAgent).toHaveBeenCalledTimes(1);
    expect(onConfigureAgent.mock.calls[0]?.[0]?.id).toBe("agent-1");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/agents/antigravity/runtime");

    openMenu("Antigravity");
    const reopenedItems = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    act(() => {
      reopenedItems[1]!.click();
    });
    expect(onViewAgentTasks).toHaveBeenCalledTimes(1);
    expect(onViewAgentTasks.mock.calls[0]?.[0]?.id).toBe("agent-1");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(
      "/PAP/issues?participantAgentId=agent-1&view=all",
    );
  });

  it("orders kebab, pin, and drag handle in one action cluster on pinned rows", () => {
    renderSidebar({
      pinnedAgentIds: ["agent-1"],
      onReorderPins: vi.fn(),
    });

    const pinnedRow = container
      .querySelector<HTMLButtonElement>('button[aria-label="More actions for Antigravity"]')
      ?.closest(".agent-contact-pin-row");
    const unpinnedRow = container
      .querySelector<HTMLButtonElement>('button[aria-label="More actions for Second Helper"]')
      ?.closest(".agent-contact-pin-row");
    expect(
      [...(pinnedRow?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["More actions for Antigravity", "Pin Antigravity", "Reorder pinned Antigravity"]);
    expect(
      [...(unpinnedRow?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["More actions for Second Helper", "Pin Second Helper"]);
  });

  it("keeps kebab left of pin without overlap when pinnedAgentIds is passed without onReorderPins", () => {
    renderSidebar({
      pinnedAgentIds: ["agent-1"],
    });

    const pinnedRow = container
      .querySelector<HTMLButtonElement>('button[aria-label="More actions for Antigravity"]')
      ?.closest(".agent-contact-pin-row");
    expect(
      [...(pinnedRow?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["More actions for Antigravity", "Pin Antigravity"]);
  });

  it("does not show terminated agents in the chat sidebar even when pinned or matched by search", () => {
    renderSidebar({
      agents: [
        makeAgent({ id: "agent-1", name: "Antigravity", urlKey: "antigravity" }),
        makeAgent({ id: "agent-2", name: "Dot 2", urlKey: "dot-2", status: "terminated" }),
      ],
      pinnedAgentIds: ["agent-2"],
      onReorderPins: vi.fn(),
    });

    const links = [...container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Agent conversations"] a')];
    expect(links.map((link) => link.getAttribute("aria-label"))).toEqual(["Open chat with Antigravity"]);
    expect(container.textContent).not.toContain("Dot 2");
    expect(container.textContent).not.toContain("Terminated");
  });

  it("shows empty chat state when only terminated agents are provided", () => {
    renderSidebar({
      agents: [makeAgent({ id: "agent-2", name: "Dot 2", urlKey: "dot-2", status: "terminated" })],
    });

    expect(container.querySelector('nav[aria-label="Agent conversations"]')).toBeNull();
    expect(container.textContent).toContain("No chats yet");
    expect(container.textContent).not.toContain("Dot 2");
  });

  it("ignores terminated agents in mobileSwitcher unread counts", () => {
    renderSidebar({
      mobileSwitcher: true,
      agents: [
        makeAgent({ id: "agent-1", name: "Antigravity", urlKey: "antigravity" }),
        makeAgent({ id: "agent-2", name: "Dot 2", urlKey: "dot-2", status: "terminated" }),
      ],
      activeId: "agent-1",
      unreadMessageCounts: new Map([
        ["agent-1", 1],
        ["agent-2", 7],
      ]),
    });

    const trigger = container.querySelector('[data-mobile-contextual-nav="agent-chat"]');
    expect(trigger?.textContent).toContain("Antigravity");
    expect(trigger?.textContent).not.toContain("7");
  });

  it("renders a discoverable Configure agent link in mobileSwitcher pointing to agent configuration", () => {
    const onConfigureAgent = vi.fn();
    renderSidebar({
      mobileSwitcher: true,
      agents: [
        makeAgent({ id: "agent-1", name: "Antigravity", urlKey: "antigravity" }),
      ],
      activeId: "agent-1",
      onConfigureAgent,
    });

    const configureLink = container.querySelector<HTMLAnchorElement>('[data-mobile-chat-configure="true"]');
    expect(configureLink).not.toBeNull();
    expect(configureLink?.getAttribute("aria-label")).toBe("Configure Antigravity");
    expect(configureLink?.getAttribute("href")).toBe("/PAP/agents/antigravity/runtime");

    act(() => {
      configureLink!.click();
    });
    expect(onConfigureAgent).toHaveBeenCalledTimes(1);
    expect(onConfigureAgent.mock.calls[0]?.[0]?.id).toBe("agent-1");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/agents/antigravity/runtime");
  });

  it("keeps pinned unread rows readable on touch pointers by anchoring the badge to the avatar", () => {
    renderSidebar({
      pinnedAgentIds: ["agent-1"],
      onReorderPins: vi.fn(),
      unreadMessageCounts: new Map([["agent-1", 12]]),
    });

    const row = container.querySelector(".agent-contact-row");
    expect(row?.className).not.toContain("pointer-coarse:pr-");

    const badge = container.querySelector('[aria-label="12 unread messages from Antigravity"]');
    expect(badge?.className).toContain("pointer-coarse:absolute");
    expect(badge?.className).toContain("pointer-coarse:pointer-events-none");
  });

  it("renders pin errors outside the hover-only row action cluster", () => {
    renderSidebar({
      pinError: "Couldn't save pin preference.",
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Couldn't save pin preference.");
    expect(alert?.closest(".agent-contact-actions")).toBeNull();
  });

  it("renders the desktop topNavSwitcher with the 3D watching character, name only, unread badge, and picker", () => {
    const characterSpy = vi.spyOn(character, "AgentCharacter").mockImplementation(({ agent }) => (
      <span data-testid="top-nav-3d-character">{agent?.name}</span>
    ));
    const onSelect = vi.fn();

    renderSidebar({
      topNavSwitcher: true,
      agents: [
        makeAgent({ id: "agent-1", name: "Antigravity", title: "Staff Engineer", urlKey: "antigravity" }),
        makeAgent({ id: "agent-2", name: "Second Helper", title: "Designer", urlKey: "second-helper" }),
      ],
      activeId: "agent-1",
      unreadMessageCounts: new Map([
        ["agent-1", 1],
        ["agent-2", 4],
      ]),
      onSelect,
    });

    expect(container.querySelector('nav[aria-label="Agent conversations"]')).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-label")).toBe("Switch agent. Currently Antigravity");
    expect(trigger?.className).toContain("-ml-1.5");
    expect(trigger?.className).toContain("sm:-ml-2");
    expect(trigger?.className).toContain("pl-1.5");
    expect(trigger?.className).toContain("pr-2");
    expect(trigger?.textContent).toContain("Antigravity");
    expect(trigger?.textContent).not.toContain("Staff Engineer");
    expect(trigger?.textContent).toContain("4");
    const unreadBadge = trigger?.querySelector<HTMLElement>('[aria-label="4 unread messages in other chats"]');
    expect(unreadBadge).not.toBeNull();
    const carets = unreadBadge?.parentElement?.querySelector("svg");
    expect(carets).not.toBeNull();
    expect(carets!.compareDocumentPosition(unreadBadge!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('button[aria-label="Pin Antigravity"]')).toBeNull();
    expect(container.querySelector('button[aria-label="More actions for Antigravity"]')).toBeNull();
    expect(container.querySelector('[data-testid="top-nav-3d-character"]')?.textContent).toBe("Antigravity");
    expect(characterSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        size: 40,
        trackingScope: "page",
        followCursor: true,
      }),
      undefined,
    );

    act(() => {
      trigger!.click();
    });

    const secondOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes("Second Helper"),
    ) as HTMLElement | undefined;
    expect(secondOption).toBeTruthy();
    act(() => {
      secondOption!.click();
    });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "agent-2", name: "Second Helper" }),
      expect.any(AbortSignal),
    );
  });

  it("omits pin controls in topNavSwitcher while ordering pinned agents first in the picker", () => {
    vi.spyOn(character, "AgentCharacter").mockImplementation(({ agent }) => (
      <span data-testid="top-nav-3d-character">{agent?.name}</span>
    ));

    renderSidebar({
      topNavSwitcher: true,
      agents: [
        makeAgent({ id: "agent-1", name: "Antigravity", title: "Staff Engineer", urlKey: "antigravity" }),
        makeAgent({ id: "agent-2", name: "Second Helper", title: "Designer", urlKey: "second-helper" }),
      ],
      activeId: "agent-1",
      pinnedAgentIds: ["agent-2"],
      pinError: "Couldn't save pin preference.",
      renderAgentAction: (agent) => (
        <button type="button" aria-label={`Pin ${agent.name}`}>
          Pin
        </button>
      ),
    });

    expect(container.querySelector('button[aria-label="Pin Antigravity"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]');
    act(() => {
      trigger!.click();
    });

    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    expect(options[0]?.textContent).toContain("Second Helper");
    expect(options[1]?.textContent).toContain("Antigravity");
  });

  it("sorts agents with unread badges ahead of read agents in the topNavSwitcher picker", () => {
    vi.spyOn(character, "AgentCharacter").mockImplementation(({ agent }) => (
      <span data-testid="top-nav-3d-character">{agent?.name}</span>
    ));

    renderSidebar({
      topNavSwitcher: true,
      agents: [
        makeAgent({ id: "agent-1", name: "Mayer", title: "General", urlKey: "mayer" }),
        makeAgent({ id: "agent-2", name: "Antigravity", title: "General", urlKey: "antigravity" }),
        makeAgent({ id: "agent-3", name: "Codie", title: "General", urlKey: "codie" }),
        makeAgent({ id: "agent-4", name: "Researcher", title: "General", urlKey: "researcher" }),
      ],
      activeId: "agent-1",
      pinnedAgentIds: ["agent-2", "agent-4"],
      unreadMessageCounts: new Map([
        ["agent-3", 1],
        ["agent-4", 2],
      ]),
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]');
    act(() => {
      trigger!.click();
    });

    const optionNames = Array.from(document.body.querySelectorAll('[role="option"]')).map(
      (option) => option.querySelector(".font-medium")?.textContent ?? "",
    );
    // Unread pinned first, then unread unpinned, then read pinned, then read unpinned.
    expect(optionNames).toEqual(["Researcher", "Codie", "Antigravity", "Mayer"]);
  });

  it("renders only the three-dots actions menu in topNavActions", () => {
    const onConfigureAgent = vi.fn();
    const onViewAgentTasks = vi.fn();

    renderSidebar({
      topNavActions: true,
      agents: [
        makeAgent({ id: "agent-1", name: "Antigravity", title: "Staff Engineer", urlKey: "antigravity" }),
      ],
      activeId: "agent-1",
      onConfigureAgent,
      onViewAgentTasks,
    });

    expect(container.querySelector('[data-desktop-contextual-nav="agent-chat"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Pin Antigravity"]')).toBeNull();

    openMenu("Antigravity");
    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe("Configure Antigravity");
    expect(items[0]?.getAttribute("href")).toBe("/PAP/agents/antigravity/runtime");
    expect(items[1]?.textContent).toBe("View Antigravity's Tasks");
    expect(items[1]?.getAttribute("href")).toBe("/PAP/issues?participantAgentId=agent-1&view=all");
  });

  it("orders unread and pinned agents first in linear work for hundreds of agents in topNavSwitcher", () => {
    vi.spyOn(character, "AgentCharacter").mockImplementation(({ agent }) => (
      <span data-testid="top-nav-3d-character">{agent?.name}</span>
    ));
    const agentCount = 300;
    const pinnedCount = 30;
    let idReads = 0;
    const maxLinearIdReads = agentCount * 14;
    const agents = Array.from({ length: agentCount }, (_, index) => {
      const id = `agent-${index}`;
      const base = makeAgent({
        id,
        name: `Agent ${String(index).padStart(3, "0")}`,
        title: "Engineer",
        urlKey: `agent-${index}`,
      });
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "id") {
            idReads += 1;
            if (idReads > maxLinearIdReads) {
              throw new Error(`Exceeded linear work budget (${idReads} > ${maxLinearIdReads} id reads)`);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });
    const pinnedAgentIds = Array.from(
      { length: pinnedCount },
      (_, index) => `agent-${agentCount - 1 - index * 5}`,
    );
    const unreadMessageCounts = new Map<string, number>([
      ["agent-294", 2], // pinned unread
      ["agent-5", 1], // unpinned unread
      ["agent-150", 3], // unpinned unread
    ]);

    renderSidebar({
      topNavSwitcher: true,
      agents,
      activeId: "agent-0",
      pinnedAgentIds,
      unreadMessageCounts,
    });

    expect(idReads).toBeLessThanOrEqual(agentCount * 6);

    const trigger = container.querySelector<HTMLButtonElement>('[data-desktop-contextual-nav="agent-chat"]');
    act(() => {
      trigger!.click();
    });

    expect(idReads).toBeLessThanOrEqual(maxLinearIdReads);

    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    expect(options.length).toBe(agentCount);
    // Unread pinned first, then unread unpinned in relative order, then read pinned, then read unpinned.
    expect(options[0]?.textContent).toContain("Agent 294");
    expect(options[1]?.textContent).toContain("Agent 005");
    expect(options[2]?.textContent).toContain("Agent 150");
    expect(options[3]?.textContent).toContain("Agent 299");
    expect(options[pinnedCount + 2]?.textContent).toContain("Agent 000");
  });
});
