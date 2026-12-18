// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskMessageScroller, type ScrollingHistory } from "./TaskMessageScroller";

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
    vi.restoreAllMocks();
  });

  function render(taskTranscript: boolean, scrollingHistory?: ScrollingHistory) {
    act(() => root.render(
      <>
        <TaskMessageScroller contentKey="fixture" taskTranscript={taskTranscript} scrollingHistory={scrollingHistory}>
          <p>Saved findings</p>
          <a href="#report">Open report</a>
          <button type="button" onClick={onReview}><svg aria-hidden="true"><path /></svg>Review</button>
        </TaskMessageScroller>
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
