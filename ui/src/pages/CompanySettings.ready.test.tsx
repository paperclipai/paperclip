// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CompanySettings } from "./CompanySettings";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  companiesLoading: false,
  hasSelectedCompany: true,
  listMembers: vi.fn(),
  stopStatus: vi.fn(),
  usePageContentReady: vi.fn(),
}));

const mockCompany = vi.hoisted(() => ({
  id: "company-1",
  name: "Acme Co",
  description: "",
  status: "active",
  issuePrefix: "ACM",
  logoUrl: null,
  requireBoardApprovalForNewAgents: false,
  defaultDecisionOwnerUserId: null,
  budgetOwnerUserId: null,
  aiBillingPolicy: "allow_paid" as const,
  interactionResolverGovernance: {},
}));

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("../api/companies", () => ({
  companiesApi: {
    stopStatus: (companyId: string) => state.stopStatus(companyId),
    emergencyStop: vi.fn(),
    emergencyResume: vi.fn(),
    update: vi.fn(),
    archive: vi.fn(),
  },
}));

vi.mock("../api/access", () => ({
  accessApi: {
    listMembers: (companyId: string) => state.listMembers(companyId),
  },
}));

vi.mock("../api/assets", () => ({
  assetsApi: {
    uploadCompanyLogo: vi.fn(),
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: state.hasSelectedCompany ? [mockCompany] : [],
    selectedCompanyId: state.selectedCompanyId,
    selectedCompany: state.hasSelectedCompany ? mockCompany : null,
    setSelectedCompanyId: vi.fn(),
    loading: state.companiesLoading,
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  useOptionalToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../hooks/useCloudInstance", () => ({
  useCloudInstance: () => null,
}));

vi.mock("../hooks/useCompanyLifecycleAccess", () => ({
  useCompanyLifecycleAccess: () => ({
    isKnown: true,
    accessFor: () => ({ canArchive: false }),
  }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean, paintedAt?: number | null, options?: { enabled?: boolean }) =>
    state.usePageContentReady(ready, paintedAt, options),
}));

vi.mock("../components/observability/AgentObservabilitySettings", () => ({
  AgentObservabilitySettingsSection: () => <div data-testid="observability-settings" />,
}));

vi.mock("./InstanceGeneralSettings", () => ({
  InstanceGeneralSettings: () => <div data-testid="instance-general-settings" />,
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("CompanySettings page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    onlineManager.setOnline(true);
    state.selectedCompanyId = "company-1";
    state.companiesLoading = false;
    state.hasSelectedCompany = true;
    state.listMembers.mockReset();
    state.stopStatus.mockReset();
    state.usePageContentReady.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });

  it("signals ready once members settle even while secondary stop-status query remains pending", async () => {
    const membersRequest = deferred<{ members: []; access: { currentUserRole: string } }>();
    const stopStatusRequest = deferred<unknown>();
    state.listMembers.mockReturnValue(membersRequest.promise);
    state.stopStatus.mockReturnValue(stopStatusRequest.promise);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady).toHaveBeenCalled();
    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    await act(async () => {
      membersRequest.resolve({ members: [], access: { currentUserRole: "owner" } });
      await membersRequest.promise;
    });

    await vi.waitFor(() => {
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("stays unready while paused offline without cached members data", async () => {
    onlineManager.setOnline(false);
    state.listMembers.mockReturnValue(new Promise(() => {}));
    state.stopStatus.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);
  });

  it("signals ready when the members query settles in a non-transient error", async () => {
    state.listMembers.mockRejectedValue(new Error("members unavailable"));
    state.stopStatus.mockReturnValue(new Promise(() => {}));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
    });
  });

  it("handles company selection loading and empty selection states", async () => {
    state.selectedCompanyId = null;
    state.hasSelectedCompany = false;
    state.companiesLoading = true;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(false);

    state.companiesLoading = false;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.usePageContentReady.mock.calls.at(-1)?.[0]).toBe(true);
  });
});
