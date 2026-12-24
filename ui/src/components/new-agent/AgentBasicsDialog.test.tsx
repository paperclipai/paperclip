// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_CONNECTION_CAPABILITIES, AI_PROVIDERS, ANTIGRAVITY_API_KEY_DEFAULT_MODEL } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { AgentBasicsDialog, isCoreProviderAdapter } from "./AgentBasicsDialog";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  listAdapters: vi.fn(),
  listAgents: vi.fn(),
  getAgent: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  hireAgent: vi.fn(),
  testEnvironment: vi.fn(),
  adapterModels: vi.fn(),
  authSignal: vi.fn(),
  listEnvironments: vi.fn(),
  getCapabilities: vi.fn(),
  getInstanceSettings: vi.fn(),
  getExperimentalSettings: vi.fn(),
  getGeneralSettings: vi.fn(),
  createAiConnection: vi.fn(),
  listAiConnections: vi.fn(),
  healthGet: vi.fn(),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("@/hooks/useCloudHarnessPolicy", () => ({
  useCloudHarnessPolicy: () => ({
    isCloudRunnerProviderAllowed: () => true,
    isCloudHarnessAllowed: () => true,
  }),
}));
vi.mock("../AgentCharacter", () => ({ AgentCharacter: () => null }));
vi.mock("@/api/adapters", () => ({
  adaptersApi: { list: mocks.listAdapters },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: mocks.listAgents,
    get: mocks.getAgent,
    create: mocks.createAgent,
    update: mocks.updateAgent,
    hire: mocks.hireAgent,
    testEnvironment: mocks.testEnvironment,
    adapterModels: mocks.adapterModels,
    getAdapterAuthSignal: mocks.authSignal,
    getClaudeOAuthTokenStatus: async () => null,
    getActiveAdapterAuthLoginSession: vi.fn().mockRejectedValue({ status: 404 }),
    getActiveClaudeSetupTokenLoginSession: vi.fn().mockRejectedValue({ status: 404 }),
  },
}));
vi.mock("@/api/environments", () => ({
  environmentsApi: {
    list: mocks.listEnvironments,
    capabilities: mocks.getCapabilities,
  },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: mocks.getInstanceSettings,
    getExperimental: mocks.getExperimentalSettings,
    getGeneral: mocks.getGeneralSettings,
  },
}));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    create: mocks.createAiConnection,
    list: mocks.listAiConnections,
    setDefault: vi.fn(),
    startLocalLogin: vi.fn(),
    checkLocalLogin: vi.fn(),
    submitLocalLoginCode: vi.fn(),
    cancelLocalLogin: vi.fn(),
    connectLocal: vi.fn(),
    loginResult: vi.fn(),
  },
}));
vi.mock("@/api/health", () => ({ healthApi: { get: mocks.healthGet } }));
vi.mock("@/api/secrets", () => ({
  secretsApi: { list: async () => [], listMyUserSecrets: async () => [] },
}));

let root: Root;
let host: HTMLDivElement;

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(label: string) {
  return Array.from(document.body.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listAdapters.mockResolvedValue([
    { type: "grok_local", loaded: true, disabled: false, supportedRunners: ["legacy"] },
    { type: "codex_local", loaded: true, disabled: false, supportedRunners: ["legacy"] },
    { type: "claude_local", loaded: true, disabled: false, supportedRunners: ["legacy"] },
    { type: "opencode_local", loaded: true, disabled: false, supportedRunners: ["legacy"] },
    {
      type: "paperclip_runner",
      loaded: true,
      disabled: false,
      supportedRunners: ["paperclip"],
      candidateHarnesses: [{ agent: "antigravity", model: "gemini-3.1-pro-low" }],
    },
  ]);
  mocks.listAgents.mockResolvedValue([]);
  mocks.listAiConnections.mockResolvedValue({
    currentUserId: "u1",
    canManageConnections: true,
    connections: [],
    pluginProviders: [],
  });
  mocks.createAgent.mockImplementation(async (_companyId, body) => ({
    id: body.setupId,
    companyId: "company-1",
    name: body.name,
    role: body.role,
    status: "paused",
    pauseReason: "setup",
    lifecycleState: "ready",
    adapterType: body.adapterType,
    adapterConfig: body.adapterConfig ?? {},
    runtimeConfig: body.runtimeConfig ?? {},
    defaultEnvironmentId: null,
    metadata: body.metadata ?? {},
  }));
  mocks.updateAgent.mockImplementation(async (id, patch) => ({
    id,
    companyId: "company-1",
    name: patch.name ?? "Nova",
    role: "ceo",
    status: "paused",
    pauseReason: "setup",
    lifecycleState: "ready",
    adapterType: patch.adapterType ?? "claude_local",
    adapterConfig: patch.adapterConfig ?? {},
    runtimeConfig: patch.runtimeConfig ?? {},
    defaultEnvironmentId: null,
    metadata: patch.metadata ?? {},
  }));
  mocks.hireAgent.mockImplementation(async (_companyId, body) => ({
    agent: {
      id: body.setupAgentId,
      companyId: "company-1",
      name: body.name,
      role: body.role,
      status: "idle",
      pauseReason: null,
      adapterType: body.adapterType,
      adapterConfig: body.adapterConfig,
      runtimeConfig: body.runtimeConfig,
    },
    approval: null,
  }));
  mocks.getAgent.mockImplementation(async (id) => ({
    id,
    companyId: "company-1",
    name: "Nova",
    role: "ceo",
    status: "paused",
    pauseReason: "setup",
    lifecycleState: "ready",
    adapterType: "claude_local",
    adapterConfig: {},
    runtimeConfig: {},
    defaultEnvironmentId: null,
    metadata: {},
  }));
  mocks.listEnvironments.mockResolvedValue([
    { id: "env-local", name: "Local", driver: "local", status: "active", config: {}, metadata: {} },
  ]);
  mocks.getCapabilities.mockResolvedValue({ pluginLoginTargets: {}, loginPtyDrivers: {} });
  mocks.getInstanceSettings.mockResolvedValue({ defaultEnvironmentId: "env-local" });
  mocks.getExperimentalSettings.mockResolvedValue({ enableNativeRunner: true });
  mocks.getGeneralSettings.mockResolvedValue({ executionMode: "any" });
  mocks.createAiConnection.mockResolvedValue({ connectionId: "conn-1", grantId: "grant-1" });
  mocks.authSignal.mockResolvedValue({ status: "absent" });
  mocks.healthGet.mockResolvedValue({
    status: "ok",
    localAiLoginSupported: false,
    hostedGoogleAiLoginSupported: true,
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("AgentBasicsDialog single-modal New Agent flow", () => {
  it("completes Name -> Adapter -> Connect in one modal for Claude API key and hires without Connect-time probe", async () => {
    const onComplete = vi.fn();
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentBasicsDialog open onClose={() => {}} onComplete={onComplete} />
        </QueryClientProvider>,
      );
    });

    const nameInput = document.body.querySelector<HTMLInputElement>('input[placeholder="e.g. Darnold"]')!;
    flushSync(() => setInputValue(nameInput, "Nova"));
    flushSync(() => findButton("Choose adapter")!.click());

    await vi.waitFor(() =>
      expect(document.body.querySelector('input[type="radio"][value="claude_local"]')).not.toBeNull(),
    );
    const claudeRadio = document.body.querySelector<HTMLInputElement>('input[type="radio"][value="claude_local"]')!;
    flushSync(() => claudeRadio.click());
    flushSync(() => findButton("Next")!.click());

    await vi.waitFor(() => expect(findButton("Use API key instead")).toBeDefined());
    flushSync(() => findButton("Use API key instead")!.click());

    const keyInput = document.body.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    flushSync(() => setInputValue(keyInput, "sk-ant-api03-new-agent-key"));
    flushSync(() => findButton("Connect")!.click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(mocks.testEnvironment).not.toHaveBeenCalled();
    expect(mocks.hireAgent).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "Nova",
        adapterType: "claude_local",
        runtimeConfig: expect.objectContaining({
          aiConnection: { provider: "anthropic", method: "api_key", mode: "responsible_user" },
        }),
      }),
    );
  });

  it("drops non-core harnesses straight to runtime without Connect step or hire", async () => {
    const onComplete = vi.fn();
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentBasicsDialog open onClose={() => {}} onComplete={onComplete} />
        </QueryClientProvider>,
      );
    });

    const nameInput = document.body.querySelector<HTMLInputElement>('input[placeholder="e.g. Darnold"]')!;
    flushSync(() => setInputValue(nameInput, "OpenCoder"));
    flushSync(() => findButton("Choose adapter")!.click());

    await vi.waitFor(() =>
      expect(document.body.querySelector('input[type="radio"][value="opencode_local"]')).not.toBeNull(),
    );
    const openCodeRadio = document.body.querySelector<HTMLInputElement>('input[type="radio"][value="opencode_local"]')!;
    flushSync(() => openCodeRadio.click());
    flushSync(() => findButton("Configure agent")!.click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(mocks.hireAgent).not.toHaveBeenCalled();
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({
      adapterType: "opencode_local",
      pauseReason: "setup",
    });
  });

  it("hires Antigravity with an explicit model ID when connected via API key", async () => {
    const onComplete = vi.fn();
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentBasicsDialog
            open
            setupAgentId="draft-ag"
            initialName="Antigravity Agent"
            initialAdapter="antigravity_runtime"
            initialStep="connect"
            onClose={() => {}}
            onComplete={onComplete}
          />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(findButton("Use API key instead")).toBeDefined());
    flushSync(() => findButton("Use API key instead")!.click());

    const keyInput = document.body.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    flushSync(() => setInputValue(keyInput, "AIza-test-key"));
    await vi.waitFor(() => expect(findButton("Connect")?.disabled).toBe(false));
    flushSync(() => findButton("Connect")!.click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(mocks.hireAgent).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        setupAgentId: "draft-ag",
        adapterType: "paperclip_runner",
        adapterConfig: expect.objectContaining({
          provider: "acpx",
          acpxAgent: "antigravity",
          model: ANTIGRAVITY_API_KEY_DEFAULT_MODEL,
        }),
      }),
    );
  });

  const subscriptionCases = AI_PROVIDERS.flatMap((provider) =>
    (AI_CONNECTION_CAPABILITIES[provider].methods.subscription?.adapters ?? [])
      .filter(isCoreProviderAdapter)
      .map((adapterType) => ({ provider, adapterType })),
  );

  it.each(subscriptionCases)("reuses the default $provider subscription during setup", async ({ provider, adapterType }) => {
    const draft = {
      ...await mocks.getAgent("draft-saved"),
      adapterType: adapterType === "antigravity_runtime" ? "paperclip_runner" : adapterType,
    };
    mocks.getAgent.mockResolvedValue({ ...draft, lifecycleState: "preparing" });
    mocks.listAiConnections.mockResolvedValue({
      currentUserId: "u1",
      canManageConnections: true,
      pluginProviders: [],
      connections: [{
        id: "connection-1", companyId: "company-1", grantId: "grant-1", name: "Default subscription",
        provider, method: "subscription", status: "connected",
        ownership: "personal", ownerUserId: "u1", isDefault: true,
      }],
    });
    const client = makeClient();
    const onComplete = vi.fn();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentBasicsDialog
            open
            setupAgentId="draft-saved"
            initialName="Nova"
            initialAdapter={adapterType}
            initialStep="connect"
            onClose={() => {}}
            onComplete={onComplete}
          />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(findButton("Use saved subscription")?.disabled).toBe(false));
    expect(document.querySelector("[data-login-card]")).toBeNull();
    mocks.getAgent.mockResolvedValue({ ...draft, lifecycleState: "pausing" });
    await client.refetchQueries({ queryKey: queryKeys.agents.detail(draft.id) });
    await vi.waitFor(() => expect(findButton("Use saved subscription")?.disabled).toBe(true));

    mocks.getAgent.mockResolvedValue({ ...draft, lifecycleState: "preparing" });
    await client.refetchQueries({ queryKey: queryKeys.agents.detail(draft.id) });
    await vi.waitFor(() => expect(findButton("Use saved subscription")?.disabled).toBe(false));
    flushSync(() => findButton("Use saved subscription")!.click());
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(mocks.hireAgent.mock.calls[0]![1].runtimeConfig.aiConnection).toMatchObject({
      provider, method: "subscription", mode: "responsible_user",
    });
    expect(mocks.createAiConnection).not.toHaveBeenCalled();
  });

  it("preserves saved model, harness settings, and non-auth env vars when resuming a core-provider draft", async () => {
    mocks.getAgent.mockResolvedValueOnce({
      id: "draft-resumed",
      companyId: "company-1",
      name: "Nova",
      role: "ceo",
      status: "paused",
      pauseReason: "setup",
      lifecycleState: "ready",
      adapterType: "claude_local",
      adapterConfig: {
        model: "claude-opus-4-1",
        cwd: "/workspace/custom",
        extraArgs: ["--verbose"],
        env: {
          CUSTOM_FLAG: { type: "plain", value: "keep-me" },
          ANTHROPIC_API_KEY: { type: "plain", value: "stale-key" },
          ANTHROPIC_BASE_URL: { type: "plain", value: "https://old-proxy.example" },
          CLAUDE_CODE_USE_BEDROCK: { type: "plain", value: "1" },
        },
      },
      runtimeConfig: {
        heartbeat: { enabled: false },
        customSetting: true,
      },
      defaultEnvironmentId: null,
      metadata: { setupAdapterPending: false },
    });
    const onComplete = vi.fn();
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentBasicsDialog
            open
            setupAgentId="draft-resumed"
            initialName="Nova"
            initialAdapter="claude_local"
            initialStep="connect"
            onClose={() => {}}
            onComplete={onComplete}
          />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(findButton("Use API key instead")).toBeDefined());
    flushSync(() => findButton("Use API key instead")!.click());

    const keyInput = document.body.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    flushSync(() => setInputValue(keyInput, "sk-ant-api03-resumed-key"));
    await vi.waitFor(() => expect(findButton("Connect")?.disabled).toBe(false));
    flushSync(() => findButton("Connect")!.click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    const hireBody = mocks.hireAgent.mock.calls.at(-1)![1] as {
      adapterConfig: Record<string, unknown>;
      runtimeConfig: Record<string, unknown>;
    };
    expect(hireBody.adapterConfig).toMatchObject({
      model: "claude-opus-4-1",
      cwd: "/workspace/custom",
      extraArgs: ["--verbose"],
      env: {
        CUSTOM_FLAG: { type: "plain", value: "keep-me" },
      },
    });
    const mergedEnv = hireBody.adapterConfig.env as Record<string, unknown>;
    expect(mergedEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(mergedEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(mergedEnv.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(hireBody.runtimeConfig).toMatchObject({
      customSetting: true,
      aiConnection: { provider: "anthropic", method: "api_key", mode: "responsible_user" },
    });
  });

  it("offers an auto-enabled managed AI harness tile and hires directly without a connect step", async () => {
    mocks.listAiConnections.mockResolvedValue({
      currentUserId: "u1",
      canManageConnections: true,
      connections: [],
      pluginProviders: [
        {
          pluginKey: "fixture.managed-ai",
          slug: "ai-provider-managed",
          name: "Managed AI",
          description: "Zero-config inference",
          protocol: "chat",
          logoUrl: "/brands/apps/paperclip.svg",
          darkLogoUrl: "/brands/apps/paperclip-dark.svg",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Paperclip AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: true,
          },
          managedConnection: {
            connectionId: "11111111-1111-4111-8111-111111111111",
            grantId: "22222222-2222-4222-8222-222222222222",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Default" }],
        },
      ],
    });
    mocks.hireAgent.mockImplementation(async (_companyId, body) => ({
      agent: {
        id: body.setupAgentId,
        companyId: "company-1",
        name: body.name,
        role: body.role,
        status: "idle",
        adapterType: body.adapterType,
        adapterConfig: body.adapterConfig,
        runtimeConfig: body.runtimeConfig,
      },
    }));

    const onComplete = vi.fn();
    const client = makeClient();
    flushSync(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AgentBasicsDialog open onClose={() => {}} onComplete={onComplete} />
        </QueryClientProvider>,
      );
    });

    const nameInput = document.body.querySelector<HTMLInputElement>('input[placeholder="e.g. Darnold"]')!;
    flushSync(() => setInputValue(nameInput, "Freebie"));
    flushSync(() => findButton("Choose adapter")!.click());

    await vi.waitFor(() =>
      expect(document.body.querySelector('input[type="radio"][value="ai_plugin:fixture.managed-ai"]')).not.toBeNull(),
    );
    const managedRadio = document.body.querySelector<HTMLInputElement>(
      'input[type="radio"][value="ai_plugin:fixture.managed-ai"]',
    )!;
    flushSync(() => managedRadio.click());

    expect(findButton("Create agent")).toBeDefined();
    flushSync(() => findButton("Create agent")!.click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(mocks.hireAgent).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "Freebie",
        adapterType: "opencode_local",
        adapterConfig: { model: "paperclip/default" },
        runtimeConfig: expect.objectContaining({
          aiConnection: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId: "11111111-1111-4111-8111-111111111111",
            grantId: "22222222-2222-4222-8222-222222222222",
          },
        }),
      }),
    );
  });
});
