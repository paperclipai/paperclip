// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import { OnboardingWizard } from "./OnboardingWizard";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  authGetSession: vi.fn(),
  cloudInferenceGetStatus: vi.fn(),
  cloudInferenceTrackTelemetry: vi.fn(),
  agentsList: vi.fn(),
  agentsCreate: vi.fn(),
  agentsGet: vi.fn(),
  agentsUpdate: vi.fn(),
  agentsHire: vi.fn(),
  getAdapterAuthSignal: vi.fn(),
  getClaudeOAuthTokenStatus: vi.fn(),
  getActiveClaudeSetupTokenLoginSession: vi.fn(),
  startClaudeSetupTokenLogin: vi.fn(),
  getClaudeSetupTokenLoginStatus: vi.fn(),
  getClaudeSetupTokenLoginPrompt: vi.fn(),
  submitClaudeSetupTokenBrowserCode: vi.fn(),
  completeClaudeSetupTokenLogin: vi.fn(),
  cancelClaudeSetupTokenLogin: vi.fn(),
  environmentsList: vi.fn(),
  environmentsCapabilities: vi.fn(),
  adaptersList: vi.fn(),
  instanceSettingsGet: vi.fn(),
  instanceSettingsGetExperimental: vi.fn(),
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () => mocks.authGetSession(),
  },
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    getStatus: (...args: unknown[]) => mocks.cloudInferenceGetStatus(...args),
    trackTelemetry: (...args: unknown[]) => mocks.cloudInferenceTrackTelemetry(...args),
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mocks.agentsList(...args),
    create: (...args: unknown[]) => mocks.agentsCreate(...args),
    get: (...args: unknown[]) => mocks.agentsGet(...args),
    update: (...args: unknown[]) => mocks.agentsUpdate(...args),
    hire: (...args: unknown[]) => mocks.agentsHire(...args),
    getAdapterAuthSignal: (...args: unknown[]) => mocks.getAdapterAuthSignal(...args),
    getClaudeOAuthTokenStatus: (...args: unknown[]) => mocks.getClaudeOAuthTokenStatus(...args),
    getActiveClaudeSetupTokenLoginSession: (...args: unknown[]) =>
      mocks.getActiveClaudeSetupTokenLoginSession(...args),
    startClaudeSetupTokenLogin: (...args: unknown[]) => mocks.startClaudeSetupTokenLogin(...args),
    getClaudeSetupTokenLoginStatus: (...args: unknown[]) =>
      mocks.getClaudeSetupTokenLoginStatus(...args),
    getClaudeSetupTokenLoginPrompt: (...args: unknown[]) =>
      mocks.getClaudeSetupTokenLoginPrompt(...args),
    submitClaudeSetupTokenBrowserCode: (...args: unknown[]) =>
      mocks.submitClaudeSetupTokenBrowserCode(...args),
    completeClaudeSetupTokenLogin: (...args: unknown[]) =>
      mocks.completeClaudeSetupTokenLogin(...args),
    cancelClaudeSetupTokenLogin: (...args: unknown[]) => mocks.cancelClaudeSetupTokenLogin(...args),
  },
}));

vi.mock("../api/environments", () => ({
  environmentsApi: {
    list: (...args: unknown[]) => mocks.environmentsList(...args),
    capabilities: (...args: unknown[]) => mocks.environmentsCapabilities(...args),
  },
}));

vi.mock("../api/adapters", () => ({
  adaptersApi: {
    list: (...args: unknown[]) => mocks.adaptersList(...args),
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: () => mocks.instanceSettingsGet(),
    getExperimental: () => mocks.instanceSettingsGetExperimental(),
  },
}));

vi.mock("../api/companies-query", () => ({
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
  useAdapterCapabilities: () => (type: string) =>
    type === "claude_local"
      ? {
          supportsInstructionsBundle: true,
          supportsSkills: true,
          supportsLocalAgentJwt: true,
          requiresMaterializedRuntimeSkills: false,
          supportsAcp: true,
          login: { panelMode: "submitted_browser_code", timeoutPolicy: "fixed" },
        }
      : {},
}));

vi.mock("../hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ stackId: "stack-1" }),
}));

vi.mock("./onboarding/OnboardingCharacter", () => ({
  OnboardingCharacter: () => <div data-testid="onboarding-character" />,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mocks.cloudInferenceTrackTelemetry.mockResolvedValue(undefined);
  mocks.authGetSession.mockResolvedValue({
    session: { id: "s1", userId: "u1" },
    user: { id: "u1", email: "founder@example.com", name: "Founder" },
    onboardingVariant: "baseline",
  });
  mocks.cloudInferenceGetStatus.mockResolvedValue({
    enabled: false,
    onboardingVariant: "baseline",
    status: "disabled",
  });
  mocks.agentsList.mockResolvedValue([]);
  const draftAgent = {
    id: "draft-1",
    companyId: "company-1",
    name: "Ada",
    role: "general",
    status: "paused",
    pauseReason: "setup",
    adapterType: "process",
    adapterConfig: {},
    metadata: { setupAdapterPending: true },
  };
  mocks.agentsCreate.mockResolvedValue(draftAgent);
  mocks.agentsGet.mockResolvedValue(draftAgent);
  mocks.agentsUpdate.mockResolvedValue(draftAgent);
  mocks.instanceSettingsGet.mockResolvedValue({
    defaultEnvironmentId: "env-sandbox",
    general: {},
    experimental: {},
  });
  mocks.instanceSettingsGetExperimental.mockResolvedValue({
    enableManagedSandboxOnly: true,
  });
  mocks.environmentsList.mockResolvedValue([
    {
      id: "env-sandbox",
      companyId: "company-1",
      name: "Cloud sandbox",
      driver: "sandbox",
      status: "active",
      config: { provider: "daytona" },
      envVars: {},
      metadata: {},
    },
  ]);
  mocks.environmentsCapabilities.mockResolvedValue({
    sandboxProviders: {
      daytona: { supportsLoginPty: true },
    },
    loginPtyDrivers: {},
    pluginLoginTargets: [],
  });
  mocks.adaptersList.mockResolvedValue([
    {
      type: "claude_local",
      label: "Claude",
      source: "builtin",
      modelsCount: 0,
      loaded: true,
      disabled: false,
      defaultRunner: "paperclip",
      supportedRunners: ["paperclip", "legacy"],
      capabilities: {},
    },
  ]);
  mocks.getAdapterAuthSignal.mockResolvedValue({ status: "absent" });
  mocks.getClaudeOAuthTokenStatus.mockRejectedValue(new ApiError("not found", 404, null));
  mocks.getActiveClaudeSetupTokenLoginSession.mockRejectedValue(
    new ApiError("not found", 404, null),
  );
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  mocks.startClaudeSetupTokenLogin.mockResolvedValue({
    sessionId: "claude-session-1",
    status: "awaiting_code",
    expiresAt,
  });
  mocks.getClaudeSetupTokenLoginStatus.mockResolvedValue({
    sessionId: "claude-session-1",
    status: "awaiting_code",
    expiresAt,
  });
  mocks.getClaudeSetupTokenLoginPrompt.mockResolvedValue({
    authorizationUrl: "https://claude.ai/oauth/authorize?state=test-state",
    transportAdvisory: false,
  });
  mocks.cancelClaudeSetupTokenLogin.mockResolvedValue({ status: "cancelled" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input instanceof Request ? input.url : input), "http://localhost")
        .pathname;
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (path === "/api/health") {
        return json({ status: "ok", deploymentMode: "authenticated", localAiLoginSupported: false });
      }
      if (path === "/api/onboarding/telemetry") return json({});
      if (path.endsWith("/ai-connections")) {
        return json({ currentUserId: "u1", canManageConnections: true, connections: [] });
      }
      if (/\/(secrets|user-secrets)$/.test(path)) return json([]);
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

describe("OnboardingWizard active login survives background refetches", () => {
  it("does not cancel an in-flight Claude setup-token session or rewrite the draft agent when environment or adapter queries refetch", async () => {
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
    await flush(10);

    const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Ada");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => nameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await flush(10);

    const claudeTile = [
      ...document.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Model source"] [role="radio"]'),
    ].find((tile) => tile.textContent?.includes("Claude"))!;
    act(() => claudeTile.click());
    await flush(16);

    expect(mocks.startClaudeSetupTokenLogin).toHaveBeenCalledTimes(1);

    const signInLink = [...document.querySelectorAll<HTMLAnchorElement>("a")].find(
      (link) => link.textContent?.trim() === "Sign in",
    );
    expect(signInLink).toBeDefined();
    act(() => signInLink!.click());
    await flush(6);

    expect(document.body.textContent).toContain("Waiting for code…");
    const patchCallsBeforeRefetch = mocks.agentsUpdate.mock.calls.length;

    // Simulate returning to the Paperclip tab: LiveUpdatesProvider invalidates
    // environments.list and adapters.availability so they enter isFetching=true.
    let resolveEnvs!: (value: unknown) => void;
    let resolveAdapters!: (value: unknown) => void;
    mocks.environmentsList.mockImplementationOnce(
      () => new Promise((resolve) => { resolveEnvs = resolve; }),
    );
    mocks.adaptersList.mockImplementationOnce(
      () => new Promise((resolve) => { resolveAdapters = resolve; }),
    );

    await act(async () => {
      void client.invalidateQueries({ queryKey: queryKeys.environments.list("company-1") });
      void client.invalidateQueries({
        queryKey: queryKeys.adapters.availability("company-1", "env-sandbox"),
      });
    });
    await flush(6);

    // While both background refetches are in flight, the active Claude login
    // must NOT be cancelled and must remain in "Waiting for code…" rather than
    // flipping to "Retry sign in".
    expect(mocks.cancelClaudeSetupTokenLogin).not.toHaveBeenCalled();
    expect(mocks.agentsUpdate).toHaveBeenCalledTimes(patchCallsBeforeRefetch);
    expect(document.body.textContent).toContain("Waiting for code…");
    expect(document.body.textContent).not.toContain("Retry sign in");

    await act(async () => {
      resolveEnvs([
        {
          id: "env-sandbox",
          companyId: "company-1",
          name: "Cloud sandbox",
          driver: "sandbox",
          status: "active",
          config: { provider: "daytona" },
          envVars: {},
          metadata: {},
        },
      ]);
      resolveAdapters([
        {
          type: "claude_local",
          label: "Claude",
          source: "builtin",
          modelsCount: 0,
          loaded: true,
          disabled: false,
          defaultRunner: "paperclip",
          supportedRunners: ["paperclip", "legacy"],
          capabilities: {},
        },
      ]);
    });
    await flush(6);

    expect(mocks.cancelClaudeSetupTokenLogin).not.toHaveBeenCalled();
    expect(mocks.agentsUpdate).toHaveBeenCalledTimes(patchCallsBeforeRefetch);
    expect(document.body.textContent).toContain("Waiting for code…");
    expect(document.body.textContent).not.toContain("Retry sign in");
  });
});
