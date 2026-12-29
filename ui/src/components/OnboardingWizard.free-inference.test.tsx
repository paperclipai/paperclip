// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingWizard } from "./OnboardingWizard";

const mockAuthGetSession = vi.fn();
const mockCloudInferenceGetStatus = vi.fn();
const mockCloudInferenceTrackTelemetry = vi.fn().mockResolvedValue(undefined);
const mockAgentsList = vi.fn();
const mockAgentsCreate = vi.fn();
const mockGetExperimental = vi.fn();
const mockAiConnectionsList = vi.fn();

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
  aiConnectionsApi: { list: () => mockAiConnectionsList() },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
    create: (...args: unknown[]) => mockAgentsCreate(...args),
    get: vi.fn(),
    hire: vi.fn(),
    update: vi.fn().mockResolvedValue({}),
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
  useDeploymentHealth: () => ({
    status: "ok",
    features: {
      companyCreation: { mode: "external", externalUrl: "https://app.paperclip.app/stacks/new" },
      managedRuntime: true,
      trialInferenceAvailable: true,
    },
  }),
}));

vi.mock("./onboarding/OnboardingCharacter", () => ({
  OnboardingCharacter: () => <div data-testid="onboarding-character" />,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function flushQueries(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function mountWizard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mockAgentsList.mockResolvedValue([]);
  mockAiConnectionsList.mockResolvedValue({ currentUserId: "u1", connections: [], pools: [], pluginProviders: [] });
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
  mockGetExperimental.mockResolvedValue({ enableCloudTrialInference: true });
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = "";
});

describe("OnboardingWizard Step 3 early setup draft gating", () => {
  it("does not create a Step 3 setup draft while session/status queries are pending or when free_inference_1 resolves", async () => {
    let resolveSession!: (value: unknown) => void;
    let resolveStatus!: (value: unknown) => void;
    mockAuthGetSession.mockReturnValue(new Promise((resolve) => { resolveSession = resolve; }));
    mockCloudInferenceGetStatus.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));

    mountWizard();
    await flushQueries();

    // Still pending: must NOT create a provisional setup draft yet.
    expect(mockAgentsCreate).not.toHaveBeenCalled();

    // Resolve session to free_inference_1 while status is still pending:
    // Step 3 must wait for status to finish loading (primary button disabled/loading)
    // and must NOT create a setup draft prematurely.
    resolveSession({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "founder@example.com", name: "Founder" },
      onboardingVariant: "free_inference_1",
    });
    await flushQueries();

    expect(mockAgentsCreate).not.toHaveBeenCalled();
    const loadingPrimary = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Starting..."),
    );
    expect(loadingPrimary?.disabled).toBe(true);

    // Resolve status with an eligible defaultModel: "Start chatting" becomes available.
    resolveStatus({
      enabled: true,
      onboardingVariant: "free_inference_1",
      provider: "openrouter",
      status: "not_issued",
      gateReason: null,
      llmBlocked: false,
      heldIssueIds: [],
      heldIssues: [],
      limitUsdCents: 100,
      spentUsdCents: 0,
      remainingUsdCents: 100,
      defaultModel: "openrouter/openai/gpt-6-luna",
      canMigrate: true,
      trialAgentIds: [],
      trialAgents: [],
      blockedRun: null,
    });
    await flushQueries();

    expect(mockAgentsCreate).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Start chatting");
  });

  it.each([
    { status: "revoked", offered: true },
    { status: "needs_attention", offered: false },
  ])("offers the starter trial: $offered, when the only connection is $status", async ({ status, offered }) => {
    mockAuthGetSession.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "founder@example.com", name: "Founder" },
      onboardingVariant: "free_inference_1",
    });
    mockCloudInferenceGetStatus.mockResolvedValue({
      enabled: true,
      onboardingVariant: "free_inference_1",
      status: "active",
      defaultModel: "openrouter/openai/gpt-6-luna",
    });
    mockAiConnectionsList.mockResolvedValue({
      currentUserId: "u1",
      connections: [{ id: "c1", grantId: "g1", provider: "anthropic", method: "api_key", status }],
      pools: [],
      pluginProviders: [],
    });

    mountWizard();
    await flushQueries(10);

    expect(document.body.textContent?.includes("Start chatting")).toBe(offered);
  });

  it("creates the Step 3 setup draft once baseline resolves", async () => {
    mockAuthGetSession.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "founder@example.com", name: "Founder" },
      onboardingVariant: "baseline",
    });
    mockCloudInferenceGetStatus.mockResolvedValue({
      enabled: false,
      onboardingVariant: "baseline",
      provider: "openrouter",
      status: "disabled",
      gateReason: null,
      llmBlocked: false,
      heldIssueIds: [],
      heldIssues: [],
      limitUsdCents: 100,
      spentUsdCents: 0,
      remainingUsdCents: 100,
      defaultModel: "openrouter/openai/gpt-6-luna",
      canMigrate: true,
      trialAgentIds: [],
      trialAgents: [],
      blockedRun: null,
    });

    mountWizard();
    await flushQueries(10);

    expect(mockAgentsCreate).toHaveBeenCalledTimes(1);
    expect(mockAgentsCreate).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        metadata: { setupAdapterPending: true },
        onboardingFirstAgent: true,
      }),
    );
  });

  it("falls back to the connect-provider step when cloud-inference status fails for free_inference_1", async () => {
    mockAuthGetSession.mockResolvedValue({
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "founder@example.com", name: "Founder" },
      onboardingVariant: "free_inference_1",
    });
    mockCloudInferenceGetStatus.mockRejectedValue(new Error("Service unavailable"));

    mountWizard();
    await flushQueries(10);

    // Must not trap the user on a broken "Start chatting" button; offer "Next" instead.
    const buttons = Array.from(document.body.querySelectorAll("button"));
    const nextButton = buttons.find((btn) => btn.textContent?.trim() === "Next");
    const startChattingButton = buttons.find((btn) => btn.textContent?.trim() === "Start chatting");
    expect(startChattingButton).toBeUndefined();
    expect(nextButton).toBeDefined();

    // Fill agent name so Next is enabled, click Next, and verify the wizard advances to Step 4.
    const nameInput = document.body.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(nameInput).not.toBeNull();
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      valueSetter?.call(nameInput, "Nova");
      nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushQueries();

    const enabledNext = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Next",
    );
    expect(enabledNext?.disabled).toBe(false);
    await act(async () => {
      enabledNext?.click();
    });
    await flushQueries();

    expect(document.body.textContent).toContain("Connect a model");
    expect(document.body.querySelector('[aria-label="Model source"]')).not.toBeNull();
  });
});
