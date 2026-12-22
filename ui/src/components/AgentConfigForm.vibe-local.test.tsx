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
vi.mock("../adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../adapters")>();
  return {
    ...actual,
    getUIAdapter: (type: string) => type === "vibe_local" ? actual.getUIAdapter(type) : {
      type,
      label: type,
      ConfigFields: (_props: AdapterConfigFieldsProps) => <div data-testid="adapter-config-fields" />,
      buildAdapterConfig: (values: { model?: string }) => ({ model: values.model || undefined }),
      parseStdoutLine: () => [],
    },
  };
});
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

function findOption(text: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[role="option"], button')].find(
    (el) => el.textContent?.trim() === text,
  );
}

describe("AgentConfigForm vibe_local harness", () => {
  const roots: Root[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    mockAgentsApi.adapterModels.mockReset().mockResolvedValue([]);
    mockAgentsApi.detectModel.mockReset().mockResolvedValue({ model: null, candidates: [] });
    mockAgentsApi.list.mockReset().mockResolvedValue([]);
    mockAgentsApi.testEnvironment.mockReset().mockResolvedValue({
      adapterType: "vibe_local",
      status: "pass",
      testedAt: "2026-12-20T00:00:00.000Z",
      checks: [],
    });
    mockAdaptersApi.list.mockReset().mockResolvedValue([
      { type: "codex_local", supportedRunners: ["legacy"], defaultRunner: "legacy" },
      { type: "vibe_local", supportedRunners: ["legacy"], defaultRunner: "legacy" },
    ]);
    mockEnvironmentsApi.list.mockReset().mockResolvedValue([makeEnvironment({ id: "env-local", driver: "local" })]);
    mockEnvironmentsApi.capabilities.mockReset().mockResolvedValue(
      getEnvironmentCapabilities(["codex_local", "vibe_local"]),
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

  it("renders Vibe as a selectable harness with a free-text model alias and a max thinking choice", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <ToastProvider>
              <AgentConfigForm mode="edit" agent={makeAgent()} onSave={vi.fn()} />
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

    const vibeOption = findOption("Vibe");
    expect(vibeOption).toBeDefined();
    await act(async () => {
      vibeOption!.click();
    });
    await flushReact();
    expect(container.querySelector<HTMLElement>('[aria-label="Harness"]')?.textContent).toContain("Vibe");

    const modelTrigger = container.querySelector<HTMLElement>('[aria-label="Model"]');
    expect(modelTrigger).not.toBeNull();
    await act(async () => {
      modelTrigger!.click();
    });
    await flushReact();

    const modelSearch = document.querySelector<HTMLInputElement>('input[placeholder*="type to create"]');
    expect(modelSearch).not.toBeNull();
    const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      valueSetter.call(modelSearch!, "my-local-model");
      modelSearch!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushReact();

    const manualOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes("Use manual model"),
    );
    expect(manualOption).toBeDefined();
    expect(manualOption!.textContent).toContain("my-local-model");
    await act(async () => {
      manualOption!.click();
    });
    await flushReact();
    expect(container.querySelector<HTMLElement>('[aria-label="Model"]')?.textContent).toContain("my-local-model");

    const thinkingTrigger = container.querySelector<HTMLElement>('[aria-label="Thinking effort"]');
    expect(thinkingTrigger).not.toBeNull();
    await act(async () => {
      thinkingTrigger!.click();
    });
    await flushReact();

    const maxOption = document.querySelector<HTMLElement>('[role="option"][data-value="max"]');
    expect(maxOption).not.toBeNull();
    expect(maxOption!.textContent).toContain("max");
    await act(async () => {
      maxOption!.click();
    });
    await flushReact();
    expect(container.querySelector<HTMLElement>('[aria-label="Thinking effort"]')?.textContent).toContain("max");
    expect(container.textContent).toContain("Agent instructions file");
    expect(container.textContent).toContain("Vibe home");
    expect(container.textContent).toContain("Approval policy");
    expect(container.querySelector<HTMLInputElement>('input[placeholder="/absolute/path/to/AGENTS.md"]')).not.toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[placeholder="/absolute/path/to/vibe-home"]')).not.toBeNull();
  });
});
