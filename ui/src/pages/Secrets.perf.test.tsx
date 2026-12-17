// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  secretsList: vi.fn(),
  listUserSecretDefinitions: vi.fn(),
  listMyUserSecrets: vi.fn(),
  providers: vi.fn(),
  providerHealth: vi.fn(),
  providerConfigs: vi.fn(),
  listProposals: vi.fn(),
  agentsList: vi.fn(),
  pipSettings: vi.fn(),
  pipModels: vi.fn(),
  decisionSettings: vi.fn(),
  setBreadcrumbs: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM" },
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: mocks.setBreadcrumbs,
  }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({
    pushToast: mocks.pushToast,
  }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("../api/secrets", () => ({
  secretsApi: {
    list: mocks.secretsList,
    listUserSecretDefinitions: mocks.listUserSecretDefinitions,
    listMyUserSecrets: mocks.listMyUserSecrets,
    providers: mocks.providers,
    providerHealth: mocks.providerHealth,
    providerConfigs: mocks.providerConfigs,
    listProposals: mocks.listProposals,
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: mocks.agentsList,
  },
}));

vi.mock("../api/prompt-injection-prevention", () => ({
  promptInjectionPreventionApi: {
    settings: mocks.pipSettings,
    models: mocks.pipModels,
    update: vi.fn(),
    test: vi.fn(),
  },
}));

vi.mock("../api/decision-models", () => ({
  decisionModelsApi: {
    settings: mocks.decisionSettings,
    update: vi.fn(),
    test: vi.fn(),
  },
}));

import { Secrets } from "./Secrets";
import { PromptInjectionPreventionSettingsSection } from "../components/prompt-injection-prevention/PromptInjectionPreventionSettings";
import { DecisionModelSettingsSection } from "../components/decision-models/DecisionModelSettings";
import { queryKeys } from "../lib/queryKeys";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Company Settings & Secrets UI query cache hygiene", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mocks.secretsList.mockResolvedValue([]);
    mocks.listUserSecretDefinitions.mockResolvedValue([]);
    mocks.listMyUserSecrets.mockResolvedValue([]);
    mocks.providers.mockResolvedValue([]);
    mocks.providerHealth.mockResolvedValue({ providers: [] });
    mocks.providerConfigs.mockResolvedValue([]);
    mocks.listProposals.mockResolvedValue([]);
    mocks.agentsList.mockResolvedValue([]);
    mocks.pipSettings.mockResolvedValue({
      canManage: true,
      settings: {
        companyId: "company-1",
        enabled: true,
        connectionId: "conn-1",
        grantId: "grant-1",
        model: "google/gemini-2.5-flash",
      },
      choices: [
        {
          id: "conn-1",
          grantId: "grant-1",
          name: "OpenRouter",
          status: "connected",
          provider: "openrouter",
          ownership: "shared",
        },
      ],
    });
    mocks.pipModels.mockResolvedValue([{ id: "google/gemini-2.5-flash", label: "Gemini 2.5 Flash" }]);
    mocks.decisionSettings.mockResolvedValue({
      canManage: true,
      settings: {
        companyId: "company-1",
        enabled: true,
        allowBackground: true,
        connectionId: "conn-1",
        grantId: "grant-1",
        provider: "openai",
        model: "gpt-5-mini",
      },
      choices: [],
    });
  });

  afterEach(() => {
    container.remove();
    vi.clearAllMocks();
  });

  it("configures staleTime and refetchOnWindowFocus: false on Secrets page queries while preserving providerHealth polling", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <Secrets />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const expectedQueries: Array<{
      queryKey: readonly unknown[];
      staleTime: number;
      refetchInterval?: number;
    }> = [
      { queryKey: queryKeys.secrets.list("company-1"), staleTime: 30_000 },
      { queryKey: queryKeys.secrets.userDefinitions("company-1"), staleTime: 30_000 },
      { queryKey: queryKeys.secrets.myUserSecrets("company-1"), staleTime: 30_000 },
      { queryKey: queryKeys.secrets.providers("company-1"), staleTime: 5 * 60_000 },
      { queryKey: ["secret-provider-health", "company-1"], staleTime: 30_000, refetchInterval: 60_000 },
      { queryKey: queryKeys.secrets.providerConfigs("company-1"), staleTime: 30_000 },
      { queryKey: queryKeys.secrets.proposals("company-1", "pending"), staleTime: 30_000 },
      { queryKey: queryKeys.agents.list("company-1"), staleTime: 30_000 },
    ];

    for (const expected of expectedQueries) {
      const query = queryClient.getQueryCache().find({ queryKey: expected.queryKey });
      expect(query, `Expected query ${JSON.stringify(expected.queryKey)} to be registered`).toBeDefined();
      const observerOptions = query?.observers[0]?.options;
      expect(observerOptions?.staleTime).toBe(expected.staleTime);
      expect(observerOptions?.refetchOnWindowFocus).toBe(false);
      if (expected.refetchInterval !== undefined) {
        expect(observerOptions?.refetchInterval).toBe(expected.refetchInterval);
      }
    }

    await act(async () => {
      root.unmount();
    });
  });

  it("configures staleTime: 30_000 and refetchOnWindowFocus: false on PromptInjectionPreventionSettingsSection", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <PromptInjectionPreventionSettingsSection companyId="company-1" />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const settingsQuery = queryClient
      .getQueryCache()
      .find({ queryKey: ["prompt-injection-prevention", "company-1"] });
    expect(settingsQuery).toBeDefined();
    expect(settingsQuery?.observers[0]?.options.staleTime).toBe(30_000);
    expect(settingsQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    await vi.waitFor(() => {
      const modelsQuery = queryClient
        .getQueryCache()
        .find({ queryKey: ["prompt-injection-models", "company-1", "conn-1"] });
      expect(modelsQuery).toBeDefined();
      expect(modelsQuery?.observers[0]?.options.staleTime).toBe(30_000);
      expect(modelsQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("configures staleTime: 30_000 and refetchOnWindowFocus: false on DecisionModelSettingsSection", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <DecisionModelSettingsSection companyId="company-1" />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const decisionQuery = queryClient
      .getQueryCache()
      .find({ queryKey: ["decision-model", "company-1"] });
    expect(decisionQuery).toBeDefined();
    expect(decisionQuery?.observers[0]?.options.staleTime).toBe(30_000);
    expect(decisionQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
