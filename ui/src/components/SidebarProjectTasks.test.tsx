// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { SidebarProjectTasks } from "./SidebarProjectTasks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/ui-refresh", () => ({
  uiRefresh: true,
  uiStyle: (_original: string, refresh: string) => refresh,
}));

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
        isUnreadForMe: true,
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

  async function renderProject() {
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

    return container.querySelector<HTMLButtonElement>("button")!;
  }

  it("links to the project's Tasks tab only while expanded, even for an empty project", async () => {
    vi.mocked(issuesApi.list).mockResolvedValue([]);
    const toggle = await renderProject();
    const projectLink = () => container.querySelector('a[href="/TSK/projects/alpha/issues"]');
    expect(projectLink()).toBeNull();

    await act(async () => toggle.click());
    await flush();
    const content = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(content?.textContent).toBe("Open project");
    expect(projectLink()?.textContent).toBe("Open project");

    await act(async () => toggle.click());
    expect(projectLink()).toBeNull();
  });

  it("shows unread project tasks at regular weight and tracks live status without refetching on expand", async () => {
    const toggle = await renderProject();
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
    const projectLink = container.querySelector('a[href="/TSK/projects/alpha/issues"]');
    expect(projectLink?.textContent).toBe("Open project");
    expect(projectLink?.querySelector("svg.lucide-square-arrow-out-up-right")).toBeTruthy();
    expect(Array.from(container.querySelectorAll("a")).at(-1)).toBe(projectLink);
    expect(container.querySelector('a[href="/TSK/issues/TSK-1"] .truncate')?.classList.contains("font-normal")).toBe(true);
    expect(container.querySelector('[aria-label="Unread"] .bg-interactive')).toBeTruthy();
    await act(async () => {
      queryClient.setQueryData([...queryKeys.issues.detail("TSK-1"), "core"], {
        id: "issue-1", identifier: "TSK-1", title: "Sidebar project task", companyId: "company-1",
        projectId: "proj-1", status: "done", updatedAt: new Date(2_000),
      });
    });
    expect(container.querySelector('[aria-label="Done"]')).toBeTruthy();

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
