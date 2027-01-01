// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { AgentChatPicker } from "./AgentChatPicker";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: React.ComponentProps<"a"> & { to: string }) => <a href={to} {...props}>{children}</a>,
}));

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

  it("lists people as picker entries, so a search and Enter open a person", async () => {
    const onSelectPerson = vi.fn();
    const onOpenChange = vi.fn();
    const people = ["Dana Sender", "Lee Okafor", "Mo Mayer", "Nia Park", "Omar Diaz"].map((name, index) => ({
      id: `user-${index + 1}`, name, image: null, preview: index === 0 ? "Lunch?" : "Start a conversation", unread: index === 0 ? 2 : 0,
    }));
    renderPicker({ people, onSelectPerson, onOpenChange });
    // People come first, a few at a time, as options the arrow keys reach.
    expect(optionNames().filter(Boolean).slice(0, 5)).toEqual(["Dana Sender", "Lee Okafor", "Mo Mayer", "Nia Park", "Mayer"]);
    expect(document.body.textContent).toContain("Show 1 more person");
    expect(document.body.querySelector('[aria-label="2 unread messages from Dana Sender"]')).not.toBeNull();

    const input = document.body.querySelector<HTMLInputElement>("input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "omar");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(optionNames()).toEqual(["Omar Diaz"]);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSelectPerson).toHaveBeenCalledWith("user-5");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("offers older conversations, also while a search is on", async () => {
    const load = vi.fn();
    renderPicker({ people: [{ id: "user-1", name: "Dana Sender", image: null, preview: "Lunch?", unread: 0 }], peopleOlder: { load, loading: false } });
    const input = document.body.querySelector<HTMLInputElement>("input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "someone from long ago");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const older = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === "Show older conversations")!;
    act(() => older.click());
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("renders each person as a link, so a modified click leaves the picker alone", () => {
    const onSelectPerson = vi.fn();
    renderPicker({ people: [{ id: "user-1", name: "Dana Sender", image: null, preview: "Lunch?", unread: 0 }], onSelectPerson });
    const link = document.body.querySelector<HTMLAnchorElement>('[role="option"] a')!;
    expect(link.getAttribute("href")).toBe("/chats/people/user-1");
    // The browser opens the new tab; the picker does not also move this one.
    const modified = new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true });
    act(() => { link.dispatchEvent(modified); });
    expect(modified.defaultPrevented).toBe(false);
    expect(onSelectPerson).not.toHaveBeenCalled();
    // A plain click selects the entry and the picker opens the conversation.
    const plain = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => { link.dispatchEvent(plain); });
    expect(plain.defaultPrevented).toBe(true);
    expect(onSelectPerson).toHaveBeenCalledWith("user-1");
  });

  it("keeps people reachable while agents fail to load, and reveals more on demand", () => {
    const people = Array.from({ length: 7 }, (_unused, index) => ({
      id: `user-${index + 1}`, name: `Person ${index + 1}`, image: null, preview: "Start a conversation", unread: 0,
    }));
    renderPicker({ people, error: new Error("agents down") });
    expect(document.body.textContent).toContain("Couldn’t load agents");
    expect(optionNames().slice(0, 4)).toEqual(["Person 1", "Person 2", "Person 3", "Person 4"]);
    const more = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent?.includes("Show 3 more people"))!;
    act(() => more.click());
    expect(optionNames().filter(Boolean)).toHaveLength(7);
  });

  it("keeps the work for a company of hundreds linear through search and Show more", async () => {
    const count = 400;
    const people = Array.from({ length: count }, (_unused, index) => ({
      id: `user-${index + 1}`, name: `Person ${index + 1}`, image: null, preview: "Start a conversation", unread: 0,
    }));
    // The picker lowers each name once for each search text, and mounts a few
    // entries at a time. The counter throws if a render that changes neither
    // the people nor the search filters again, or if the work grows with the
    // square of the list.
    const WORK_LIMIT = count * 3;
    let lowered = 0;
    const realLower = String.prototype.toLocaleLowerCase;
    const lowerSpy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string, ...args) {
      if (++lowered > WORK_LIMIT) throw new Error(`Exceeded linear work limit (${WORK_LIMIT})`);
      return realLower.apply(this, args as Parameters<typeof realLower>);
    });
    try {
      renderPicker({ people, agents: [] });
      const personOptions = () => optionNames().filter((name) => name.startsWith("Person"));
      expect(personOptions()).toHaveLength(4);
      const afterMount = lowered;

      // Show more adds a batch without filtering the list again.
      const more = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent?.includes("more people"))!;
      act(() => more().click());
      expect(personOptions()).toHaveLength(12);
      expect(lowered).toBe(afterMount);

      // A search filters the 400 names once: "person 39" matches 39 and 390 to 399.
      const input = document.body.querySelector<HTMLInputElement>("input")!;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setValue.call(input, "person 39");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(personOptions()).toHaveLength(11);
      expect(lowered).toBeGreaterThan(afterMount);
    } finally {
      lowerSpy.mockRestore();
    }
  });

  it("shows a failed read of the people with a retry", () => {
    const onRetry = vi.fn();
    renderPicker({ people: [], peopleFailure: { message: "offline", onRetry } });
    const alert = document.body.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Couldn’t load people. offline");
    act(() => alert.querySelector("button")!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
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
