// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SortablePinnedList,
  SortablePinnedRow,
  resetSortablePinnedDndForTests,
} from "./PinnedNavigationList";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

describe("SortablePinnedList", () => {
  afterEach(() => {
    resetSortablePinnedDndForTests();
    vi.clearAllMocks();
  });

  it("keeps row links mounted when focusing links and preserves keyboard focus when activating reorder on the drag handle", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onReorder = vi.fn();

    try {
      await act(async () => {
        root.render(
          <SortablePinnedList keys={["a", "b"]} onReorder={onReorder}>
            <SortablePinnedRow id="a" label="Alpha" handleClassName="" handleIconClassName="">
              <a href="/a">Alpha</a>
            </SortablePinnedRow>
            <SortablePinnedRow id="b" label="Beta" handleClassName="" handleIconClassName="">
              <a href="/b">Beta</a>
            </SortablePinnedRow>
          </SortablePinnedList>,
        );
      });

      const linkBefore = container.querySelector<HTMLAnchorElement>('a[href="/a"]')!;
      await act(async () => {
        linkBefore.focus();
      });
      // Focusing a row link must not swap/unmount the row.
      expect(container.querySelector('a[href="/a"]')).toBe(linkBefore);
      expect(document.activeElement).toBe(linkBefore);

      // Focusing the drag handle activates the lazy DnD module and preserves focus on the handle.
      const handleBefore = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Reorder pinned Alpha"]',
      )!;
      await act(async () => {
        handleBefore.focus();
      });

      await vi.waitFor(() => {
        const handleAfter = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Reorder pinned Alpha"]',
        );
        expect(handleAfter?.getAttribute("aria-roledescription")).toBe("sortable");
        expect(document.activeElement).toBe(handleAfter);
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
