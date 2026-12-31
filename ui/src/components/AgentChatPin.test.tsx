// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChatPin, agentChatPinKey } from "./AgentChatPin";
import { NavigationPinButton } from "./NavigationPinButton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AgentChatPin and NavigationPinButton 9-agent pin limit", () => {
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
  });

  it("disables pinning an unpinned agent in AgentChatPin when at the 9-agent limit while allowing unpinning", () => {
    const toggle = vi.fn();
    const pinnedAgent = { id: "agent-1", companyId: "company-1", name: "Pinned Agent" };
    const unpinnedAgent = { id: "agent-10", companyId: "company-1", name: "Tenth Agent" };
    const pins = {
      pins: [agentChatPinKey("company-1", "agent-1")],
      orderedKeys: [agentChatPinKey("company-1", "agent-1")],
      keys: new Set([agentChatPinKey("company-1", "agent-1")]),
      toggle,
      reorder: vi.fn(),
      canPin: true,
      canPinAgent: false,
      pinnedAgentCount: 9,
      error: null,
      retry: null,
    };

    root = createRoot(container);
    act(() => {
      root!.render(
        <div>
          <AgentChatPin agent={unpinnedAgent} pins={pins} />
          <AgentChatPin agent={pinnedAgent} pins={pins} />
        </div>,
      );
    });

    const pinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Tenth Agent"]')!;
    const unpinButton = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin Pinned Agent"]')!;

    expect(pinButton.disabled).toBe(true);
    expect(pinButton.getAttribute("title")).toBe("You can pin up to 9 agents");
    act(() => {
      pinButton.click();
    });
    expect(toggle).not.toHaveBeenCalled();

    expect(unpinButton.disabled).toBe(false);
    act(() => {
      unpinButton.click();
    });
    expect(toggle).toHaveBeenCalledWith(agentChatPinKey("company-1", "agent-1"));
  });

  it("disables pinning an agent chat in NavigationPinButton at the 9-agent limit while still allowing non-agent pins", () => {
    const toggle = vi.fn();
    const pins = {
      keys: new Set<string>(),
      canPin: true,
      canPinAgent: false,
      toggle,
    };

    root = createRoot(container);
    act(() => {
      root!.render(
        <div>
          <NavigationPinButton
            pinKey={agentChatPinKey("company-1", "agent-10")}
            label="Tenth Agent"
            pins={pins}
            className=""
          />
          <NavigationPinButton
            pinKey="task:company-1:task-1"
            label="Important Task"
            pins={pins}
            className=""
          />
        </div>,
      );
    });

    const agentPinBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Tenth Agent"]')!;
    const taskPinBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Important Task"]')!;

    expect(agentPinBtn.disabled).toBe(true);
    expect(agentPinBtn.getAttribute("title")).toBe("You can pin up to 9 agents");
    act(() => {
      agentPinBtn.click();
    });
    expect(toggle).not.toHaveBeenCalled();

    expect(taskPinBtn.disabled).toBe(false);
    act(() => {
      taskPinBtn.click();
    });
    expect(toggle).toHaveBeenCalledWith("task:company-1:task-1");
  });

  it("does not show the 9-agent limit tooltip while pins are still loading or disabled", () => {
    const toggle = vi.fn();
    const agent = { id: "agent-1", companyId: "company-1", name: "First Agent" };
    const loadingPins = {
      pins: [],
      orderedKeys: [],
      keys: new Set<string>(),
      toggle,
      reorder: vi.fn(),
      canPin: false,
      canPinAgent: false,
      pinnedAgentCount: 0,
      error: null,
      retry: null,
    };

    root = createRoot(container);
    act(() => {
      root!.render(
        <div>
          <AgentChatPin agent={agent} pins={loadingPins} />
          <NavigationPinButton
            pinKey={agentChatPinKey("company-1", "agent-1")}
            label="First Agent"
            pins={loadingPins}
            className=""
          />
        </div>,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label="Pin First Agent"]'));
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("title")).not.toContain("You can pin up to 9 agents");
    }
  });
});
