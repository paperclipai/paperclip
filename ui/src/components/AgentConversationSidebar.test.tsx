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

  it("places the pin to the left of the kebab menu and shows only 'Configure <Agent name>'", () => {
    const onSelect = vi.fn();
    const onConfigureAgent = vi.fn();
    renderSidebar({ onSelect, onConfigureAgent });

    const nav = container.querySelector('nav[aria-label="Agent conversations"]');
    expect(nav?.querySelectorAll("a")).toHaveLength(2);

    const trigger = openMenu("Antigravity");
    expect(onSelect).not.toHaveBeenCalled();

    const row = trigger.closest(".agent-contact-pin-row");
    expect(row?.getAttribute("data-menu-open")).toBe("true");
    const actionLabels = [...(row?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(actionLabels).toEqual(["Pin Antigravity", "More actions for Antigravity"]);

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

  it("orders pin, kebab, and drag handle in one action cluster on pinned rows", () => {
    renderSidebar({
      pinnedAgentIds: ["agent-1"],
      onReorderPins: vi.fn(),
    });

    const pinnedRow = container
      .querySelector<HTMLButtonElement>('button[aria-label="More actions for Antigravity"]')
      ?.closest(".agent-contact-pin-row");
    const unpinnedRow = container
      .querySelector<HTMLButtonElement>('button[aria-label="More actions for Former Helper"]')
      ?.closest(".agent-contact-pin-row");
    expect(
      [...(pinnedRow?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["Pin Antigravity", "More actions for Antigravity", "Reorder pinned Antigravity"]);
    expect(
      [...(unpinnedRow?.querySelectorAll(".agent-contact-actions button") ?? [])].map((button) =>
        button.getAttribute("aria-label"),
      ),
    ).toEqual(["Pin Former Helper", "More actions for Former Helper"]);
  });

  it("keeps pin left of kebab without overlap when pinnedAgentIds is passed without onReorderPins", () => {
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
    ).toEqual(["Pin Antigravity", "More actions for Antigravity"]);
  });

  it("routes terminated agents to their configuration page by id", () => {
    renderSidebar();
    openMenu("Former Helper");

    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe("Configure Former Helper");
    expect(items[0]?.getAttribute("href")).toBe("/PAP/agents/agent-2/runtime");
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

  it("puts 'Create a new agent' at the top of the chat list", () => {
    const onCreateAgent = vi.fn();
    renderSidebar({ onCreateAgent });
    const create = [...container.querySelectorAll("button")].find((button) => button.textContent === "Create a new agent");
    const nav = container.querySelector('nav[aria-label="Agent conversations"]');
    expect(create).toBeTruthy();
    expect(create!.compareDocumentPosition(nav!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => create!.click());
    expect(onCreateAgent).toHaveBeenCalledTimes(1);
  });

  function rightClick(agentName: string) {
    const link = container.querySelector<HTMLElement>(`a[aria-label="Open chat with ${agentName}"]`);
    expect(link).toBeTruthy();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    act(() => {
      link!.dispatchEvent(event);
    });
    return event;
  }

  function menuItem(label: string) {
    return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
      .find((item) => item.textContent === label);
  }

  function dialogButton(label: string) {
    return [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
      .find((button) => button.textContent === label);
  }

  it("deletes from the row menu only after confirmation", async () => {
    const onDeleteAgent = vi.fn().mockResolvedValue(undefined);
    renderSidebar({ onDeleteAgent });

    openMenu("Antigravity");
    const deleteItem = menuItem("Delete Antigravity");
    expect(deleteItem).toBeTruthy();
    act(() => {
      deleteItem!.click();
    });

    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Delete Antigravity?");
    expect(dialog?.textContent).toContain("terminates");
    expect(onDeleteAgent).not.toHaveBeenCalled();

    act(() => {
      dialogButton("Cancel")!.click();
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onDeleteAgent).not.toHaveBeenCalled();

    openMenu("Antigravity");
    act(() => {
      menuItem("Delete Antigravity")!.click();
    });
    await act(async () => {
      dialogButton("Delete agent")!.click();
    });
    expect(onDeleteAgent).toHaveBeenCalledTimes(1);
    expect(onDeleteAgent.mock.calls[0]?.[0]?.id).toBe("agent-1");
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("warns that deleting a terminated agent is permanent and keeps the dialog open on failure", async () => {
    const onDeleteAgent = vi.fn().mockRejectedValue(new Error("Complete termination before deleting the agent"));
    renderSidebar({ onDeleteAgent });

    openMenu("Former Helper");
    act(() => {
      menuItem("Delete Former Helper")!.click();
    });
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("permanently");
    expect(dialog?.textContent).toContain("Your own messages stay in a task.");

    await act(async () => {
      dialogButton("Delete permanently")!.click();
    });
    expect(onDeleteAgent).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent)
      .toBe("Complete termination before deleting the agent");
  });

  it("hides delete without a handler and leaves right click to the browser", () => {
    renderSidebar({ onDeleteAgent: undefined });
    expect(rightClick("Antigravity").defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    openMenu("Antigravity");
    expect(menuItem("Configure Antigravity")).toBeTruthy();
    expect(menuItem("Delete Antigravity")).toBeUndefined();
  });
});
