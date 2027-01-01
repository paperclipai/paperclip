// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { ChatShareMessageButton } from "./ChatShareMessageButton";
import { ChatShareRow, ChatShareSelectionHeader } from "./ChatShareRows";
import { TaskChatComposerDock } from "../task-chat/TaskChatComposerDock";
import { ChatShareDock, ChatShareDockHost, ChatShareScope } from "./ChatShareThread";
import { ChatShareSelectionProvider, useChatShareSelection } from "./selection";

vi.mock("@/hooks/useChatSharingEnabled", () => ({ useChatSharingEnabled: () => true }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const ITEMS: TaskChatItem[] = [1, 2, 3].map((n) => ({ id: id(n), kind: "message", author: "agent", authorName: `Agent ${n}`, text: `Message ${n}` }));

function Thread({ provider, mobile = false }: { provider: boolean; mobile?: boolean }) {
  const body = (
    <>
      <ChatShareSelectionHeader />
      {ITEMS.map((item) => (
        <ChatShareRow key={item.id} item={item}>
          <p>{item.kind === "message" ? item.text : null}</p>
          <ChatShareMessageButton itemId={item.id} />
        </ChatShareRow>
      ))}
      <ChatShareDock companyId="c1" issueId="i1" currentUserId="u1" mobile={mobile} streamlined attachments={[]} />
    </>
  );
  return provider ? <ChatShareSelectionProvider items={ITEMS}>{body}</ChatShareSelectionProvider> : body;
}

describe("chat share thread", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  const mount = (provider: boolean, mobile = false) => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Thread provider={provider} mobile={mobile} />));
    return container;
  };
  const click = (element: Element | null | undefined, init: MouseEventInit = {}) =>
    act(() => {
      element!.dispatchEvent(new MouseEvent("click", { bubbles: true, ...init }));
    });
  // The copy tests replace these two; each test gets the originals back.
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const execCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
  const restore = (target: object, name: string, original: PropertyDescriptor | undefined) => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  };
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    container = root = null;
    restore(navigator, "clipboard", clipboard);
    restore(document, "execCommand", execCommand);
  });

  it("keeps the composer dock a direct child of the thread, and hides it in place while sharing", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(
      <ChatShareSelectionProvider items={ITEMS}>
        <div data-testid="task-chat-thread" data-takeover-scroll-scrub="true" className="coordinator-workspace">
          <ChatShareSelectionHeader />
          <ChatShareRow item={ITEMS[0]!}><ChatShareMessageButton itemId={ITEMS[0]!.id} /></ChatShareRow>
          <ChatShareDockHost companyId="c1" issueId="i1" currentUserId="u1" mobile={false} streamlined attachments={[]}>
            {(hidden) => (
              <TaskChatComposerDock mobile={false} streamlined hidden={hidden}><textarea aria-label="Draft" defaultValue="" /></TaskChatComposerDock>
            )}
          </ChatShareDockHost>
        </div>
      </ChatShareSelectionProvider>,
    ));
    const view = container;
    // The dock's layout rules select it as a direct child of the thread.
    const docks = () => [...view.querySelectorAll('[data-testid="task-chat-thread"] > [data-testid="task-chat-composer-dock"]')];
    expect(docks()).toHaveLength(1);
    const draft = view.querySelector("textarea")!;
    draft.value = "half a thought";

    click(view.querySelector('button[aria-label="Share message"]'));
    expect(docks()).toHaveLength(2);
    expect(docks()[0]!.classList.contains("hidden")).toBe(true);
    expect(docks()[1]!.querySelector("[role=toolbar]")).not.toBeNull();
    // The selection actions stay on screen when a scroll hides the mobile navigation bar.
    expect(docks()[1]!.getAttribute("data-dock-pinned")).toBe("true");
    expect(docks()[0]!.hasAttribute("data-dock-pinned")).toBe(false);
    // The share dock reports its height even while an open question holds the thread's sizing flag.
    expect(view.querySelector<HTMLElement>('[data-testid="task-chat-thread"]')!.style.getPropertyValue("--task-composer-dock-height")).not.toBe("");
    // The composer was not remounted: the same element still holds the draft.
    expect(view.querySelector("textarea")).toBe(draft);
    expect(draft.value).toBe("half a thought");

    click([...view.querySelectorAll("button")].find((button) => button.textContent === "Cancel"));
    expect(docks()).toHaveLength(1);
    expect(docks()[0]!.classList.contains("hidden")).toBe(false);
  });

  it("selects only the rows the thread displays, not a message folded into the failure beside it", () => {
    const recovery: TaskChatItem = {
      id: id(8), kind: "message", author: "system", text: "Paperclip retried continuation, but it still has no live execution path.",
      presentation: { kind: "system_notice", title: "No live execution path", tone: "danger", detailsDefaultOpen: false },
    };
    const failed: TaskChatItem = { id: "failure", kind: "marker", variant: "interrupted", label: "Run failed", runId: "run-1" };
    let rows: string[] = [];
    let picked: string[] = [];
    let selectAll: () => void = () => {};
    function Probe() {
      const selection = useChatShareSelection()!;
      rows = selection.rows.map((row) => row.id);
      picked = selection.picked.map((row) => row.id);
      selectAll = selection.selectAll;
      return null;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    // The thread shows the first message and the failure; the recovery message is folded away.
    act(() => root!.render(<ChatShareScope items={[ITEMS[0]!, recovery, failed]}><Probe /></ChatShareScope>));
    expect(rows).toEqual([ITEMS[0]!.id]);
    act(() => selectAll());
    expect(picked).toEqual([ITEMS[0]!.id]);
  });

  it("offers no selection where the thread cannot show the selection controls", () => {
    let offered: boolean | null = null;
    function Probe() {
      offered = useChatShareSelection() !== null;
      return null;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<ChatShareScope items={ITEMS}><Probe /></ChatShareScope>));
    expect(offered).toBe(true);
    // A project chat lane draws its messages and its composer in another place.
    act(() => root!.render(<ChatShareScope items={ITEMS} unsupported><Probe /></ChatShareScope>));
    expect(offered).toBe(false);
  });

  it("adds nothing to the thread without the selection provider", () => {
    const view = mount(false);
    expect(view.querySelectorAll("button")).toHaveLength(0);
    expect(view.querySelectorAll("[role=checkbox]")).toHaveLength(0);
    expect(view.textContent).toBe("Message 1Message 2Message 3");
  });

  it("enters selection from a message's share icon with that message picked", () => {
    const view = mount(true);
    expect(view.querySelectorAll('button[aria-label="Share message"]')).toHaveLength(3);
    expect(view.querySelector("[data-testid=chat-share-selection-header]")).toBeNull();

    click(view.querySelectorAll('button[aria-label="Share message"]')[1]);
    const boxes = () => [...view.querySelectorAll("[role=checkbox]")].map((box) => box.getAttribute("aria-checked"));
    expect(boxes()).toEqual(["false", "true", "false"]);
    expect(view.querySelector("[data-testid=chat-share-selection-header]")?.textContent).toContain("1 selected");
    expect(view.querySelector('[role=toolbar][aria-label="Selected messages"]')?.textContent).toContain("1 message");

    click(view.querySelectorAll("[role=checkbox]")[2]);
    expect(boxes()).toEqual(["false", "true", "true"]);
    click([...view.querySelectorAll("button")].find((button) => button.textContent === "Select all"));
    expect(boxes()).toEqual(["true", "true", "true"]);
    click([...view.querySelectorAll("button")].find((button) => button.textContent === "Cancel"));
    expect(view.querySelectorAll("[role=checkbox]")).toHaveLength(0);
  });

  it("keeps a message mounted when selection starts and ends", () => {
    const view = mount(true);
    const first = view.querySelector("p");
    click(view.querySelectorAll('button[aria-label="Share message"]')[1]);
    expect(view.querySelector("p")).toBe(first);
    click([...view.querySelectorAll("button")].find((button) => button.textContent === "Cancel"));
    expect(view.querySelector("p")).toBe(first);
  });

  it("answers row membership without scanning the thread, at a long chat's size", () => {
    const many: TaskChatItem[] = Array.from({ length: 800 }, (_, index) => ({
      id: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`,
      kind: "message",
      author: "agent",
      authorName: "Agent",
      text: `Message ${index}`,
    }));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <ChatShareSelectionProvider items={many}>
          <ChatShareSelectionHeader />
          {many.map((item) => (
            <ChatShareRow key={item.id} item={item}>
              <ChatShareMessageButton itemId={item.id} />
            </ChatShareRow>
          ))}
        </ChatShareSelectionProvider>,
      ),
    );
    click(container.querySelectorAll('button[aria-label="Share message"]')[400]);

    // Every row re-renders on a toggle. A scan per row would walk the whole
    // thread 800 times; a set lookup walks it not at all.
    const scans = { count: 0 };
    const methods = ["some", "includes", "indexOf", "find", "findIndex"] as const;
    const originals = methods.map((name) => Array.prototype[name]);
    methods.forEach((name, index) => {
      (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]) {
        if (this.length >= many.length) scans.count += 1;
        return (originals[index] as (...inner: unknown[]) => unknown).apply(this, args);
      };
    });
    try {
      click(container.querySelectorAll("[role=checkbox]")[10]);
    } finally {
      methods.forEach((name, index) => {
        (Array.prototype as unknown as Record<string, unknown>)[name] = originals[index];
      });
    }
    expect(container.querySelectorAll('[role=checkbox][aria-checked="true"]')).toHaveLength(2);
    expect(scans.count).toBeLessThan(10);
  });

  it("picks the range between two rows on shift-click and copies it as text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = mount(true);
    click(view.querySelectorAll('button[aria-label="Share message"]')[0]);
    click(view.querySelectorAll("[role=checkbox]")[2], { shiftKey: true });
    expect([...view.querySelectorAll("[role=checkbox]")].map((box) => box.getAttribute("aria-checked"))).toEqual(["true", "true", "true"]);
    await act(async () => {
      [...view.querySelectorAll("button")].find((button) => button.textContent === "Copy")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(writeText).toHaveBeenCalledWith("**Agent 1**\n\nMessage 1\n\n---\n\n**Agent 2**\n\nMessage 2\n\n---\n\n**Agent 3**\n\nMessage 3");
  });

  it("says so when the browser refuses the copy", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: vi.fn().mockReturnValue(false), configurable: true });
    for (const mobile of [false, true]) {
      const view = mount(true, mobile);
      click(view.querySelectorAll('button[aria-label="Share message"]')[0]);
      await act(async () => {
        [...view.querySelectorAll("button")].find((button) => button.textContent === "Copy")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(view.querySelector('[role="toolbar"] [role="status"]')!.textContent).toBe("Couldn’t copy");
      act(() => root?.unmount());
      view.remove();
    }
  });
});
