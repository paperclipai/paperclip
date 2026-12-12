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
const mockAgentsUpdate = vi.fn();
const mockAgentsHire = vi.fn();
const mockTestEnvironment = vi.fn();
const mockGetExperimental = vi.fn();
const mockLocalLoginConnect = vi.fn();
let disabledAdapterTypes = new Set<string>();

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

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockAgentsList(...args),
    create: (...args: unknown[]) => mockAgentsCreate(...args),
    get: vi.fn(),
    hire: (...args: unknown[]) => mockAgentsHire(...args),
    update: (...args: unknown[]) => mockAgentsUpdate(...args),
    testEnvironment: (...args: unknown[]) => mockTestEnvironment(...args),
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: vi.fn().mockResolvedValue({ defaultEnvironmentId: null, general: {}, experimental: {} }),
    getExperimental: () => mockGetExperimental(),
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
  useDisabledAdaptersSync: () => disabledAdapterTypes,
  useAdapterRegistryLoaded: () => true,
}));

vi.mock("../adapters/use-adapter-capabilities", () => ({
  useAdapterCapabilities: () => () => ({}),
}));

vi.mock("../hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ stackId: "stack-1" }),
}));

vi.mock("./ai-connections/useLocalAiLogin", () => ({
  useLocalAiLogin: (_companyId: string | null, intent: { provider: string }) => {
    return {
      isolated: true, sessionId: undefined, command: undefined, authorizationUrl: null, code: null,
      accountLabel: "grok@example.com", status: intent.provider === "xai" ? "ready" : null,
      preparing: false, error: null, cancel: () => {}, retry: () => {}, submitCode: async () => {},
      connect: (...args: unknown[]) => mockLocalLoginConnect(...args),
    };
  },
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
  mockAgentsHire.mockResolvedValue({ agent: { id: "agent-1", companyId: "company-1", name: "Ada" }, approval: null });
  mockAuthGetSession.mockResolvedValue({
    session: { id: "s1", userId: "u1" },
    user: { id: "u1", email: "founder@example.com", name: "Founder" },
    onboardingVariant: "baseline",
  });
  mockCloudInferenceGetStatus.mockResolvedValue({ enabled: false, onboardingVariant: "baseline", status: "disabled" });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input instanceof Request ? input.url : input), "http://localhost").pathname;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/api/health") {
      return json({ status: "ok", deploymentMode: "local_trusted", localAiLoginSupported: true,
        onboardingModels: { grok_local: ["grok-first", "grok-second"] } });
    }
    if (path === "/api/adapters") return json(["claude_local", "codex_local", "grok_local"].map((type) => ({
      type, label: type, source: "builtin", modelsCount: 0, loaded: true, disabled: false, capabilities: {},
      ...(type === "codex_local" ? { defaultRunner: "legacy", supportedRunners: ["legacy"] } : {}),
    })));
    if (path.endsWith("/environments")) {
      return json([{ id: "env-local", companyId: "company-1", name: "Local", driver: "local", status: "active", config: {}, envVars: {}, metadata: {} }]);
    }
    if (path.endsWith("/ai-connections")) return json({ currentUserId: "u1", canManageConnections: true, connections: [] });
    if (/\/(secrets|user-secrets)$/.test(path)) return json([]);
    if (path === "/api/onboarding/telemetry") return json({});
    return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
  }));
  mockTestEnvironment.mockImplementation(async (_companyId: string, adapterType: string, body: { adapterConfig: { model?: string } }) => ({
    adapterType,
    status: body.adapterConfig.model === "grok-first" ? "fail" : "pass",
    checks: body.adapterConfig.model === "grok-first"
      ? [{ code: "grok_hello_probe_model_unavailable", level: "error", message: "refused" }]
      : [{ code: "grok_hello_probe_passed", level: "info", message: "ok" }],
    testedAt: new Date().toISOString(),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  disabledAdapterTypes = new Set<string>();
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

async function reachModelSourceStep() {
  mountWizard();
  await flushQueries(10);
  const nameInput = document.querySelector<HTMLInputElement>("#onboarding-agent-name")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Ada");
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => nameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await flushQueries(10);
}

function sourceTiles() {
  return [...document.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Model source"] [role="radio"]')];
}

describe("OnboardingWizard model sources", () => {
  it("lets keyboard users move focus without committing a source until activation", async () => {
    await reachModelSourceStep();

    const [claude, codex] = sourceTiles();
    act(() => claude!.focus());
    await act(async () => {
      claude!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });

    expect(document.activeElement).toBe(codex);
    expect(sourceTiles()).toHaveLength(3);
    expect(codex!.getAttribute("aria-checked")).toBe("false");
    expect(codex!.tabIndex).toBe(0);

    act(() => codex!.click());
    await vi.waitFor(
      () => expect(sourceTiles()).toHaveLength(1),
      { timeout: 2_000, interval: 20 },
    );
    expect(sourceTiles()).toHaveLength(1);
    expect(sourceTiles()[0]!.textContent).toContain("OpenAI");
  });

  it("labels API-only Advanced options correctly before one is selected", async () => {
    await reachModelSourceStep();

    const advancedTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((tab) => tab.textContent === "Advanced");
    expect(advancedTab).toBeTruthy();
    act(() => advancedTab!.click());

    await vi.waitFor(() => {
      const labels = sourceTiles().map((tile) => tile.textContent);
      expect(labels).toEqual(expect.arrayContaining([
        expect.stringContaining("GeminiAPI key"),
        expect.stringContaining("OpenCodeAPI key"),
        expect.stringContaining("CursorAPI key"),
      ]));
      expect(labels.some((label) => label?.includes("Grok"))).toBe(false);
    }, { timeout: 2_000, interval: 20 });
  });

  it("offers Grok as a model source next to Claude and Codex", async () => {
    await reachModelSourceStep();

    expect(sourceTiles().map((tile) => tile.textContent)).toEqual([
      "ClaudeSubscription",
      "OpenAISubscription",
      "GrokSubscription",
    ]);
  });

  it("omits the Grok tile when the instance disables grok_local", async () => {
    disabledAdapterTypes = new Set(["grok_local"]);
    await reachModelSourceStep();

    expect(sourceTiles().map((tile) => tile.textContent)).toEqual(["ClaudeSubscription", "OpenAISubscription"]);
  });

  it("connects a Grok subscription automatically and falls back to the next preferred model", async () => {
    await reachModelSourceStep();

    const grok = sourceTiles().find((tile) => tile.textContent?.includes("Grok"))!;
    act(() => grok.click());
    await flushQueries(40);

    expect(mockTestEnvironment.mock.calls.map(([, adapterType, body]) => [adapterType, body.adapterConfig.model])).toEqual([
      ["grok_local", "grok-first"],
      ["grok_local", "grok-second"],
    ]);
    expect(mockLocalLoginConnect).not.toHaveBeenCalled();
    expect(mockAgentsHire).toHaveBeenCalledTimes(1);
    expect(mockAgentsHire).toHaveBeenCalledWith("company-1", expect.objectContaining({
      adapterType: "grok_local",
      adapterConfig: expect.objectContaining({ model: "grok-second" }),
    }));
  });
});
