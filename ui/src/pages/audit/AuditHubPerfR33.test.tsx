// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoardBootstrapSession } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore, type ConnectivityStore } from "@/lib/connectivity";
import { queryKeys } from "@/lib/queryKeys";
import { AuditFeed } from "./AuditFeed";
import { AuditHub } from "./AuditHub";

const getCurrentBoardAccessMock = vi.hoisted(() => vi.fn());
const listUserDirectoryMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());
const navigateMock = vi.hoisted(() => vi.fn());
const budgetsOverviewMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/access")>();
  return {
    ...actual,
    accessApi: {
      ...actual.accessApi,
      getCurrentBoardAccess: () => getCurrentBoardAccessMock(),
      listUserDirectory: (...args: unknown[]) => listUserDirectoryMock(...args),
    },
  };
});

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => listAgentsMock(...args),
  },
}));

vi.mock("@/api/budgets", () => ({
  budgetsApi: {
    overview: (...args: unknown[]) => budgetsOverviewMock(...args),
    upsertPolicy: vi.fn(),
    resolveIncident: vi.fn(),
  },
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ managed: false }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set() }),
  hidesCompanySection: () => false,
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => navigateMock,
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flushReact() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

function seedWarmSessionAndBoardAccess(client: QueryClient, userId = "user-1") {
  const now = Date.now();
  const session: BoardBootstrapSession = {
    session: { id: "sess-1", userId },
    user: { id: userId, email: "admin@example.test", name: "Admin", image: null },
    sentryDsn: null,
    boardBootstrap: {
      userId,
      companies: [],
      boardAccess: {
        userId,
        isInstanceAdmin: true,
        companyIds: ["company-1"],
      },
    },
  };
  client.setQueryData(queryKeys.auth.session, session, { updatedAt: now });
  client.setQueryData([...queryKeys.access.currentBoardAccess, userId], session.boardBootstrap!.boardAccess, {
    updatedAt: now,
  });
}

describe("AuditHub and AuditFeed board-access cache & tab-switch deduplication", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let store: ConnectivityStore;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    getCurrentBoardAccessMock.mockReset();
    listUserDirectoryMock.mockReset();
    listAgentsMock.mockReset();
    navigateMock.mockReset();
    budgetsOverviewMock.mockReset();

    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "user-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: ["company-1"],
      memberships: [],
    });
    listAgentsMock.mockResolvedValue([]);
    listUserDirectoryMock.mockResolvedValue({ users: [] });
    budgetsOverviewMock.mockResolvedValue({
      companyId: "company-1",
      policies: [],
      activeIncidents: [],
      pausedAgentCount: 0,
      pausedProjectCount: 0,
      pendingApprovalCount: 0,
    });
    store = createConnectivityStore();
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("reuses warm boardAccessQueryOptions cache in AuditFeed without firing /cli-auth/me or aborting audit/agent-actions", async () => {
    const abortedSignals: boolean[] = [];
    const getSpy = vi.spyOn(api, "get").mockImplementation(async (_path, options) => {
      const signal = options?.signal;
      if (signal) {
        signal.addEventListener("abort", () => {
          abortedSignals.push(true);
        });
      }
      return {
        items: [],
        nextCursor: null,
        accessTier: "full",
      };
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    seedWarmSessionAndBoardAccess(client);

    await act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ConnectivityProvider store={store}>
            <AuditFeed companyId="company-1" mode="agents" hideHeader />
          </ConnectivityProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(abortedSignals).toHaveLength(0);
    client.clear();
  });

  it("does not redundantly navigate when selecting the active AuditHub section and fires 1x budgets/overview with 0 aborts on Activity -> Budgets", async () => {
    const abortedFeedSignals: boolean[] = [];
    const abortedBudgetSignals: boolean[] = [];
    const getSpy = vi.spyOn(api, "get").mockImplementation(async (_path, options) => {
      options?.signal?.addEventListener("abort", () => {
        abortedFeedSignals.push(true);
      });
      return {
        items: [],
        nextCursor: null,
        accessTier: "full",
      };
    });
    budgetsOverviewMock.mockImplementation(async (_companyId: string, options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener("abort", () => {
        abortedBudgetSignals.push(true);
      });
      return {
        companyId: "company-1",
        policies: [],
        activeIncidents: [],
        pausedAgentCount: 0,
        pausedProjectCount: 0,
        pendingApprovalCount: 0,
      };
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    seedWarmSessionAndBoardAccess(client);

    await act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ConnectivityProvider store={store}>
            <AuditHub section="activity" />
          </ConnectivityProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(0);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(abortedFeedSignals).toHaveLength(0);

    // Clicking the already-active Activity tab must not trigger a redundant navigation.
    const tabs = Array.from(container.querySelectorAll('[role="tab"]')) as HTMLElement[];
    const activityTab = tabs.find((el) => el.textContent?.trim() === "Activity");
    const budgetsTab = tabs.find((el) => el.textContent?.trim() === "Budgets");
    expect(activityTab).toBeDefined();
    expect(budgetsTab).toBeDefined();
    await act(() => {
      activityTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      activityTab!.click();
    });
    expect(navigateMock).toHaveBeenCalledTimes(0);

    // Selecting Budgets navigates to /activity/budgets once, then the resulting route loads 1x budgets/overview with 0 aborts.
    await act(() => {
      budgetsTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      budgetsTab!.click();
    });
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith("/activity/budgets");

    await act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ConnectivityProvider store={store}>
            <AuditHub section="budgets" />
          </ConnectivityProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(budgetsOverviewMock).toHaveBeenCalledTimes(1);
    expect(abortedBudgetSignals).toHaveLength(0);
    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(0);
    client.clear();
  });

  it("hydrates /cli-auth/me once for a non-admin with minimal bootstrap so denied members fire 0 privileged audit or locked directory reads", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({
      items: [],
      nextCursor: null,
      accessTier: "basic",
    });
    getCurrentBoardAccessMock.mockResolvedValue({
      userId: "member-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [
        {
          companyId: "company-1",
          membershipRole: "operator",
          status: "active",
          permissionKeys: [],
        },
      ],
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const now = Date.now();
    const session: BoardBootstrapSession = {
      session: { id: "sess-member", userId: "member-1" },
      user: { id: "member-1", email: "member@example.test", name: "Member", image: null },
      sentryDsn: null,
      boardBootstrap: {
        userId: "member-1",
        companies: [],
        boardAccess: {
          userId: "member-1",
          isInstanceAdmin: false,
          companyIds: ["company-1"],
        },
      },
    };
    client.setQueryData(queryKeys.auth.session, session, { updatedAt: now });
    client.setQueryData([...queryKeys.access.currentBoardAccess, "member-1"], session.boardBootstrap!.boardAccess, {
      updatedAt: now,
    });

    await act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ConnectivityProvider store={store}>
            <AuditFeed companyId="company-1" mode="agents" lockedAgentId="agent-1" hideHeader />
          </ConnectivityProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(listAgentsMock).toHaveBeenCalledTimes(0);
    expect(listUserDirectoryMock).toHaveBeenCalledTimes(0);

    // Remounting within staleTime reuses the hydrated memberships in the shared cache without refetching /cli-auth/me.
    await act(() => {
      root.unmount();
    });
    root = createRoot(container);
    await act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <ConnectivityProvider store={store}>
            <AuditFeed companyId="company-1" mode="agents" lockedAgentId="agent-1" hideHeader />
          </ConnectivityProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(getCurrentBoardAccessMock).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(listAgentsMock).toHaveBeenCalledTimes(0);
    expect(listUserDirectoryMock).toHaveBeenCalledTimes(0);
    client.clear();
  });
});
