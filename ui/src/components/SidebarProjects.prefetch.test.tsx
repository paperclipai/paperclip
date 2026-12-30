// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { SidebarProjects } from "./SidebarProjects";
import { SidebarStarredProjects } from "./SidebarStarredProjects";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
const PROJECT_A_ID = "11111111-1111-4111-8111-111111111111";

const mocks = vi.hoisted(() => ({
  prefetchCanonicalProjectTasks: vi.fn(),
  memberships: [] as Array<{ resourceType: string; resourceId: string; state: string; starred: boolean }>,
}));

vi.mock("@/components/CanonicalTasksView", () => ({
  prefetchCanonicalProjectTasks: mocks.prefetchCanonicalProjectTasks,
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: COMPANY_ID, issuePrefix: "ACME", name: "Acme" },
    selectedCompanyId: COMPANY_ID,
  }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewProject: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));
vi.mock("@/hooks/useChatInitialLoadSettled", () => ({
  useChatInitialLoadSettled: () => true,
}));
vi.mock("@/hooks/useProjectOrder", () => ({
  useProjectOrder: ({ projects }: { projects: Project[] }) => ({
    orderedProjects: projects,
    persistOrder: vi.fn(),
  }),
}));
vi.mock("@/hooks/useResourceMemberships", () => ({
  isStarred: (data: typeof mocks.memberships | undefined, type: string, id: string) =>
    Boolean(data?.some((m) => m.resourceType === type && m.resourceId === id && m.starred)),
  starredResourceIds: (data: typeof mocks.memberships | undefined, type: string) =>
    (data ?? []).filter((m) => m.resourceType === type && m.starred).map((m) => m.resourceId),
  resourceMembershipState: () => "joined",
  useResourceMemberships: () => ({ isSuccess: true, data: mocks.memberships }),
  useResourceMembershipMutation: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock("@/hooks/useIssueExternalObjects", () => ({
  useProjectExternalObjectSummary: () => ({ summary: null }),
}));
vi.mock("@/hooks/useResolvedViewerId", () => ({
  useResolvedViewerId: () => ({ userId: USER_ID, loaded: true, error: null, retry: vi.fn() }),
}));
vi.mock("@/api/auth", () => ({
  authApi: { getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } }) },
}));
vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: () => null,
  usePluginSlots: () => ({ slots: [] }),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/ACME/dashboard", search: "", hash: "" }),
  NavLink: ({
    children,
    to,
    ...rest
  }: {
    children: ReactNode;
    to: string;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  Link: ({ children, to, ...rest }: { children: ReactNode; to: string; [key: string]: unknown }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = new Date("2026-04-01T00:00:00.000Z");
  return {
    id: PROJECT_A_ID,
    companyId: COMPANY_ID,
    urlKey: "platform-core",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Platform Core",
    description: null,
    status: "in_progress",
    leadAgentId: null,
    targetDate: null,
    color: "#6366f1",
    icon: "folder",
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
      managedFolder: "",
      effectiveLocalFolder: "",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    managedByPlugin: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Sidebar project hover/focus prefetch", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.memberships = [
      { resourceType: "project", resourceId: PROJECT_A_ID, state: "joined", starred: true },
    ];
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.projects.list(COMPANY_ID, { includeArchived: true }), [makeProject()]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.useRealTimers();
  });

  it("SidebarProjects prefetches canonical project tasks after 65ms hover intent and cancels on leave", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SidebarProjects />
        </QueryClientProvider>,
      );
    });

    const link = container.querySelector<HTMLAnchorElement>('a[href="/projects/platform-core/issues"]');
    expect(link).not.toBeNull();

    // Quick hover-and-leave cancels before 65ms.
    await act(async () => {
      link!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      vi.advanceTimersByTime(40);
      link!.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
      vi.advanceTimersByTime(100);
    });
    expect(mocks.prefetchCanonicalProjectTasks).not.toHaveBeenCalled();

    // Sustained hover triggers prefetch after 65ms.
    await act(async () => {
      link!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      vi.advanceTimersByTime(64);
    });
    expect(mocks.prefetchCanonicalProjectTasks).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(mocks.prefetchCanonicalProjectTasks).toHaveBeenCalledTimes(1);
    expect(mocks.prefetchCanonicalProjectTasks).toHaveBeenCalledWith(
      client,
      COMPANY_ID,
      PROJECT_A_ID,
      USER_ID,
    );
  });

  it("SidebarStarredProjects prefetches canonical project tasks after 65ms focus intent and cancels on blur", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SidebarStarredProjects />
        </QueryClientProvider>,
      );
    });

    const link = container.querySelector<HTMLAnchorElement>('a[href="/projects/platform-core/issues"]');
    expect(link).not.toBeNull();

    // Focus then blur before 65ms cancels.
    await act(async () => {
      link!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      vi.advanceTimersByTime(30);
      link!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      vi.advanceTimersByTime(100);
    });
    expect(mocks.prefetchCanonicalProjectTasks).not.toHaveBeenCalled();

    // Sustained focus triggers prefetch at 65ms.
    await act(async () => {
      link!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      vi.advanceTimersByTime(65);
    });
    expect(mocks.prefetchCanonicalProjectTasks).toHaveBeenCalledTimes(1);
    expect(mocks.prefetchCanonicalProjectTasks).toHaveBeenCalledWith(
      client,
      COMPANY_ID,
      PROJECT_A_ID,
      USER_ID,
    );
  });
});
