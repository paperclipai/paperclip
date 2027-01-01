// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskPanelPeekContext, type TaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { TaskChatPausedTakeover } from "./TaskChatPausedTakeover";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "PAU" } }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1" }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.restoreAllMocks();
});

it("navigates to the ancestor task instead of opening it in the side panel when Resume subtree is clicked", async () => {
  const open = vi.fn();
  const peek: TaskPanelPeek = {
    open,
    isOpen: () => false,
    currentTaskRefs: ["child-id", "PAU-2"],
    opensOnClick: true,
  };

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/PAU/issues/PAU-2"]}>
        <QueryClientProvider client={client}>
          <TaskPanelPeekContext.Provider value={peek}>
            <Routes>
              <Route
                path="/:companyPrefix/issues/:issueId"
                element={
                  <>
                    <LocationProbe />
                    <TaskChatPausedTakeover scope="subtree" resumeHref="/issues/PAU-1" />
                  </>
                }
              />
            </Routes>
          </TaskPanelPeekContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });

  const resumeLink = container.querySelector<HTMLAnchorElement>("a")!;
  expect(resumeLink).toBeTruthy();
  expect(resumeLink.textContent).toContain("Resume subtree");
  expect(resumeLink.hasAttribute("data-side-panel-click")).toBe(false);

  await act(async () => {
    resumeLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

  expect(open).not.toHaveBeenCalled();
  expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/PAU/issues/PAU-1");
});
