// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { ProjectSettingsMobileNav, ProjectSettingsSidebar } from "./ProjectSettingsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pluginSlotsState = vi.hoisted(() => ({
  slots: [] as Array<{ pluginKey: string; id: string; displayName: string }>,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "company-1", issuePrefix: "ACME", name: "Acme" }],
    selectedCompany: { id: "company-1", issuePrefix: "ACME", name: "Acme" },
    selectedCompanyId: "company-1",
  }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: pluginSlotsState.slots, isLoading: false }),
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: vi.fn().mockResolvedValue({ enableIsolatedWorkspaces: false }),
  },
}));

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "platform-core",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Platform Core",
    description: "Core services",
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: "#2563eb",
    icon: "rocket",
    env: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/managed/platform-core",
      effectiveLocalFolder: "/managed/platform-core",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    visibility: "open",
    archivedAt: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("ProjectSettingsSidebar", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    pluginSlotsState.slots = [];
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
    client.clear();
  });

  function renderInRouter(initialEntry: string, element: React.ReactNode) {
    return act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter key={initialEntry} initialEntries={[initialEntry]}>
            <Routes>
              <Route path="/:companyPrefix/*" element={element} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  }

  it("renders Settings tabs above Resources with Workspaces and Budgets at the bottom", async () => {
    await renderInRouter(
      "/ACME/projects/platform-core/configuration",
      <ProjectSettingsSidebar
        projectRef="platform-core"
        project={makeProject()}
        showWorkspaces
      />,
    );

    const sectionLabels = Array.from(
      container.querySelectorAll('[data-slot="contextual-sidebar-section-label"]'),
    ).map((node) => node.textContent?.trim());
    expect(sectionLabels).toEqual(["Settings", "Resources"]);

    const links = Array.from(container.querySelectorAll("a")).map((node) => ({
      text: node.textContent?.trim(),
      href: node.getAttribute("href"),
    }));
    expect(links).toEqual([
      { text: "Back to Platform Core", href: "/ACME/projects/platform-core" },
      { text: "General", href: "/ACME/projects/platform-core/configuration" },
      { text: "Codebase & env", href: "/ACME/projects/platform-core/repositories" },
      { text: "Workspaces", href: "/ACME/projects/platform-core/workspaces" },
      { text: "Budgets", href: "/ACME/projects/platform-core/budget" },
    ]);
  });

  it("hides Workspaces when isolated workspaces are unavailable while keeping Budgets", async () => {
    await renderInRouter(
      "/ACME/projects/platform-core/configuration",
      <ProjectSettingsSidebar
        projectRef="platform-core"
        project={makeProject()}
        showWorkspaces={false}
      />,
    );

    const texts = Array.from(container.querySelectorAll("a")).map((node) => node.textContent?.trim());
    expect(texts).not.toContain("Workspaces");
    expect(texts).toContain("Budgets");
  });

  it("selects only the active plugin tab by query param and never highlights plugin tabs on other settings routes", async () => {
    pluginSlotsState.slots = [
      { pluginKey: "acme", id: "alpha", displayName: "Alpha Panel" },
      { pluginKey: "acme", id: "beta", displayName: "Beta Panel" },
    ];

    await renderInRouter(
      "/ACME/projects/platform-core?tab=plugin%3Aacme%3Abeta",
      <>
        <ProjectSettingsSidebar projectRef="platform-core" project={makeProject()} />
        <ProjectSettingsMobileNav projectRef="platform-core" project={makeProject()} />
      </>,
    );

    const activeOnPluginTab = Array.from(container.querySelectorAll('a[aria-current="page"]')).map(
      (node) => node.textContent?.trim(),
    );
    expect(activeOnPluginTab).toEqual(["Beta Panel", "Beta Panel"]);

    await renderInRouter(
      "/ACME/projects/platform-core/configuration",
      <>
        <ProjectSettingsSidebar projectRef="platform-core" project={makeProject()} />
        <ProjectSettingsMobileNav projectRef="platform-core" project={makeProject()} />
      </>,
    );

    const activeOnGeneral = Array.from(container.querySelectorAll('a[aria-current="page"]')).map(
      (node) => node.textContent?.trim(),
    );
    expect(activeOnGeneral).toEqual(["General", "General"]);
  });
});
