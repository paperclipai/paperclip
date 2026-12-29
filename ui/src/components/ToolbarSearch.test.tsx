// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findPageSearchShortcutTarget, focusPageSearchShortcutTarget } from "@/lib/keyboardShortcuts";
import { ToolbarSearch } from "./ToolbarSearch";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function ExpandableHarness({ initialQuery = "", pageSearchTarget = false }: { initialQuery?: string; pageSearchTarget?: boolean }) {
  const [query, setQuery] = useState(initialQuery);
  return (
    <div>
      <ToolbarSearch
        expandable
        pageSearchTarget={pageSearchTarget}
        query={query}
        onQueryChange={setQuery}
        label="Search projects"
        placeholder="Search projects…"
      />
      <button type="button" data-testid="outside">Outside</button>
      <output data-testid="query-output">{query}</output>
    </div>
  );
}

describe("ToolbarSearch", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("starts collapsed as a borderless icon button and animates open with focus on click", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<ExpandableHarness />);
    });

    const wrapper = container.querySelector<HTMLDivElement>("[data-toolbar-search]");
    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]");
    const input = container.querySelector<HTMLInputElement>("input");

    expect(wrapper?.getAttribute("data-toolbar-search-expandable")).toBe("true");
    expect(wrapper?.getAttribute("data-expanded")).toBe("false");
    expect(trigger?.hasAttribute("data-toolbar-icon-bare")).toBe(true);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(input?.getAttribute("tabindex")).toBe("-1");

    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });

    expect(wrapper?.getAttribute("data-expanded")).toBe("true");
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(input);

    await act(async () => {
      root.unmount();
    });
  });

  it("stays expanded with a query, clears on Escape while keeping focus, and collapses on second Escape", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<ExpandableHarness initialQuery="alpha" />);
    });

    const wrapper = container.querySelector<HTMLDivElement>("[data-toolbar-search]");
    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]");
    const input = container.querySelector<HTMLInputElement>("input")!;
    const outside = container.querySelector<HTMLButtonElement>('[data-testid="outside"]')!;

    expect(wrapper?.getAttribute("data-expanded")).toBe("true");

    // Blurring while a query is active keeps it expanded.
    await act(async () => {
      input.focus();
      outside.focus();
      input.dispatchEvent(new FocusEvent("blur", { bubbles: true, relatedTarget: outside }));
    });
    expect(wrapper?.getAttribute("data-expanded")).toBe("true");

    // First Escape clears query and keeps field focused.
    await act(async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="query-output"]')?.textContent).toBe("");
    expect(wrapper?.getAttribute("data-expanded")).toBe("true");
    expect(document.activeElement).toBe(input);

    // Second Escape on empty query collapses and returns focus to trigger.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(wrapper?.getAttribute("data-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    await act(async () => {
      root.unmount();
    });
  });

  it("collapses on blur when the query is empty", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<ExpandableHarness />);
    });

    const wrapper = container.querySelector<HTMLDivElement>("[data-toolbar-search]");
    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]")!;
    const input = container.querySelector<HTMLInputElement>("input")!;
    const outside = container.querySelector<HTMLButtonElement>('[data-testid="outside"]')!;

    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    expect(wrapper?.getAttribute("data-expanded")).toBe("true");

    await act(async () => {
      outside.focus();
      input.dispatchEvent(new FocusEvent("blur", { bubbles: true, relatedTarget: outside }));
    });
    expect(wrapper?.getAttribute("data-expanded")).toBe("false");

    await act(async () => {
      root.unmount();
    });
  });

  it("is discoverable by the / page-search shortcut before expansion and focuses the input", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<ExpandableHarness pageSearchTarget />);
    });

    const wrapper = container.querySelector<HTMLDivElement>("[data-toolbar-search]")!;
    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]")!;
    const input = container.querySelector<HTMLInputElement>("input")!;
    vi.spyOn(trigger, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    vi.spyOn(input, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);

    expect(wrapper.getAttribute("data-expanded")).toBe("false");
    expect(findPageSearchShortcutTarget(container)).toBe(trigger);

    await act(async () => {
      expect(focusPageSearchShortcutTarget(container)).toBe(true);
      await Promise.resolve();
    });

    expect(wrapper.getAttribute("data-expanded")).toBe("true");
    expect(document.activeElement).toBe(input);
    expect(findPageSearchShortcutTarget(container)).toBe(input);

    await act(async () => {
      root.unmount();
    });
  });

  it("blurs page-search input on non-composing Enter while staying expanded with a query", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<ExpandableHarness initialQuery="bug" pageSearchTarget />);
    });

    const wrapper = container.querySelector<HTMLDivElement>("[data-toolbar-search]")!;
    const input = container.querySelector<HTMLInputElement>("input")!;

    await act(async () => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);

    // Composing Enter (IME) keeps focus.
    const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(composingEnter, "isComposing", { value: true });
    await act(async () => {
      input.dispatchEvent(composingEnter);
    });
    expect(document.activeElement).toBe(input);

    // Plain Enter blurs the input so list navigation shortcuts (j/k/arrows) resume,
    // while keeping the active query expanded.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).not.toBe(input);
    expect(wrapper.getAttribute("data-expanded")).toBe("true");

    await act(async () => {
      root.unmount();
    });
  });
});
