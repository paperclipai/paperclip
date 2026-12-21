// @vitest-environment jsdom
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Environment } from "@paperclipai/shared";
import { getEnvironmentCapabilities } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastProvider } from "../context/ToastContext";
import { AdapterLoginPanel, AdapterTypeDropdown, AgentConfigForm } from "./AgentConfigForm";
import { isBlockedFromReplay } from "@/lib/analytics/replay-recording.test-utils";
import { ApiError } from "../api/client";
import { aiConnectionsApi } from "../api/ai-connections";
import { CodexLocalConfigFields } from "../adapters/codex-local/config-fields";
import type { AdapterConfigFieldsProps } from "../adapters/types";
import { createAppQueryClient } from "../lib/query-client";
import { queryKeys } from "../lib/queryKeys";
import type { ConnectivityStore } from "../lib/connectivity";

const mockAgentsApi = vi.hoisted(() => ({
  get: vi.fn(),
  adapterModels: vi.fn(),
  detectModel: vi.fn(),
  list: vi.fn(),
  testEnvironment: vi.fn(),
  qualifyRunner: vi.fn(),
  startAdapterAuthLogin: vi.fn(),
  getAdapterAuthLoginStatus: vi.fn(),
  getActiveAdapterAuthLoginSession: vi.fn(),
  cancelAdapterAuthLogin: vi.fn(),
  startClaudeSetupTokenLogin: vi.fn(),
  getClaudeSetupTokenLoginStatus: vi.fn(),
  getActiveClaudeSetupTokenLoginSession: vi.fn(),
  getClaudeSetupTokenLoginPrompt: vi.fn(),
  submitClaudeSetupTokenBrowserCode: vi.fn(),
  completeClaudeSetupTokenLogin: vi.fn(),
  cancelClaudeSetupTokenLogin: vi.fn(),
  getClaudeOAuthTokenStatus: vi.fn(),
}));

const mockEnvironmentsApi = vi.hoisted(() => ({
  list: vi.fn(),
  capabilities: vi.fn(),
  probe: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  get: vi.fn(),
  getExperimental: vi.fn(),
  getGeneral: vi.fn(),
}));

const mockSecretsApi = vi.hoisted(() => ({
  list: vi.fn(),
  listProposals: vi.fn(),
  listUserSecretDefinitions: vi.fn(async () => [] as unknown[]),
}));

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(async () => [{ type: "codex_local", supportedRunners: ["legacy", "paperclip"], defaultRunner: "legacy" }]),
}));

vi.mock("../api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("../api/grokBot", () => ({
  grokBotApi: { connection: async () => ({ enabled: true, canConfigureConnection: true, binding: null }) },
}));
vi.mock("../api/adapters", () => ({ adaptersApi: mockAdaptersApi }));
vi.mock("../api/environments", () => ({ environmentsApi: mockEnvironmentsApi }));
vi.mock("../api/instanceSettings", () => ({ instanceSettingsApi: mockInstanceSettingsApi }));
vi.mock("../api/secrets", () => ({ secretsApi: mockSecretsApi }));
vi.mock("../lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "company-1", name: "Paperclip", issuePrefix: "CO" }],
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "CO" },
    selectionSource: "bootstrap",
    loading: false,
    error: null,
    setSelectedCompanyId: vi.fn(),
    reloadCompanies: vi.fn(),
    createCompany: vi.fn(),
  }),
}));
vi.mock("../adapters", () => ({
  getUIAdapter: (type: string) => ({
    type,
    label: "Codex",
    ConfigFields: (props: AdapterConfigFieldsProps) =>
      type === "paperclip_runner" ? <CodexLocalConfigFields {...props} /> : <div data-testid="adapter-config-fields" />,
    buildAdapterConfig: (values: { model?: string }) => ({ model: values.model || undefined }),
    parseStdoutLine: () => [],
  }),
}));
vi.mock("../adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => (type: string) => ({
    supportsInstructionsBundle: true,
    supportsSkills: true,
    supportsLocalAgentJwt: true,
    requiresMaterializedRuntimeSkills: false,
    supportsAcp: true,
    login: {
      panelMode: type === "claude_local" ? "submitted_browser_code" : "displayed_code",
      timeoutPolicy: "caller_bounded",
    },
  }),
}));
vi.mock("../adapters/use-disabled-adapters", () => ({ useDisabledAdaptersSync: () => [] }));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder?: string }) => (
    <textarea aria-label={placeholder ?? "Markdown"} value={value} onChange={(event) => onChange(event.currentTarget.value)} />
  ),
}));

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

async function flushReact() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    }
  });
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Cody",
    role: "Engineer",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    defaultEnvironmentId: null,
    contextMode: "thin",
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    permissions: {},
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as Agent;
}

function makeEnvironment(overrides: Partial<Environment>): Environment {
  return {
    id: "env-1",
    name: "Local",
    description: null,
    driver: "local",
    status: "active",
    config: {},
    envVars: {},
    metadata: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

const AUTH_MISSING_RESULT = {
  adapterType: "codex_local",
  status: "fail",
  checks: [{ code: "adapter_auth_missing", level: "error", message: "The sandbox has no ready authentication." }],
  testedAt: new Date(0).toISOString(),
};

const SANDBOX_CAPABILITIES = getEnvironmentCapabilities(["claude_local", "codex_local"], {
  sandboxProviders: { daytona: { supportsLoginPty: true, displayName: "Daytona" } },
});

function noActiveSession() {
  return Promise.reject(
    new ApiError("Adapter login session not found", 404, { error: "Adapter login session not found" }),
  );
}

async function clickByText(container: HTMLElement, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
  await act(async () => {
    button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flushReact();
}

describe("AgentConfigForm session replay masking", () => {
  let roots: Root[] = [];

  beforeEach(() => {
    mockEnvironmentsApi.list.mockResolvedValue([
      makeEnvironment({ id: "local-1", name: "Local", driver: "local" }),
      makeEnvironment({ id: "sandbox-1", name: "Daytona", driver: "sandbox", config: { provider: "daytona" } }),
    ]);
    mockEnvironmentsApi.capabilities.mockResolvedValue(SANDBOX_CAPABILITIES);
    mockAgentsApi.adapterModels.mockResolvedValue([]);
    mockAgentsApi.detectModel.mockResolvedValue(null);
    mockAgentsApi.list.mockResolvedValue([]);
    mockAgentsApi.testEnvironment.mockResolvedValue(AUTH_MISSING_RESULT);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableEnvironments: true });
    mockInstanceSettingsApi.getGeneral.mockResolvedValue({ executionMode: "any" });
    mockSecretsApi.list.mockResolvedValue([]);
    mockSecretsApi.listProposals.mockResolvedValue([]);
    mockAgentsApi.getActiveAdapterAuthLoginSession.mockImplementation(noActiveSession);
    mockAgentsApi.getActiveClaudeSetupTokenLoginSession.mockImplementation(noActiveSession);
    mockAgentsApi.startAdapterAuthLogin.mockResolvedValue({
      sessionId: "session-1",
      environmentId: "sandbox-1",
      status: "starting",
      expiresAt: null,
      failure: null,
    });
    mockAgentsApi.getAdapterAuthLoginStatus.mockResolvedValue({
      sessionId: "session-1",
      environmentId: "sandbox-1",
      status: "waiting_for_user",
      expiresAt: null,
      failure: null,
      prompt: { url: "https://auth.example.test/device", code: "WXYZ-1234" },
    });
  });

  afterEach(async () => {
    for (const root of roots) {
      await act(async () => root.unmount());
    }
    roots = [];
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("shows expiry for an ended OpenAI session after its code deadline", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockAgentsApi.getAdapterAuthLoginStatus.mockResolvedValue({
      sessionId: "session-1", environmentId: "sandbox-1", status: "waiting_for_user",
      expiresAt: new Date(Date.now() - 1).toISOString(),
      prompt: { url: "https://auth.example.test/device", code: "WXYZ-1234" },
    });
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <AdapterLoginPanel companyId="company-1" environmentId="sandbox-1"
          adapterType="codex_local" autoStart chrome="onboarding" />
      </QueryClientProvider>,
    ));
    await vi.waitFor(() => expect(container.textContent).toContain("WXYZ-1234"));
    expect(container.textContent).not.toContain("This sign-in expired.");
    client.setQueryData(["adapter-login-status", "company-1", "codex_local", "session-1"], {
      sessionId: "session-1", environmentId: "sandbox-1", status: "failed", prompt: null,
      expiresAt: new Date(Date.now() - 1).toISOString(),
      failure: { reason: "login_command_failed", message: null },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("This sign-in expired."));
    expect(container.textContent).toContain("Retry sign in");
  });

  async function mountClaudeLogin(promptError?: Error) {
    const session = {
      sessionId: "claude-session-1", environmentId: "sandbox-1", status: "waiting_for_user",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    };
    mockAgentsApi.getClaudeOAuthTokenStatus.mockImplementation(noActiveSession);
    mockAgentsApi.startClaudeSetupTokenLogin.mockResolvedValue(session);
    mockAgentsApi.getClaudeSetupTokenLoginStatus.mockResolvedValue(session);
    mockAgentsApi.getClaudeSetupTokenLoginPrompt.mockResolvedValue({
      authorizationUrl: "https://auth.example.test/claude",
    });
    if (promptError) mockAgentsApi.getClaudeSetupTokenLoginPrompt.mockRejectedValueOnce(promptError);
    mockAgentsApi.submitClaudeSetupTokenBrowserCode.mockResolvedValue({});
    mockAgentsApi.cancelClaudeSetupTokenLogin.mockResolvedValue({});
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <AdapterLoginPanel companyId="company-1" environmentId="sandbox-1"
          adapterType="claude_local" autoStart chrome="onboarding" />
      </QueryClientProvider>,
    ));
    const codeInput = () => container.querySelector<HTMLInputElement>('input[placeholder="Paste authorization code here"]');
    await vi.waitFor(() => expect(client.getQueryData(["claude-setup-token-status", "company-1", session.sessionId])).toEqual(session));
    await vi.waitFor(() => {
      if (promptError) expect(client.getQueryState(["claude-setup-token-prompt", "company-1", session.sessionId])?.error).toBe(promptError);
      else expect(codeInput()).not.toBeNull();
    });
    await flushReact();
    return { client, container, codeInput, session };
  }

  it.each([
    ["network interruption", new TypeError("Failed to fetch")],
    ["gateway interruption", new ApiError("Unavailable", 503, { error: "tenant_app_unavailable" })],
  ])("keeps the Claude code field through a %s on tab return", async (_name, error) => {
    const { client, container, codeInput, session } = await mountClaudeLogin();
    mockAgentsApi.getClaudeSetupTokenLoginStatus.mockRejectedValue(error);
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    visibility.mockReturnValue("visible");
    await act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await vi.waitFor(() => expect(client.getQueryState(["claude-setup-token-status", "company-1", session.sessionId])?.error).toBe(error));
    await flushReact();

    expect(container.textContent).not.toContain("Retry sign in");
    expect(codeInput()).not.toBeNull();
    expect(codeInput()!.disabled).toBe(false);
    expect(mockAgentsApi.startClaudeSetupTokenLogin).toHaveBeenCalledOnce();
    expect(mockAgentsApi.cancelClaudeSetupTokenLogin).not.toHaveBeenCalled();
    expect(mockAgentsApi.submitClaudeSetupTokenBrowserCode).not.toHaveBeenCalled();

    mockAgentsApi.getClaudeSetupTokenLoginStatus.mockResolvedValue(session);
    await act(async () => {
      codeInput()!.dispatchEvent(new Event("paste", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(codeInput(), "fixture-browser-code");
      codeInput()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => expect(mockAgentsApi.submitClaudeSetupTokenBrowserCode).toHaveBeenCalledWith("company-1", session.sessionId, "fixture-browser-code"));
    client.clear();
  });

  it.each([403, 404, 500])("shows retry when the Claude status read fails with HTTP %s", async (status) => {
    const { client, container, codeInput, session } = await mountClaudeLogin();
    mockAgentsApi.getClaudeSetupTokenLoginStatus.mockRejectedValue(new ApiError("Status failed", status, null));
    await act(() => client.refetchQueries({ queryKey: ["claude-setup-token-status", "company-1", session.sessionId] }));
    await vi.waitFor(() => expect(container.textContent).toContain("Retry sign in"));
    expect(codeInput()).toBeNull();
    expect(mockAgentsApi.submitClaudeSetupTokenBrowserCode).not.toHaveBeenCalled();
    client.clear();
  });

  it("waits for the Claude link through a transient prompt-read failure", async () => {
    const { client, container, codeInput, session } = await mountClaudeLogin(new ApiError("Unavailable", 503, null));
    expect(container.textContent).not.toContain("Retry sign in");
    expect(container.querySelector('a[href="https://auth.example.test/claude"]')).toBeNull();
    await act(() => client.refetchQueries({ queryKey: ["claude-setup-token-prompt", "company-1", session.sessionId] }));
    await vi.waitFor(() => expect(container.querySelector('a[href="https://auth.example.test/claude"]')).not.toBeNull());
    expect(codeInput()).not.toBeNull();
    expect(mockAgentsApi.startClaudeSetupTokenLogin).toHaveBeenCalledOnce();
    expect(mockAgentsApi.cancelClaudeSetupTokenLogin).not.toHaveBeenCalled();
    client.clear();
  });

  it.each(["failed", "cancelled", "timed_out"])("shows retry when Claude reports %s", async (status) => {
    const { client, container, codeInput, session } = await mountClaudeLogin();
    mockAgentsApi.getClaudeSetupTokenLoginStatus.mockResolvedValue({ ...session, status });
    await act(() => client.refetchQueries({ queryKey: ["claude-setup-token-status", "company-1", session.sessionId] }));
    await vi.waitFor(() => expect(container.textContent).toContain("Retry sign in"));
    expect(codeInput()).toBeNull();
    expect(mockAgentsApi.submitClaudeSetupTokenBrowserCode).not.toHaveBeenCalled();
    client.clear();
  });

  it.each([
    ["codex_local", mockAgentsApi.getActiveAdapterAuthLoginSession, mockAgentsApi.startAdapterAuthLogin],
    ["claude_local", mockAgentsApi.getActiveClaudeSetupTokenLoginSession, mockAgentsApi.startClaudeSetupTokenLogin],
  ])("shows another computer's active %s sign-in without retrying it or reporting it to Sentry", async (adapterType, getActive, start) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    const reportError = vi.fn();
    const client = createAppQueryClient({
      connectivity: { reportError: () => {}, getSnapshot: () => ({ status: "online" }) as ReturnType<ConnectivityStore["getSnapshot"]> },
      reportError,
    });
    getActive.mockResolvedValue({
      sessionId: "session-other", agentId: "agent-2", environmentId: "sandbox-1", aiConnection: null,
    });
    // No stored Claude token: the status route answers 404.
    mockAgentsApi.getClaudeOAuthTokenStatus.mockRejectedValue(new ApiError("Not found", 404, null));
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <AdapterLoginPanel companyId="company-1" environmentId="sandbox-1" adapterType={adapterType}
          requiresAgent agentId="agent-1" autoStart />
      </QueryClientProvider>,
    ));
    await vi.waitFor(
      () => expect(container.textContent).toContain("Another sign-in attempt is active."),
      { timeout: 10_000 },
    );
    expect(getActive).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
    client.clear();
  }, 15_000);

  it("blocks the displayed login code from session replay", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <TooltipProvider>
              <AgentConfigForm
                mode="edit"
                agent={makeAgent({ defaultEnvironmentId: "sandbox-1" })}
                onSave={vi.fn()}
                hidePromptTemplate
                showAdapterTypeField={false}
                showAdapterTestEnvironmentButton
              />
            </TooltipProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    await clickByText(container, "Test");
    await clickByText(container, "Sign in");
    await flushReact();

    expect(isBlockedFromReplay("WXYZ-1234", document.body)).toBe(true);
  });

  it("holds the connection test while the agent is set up for its saved environment", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const agent = makeAgent({ defaultEnvironmentId: "sandbox-1", status: "paused", lifecycleState: "resuming" });
    mockAgentsApi.get.mockResolvedValue(agent);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <TooltipProvider>
              <AgentConfigForm mode="edit" agent={agent} onSave={vi.fn()} hidePromptTemplate showAdapterTypeField={false}
                showAdapterTestEnvironmentButton compactTestFeedback />
            </TooltipProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    const testButton = () => container.querySelector<HTMLButtonElement>('section[aria-label="Runtime test"] button');
    expect(container.querySelector('section[aria-label="Runtime test"] h3')?.textContent).toBe("Test your agent");
    expect(testButton()).toMatchObject({ disabled: true, textContent: "Run test" });
    expect(testButton()?.querySelector("svg.animate-spin")).toBeNull();
    await act(async () => { testButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(mockAgentsApi.testEnvironment).not.toHaveBeenCalled();

    await act(async () => {
      queryClient.setQueryData([...queryKeys.agents.detail(agent.id), "lifecycle", agent.companyId],
        { ...agent, status: "idle", lifecycleState: "ready" });
    });
    await flushReact();
    expect(testButton()).toMatchObject({ disabled: false, textContent: "Run test" });
  });

  it("offers Google Antigravity in the Harness dropdown, displays its logo, exposes Daytona and Unikraft environments, and saves native ACPX config", async () => {
    mockEnvironmentsApi.list.mockResolvedValue([
      makeEnvironment({ id: "local-1", name: "Local", driver: "local" }),
      makeEnvironment({ id: "daytona-sbx", name: "Paperclip Sandbox", driver: "sandbox", config: { provider: "daytona" } }),
      makeEnvironment({ id: "daytona-plugin", name: "Paperclip Sandbox (Daytona)", driver: "plugin", config: { pluginKey: "paperclip-cloud.plugin-agent-computer", driverKey: "daytona-tasks" } }),
      makeEnvironment({ id: "unikraft-computer", name: "Paperclip Computer", driver: "plugin", config: { pluginKey: "paperclip-cloud.plugin-agent-computer", driverKey: "tasks" } }),
    ]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableEnvironments: true,
      enableNativeRunner: false,
    });
    const onSave = vi.fn().mockResolvedValue(undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <TooltipProvider>
              <AgentConfigForm
                mode="edit"
                agent={makeAgent({ adapterType: "process", adapterConfig: {} })}
                onSave={onSave}
                hidePromptTemplate
                showAdapterTypeField
              />
            </TooltipProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const harnessTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Harness"]');
    expect(harnessTrigger).not.toBeNull();
    await act(async () => {
      harnessTrigger!.click();
    });
    await flushReact();

    const antigravityOption = Array.from(document.body.querySelectorAll<HTMLElement>('[data-value="antigravity_runtime"]'))[0];
    expect(antigravityOption).toBeDefined();
    expect(antigravityOption!.textContent).toContain("Google Antigravity");
    expect(antigravityOption!.querySelector('img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();

    await act(async () => {
      antigravityOption!.click();
    });
    await flushReact();

    // Top Harness trigger displays Google Antigravity with its logo, and redundant inner ACP agent dropdown is hidden.
    expect(container.querySelector('button[aria-label="Harness"]')?.textContent).toContain("Google Antigravity");
    expect(container.querySelector('button[aria-label="Harness"] img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="ACP agent"]')).toBeNull();

    // Both Daytona sandbox/plugin and Unikraft Paperclip Computer environments are selectable.
    const envTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.includes("Default: Local"),
    );
    expect(envTrigger).toBeDefined();
    await act(async () => {
      envTrigger!.click();
    });
    await flushReact();
    expect(document.body.textContent).toContain("Paperclip Sandbox");
    expect(document.body.textContent).toContain("Paperclip Sandbox (Daytona)");
    expect(document.body.textContent).toContain("Paperclip Computer");

    await clickByText(container, "Save");
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      adapterType: "paperclip_runner",
      replaceAdapterConfig: true,
      adapterConfig: expect.objectContaining({
        provider: "acpx",
        acpxAgent: "antigravity",
        lifecycleMode: "per_turn",
      }),
    }));
  });

  it.each([
    { cloud: true, refreshable: false, catalog: "claude", refreshVisible: false },
    { cloud: true, refreshable: true, catalog: "claude", refreshVisible: true },
    { cloud: false, refreshable: false, catalog: "claude", refreshVisible: true },
    { cloud: true, refreshable: false, catalog: "openrouter", refreshVisible: true },
    { cloud: true, refreshable: false, catalog: "antigravity", refreshVisible: true },
    { cloud: true, refreshable: false, catalog: "copilot", refreshVisible: true },
  ])("offers the right model refresh for $catalog (Cloud $cloud, adapter discovery $refreshable)", async ({ cloud, refreshable, catalog, refreshVisible }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.health, { status: "ok", cloud: cloud ? { managed: true } : null });
    client.setQueryData(queryKeys.adapters.availability("company-1", null), [
      { type: "claude_local", modelCatalogRefreshable: refreshable },
    ]);
    const routed = catalog === "openrouter";
    const provider = routed ? "openrouter" : catalog === "antigravity" ? "google" : catalog === "copilot" ? "github" : "anthropic";
    const binding = { mode: "responsible_user", provider, method: provider === "github" || routed ? "api_key" : "subscription" } as const;
    const agent = makeAgent({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: routed ? "claude" : catalog, model: "fixture-model" },
      runtimeConfig: { aiConnection: binding },
    });
    mockAgentsApi.get.mockResolvedValue(agent);
    const accounts = { currentUserId: "board", connections: [], pools: [] };
    client.setQueryData(["ai-connections", "company-1"], accounts);
    client.setQueryData(["ai-connections", "company-1", agent.id], accounts);
    mockAgentsApi.adapterModels.mockResolvedValue([{ id: "fixture-model", label: "Fixture model" }]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(() => root.render(
      <QueryClientProvider client={client}><ToastProvider><TooltipProvider>
        <AgentConfigForm mode="edit" agent={agent} onSave={vi.fn()} hidePromptTemplate />
      </TooltipProvider></ToastProvider></QueryClientProvider>,
    ));
    await flushReact();
    await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!.click());
    await flushReact();
    const menu = document.querySelector<HTMLElement>('[role="listbox"][aria-label="Model"]')!;
    expect(menu.textContent).toContain("Fixture model");
    const refresh = Array.from(menu.querySelectorAll("button")).find(button => button.textContent === "Refresh models");
    expect(Boolean(refresh)).toBe(refreshVisible);
    if (refresh) {
      mockAgentsApi.adapterModels.mockClear().mockResolvedValue([{ id: "new-model", label: "Discovered model" }]);
      await act(() => refresh.click());
      await flushReact();
      expect(menu.textContent).toContain("Discovered model");
      const accountBound = catalog === "copilot" || catalog === "antigravity";
      expect(mockAgentsApi.adapterModels).toHaveBeenCalledWith("company-1",
        routed ? "opencode_local" : accountBound ? "paperclip_runner" : "claude_local",
        expect.objectContaining(routed ? { provider: "openrouter" } : accountBound
          ? { refresh: true, aiConnection: binding, agentId: agent.id } : { refresh: true }));
    }
  });

  it("displays an existing Antigravity paperclip_runner agent as Google Antigravity without exposing internal runner harness pickers", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <TooltipProvider>
              <AgentConfigForm
                mode="edit"
                agent={makeAgent({
                  adapterType: "paperclip_runner",
                  adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-low", lifecycleMode: "per_turn" },
                })}
                onSave={vi.fn()}
                hidePromptTemplate
                showAdapterTypeField
              />
            </TooltipProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(container.querySelector('button[aria-label="Harness"]')?.textContent).toContain("Google Antigravity");
    expect(container.querySelector('button[aria-label="Harness"] img[src="/brands/apps/antigravity.svg"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="ACP agent"]')).toBeNull();
  });

  it("displays an existing Copilot paperclip_runner agent as GitHub Copilot and keeps its saved model on re-selection", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <TooltipProvider>
              <AgentConfigForm
                mode="edit"
                agent={makeAgent({
                  adapterType: "paperclip_runner",
                  adapterConfig: { provider: "acpx", acpxAgent: "copilot", model: "gpt-5.4", lifecycleMode: "per_turn" },
                })}
                onSave={onSave}
                hidePromptTemplate
                showAdapterTypeField
              />
            </TooltipProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const harnessTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Harness"]');
    expect(harnessTrigger?.textContent).toContain("GitHub Copilot");
    expect(harnessTrigger?.querySelector('img[src="/brands/apps/github-copilot.svg"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="ACP agent"]')).toBeNull();
    expect(container.textContent).toContain("gpt-5.4");

    await act(async () => {
      harnessTrigger!.click();
    });
    await flushReact();
    const copilotOption = document.body.querySelector<HTMLElement>('[data-value="copilot_runtime"]');
    expect(copilotOption).not.toBeNull();
    await act(async () => {
      copilotOption!.click();
    });
    await flushReact();

    // Re-selecting the active Copilot harness is a no-op and preserves the saved model.
    expect(container.textContent).toContain("gpt-5.4");
    expect(container.textContent).not.toContain("Unsaved changes");
  });

  it.each([
    { name: "keeps refresh status and model choices with the selected Codex environment", returnToLocal: false },
    { name: "shows a refresh error after returning to the original Codex environment", returnToLocal: true },
  ])("$name", async ({ returnToLocal }) => {
    let rejectLocalRefresh!: (error: Error) => void;
    const localRefresh = new Promise((_, reject) => { rejectLocalRefresh = reject; });
    mockAgentsApi.adapterModels.mockImplementation(async (_companyId, _adapterType, options) => {
      if (options?.environmentId === "sandbox-1") {
        return options.refresh
          ? [{ id: "sandbox-new", label: "Refreshed sandbox model" }]
          : [{ id: "sandbox-old", label: "Sandbox model" }];
      }
      if (options?.refresh) return localRefresh;
      return [{ id: "local-old", label: "Local model" }];
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <TooltipProvider>
            <AgentConfigForm mode="edit" agent={makeAgent({
              adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: "local-old" },
            })} onSave={vi.fn()} hidePromptTemplate />
          </TooltipProvider>
        </ToastProvider>
      </QueryClientProvider>,
    ));
    await flushReact();

    const modelPicker = container.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
    await act(() => modelPicker.click());
    await clickByText(document.body, "Refresh models");
    await vi.waitFor(() => expect(document.body.textContent).toContain("Refreshing..."));

    const environmentPicker = container.querySelector<HTMLButtonElement>('button[aria-label="Environment override"]')!;
    async function selectEnvironment(id: string) {
      await act(() => environmentPicker.click());
      await flushReact();
      await act(() => document.body.querySelector<HTMLButtonElement>(`[data-value="${id}"]`)!.click());
      await flushReact();
      if (modelPicker.getAttribute("aria-expanded") !== "true") await act(() => modelPicker.click());
    }
    await selectEnvironment("sandbox-1");
    await vi.waitFor(() => expect(document.body.textContent).toContain("Sandbox model"));

    if (returnToLocal) {
      await selectEnvironment("");
      await vi.waitFor(() => expect(document.body.textContent).toContain("Refreshing..."));
      await act(() => rejectLocalRefresh(new Error("Local catalog refresh failed")));
      await vi.waitFor(() => expect(container.textContent).toContain("Local catalog refresh failed"));
      return;
    }

    const refresh = Array.from(document.body.querySelectorAll("button")).find(button => button.textContent?.trim() === "Refresh models");
    expect(refresh?.disabled).toBe(false);
    await act(() => refresh!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Refreshed sandbox model"));
    expect(mockAgentsApi.adapterModels).toHaveBeenCalledWith("company-1", "codex_local", expect.objectContaining({
      environmentId: "sandbox-1", provider: "codex", refresh: true,
    }));

    await act(() => rejectLocalRefresh(new Error("Local catalog refresh failed")));
    await flushReact();
    expect(container.textContent).not.toContain("Local catalog refresh failed");
    await clickByText(document.body, "Refreshed sandbox model");
    expect(modelPicker.textContent).toBe("Refreshed sandbox model");
  });

  it("keeps native ACPX harnesses opt-in on AdapterTypeDropdown so raw adapter callers never offer them", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdapterTypeDropdown value="codex_local" onChange={vi.fn()} disabledTypes={new Set()} />
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Harness"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    await flushReact();

    expect(document.body.querySelector('[data-value="antigravity_runtime"]')).toBeNull();
    expect(document.body.querySelector('[data-value="copilot_runtime"]')).toBeNull();
  });

  it("deduplicates ai-connections and adapterModels to 1x each on account-bound mount and refreshes when the connection changes", async () => {
    const accounts = {
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    };
    const listConnectionsSpy = vi.spyOn(aiConnectionsApi, "list").mockResolvedValue(accounts);
    mockAgentsApi.adapterModels.mockResolvedValue([{ id: "copilot-model-1", label: "Copilot Model 1" }]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const initialBinding = { mode: "responsible_user" as const, provider: "github" as const, method: "subscription" as const };
    const agent = makeAgent({
      id: "agent-copilot-1",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "copilot" },
      runtimeConfig: { aiConnection: initialBinding },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm mode="edit" agent={agent} onSave={vi.fn()} />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    // All three consumers (AgentConfigForm, useConnectionModels, AiConnectionField)
    // share the same canonical ["ai-connections", companyId, agentId] query key in edit mode.
    expect(listConnectionsSpy).toHaveBeenCalledTimes(1);
    expect(listConnectionsSpy).toHaveBeenCalledWith("company-1", "agent-copilot-1", { signal: expect.any(AbortSignal) });

    // Account-bound catalog must not fire a second adapterModels request via mount useEffect.
    expect(mockAgentsApi.adapterModels).toHaveBeenCalledTimes(1);

    // Changing the selected AI connection refreshes the account-bound catalog.
    const nextBinding = {
      mode: "responsible_user" as const,
      provider: "github" as const,
      method: "api_key" as const,
    };
    const updatedAgent = makeAgent({
      ...agent,
      runtimeConfig: { aiConnection: nextBinding },
    });
    mockAgentsApi.adapterModels.mockResolvedValue([{ id: "copilot-model-2", label: "Copilot Model 2" }]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm mode="edit" agent={updatedAgent} onSave={vi.fn()} />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.adapterModels).toHaveBeenCalledTimes(2);
    expect(mockAgentsApi.adapterModels).toHaveBeenLastCalledWith(
      "company-1",
      "paperclip_runner",
      expect.objectContaining({
        acpxAgent: "copilot",
        aiConnection: nextBinding,
        agentId: "agent-copilot-1",
      }),
    );
  });

  it("reuses supplied external adapterModels without firing a duplicate adapterModels request when unchanged", async () => {
    const listConnectionsSpy = vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    });
    mockAgentsApi.adapterModels.mockClear();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "agent-codex-1",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "codex" },
      defaultEnvironmentId: null,
      runtimeConfig: {},
    });
    const externalModels = [{ id: "gpt-5-codex", label: "GPT-5 Codex" }];

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm
                mode="edit"
                agent={agent}
                adapterModels={externalModels}
                onSave={vi.fn()}
              />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.adapterModels).not.toHaveBeenCalled();
    expect(listConnectionsSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("fetches the acpxAgent catalog instead of reusing parent externalModels for paperclip_runner acpx grok agents", async () => {
    vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    });
    mockAgentsApi.adapterModels.mockClear();
    mockAgentsApi.adapterModels.mockResolvedValue([{ id: "grok-4", label: "Grok 4" }]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "agent-grok-1",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", acpxAgent: "grok" },
      defaultEnvironmentId: null,
      runtimeConfig: {},
    });
    const parentClaudeModels = [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }];

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm
                mode="edit"
                agent={agent}
                adapterModels={parentClaudeModels}
                onSave={vi.fn()}
              />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    expect(mockAgentsApi.adapterModels).toHaveBeenCalledTimes(1);
    expect(mockAgentsApi.adapterModels).toHaveBeenCalledWith(
      "company-1",
      "grok_local",
      expect.objectContaining({
        provider: "acpx",
        acpxAgent: "grok",
      }),
    );
  });

  it("strips previous harness adapterConfig keys on Test and hides Thinking effort when switching Grok Runner to OpenCode Runner", async () => {
    vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    });
    mockAdaptersApi.list.mockResolvedValue([
      { type: "grok_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
      { type: "opencode_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
    ]);
    mockAgentsApi.adapterModels.mockResolvedValue([
      { id: "boundless/deepseek/deepseek-v4.1-flash-1214", label: "DeepSeek V4.1 Flash 1214" },
    ]);
    mockAgentsApi.testEnvironment.mockClear();
    mockAgentsApi.testEnvironment.mockResolvedValue({
      adapterType: "paperclip_runner",
      status: "pass",
      testedAt: "2026-12-20T00:00:00.000Z",
      checks: [],
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "agent-leela-1",
      adapterType: "paperclip_runner",
      adapterConfig: {
        provider: "acpx",
        acpxAgent: "grok",
        acpxPermissionMode: "approve-all",
        codexPermissionMode: "never",
        disableWebSearch: true,
        graceSec: 20,
        lifecycleMode: "per_turn",
        model: "grok-4.7",
        reasoningEffort: "high",
        timeoutSec: 0,
      },
      defaultEnvironmentId: null,
      runtimeConfig: {},
    });

    let triggerTest: (() => void) | null = null;
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm
                mode="edit"
                agent={agent}
                onSave={vi.fn()}
                onTestActionChange={(action) => {
                  triggerTest = action;
                }}
              />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    // Switch Harness from Grok Build to OpenCode
    const harnessTrigger = container.querySelector<HTMLElement>('[aria-label="Harness"]');
    expect(harnessTrigger).not.toBeNull();
    await act(async () => {
      harnessTrigger!.click();
    });
    await flushReact();

    const openCodeOption = [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find(
      (el) => el.textContent?.trim() === "OpenCode",
    );
    expect(openCodeOption).toBeDefined();
    await act(async () => {
      openCodeOption!.click();
    });
    await flushReact();

    // Paperclip Runner OpenCode rejects thinking effort / variant settings, so Thinking effort must be hidden
    expect(container.querySelector('[aria-label="Thinking effort"]')).toBeNull();

    // Triggering Test must strip Grok-specific keys (reasoningEffort, disableWebSearch, acpxAgent, etc.)
    // while preserving adapter-agnostic keys (graceSec, timeoutSec)
    expect(triggerTest).not.toBeNull();
    await act(async () => {
      triggerTest!();
    });
    await flushReact();

    expect(mockAgentsApi.testEnvironment).toHaveBeenCalledTimes(1);
    const [companyId, testedAdapterType, payload] = mockAgentsApi.testEnvironment.mock.calls[0]!;
    expect(companyId).toBe("company-1");
    expect(testedAdapterType).toBe("opencode_local");
    expect(payload.adapterConfig).toMatchObject({
      graceSec: 20,
      timeoutSec: 0,
    });
    expect(payload.adapterConfig.reasoningEffort || undefined).toBeUndefined();
    expect(payload.adapterConfig.disableWebSearch).toBeUndefined();
    expect(payload.adapterConfig.acpxAgent).toBeUndefined();
    expect(payload.adapterConfig.acpxPermissionMode).toBeUndefined();
    expect(payload.adapterConfig.codexPermissionMode).toBeUndefined();
    expect(payload.adapterConfig.provider).toBeUndefined();
  });

  it("clears previous Codex modelReasoningEffort when switching to Grok Build", async () => {
    vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    });
    mockAdaptersApi.list.mockResolvedValue([
      { type: "codex_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
      { type: "grok_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
    ]);
    mockAgentsApi.adapterModels.mockResolvedValue([{ id: "grok-4.7", label: "Grok 4.7" }]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "agent-codex-to-grok",
      adapterType: "paperclip_runner",
      adapterConfig: {
        provider: "codex",
        model: "gpt-5.4",
        modelReasoningEffort: "high",
      },
      defaultEnvironmentId: null,
      runtimeConfig: {},
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm mode="edit" agent={agent} onSave={vi.fn()} />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    const harnessTrigger = container.querySelector<HTMLElement>('[aria-label="Harness"]');
    await act(async () => {
      harnessTrigger!.click();
    });
    await flushReact();

    const grokOption = [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find(
      (el) => el.textContent?.trim() === "Grok Build",
    );
    expect(grokOption).toBeDefined();
    await act(async () => {
      grokOption!.click();
    });
    await flushReact();

    const effortTrigger = container.querySelector<HTMLElement>('[aria-label="Thinking effort"]');
    expect(effortTrigger?.textContent).toContain("Auto");
  });
});
