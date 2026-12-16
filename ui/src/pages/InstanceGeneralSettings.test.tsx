// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";

const mocks = vi.hoisted(() => ({
  getGeneral: vi.fn(),
  updateGeneral: vi.fn(),
  getHealth: vi.fn(),
  setBreadcrumbs: vi.fn(),
  signOut: {
    error: null,
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getGeneral: mocks.getGeneral,
    updateGeneral: mocks.updateGeneral,
  },
}));
vi.mock("@/api/health", () => ({ healthApi: { get: mocks.getHealth } }));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mocks.setBreadcrumbs }),
}));
vi.mock("@/hooks/useSignOut", () => ({ useSignOut: () => mocks.signOut }));

describe("InstanceGeneralSettings automatic default assignee", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.getGeneral.mockResolvedValue({ automaticDefaultAssignee: true });
    mocks.updateGeneral.mockImplementation(async (patch) => ({ automaticDefaultAssignee: true, ...patch }));
    mocks.getHealth.mockResolvedValue({ status: "ok", hiddenSettings: [] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  async function renderPage() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <InstanceGeneralSettings />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).not.toContain("Loading general settings"));
  }

  it("disables automatic assignment and lists topics in page order", async () => {
    await renderPage();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Automatic default assignee"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("including log display, task creation, backup retention, and data sharing.");

    await act(async () => toggle!.click());

    await vi.waitFor(() =>
      expect(mocks.updateGeneral).toHaveBeenCalledWith(
        { automaticDefaultAssignee: false },
        expect.anything(),
      ),
    );
  });

  it("hides automatic assignment when the deployment manages that setting", async () => {
    mocks.getHealth.mockResolvedValue({
      status: "ok",
      hiddenSettings: ["instance.general.automaticDefaultAssignee"],
    });

    await renderPage();

    expect(container.querySelector('[aria-label="Automatic default assignee"]')).toBeNull();
    expect(container.textContent).not.toContain("Automatic default assignee");
    expect(container.textContent).not.toContain("task creation");
  });
});
