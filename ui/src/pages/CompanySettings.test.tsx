// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyStopStatus } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CompanySettings } from "./CompanySettings";
import { CompanyAccess } from "./CompanyAccess";

const stopStatusMock = vi.hoisted(() => vi.fn());
const emergencyStopMock = vi.hoisted(() => vi.fn());
const emergencyResumeMock = vi.hoisted(() => vi.fn());
const listMembersMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());
const listJoinRequestsMock = vi.hoisted(() => vi.fn());
const listInvitesMock = vi.hoisted(() => vi.fn());
const listCloudStacksMock = vi.hoisted(() => vi.fn());

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  Navigate: ({ to }: { to: string }) => <div data-testid="navigate">{to}</div>,
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

vi.mock("../api/companies", () => ({
  companiesApi: {
    stopStatus: (companyId: string) => stopStatusMock(companyId),
    emergencyStop: (companyId: string, reason: string | null) => emergencyStopMock(companyId, reason),
    emergencyResume: (companyId: string) => emergencyResumeMock(companyId),
    update: vi.fn(),
    archive: vi.fn(),
  },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listMembers: (companyId: string) => listMembersMock(companyId),
    listJoinRequests: (companyId: string, status: string) => listJoinRequestsMock(companyId, status),
    listInvites: (companyId: string, options: unknown) => listInvitesMock(companyId, options),
    updateMember: vi.fn(),
    archiveMember: vi.fn(),
    approveJoinRequest: vi.fn(),
    rejectJoinRequest: vi.fn(),
  },
}));

vi.mock("@/api/assets", () => ({
  assetsApi: {
    uploadCompanyLogo: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (companyId: string) => listAgentsMock(companyId),
  },
}));

vi.mock("@/api/cloud", () => ({
  cloudApi: {
    listStacks: () => listCloudStacksMock(),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: vi.fn().mockResolvedValue([]),
  },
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
const mockCompanies = vi.hoisted(() => [mockCompany]);
const mockSetSelectedCompanyId = vi.hoisted(() => vi.fn());
const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());
const mockPushToast = vi.hoisted(() => vi.fn());
const mockHiddenSettings = vi.hoisted(() => new Set<string>());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: mockCompanies,
    selectedCompanyId: "company-1",
    selectedCompany: mockCompany,
    setSelectedCompanyId: mockSetSelectedCompanyId,
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/context/ToastContext", () => ({
  useOptionalToastActions: () => ({ pushToast: mockPushToast }),
  useToast: () => ({ pushToast: mockPushToast }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => null,
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: mockHiddenSettings }),
}));

vi.mock("@/hooks/useCompanyLifecycleAccess", () => ({
  useCompanyLifecycleAccess: () => ({
    isKnown: true,
    accessFor: () => ({ canArchive: false }),
  }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => ({ slots: [], isLoading: false, errorMessage: null }),
}));

vi.mock("../components/observability/AgentObservabilitySettings", () => ({
  AgentObservabilitySettingsSection: () => <div data-testid="observability-settings" />,
}));

vi.mock("./InstanceGeneralSettings", () => ({
  InstanceGeneralSettings: () => <div data-testid="instance-general-settings" />,
}));

vi.mock("@/components/access/InvitesSection", () => ({
  InvitesSection: () => <div data-testid="invites-section" />,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeStopStatus(overrides: Partial<CompanyStopStatus> = {}): CompanyStopStatus {
  return {
    companyId: "company-1",
    companyStatus: "active",
    emergencyStopped: false,
    pauseReason: null,
    stopReason: null,
    stoppedAt: null,
    admissionBlocked: false,
    queuedRuns: 0,
    scheduledRetryRuns: 0,
    activeRuns: 0,
    activeBrowserSessions: 0,
    activeControllerLeases: 0,
    liveProviderSandboxes: 0,
    terminationReceipts: 0,
    unconfirmedLeaseCount: 0,
    unconfirmedLeases: [],
    verifiedStopped: false,
    checkedAt: new Date("2026-12-12T10:00:00Z"),
    ...overrides,
  };
}

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("CompanySettings and CompanyAccess query deduplication", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    stopStatusMock.mockReset();
    emergencyStopMock.mockReset();
    emergencyResumeMock.mockReset();
    listMembersMock.mockReset();
    listAgentsMock.mockReset();
    listJoinRequestsMock.mockReset();
    listInvitesMock.mockReset();
    listCloudStacksMock.mockReset();

    stopStatusMock.mockResolvedValue(makeStopStatus());
    emergencyStopMock.mockResolvedValue(
      makeStopStatus({
        companyStatus: "paused",
        emergencyStopped: true,
        pauseReason: "emergency_stop",
        admissionBlocked: true,
        verifiedStopped: true,
      }),
    );
    listMembersMock.mockResolvedValue({
      members: [
        {
          id: "member-1",
          companyId: "company-1",
          principalType: "user",
          principalId: "user-1",
          status: "active",
          membershipRole: "owner",
          user: { id: "user-1", name: "Alice", email: "alice@example.com", image: null },
        },
      ],
      access: {
        currentUserRole: "owner",
        canManageMembers: true,
        canInviteUsers: true,
        canApproveJoinRequests: false,
      },
    });
    listAgentsMock.mockResolvedValue([]);
    listJoinRequestsMock.mockResolvedValue([]);
    listInvitesMock.mockResolvedValue({ invites: [], nextOffset: null });
    listCloudStacksMock.mockResolvedValue({ stacks: [] });
  });

  afterEach(() => {
    container.remove();
  });

  it("reuses cached stop-status and members across General -> Members -> General tab switches", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    // 1. Mount General (CompanySettings)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(stopStatusMock).toHaveBeenCalledTimes(1);
    expect(listMembersMock).toHaveBeenCalledTimes(1);

    // 2. Switch to Members (CompanyAccess)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanyAccess />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(listMembersMock).toHaveBeenCalledTimes(1);

    // 3. Switch back to General (CompanySettings)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(stopStatusMock).toHaveBeenCalledTimes(1);
    expect(listMembersMock).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it("still refetches stop-status when actively draining or after an emergency stop mutation", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    // Trigger emergency stop from active state and confirm invalidation refetches stop-status
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(stopStatusMock).toHaveBeenCalledTimes(1);

    const stopButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Emergency STOP"),
    );
    expect(stopButton).toBeTruthy();
    await act(async () => {
      stopButton!.click();
    });

    const confirmButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Stop everything now"),
    );
    expect(confirmButton).toBeTruthy();
    await act(async () => {
      confirmButton!.click();
    });
    await flushReact();

    expect(emergencyStopMock).toHaveBeenCalledTimes(1);
    expect(stopStatusMock).toHaveBeenCalledTimes(2);

    // Now simulate an actively draining emergency stop (emergencyStopped=true, verifiedStopped=false)
    stopStatusMock.mockResolvedValue(
      makeStopStatus({
        companyStatus: "paused",
        emergencyStopped: true,
        pauseReason: "emergency_stop",
        admissionBlocked: true,
        activeRuns: 1,
        verifiedStopped: false,
      }),
    );
    await queryClient.invalidateQueries({ queryKey: ["companies", "company-1", "stop-status"] });
    await flushReact();
    const callsBeforeRemount = stopStatusMock.mock.calls.length;

    // Remounting while actively draining must immediately refresh stop-status
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanyAccess />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanySettings />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(stopStatusMock.mock.calls.length).toBeGreaterThan(callsBeforeRemount);

    act(() => {
      root.unmount();
    });
  });
});
