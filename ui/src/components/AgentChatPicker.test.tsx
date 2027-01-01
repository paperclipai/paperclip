// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { AgentChatPicker } from "./AgentChatPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("AgentChatPicker", () => {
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
  });

  function renderPicker(props: Partial<React.ComponentProps<typeof AgentChatPicker>> = {}) {
    const agents = props.agents ?? [
      makeAgent({ id: "agent-1", name: "Mayer" }),
      makeAgent({ id: "agent-2", name: "Antigravity" }),
      makeAgent({ id: "agent-3", name: "Codie" }),
      makeAgent({ id: "agent-4", name: "Researcher" }),
    ];
    root = createRoot(container);
    act(() => {
      root!.render(
        <AgentChatPicker
          agents={agents}
          open={true}
          onOpenChange={vi.fn()}
          onSelect={vi.fn()}
          {...props}
        />,
      );
    });
  }

  function optionNames(): string[] {
    return Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).map(
      (option) => option.querySelector(".font-medium")?.textContent ?? "",
    );
  }

  it("sorts agents with unread badges towards the top while preserving relative order", () => {
    renderPicker({
      unreadMessageCounts: new Map([
        ["agent-1", 0],
        ["agent-3", 1],
        ["agent-4", 4],
      ]),
    });

    expect(optionNames()).toEqual(["Codie", "Researcher", "Mayer", "Antigravity"]);
  });

  it("preserves original order when no agents have unread badges", () => {
    renderPicker({
      unreadMessageCounts: new Map([["agent-2", 0]]),
    });

    expect(optionNames()).toEqual(["Mayer", "Antigravity", "Codie", "Researcher"]);
  });

  it("preserves original order when unreadMessageCounts is omitted", () => {
    renderPicker();

    expect(optionNames()).toEqual(["Mayer", "Antigravity", "Codie", "Researcher"]);
  });
});
