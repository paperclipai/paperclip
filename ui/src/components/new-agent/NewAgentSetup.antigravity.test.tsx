// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { ANTIGRAVITY_API_KEY_DEFAULT_MODEL, antigravityApiKeyModels } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { aiConnectionsApi } from "@/api/ai-connections";
import { queryKeys } from "@/lib/queryKeys";
import { TooltipProvider } from "@/components/ui/tooltip";
import { NewAgentSetup } from "./NewAgentSetup";

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("@/hooks/useCloudHarnessPolicy", () => ({
  useCloudHarnessPolicy: () => ({
    isCloudRunnerProviderAllowed: () => true,
    isCloudHarnessAllowed: () => true,
  }),
}));
vi.mock("../AgentCharacter", () => ({ AgentCharacter: () => null }));

const mocks = vi.hoisted(() => ({
  updateAgent: vi.fn(),
  adapterModels: vi.fn(),
  testAgentSetup: vi.fn(),
  createAiConnection: vi.fn(),
  savedKeys: {
    options: [] as Array<Record<string, unknown>>,
    subscriptions: [] as Array<Record<string, unknown>>,
  },
}));

vi.mock("@/api/health", () => ({
  healthApi: { get: vi.fn().mockResolvedValue({ deploymentMode: "authenticated", hostedGoogleAiLoginSupported: true }) },
}));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    startLocalLogin: vi.fn(),
    checkLocalLogin: vi.fn(),
    submitLocalLoginCode: vi.fn(),
    cancelLocalLogin: vi.fn(),
    connectLocal: vi.fn(),
    list: vi.fn().mockResolvedValue({ currentUserId: "u1", canManageConnections: true, connections: [] }),
    create: mocks.createAiConnection,
    loginResult: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    get: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: mocks.updateAgent,
    hire: vi.fn(),
    adapterModels: mocks.adapterModels,
    getAdapterAuthSignal: vi.fn().mockResolvedValue({ status: "absent" }),
  },
}));
vi.mock("@/lib/test-agent-setup", () => ({
  testAgentSetup: mocks.testAgentSetup,
}));
vi.mock("../onboarding/SavedProviderKeySelect", () => ({
  SavedProviderKeySelect: () => null,
  useSavedProviderKeys: () => ({
    options: mocks.savedKeys.options,
    subscriptions: mocks.savedKeys.subscriptions,
    loading: false,
    error: false,
    storedLogin: { data: undefined, isPending: false, isError: false, isFetching: false },
  }),
}));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.savedKeys.options = [];
  mocks.savedKeys.subscriptions = [];
  mocks.createAiConnection.mockResolvedValue({ connectionId: "conn-1", grantId: "grant-1" });
  mocks.adapterModels.mockResolvedValue(antigravityApiKeyModels());
  mocks.updateAgent.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
    id,
    companyId: "company-1",
    name: "Antigravity Agent",
    status: "paused",
    pauseReason: "setup",
    lifecycleState: "ready",
    adapterType: patch.adapterType ?? "paperclip_runner",
    adapterConfig: patch.adapterConfig ?? { provider: "acpx", acpxAgent: "antigravity" },
    runtimeConfig: patch.runtimeConfig ?? {},
    defaultEnvironmentId: patch.defaultEnvironmentId ?? null,
    metadata: {},
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const ANTIGRAVITY_SETUP_PATH = "/agents/new?name=Antigravity+Agent&adapterType=paperclip_runner&runnerProvider=antigravity";

function renderAntigravitySetup(draftOverrides: Record<string, unknown> = {}, path = `${ANTIGRAVITY_SETUP_PATH}&setupAgentId=draft-ag`) {
  const company = "company-1";
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const adapters = [{ type: "paperclip_runner", loaded: true, disabled: false }];
  queryClient.setQueryData(queryKeys.health, { deploymentMode: "authenticated", hostedGoogleAiLoginSupported: true });
  queryClient.setQueryData(queryKeys.adapters.all, adapters);
  queryClient.setQueryData(queryKeys.adapters.availability(company, "sandbox-1"), adapters);
  const draft = {
    id: "draft-ag",
    companyId: company,
    name: "Antigravity Agent",
    status: "paused",
    pauseReason: "setup",
    lifecycleState: "ready",
    adapterType: "paperclip_runner",
    adapterConfig: { provider: "acpx", acpxAgent: "antigravity" },
    runtimeConfig: {},
    defaultEnvironmentId: null,
    metadata: {},
    ...draftOverrides,
  };
  queryClient.setQueryData(queryKeys.agents.detail("draft-ag"), draft);
  queryClient.setQueryData(queryKeys.agents.list(company), []);
  queryClient.setQueryData(queryKeys.instance.settings, { defaultEnvironmentId: "sandbox-1" });
  queryClient.setQueryData(queryKeys.instance.generalSettings, {});
  queryClient.setQueryData(queryKeys.instance.experimentalSettings, {});
  queryClient.setQueryData(queryKeys.environments.list(company), [
    { id: "sandbox-1", name: "Paperclip Sandbox", driver: "sandbox", status: "active", metadata: { managedByPaperclip: true }, config: {} },
  ]);
  queryClient.setQueryData(queryKeys.environments.capabilities(company), { pluginLoginTargets: {}, loginPtyDrivers: {} });
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[path]}>
            <NewAgentSetup />
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return { queryClient, draft };
}

describe("NewAgentSetup Google Antigravity API key flow", () => {
  it("defaults model to ANTIGRAVITY_API_KEY_DEFAULT_MODEL, shows full model family in searchable picker, and auto-expands warn details", async () => {
    mocks.testAgentSetup.mockResolvedValue({
      adapterType: "paperclip_runner",
      status: "warn",
      testedAt: "2026-12-08T19:30:00.000Z",
      checks: [
        {
          code: "antigravity_remote_runtime_ready",
          level: "warn",
          message: "This cloud environment has the verified Google Antigravity runtime. Google checks the API key and the selected model when the agent first runs.",
        },
      ],
    });

    renderAntigravitySetup();

    const apiTile = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("role") === "radio" && btn.textContent?.includes("API key"),
    )!;
    flushSync(() => apiTile.click());

    const input = host.querySelector<HTMLInputElement>('input[placeholder="Enter API key here"]')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "AIza-test-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const connectBtn = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent === "Connect")!;
    flushSync(() => connectBtn.click());

    await vi.waitFor(() => expect(agentsApi.update).toHaveBeenCalled());
    expect(aiConnectionsApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ provider: "google", method: "api_key", apiKey: "AIza-test-key" }),
    );
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      "draft-ag",
      expect.objectContaining({
        adapterType: "paperclip_runner",
        adapterConfig: expect.objectContaining({
          provider: "acpx",
          acpxAgent: "antigravity",
          model: ANTIGRAVITY_API_KEY_DEFAULT_MODEL,
        }),
        runtimeConfig: expect.objectContaining({
          aiConnection: { provider: "google", method: "api_key", mode: "responsible_user" },
        }),
      }),
      "company-1",
    );

    // Step 2 should use the searchable model trigger showing the full family name, never claude-opus-5-5 or bare "Low".
    await vi.waitFor(() => {
      const trigger = host.querySelector('button[aria-label="Model"]');
      expect(trigger).not.toBeNull();
      expect(trigger!.textContent).toContain("Gemini 3.1 Pro (Low)");
      expect(trigger!.textContent).not.toContain("claude-opus");
    });

    // Run test and confirm warn details are visible immediately without manual expansion.
    const runTestBtn = host.querySelector<HTMLButtonElement>('section[aria-label="Runtime test"] button')!;
    flushSync(() => runTestBtn.click());

    await vi.waitFor(() => {
      const details = host.querySelector('section[aria-label="Runtime test"] details') as HTMLDetailsElement | null;
      expect(details?.open).toBe(true);
      expect(details?.textContent).toContain("verified Google Antigravity runtime");
    });
  });

  it("allows Save & exit on Step 1 before a model is chosen without throwing", async () => {
    renderAntigravitySetup();

    const backBtn = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Back")!;
    flushSync(() => backBtn.click());

    await vi.waitFor(() => expect(agentsApi.update).toHaveBeenCalled());
    const patch = mocks.updateAgent.mock.calls[0]?.[1] as { adapterConfig: Record<string, unknown> };
    expect(patch.adapterConfig).toMatchObject({ provider: "acpx", acpxAgent: "antigravity" });
    expect(patch.adapterConfig).not.toHaveProperty("model");
    expect(host.textContent).not.toContain("antigravity requires an explicit provider model");
  });

  it("allows connecting a saved Google subscription on Step 1 without throwing or inventing a model", async () => {
    mocks.savedKeys.subscriptions = [
      {
        id: "sub-1",
        label: "Google subscription",
        aiConnection: { provider: "google", method: "subscription", mode: "responsible_user" },
      },
    ];
    mocks.adapterModels.mockResolvedValue([
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (Extra high)" },
    ]);

    renderAntigravitySetup();

    const useSubBtn = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent === "Use saved subscription")!;
    flushSync(() => useSubBtn.click());

    await vi.waitFor(() => expect(agentsApi.update).toHaveBeenCalled());
    const patch = mocks.updateAgent.mock.calls[0]?.[1] as { adapterConfig: Record<string, unknown> };
    expect(patch.adapterConfig).toMatchObject({ provider: "acpx", acpxAgent: "antigravity" });
    expect(patch.adapterConfig).not.toHaveProperty("model");

    await vi.waitFor(() => {
      const trigger = host.querySelector('button[aria-label="Model"]');
      expect(trigger).not.toBeNull();
      expect(trigger!.textContent).toContain("Select model (required)");
    });
  });

  it("defaults model to ANTIGRAVITY_API_KEY_DEFAULT_MODEL when hydrating a returning API-key draft with no model", async () => {
    renderAntigravitySetup({
      adapterConfig: { provider: "acpx", acpxAgent: "antigravity" },
      runtimeConfig: { aiConnection: { provider: "google", method: "api_key", mode: "responsible_user" } },
    });

    await vi.waitFor(() => {
      const trigger = host.querySelector('button[aria-label="Model"]');
      expect(trigger).not.toBeNull();
      expect(trigger!.textContent).toContain("Gemini 3.1 Pro (Low)");
    });
  });

  it("replaces a stale Claude default model on an older Antigravity draft with ANTIGRAVITY_API_KEY_DEFAULT_MODEL when connecting via API key", async () => {
    renderAntigravitySetup({
      adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "claude-opus-5-5" },
      runtimeConfig: {},
    });

    const apiTile = Array.from(host.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("role") === "radio" && btn.textContent?.includes("API key"),
    )!;
    flushSync(() => apiTile.click());

    const input = host.querySelector<HTMLInputElement>('input[placeholder="Enter API key here"]')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "AIza-stale-draft-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const connectBtn = Array.from(host.querySelectorAll("button")).find((btn) => btn.textContent === "Connect")!;
    flushSync(() => connectBtn.click());

    await vi.waitFor(() => expect(agentsApi.update).toHaveBeenCalled());
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      "draft-ag",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          provider: "acpx",
          acpxAgent: "antigravity",
          model: ANTIGRAVITY_API_KEY_DEFAULT_MODEL,
        }),
      }),
      "company-1",
    );

    await vi.waitFor(() => {
      const trigger = host.querySelector('button[aria-label="Model"]');
      expect(trigger).not.toBeNull();
      expect(trigger!.textContent).toContain("Gemini 3.1 Pro (Low)");
      expect(trigger!.textContent).not.toContain("claude-opus");
    });
  });
});

describe("NewAgentSetup on a plain HTTP origin", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("opens and creates its setup identity without crypto.randomUUID", async () => {
    // Browsers expose crypto.randomUUID only in a secure context (HTTPS or localhost).
    const getRandomValues = vi.fn(crypto.getRandomValues.bind(crypto));
    vi.stubGlobal("crypto", { getRandomValues });
    vi.mocked(agentsApi.create).mockImplementation(async (companyId, input) =>
      ({ ...input, id: input.setupId, companyId, status: "paused", pauseReason: "setup", metadata: {} }) as never);

    renderAntigravitySetup({}, ANTIGRAVITY_SETUP_PATH);

    await vi.waitFor(() => expect(agentsApi.create).toHaveBeenCalledTimes(1));
    expect(agentsApi.create).toHaveBeenCalledWith("company-1", expect.objectContaining({
      name: "Antigravity Agent",
      setupId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    }));
    expect(getRandomValues).toHaveBeenCalled();
  });
});
