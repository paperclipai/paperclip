// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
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
  return <output data-testid="location">{location.pathname}</output>;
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
    vi.clearAllMocks();
  });

  function renderSidebar(props: Partial<React.ComponentProps<typeof AgentConversationSidebar>> = {}) {
    const agents = props.agents ?? [
      makeAgent({ id: "agent-1", name: "Antigravity", urlKey: "antigravity" }),
      makeAgent({ id: "agent-2", name: "Former Helper", urlKey: "former-helper", status: "terminated" }),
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
                        className="agent-chat-pin right-2"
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

  it("places the kebab menu to the left of the pin and shows only 'Configure <Agent name>'", () => {
    const onSelect = vi.fn();
    const onConfigureAgent = vi.fn();
    renderSidebar({ onSelect, onConfigureAgent });

    const nav = container.querySelector('nav[aria-label="Agent conversations"]');
    expect(nav?.querySelectorAll("a")).toHaveLength(2);

    const trigger = openMenu("Antigravity");
    expect(trigger.className).toContain("right-10");
    expect(onSelect).not.toHaveBeenCalled();

    const row = trigger.closest(".agent-contact-pin-row");
    expect(row?.getAttribute("data-menu-open")).toBe("true");
    expect(row?.getAttribute("data-action-count")).toBe("2");

    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe("Configure Antigravity");
    expect(items[0]?.getAttribute("href")).toBe("/PAP/agents/antigravity/runtime");

    act(() => {
      items[0]!.click();
    });
    expect(onConfigureAgent).toHaveBeenCalledTimes(1);
    expect(onConfigureAgent.mock.calls[0]?.[0]?.id).toBe("agent-1");
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAP/agents/antigravity/runtime");
  });

  it("shifts the kebab menu left of the pin on pinned rows with drag handles", () => {
    renderSidebar({
      pinnedAgentIds: ["agent-1"],
      onReorderPins: vi.fn(),
    });

    const pinnedTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="More actions for Antigravity"]');
    const unpinnedTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="More actions for Former Helper"]');
    expect(pinnedTrigger?.className).toContain("right-18");
    expect(pinnedTrigger?.closest(".agent-contact-pin-row")?.getAttribute("data-action-count")).toBe("3");
    expect(unpinnedTrigger?.className).toContain("right-10");
    expect(unpinnedTrigger?.closest(".agent-contact-pin-row")?.getAttribute("data-action-count")).toBe("2");
  });

  it("routes terminated agents to their configuration page by id", () => {
    renderSidebar();
    openMenu("Former Helper");

    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe("Configure Former Helper");
    expect(items[0]?.getAttribute("href")).toBe("/PAP/agents/agent-2/runtime");
  });
});
