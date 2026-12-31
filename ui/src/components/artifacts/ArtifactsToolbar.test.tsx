// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactLayoutToggle, ArtifactsToolbar, type ArtifactsLayout } from "./ArtifactsToolbar";
import { ArtifactsV1Filters, type ArtifactsV1View } from "./v1/ArtifactsV1Filters";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const indexCss = readFileSync(resolve(import.meta.dirname, "../../index.css"), "utf8");

describe("ArtifactsToolbar layout and filters", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders filter tabs before search, filter, and layout controls in one toolbar container", () => {
    flushSync(() => {
      root.render(
        <ArtifactsToolbar
          query=""
          onQueryChange={vi.fn()}
          groupBy="task"
          onGroupByChange={vi.fn()}
          kind="all"
          onKindChange={vi.fn()}
          filters={<ArtifactsV1Filters view="tasks" onViewChange={vi.fn()} />}
          viewControls={<ArtifactLayoutToggle layout="grid" onLayoutChange={vi.fn()} />}
          filterPopover={{
            projects: [{ id: "proj-1", name: "Alpha" }],
            agents: [{ id: "agent-1", name: "Builder" }],
            onProjectIdChange: vi.fn(),
            onAgentIdChange: vi.fn(),
            onClear: vi.fn(),
          }}
        />,
      );
    });

    const toolbar = container.querySelector('[data-canonical-toolbar="artifacts"]');
    expect(toolbar).not.toBeNull();
    const children = Array.from(toolbar!.children);
    expect(children).toHaveLength(2);
    expect(children[0]!.matches('[data-canonical-tabs="standard"]')).toBe(true);
    expect(children[1]!.classList.contains("design-toolbar-controls")).toBe(true);

    const controls = children[1]!;
    expect(controls.querySelector('[data-toolbar-search]')).not.toBeNull();
    expect(controls.querySelector("[data-artifacts-filter]")).not.toBeNull();
    expect(controls.querySelector('[data-testid="artifact-layout-toggle"]')).not.toBeNull();
  });

  it("opens the filter popover, selects project and agent filters, shows active badge, and clears them", () => {
    const onOpenChange = vi.fn();

    function Harness() {
      const [view, setView] = useState<ArtifactsV1View>("tasks");
      const [layout, setLayout] = useState<ArtifactsLayout>("grid");
      const [projectId, setProjectId] = useState<string | undefined>();
      const [agentId, setAgentId] = useState<string | undefined>();
      return (
        <ArtifactsToolbar
          query=""
          onQueryChange={vi.fn()}
          groupBy={view === "tasks" ? "task" : "none"}
          onGroupByChange={vi.fn()}
          kind={view === "tasks" ? "all" : view}
          onKindChange={vi.fn()}
          filters={<ArtifactsV1Filters view={view} onViewChange={setView} />}
          viewControls={<ArtifactLayoutToggle layout={layout} onLayoutChange={setLayout} />}
          filterPopover={{
            projectId,
            onProjectIdChange: setProjectId,
            agentId,
            onAgentIdChange: setAgentId,
            projects: [
              { id: "proj-1", name: "Alpha" },
              { id: "proj-2", name: "Beta" },
            ],
            agents: [
              { id: "agent-1", name: "Builder" },
              { id: "agent-2", name: "Reviewer" },
            ],
            onClear: () => {
              setProjectId(undefined);
              setAgentId(undefined);
            },
            onOpenChange,
          }}
        />
      );
    }

    flushSync(() => {
      root.render(<Harness />);
    });

    const filterTrigger = container.querySelector<HTMLButtonElement>("[data-artifacts-filter]");
    expect(filterTrigger).not.toBeNull();
    expect(filterTrigger!.dataset.active).toBe("false");
    expect(filterTrigger!.getAttribute("aria-label")).toBe("Filter artifacts");

    flushSync(() => {
      filterTrigger!.click();
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);

    const alphaCheckbox = document.body.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="Alpha"]');
    const builderCheckbox = document.body.querySelector<HTMLButtonElement>('button[role="checkbox"][aria-label="Builder"]');
    expect(alphaCheckbox).not.toBeNull();
    expect(builderCheckbox).not.toBeNull();

    flushSync(() => {
      alphaCheckbox!.click();
    });
    expect(filterTrigger!.dataset.active).toBe("true");
    expect(filterTrigger!.getAttribute("aria-label")).toBe("Filter artifacts (1)");
    expect(filterTrigger!.textContent).toContain("1");

    flushSync(() => {
      builderCheckbox!.click();
    });
    expect(filterTrigger!.getAttribute("aria-label")).toBe("Filter artifacts (2)");
    expect(filterTrigger!.textContent).toContain("2");

    const clearButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === "Clear",
    );
    expect(clearButton).toBeTruthy();

    flushSync(() => {
      clearButton!.click();
    });
    expect(filterTrigger!.dataset.active).toBe("false");
    expect(filterTrigger!.getAttribute("aria-label")).toBe("Filter artifacts");
  });

  it("defines single-row desktop and wrapping/scrollable mobile layout rules in index.css", () => {
    expect(indexCss).toMatch(
      /\[data-canonical-toolbar="artifacts"\]\s*\{[^}]*width:\s*100%;[^}]*justify-content:\s*space-between;[^}]*align-items:\s*center;/s,
    );
    expect(indexCss).toMatch(
      /\[data-canonical-toolbar="artifacts"\]\s+\[data-canonical-tabs\]\.canonical-tab-list\s*\{[^}]*flex:\s*0 0 auto;[^}]*flex-wrap:\s*nowrap;[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/s,
    );
    expect(indexCss).toMatch(
      /\[data-canonical-toolbar="artifacts"\]\s+\.design-toolbar-controls\s*\{[^}]*margin-inline-start:\s*auto;[^}]*flex-wrap:\s*nowrap;/s,
    );
    expect(indexCss).toMatch(
      /@media\s*\(\s*width\s*<\s*48rem\s*\)\s*\{[^}]*\[data-canonical-toolbar="artifacts"\]\s+\.design-toolbar-controls:has\(\[data-toolbar-search\]\[data-expanded="true"\]\)\s*\{[^}]*width:\s*100%;/s,
    );
  });
});
