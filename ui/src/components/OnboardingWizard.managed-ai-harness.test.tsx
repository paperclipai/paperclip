// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionList } from "@paperclipai/shared";
import { isHiddenFromProviderPicker } from "./ai-connections/managed-harness";
import { OnboardingWizard } from "./OnboardingWizard";

const mockAuthGetSession = vi.fn();
const mockCloudInferenceGetStatus = vi.fn();
const mockCloudInferenceTrackTelemetry = vi.fn().mockResolvedValue(undefined);
const mockAgentsList = vi.fn();
const mockAgentsCreate = vi.fn();
const mockAgentsGet = vi.fn();
const mockAgentsUpdate = vi.fn();
const mockAgentsHire = vi.fn();
const mockGetExperimental = vi.fn();
const mockAiConnectionsList = vi.fn<() => Promise<AiConnectionList>>();

let queryClientRef: QueryClient | null = null;

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () => mockAuthGetSession(),
  },
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    getStatus: (...args: unknown[]) => mockCloudInferenceGetStatus(...args),
    trackTelemetry: (...args: unknown[]) => mockCloudInferenceTrackTelemetry(...args),
  },
}));

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: () => mockAiConnectionsList(),
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
    create: (...args: unknown[]) => mockAgentsCreate(...args),
    get: (...args: unknown[]) => mockAgentsGet(...args),
    hire: (...args: unknown[]) => mockAgentsHire(...args),
    update: (...args: unknown[]) => mockAgentsUpdate(...args),
    testEnvironment: vi.fn(),
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: vi.fn().mockResolvedValue({ defaultEnvironmentId: null, general: {}, experimental: {} }),
    getExperimental: () => mockGetExperimental(),
  },
}));

vi.mock("../api/companies-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/companies-query")>()),
  useCompanyListQuery: () => ({
    isSuccess: true,
    isFetching: false,
    data: {
      companies: [{ id: "company-1", name: "Acme", issuePrefix: "ACM", status: "active" }],
      unauthorized: false,
    },
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "company-1", name: "Acme", issuePrefix: "ACM", status: "active" }],
    loading: false,
    setSelectedCompanyId: vi.fn(),
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    onboardingOpen: true,
    onboardingOptions: { initialStep: 3, companyId: "company-1" },
    closeOnboarding: vi.fn(),
    onboardingRouteDismissed: false,
    setOnboardingRouteDismissed: vi.fn(),
  }),
}));

vi.mock("../adapters/use-disabled-adapters", () => ({
  useDisabledAdaptersSync: () => new Set<string>(),
  useAdapterRegistryLoaded: () => true,
}));

vi.mock("../adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => () => ({}),
}));

vi.mock("../hooks/useDeploymentHealth", () => ({
  useDeploymentHealth: () => ({ status: "ok", features: { companyCreation: { mode: "external", externalUrl: "https://app.paperclip.app/stacks/new" }, managedRuntime: true, trialInferenceAvailable: true } }),
}));

vi.mock("./onboarding/OnboardingCharacter", () => ({
  OnboardingCharacter: () => <div data-testid="onboarding-character" />,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function flushQueries(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function mountWizard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClientRef = client;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/ACM/dashboard"]}>
          <OnboardingWizard />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll("button")).find((button) =>
    button.textContent?.trim().includes(label),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mockAgentsList.mockResolvedValue([]);
  mockAgentsGet.mockResolvedValue({
    id: "agent-managed-1",
    companyId: "company-1",
    name: "Ada",
    adapterType: "paperclip_runner",
    adapterConfig: { provider: "opencode" },
    runtimeConfig: { heartbeat: { enabled: true, intervalSec: 600 } },
  });
  mockAgentsCreate.mockResolvedValue({
    id: "draft-1",
    companyId: "company-1",
    name: "General",
    status: "paused",
    pauseReason: "setup",
    adapterType: "process",
    adapterConfig: {},
    metadata: { setupAdapterPending: true },
  });
  mockAgentsUpdate.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
    id,
    companyId: "company-1",
    name: String(patch.name ?? "Ada"),
    status: "paused",
    pauseReason: "setup",
    adapterType: String(patch.adapterType ?? "opencode_local"),
    adapterConfig: (patch.adapterConfig as Record<string, unknown>) ?? {},
    runtimeConfig: (patch.runtimeConfig as Record<string, unknown>) ?? {},
  }));
  mockAgentsHire.mockResolvedValue({
    agent: {
      id: "agent-managed-1",
      companyId: "company-1",
      name: "Ada",
      adapterType: "opencode_local",
      adapterConfig: {},
      runtimeConfig: {},
    },
    approval: null,
  });
  mockGetExperimental.mockResolvedValue({ enableCloudTrialInference: false });
  mockAuthGetSession.mockResolvedValue({
    session: { id: "s1", userId: "u1" },
    user: { id: "u1", email: "employee@staff.example.test", name: "Employee" },
    onboardingVariant: "baseline",
  });
  mockCloudInferenceGetStatus.mockResolvedValue({ enabled: false, onboardingVariant: "baseline", status: "disabled" });
  mockAiConnectionsList.mockResolvedValue({
    currentUserId: "u1",
    pools: [],
    canManageConnections: true,
    connections: [],
    pluginProviders: [
      {
        pluginKey: "example.managed-ai",
        slug: "ai-provider-managed",
        name: "Managed AI",
        description: "Included managed inference ready to use immediately.",
        protocol: "chat",
        logoUrl: "/brands/apps/paperclip.svg",
        harnesses: ["opencode_local"],
        managedHarness: {
          baseHarness: "opencode_local",
          label: "Managed AI",
          hideFromPlugins: true,
          hideModelSelector: true,
          autoEnable: true,
        },
        managedConnection: {
          connectionId: "conn-managed-1",
          grantId: "grant-managed-1",
          provider: "openai",
          method: "api_key",
        },
        available: true,
        defaultModel: "default",
        models: [{ id: "default", label: "Managed Default" }],
      },
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/adapters")) {
        return new Response(
          JSON.stringify([
            { type: "claude_local", loaded: true, disabled: false, supportedRunners: ["legacy"], defaultRunner: "legacy" },
            { type: "codex_local", loaded: true, disabled: false, supportedRunners: ["legacy"], defaultRunner: "legacy" },
            { type: "opencode_local", loaded: true, disabled: false, supportedRunners: ["legacy"], defaultRunner: "legacy" },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/companies/company-1/environments")) {
        return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/health")) {
        return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.unstubAllGlobals();
});

async function advanceToStep4() {
  mountWizard();
  await flushQueries();
  const input = document.getElementById("onboarding-agent-name") as HTMLInputElement | null;
  expect(input).not.toBeNull();
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "Ada");
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flushQueries(2);
  const nextBtn = findButton("Next");
  expect(nextBtn).toBeDefined();
  act(() => {
    nextBtn!.click();
  });
  await flushQueries();
}

describe("OnboardingWizard managed AI harness", () => {
  it("lists an available managed AI harness in Step 4, supports Back, and hires directly on Continue", async () => {
    await advanceToStep4();

    const radios = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.map((radio) => radio.textContent?.trim())).toContain("Managed AI");

    const managedTile = radios.find((radio) => radio.textContent?.trim() === "Managed AI");
    expect(managedTile).toBeDefined();
    act(() => {
      managedTile!.click();
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Managed AI is ready");
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Use an API key");

    // Back returns to the full provider list
    const backBtn = findButton("Back");
    expect(backBtn).toBeDefined();
    act(() => {
      backBtn!.click();
    });
    await flushQueries();
    expect(Array.from(document.querySelectorAll('[role="radio"]')).length).toBeGreaterThan(1);

    // Select Managed AI again and continue to hire directly
    const tileAgain = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (radio) => radio.textContent?.trim() === "Managed AI",
    );
    expect(tileAgain).toBeDefined();
    act(() => {
      tileAgain!.click();
    });
    await flushQueries();

    const continueBtn = findButton("Continue");
    expect(continueBtn).toBeDefined();
    act(() => {
      continueBtn!.click();
    });
    await flushQueries();

    expect(mockAgentsHire).toHaveBeenCalledTimes(1);
    expect(mockAgentsHire).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "Ada",
        adapterType: "opencode_local",
        runtimeConfig: expect.objectContaining({
          aiConnection: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
          },
        }),
      }),
    );
    expect(findButton("Get started")).toBeDefined();
  });

  it("hides unavailable or restricted managed AI providers from Step 4", async () => {
    mockAiConnectionsList.mockResolvedValueOnce({
      currentUserId: "u1",
      pools: [],
      canManageConnections: true,
      connections: [],
      pluginProviders: [
        {
          pluginKey: "example.managed-ai",
          slug: "ai-provider-managed",
          name: "Managed AI",
          description: "Restricted provider",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: true,
          },
          available: false,
          reason: "This AI provider is restricted to authorized accounts.",
          models: [],
        },
      ],
    });

    await advanceToStep4();

    const labels = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).map((radio) =>
      radio.textContent?.trim(),
    );
    expect(labels).not.toContain("Managed AI");
  });

  it("preserves existing heartbeat settings and resolves runner when reconnecting via managed AI harness", async () => {
    await advanceToStep4();

    // First hire through Managed AI to reach Step 5 (sets createdAgentId)
    const firstTile = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (radio) => radio.textContent?.trim() === "Managed AI",
    );
    expect(firstTile).toBeDefined();
    act(() => {
      firstTile!.click();
    });
    await flushQueries();
    act(() => {
      findButton("Continue")!.click();
    });
    await flushQueries();
    expect(findButton("Get started")).toBeDefined();

    // Walk back from Step 5 to Step 4 and reconnect the existing agent
    act(() => {
      findButton("Back")!.click();
    });
    await flushQueries();
    const backToPicker = findButton("Back");
    if (backToPicker && document.body.textContent?.includes("Managed AI is ready")) {
      act(() => {
        backToPicker.click();
      });
      await flushQueries();
    }

    const managedTile = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (radio) => radio.textContent?.trim() === "Managed AI",
    );
    expect(managedTile).toBeDefined();
    act(() => {
      managedTile!.click();
    });
    await flushQueries();

    const continueBtn = findButton("Continue");
    expect(continueBtn).toBeDefined();
    act(() => {
      continueBtn!.click();
    });
    await flushQueries();

    expect(mockAgentsGet).toHaveBeenCalledWith("agent-managed-1", "company-1");
    expect(mockAgentsUpdate).toHaveBeenCalledWith(
      "agent-managed-1",
      expect.objectContaining({
        adapterType: "opencode_local",
        runner: "auto",
        runtimeConfig: expect.objectContaining({
          heartbeat: expect.objectContaining({ enabled: true, intervalSec: 600 }),
          aiConnection: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
          },
        }),
      }),
      "company-1",
    );
  });

  it("returns to the source picker instead of opening another provider if the selected managed harness disappears", async () => {
    await advanceToStep4();

    const managedTile = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (radio) => radio.textContent?.trim() === "Managed AI",
    );
    expect(managedTile).toBeDefined();
    act(() => {
      managedTile!.click();
    });
    await flushQueries();
    expect(document.body.textContent).toContain("Managed AI is ready");

    // Simulate live refresh revoking/disabling the managed AI provider
    mockAiConnectionsList.mockResolvedValueOnce({
      currentUserId: "u1",
      pools: [],
      canManageConnections: true,
      connections: [],
      pluginProviders: [],
    });
    await act(async () => {
      await queryClientRef!.invalidateQueries({ queryKey: ["ai-connections", "company-1"] });
    });
    await flushQueries();

    // Must return to the full source picker rather than falling through to Claude/OpenAI sign-in
    const radiosAfterRefresh = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radiosAfterRefresh.length).toBeGreaterThan(1);
    expect(document.body.textContent).not.toContain("Sign in to Claude");
    expect(document.body.textContent).not.toContain("Use an API key");
  });

  it.each([
    { starterTrial: "not offered", status: null },
    {
      starterTrial: "offered",
      status: {
        enabled: true,
        onboardingVariant: "free_inference_1",
        status: "active",
        defaultModel: "openrouter/openai/gpt-6-luna",
      },
    },
  ])("skips Connect a model and hires directly into Step 5 when onboardingAutoAssign and hideFromProviderPicker are set (starter trial $starterTrial)", async ({ status }) => {
    if (status) mockCloudInferenceGetStatus.mockResolvedValue(status);
    mockAiConnectionsList.mockResolvedValue({
      currentUserId: "u1",
      pools: [],
      canManageConnections: true,
      connections: [
        {
          id: "conn-managed-1",
          grantId: "grant-managed-1",
          companyId: "company-1",
          name: "Managed AI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: { kind: "plugin", pluginKey: "acme.managed-ai", protocol: "chat", auth: "bearer", models: [] },
        },
      ],
      pluginProviders: [
        {
          pluginKey: "acme.managed-ai",
          slug: "managed-ai",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
          managedConnection: {
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Managed Default" }],
        },
      ],
    });

    mountWizard();
    await flushQueries();

    const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(nameInput).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput, "Chief");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushQueries();

    const nextBtn = findButton("Next");
    expect(nextBtn).toBeDefined();
    act(() => {
      nextBtn!.click();
    });
    await flushQueries();

    // Hired directly on the managed harness without ever showing Step 4 ("Model source")
    expect(mockAgentsHire).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "Chief",
        adapterType: "opencode_local",
        adapterConfig: { model: "paperclip/default" },
        runtimeConfig: expect.objectContaining({
          aiConnection: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
          },
        }),
      }),
    );
    // Landed on Step 5 ("Get started" ready screen), skipping provider tiles completely
    expect(findButton("Get started")).toBeDefined();
    expect(document.body.textContent).not.toContain("Sign in to Claude");
  });

  it("hides hideFromProviderPicker managed harnesses from Step 4 and falls back to Step 4 when budgetExhausted is true", async () => {
    mockAiConnectionsList.mockResolvedValue({
      currentUserId: "u1",
      pools: [],
      canManageConnections: true,
      connections: [],
      pluginProviders: [
        {
          pluginKey: "acme.managed-ai",
          slug: "managed-ai",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: true,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
          managedConnection: {
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          budgetExhausted: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Managed Default" }],
        },
      ],
    });

    await advanceToStep4();

    // Must land on Step 4 (not auto-assign exhausted harness) AND hide Managed AI from picker tiles.
    const radios = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.length).toBeGreaterThan(0);
    expect(radios.some((radio) => radio.textContent?.trim() === "Managed AI")).toBe(false);
    expect(mockAgentsHire).not.toHaveBeenCalled();

    // Also verify isHiddenFromProviderPicker hides hideFromProviderPicker (even when hideFromPlugins is false) and budgetExhausted providers.
    expect(
      isHiddenFromProviderPicker({
        pluginKey: "acme.visible-plugin-hidden-picker",
        slug: "visible-plugin-hidden-picker",
        name: "Starter",
        description: "Starter",
        protocol: "chat",
        harnesses: ["opencode_local"],
        available: true,
        models: [{ id: "default", label: "Default" }],
        managedHarness: {
          baseHarness: "opencode_local",
          hideFromPlugins: false,
          hideModelSelector: true,
          autoEnable: true,
          hideFromProviderPicker: true,
        },
      }),
    ).toBe(true);
    expect(
      isHiddenFromProviderPicker({
        pluginKey: "acme.exhausted",
        slug: "exhausted",
        name: "Exhausted",
        description: "Exhausted",
        protocol: "chat",
        harnesses: ["opencode_local"],
        available: true,
        budgetExhausted: true,
        models: [{ id: "default", label: "Default" }],
      }),
    ).toBe(true);
  });

  it("waits for slow managed-harness discovery on Step 3 Next and auto-assigns even when hideFromPlugins is false", async () => {
    let resolveConnections!: (value: Awaited<ReturnType<typeof mockAiConnectionsList>>) => void;
    const deferred = new Promise<Awaited<ReturnType<typeof mockAiConnectionsList>>>((resolve) => {
      resolveConnections = resolve;
    });
    mockAiConnectionsList.mockImplementation(() => deferred);

    mountWizard();
    await flushQueries();

    const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(nameInput).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput, "EarlyClicker");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushQueries();

    // Click Next BEFORE provider discovery resolves.
    const nextBtn = findButton("Next");
    expect(nextBtn).toBeDefined();
    act(() => {
      nextBtn!.click();
    });
    await flushQueries();

    // Must not have jumped prematurely to Step 4.
    expect(document.body.textContent).not.toContain("Sign in to Claude");

    // Resolve discovery with hideFromPlugins: false (managed connection must still NOT count as a user connection).
    resolveConnections({
      currentUserId: "u1",
      pools: [],
      canManageConnections: true,
      connections: [
        {
          id: "conn-managed-1",
          grantId: "grant-managed-1",
          companyId: "company-1",
          name: "Managed AI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: { kind: "plugin", pluginKey: "acme.managed-ai", protocol: "chat", auth: "bearer", models: [] },
        },
      ],
      pluginProviders: [
        {
          pluginKey: "acme.managed-ai",
          slug: "managed-ai",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: false,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
          managedConnection: {
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Managed Default" }],
        },
      ],
    });
    await flushQueries();
    await flushQueries();

    expect(mockAgentsHire).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "EarlyClicker",
        adapterType: "opencode_local",
      }),
    );
    // Must never race with early setup draft creation or pass an uncreated setupAgentId.
    expect(mockAgentsCreate).not.toHaveBeenCalled();
    expect(mockAgentsHire.mock.calls[0]?.[1]).not.toHaveProperty("setupAgentId");
    expect(findButton("Get started")).toBeDefined();
  });

  it("does not auto-assign starter inference when the company already has an existing agent", async () => {
    mockAgentsList.mockResolvedValue([
      {
        id: "agent-existing-1",
        companyId: "company-1",
        name: "FirstAgent",
        status: "idle",
        pauseReason: null,
      },
    ]);
    mockAiConnectionsList.mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [
        {
          id: "conn-managed-1",
          grantId: "grant-managed-1",
          companyId: "company-1",
          name: "Managed AI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: { kind: "plugin", pluginKey: "acme.managed-ai", protocol: "chat", auth: "bearer", models: [] },
        },
      ],
      pluginProviders: [
        {
          pluginKey: "acme.managed-ai",
          slug: "managed-ai",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: false,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
          managedConnection: {
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Managed Default" }],
        },
      ],
    });

    mountWizard();
    await flushQueries();

    const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(nameInput).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput, "SecondAgent");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushQueries();

    const nextButton = findButton("Continue") ?? findButton("Next");
    expect(nextButton).toBeDefined();
    await act(async () => {
      nextButton!.click();
    });
    await flushQueries();

    // Must land on Step 2 (Connect a model) instead of hiring on starter inference.
    expect(mockAgentsHire).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Claude");
    expect(document.body.textContent).not.toContain("Managed AI");
  });

  it("does not auto-assign starter inference while the company agents check is pending or fails", async () => {
    let resolveAgents!: (value: unknown[]) => void;
    mockAgentsList.mockImplementationOnce(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveAgents = resolve;
        }),
    );
    mockAiConnectionsList.mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [
        {
          id: "conn-managed-1",
          grantId: "grant-managed-1",
          companyId: "company-1",
          name: "Managed AI",
          provider: "openai",
          method: "api_key",
          ownership: "shared",
          isDefault: false,
          status: "connected",
          routing: { kind: "plugin", pluginKey: "acme.managed-ai", protocol: "chat", auth: "bearer", models: [] },
        },
      ],
      pluginProviders: [
        {
          pluginKey: "acme.managed-ai",
          slug: "managed-ai",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: false,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
          managedConnection: {
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Managed Default" }],
        },
      ],
    });

    mountWizard();
    await flushQueries();

    const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(nameInput).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput, "EarlySecondAgent");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushQueries();

    // Click Next while agentsApi.list is still pending: must NOT immediately hire on starter inference.
    const nextButton = findButton("Continue") ?? findButton("Next");
    expect(nextButton).toBeDefined();
    await act(async () => {
      nextButton!.click();
    });
    expect(mockAgentsHire).not.toHaveBeenCalled();

    // Resolve roster with an existing agent -> must proceed to manual Step 4 (Connect a model).
    resolveAgents([
      {
        id: "agent-existing-1",
        companyId: "company-1",
        name: "FirstAgent",
        status: "idle",
        pauseReason: null,
      },
    ]);
    await flushQueries();
    await flushQueries();

    expect(mockAgentsHire).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Claude");
  });

  it("falls back to manual Connect a model when loading company agents fails", async () => {
    mockAgentsList.mockRejectedValue(new Error("Roster temporarily unavailable"));
    mockAiConnectionsList.mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pluginProviders: [
        {
          pluginKey: "acme.managed-ai",
          slug: "managed-ai",
          name: "Managed AI",
          description: "Managed AI models",
          protocol: "chat",
          harnesses: ["opencode_local"],
          managedHarness: {
            baseHarness: "opencode_local",
            label: "Managed AI",
            hideFromPlugins: false,
            hideModelSelector: true,
            autoEnable: true,
            hideFromProviderPicker: true,
            onboardingAutoAssign: true,
          },
          managedConnection: {
            connectionId: "conn-managed-1",
            grantId: "grant-managed-1",
            provider: "openai",
            method: "api_key",
          },
          available: true,
          defaultModel: "default",
          models: [{ id: "default", label: "Managed Default" }],
        },
      ],
    });

    mountWizard();
    await flushQueries();

    const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(nameInput).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput, "FallbackAgent");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushQueries();

    const nextButton = findButton("Continue") ?? findButton("Next");
    expect(nextButton).toBeDefined();
    await act(async () => {
      nextButton!.click();
    });
    await flushQueries();

    expect(mockAgentsHire).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Claude");
  });
});
