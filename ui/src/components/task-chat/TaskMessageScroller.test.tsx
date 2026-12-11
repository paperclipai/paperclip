// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskMessageScroller } from "./TaskMessageScroller";

describe("TaskMessageScroller keyboard access", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(scrollingHistory?: { hasMore: boolean; loading: boolean; load: () => unknown }) {
    act(() => {
      root.render(
        <MemoryRouter>
          <TaskMessageScroller contentKey="a" scrollingHistory={scrollingHistory}>
            <p>message</p>
          </TaskMessageScroller>
        </MemoryRouter>,
      );
    });
    return container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
  }

  it("can take focus when the conversation has no earlier history", () => {
    const scroller = render();
    expect(scroller.tabIndex).toBe(0);
    scroller.focus();
    expect(document.activeElement).toBe(scroller);
  });

  it("can take focus when earlier history is available", () => {
    const scroller = render({ hasMore: true, loading: false, load: () => undefined });
    expect(scroller.tabIndex).toBe(0);
    expect(scroller.getAttribute("role")).toBe("region");
    expect(scroller.getAttribute("aria-label")).toBe("Conversation messages");
  });

  it("names the scroll region for assistive technology", () => {
    const scroller = render();
    expect(scroller.getAttribute("role")).toBe("region");
    expect(scroller.getAttribute("aria-label")).toBe("Conversation messages");
  });
});
