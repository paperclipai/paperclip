// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinatorTaskViews } from "./CoordinatorTaskViews";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "TST" },
    companies: [{ id: "company-1", issuePrefix: "TST" }],
  }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: "user-1", loaded: true }),
}));
vi.mock("./Inbox", () => ({
  Inbox: ({ tab, toolbarContext }: { tab?: string; toolbarContext?: React.ReactNode }) => (
    <div data-testid="mock-inbox" data-tab={tab}>
      {toolbarContext}
    </div>
  ),
}));
vi.mock("./CoordinatorTasks", () => ({
  CoordinatorTasks: ({ viewControl }: { viewControl?: React.ReactNode }) => (
    <div data-testid="mock-coordinator-tasks">{viewControl}</div>
  ),
}));

function LocationDisplay() {
  const loc = useLocation();
  return <span data-testid="location">{`${loc.pathname}${loc.search}`}</span>;
}

describe("CoordinatorTaskViews redirect & view switching", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("redirects /TST/issues without a view param to ?view=mine for new users without hook-order errors", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/TST/issues"]}>
            <Routes>
              <Route
                path="/:companyPrefix/issues"
                element={
                  <>
                    <LocationDisplay />
                    <CoordinatorTaskViews />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/TST/issues?view=mine");
    expect(container.querySelector('[data-testid="mock-inbox"]')?.getAttribute("data-tab")).toBe("mine");
  });

  it("preserves a saved ?view=all preference when returning to /TST/issues", async () => {
    localStorage.setItem(JSON.stringify(["paperclip:coordinator-task-view:v2", "company-1", "user-1"]), "all");
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/TST/issues"]}>
            <Routes>
              <Route
                path="/:companyPrefix/issues"
                element={
                  <>
                    <LocationDisplay />
                    <CoordinatorTaskViews />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/TST/issues?view=all");
    expect(container.querySelector('[data-testid="mock-coordinator-tasks"]')).not.toBeNull();
  });

  it.each(["updated=7d", "updatedFrom=2026-01-01", "updatedTo=2026-01-31"])(
    "redirects date-filtered /TST/issues?%s to ?view=all instead of Mine",
    async (query) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[`/TST/issues?${query}`]}>
              <Routes>
                <Route
                  path="/:companyPrefix/issues"
                  element={
                    <>
                      <LocationDisplay />
                      <CoordinatorTaskViews />
                    </>
                  }
                />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      expect(container.querySelector('[data-testid="location"]')?.textContent).toBe(`/TST/issues?${query}&view=all`);
      expect(container.querySelector('[data-testid="mock-coordinator-tasks"]')).not.toBeNull();
    },
  );

  it("redirects legacy ?view=inbox to ?view=mine without hook-order errors", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/TST/issues?view=inbox"]}>
            <Routes>
              <Route
                path="/:companyPrefix/issues"
                element={
                  <>
                    <LocationDisplay />
                    <CoordinatorTaskViews />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/TST/issues?view=mine");
    expect(container.querySelector('[data-testid="mock-inbox"]')?.getAttribute("data-tab")).toBe("mine");
  });
});
