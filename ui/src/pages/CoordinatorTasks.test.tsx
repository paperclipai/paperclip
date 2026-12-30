// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastProvider } from "@/context/ToastContext";
import { CoordinatorTasks } from "./CoordinatorTasks";

const scope = vi.hoisted(() => ({ companyId: "company-a", userId: "user-a", updateError: null as Error | null }));
const noop = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: scope.companyId }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: noop }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: scope.userId, loaded: true }),
}));
vi.mock("@/hooks/useUpdateIssueMutation", () => ({
  useUpdateIssueMutation: () => ({
    mutate: noop,
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined,
    error: scope.updateError,
  }),
}));

it("remembers the layout after reloading and keeps it scoped to the viewer and organization", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (navigation: number) => act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter key={navigation} initialEntries={["/issues?view=all"]}>
          <TooltipProvider>
            <ToastProvider>
              <CoordinatorTasks />
            </ToastProvider>
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const pressed = (label: string) => button(label).getAttribute("aria-pressed");

  try {
    await render(0);
    expect(pressed("List view")).toBe("true");
    await act(async () => button("Board view").click());
    expect(pressed("Board view")).toBe("true");
    await render(1);
    expect(pressed("Board view")).toBe("true");

    scope.companyId = "company-b";
    await render(1);
    expect(pressed("List view")).toBe("true");
    scope.companyId = "company-a";
    scope.userId = "user-b";
    await render(1);
    expect(pressed("List view")).toBe("true");
    scope.userId = "user-a";
    await render(1);
    expect(pressed("Board view")).toBe("true");

    await act(async () => button("List view").click());
    await render(2);
    expect(pressed("List view")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

it("enables the filter indicator and shows '<agent name>'s Tasks' with avatar when participantAgentId is set", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setBreadcrumbsMock.mockClear();
  const agents = [
    { id: "agent-1", companyId: "company-a", name: "Antigravity", urlKey: "antigravity", status: "active", role: "general" },
    { id: "agent-2", companyId: "company-a", name: "Codex", urlKey: "codex", status: "active", role: "general" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/agents")) return Response.json(agents);
    if (url.includes("/users")) return Response.json({ users: [] });
    return Response.json([]);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/issues?participantAgentId=agent-1&view=all"]}>
            <TooltipProvider>
              <CoordinatorTasks />
              <LocationProbe />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const filterButton = container.querySelector<HTMLButtonElement>('button[title="Filters: 1"]');
    expect(filterButton).toBeTruthy();
    expect(filterButton?.textContent).toContain("1");

    const latestCrumbs = setBreadcrumbsMock.mock.calls.at(-1)?.[0];
    expect(latestCrumbs).toHaveLength(1);
    expect(latestCrumbs[0]?.label).toBe("Antigravity's Tasks");
    expect(latestCrumbs[0]?.leading).toBeTruthy();
    expect(latestCrumbs[0]?.leadingKey).toContain("agent-1");

    await act(async () => {
      filterButton!.click();
    });
    const participantCheckbox = document.querySelector<HTMLElement>(
      '[data-filter-options="participant-agent"] [role="checkbox"]',
    );
    expect(participantCheckbox).toBeTruthy();
    expect(participantCheckbox?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      participantCheckbox!.click();
    });
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/issues?view=all");
    expect(container.querySelector('button[title="Filter"]')).toBeTruthy();
    const clearedCrumbs = setBreadcrumbsMock.mock.calls.at(-1)?.[0];
    expect(clearedCrumbs).toEqual([{ label: "Tasks" }]);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("keeps the list rendered when a task update fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  scope.updateError = new Error("Update refused");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/issues?view=all"]}>
            <TooltipProvider>
              <ToastProvider>
                <CoordinatorTasks />
              </ToastProvider>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("No tasks in this organization"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    scope.updateError = null;
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
