// @vitest-environment jsdom
import { act } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskMessageScroller, type ScrollingHistory } from "./TaskMessageScroller";
import { TranscriptEntryFocusProvider } from "./TranscriptEntryFocus";
import { TaskChatScrollNavigation, TaskChatScrollReady } from "./scroll-navigation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("task transcript focus", () => {
  let container: HTMLDivElement;
  let root: Root;
  let onReview: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    onReview = vi.fn<() => void>();
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    act(() => root.unmount());
    container.remove();
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  function render(
    kind: boolean | "agent",
    scrollingHistory?: ScrollingHistory,
    entry?: { pathname: string; ready: boolean; visiblePath?: string; blocked?: boolean; startAtTitle?: boolean; restore?: boolean; hash?: string },
  ) {
    act(() => root.render(
      <TranscriptEntryFocusProvider pathname={entry?.pathname ?? "/PAP/issues"}>
        <TaskChatScrollNavigation.Provider value={entry ? { key: "entry", hash: entry.hash ?? "", startAtTitle: entry.startAtTitle, restore: entry.restore ?? false, pathname: entry.visiblePath ?? entry.pathname } : null}>
          <TaskChatScrollReady.Provider value={entry?.ready ?? true}>
            <TaskMessageScroller contentKey="fixture" transcriptKind={kind === true ? "task" : kind === "agent" ? "agent" : undefined} entryFocusBlocked={entry?.blocked} scrollingHistory={scrollingHistory}>
              <p>Saved findings</p>
              <a href="#report">Open report</a>
              <button type="button" onClick={onReview}><svg aria-hidden="true"><path /></svg>Review</button>
            </TaskMessageScroller>
          </TaskChatScrollReady.Provider>
        </TaskChatScrollNavigation.Provider>
        <textarea aria-label="Message" />
      </TranscriptEntryFocusProvider>,
    ));
    return container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
  }

  function click(target: Element, init: MouseEventInit = {}) {
    act(() => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...init })); });
  }

  it.each([24, 700])("holds the title on a fresh Tasks open and Back with %i pixels of overflow", (overflow) => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(300 + overflow);
    const entry = { pathname: "/PAP/issues/PAP-7", startAtTitle: true };
    render(true, undefined, { ...entry, ready: false });
    const scroller = render(true, undefined, { ...entry, ready: true });
    expect(scroller.scrollTop).toBe(0);
    expect(scroller.nextElementSibling?.getAttribute("aria-label")).toBe("Scroll to latest");
    act(() => root.render(null));
    const restored = render(true, undefined, { pathname: entry.pathname, ready: true, restore: true });
    expect(restored.scrollTop).toBe(0);
    const latest = container.querySelector<HTMLButtonElement>('button[aria-label="Scroll to latest"]')!;
    click(latest);
    expect(restored.scrollTop).toBeGreaterThan(0);
  });

  it("keeps a message link ahead of the initial title position", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
    const entry = { pathname: "/PAP/issues/PAP-7", startAtTitle: true, hash: "#report" };
    const scroller = render(true, undefined, { ...entry, ready: false });
    const target = scroller.querySelector("p")!;
    target.id = "report";
    scroller.scrollTop = 0;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 320, 100, 20));
    render(true, undefined, { ...entry, ready: true });
    expect(scroller.scrollTop).toBe(320);
  });

  it("opens a chat from an Inbox card at the card, even with older history not loaded (PAP-15194)", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2000);
    const entry = { pathname: "/PAP/chats/agent-1", hash: "#interaction-int-1" };
    const history = { hasMore: true, loading: false, load: vi.fn() };
    const scroller = render(false, history, { ...entry, ready: false });
    const target = scroller.querySelector("p")!;
    target.id = "interaction-int-1";
    scroller.scrollTop = 0;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 540, 100, 20));
    render(false, history, { ...entry, ready: true });
    expect(scroller.scrollTop).toBe(540);
    expect(history.load).not.toHaveBeenCalled();
  });

  it("exposes a stable named tab stop without pagination and keeps the existing chat semantics", () => {
    const scroller = render(true);
    expect(scroller.tabIndex).toBe(0);
    expect(scroller.getAttribute("role")).toBe("region");
    expect(scroller.getAttribute("aria-label")).toBe("Task conversation messages");
    expect(render(false).hasAttribute("tabindex")).toBe(false);
    expect(render(false, { hasMore: true, loading: false, load: vi.fn() }).getAttribute("aria-label")).toBe("Conversation messages");
  });

  it("gives a plain click to the transcript without changing the scroll offset", () => {
    const scroller = render(true);
    scroller.scrollTop = 320;
    const focus = vi.spyOn(scroller, "focus");
    click(scroller.querySelector("p")!);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(document.activeElement).toBe(scroller);
    expect(scroller.scrollTop).toBe(320);
  });

  it("does not take focus from nested actions, text selection, or the composer", () => {
    const scroller = render(true);
    const focus = vi.spyOn(scroller, "focus");
    const button = scroller.querySelector("button")!;
    const link = scroller.querySelector("a")!;
    link.focus();
    click(link);
    expect(document.activeElement).toBe(link);
    button.focus();
    click(button.querySelector("path")!);
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);

    const paragraph = scroller.querySelector("p")!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    selection.removeAllRanges();
    selection.addRange(range);
    click(paragraph);
    expect(selection.toString()).toBe("Saved findings");
    const composer = container.querySelector("textarea")!;
    composer.focus();
    click(composer);
    expect(document.activeElement).toBe(composer);
    expect(focus).not.toHaveBeenCalled();
  });

  it("silently focuses a matching Task transcript once on reveal without jumping", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/issues/PAP-7";
    const scroller = render(true, undefined, { pathname, ready: false });
    expect(document.activeElement).not.toBe(scroller);
    const focus = vi.spyOn(scroller, "focus");
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).toBe(scroller);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    const input = container.querySelector("textarea")!;
    input.focus();
    render(true, undefined, { pathname, ready: false });
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).toBe(input);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it.each(["pointerdown", "keydown", "wheel", "focusin"])("does not take focus after %s while the destination is loading", interaction => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/issues/PAP-7";
    const scroller = render(true, undefined, { pathname, ready: false });
    container.dispatchEvent(new Event(interaction, { bubbles: true }));
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).not.toBe(scroller);
  });

  it("ignores a stale task scroller, nested chat views and unrelated routes", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/issues/PAP-7";
    const scroller = render(true, undefined, { pathname, visiblePath: "/PAP/issues/PAP-8", ready: true });
    expect(document.activeElement).not.toBe(scroller);
    render(false, undefined, { pathname, ready: true });
    expect(document.activeElement).not.toBe(scroller);
    render("agent", undefined, { pathname: "/PAP/projects/one", visiblePath: "/PAP/chats/avery", ready: true });
    expect(document.activeElement).not.toBe(scroller);
  });

  it("hands off the main landmark fallback to a full Agent Chat", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const main = document.createElement("main");
    main.id = "main-content";
    main.tabIndex = -1;
    const pathname = "/PAP/chats/avery";
    const scroller = render("agent", undefined, { pathname, ready: false });
    container.append(main);
    main.focus();
    expect(document.activeElement).toBe(main);
    render("agent", undefined, { pathname, ready: true });
    expect(document.activeElement).toBe(scroller);
    expect(scroller.getAttribute("aria-label")).toBe("Conversation messages");
  });

  it.each(["task link", "task list shortcut", "inbox shortcut", "agent link"])("focuses the transcript on Enter for a %s without adding a viewport outline marker", kind => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const shortcut = kind.endsWith("shortcut");
    const source = kind === "agent link" ? "/PAP/chats" : kind === "inbox shortcut" ? "/PAP/inbox/mine" : "/PAP/issues";
    const pathname = kind === "agent link" ? "/PAP/chats/avery" : "/PAP/issues/PAP-7";
    window.history.replaceState(null, "", source);
    render(false, undefined, { pathname: source, ready: true });
    const link = document.createElement("a");
    link.href = pathname;
    container.append(link);
    const target = shortcut ? document.body : link;
    if (target === link) link.focus();
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    window.history.replaceState(null, "", pathname);
    const scroller = render(kind === "agent link" ? "agent" : true, undefined, { pathname, ready: true });
    expect(document.activeElement).toBe(scroller);
    expect(scroller.dataset.keyboardEntryFocus).toBeUndefined();
    expect(scroller.className).toContain("outline-none");
    expect(scroller.className).toContain("focus-visible:outline-none");
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(scroller);
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 80 }));
    expect(document.activeElement).toBe(scroller);
  });

  it("does not autofocus a transcript with a blocking card, even after it closes", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/chats/avery";
    const scroller = render("agent", undefined, { pathname, ready: true, blocked: true });
    expect(document.activeElement).not.toBe(scroller);
    render("agent", undefined, { pathname, ready: true, blocked: false });
    expect(document.activeElement).not.toBe(scroller);
  });

  it("keeps focus on the transcript across clicks, wheels, and scroll keys without adding an outline", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const scroller = render(true, undefined, { pathname: "/PAP/issues/PAP-7", ready: true });
    const wheel = () => scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 150 }));
    wheel();
    expect(document.activeElement).toBe(scroller);
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(scroller);
    const input = container.querySelector("textarea")!;
    input.focus();
    scroller.focus();
    expect(document.activeElement).toBe(scroller);
    expect(scroller.className).toContain("outline-none");
    expect(scroller.className).toContain("focus-visible:outline-none");
    wheel();
    expect(document.activeElement).toBe(scroller);
    input.focus();
    click(scroller.querySelector("p")!);
    expect(document.activeElement).toBe(scroller);
  });

  it("loads earlier messages from a wheel over a row that another component renders into the transcript", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const load = vi.fn();
    const row = document.createElement("div");
    act(() => root.render(<>
      <TaskMessageScroller contentKey="fixture" transcriptKind="agent" scrollingHistory={{ hasMore: true, loading: false, load }}>
        <div ref={(host) => { host?.append(row); }} />
      </TaskMessageScroller>
      {createPortal(<p>Message of another conversation</p>, row)}
    </>));
    row.querySelector("p")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -80 }));
    await act(async () => { await Promise.resolve(); });
    expect(load).toHaveBeenCalledOnce();
  });

  it("keeps the transcript scroller free of focus-ring border classes across task and chat modes", () => {
    for (const kind of [true, "agent"] as const) {
      const scroller = render(kind);
      expect(scroller.className).toContain("outline-none");
      expect(scroller.className).toContain("focus-visible:outline-none");
      expect(scroller.className).not.toContain("outline-ring");
      expect(scroller.className).not.toContain("outline-2");
    }
    const paginatedOnly = render(false, { hasMore: true, loading: false, load: vi.fn() });
    expect(paginatedOnly.className).toContain("outline-none");
    expect(paginatedOnly.className).toContain("focus-visible:outline-none");
  });

  it("only uses scroll keys on the task region to signal earlier history", async () => {
    const load = vi.fn();
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const scroller = render(true, { hasMore: true, loading: false, load });
    const keydown = async (target: Element) => {
      await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })); });
    };
    await keydown(scroller.querySelector("button")!);
    expect(load).not.toHaveBeenCalled();
    await keydown(scroller);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("scrolls to and briefly highlights a deep-linked chat message once ready", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1800);
      const commentId = "6f1c1c52-0a5e-4c39-9f0e-0f4b8d1c2a77";
      const entry = { pathname: "/PAP/chats/mayer", hash: `#comment-${commentId}` };
      const scroller = render("agent", undefined, { ...entry, ready: false });
      const target = scroller.querySelector("p")!;
      target.id = `comment-${commentId}`;
      scroller.scrollTop = 0;
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 480, 100, 20));
      expect(target.dataset.deepLinkHighlighted).toBeUndefined();

      render("agent", undefined, { ...entry, ready: true });
      expect(scroller.scrollTop).toBe(480);
      expect(target.dataset.deepLinkHighlighted).toBe("true");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_200);
      });
      expect(target.dataset.deepLinkHighlighted).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("scrolls to the matching anchor inside its own scroller even when an earlier pane has the same ID", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1800);
    const duplicate = document.createElement("div");
    duplicate.id = "interaction-shared-1";
    document.body.prepend(duplicate);
    try {
      const entry = { pathname: "/PAP/issues/PAP-15871", hash: "#interaction-shared-1" };
      const scroller = render("agent", undefined, { ...entry, ready: false });
      const target = scroller.querySelector("p")!;
      target.id = "interaction-shared-1";
      scroller.scrollTop = 0;
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 520, 100, 20));

      render("agent", undefined, { ...entry, ready: true });
      expect(scroller.scrollTop).toBe(520);
    } finally {
      duplicate.remove();
    }
  });
});
