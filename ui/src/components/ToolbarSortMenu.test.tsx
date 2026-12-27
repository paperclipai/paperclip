// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolbarSortMenu, type ToolbarSortDirection, type ToolbarSortOption } from "./ToolbarSortMenu";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type DemoField = "name" | "updated" | "created";

const OPTIONS: ReadonlyArray<ToolbarSortOption<DemoField>> = [
  { field: "name", label: "Name", defaultDirection: "asc" },
  { field: "updated", label: "Updated", defaultDirection: "desc" },
  { field: "created", label: "Created", defaultDirection: "desc" },
];

function SortHarness() {
  const [field, setField] = useState<DemoField>("name");
  const [direction, setDirection] = useState<ToolbarSortDirection>("asc");
  return (
    <div>
      <ToolbarSortMenu
        options={OPTIONS}
        field={field}
        direction={direction}
        onChange={(nextField, nextDirection) => {
          setField(nextField);
          setDirection(nextDirection);
        }}
        label="Sort projects"
      />
      <output data-testid="sort-output">{`${field}:${direction}`}</output>
    </div>
  );
}

describe("ToolbarSortMenu", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("renders a borderless icon trigger and opens sort options on click", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<SortHarness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-sort-trigger]");
    expect(trigger).not.toBeNull();
    expect(trigger?.hasAttribute("data-toolbar-icon-bare")).toBe(true);
    expect(trigger?.textContent?.trim()).toBe("");
    expect(trigger?.getAttribute("aria-label")).toBe("Sort projects: Name (ascending)");

    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });

    const buttons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Sort projects"] button'));
    expect(buttons.map((b) => b.textContent)).toEqual(["NameAsc", "Updated", "Created"]);

    // Clicking active field toggles direction to desc.
    await act(async () => {
      buttons[0]?.click();
    });
    expect(container.querySelector('[data-testid="sort-output"]')?.textContent).toBe("name:desc");

    // Clicking another field uses its defaultDirection ("desc").
    await act(async () => {
      buttons[1]?.click();
    });
    expect(container.querySelector('[data-testid="sort-output"]')?.textContent).toBe("updated:desc");

    await act(async () => {
      root.unmount();
    });
  });
});
