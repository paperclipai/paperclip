// @vitest-environment jsdom
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Environment } from "@paperclipai/shared";
import { getEnvironmentCapabilities } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "../lib/queryKeys";
import { ToastProvider } from "../context/ToastContext";
import { AgentConfigForm } from "./AgentConfigForm";
import { CodexLocalConfigFields } from "../adapters/codex-local/config-fields";
import type { AdapterConfigFieldsProps } from "../adapters/types";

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

const mockHealthApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

const mockSecretsApi = vi.hoisted(() => ({
  list: vi.fn(),
  listProposals: vi.fn(),
  listUserSecretDefinitions: vi.fn(async () => [] as unknown[]),
}));

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(async () => [{ type: "paperclip_runner", supportedRunners: ["paperclip"], defaultRunner: "paperclip" }]),
}));

vi.mock("../api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("../api/grokBot", () => ({
  grokBotApi: { connection: async () => ({ enabled: true, canConfigureConnection: true, binding: null }) },
}));
vi.mock("../api/adapters", () => ({ adaptersApi: mockAdaptersApi }));
vi.mock("../api/environments", () => ({ environmentsApi: mockEnvironmentsApi }));
vi.mock("../api/instanceSettings", () => ({ instanceSettingsApi: mockInstanceSettingsApi }));
vi.mock("../api/health", () => ({ healthApi: mockHealthApi }));
vi.mock("../api/secrets", () => ({ secretsApi: mockSecretsApi }));
vi.mock("../api/aiConnections", () => ({
  aiConnectionsApi: {
    list: async () => ({ currentUserId: "user-1", canManageConnections: false, connections: [], pools: [] }),
  },
}));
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
  useAdapterCapabilities: () => () => ({
    supportsInstructionsBundle: false,
    supportsSkills: false,
    supportsLocalAgentJwt: false,
    requiresMaterializedRuntimeSkills: false,
    supportsAcp: false,
    login: null,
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

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Dot",
    role: "engineer",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "paperclip_runner",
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
    urlKey: "dot",
    ...overrides,
  } as Agent;
}

describe("AgentConfigForm Dot workspace access draft environment", () => {
  const roots: Root[] = [];

  beforeEach(() => {
    mockEnvironmentsApi.list.mockResolvedValue([
      makeEnvironment({ id: "local-1", name: "Local", driver: "local" }),
      makeEnvironment({ id: "sandbox-1", name: "Daytona", driver: "sandbox", config: { provider: "daytona" } }),
    ]);
    mockEnvironmentsApi.capabilities.mockResolvedValue(getEnvironmentCapabilities(["paperclip_runner"], {}));
    mockAgentsApi.adapterModels.mockResolvedValue([]);
    mockAgentsApi.detectModel.mockResolvedValue(null);
    mockAgentsApi.list.mockResolvedValue([]);
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableEnvironments: true,
      enableNativeRunner: true,
      enableOpenAiDot: true,
      enableManagedSandboxOnly: false,
    });
    mockInstanceSettingsApi.getGeneral.mockResolvedValue({ executionMode: "local" });
    mockHealthApi.get.mockResolvedValue({ status: "ok" });
    mockSecretsApi.list.mockResolvedValue([]);
    mockSecretsApi.listProposals.mockResolvedValue([]);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => root.unmount());
    }
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("updates Dot workspace access visibility immediately when the draft environment changes", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.health, { status: "ok" });

    const createValues = {
      adapterType: "paperclip_runner",
      name: "Dot",
      role: "engineer",
      title: "",
      reportsTo: "",
      capabilities: "",
      model: "",
      thinkingEffort: "",
      chrome: false,
      dangerouslySkipPermissions: false,
      dangerouslyBypassSandbox: false,
      search: false,
      fastMode: false,
      instructionsFilePath: "",
      cwd: "",
      command: "",
      args: "",
      extraArgs: "",
      envVars: "",
      promptTemplate: "",
      bootstrapPrompt: "",
      webhookUrl: "",
      heartbeatEnabled: false,
      intervalSec: 300,
      maxTurnsPerRun: 25,
      defaultEnvironmentId: "",
      adapterSchemaValues: {
        provider: "openai_dot",
        lifecycleMode: "per_turn",
        allowUnmeteredProvider: true,
        dotWorkspaceAccess: false,
      },
    } as never;

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm mode="create" values={createValues} onChange={vi.fn()} adapterModels={[]} />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(container.textContent).toContain("Workspace files and commands");

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm
                mode="create"
                values={{ ...(createValues as Record<string, unknown>), defaultEnvironmentId: "sandbox-1" } as never}
                onChange={vi.fn()}
                adapterModels={[]}
              />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(container.textContent).not.toContain("Workspace files and commands");

    const savedSandboxDot = makeAgent({
      id: "agent-dot-1",
      adapterType: "paperclip_runner",
      adapterConfig: {
        provider: "openai_dot",
        lifecycleMode: "per_turn",
        allowUnmeteredProvider: true,
        dotWorkspaceAccess: false,
      },
      defaultEnvironmentId: "sandbox-1",
      runtimeConfig: {},
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm mode="edit" agent={savedSandboxDot} adapterModels={[]} onSave={vi.fn()} />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    expect(container.textContent).not.toContain("Workspace files and commands");

    const envPicker = container.querySelector<HTMLButtonElement>('[aria-label="Environment override"]');
    expect(envPicker).not.toBeNull();
    await act(async () => {
      envPicker!.click();
    });
    await flushReact();
    const localOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.includes("Local"),
    );
    expect(localOption).toBeDefined();
    await act(async () => {
      localOption!.click();
    });
    await flushReact();
    expect(container.textContent).toContain("Workspace files and commands");
  });

  it("fails closed while loading or on error, and hides Dot workspace access on Cloud, Kubernetes, and instance-default sandbox targets", async () => {
    const createValues = {
      adapterType: "paperclip_runner",
      name: "Dot",
      role: "engineer",
      title: "",
      reportsTo: "",
      capabilities: "",
      model: "",
      thinkingEffort: "",
      chrome: false,
      dangerouslySkipPermissions: false,
      dangerouslyBypassSandbox: false,
      search: false,
      fastMode: false,
      instructionsFilePath: "",
      cwd: "",
      command: "",
      args: "",
      extraArgs: "",
      envVars: "",
      promptTemplate: "",
      bootstrapPrompt: "",
      webhookUrl: "",
      heartbeatEnabled: false,
      intervalSec: 300,
      maxTurnsPerRun: 25,
      defaultEnvironmentId: "",
      adapterSchemaValues: {
        provider: "openai_dot",
        lifecycleMode: "per_turn",
        allowUnmeteredProvider: true,
        dotWorkspaceAccess: false,
      },
    } as never;

    const renderForm = async (
      setupMocks: (client: QueryClient) => void | Promise<void>,
      values = createValues,
    ) => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      roots.push(root);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await setupMocks(client);
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <ToastProvider>
                <AgentConfigForm mode="create" values={values} onChange={vi.fn()} adapterModels={[]} />
              </ToastProvider>
            </TooltipProvider>
          </QueryClientProvider>,
        );
      });
      await flushReact();
      return container.textContent ?? "";
    };

    // 1. Loading: uncached health fails closed without firing an extra /api/health request.
    const loadingText = await renderForm(() => {});
    expect(loadingText).not.toContain("Workspace files and commands");
    expect(mockHealthApi.get).not.toHaveBeenCalled();

    // 2. Error: failed health query state fails closed.
    const errorText = await renderForm(async (client) => {
      await client.fetchQuery({
        queryKey: queryKeys.health,
        queryFn: () => Promise.reject(new Error("health unavailable")),
      }).catch(() => {});
    });
    expect(errorText).not.toContain("Workspace files and commands");

    // 3. Cloud deployment hides the toggle even when settings are otherwise local.
    const cloudText = await renderForm((client) => {
      client.setQueryData(queryKeys.health, {
        status: "ok",
        cloud: { managed: true, managedBy: "paperclip-cloud", stackSlug: "demo", cloudBaseUrl: null },
      });
    });
    expect(cloudText).not.toContain("Workspace files and commands");

    // 4. Kubernetes-forced execution mode hides the toggle.
    const k8sText = await renderForm((client) => {
      client.setQueryData(queryKeys.health, { status: "ok" });
      mockInstanceSettingsApi.getGeneral.mockResolvedValue({ executionMode: "kubernetes" });
    });
    expect(k8sText).not.toContain("Workspace files and commands");

    // 5. Instance-default sandbox hides the toggle when agent inherits defaultEnvironmentId="".
    const inheritedSandboxText = await renderForm((client) => {
      client.setQueryData(queryKeys.health, { status: "ok" });
      mockInstanceSettingsApi.getGeneral.mockResolvedValue({ executionMode: "local" });
      mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: "sandbox-1" });
    });
    expect(inheritedSandboxText).not.toContain("Workspace files and commands");

    // Overriding agent defaultEnvironmentId to explicit local re-enables it without triggering /api/health.
    const localOverrideText = await renderForm(
      (client) => {
        client.setQueryData(queryKeys.health, { status: "ok" });
        mockInstanceSettingsApi.getGeneral.mockResolvedValue({ executionMode: "local" });
        mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: "sandbox-1" });
      },
      { ...(createValues as Record<string, unknown>), defaultEnvironmentId: "local-1" } as never,
    );
    expect(localOverrideText).toContain("Workspace files and commands");
    expect(mockHealthApi.get).not.toHaveBeenCalled();
  });
});
