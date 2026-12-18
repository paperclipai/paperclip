// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { SidebarProjectTasks } from "./SidebarProjectTasks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "TSK", name: "Acme" },
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/hooks/useIssueNavigationPrefetch", () => ({
  useIssueNavigationPrefetch: () => ({}),
}));

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("SidebarProjectTasks", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(issuesApi.list).mockReset();
    vi.mocked(issuesApi.list).mockResolvedValue([
      {
        id: "issue-1",
        companyId: "company-1",
        identifier: "TSK-1",
        title: "Sidebar project task",
        status: "in_progress",
        displayStatus: "in_review",
        updatedAt: new Date(1_000),
        isUnreadForMe: false,
      } as unknown as Issue,
    ]);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("loads project tasks with displayStatus and AbortSignal on expand and reuses warm cache across toggles", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <SidebarProjectTasks
              project={{ id: "proj-1", companyId: "company-1", name: "Alpha" }}
              userId="user-1"
              renderRow={(toggle) => toggle}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(issuesApi.list).toHaveBeenCalledTimes(1);
    expect(issuesApi.list).toHaveBeenCalledWith(
      "company-1",
      {
        projectId: "proj-1",
        includeReadState: true,
        limit: 12,
        sortField: "updated",
        sortDir: "desc",
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.textContent).toContain("Sidebar project task");

    await act(async () => {
      toggle.click();
    });
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(issuesApi.list).toHaveBeenCalledTimes(1);
  });
});
