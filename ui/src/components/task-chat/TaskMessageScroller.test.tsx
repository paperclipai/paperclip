// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskMessageScroller, type ScrollingHistory } from "./TaskMessageScroller";
import { requestTaskListEntryFocus } from "./task-list-entry-focus";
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
    window.dispatchEvent(new Event("pagehide"));
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function render(
    taskTranscript: boolean,
    scrollingHistory?: ScrollingHistory,
    entry?: { pathname: string; ready: boolean },
  ) {
    act(() => root.render(
      <>
        <TaskChatScrollNavigation.Provider value={entry ? { key: "entry", hash: "", restore: false, listEntryPath: entry.pathname } : null}>
          <TaskChatScrollReady.Provider value={entry?.ready ?? true}>
            <TaskMessageScroller contentKey="fixture" taskTranscript={taskTranscript} scrollingHistory={scrollingHistory}>
              <p>Saved findings</p>
              <a href="#report">Open report</a>
              <button type="button" onClick={onReview}><svg aria-hidden="true"><path /></svg>Review</button>
            </TaskMessageScroller>
          </TaskChatScrollReady.Provider>
        </TaskChatScrollNavigation.Provider>
        <textarea aria-label="Message" />
      </>,
    ));
    return container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
  }

  function click(target: Element, init: MouseEventInit = {}) {
    act(() => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...init })); });
  }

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

  function openTaskFromList(pathname: string, modified = false) {
    const link = document.createElement("a");
    link.href = pathname;
    container.append(link);
    requestTaskListEntryFocus({
      currentTarget: link, defaultPrevented: false, button: 0,
      altKey: false, ctrlKey: false, metaKey: modified, shiftKey: false,
    });
  }

  it("focuses the matching Task transcript once on reveal without moving its scroll position", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/issues/PAP-7";
    openTaskFromList(pathname);
    const scroller = render(true, undefined, { pathname, ready: false });
    expect(document.activeElement).not.toBe(scroller);
    const focus = vi.spyOn(scroller, "focus");
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).toBe(scroller);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(scroller.dataset.taskEntryFocused).toBe("true");
    const input = container.querySelector("textarea")!;
    input.focus();
    expect(scroller.dataset.taskEntryFocused).toBeUndefined();
    render(true, undefined, { pathname, ready: false });
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).toBe(input);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it.each(["pointerdown", "keydown", "wheel", "focusin"])("does not take focus after %s while the destination is loading", interaction => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/issues/PAP-7";
    openTaskFromList(pathname);
    const scroller = render(true, undefined, { pathname, ready: false });
    container.dispatchEvent(new Event(interaction, { bubbles: true }));
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).not.toBe(scroller);
  });

  it("does not autofocus a deep link, modified click, unrelated route, or Agent Chat", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    const pathname = "/PAP/issues/PAP-7";
    const scroller = render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).not.toBe(scroller);
    openTaskFromList(pathname, true);
    render(true, undefined, { pathname, ready: false });
    expect(render(true, undefined, { pathname, ready: true })).toBe(scroller);
    expect(document.activeElement).not.toBe(scroller);
    openTaskFromList("/PAP/issues/PAP-8");
    render(true, undefined, { pathname, ready: false });
    render(true, undefined, { pathname, ready: true });
    expect(document.activeElement).not.toBe(scroller);
    openTaskFromList(pathname);
    render(false, undefined, { pathname, ready: false });
    render(false, undefined, { pathname, ready: true });
    expect(document.activeElement).not.toBe(scroller);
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
});
