// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { saveDiffLineWrap } from "@/lib/diff-line-wrap";
import { TaskChatDiffView } from "./TaskChatDiffView";
import type { TaskChatDiffLine } from "./task-chat-model";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_LINES: TaskChatDiffLine[] = [
  { kind: "file", text: "ui/src/components/task-chat/TaskChatDiffView.tsx" },
  { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
  {
    kind: "remove",
    text: "const longLine = 'before value with lots of text that would overflow horizontally';",
  },
  {
    kind: "add",
    text: "const longLine = 'after value with lots of text that should wrap cleanly when enabled';",
  },
];

describe("TaskChatDiffView", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.diffLineWrap);
    saveDiffLineWrap(false);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.diffLineWrap);
  });

  function render(node: React.ReactNode) {
    root = createRoot(container);
    act(() => {
      root!.render(node);
    });
  }

  it("toggles line wrap, persists the client-side preference, and syncs across diff views", () => {
    render(
      <div>
        <TaskChatDiffView lines={SAMPLE_LINES} />
        <TaskChatDiffView lines={SAMPLE_LINES} />
      </div>,
    );

    const views = Array.from(container.querySelectorAll('[data-testid="task-chat-diff-view"]'));
    const toggles = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="diff-line-wrap-toggle"]'));
    expect(views).toHaveLength(2);
    expect(toggles).toHaveLength(2);

    expect(views[0]?.getAttribute("data-wrap-lines")).toBe("false");
    expect(toggles[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("table")?.className).not.toContain("table-fixed");

    act(() => {
      toggles[0]!.click();
    });

    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.diffLineWrap)).toBe("true");
    for (const view of views) {
      expect(view.getAttribute("data-wrap-lines")).toBe("true");
      expect(view.querySelector("table")?.className).toContain("table-fixed");
      expect(view.querySelector("colgroup")).not.toBeNull();
      const codeCells = Array.from(view.querySelectorAll("tbody tr td:last-child"));
      expect(codeCells.at(-1)?.className).toContain("whitespace-pre-wrap");
      expect(codeCells.at(-1)?.className).toContain("wrap-anywhere");
    }
    for (const toggle of toggles) {
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
    }

    // Unmount and remount to confirm the saved preference is restored.
    act(() => root!.unmount());
    root = null;
    render(<TaskChatDiffView lines={SAMPLE_LINES} />);
    expect(
      container.querySelector('[data-testid="task-chat-diff-view"]')?.getAttribute("data-wrap-lines"),
    ).toBe("true");
    expect(
      container.querySelector('[data-testid="diff-line-wrap-toggle"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("can hide the inline wrap toggle while still honoring the persisted preference", () => {
    saveDiffLineWrap(true);
    render(<TaskChatDiffView lines={SAMPLE_LINES} showWrapToggle={false} />);

    expect(container.querySelector('[data-testid="diff-line-wrap-toggle"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="task-chat-diff-view"]')?.getAttribute("data-wrap-lines"),
    ).toBe("true");
  });
});
