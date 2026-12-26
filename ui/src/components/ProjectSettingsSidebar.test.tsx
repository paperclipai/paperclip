// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { ProjectSettingsSidebar } from "./ProjectSettingsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  usePluginSlots: () => ({ slots: [], isLoading: false }),
}));

vi.mock("@/lib/router", () => ({
  useParams: () => ({ companyPrefix: "ACME" }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [key: string]: unknown }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  NavLink: ({ children, to, className }: { children: ReactNode; to: string; className?: string | ((args: { isActive: boolean }) => string) }) => (
    <a href={to} className={typeof className === "function" ? className({ isActive: false }) : className}>
      {children}
    </a>
  ),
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

  it("renders Settings tabs above Resources with Workspaces and Budgets at the bottom", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar
            projectRef="platform-core"
            project={makeProject()}
            showWorkspaces
          />
        </QueryClientProvider>,
      );
    });

    const sectionLabels = Array.from(
      container.querySelectorAll('[data-slot="contextual-sidebar-section-label"]'),
    ).map((node) => node.textContent?.trim());
    expect(sectionLabels).toEqual(["Settings", "Resources"]);

    const links = Array.from(container.querySelectorAll("a")).map((node) => ({
      text: node.textContent?.trim(),
      href: node.getAttribute("href"),
    }));
    expect(links).toEqual([
      { text: "Back to Platform Core", href: "/projects/platform-core" },
      { text: "General", href: "/projects/platform-core/configuration" },
      { text: "Codebase & env", href: "/projects/platform-core/repositories" },
      { text: "Workspaces", href: "/projects/platform-core/workspaces" },
      { text: "Budgets", href: "/projects/platform-core/budget" },
    ]);
  });

  it("hides Workspaces when isolated workspaces are unavailable while keeping Budgets", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ProjectSettingsSidebar
            projectRef="platform-core"
            project={makeProject()}
            showWorkspaces={false}
          />
        </QueryClientProvider>,
      );
    });

    const texts = Array.from(container.querySelectorAll("a")).map((node) => node.textContent?.trim());
    expect(texts).not.toContain("Workspaces");
    expect(texts).toContain("Budgets");
  });
});
