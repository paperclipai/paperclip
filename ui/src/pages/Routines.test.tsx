// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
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
import { instanceSettingsApi } from "@/api/instanceSettings";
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
  RoutineCreateDialog: ({ open, folderId }: { open: boolean; folderId: string | null }) =>
    open ? <div data-testid="create-dialog">{folderId ?? "unfiled"}</div> : null,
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

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: vi.fn(),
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

const emptyFolder = { ...mockFolders.folders[0]!, id: "folder-empty", name: "Ideas", position: 2, itemCount: 0 };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
}

describe("Routines list with folder sections", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  const scrolledTo: string[] = [];
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");

  beforeEach(() => {
    localStorage.clear();
    scrolledTo.length = 0;
    HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) {
      scrolledTo.push(this.dataset.routineGroup ?? "");
    };
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableInstallableRoutines: false } as never);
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
    if (originalScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    vi.clearAllMocks();
  });

  async function renderPage(initialEntry = "/routines", ready: () => unknown = () => container.querySelector('[role="table"]')) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routines />
            <LocationProbe />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(ready()).toBeTruthy();
    });
  }

  const sectionLabels = () =>
    Array.from(container.querySelectorAll("[data-routine-group]")).map((el) => el.getAttribute("aria-label"));
  const section = (key: string) => container.querySelector<HTMLElement>(`[data-routine-group="${key}"]`)!;
  const locationParams = () => new URLSearchParams(container.querySelector('[data-testid="location"]')!.textContent!);
  const buttonNamed = (name: string, within: ParentNode = document) =>
    Array.from(within.querySelectorAll<HTMLElement>("button, [role='menuitem']")).find(
      (el) => el.getAttribute("aria-label") === name || el.textContent === name,
    );
  async function openMenu(trigger: HTMLElement) {
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    });
  }
  async function click(element: HTMLElement) {
    await act(async () => {
      element.click();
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

    expect(sectionLabels()).toEqual(["Engineering", "Operations", "Unfiled"]);

    // Group headers omit counts and use text-base (one step above text-sm routine rows)
    expect(container.querySelectorAll(".count-badge")).toHaveLength(0);
    const engHeaderLabel = section("folder-eng").querySelector("button[aria-expanded] span.truncate");
    expect(engHeaderLabel?.className).toContain("text-base");

    // Grouped routine item titles are indented to align with group header text
    const dailyCheckCell = section("folder-eng").querySelector("[data-routine-link]")?.closest('[role="cell"]');
    expect(dailyCheckCell?.className).toContain("pl-6");

    // Row kebab menu stays pinned to the right edge of each routine row
    const kebabBtn = section("folder-eng").querySelector('button[aria-label="More actions for Daily check"]');
    expect(kebabBtn).not.toBeNull();
    expect(kebabBtn?.closest('[role="cell"]')?.className).toContain("sticky right-0");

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
    await click(section("folder-eng").querySelector<HTMLElement>("button[aria-expanded]")!);
    expect(tableEl.textContent).not.toContain("Daily check");
    expect(tableEl.textContent).toContain("Unfiled cleanup");
  });

  it("renders icons on My routines and Directory tabs when installable routines is enabled", async () => {
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableInstallableRoutines: true } as never);
    await renderPage();

    const nav = container.querySelector('nav[aria-label="Routines view"]');
    expect(nav).not.toBeNull();
    const tabs = Array.from(nav!.querySelectorAll("a.canonical-tab"));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["My routines", "Directory"]);
    for (const tab of tabs) {
      expect(tab.querySelector("svg")).not.toBeNull();
    }
  });

  it("shows empty folders until the list is filtered", async () => {
    vi.mocked(foldersApi.list).mockResolvedValue({ ...mockFolders, folders: [...mockFolders.folders, emptyFolder] });
    await renderPage();
    expect(sectionLabels()).toEqual(["Engineering", "Operations", "Ideas", "Unfiled"]);
    expect(section("folder-empty").textContent).toContain("No routines");

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage("/routines?agents=agent-1");
    expect(sectionLabels()).toEqual(["Engineering", "Operations", "Unfiled"]);
  });

  it("omits headings when the company has no folders", async () => {
    vi.mocked(foldersApi.list).mockResolvedValue({ ...mockFolders, folders: [], unfiledCount: 3 });
    vi.mocked(routinesApi.list).mockResolvedValue(mockRoutines.map((routine) => ({ ...routine, folderId: null })));
    await renderPage();
    expect(sectionLabels()).toEqual([]);
    expect(container.textContent).toContain("Daily check");
    expect(buttonNamed("New folder")).toBeTruthy();
  });

  it("keeps folders reachable when there are no routines", async () => {
    vi.mocked(routinesApi.list).mockResolvedValue([]);
    await renderPage();
    expect(sectionLabels()).toEqual(["Engineering", "Operations"]);
    expect(buttonNamed("Folder actions for Engineering")).toBeTruthy();
  });

  it("offers the first folder when there are no routines or folders", async () => {
    vi.mocked(routinesApi.list).mockResolvedValue([]);
    vi.mocked(foldersApi.list).mockResolvedValue({ ...mockFolders, folders: [], unfiledCount: 0 });
    await renderPage("/routines", () => container.textContent?.includes("No active routines."));
    await vi.waitFor(() => expect(buttonNamed("New folder")).toBeTruthy());
    await click(buttonNamed("New folder")!);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("lists a filed built-in routine in its folder", async () => {
    vi.mocked(routinesApi.list).mockResolvedValue([
      { ...mockRoutines[0]!, originKind: "built_in_agent_bundle" },
      { ...mockRoutines[2]!, originKind: "built_in_agent_bundle" },
    ]);
    await renderPage();
    expect(sectionLabels()).toEqual(["Engineering", "Operations", "Built-in routines"]);
    expect(section("folder-eng").textContent).toContain("Daily check");
    expect(section("__built_in_routines").textContent).toContain("Unfiled cleanup");
  });

  it("creates a routine in a folder and edits or deletes the folder from its heading", async () => {
    await renderPage();
    await openMenu(buttonNamed("Folder actions for Operations")!);
    await click(buttonNamed("New routine here")!);
    expect(container.querySelector('[data-testid="create-dialog"]')?.textContent).toBe("folder-ops");

    await openMenu(buttonNamed("Folder actions for Operations")!);
    await click(buttonNamed("Edit folder")!);
    expect(document.querySelector<HTMLInputElement>("#folder-name")?.value).toBe("Operations");
    vi.mocked(foldersApi.update).mockResolvedValue({ ...mockFolders.folders[1]!, name: "Operations" });
    await click(buttonNamed("Save")!);
    await vi.waitFor(() => {
      expect(foldersApi.update).toHaveBeenCalledWith("company-1", "folder-ops", { name: "Operations", color: "emerald" });
      expect(document.querySelector("#folder-name")).toBeNull();
    });

    await openMenu(buttonNamed("Folder actions for Operations")!);
    await click(buttonNamed("Delete folder")!);
    await click(buttonNamed("Delete folder", document.querySelector('[role="alertdialog"]')!)!);
    await vi.waitFor(() => {
      expect(foldersApi.delete).toHaveBeenCalledWith("company-1", "folder-ops");
    });
  });

  it("opens an old folder link at that folder's section", async () => {
    localStorage.setItem(
      routineViewStorageKey("company-1", "user-1"),
      JSON.stringify({ ...defaultRoutineView, groupBy: "none", collapsedGroups: ["folder-ops"] }),
    );
    await renderPage("/routines?folder=folder-ops");
    await vi.waitFor(() => {
      expect(scrolledTo).toEqual(["folder-ops"]);
    });
    expect(section("folder-ops").textContent).toContain("Weekly production reliability review");
    expect(sectionLabels()).toEqual(["Engineering", "Operations", "Unfiled"]);
    expect(locationParams().get("folder")).toBeNull();
  });

  it("shows the full list for a link to a deleted folder", async () => {
    await renderPage("/routines?folder=folder-gone");
    await vi.waitFor(() => {
      expect(locationParams().get("folder")).toBeNull();
    });
    expect(scrolledTo).toEqual([]);
    expect(sectionLabels()).toEqual(["Engineering", "Operations", "Unfiled"]);
  });

  it("puts the directory link on the toolbar only when the directory is enabled", async () => {
    await renderPage();
    const toolbar = () => container.querySelector('[role="toolbar"]')!;
    expect(toolbar().querySelector('a[href="/routines/directory"]')).toBeNull();

    await act(async () => root.unmount());
    root = createRoot(container);
    client.clear();
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    vi.mocked(instanceSettingsApi.getExperimental).mockResolvedValue({ enableInstallableRoutines: true } as never);
    await renderPage();
    await vi.waitFor(() => {
      expect(toolbar().querySelector('a[href="/routines/directory"]')).not.toBeNull();
    });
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
    );

    expect(result.sortedRoutines).toHaveLength(serverMatches.length);
    // Linear work budget: bounded small constant factor of COUNT
    expect(idReads).toBeLessThanOrEqual(COUNT * 4);
  });
});
