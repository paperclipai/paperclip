// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanySettingsSidebar } from "./CompanySettingsSidebar";
import { CompanySettingsSidebar as ProductionCompanySettingsSidebar } from "./CompanySettingsSidebar.production";
import { sidebarBadgesApi, sidebarBadgesJoinsQueryKey } from "@/api/sidebarBadges";
import { pluginsApi } from "@/api/plugins";
import { api } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACME", status: "active" },
    selectedCompanyId: "company-1",
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

const mockUseHiddenSettings = vi.fn(() => ({
  hidden: new Set<string>(),
  loaded: true,
}));

const mockUseTeamsEnabled = vi.fn(() => ({
  enabled: false,
  loaded: true,
  error: null,
  retry: vi.fn(),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => mockUseHiddenSettings(),
}));

vi.mock("@/hooks/useTeamsEnabled", () => ({
  useTeamsEnabled: () => mockUseTeamsEnabled(),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: [] }),
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    list: vi.fn(async () => []),
  },
}));

describe("CompanySettingsSidebar", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.restoreAllMocks();
    mockUseHiddenSettings.mockReturnValue({
      hidden: new Set<string>(),
      loaded: true,
    });
    mockUseTeamsEnabled.mockReturnValue({
      enabled: false,
      loaded: true,
      error: null,
      retry: vi.fn(),
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it.each([
    ["Back to app", CompanySettingsSidebar],
    ["Acme", ProductionCompanySettingsSidebar],
  ] as const)("links %s to the current company's chat", async (label, SidebarComponent) => {
    vi.spyOn(api, "get").mockResolvedValue({ joinRequests: 0 });
    const client = new QueryClient();
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/company/settings/instance/experimental"]}>
            <SidebarComponent />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const back = Array.from(container.querySelectorAll("a")).find(link => link.textContent?.trim() === label);
    expect(back?.getAttribute("href")).toBe("/ACME/chats");
  });

  it.each([
    ["default", CompanySettingsSidebar],
    ["production", ProductionCompanySettingsSidebar],
  ] as const)("fetches ?scope=joins under a prefix-invalidatable query key (%s)", async (_variant, SidebarComponent) => {
    const apiGetSpy = vi.spyOn(api, "get").mockResolvedValue({
      inbox: 3,
      approvals: 0,
      failedRuns: 0,
      joinRequests: 3,
      unreadIssueIds: [],
    });
    const badgesGetSpy = vi.spyOn(sidebarBadgesApi, "get");

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
    // Pre-populate full sidebar badges so we verify the settings sidebar never overwrites them.
    queryClient.setQueryData(queryKeys.sidebarBadges("company-1"), {
      inbox: 9,
      approvals: 2,
      failedRuns: 4,
      joinRequests: 3,
      unreadIssueIds: ["issue-1"],
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/ACME/company/settings"]}>
            <SidebarComponent />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(badgesGetSpy).toHaveBeenCalledWith("company-1", { scope: "joins" });
      expect(apiGetSpy).toHaveBeenCalledWith("/companies/company-1/sidebar-badges?scope=joins");
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("3");
    });

    // Full sidebar-badges cache entry stays intact while joins-scoped entry lives at [...sidebarBadges, "joins"].
    expect(queryClient.getQueryData(queryKeys.sidebarBadges("company-1"))).toEqual({
      inbox: 9,
      approvals: 2,
      failedRuns: 4,
      joinRequests: 3,
      unreadIssueIds: ["issue-1"],
    });
    expect(queryClient.getQueryData([...queryKeys.sidebarBadges("company-1"), "joins"])).toMatchObject({
      joinRequests: 3,
    });

    // Prefix invalidation on queryKeys.sidebarBadges("company-1") invalidates and refetches the joins query.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges("company-1") });
    });
    expect(apiGetSpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["default", CompanySettingsSidebar],
    ["production", ProductionCompanySettingsSidebar],
  ] as const)(
    "configures staleTime, focus-refetch suppression, and non-background polling on settings queries (%s)",
    async (_variant, SidebarComponent) => {
      const apiGetSpy = vi.spyOn(api, "get").mockResolvedValue({
        inbox: 0,
        approvals: 0,
        failedRuns: 0,
        joinRequests: 1,
        unreadIssueIds: [],
      });
      const pluginsListMock = vi.mocked(pluginsApi.list);
      pluginsListMock.mockClear();

      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
        },
      });

      const renderSidebar = async () => {
        root = createRoot(container);
        await act(async () => {
          root!.render(
            <QueryClientProvider client={queryClient}>
              <MemoryRouter initialEntries={["/ACME/company/settings"]}>
                <SidebarComponent />
              </MemoryRouter>
            </QueryClientProvider>,
          );
        });
      };

      await renderSidebar();

      await vi.waitFor(() => {
        expect(apiGetSpy).toHaveBeenCalledTimes(1);
        expect(pluginsListMock).toHaveBeenCalledTimes(1);
      });

      const badgesQuery = queryClient.getQueryCache().find({
        queryKey: sidebarBadgesJoinsQueryKey("company-1"),
      });
      const pluginsQuery = queryClient.getQueryCache().find({
        queryKey: queryKeys.plugins.all,
      });

      expect(badgesQuery?.observers[0]?.options).toMatchObject({
        staleTime: 15_000,
        refetchInterval: 15_000,
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: false,
      });
      expect(pluginsQuery?.observers[0]?.options).toMatchObject({
        staleTime: 60_000,
        refetchOnWindowFocus: false,
      });

      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await Promise.resolve();
      });

      expect(apiGetSpy).toHaveBeenCalledTimes(1);
      expect(pluginsListMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        root?.unmount();
      });
      root = null;

      await renderSidebar();
      await act(async () => {
        await Promise.resolve();
      });

      expect(apiGetSpy).toHaveBeenCalledTimes(1);
      expect(pluginsListMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["default", CompanySettingsSidebar],
    ["production", ProductionCompanySettingsSidebar],
  ] as const)("hides the Import nav item when company.import is hidden (%s)", async (_variant, SidebarComponent) => {
    vi.spyOn(api, "get").mockResolvedValue({ joinRequests: 0 });
    mockUseHiddenSettings.mockReturnValue({
      hidden: new Set(["company.import"]),
      loaded: true,
    });
    const client = new QueryClient();
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/ACME/company/settings"]}>
            <SidebarComponent />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const labels = Array.from(container.querySelectorAll("a")).map((link) => link.textContent?.trim());
    expect(labels).toContain("Export");
    expect(labels).not.toContain("Import");
  });
});
