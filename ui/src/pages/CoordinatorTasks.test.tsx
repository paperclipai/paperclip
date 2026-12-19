// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CoordinatorTasks } from "./CoordinatorTasks";

const scope = vi.hoisted(() => ({ companyId: "company-a", userId: "user-a" }));
const noop = vi.hoisted(() => vi.fn());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: scope.companyId }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: noop }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: noop }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: scope.userId, loaded: true }),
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
            <CoordinatorTasks />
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

it("keeps every search character while URL navigation is pending", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const pendingLoads: Array<() => void> = [];
  const router = createMemoryRouter([{
    path: "/issues",
    loader: ({ request }) => new URL(request.url).searchParams.has("q")
      ? new Promise<null>((resolve) => pendingLoads.push(() => resolve(null)))
      : null,
    element: <TooltipProvider><CoordinatorTasks /></TooltipProvider>,
  }], { initialEntries: ["/issues?view=all"] });

  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    for (const character of "paperclip") {
      await act(async () => {
        setNativeValue.call(input, `${input.value}${character}`);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    expect(input.value).toBe("paperclip");
    await act(async () => pendingLoads.splice(0).forEach(resolve => resolve()));
    expect(input.value).toBe("paperclip");
    expect(router.state.location.search).toContain("q=paperclip");
  } finally {
    await act(async () => root.unmount());
    await router.dispose();
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["a different query", "/issues?view=all&q=external", "external"],
  ["no query", "/issues?view=all", ""],
])("accepts external navigation to %s while a search replacement is pending", async (_label, target, expected) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const pendingLoads: Array<() => void> = [];
  const router = createMemoryRouter([{
    path: "/issues",
    loader: ({ request }) => new URL(request.url).searchParams.has("q")
      ? new Promise<null>((resolve) => pendingLoads.push(() => resolve(null)))
      : null,
    element: <TooltipProvider><CoordinatorTasks /></TooltipProvider>,
  }], { initialEntries: ["/issues?view=all"] });

  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    await act(async () => {
      setNativeValue.call(input, "draft");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("draft");

    let navigation: Promise<void>;
    await act(async () => {
      navigation = router.navigate(target);
      await Promise.resolve();
    });
    await act(async () => pendingLoads.splice(0).forEach(resolve => resolve()));
    await act(async () => navigation!);

    expect(input.value).toBe(expected);
    expect(new URLSearchParams(router.state.location.search).get("q") ?? "").toBe(expected);
  } finally {
    await act(async () => root.unmount());
    await router.dispose();
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
