// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  secretsList: vi.fn(),
  listUserSecretDefinitions: vi.fn(),
  userSecretDefinitionCoverage: vi.fn(),
  listMyUserSecrets: vi.fn(),
  providers: vi.fn(),
  providerHealth: vi.fn(),
  providerConfigs: vi.fn(),
  listProposals: vi.fn(),
  agentsList: vi.fn(),
  environmentsList: vi.fn(),
  environmentsCapabilities: vi.fn(),
  instanceSettingsGet: vi.fn(),
  instanceExperimentalGet: vi.fn(),
  pipSettings: vi.fn(),
  pipModels: vi.fn(),
  decisionSettings: vi.fn(),
  setBreadcrumbs: vi.fn(),
  pushToast: vi.fn(),
  pageContentReadyCalls: [] as boolean[],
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
  useOptionalToastActions: () => ({
    pushToast: mocks.pushToast,
  }),
  useToast: () => ({
    pushToast: mocks.pushToast,
  }),
}));

vi.mock("../hooks/usePageContentReady", () => ({
  usePageContentReady: (ready: boolean) => {
    mocks.pageContentReadyCalls.push(ready);
  },
}));

vi.mock("../hooks/useTailscaleConnections", () => ({
  useTailscaleConnections: () => ({ data: [] }),
}));

vi.mock("../api/environments", () => ({
  environmentsApi: {
    list: mocks.environmentsList,
    capabilities: mocks.environmentsCapabilities,
    secretRefs: vi.fn().mockResolvedValue({ refs: [] }),
    deleteBlastRadius: vi.fn(),
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: mocks.instanceSettingsGet,
    getExperimental: mocks.instanceExperimentalGet,
  },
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
    userSecretDefinitionCoverage: mocks.userSecretDefinitionCoverage,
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
import { CompanyEnvironments } from "./CompanyEnvironments";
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
    mocks.pageContentReadyCalls.length = 0;
    mocks.secretsList.mockResolvedValue([]);
    mocks.listUserSecretDefinitions.mockResolvedValue([]);
    mocks.userSecretDefinitionCoverage.mockResolvedValue({
      definitionId: "def-1",
      configuredCount: 0,
      inactiveCount: 0,
      missingCount: 0,
    });
    mocks.listMyUserSecrets.mockResolvedValue([]);
    mocks.providers.mockResolvedValue([]);
    mocks.providerHealth.mockResolvedValue({ providers: [] });
    mocks.providerConfigs.mockResolvedValue([]);
    mocks.listProposals.mockResolvedValue([]);
    mocks.agentsList.mockResolvedValue([]);
    mocks.environmentsList.mockResolvedValue([]);
    mocks.environmentsCapabilities.mockResolvedValue({ drivers: {}, sandboxProviders: {}, adapters: [] });
    mocks.instanceSettingsGet.mockResolvedValue({ defaultEnvironmentId: null });
    mocks.instanceExperimentalGet.mockResolvedValue({ enableEnvironments: true, enableManagedSandboxOnly: false });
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
      { queryKey: queryKeys.secrets.list("company-1"), staleTime: 60_000 },
      { queryKey: [...queryKeys.secrets.userDefinitions("company-1"), "with-coverage"], staleTime: 30_000 },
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

  it("configures staleTime, refetchOnWindowFocus: false, and deferred models query on PromptInjectionPreventionSettingsSection", async () => {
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
      expect(modelsQuery?.observers[0]?.options.staleTime).toBe(5 * 60_000);
      expect(modelsQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
      expect(modelsQuery?.observers[0]?.options.enabled).toBe(false);
    });
    expect(mocks.pipModels).not.toHaveBeenCalled();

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

  it("avoids N+1 coverage fetches when user secret definitions include batched coverage and signals page ready before providerHealth settles", async () => {
    mocks.providerHealth.mockImplementation(() => new Promise(() => {}));
    mocks.listUserSecretDefinitions.mockResolvedValue([
      {
        id: "def-1",
        companyId: "company-1",
        key: "github_token",
        name: "GitHub Token",
        description: null,
        status: "active",
        provider: "local_encrypted",
        managedMode: "paperclip_managed",
        providerConfigId: null,
        providerMetadata: null,
        usageGuidance: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        coverage: {
          definitionId: "def-1",
          configuredCount: 2,
          inactiveCount: 0,
          missingCount: 1,
        },
      },
      {
        id: "def-2",
        companyId: "company-1",
        key: "linear_token",
        name: "Linear Token",
        description: null,
        status: "active",
        provider: "local_encrypted",
        managedMode: "paperclip_managed",
        providerConfigId: null,
        providerMetadata: null,
        usageGuidance: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        coverage: {
          definitionId: "def-2",
          configuredCount: 1,
          inactiveCount: 1,
          missingCount: 1,
        },
      },
    ]);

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

    await vi.waitFor(() => {
      expect(container.textContent).toContain("2 of 3 added");
      expect(container.textContent).toContain("1 of 3 added");
    });

    expect(mocks.listUserSecretDefinitions).toHaveBeenCalledWith("company-1", { includeCoverage: true });
    expect(mocks.userSecretDefinitionCoverage).not.toHaveBeenCalled();
    expect(mocks.pageContentReadyCalls.at(-1)).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it("settles Secrets page ready cleanly on error", async () => {
    mocks.secretsList.mockRejectedValue(new Error("secrets failed"));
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

    await vi.waitFor(() => {
      expect(mocks.pageContentReadyCalls.at(-1)).toBe(true);
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("reuses cached company secrets across Secrets to CompanyEnvironments navigation and signals Environments page ready before capabilities settle", async () => {
    mocks.environmentsCapabilities.mockImplementation(() => new Promise(() => {}));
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

    await vi.waitFor(() => {
      expect(mocks.secretsList).toHaveBeenCalledTimes(1);
    });

    mocks.pageContentReadyCalls.length = 0;

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <CompanyEnvironments />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });

    await vi.waitFor(() => {
      expect(mocks.environmentsList).toHaveBeenCalledTimes(1);
      expect(mocks.pageContentReadyCalls.at(-1)).toBe(true);
    });

    expect(mocks.secretsList).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it("settles CompanyEnvironments page ready cleanly on error", async () => {
    mocks.environmentsList.mockRejectedValue(new Error("environments failed"));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <CompanyEnvironments />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });

    await vi.waitFor(() => {
      expect(mocks.pageContentReadyCalls.at(-1)).toBe(true);
    });

    await act(async () => {
      root.unmount();
    });
  });

  it("fetches batched coverage without N+1 even when plain user secret definitions are already warm in cache", async () => {
    mocks.listUserSecretDefinitions.mockResolvedValue([
      {
        id: "def-1",
        companyId: "company-1",
        key: "github_token",
        name: "GitHub Token",
        description: null,
        status: "active",
        provider: "local_encrypted",
        managedMode: "paperclip_managed",
        providerConfigId: null,
        providerMetadata: null,
        usageGuidance: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        coverage: {
          definitionId: "def-1",
          configuredCount: 2,
          inactiveCount: 0,
          missingCount: 1,
        },
      },
    ]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.secrets.userDefinitions("company-1"), [
      {
        id: "def-1",
        companyId: "company-1",
        key: "github_token",
        name: "GitHub Token",
        description: null,
        status: "active",
        provider: "local_encrypted",
        managedMode: "paperclip_managed",
        providerConfigId: null,
        providerMetadata: null,
        usageGuidance: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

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

    await vi.waitFor(() => {
      expect(container.textContent).toContain("2 of 3 added");
    });

    expect(mocks.listUserSecretDefinitions).toHaveBeenCalledTimes(1);
    expect(mocks.listUserSecretDefinitions).toHaveBeenCalledWith("company-1", { includeCoverage: true });
    expect(mocks.userSecretDefinitionCoverage).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
