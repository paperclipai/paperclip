// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { LazyHoverTooltip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import * as refresh from "@/lib/ui-refresh";
import { IssueRow } from "./IssueRow";
import { InboxIssueTrailingColumns } from "./IssueColumns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "TST" },
    companies: [{ id: "company-1", issuePrefix: "TST" }],
  }),
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    companyId: "company-1",
    identifier: "TST-1",
    title: "Investigate render cost",
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: null,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    projectId: null,
    parentId: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    ...overrides,
  } as Issue;
}

function createPointerEvent(type: string, pointerType: string): Event {
  const event = new MouseEvent(type, { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType, configurable: true });
  return event;
}

describe("IssueRow and IssueColumns lazy hover tooltips", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("unmounts the lazy trigger on Escape in Legacy UI", async () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(false);
    await act(async () => {
      root.render(<TooltipProvider>
        <LazyHoverTooltip content="Todo"><button>Task</button></LazyHoverTooltip>
      </TooltipProvider>);
    });
    await act(async () => {
      container.querySelector("button")!.dispatchEvent(createPointerEvent("pointerover", "mouse"));
    });
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
  });

  it("keeps one tooltip when moving from a focused control across task rows", async () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(true);
    await act(async () => {
      root.render(
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <TooltipTrigger>Layout</TooltipTrigger>
            <TooltipContent>List view</TooltipContent>
          </Tooltip>
          <LazyHoverTooltip content="In Review"><button>First task</button></LazyHoverTooltip>
          <LazyHoverTooltip content="Todo"><button>Second task</button></LazyHoverTooltip>
        </TooltipProvider>,
      );
    });

    const openTips = () => Array.from(document.querySelectorAll('[role="tooltip"]'), tip => tip.textContent);
    const control = container.querySelector("button")!;
    await act(async () => { control.focus(); });
    expect(openTips()).toEqual(["List view"]);

    for (const [index, label] of [[1, "In Review"], [2, "Todo"]] as const) {
      await act(async () => {
        container.querySelectorAll("button")[index]!.dispatchEvent(createPointerEvent("pointerover", "mouse"));
      });
      expect(openTips()).toEqual([label]);
      expect(document.activeElement).toBe(control);
    }
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(openTips()).toEqual([]);
  });

  it("dismisses on a single pointer exit and keeps the trigger stable through Escape and click", async () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(true);
    const onClick = vi.fn();
    await act(async () => {
      root.render(
        <TooltipProvider>
          <LazyHoverTooltip content="Todo"><button onClick={onClick}>Task</button></LazyHoverTooltip>
        </TooltipProvider>,
      );
    });
    const trigger = () => container.querySelector("button")!;
    const pointer = async (type: string) => {
      await act(async () => { trigger().dispatchEvent(createPointerEvent(type, "mouse")); });
    };
    await pointer("pointerover");
    const hovered = trigger();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(trigger()).toBe(hovered);
    await pointer("pointerout");
    await pointer("pointerover");
    const pressed = trigger();
    await pointer("pointerdown");
    expect(trigger()).toBe(pressed);
    await pointer("pointerup");
    await act(async () => { pressed.click(); });
    expect(onClick).toHaveBeenCalledOnce();
    await pointer("pointerout");
    await pointer("pointerover");
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    vi.useFakeTimers();
    try {
      await pointer("pointerout");
      await act(async () => { vi.advanceTimersByTime(500); });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("mounts zero Radix tooltip triggers for refreshed IssueRow until non-touch pointer enter or focus", async () => {
    const issue = makeIssue({
      activeRecoveryAction: {
        id: "rec-1",
        kind: "retry",
        cause: "timeout",
        state: "pending",
      } as unknown as Issue["activeRecoveryAction"],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <TooltipProvider delayDuration={0}>
              <IssueRow
                issue={issue}
                presentation="task"
                appearance="refreshed"
                stableLayout
              />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Zero Radix tooltip triggers or content portals mounted eagerly
    expect(document.querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-slot="tooltip-content"]')).toHaveLength(0);
    const statusLink = container.querySelector<HTMLAnchorElement>('[data-slot="task-row-status"]');
    expect(statusLink).not.toBeNull();
    expect(statusLink!.getAttribute("data-state")).toBeNull();

    // Activating via mouse pointerover mounts the Radix tooltip and reveals its label
    await act(async () => {
      statusLink!.dispatchEvent(createPointerEvent("pointerover", "mouse"));
    });

    const activatedLink = container.querySelector<HTMLAnchorElement>('[data-slot="task-row-status"]');
    expect(activatedLink?.getAttribute("data-state")).toBeTruthy();
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("In Progress");
  });

  it.each([false, true])("defers InboxIssueTrailingColumns tooltips and ignores touch pointers with UI Refresh %s", async enabled => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(enabled);
    const issue = makeIssue({
      createdByAgentId: "agent-1",
      createdByUserId: null,
    });
    const onFilterWorkspace = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <TooltipProvider delayDuration={0}>
              <InboxIssueTrailingColumns
                issue={issue}
                columns={["kickedOffBy", "workspace"]}
                projectName={null}
                projectColor={null}
                workspaceId="ws-1"
                workspaceName="main-workspace"
                assigneeName={null}
                creatorAgentName="Builder Bot"
                currentUserId="user-1"
                parentIdentifier={null}
                parentTitle={null}
                onFilterWorkspace={onFilterWorkspace}
              />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Zero Radix tooltip triggers mounted eagerly on initial render
    expect(document.querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-slot="tooltip-content"]')).toHaveLength(0);

    const wsButton = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("main-workspace"),
    );
    expect(wsButton).not.toBeUndefined();

    await act(async () => {
      wsButton!.dispatchEvent(createPointerEvent("pointerover", "touch"));
      wsButton!.dispatchEvent(createPointerEvent("pointerdown", "touch"));
      wsButton!.dispatchEvent(createPointerEvent("pointerup", "touch"));
      if (enabled) wsButton!.dispatchEvent(createPointerEvent("pointerout", "touch"));
      wsButton!.focus();
      wsButton!.click();
    });

    expect(document.querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-slot="tooltip-content"]')).toHaveLength(0);
    expect(onFilterWorkspace).toHaveBeenCalledTimes(1);
    expect(onFilterWorkspace).toHaveBeenCalledWith("ws-1");

    // Touch scroll/cancel without focus must clear the touch marker so a later
    // keyboard Tab focus activates the tooltip on the first try
    await act(async () => {
      wsButton!.blur();
      wsButton!.dispatchEvent(createPointerEvent("pointerover", "touch"));
      wsButton!.dispatchEvent(createPointerEvent("pointerdown", "touch"));
      wsButton!.dispatchEvent(createPointerEvent("pointercancel", "touch"));
    });
    expect(document.querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0);

    // Keyboard focus (without touch pointerdown) activates the workspace filter tooltip lazily
    await act(async () => {
      wsButton!.focus();
    });

    expect(document.querySelectorAll('[data-slot="tooltip-trigger"]').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("Filter by workspace");
  });
});
