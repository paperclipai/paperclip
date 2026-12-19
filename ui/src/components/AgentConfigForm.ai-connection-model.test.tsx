// @vitest-environment jsdom
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AiConnectionList } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastProvider } from "../context/ToastContext";
import { AgentConfigForm } from "./AgentConfigForm";
import { aiConnectionsApi } from "../api/ai-connections";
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

const mockSecretsApi = vi.hoisted(() => ({
  list: vi.fn(),
  listProposals: vi.fn(),
  listUserSecretDefinitions: vi.fn(async () => [] as unknown[]),
}));

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(async () => [
    { type: "opencode_local", supportedRunners: ["legacy", "paperclip"], defaultRunner: "legacy" },
    { type: "claude_local", supportedRunners: ["legacy", "paperclip"], defaultRunner: "legacy" },
  ]),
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
    label: type,
    ConfigFields: (_props: AdapterConfigFieldsProps) => <div data-testid="adapter-config-fields" />,
    buildAdapterConfig: (values: { model?: string }) => ({ model: values.model || undefined }),
    parseStdoutLine: () => [],
  }),
}));
vi.mock("../adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => () => ({
    supportsInstructionsBundle: true,
    supportsSkills: true,
    supportsLocalAgentJwt: true,
    requiresMaterializedRuntimeSkills: false,
    supportsAcp: true,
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
    name: "Freebie",
    role: "Engineer",
    title: null,
    icon: null,
    status: "idle",
    reportsTo: null,
    capabilities: null,
    adapterType: "opencode_local",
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

describe("AgentConfigForm AI connection model reconciliation", () => {
  const roots: Root[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    mockEnvironmentsApi.list.mockResolvedValue([]);
    mockEnvironmentsApi.capabilities.mockResolvedValue({
      adapters: {},
      sandboxProviders: {},
    });
    mockInstanceSettingsApi.get.mockResolvedValue({});
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({});
    mockInstanceSettingsApi.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
      defaultEnvironmentId: null,
    });
    mockSecretsApi.list.mockResolvedValue([]);
    mockSecretsApi.listProposals.mockResolvedValue([]);
    mockAgentsApi.list.mockResolvedValue([]);
    mockAgentsApi.detectModel.mockResolvedValue({ model: null, candidates: [] });
    mockAgentsApi.adapterModels.mockResolvedValue([
      { id: "openai/gpt-5.2-codex", label: "openai/gpt-5.2-codex" },
    ]);
  });

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      flushSync(() => root.unmount());
    }
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("replaces an incompatible OpenCode model with the selected plugin provider default model", async () => {
    const connectionId = "11111111-1111-4111-8111-111111111111";
    const grantId = "22222222-2222-4222-8222-222222222222";
    const pluginKey = "fixture.managed-ai";
    vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      pools: [],
      pluginProviders: [
        {
          pluginKey,
          slug: "ai-provider-fixture",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          available: true,
          defaultModel: "default",
          models: [
            { id: "default", label: "Managed Default" },
            { id: "pro", label: "Managed Pro" },
          ],
        },
      ],
      connections: [
        {
          id: connectionId,
          grantId,
          companyId: "company-1",
          provider: "openai",
          method: "api_key",
          name: "Company Managed AI",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: {
            kind: "plugin",
            pluginKey,
            protocol: "chat",
            auth: "bearer",
            harnesses: ["opencode_local"],
            models: [
              { id: "default", label: "Managed Default" },
              { id: "pro", label: "Managed Pro" },
            ],
          },
        },
      ],
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "agent-opencode-1",
      adapterType: "opencode_local",
      adapterConfig: { model: "openai/gpt-5.2-codex" },
      runtimeConfig: {
        aiConnection: {
          mode: "responsible_user",
          provider: "openai",
          method: "api_key",
        },
      },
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

    const connectionTrigger = container.querySelector<HTMLElement>(
      '[role="combobox"][aria-label="Connection"]',
    );
    expect(connectionTrigger).not.toBeNull();
    await act(async () => {
      connectionTrigger!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    await flushReact();

    const pluginOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.includes("Company Managed AI"),
    );
    expect(pluginOption).toBeDefined();
    await act(async () => {
      pluginOption!.click();
    });
    await flushReact();

    const modelButton = container.querySelector<HTMLElement>('[aria-label="Model"]');
    expect(modelButton?.textContent).toContain("Managed Default");
    expect(modelButton?.textContent).not.toContain("openai/gpt-5.2-codex");
  });

  it("clears unsupported thinking effort on deferred model reconciliation after a newly created connection loads", async () => {
    const newConnectionId = "33333333-3333-4333-8333-333333333333";
    const newGrantId = "44444444-4444-4444-8444-444444444444";
    const initialAccounts: AiConnectionList = {
      currentUserId: "user-1",
      canManageConnections: true,
      pools: [],
      pluginProviders: [],
      connections: [],
    };
    const updatedAccounts: AiConnectionList = {
      ...initialAccounts,
      connections: [
        {
          id: newConnectionId,
          grantId: newGrantId,
          companyId: "company-1",
          provider: "anthropic",
          method: "api_key",
          name: "Custom Claude Gateway",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: {
            kind: "gateway",
            protocol: "messages",
            auth: "bearer",
            baseUrl: "https://gateway.example.test/v1",
            models: [{ id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5" }],
          },
        },
      ],
    };

    let created = false;
    const listSpy = vi.spyOn(aiConnectionsApi, "list").mockImplementation(async () =>
      created ? updatedAccounts : initialAccounts,
    );
    const createSpy = vi.spyOn(aiConnectionsApi, "create").mockImplementation(async () => {
      created = true;
      return {
        connectionId: newConnectionId,
        grantId: newGrantId,
      };
    });
    mockAgentsApi.adapterModels.mockResolvedValue([
      { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    ]);

    const onSave = vi.fn().mockResolvedValue(undefined);
    let saveAction: (() => void | boolean | Promise<boolean>) | null = null;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "55555555-5555-4555-8555-555555555555",
      adapterType: "claude_local",
      adapterConfig: { model: "claude-opus-4-6", effort: "max" },
      runtimeConfig: {
        aiConnection: {
          mode: "responsible_user",
          provider: "anthropic",
          method: "api_key",
        },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm
                mode="edit"
                agent={agent}
                onSave={onSave}
                onSaveActionChange={(action) => {
                  saveAction = action;
                }}
              />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    // Open connection dropdown and choose "Connect an account…"
    const connectionTrigger = container.querySelector<HTMLElement>(
      '[role="combobox"][aria-label="Connection"]',
    );
    await act(async () => {
      connectionTrigger!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    await flushReact();
    const connectOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.includes("Connect an account"),
    );
    expect(connectOption).toBeDefined();
    await act(async () => {
      connectOption!.click();
    });
    await flushReact();

    // Click "Other Models" -> "Custom gateway" -> submit
    const otherModelsButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.includes("Other Models"),
    );
    expect(otherModelsButton).toBeDefined();
    await act(async () => {
      otherModelsButton!.click();
    });
    await flushReact();

    const gatewayButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.includes("Custom gateway"),
    );
    expect(gatewayButton).toBeDefined();
    await act(async () => {
      gatewayButton!.click();
    });
    await flushReact();

    const urlInput = document.querySelector<HTMLInputElement>('input[aria-label="Provider URL"]');
    const apiKeyInput = document.querySelector<HTMLInputElement>('input[aria-label="API key"]');
    expect(urlInput).not.toBeNull();
    expect(apiKeyInput).not.toBeNull();
    const setNativeValue = (input: HTMLInputElement, value: string) => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      descriptor?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => {
      setNativeValue(urlInput!, "https://gateway.example.test/v1");
      setNativeValue(apiKeyInput!, "sk-test-key");
    });
    await flushReact();

    const submitButton = [...document.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(
      (button) => button.textContent?.includes("Connect"),
    );
    expect(submitButton).toBeDefined();
    expect(submitButton!.disabled).toBe(false);
    await act(async () => {
      submitButton!.click();
    });
    await flushReact();

    expect(createSpy).toHaveBeenCalledOnce();
    expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    const modelButton = container.querySelector<HTMLElement>('[aria-label="Model"]');
    expect(modelButton?.textContent).toContain("Claude Haiku 4.5");

    expect(saveAction).not.toBeNull();
    await act(async () => {
      await saveAction!();
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          model: "claude-haiku-4-5-20251001",
        }),
      }),
    );
    const savedPatch = onSave.mock.calls[0]?.[0] as { adapterConfig?: Record<string, unknown> };
    expect(savedPatch.adapterConfig?.effort).toBeUndefined();
  });

  it("renders a managed AI harness in the Harness dropdown, hides Connection/Model/Thinking effort, and switches cleanly to and from OpenCode", async () => {
    const managedConnectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const managedGrantId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const pluginKey = "fixture.managed-ai";

    vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [
        {
          id: managedConnectionId,
          grantId: managedGrantId,
          companyId: "company-1",
          provider: "openai",
          method: "api_key",
          name: "Paperclip AI",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: {
            kind: "plugin",
            pluginKey,
            protocol: "chat",
            auth: "bearer",
            harnesses: ["opencode_local"],
            models: [{ id: "default", label: "Default" }],
          },
        },
      ],
      pluginProviders: [
        {
          pluginKey,
          slug: "ai-provider-managed",
          name: "Paperclip",
          description: "Managed AI models",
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
            connectionId: managedConnectionId,
            grantId: managedGrantId,
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Default" }],
        },
      ],
    });
    mockAgentsApi.adapterModels.mockResolvedValue([
      { id: "openai/gpt-5.2-codex", label: "GPT-5.2 Codex" },
    ]);

    const onSave = vi.fn().mockResolvedValue(undefined);
    let saveAction: (() => void | boolean | Promise<boolean>) | null = null;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "66666666-6666-4666-8666-666666666666",
      adapterType: "opencode_local",
      adapterConfig: { model: "paperclip/default" },
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId: managedConnectionId,
          grantId: managedGrantId,
        },
      },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm
                mode="edit"
                agent={agent}
                onSave={onSave}
                onSaveActionChange={(action) => {
                  saveAction = action;
                }}
              />
            </ToastProvider>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await flushReact();

    // Harness displays Paperclip AI; Connection, Model, and Thinking effort are hidden
    const harnessTrigger = container.querySelector<HTMLElement>('[aria-label="Harness"]');
    expect(harnessTrigger?.textContent).toContain("Paperclip AI");
    expect(container.querySelector('[aria-label="Connection"]')).toBeNull();
    expect(container.querySelector('[aria-label="Model"]')).toBeNull();
    expect(container.querySelector('[aria-label="Thinking effort"]')).toBeNull();

    // Switching Harness from Paperclip AI to OpenCode reveals Connection & Model and clears the hidden binding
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

    expect(container.querySelector('[aria-label="Harness"]')?.textContent).toContain("OpenCode");
    expect(container.querySelector('[aria-label="Model"]')).not.toBeNull();
    expect(container.textContent).toContain("Choose a managed connection");

    // Switching Harness back to Paperclip AI hides them again and restores the managed binding
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="Harness"]')!.click();
    });
    await flushReact();
    const paperclipOption = [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find(
      (el) => el.textContent?.trim() === "Paperclip AI",
    );
    expect(paperclipOption).toBeDefined();
    await act(async () => {
      paperclipOption!.click();
    });
    await flushReact();

    expect(container.querySelector('[aria-label="Connection"]')).toBeNull();
    expect(container.querySelector('[aria-label="Model"]')).toBeNull();
    expect(saveAction).not.toBeNull();
    await act(async () => {
      await saveAction!();
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterType: "opencode_local",
        adapterConfig: expect.objectContaining({ model: "paperclip/default" }),
        runtimeConfig: expect.objectContaining({
          aiConnection: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId: managedConnectionId,
            grantId: managedGrantId,
          },
        }),
      }),
    );
  });

  it("passes edited agentId when listing AI connections so agent-scoped autoEnable:false managed harnesses remain selectable after switching away", async () => {
    const editedAgentId = "77777777-7777-4777-8777-777777777777";
    const managedConnectionId = "88888888-8888-4888-8888-888888888888";
    const managedGrantId = "99999999-9999-4999-8999-999999999999";

    const listSpy = vi.spyOn(aiConnectionsApi, "list").mockImplementation(async (_companyId, agentId) => ({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
      pluginProviders: [
        {
          pluginKey: "acme.scoped-ai",
          slug: "ai-provider-61636d652e73636f7065642d6169",
          name: "Scoped AI",
          description: "Agent-scoped managed inference",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Scoped AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: false,
          },
          managedConnection:
            agentId === editedAgentId
              ? {
                  connectionId: managedConnectionId,
                  grantId: managedGrantId,
                  provider: "openai",
                  method: "api_key",
                }
              : undefined,
          available: true,
          defaultModel: "scoped/default",
          models: [{ id: "scoped/default", label: "Scoped Default" }],
        },
      ],
    }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: editedAgentId,
      adapterType: "opencode_local",
      adapterConfig: { model: "paperclip/scoped/default" },
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId: managedConnectionId,
          grantId: managedGrantId,
        },
      },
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

    expect(listSpy).toHaveBeenCalledWith("company-1", editedAgentId, { signal: expect.any(AbortSignal) });
    const harnessTrigger = container.querySelector<HTMLElement>('[aria-label="Harness"]');
    expect(harnessTrigger?.textContent).toContain("Scoped AI");

    // Switch away to OpenCode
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
    expect(container.querySelector('[aria-label="Harness"]')?.textContent).toContain("OpenCode");

    // Reopen Harness dropdown: Scoped AI must still be selectable because agentId was passed
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="Harness"]')!.click();
    });
    await flushReact();
    const scopedOption = [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find(
      (el) => el.getAttribute("aria-label") !== "Harness" && el.textContent?.includes("Scoped AI"),
    );
    expect(scopedOption).toBeDefined();
    await act(async () => {
      scopedOption!.click();
    });
    await flushReact();
    expect(container.querySelector('[aria-label="Harness"]')?.textContent).toContain("Scoped AI");
    expect(container.querySelector('[aria-label="Connection"]')).toBeNull();
    expect(container.querySelector('[aria-label="Model"]')).toBeNull();
  });
});
