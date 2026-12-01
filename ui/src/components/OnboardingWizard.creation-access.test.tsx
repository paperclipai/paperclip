// @vitest-environment jsdom

import { act, StrictMode } from "react";
import { buildClaudeLocalConfig } from "../../../packages/adapters/claude-local/src/ui/build-config";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";
import type { LocalAiLoginStatus } from "@paperclipai/shared";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAdaptersApi = vi.hoisted(() => ({ list: vi.fn(async (_context?: { companyId: string; environmentId?: string | null }) => [] as import("../api/adapters").AdapterInfo[]) }));
vi.mock("../api/adapters", () => ({ adaptersApi: mockAdaptersApi }));

function setupAdapterInfo(input: Pick<import("../api/adapters").AdapterInfo, "type"> & Partial<import("../api/adapters").AdapterInfo>): import("../api/adapters").AdapterInfo {
  return { label: input.type, source: "builtin", modelsCount: 0, loaded: true, disabled: false,
    capabilities: { supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true,
      requiresMaterializedRuntimeSkills: false, supportsAcp: true }, ...input };
}

const mockAuthApi = vi.hoisted(() => ({ getSession: vi.fn() }));
const mockBoardAccess = vi.hoisted(() => vi.fn());
vi.mock("../api/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/access")>();
  return { ...actual, accessApi: { ...actual.accessApi, getCurrentBoardAccess: mockBoardAccess } };
});
const localHealth = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/api/health", () => ({ healthApi: localHealth }));
const managedApi = vi.hoisted(() => ({
  list: vi.fn(async () => ({ currentUserId: "user-1", connections: [] })),
  startLocalLogin: vi.fn(async () => ({ sessionId: "local-attempt", expiresAt: "2099-01-01T00:00:00Z" })),
  submitLocalLoginCode: vi.fn(async () => ({ ok: true })),
  checkLocalLogin: vi.fn(async (): Promise<LocalAiLoginStatus> => ({ status: "sign_in_required" })),
  cancelLocalLogin: vi.fn(async () => ({})),
  connectLocal: vi.fn(async () => ({ connectionId: "local-connection", grantId: "local-grant" })),
  create: vi.fn(async () => ({ connectionId: "managed-connection", grantId: "managed-grant" })),
}));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: managedApi }));
vi.mock("./ai-connections/AiConnectionField", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ai-connections/AiConnectionField")>();
  return { ...actual, AiConnectionField: (props: { environmentId?: string; onChange: (value: import("@paperclipai/shared").AiConnectionBinding) => void }) => (
    <button data-environment={props.environmentId} onClick={() => props.onChange({ provider: "github", method: "api_key", mode: "responsible_user" })}>Use saved Copilot connection</button>
  ) };
});
vi.mock("../api/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/auth")>();
  return { ...actual, authApi: { ...actual.authApi, getSession: mockAuthApi.getSession } };
});

const mockDialog = vi.hoisted(() => ({
  onboardingOpen: true,
  onboardingOptions: {} as { initialStep?: number; companyId?: string },
  closeOnboarding: vi.fn(),
  onboardingRouteDismissed: false,
  setOnboardingRouteDismissed: vi.fn(),
}));

const mockCompany = vi.hoisted(() => ({
  companies: [] as Array<{ id: string; name: string; issuePrefix: string }>,
  setSelectedCompanyId: vi.fn(),
  loading: false,
  error: null as Error | null,
}));

const mockCompaniesApi = vi.hoisted(() => ({
  detachInflightList: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  list: vi.fn(),
}));
const mockGoalsApi = vi.hoisted(() => ({
  create: vi.fn(),
  list: vi.fn(async () => []),
}));
const mockAgentsApi = vi.hoisted(() => ({
  create: vi.fn(async (_company: string, input: Record<string, unknown>) => ({ ...input, id: input.setupId, pauseReason: "setup" })),
  update: vi.fn(async (_id: string, input: Record<string, unknown>) => input),
  adapterModels: vi.fn(async () => [] as Array<{ id: string; label: string }>),
  testEnvironment: vi.fn(
    async (): Promise<import("@paperclipai/shared").AdapterEnvironmentTestResult> => ({
      adapterType: "claude_local",
      status: "pass",
      checks: [],
      testedAt: new Date().toISOString(),
    }),
  ),
  hire: vi.fn(async () => ({ agent: { id: "agent-1" }, approval: null })),
  list: vi.fn(async () => [] as Array<{ id: string; name: string; adapterType: string; adapterConfig?: Record<string, unknown> }>),
  instructionsBundle: vi.fn(async () => ({ entryFile: "AGENTS.md" })),
  saveInstructionsFile: vi.fn(async () => ({})),
  getClaudeOAuthTokenStatus: vi.fn(),
  getAdapterAuthSignal: vi.fn(
    async (): Promise<import("@paperclipai/shared").AdapterAuthSignalResponse> => ({
      status: "present",
    }),
  ),
  startClaudeSetupTokenLogin: vi.fn(async () => ({
    sessionId: "claude-session-1",
    status: "pending",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  })),
  getClaudeSetupTokenLoginStatus: vi.fn(async () => ({
    sessionId: "claude-session-1",
    status: "pending",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  })),
  getClaudeSetupTokenLoginPrompt: vi.fn(async () => ({
    authorizationUrl: "https://claude.ai/oauth/authorize?code=true",
    transportAdvisory: null,
  })),
  cancelClaudeSetupTokenLogin: vi.fn(async () => ({})),
  submitClaudeSetupTokenBrowserCode: vi.fn(async () => ({})),
  completeClaudeSetupTokenLogin: vi.fn(async () => ({ storedSessionId: "stored-1" })),
  startAdapterAuthLogin: vi.fn(async () => ({
    sessionId: "codex-session-1",
    status: "pending",
  })),
  getAdapterAuthLoginStatus: vi.fn(async () => ({
    sessionId: "codex-session-1",
    status: "pending",
    prompt: { url: "https://auth.openai.com/codex/device", code: "Q2RJ-E1YIF" },
  })),
  cancelAdapterAuthLogin: vi.fn(async () => ({})),
  getActiveAdapterAuthLoginSession: vi.fn(),
  getActiveClaudeSetupTokenLoginSession: vi.fn(),
}));
const mockAdapterBuild = vi.hoisted(() => ({
  buildAdapterConfig: vi.fn((_values?: CreateConfigValues) => ({}) as Record<string, unknown>),
}));
const mockEnvironmentsApi = vi.hoisted(() => ({
  probe: vi.fn(async (): Promise<import("@paperclipai/shared").EnvironmentProbeResult> => ({ ok: true, driver: "sandbox", summary: "Measured image", details: { platformQualificationRecorded: true, leaseId: "platform-lease" } })),
  list: vi.fn(async () => [] as Array<Record<string, unknown>>),
  capabilities: vi.fn(
    async (): Promise<import("@paperclipai/shared").EnvironmentCapabilities> =>
      (await import("@paperclipai/shared")).getEnvironmentCapabilities([]),
  ),
}));
const mockInstanceSettingsApi = vi.hoisted(() => ({
  get: vi.fn(async () => ({ defaultEnvironmentId: null as string | null })),
  getExperimental: vi.fn(async (): Promise<{ enableManagedSandboxOnly: boolean; enableNativeRunner?: boolean }> => ({ enableManagedSandboxOnly: false })),
}));
const mockApprovalsApi = vi.hoisted(() => ({
  create: vi.fn(),
}));
const mockSecretsApi = vi.hoisted(() => ({
  list: vi.fn(),
  removeUserSecretDefinition: vi.fn(),
  listMyUserSecrets: vi.fn(),
  createUserSecretDefinition: vi.fn(),
  createMyUserSecret: vi.fn(),
  rotateMyUserSecret: vi.fn(),
}));
const mockIssuesApi = vi.hoisted(() => ({
  create: vi.fn(),
}));
const mockProjectsApi = vi.hoisted(() => ({
  create: vi.fn(),
  list: vi.fn(async () => []),
}));

const mockAdapterRegistry = vi.hoisted(() => ({
  list: [] as Array<{ type: string; recommended?: boolean }>,
  disabled: new Set<string>(),
}));

const mockRouterState = vi.hoisted(() => ({ pathname: "/" }));

vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: mockRouterState.pathname, search: "", hash: "", state: null }),
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
}));
vi.mock("../context/DialogContext", () => ({
  useDialog: () => mockDialog,
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => mockCompany,
}));
vi.mock("../api/companies", () => ({ companiesApi: mockCompaniesApi }));
vi.mock("../api/goals", () => ({ goalsApi: mockGoalsApi }));
vi.mock("../api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("../api/approvals", () => ({ approvalsApi: mockApprovalsApi }));
vi.mock("../api/secrets", () => ({ secretsApi: mockSecretsApi }));
vi.mock("../api/issues", () => ({ issuesApi: mockIssuesApi }));
vi.mock("../api/projects", () => ({ projectsApi: mockProjectsApi }));
vi.mock("../api/environments", () => ({ environmentsApi: mockEnvironmentsApi }));
vi.mock("../api/instanceSettings", () => ({ instanceSettingsApi: mockInstanceSettingsApi }));
vi.mock("../adapters", () => ({
  listUIAdapters: () => mockAdapterRegistry.list,
  getUIAdapter: () => ({ buildAdapterConfig: mockAdapterBuild.buildAdapterConfig }),
}));
vi.mock("../adapters/metadata", () => ({ isVisualAdapterChoice: () => true }));
vi.mock("../adapters/adapter-display-registry", () => ({
  getAdapterDisplay: (type: string) => ({
    type,
    recommended: type === "claude_local" || type === "codex_local" || mockAdapterRegistry.list.some(entry => entry.type === type && entry.recommended),
    label: type,
    description: "",
    icon: () => null,
  }),
  getAdapterLabel: (type: string) => type,
  getAdapterLabels: () => ({}) as Record<string, string>,
  isKnownAdapterType: () => true,
}));
vi.mock("../adapters/use-disabled-adapters", () => ({
  useDisabledAdaptersSync: () => mockAdapterRegistry.disabled,
  useAdapterRegistryLoaded: () => true,
}));
const ADAPTER_LOGIN_MODES: Record<string, "displayed_code" | "submitted_browser_code"> = {
  claude_local: "submitted_browser_code",
  codex_local: "displayed_code",
};
vi.mock("../adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => (type: string) => ({
    supportsInstructionsBundle: false,
    supportsSkills: false,
    supportsLocalAgentJwt: false,
    requiresMaterializedRuntimeSkills: false,
    login: ADAPTER_LOGIN_MODES[type]
      ? { panelMode: ADAPTER_LOGIN_MODES[type]!, timeoutPolicy: "fixed" as const }
      : undefined,
  }),
}));
vi.mock("./AsciiArtAnimation", () => ({ AsciiArtAnimation: () => null }));
vi.mock("./AgentCapsule", () => ({ AgentCapsule: () => null }));

import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { ADAPTER_AUTH_MISSING_CHECK_CODE, getEnvironmentCapabilities } from "@paperclipai/shared";
import { CLAUDE_OAUTH_TOKEN_ENV_KEY } from "./environment-variables-editor/model";
import { ONBOARDING_STORAGE_KEY, OnboardingWizard } from "./OnboardingWizard";
import { CONNECTED_HOLD_MS } from "./onboarding/onboarding-motion";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setControlledValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function renderWizardView(root: ReturnType<typeof createRoot>, queryClient: QueryClient) {
  return act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <OnboardingWizard />
      </QueryClientProvider>,
    );
  });
}

const SESSION_USER_ID = "user-b";

function render(staleTime = 0) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime } },
  });
  queryClient.setQueryData(queryKeys.access.currentBoardAccess, { source: "session", isInstanceAdmin: true });
  queryClient.setQueryData(queryKeys.auth.session, {
    session: { id: "session-b", userId: SESSION_USER_ID },
    user: { id: SESSION_USER_ID, name: "B", email: "b@example.com", image: null },
  });
  return { container, root, queryClient };
}

async function pickFirstSource(
  click: (match: (text: string) => boolean) => Promise<void>,
): Promise<void> {
  const tile = [...document.body.querySelectorAll("button[aria-checked]")][0];
  const label = tile?.textContent?.trim() ?? "";
  await click((text) => text === label);
}

function isArcPrimary(text: string): boolean {
  return text.startsWith("Next") || text.startsWith("Connect");
}

describe("OnboardingWizard organization creation access", () => {
  beforeEach(() => {
    mockAdaptersApi.list.mockReset().mockResolvedValue([]);
    mockEnvironmentsApi.probe.mockReset().mockResolvedValue({ ok: true, driver: "sandbox", summary: "Measured image", details: { platformQualificationRecorded: true, leaseId: "platform-lease" } });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableManagedSandboxOnly: false });
    mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: true });
    localHealth.get.mockResolvedValue({ deploymentMode: "authenticated" });
    managedApi.checkLocalLogin.mockReset().mockResolvedValue({
      status: "sign_in_required",
      authorizationUrl: "https://claude.ai/oauth/authorize?code=true",
      code: "TEST-CODE",
    });
    managedApi.connectLocal.mockReset().mockResolvedValue({ connectionId: "local-connection", grantId: "local-grant" });
    mockAuthApi.getSession.mockResolvedValue({
      session: { id: "session-b", userId: SESSION_USER_ID },
      user: { id: SESSION_USER_ID, name: "B", email: "b@example.com", image: null },
    });
    mockSecretsApi.list.mockResolvedValue([]);
    mockSecretsApi.listMyUserSecrets.mockResolvedValue([]);
    mockSecretsApi.removeUserSecretDefinition.mockResolvedValue({ ok: true });
    window.localStorage.clear();
    mockRouterState.pathname = "/";
    mockDialog.onboardingOpen = true;
    mockDialog.onboardingOptions = {};
    mockDialog.onboardingRouteDismissed = false;
    mockCompany.companies = [];
    mockCompany.loading = false;
    mockCompany.error = null;
    mockCompaniesApi.list.mockResolvedValue([]);
    mockAdapterRegistry.list = [];
    mockAdapterRegistry.disabled = new Set<string>();
    mockAdaptersApi.list.mockReset().mockResolvedValue(["claude_local", "codex_local"].map(type => setupAdapterInfo({ type, loaded: true, disabled: false, supportedRunners: ["paperclip", "legacy"], defaultRunner: "legacy" })));
    mockAdapterBuild.buildAdapterConfig.mockReset();
    mockAdapterBuild.buildAdapterConfig.mockReturnValue({});
    mockAgentsApi.getClaudeOAuthTokenStatus.mockReset();
    mockAgentsApi.getClaudeOAuthTokenStatus.mockRejectedValue(
      new ApiError("Not found", 404, null),
    );
    mockAgentsApi.getActiveAdapterAuthLoginSession.mockReset();
    mockAgentsApi.getActiveAdapterAuthLoginSession.mockRejectedValue(
      new ApiError("Not found", 404, null),
    );
    mockAgentsApi.getActiveClaudeSetupTokenLoginSession.mockReset();
    mockAgentsApi.getActiveClaudeSetupTokenLoginSession.mockRejectedValue(
      new ApiError("Not found", 404, null),
    );
    mockAgentsApi.testEnvironment.mockReset();
    mockAgentsApi.adapterModels.mockReset().mockResolvedValue([]);
    mockAgentsApi.testEnvironment.mockResolvedValue({
      adapterType: "claude_local",
      status: "pass" as const,
      checks: [],
      testedAt: new Date().toISOString(),
    });
    mockAgentsApi.hire.mockReset();
    mockAgentsApi.list.mockReset().mockResolvedValue([]);
    mockAgentsApi.create.mockReset().mockImplementation(async (_company, input) => ({ ...input, id: input.setupId, pauseReason: "setup" }));
    mockAgentsApi.hire.mockResolvedValue({ agent: { id: "agent-1" }, approval: null });
    mockCompaniesApi.create.mockResolvedValue({
      id: "created",
      name: "Created Co",
      issuePrefix: "CRE",
    });
    mockCompaniesApi.update.mockResolvedValue({
      id: "c1",
      name: "Acme Rockets",
      issuePrefix: "PAP",
    });
    mockGoalsApi.create.mockResolvedValue({ id: "goal-1" });
    mockGoalsApi.list.mockResolvedValue([]);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it.each(["denied", "pending", "error"])("does not open a new organization form when creation access is %s", async (state) => {
    if (state === "denied") mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: false });
    else if (state === "pending") mockBoardAccess.mockImplementation(() => new Promise(() => {}));
    else mockBoardAccess.mockRejectedValue(new Error("Access unavailable"));
    const { root, queryClient } = render();
    queryClient.removeQueries({ queryKey: queryKeys.access.currentBoardAccess });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><OnboardingWizard /></QueryClientProvider>);
    });
    await flushReact();
    expect(document.body.textContent).not.toContain("What is the name of");
    expect(document.querySelector("input")).toBeNull();
    expect(mockCompaniesApi.create).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    queryClient.clear();
  });

  it("does not request protected creation permissions when the global wizard is closed", async () => {
    mockDialog.onboardingOpen = false;
    const { root, queryClient } = render();
    queryClient.removeQueries({ queryKey: queryKeys.access.currentBoardAccess });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><OnboardingWizard /></QueryClientProvider>);
    });
    await flushReact();
    expect(mockBoardAccess).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    queryClient.clear();
  });

  it("does not restore the organization naming form from an existing-company draft for a non-instance admin", async () => {
    mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: false });
    mockCompany.companies = [{ id: "company-1", name: "Acme", issuePrefix: "PC1" }];
    mockCompaniesApi.list.mockResolvedValue(mockCompany.companies);
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify({ step: 1, createdCompanyId: "company-1" }));
    const { root, queryClient } = render();
    queryClient.removeQueries({ queryKey: queryKeys.access.currentBoardAccess });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><OnboardingWizard /></QueryClientProvider>);
    });
    await flushReact();
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
    expect(mockCompaniesApi.create).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    queryClient.clear();
  });

  it("lets non-instance admins add agents to an existing organization", async () => {
    mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: false });
    mockDialog.onboardingOptions = { initialStep: 3, companyId: "company-1" };
    const { root, queryClient } = render();
    queryClient.removeQueries({ queryKey: queryKeys.access.currentBoardAccess });
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}><OnboardingWizard /></QueryClientProvider>);
    });
    await flushReact();
    expect(document.querySelector("#onboarding-agent-name")).not.toBeNull();
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
    await act(async () => root.unmount());
    queryClient.clear();
  });

  it.each(["failed", "revoked"])("preserves a fresh organization's agent setup when creation access is %s and recovers", async (accessState) => {
    mockDialog.onboardingOpen = false;
    mockRouterState.pathname = "/onboarding";
    mockAdapterRegistry.list = [{ type: "claude_local" }];
    const { root, queryClient } = render();
    try {
      await renderWizardView(root, queryClient);
      await flushReact();
      const organizationName = document.querySelector("#onboarding-company-name") as HTMLInputElement;
      expect(organizationName).not.toBeNull();
      await act(async () => setControlledValue(organizationName, "Fresh organization"));
      const continueButton = [...document.querySelectorAll("button")].find(button => button.textContent?.startsWith("Continue"));
      expect(continueButton).toBeDefined();
      await act(async () => continueButton!.click());
      await flushReact();
      expect(mockCompaniesApi.create).toHaveBeenCalledTimes(1);
      const agentName = document.querySelector("#onboarding-agent-name") as HTMLInputElement;
      expect(agentName).not.toBeNull();
      await act(async () => setControlledValue(agentName, "Work in progress"));

      if (accessState === "failed") mockBoardAccess.mockRejectedValue(new Error("Permission refresh failed"));
      else mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: false });
      await act(async () => { await queryClient.refetchQueries({ queryKey: queryKeys.access.currentBoardAccess }); });
      await flushReact();
      const back = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Back");
      if (back) await act(async () => back.click());
      expect((document.querySelector("#onboarding-agent-name") as HTMLInputElement)?.value).toBe("Work in progress");
      expect(document.querySelector("#onboarding-company-name")).toBeNull();
      const namingStep = document.querySelector('button[aria-label="Name your organization"]') as HTMLButtonElement;
      expect(namingStep).not.toBeNull();
      expect(namingStep.disabled).toBe(true);
      await act(async () => namingStep.click());
      expect((document.querySelector("#onboarding-agent-name") as HTMLInputElement)?.value).toBe("Work in progress");

      mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: true });
      await act(async () => { await queryClient.refetchQueries({ queryKey: queryKeys.access.currentBoardAccess }); });
      await flushReact();
      expect((document.querySelector("#onboarding-agent-name") as HTMLInputElement)?.value).toBe("Work in progress");
      expect(document.querySelector("#onboarding-company-name")).toBeNull();
      expect(mockCompaniesApi.create).toHaveBeenCalledTimes(1);
      const restoredBack = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Back");
      expect(restoredBack).toBeDefined();
      await act(async () => restoredBack!.click());
      expect(document.querySelector("#onboarding-company-name")).not.toBeNull();
      mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: false });
      await act(async () => { await queryClient.refetchQueries({ queryKey: queryKeys.access.currentBoardAccess }); });
      await flushReact();
      expect((document.querySelector("#onboarding-agent-name") as HTMLInputElement)?.value).toBe("Work in progress");
      expect(document.querySelector("#onboarding-company-name")).toBeNull();
      mockBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: true });
      await act(async () => { await queryClient.refetchQueries({ queryKey: queryKeys.access.currentBoardAccess }); });
      await flushReact();
      const backAgain = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Back");
      expect(backAgain).toBeDefined();
      await act(async () => backAgain!.click());
      const continueExisting = [...document.querySelectorAll("button")].find(button => button.textContent?.startsWith("Continue"));
      expect(continueExisting).toBeDefined();
      await act(async () => continueExisting!.click());
      expect((document.querySelector("#onboarding-agent-name") as HTMLInputElement)?.value).toBe("Work in progress");
      expect(mockCompaniesApi.create).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      queryClient.clear();
    }
  });

});
