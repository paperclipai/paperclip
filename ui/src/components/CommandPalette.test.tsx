// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { CommandPalette } from "./CommandPalette";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  listLabels: vi.fn(),
}));

vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }) } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: vi.fn().mockResolvedValue({}) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {}, openNewAgent: () => {} }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ setSidebarOpen: () => {}, isMobile: false }) }));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({ useCombinedInboxTasksEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useResponsibilitiesEnabled", () => ({ useResponsibilitiesEnabled: () => ({ enabled: false }) }));
vi.mock("@/lib/company-projects-query", () => ({
  companyProjectsQuery: () => ({ queryKey: ["projects"], queryFn: () => Promise.resolve([]) }),
}));
vi.mock("@/lib/router", () => ({ useLocation: () => ({ pathname: "/" }), useNavigate: () => () => {} }));
vi.mock("./AgentIdentity", () => ({ AgentIdentity: () => null }));
vi.mock("./Identity", () => ({ Identity: () => null }));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver ??= ResizeObserverStub;

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

const task = (id: string, title: string): Issue =>
  ({ id, companyId: "company-1", title, identifier: id.toUpperCase(), status: "todo" }) as Issue;

async function openPalette() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <CommandPalette />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
  });
  // Let enabled queries fire.
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue([task("t1", "Recent task")]);
  api.listLabels.mockResolvedValue([]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
});

describe("CommandPalette quick-access task list", () => {
  it("loads a bounded, most-recently-updated page instead of the company list", async () => {
    await openPalette();

    expect(api.list).toHaveBeenCalledTimes(1);
    const [companyId, filters] = api.list.mock.calls[0]!;
    expect(companyId).toBe("company-1");
    expect(filters).toMatchObject({
      limit: 20,
      sortField: "updated",
      sortDir: "desc",
    });
  });

  it("does not fetch the quick-access list before the palette opens", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CommandPalette />
        </QueryClientProvider>,
      );
    });
    expect(api.list).not.toHaveBeenCalled();
  });
});
