// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountSessionQueryOptions } from "../api/companies-query";
import { queryKeys } from "../lib/queryKeys";

const mocks = vi.hoisted(() => ({
  decisionQueuesList: vi.fn(),
  attentionList: vi.fn(),
  agentsList: vi.fn(),
  getSession: vi.fn(),
  listProposals: vi.fn(),
  setBreadcrumbs: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useParams: () => ({ key: "triage" }) };
});

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mocks.setBreadcrumbs }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: mocks.pushToast }),
}));

vi.mock("../hooks/useInboxBadge", () => ({
  useInboxDismissals: () => ({ dismiss: vi.fn(), snooze: vi.fn() }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: vi.fn(),
}));

vi.mock("../api/decisionQueues", () => ({
  decisionQueuesApi: { list: mocks.decisionQueuesList, update: vi.fn() },
}));

vi.mock("../api/attention", () => ({
  attentionApi: { list: mocks.attentionList },
}));

vi.mock("../api/agents", () => ({
  agentsApi: { list: mocks.agentsList },
}));

vi.mock("../api/auth", () => ({
  authApi: { getSession: mocks.getSession },
}));

vi.mock("../api/secrets", () => ({
  secretsApi: { listProposals: mocks.listProposals },
}));

import { DecisionQueuePage } from "./DecisionQueuePage";
import { ProposalsTab } from "./secrets/ProposalsTab";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function triggerWindowFocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    window.dispatchEvent(new Event("focus"));
    await Promise.resolve();
  });
  await flush();
}

describe("DecisionQueuePage and ProposalsTab query caching", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.clearAllMocks();
    mocks.decisionQueuesList.mockResolvedValue([
      {
        key: "triage",
        title: "Triage",
        description: null,
        itemCount: 0,
        seedRulesEnabled: false,
        seedRules: [],
        updatedAt: "2026-04-01T00:00:00.000Z",
      },
    ]);
    mocks.attentionList.mockResolvedValue({
      items: [],
      generatedAt: "2026-04-01T00:00:00.000Z",
    });
    mocks.agentsList.mockResolvedValue([]);
    mocks.getSession.mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });
    mocks.listProposals.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    container.remove();
  });

  it("caches DecisionQueuePage queries, shares session cache, skips stale focus refetches, refetches on expired revisit and invalidation", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(accountSessionQueryOptions.queryKey, {
      user: { id: "user-1" },
      session: { userId: "user-1" },
    });

    const renderPage = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/decisions/queues/triage"]}>
          <DecisionQueuePage />
        </MemoryRouter>
      </QueryClientProvider>
    );

    let root = createRoot(container);
    await act(async () => {
      root.render(renderPage());
    });
    await flush();
    expect(container.querySelector("[data-decision-queue-rail]")).not.toBeNull();
    expect(mocks.decisionQueuesList).toHaveBeenCalledTimes(1);
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
    expect(mocks.getSession).toHaveBeenCalledTimes(0);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderPage());
    });
    await flush();
    expect(container.querySelector("[data-decision-queue-rail]")).not.toBeNull();
    expect(mocks.decisionQueuesList).toHaveBeenCalledTimes(1);
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
    expect(mocks.getSession).toHaveBeenCalledTimes(0);

    now += 180_000;
    await triggerWindowFocus();
    expect(mocks.decisionQueuesList).toHaveBeenCalledTimes(1);
    expect(mocks.attentionList).toHaveBeenCalledTimes(1);
    expect(mocks.getSession).toHaveBeenCalledTimes(0);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderPage());
    });
    await flush();
    expect(mocks.decisionQueuesList).toHaveBeenCalledTimes(2);
    expect(mocks.attentionList).toHaveBeenCalledTimes(2);
    expect(mocks.getSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.decisionQueues.list("company-1") });
      await queryClient.invalidateQueries({ queryKey: queryKeys.attention("company-1") });
    });
    await flush();
    expect(mocks.decisionQueuesList).toHaveBeenCalledTimes(3);
    expect(mocks.attentionList).toHaveBeenCalledTimes(3);

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });

  it("caches ProposalsTab queries while fresh, refreshes on stale focus and expired revisit, and refetches on invalidation", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderTab = () => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ProposalsTab companyId="company-1" providerConfigs={[]} />
        </MemoryRouter>
      </QueryClientProvider>
    );

    let root = createRoot(container);
    await act(async () => {
      root.render(renderTab());
    });
    await flush();
    expect(mocks.listProposals).toHaveBeenCalledTimes(4);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderTab());
    });
    await flush();
    expect(mocks.listProposals).toHaveBeenCalledTimes(4);

    now += 10_000;
    await triggerWindowFocus();
    expect(mocks.listProposals).toHaveBeenCalledTimes(4);

    now += 180_000;
    await triggerWindowFocus();
    expect(mocks.listProposals).toHaveBeenCalledTimes(8);

    now += 180_000;
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(renderTab());
    });
    await flush();
    expect(mocks.listProposals).toHaveBeenCalledTimes(12);

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["secret-proposals", "company-1"] });
    });
    await flush();
    expect(mocks.listProposals).toHaveBeenCalledTimes(16);

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });
});
