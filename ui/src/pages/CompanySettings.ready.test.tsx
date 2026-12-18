// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKUP_RETENTION } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import { CompanySettings } from "./CompanySettings";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  companiesLoading: false,
  hasSelectedCompany: true,
  listMembers: vi.fn(),
  stopStatus: vi.fn(),
  getGeneral: vi.fn(),
  getHealth: vi.fn(),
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

const sampleGeneral = {
  censorUsernameInLogs: false,
  feedbackDataSharingPreference: "prompt" as const,
  backupRetention: DEFAULT_BACKUP_RETENTION,
};

const sampleHealth = {
  status: "ok",
  deploymentMode: "local_trusted" as const,
  deploymentExposure: "private" as const,
  authReady: true,
  bootstrapStatus: "ready" as const,
  bootstrapInviteActive: false,
  hiddenSettings: [],
};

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

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getGeneral: () => state.getGeneral(),
    updateGeneral: vi.fn(),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: () => state.getHealth(),
  },
}));

vi.mock("@/hooks/useSignOut", () => ({
  useSignOut: () => ({
    mutate: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    error: null,
  }),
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

vi.mock("../components/observability/AgentObservabilitySettings", () => ({
  AgentObservabilitySettingsSection: () => <div data-testid="observability-settings" />,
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
    resetPageContentGatesForTest();
    state.selectedCompanyId = "company-1";
    state.companiesLoading = false;
    state.hasSelectedCompany = true;
    state.listMembers.mockReset();
    state.stopStatus.mockReset();
    state.getGeneral.mockReset().mockResolvedValue(sampleGeneral);
    state.getHealth.mockReset().mockResolvedValue(sampleHealth);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    resetPageContentGatesForTest();
    container.remove();
    queryClient.clear();
  });

  it("waits for both members and the real embedded InstanceGeneralSettings child before signaling ready, without waiting on stop-status", async () => {
    const membersRequest = deferred<{ members: []; access: { currentUserRole: string } }>();
    const generalRequest = deferred<typeof sampleGeneral>();
    const healthRequest = deferred<typeof sampleHealth>();
    const stopStatusRequest = deferred<unknown>();
    state.listMembers.mockReturnValue(membersRequest.promise);
    state.getGeneral.mockReturnValue(generalRequest.promise);
    state.getHealth.mockReturnValue(healthRequest.promise);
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

    expect(readPageContentGates().contentCount).toBe(2);
    expect(readPageContentGates().pendingContentCount).toBe(2);

    await act(async () => {
      membersRequest.resolve({ members: [], access: { currentUserRole: "owner" } });
      await membersRequest.promise;
    });

    await vi.waitFor(() => {
      expect(readPageContentGates().pendingContentCount).toBe(1);
    });
    expect(container.textContent).toContain("Loading general settings...");

    await act(async () => {
      generalRequest.resolve(sampleGeneral);
      healthRequest.resolve(sampleHealth);
      await Promise.all([generalRequest.promise, healthRequest.promise]);
    });

    await vi.waitFor(() => {
      expect(readPageContentGates().pendingContentCount).toBe(0);
      expect(readPageContentGates().lastContentReadyAt).not.toBeNull();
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

    expect(readPageContentGates().pendingContentCount).toBeGreaterThan(0);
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
      expect(readPageContentGates().pendingContentCount).toBe(0);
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

    expect(readPageContentGates().pendingContentCount).toBe(1);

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

    await vi.waitFor(() => {
      expect(readPageContentGates().pendingContentCount).toBe(0);
    });
  });
});
