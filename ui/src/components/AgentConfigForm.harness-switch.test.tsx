// @vitest-environment jsdom
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Environment } from "@paperclipai/shared";
import { getEnvironmentCapabilities } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ToastProvider } from "../context/ToastContext";
import { AgentConfigForm } from "./AgentConfigForm";
import { aiConnectionsApi } from "../api/ai-connections";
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

const mockSecretsApi = vi.hoisted(() => ({
  list: vi.fn(),
  listProposals: vi.fn(),
  listUserSecretDefinitions: vi.fn(async () => [] as unknown[]),
}));

const mockAdaptersApi = vi.hoisted(() => ({
  list: vi.fn(),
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
    ConfigFields: (props: AdapterConfigFieldsProps) =>
      type === "paperclip_runner" ? <CodexLocalConfigFields {...props} /> : <div data-testid="adapter-config-fields" />,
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

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Leela",
    role: "engineer",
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
    id: "env-local",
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

describe("AgentConfigForm harness switching and runner effort handling", () => {
  const roots: Root[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    mockAgentsApi.adapterModels.mockReset().mockResolvedValue([]);
    mockAgentsApi.detectModel.mockReset().mockResolvedValue({ model: null, candidates: [] });
    mockAgentsApi.list.mockReset().mockResolvedValue([]);
    mockAgentsApi.testEnvironment.mockReset().mockResolvedValue({
      adapterType: "paperclip_runner",
      status: "pass",
      testedAt: "2026-12-20T00:00:00.000Z",
      checks: [],
    });
    mockAdaptersApi.list.mockReset().mockResolvedValue([
      { type: "codex_local", supportedRunners: ["legacy", "paperclip"], defaultRunner: "legacy" },
    ]);
    mockEnvironmentsApi.list.mockReset().mockResolvedValue([makeEnvironment({ id: "env-local", driver: "local" })]);
    mockEnvironmentsApi.capabilities.mockReset().mockResolvedValue(
      getEnvironmentCapabilities(["claude_local", "codex_local", "opencode_local", "grok_local"]),
    );
    mockInstanceSettingsApi.get.mockReset().mockResolvedValue({ defaultEnvironmentId: null });
    mockInstanceSettingsApi.getExperimental.mockReset().mockResolvedValue({});
    mockInstanceSettingsApi.getGeneral.mockReset().mockResolvedValue({ executionMode: "standard" });
    mockSecretsApi.list.mockReset().mockResolvedValue([]);
    mockSecretsApi.listProposals.mockReset().mockResolvedValue([]);
    vi.spyOn(aiConnectionsApi, "list").mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
    });
  });

  afterEach(async () => {
    await act(() => {
      while (roots.length > 0) {
        roots.pop()?.unmount();
      }
    });
    document.body.innerHTML = "";
  });

  it("strips previous harness adapterConfig keys on Test and hides Thinking effort when switching Grok Runner to OpenCode Runner", async () => {
    mockAdaptersApi.list.mockResolvedValue([
      { type: "grok_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
      { type: "opencode_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
    ]);
    mockAgentsApi.adapterModels.mockResolvedValue([
      { id: "boundless/deepseek/deepseek-v4.1-flash-1214", label: "DeepSeek V4.1 Flash 1214" },
    ]);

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

    // Triggering Test must strip Grok-specific keys while preserving adapter-agnostic keys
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

  it("keeps Thinking effort visible for a legacy OpenCode agent with a saved variant so it can be cleared when moving to Paperclip Runner", async () => {
    mockAdaptersApi.list.mockResolvedValue([
      { type: "opencode_local", supportedRunners: ["paperclip"], defaultRunner: "paperclip" },
    ]);
    mockAgentsApi.adapterModels.mockResolvedValue([
      { id: "boundless/deepseek/deepseek-v4.1-flash-1214", label: "DeepSeek V4.1 Flash 1214" },
    ]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const agent = makeAgent({
      id: "agent-legacy-opencode",
      adapterType: "opencode_local",
      adapterConfig: {
        model: "boundless/deepseek/deepseek-v4.1-flash-1214",
        variant: "high",
      },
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

    // Saved variant stays visible so the user can clear it to Auto
    const effortTrigger = container.querySelector<HTMLElement>('[aria-label="Thinking effort"]');
    expect(effortTrigger).not.toBeNull();
    expect(effortTrigger?.textContent).toContain("High");

    await act(async () => {
      effortTrigger!.click();
    });
    await flushReact();

    const autoOption = [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find(
      (el) => el.textContent?.trim() === "Auto",
    );
    expect(autoOption).toBeDefined();
    await act(async () => {
      autoOption!.click();
    });
    await flushReact();

    // Once cleared, Thinking effort hides and Test no longer sends variant
    expect(container.querySelector('[aria-label="Thinking effort"]')).toBeNull();

    await act(async () => {
      triggerTest!();
    });
    await flushReact();

    expect(mockAgentsApi.testEnvironment).toHaveBeenCalledTimes(1);
    const [, testedAdapterType, payload] = mockAgentsApi.testEnvironment.mock.calls[0]!;
    expect(testedAdapterType).toBe("opencode_local");
    expect(payload.adapterConfig.variant).toBeUndefined();
  });

  it("clears previous Codex modelReasoningEffort when switching to Grok Build", async () => {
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
