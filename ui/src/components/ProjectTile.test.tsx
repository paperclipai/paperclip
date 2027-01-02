// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectTile } from "./ProjectTile";
import { ProjectIconColorPicker } from "./ProjectIconColorPicker";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("ProjectTile", () => {
  it("renders a colored icon on a tinted color background for tile appearance", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<ProjectTile color="#ec4899" icon="sparkles" size="md" />);
      });
      const tile = container.querySelector<HTMLElement>('[data-project-tile-appearance="tile"]')!;
      expect(tile).not.toBeNull();
      expect(tile.className).not.toContain("text-white");
      expect(tile.style.color).toBe("rgb(236, 72, 153)");
      expect(tile.style.backgroundColor).toContain("color-mix");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders a bare colored icon without background for sidebar/inline xs size", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<ProjectTile color="#3b82f6" icon="rocket" size="xs" />);
      });
      const tile = container.querySelector<HTMLElement>('[data-project-tile-appearance="icon"]')!;
      expect(tile).not.toBeNull();
      expect(tile.style.color).toBe("rgb(59, 130, 246)");
      expect(tile.style.backgroundColor).toBe("");
      expect(tile.className).not.toContain("bg-muted");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("ProjectIconColorPicker", () => {
  it("stops wheel event propagation on the scrollable icon grid so modal dialog scroll-lock does not block trackpad scrolling", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const docWheelSpy = vi.fn();
    document.addEventListener("wheel", docWheelSpy);
    try {
      await act(async () => {
        root.render(
          <ProjectIconColorPicker
            icon="folder"
            color="#6366f1"
            onSelectIcon={vi.fn()}
            onSelectColor={vi.fn()}
            defaultOpen
          />,
        );
      });
      const grid = document.querySelector<HTMLElement>('[role="group"][aria-label="Project icons"]')!;
      expect(grid).not.toBeNull();
      Object.defineProperty(grid, "scrollHeight", { value: 400, configurable: true });
      Object.defineProperty(grid, "clientHeight", { value: 176, configurable: true });

      const firstIconButton = grid.querySelector("button")!;
      firstIconButton.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true }));

      expect(docWheelSpy).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("wheel", docWheelSpy);
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("filters icons by name, space-separated words, and domain keywords, and supports clearing search", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSelectIcon = vi.fn();
    try {
      await act(async () => {
        root.render(
          <ProjectIconColorPicker
            icon="folder"
            color="#6366f1"
            onSelectIcon={onSelectIcon}
            onSelectColor={vi.fn()}
            defaultOpen
          />,
        );
      });
      const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search icons"]')!;
      expect(searchInput).not.toBeNull();

      const setSearchValue = async (value: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, value);
          searchInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };

      // Keyword synonym search ("marketing" matches megaphone)
      await setSearchValue("marketing");
      expect(document.querySelector('button[aria-label="Select megaphone icon"]')).not.toBeNull();

      // Space-separated hyphenated name search ("piggy bank" matches piggy-bank)
      await setSearchValue("piggy bank");
      const piggyButton = document.querySelector<HTMLButtonElement>('button[aria-label="Select piggy-bank icon"]')!;
      expect(piggyButton).not.toBeNull();
      await act(async () => piggyButton.click());
      expect(onSelectIcon).toHaveBeenCalledWith("piggy-bank");

      // Clear search button resets filter
      const clearButton = document.querySelector<HTMLButtonElement>('button[aria-label="Clear icon search"]')!;
      expect(clearButton).not.toBeNull();
      await act(async () => clearButton.click());
      expect(searchInput.value).toBe("");
      expect(document.querySelector('button[aria-label="Select folder icon"]')).not.toBeNull();

      // Non-matching query shows empty state
      await setSearchValue("zzzz-no-such-icon");
      expect(document.body.textContent).toContain("No matching icons");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("caps initial mounted icon buttons and reveals more on scroll or Show more", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ProjectIconColorPicker
            icon="folder"
            color="#6366f1"
            onSelectIcon={vi.fn()}
            onSelectColor={vi.fn()}
            defaultOpen
          />,
        );
      });
      const grid = document.querySelector<HTMLElement>('[role="group"][aria-label="Project icons"]')!;
      const countIconButtons = () => grid.querySelectorAll('button[aria-label^="Select "]').length;

      expect(countIconButtons()).toBe(56);

      // Scrolling near the bottom reveals the next batch
      Object.defineProperty(grid, "scrollHeight", { value: 400, configurable: true });
      Object.defineProperty(grid, "clientHeight", { value: 224, configurable: true });
      Object.defineProperty(grid, "scrollTop", { value: 160, configurable: true });
      await act(async () => {
        grid.dispatchEvent(new Event("scroll", { bubbles: false }));
      });
      expect(countIconButtons()).toBe(112);

      // Clicking "Show more" reveals another batch
      const showMoreButton = Array.from(grid.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Show more"),
      )!;
      expect(showMoreButton).toBeDefined();
      await act(async () => {
        showMoreButton.click();
      });
      expect(countIconButtons()).toBe(168);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("clears the search query on Escape without closing the popover, then closes on a second Escape", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ProjectIconColorPicker
            icon="folder"
            color="#6366f1"
            onSelectIcon={vi.fn()}
            onSelectColor={vi.fn()}
            defaultOpen
          />,
        );
      });
      const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search icons"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "marketing");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(searchInput.value).toBe("marketing");

      // First Escape clears search and keeps the popover open
      await act(async () => {
        searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      const inputAfterFirstEscape = document.querySelector<HTMLInputElement>('input[aria-label="Search icons"]');
      expect(inputAfterFirstEscape).not.toBeNull();
      expect(inputAfterFirstEscape!.value).toBe("");

      // Second Escape with empty search closes the popover
      await act(async () => {
        inputAfterFirstEscape!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(document.querySelector('input[aria-label="Search icons"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
