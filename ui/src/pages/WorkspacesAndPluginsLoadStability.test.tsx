// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspaces } from "./Workspaces";
import { PluginManager } from "./PluginManager";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  getExperimental: vi.fn(),
  listWorkspacesOverview: vi.fn(),
  listPlugins: vi.fn(),
  listBundledPlugins: vi.fn(),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  Navigate: ({ to }: { to: string }) => <div data-navigate={to} />,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: (...args: unknown[]) => api.getExperimental(...args),
  },
}));

vi.mock("../api/execution-workspaces", () => ({
  executionWorkspacesApi: {
    listOverview: (...args: unknown[]) => api.listWorkspacesOverview(...args),
  },
}));

vi.mock("../api/plugins", () => ({
  pluginsApi: {
    list: (...args: unknown[]) => api.listPlugins(...args),
    listBundled: (...args: unknown[]) => api.listBundledPlugins(...args),
    install: vi.fn(),
    uninstall: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
  },
}));

vi.mock("../components/PageSkeleton", () => ({
  PageSkeleton: ({ variant }: { variant?: string }) => (
    <div data-testid="page-skeleton" data-variant={variant ?? "default"} />
  ),
}));

describe("Workspaces and PluginManager load stability", () => {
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
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
  });

  it("keeps Workspaces on the list skeleton across experimental settings and overview loading phases", async () => {
    let resolveExperimental!: (value: { enableIsolatedWorkspaces: boolean }) => void;
    api.getExperimental.mockReturnValue(new Promise((resolve) => { resolveExperimental = resolve; }));
    api.listWorkspacesOverview.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Workspaces />
        </QueryClientProvider>,
      );
    });

    const firstSkeleton = container.querySelector('[data-testid="page-skeleton"]');
    expect(firstSkeleton?.getAttribute("data-variant")).toBe("list");

    await act(async () => {
      resolveExperimental({ enableIsolatedWorkspaces: true });
    });

    await vi.waitFor(() => {
      expect(api.listWorkspacesOverview).toHaveBeenCalledTimes(1);
    });
    const secondSkeleton = container.querySelector('[data-testid="page-skeleton"]');
    expect(secondSkeleton?.getAttribute("data-variant")).toBe("list");
  });

  it("holds PluginManager in its loading state until bundled plugins settle so Installed system plugins does not jump down", async () => {
    let resolveBundled!: (value: unknown[]) => void;
    api.listPlugins.mockResolvedValue([]);
    api.listBundledPlugins.mockReturnValue(new Promise((resolve) => { resolveBundled = resolve; }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PluginManager />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(api.listPlugins).toHaveBeenCalledTimes(1);
      expect(api.listBundledPlugins).toHaveBeenCalledTimes(1);
    });

    // Must not partially paint "Loading bundled plugins..." above Installed system plugins.
    expect(container.textContent).toContain("Loading plugins...");
    expect(container.textContent).not.toContain("Loading bundled plugins...");

    await act(async () => {
      resolveBundled([]);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("System plugins");
      expect(container.textContent).toContain("Available system plugins");
    });
  });
});
