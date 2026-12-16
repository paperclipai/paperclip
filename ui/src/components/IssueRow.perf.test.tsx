// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as taskStatusPresentation from "@/lib/task-status-presentation";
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

describe("IssueRow and IssueColumns lazy tooltips & memoization", () => {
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
  });

  it("mounts zero Radix tooltip triggers for refreshed IssueRow until pointer enter or focus", async () => {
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

    // Activating via mouseover/pointerenter mounts the Radix tooltip and reveals its label
    await act(async () => {
      statusLink!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });

    const activatedLink = container.querySelector<HTMLAnchorElement>('[data-slot="task-row-status"]');
    expect(activatedLink?.getAttribute("data-state")).toBeTruthy();
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("In Progress");
  });

  it("mounts zero Radix tooltip triggers for InboxIssueTrailingColumns until pointer enter or focus", async () => {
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

    // Focus activates the workspace filter tooltip lazily
    const wsButton = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("main-workspace"),
    );
    expect(wsButton).not.toBeUndefined();

    await act(async () => {
      wsButton!.focus();
    });

    expect(document.querySelectorAll('[data-slot="tooltip-trigger"]').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("Filter by workspace");
  });

  it("memoizes IssueRow so unrelated parent renders skip row work while prop changes re-render", async () => {
    const issue = makeIssue();
    const renderSpy = vi.spyOn(taskStatusPresentation, "taskStatusIconProps");

    let setUnrelated!: (n: number) => void;
    let setSelected!: (v: boolean) => void;
    let setUnread!: (v: "visible" | "hidden") => void;

    function Harness() {
      const [unrelated, _setUnrelated] = useState(0);
      const [selected, _setSelected] = useState(false);
      const [unread, _setUnread] = useState<"visible" | "hidden">("hidden");
      setUnrelated = _setUnrelated;
      setSelected = _setSelected;
      setUnread = _setUnread;

      return (
        <div data-unrelated={unrelated}>
          <IssueRow
            issue={issue}
            presentation="task"
            selected={selected}
            unreadState={unread}
          />
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <TooltipProvider>
                <Harness />
              </TooltipProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      const initialCalls = renderSpy.mock.calls.length;
      expect(initialCalls).toBeGreaterThan(0);

      // Unrelated parent state churn must NOT re-render IssueRow
      await act(async () => {
        setUnrelated(1);
      });
      await act(async () => {
        setUnrelated(2);
      });
      expect(renderSpy).toHaveBeenCalledTimes(initialCalls);

      // Changing selected prop MUST re-render IssueRow and update data-selected
      await act(async () => {
        setSelected(true);
      });
      expect(renderSpy.mock.calls.length).toBeGreaterThan(initialCalls);
      const afterSelectedCalls = renderSpy.mock.calls.length;
      expect(container.querySelector('[data-slot="task-row"]')?.getAttribute("data-selected")).toBe("true");

      // Changing unreadState prop MUST re-render IssueRow and update data-unread
      await act(async () => {
        setUnread("visible");
      });
      expect(renderSpy.mock.calls.length).toBeGreaterThan(afterSelectedCalls);
      expect(container.querySelector('[data-slot="task-row"]')?.getAttribute("data-unread")).toBe("true");
    } finally {
      renderSpy.mockRestore();
    }
  });
});
