// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderListResult, RoutineListItem } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { defaultRoutineView, routineViewStorageKey } from "@/lib/routine-list-view";
import { routinesApi } from "@/api/routines";
import { foldersApi } from "@/api/folders";
import { agentsApi } from "@/api/agents";
import { projectsApi } from "@/api/projects";
import { accessApi } from "@/api/access";
import { mergeRoutineSearchRows, Routines } from "./Routines";

vi.mock("@/lib/router", async () => {
  const router = await import("react-router-dom");
  return {
    Link: router.Link,
    Navigate: router.Navigate,
    useLocation: router.useLocation,
    useNavigate: router.useNavigate,
    useSearchParams: router.useSearchParams,
  };
});

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true }),
}));

vi.mock("@/hooks/useRecordRoutineRunInRecents", () => ({
  useRecordRoutineRunInRecents: () => vi.fn(),
}));

vi.mock("@/hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({ mutate: vi.fn() }),
}));

vi.mock("@/components/routine-page/RoutineCreateDialog", () => ({
  RoutineCreateDialog: () => null,
}));

vi.mock("@/components/RoutineRunVariablesDialog", () => ({
  RoutineRunVariablesDialog: () => null,
}));

vi.mock("@/api/routines", () => ({
  routinesApi: {
    list: vi.fn(),
    update: vi.fn(),
    run: vi.fn(),
  },
}));

vi.mock("@/api/folders", () => ({
  foldersApi: {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    moveItem: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    list: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: vi.fn(),
  },
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (!globalThis.ResizeObserver) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  }
});

const mockFolders: FolderListResult = {
  kind: "routine",
  folders: [
    {
      id: "folder-eng",
      companyId: "company-1",
      kind: "routine",
      name: "Engineering",
      slug: "engineering",
      systemKey: null,
      path: "/engineering",
      depth: 0,
      color: "indigo",
      parentId: null,
      position: 0,
      itemCount: 1,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      id: "folder-ops",
      companyId: "company-1",
      kind: "routine",
      name: "Operations",
      slug: "operations",
      systemKey: null,
      path: "/operations",
      depth: 0,
      color: "emerald",
      parentId: null,
      position: 1,
      itemCount: 1,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
  ],
  allCount: 3,
  unfiledCount: 1,
};

const baseMockRoutine: Omit<RoutineListItem, "id" | "title" | "description" | "projectId" | "responsibleUserId" | "folderId"> = {
  companyId: "company-1",
  goalId: null,
  parentIssueId: null,
  assigneeAgentId: "agent-1",
  priority: "medium",
  status: "active",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  variables: [],
  originKind: "manual",
  createdByAgentId: null,
  createdByUserId: "user-1",
  updatedByAgentId: null,
  updatedByUserId: "user-1",
  lastTriggeredAt: null,
  lastEnqueuedAt: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
  triggers: [],
  lastRun: null,
  activeIssue: null,
  activityGatePolicy: "always",
  activityGateScope: "company",
  latestRevisionId: null,
  latestRevisionNumber: 1,
};

const mockRoutines: RoutineListItem[] = [
  {
    ...baseMockRoutine,
    id: "routine-1",
    projectId: "proj-1",
    title: "Daily check",
    description: "Short title routine",
    responsibleUserId: "user-1",
    folderId: "folder-eng",
  },
  {
    ...baseMockRoutine,
    id: "routine-2",
    projectId: "proj-1",
    title: "Weekly production reliability review and incident postmortem rollup across services",
    description: "Very long title routine",
    responsibleUserId: "user-1",
    folderId: "folder-ops",
  },
  {
    ...baseMockRoutine,
    id: "routine-3",
    projectId: null,
    title: "Unfiled cleanup",
    description: "Unfiled routine",
    responsibleUserId: null,
    folderId: null,
  },
];

describe("Routines grouped table and collapsible folders sidebar", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });

    vi.mocked(routinesApi.list).mockResolvedValue(mockRoutines);
    vi.mocked(foldersApi.list).mockResolvedValue(mockFolders);
    vi.mocked(agentsApi.list).mockResolvedValue([
      { id: "agent-1", name: "Ops Bot" } as never,
    ]);
    vi.mocked(projectsApi.list).mockResolvedValue([
      { id: "proj-1", name: "Core", color: null } as never,
    ]);
    vi.mocked(accessApi.listUserDirectory).mockResolvedValue({
      users: [{ principalId: "user-1", status: "active", user: { name: "Dotta", email: "dotta@example.test", image: null } }],
    } as never);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    client.clear();
    container.remove();
    vi.clearAllMocks();
  });

  async function renderPage(initialEntry = "/routines") {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="table"]')).not.toBeNull();
    });
  }

  it("renders grouped routines in a single aligned table with one horizontal scroller and one header row", async () => {
    await renderPage();

    const tables = container.querySelectorAll('[role="table"]');
    expect(tables).toHaveLength(1);

    const scrollers = container.querySelectorAll(".overflow-x-auto");
    expect(scrollers).toHaveLength(1);

    const routineHeaders = Array.from(container.querySelectorAll('[role="columnheader"]')).filter(
      (el) => el.textContent === "Routine",
    );
    expect(routineHeaders).toHaveLength(1);

    const sectionLabels = Array.from(container.querySelectorAll("[data-routine-section-label]")).map(
      (el) => el.textContent,
    );
    expect(sectionLabels).toEqual(["Engineering", "Operations", "Unfiled"]);

    const gridRows = Array.from(container.querySelectorAll<HTMLElement>(".routine-table-grid"));
    expect(gridRows.length).toBe(4); // 1 header + 3 routines
    const template = gridRows[0]!.style.gridTemplateColumns;
    expect(template).toContain("minmax(var(--routine-title-min), 1fr)");
    for (const row of gridRows) {
      expect(row.style.gridTemplateColumns).toBe(template);
    }

    const tableEl = tables[0] as HTMLElement;
    expect(tableEl.style.minWidth).toContain("var(--routine-title-min)");

    // Collapsing one folder group hides only its routine row
    const engLabel = Array.from(tableEl.querySelectorAll("[data-routine-section-label]")).find(
      (el) => el.textContent === "Engineering",
    );
    const engTrigger = engLabel?.closest("button");
    expect(engTrigger).toBeTruthy();
    await act(async () => {
      engTrigger!.click();
    });
    expect(tableEl.textContent).not.toContain("Daily check");
    expect(tableEl.textContent).toContain("Unfiled cleanup");
  });

  it("allows collapsing and re-expanding the folders sidebar and persists the preference", async () => {
    await renderPage();

    expect(container.querySelector('nav[aria-label="routines folders"]')).not.toBeNull();

    const collapseButton = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse folders"]');
    expect(collapseButton).not.toBeNull();

    await act(async () => {
      collapseButton!.click();
    });

    expect(container.querySelector('nav[aria-label="routines folders"]')).toBeNull();
    const stored = JSON.parse(localStorage.getItem(routineViewStorageKey("company-1", "user-1")) ?? "{}");
    expect(stored.folderRailCollapsed).toBe(true);

    const showButton = container.querySelector<HTMLButtonElement>('button[aria-label="Show folders"]');
    expect(showButton).not.toBeNull();
    expect(showButton!.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      showButton!.click();
    });

    expect(container.querySelector('nav[aria-label="routines folders"]')).not.toBeNull();
    const storedAfterExpand = JSON.parse(localStorage.getItem(routineViewStorageKey("company-1", "user-1")) ?? "{}");
    expect(storedAfterExpand.folderRailCollapsed).toBe(false);
  });

  it("requests view=list and preserves prefix invalidation on queryKeys.routines.list(companyId)", async () => {
    await renderPage();

    expect(routinesApi.list).toHaveBeenCalledTimes(1);
    expect(routinesApi.list).toHaveBeenCalledWith("company-1", { view: "list" });

    // Prefix invalidation against queryKeys.routines.list("company-1") refreshes the view=list query
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.routines.list("company-1") });
    });

    await vi.waitFor(() => {
      expect(routinesApi.list).toHaveBeenCalledTimes(2);
    });
    expect(routinesApi.list).toHaveBeenLastCalledWith("company-1", { view: "list" });
  });

  it("preserves description-only search via server q= query while keeping view=list projection", async () => {
    const slimRoutines = mockRoutines.map((routine) => ({ ...routine, description: null }));
    vi.mocked(routinesApi.list).mockImplementation(async (_companyId, filters) => {
      if (filters?.q === "runbook-secret") return [slimRoutines[0]!];
      return slimRoutines;
    });

    await renderPage("/routines?q=runbook-secret");

    await vi.waitFor(() => {
      expect(routinesApi.list).toHaveBeenCalledWith("company-1", { view: "list", q: "runbook-secret" });
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Daily check");
    });
    expect(container.textContent).not.toContain("Unfiled cleanup");
  });

  it("shows an inline retry error when server routine search fails", async () => {
    const slimRoutines = mockRoutines.map((routine) => ({ ...routine, description: null }));
    vi.mocked(routinesApi.list).mockImplementation(async (_companyId, filters) => {
      if (filters?.q) throw new Error("search backend unavailable");
      return slimRoutines;
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/routines?q=runbook-secret"]}>
            <Routines />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("search backend unavailable");
      expect(container.textContent).toContain("Retry");
    });
  });

  it("merges server search matches linearly across hundreds of routines", () => {
    const COUNT = 300;
    const largeRoutines: RoutineListItem[] = Array.from({ length: COUNT }, (_, index) => ({
      ...baseMockRoutine,
      id: `routine-${index}`,
      projectId: "proj-1",
      title: index % 2 === 0 ? `Routine ${index}` : `Weekly digest ${index}`,
      description: null,
      responsibleUserId: "user-1",
      folderId: index % 2 === 0 ? "folder-eng" : "folder-ops",
    }));
    const serverMatches = largeRoutines.filter((_, index) => index % 3 === 0);
    let idReads = 0;
    const trackedRoutines = largeRoutines.map(
      (routine) =>
        new Proxy(routine, {
          get(target, prop, receiver) {
            if (prop === "id") idReads += 1;
            return Reflect.get(target, prop, receiver);
          },
        }),
    );

    const result = mergeRoutineSearchRows(
      trackedRoutines,
      serverMatches,
      { ...defaultRoutineView, query: "weekly operations" },
      mockFolders,
      "all",
    );

    expect(result.sortedRoutines).toHaveLength(serverMatches.length);
    // Linear work budget: bounded small constant factor of COUNT
    expect(idReads).toBeLessThanOrEqual(COUNT * 4);
  });
});
