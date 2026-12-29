// @vitest-environment jsdom

import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, focusManager, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKUP_RETENTION, instanceExperimentalSettingsSchema } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import { applyLiveEventFreeQueryDefaults } from "@/lib/live-reconcile";
import { applyRootShellQueryDefaults } from "@/lib/root-shell-query-defaults";
import { CompanySettings } from "./CompanySettings";
import { InstanceExperimentalSettings } from "./InstanceExperimentalSettings";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";
import { ProfileSettings } from "./ProfileSettings";

const state = vi.hoisted(() => ({
  selectedCompanyId: "company-1" as string | null,
  companiesLoading: false,
  hasSelectedCompany: true,
  listMembers: vi.fn(),
  stopStatus: vi.fn(),
  getGeneral: vi.fn(),
  getHealth: vi.fn(),
  getExperimental: vi.fn(),
  updateExperimental: vi.fn(),
  getSession: vi.fn(),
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

const sampleSession = {
  session: { id: "session-1", userId: "user-1" },
  user: { id: "user-1", name: "Alice", email: "alice@example.com", image: null },
};

vi.mock("react-router-dom", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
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
    uploadImage: vi.fn(),
  },
}));

vi.mock("@/api/assets", () => ({
  assetsApi: {
    uploadImage: vi.fn(),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getGeneral: () => state.getGeneral(),
    updateGeneral: vi.fn(),
    getExperimental: (options?: unknown) => state.getExperimental(options),
    updateExperimental: (patch: unknown) => state.updateExperimental(patch),
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: {
    get: () => state.getHealth(),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () => state.getSession(),
    updateProfile: vi.fn(),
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

vi.mock("../hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => null,
}));

vi.mock("../hooks/useCompanyLifecycleAccess", () => ({
  useCompanyLifecycleAccess: () => ({
    isKnown: true,
    accessFor: () => ({ canArchive: false }),
  }),
}));

vi.mock("@/hooks/useSignOut", () => ({
  useSignOut: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
}));

vi.mock("@/hooks/useHiddenSettings", () => ({
  useHiddenSettings: () => ({ hidden: new Set<string>(), loaded: true }),
}));

vi.mock("@/hooks/useAccountBoundMutation", () => ({
  useAccountBoundMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("../lib/worktree-branding", () => ({
  getWorktreeInstanceId: () => null,
  isWorktreeRuntime: () => false,
}));

vi.mock("../components/observability/AgentObservabilitySettings", () => ({
  AgentObservabilitySettingsSection: () => <div data-testid="observability-settings" />,
}));

vi.mock("@/components/ClassicWorkspaceSetting", () => ({
  ClassicWorkspaceSetting: () => <div data-testid="classic-workspace-setting" />,
}));

vi.mock("@/components/InboxAgentPolicyControl", () => ({
  InboxAgentPolicyControl: () => <div data-testid="inbox-agent-policy-control" />,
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

describe("Settings pages content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  async function renderElement(element: ReactElement) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>{element}</TooltipProvider>
        </QueryClientProvider>,
      );
    });
  }

  async function remountElement(element: ReactElement) {
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderElement(element);
  }

  beforeEach(() => {
    onlineManager.setOnline(true);
    resetPageContentGatesForTest();
    state.selectedCompanyId = "company-1";
    state.companiesLoading = false;
    state.hasSelectedCompany = true;
    state.listMembers.mockReset().mockResolvedValue({ members: [], access: { currentUserRole: "owner" } });
    state.stopStatus.mockReset().mockReturnValue(new Promise(() => {}));
    state.getGeneral.mockReset().mockResolvedValue(sampleGeneral);
    state.getHealth.mockReset().mockResolvedValue(sampleHealth);
    state.updateExperimental.mockReset();
    state.getExperimental.mockReset().mockResolvedValue(instanceExperimentalSettingsSchema.parse({}));
    state.getSession.mockReset().mockResolvedValue(sampleSession);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    applyLiveEventFreeQueryDefaults(queryClient);
    applyRootShellQueryDefaults(queryClient);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    onlineManager.setOnline(true);
    await act(async () => root.unmount());
    resetPageContentGatesForTest();
    container.remove();
    queryClient.clear();
  });

  it("CompanySettings waits for both members and real embedded InstanceGeneralSettings without waiting on stop-status", async () => {
    const membersReq = deferred<{ members: []; access: { currentUserRole: string } }>();
    const generalReq = deferred<typeof sampleGeneral>();
    const healthReq = deferred<typeof sampleHealth>();
    state.listMembers.mockReturnValue(membersReq.promise);
    state.getGeneral.mockReturnValue(generalReq.promise);
    state.getHealth.mockReturnValue(healthReq.promise);

    await renderElement(<CompanySettings />);
    expect(readPageContentGates().contentCount).toBe(2);
    expect(readPageContentGates().pendingContentCount).toBe(2);

    await act(async () => {
      membersReq.resolve({ members: [], access: { currentUserRole: "owner" } });
      await membersReq.promise;
    });
    await vi.waitFor(() => {
      expect(readPageContentGates().pendingContentCount).toBe(1);
    });
    expect(container.textContent).toContain("Loading general settings...");

    await act(async () => {
      generalReq.resolve(sampleGeneral);
      healthReq.resolve(sampleHealth);
      await Promise.all([generalReq.promise, healthReq.promise]);
    });
    await vi.waitFor(() => {
      expect(readPageContentGates().pendingContentCount).toBe(0);
      expect(readPageContentGates().lastContentReadyAt).not.toBeNull();
    });
  });

  it("CompanySettings handles loading, empty company selection, and members error states", async () => {
    state.selectedCompanyId = null;
    state.hasSelectedCompany = false;
    state.companiesLoading = true;
    await renderElement(<CompanySettings />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    state.companiesLoading = false;
    await renderElement(<CompanySettings />);
    await vi.waitFor(() => expect(readPageContentGates().pendingContentCount).toBe(0));

    state.selectedCompanyId = "company-1";
    state.hasSelectedCompany = true;
    state.listMembers.mockRejectedValue(new Error("members unavailable"));
    await remountElement(<CompanySettings />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates().pendingContentCount).toBe(0);
    });
  });

  it("InstanceGeneralSettings signals ready after general and health settle and preserves production cache defaults beyond 30s", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const generalReq = deferred<typeof sampleGeneral>();
    const healthReq = deferred<typeof sampleHealth>();
    state.getGeneral.mockReturnValue(generalReq.promise);
    state.getHealth.mockReturnValue(healthReq.promise);

    await renderElement(<InstanceGeneralSettings />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    await act(async () => {
      generalReq.resolve(sampleGeneral);
      await generalReq.promise;
    });
    expect(readPageContentGates().pendingContentCount).toBe(1);

    await act(async () => {
      healthReq.resolve(sampleHealth);
      await healthReq.promise;
    });
    await vi.waitFor(() => expect(readPageContentGates().pendingContentCount).toBe(0));

    now += 60_000;
    await remountElement(<InstanceGeneralSettings />);
    expect(state.getGeneral).toHaveBeenCalledTimes(1);
    expect(state.getHealth).toHaveBeenCalledTimes(1);
  });

  it("waits for the visible Grok Bot settings after the rest of General paints", async () => {
    const request = deferred<ReturnType<typeof instanceExperimentalSettingsSchema.parse>>();
    state.getExperimental.mockReturnValue(request.promise);

    await renderElement(<InstanceGeneralSettings />);

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Loading Grok Bot settings...");
      expect(readPageContentGates().lastContentReadyAt).not.toBeNull();
    });
    expect(readPageContentGates().pendingContentCount).toBe(1);

    await act(async () => {
      request.resolve(instanceExperimentalSettingsSchema.parse({}));
      await request.promise;
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Allow Grok Bot agents"]')).toBeTruthy();
      expect(readPageContentGates().pendingContentCount).toBe(0);
    });
  });

  it("lets an operator enable just Grok Bot in General and refreshes the shared setting", async () => {
    const updated = instanceExperimentalSettingsSchema.parse({ enableGrokBot: true });
    state.updateExperimental.mockImplementation(async () => {
      state.getExperimental.mockResolvedValue(updated);
      return updated;
    });
    await renderElement(<InstanceGeneralSettings />);
    const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Allow Grok Bot agents"]');
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("false"));
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("true"));
    expect(state.updateExperimental.mock.calls).toEqual([[{ enableGrokBot: true }]]);
    expect(state.getExperimental).toHaveBeenCalledTimes(2);
  });

  it("refreshes stale Grok Bot access when the operator returns to General", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await renderElement(<InstanceGeneralSettings />);
    const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Allow Grok Bot agents"]');
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("false"));
    state.getExperimental.mockResolvedValue(instanceExperimentalSettingsSchema.parse({ enableGrokBot: true }));
    try {
      await act(async () => focusManager.setFocused(false));
      now += 6 * 60_000;
      await act(async () => focusManager.setFocused(true));
      await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("true"));
      expect(state.getExperimental).toHaveBeenCalledTimes(2);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it.each(["instance.experimental", "instance.experimental.enableGrokBot"])(
    "respects the existing hosting control %s in General", async (key) => {
      state.getHealth.mockResolvedValue({ ...sampleHealth, hiddenSettings: [key] });
      await renderElement(<InstanceGeneralSettings />);
      await vi.waitFor(() => expect(container.textContent).toContain("Deployment and auth"));
      expect(container.textContent).not.toContain("Grok Bot");
      expect(state.getExperimental).not.toHaveBeenCalled();
    },
  );

  it("keeps the switch unchanged and explains a denied Grok Bot update", async () => {
    state.updateExperimental.mockRejectedValue(new Error("Access denied"));
    await renderElement(<InstanceGeneralSettings />);
    const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Allow Grok Bot agents"]');
    await vi.waitFor(() => expect(toggle()).toBeTruthy());
    await act(async () => toggle()!.click());
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).toBeTruthy());
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(toggle()?.disabled).toBe(false);
  });

  it("keeps managed Grok Bot access read-only in General", async () => {
    state.getExperimental.mockResolvedValue({
      ...instanceExperimentalSettingsSchema.parse({}),
      managedKeys: { enableGrokBot: { managed: true } },
    });
    await renderElement(<InstanceGeneralSettings />);
    await vi.waitFor(() => expect(container.textContent).toContain("Managed by your hosting operator"));
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Allow Grok Bot agents"]')?.disabled).toBe(true);
  });

  it.each([false, true])("shows the inbox switch only with employee access (%s)", async allowed => {
    state.getExperimental.mockResolvedValue({
      ...instanceExperimentalSettingsSchema.parse({ enableThreeColumnDecisionInbox: true }),
      ...(allowed ? { canUseThreeColumnDecisionInbox: true } : {}),
    });
    await renderElement(<InstanceExperimentalSettings />);
    await vi.waitFor(() => expect(readPageContentGates().pendingContentCount).toBe(0));
    expect(!!container.querySelector("#experimental-enableThreeColumnDecisionInbox")).toBe(allowed);
  });

  it("InstanceExperimentalSettings signals ready on settle and preserves production 5-minute cache default beyond 30s", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const request = deferred<ReturnType<typeof instanceExperimentalSettingsSchema.parse>>();
    state.getExperimental.mockReturnValue(request.promise);

    await renderElement(<InstanceExperimentalSettings />);
    const legacySwitch = container.querySelector('#experimental-legacy-ui [role="switch"]');
    expect(legacySwitch?.getAttribute("aria-checked")).toBe("false");
    expect(readPageContentGates().pendingContentCount).toBe(1);

    await act(async () => {
      request.resolve(instanceExperimentalSettingsSchema.parse({}));
      await request.promise;
    });
    await vi.waitFor(() => expect(readPageContentGates().pendingContentCount).toBe(0));

    expect(container.querySelector('#experimental-legacy-ui [role="switch"]')).toBe(legacySwitch);
    now += 60_000;
    await remountElement(<InstanceExperimentalSettings />);
    expect(state.getExperimental).toHaveBeenCalledTimes(1);
  });

  it("ProfileSettings signals ready on settle and preserves production 2-minute cache default beyond 30s", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const request = deferred<typeof sampleSession>();
    state.getSession.mockReturnValue(request.promise);

    await renderElement(<ProfileSettings />);
    expect(readPageContentGates().pendingContentCount).toBe(1);

    await act(async () => {
      request.resolve(sampleSession);
      await request.promise;
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Alice");
      expect(readPageContentGates().pendingContentCount).toBe(0);
    });

    now += 60_000;
    await remountElement(<ProfileSettings />);
    expect(state.getSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["CompanySettings", () => <CompanySettings />, () => state.listMembers.mockReturnValue(new Promise(() => {}))],
    ["InstanceGeneralSettings", () => <InstanceGeneralSettings />, () => state.getGeneral.mockReturnValue(new Promise(() => {}))],
    ["InstanceExperimentalSettings", () => <InstanceExperimentalSettings />, () => state.getExperimental.mockReturnValue(new Promise(() => {}))],
    ["ProfileSettings", () => <ProfileSettings />, () => state.getSession.mockReturnValue(new Promise(() => {}))],
  ])("%s stays unready while paused offline without cached data", async (_name, renderPage, setupPending) => {
    onlineManager.setOnline(false);
    setupPending();
    await renderElement(renderPage());
    expect(readPageContentGates().pendingContentCount).toBeGreaterThan(0);
  });

  it.each([
    ["InstanceGeneralSettings", () => <InstanceGeneralSettings />, () => state.getGeneral.mockRejectedValue(new Error("general unavailable"))],
    ["InstanceExperimentalSettings", () => <InstanceExperimentalSettings />, () => state.getExperimental.mockRejectedValue(new Error("experimental unavailable"))],
    ["ProfileSettings", () => <ProfileSettings />, () => state.getSession.mockRejectedValue(new Error("session unavailable"))],
  ])("%s signals ready when its primary query settles in a non-transient error", async (_name, renderPage, setupError) => {
    setupError();
    await renderElement(renderPage());
    await vi.waitFor(() => {
      expect(container.querySelector('[data-query-view="error"]')).not.toBeNull();
      expect(readPageContentGates().pendingContentCount).toBe(0);
    });
  });

  it("reserves emergency stop card space while stopStatus is loading to prevent settings layout shift", async () => {
    let resolveStopStatus!: (value: unknown) => void;
    state.listMembers.mockResolvedValue([]);
    state.stopStatus.mockReturnValue(new Promise((resolve) => { resolveStopStatus = resolve; }));
    state.getGeneral.mockResolvedValue(sampleGeneral);
    state.getHealth.mockResolvedValue(sampleHealth);

    await renderElement(<CompanySettings />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="company-emergency-stop-skeleton"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-testid="company-emergency-stop-skeleton-row"]')).toHaveLength(5);
    });

    await act(async () => {
      resolveStopStatus({
        emergencyStopped: false,
        admissionBlocked: false,
        verifiedStopped: false,
        stopReason: null,
        stoppedAt: null,
        activeRuns: 0,
        queuedRuns: 0,
        scheduledRetryRuns: 0,
        activeBrowserSessions: 0,
        unconfirmedLeaseCount: 0,
        unconfirmedLeases: [],
      });
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="company-emergency-stop-skeleton"]')).toBeNull();
    });
  });
});
