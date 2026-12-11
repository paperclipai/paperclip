// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent, Agent } from "@paperclipai/shared";
import { ActivityFeed } from "./ActivityFeed";

const api = vi.hoisted(() => ({
  listCompact: vi.fn(),
}));

vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/api/activity", () => ({
  activityApi: { list: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/hooks/useSharedPolling", () => ({
  useSharedPollingQuery: () => ({ enabled: true, refetchInterval: false }),
  usePublishSharedQueryData: () => {},
}));
vi.mock("@/lib/polling", () => ({ useVisibilityRefetchInterval: () => false }));
vi.mock("./AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("./FeedCard", () => ({ FeedCard: () => null }));
vi.mock("./ActivityRow", () => ({ ActivityRow: () => null }));
vi.mock("./ActivityList", () => ({ ActivityList: () => null }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: () => null,
  DropdownMenuContent: () => null,
  DropdownMenuRadioGroup: () => null,
  DropdownMenuRadioItem: () => null,
  DropdownMenuTrigger: () => null,
  DropdownMenuSeparator: () => null,
  DropdownMenuCheckboxItem: () => null,
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: () => null,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/ui/button", () => ({ Button: () => null }));

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

const indexRow = (id: string, identifier: string, title: string) =>
  ({ id, identifier, title, updatedAt: new Date().toISOString() }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  api.listCompact.mockResolvedValue([indexRow("t1", "T1", "Recent task")]);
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

describe("ActivityFeed task name resolution", () => {
  it("resolves names from one bounded, most-recently-updated index page", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActivityFeed />
        </QueryClientProvider>,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(api.listCompact).toHaveBeenCalledTimes(1);
    const [companyId, filters] = api.listCompact.mock.calls[0]!;
    expect(companyId).toBe("company-1");
    expect(filters).toMatchObject({
      projection: "index",
      limit: 200,
      sortField: "updated",
      sortDir: "desc",
    });
  });
});
