// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "./CommandPalette";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const COMPANY_ID = "company-1";

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: vi.fn().mockResolvedValue([]),
    listCompact: vi.fn().mockResolvedValue([]),
    listLabels: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: { list: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/api/auth", () => ({
  authApi: { getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }) },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: vi.fn().mockResolvedValue({}) },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: COMPANY_ID }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn(), openNewAgent: vi.fn() }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }),
}));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({
  useCombinedInboxTasksEnabled: () => ({ enabled: false }),
}));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));
vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: "/ACME/issues", search: "", hash: "" }),
}));
vi.mock("@/components/AgentIdentity", () => ({
  AgentIdentity: ({ agent }: { agent: { name: string } }) => <span>{agent.name}</span>,
}));

describe("CommandPalette stable modal height", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  });

  it("keeps a fixed list height so the modal does not shrink or jump when search results are empty", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    });

    const list = document.body.querySelector('[data-slot="command-list"]');
    expect(list).not.toBeNull();
    expect(list?.classList.contains("h-(--sz-300px)")).toBe(true);
    expect(list?.classList.contains("max-h-(--sz-60vh)")).toBe(true);
    expect(document.body.querySelector('[data-testid="command-search-all"]')).toBeNull();

    const input = document.body.querySelector<HTMLInputElement>('[data-slot="command-input"]');
    expect(input).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "zzzznonexistentquery");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(input?.value).toBe("zzzznonexistentquery");
    const searchAll = document.body.querySelector('[data-testid="command-search-all"]');
    expect(searchAll).not.toBeNull();
    expect(searchAll?.textContent).toContain("zzzznonexistentquery");
    const visibleItems = document.body.querySelectorAll('[data-slot="command-item"]');
    expect(visibleItems).toHaveLength(1);
    expect(visibleItems[0]).toBe(searchAll);

    const listAfterSearch = document.body.querySelector('[data-slot="command-list"]');
    expect(listAfterSearch).not.toBeNull();
    expect(listAfterSearch?.classList.contains("h-(--sz-300px)")).toBe(true);
    expect(listAfterSearch?.classList.contains("max-h-(--sz-60vh)")).toBe(true);
  });
});
