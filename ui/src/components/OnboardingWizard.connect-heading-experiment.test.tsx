// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserAnalyticsConfig } from "@paperclipai/shared";
import {
  resetProductAnalyticsForTest,
  startProductAnalytics,
  type FeatureFlagValue,
  type ProductAnalyticsClient,
} from "../lib/analytics/product-analytics";
import {
  ONBOARDING_CONNECT_MODEL_HEADING_FLAG,
  OnboardingWizard,
} from "./OnboardingWizard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let initialStep = 4;

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () =>
      Promise.resolve({
        session: { id: "s1", userId: "u1" },
        user: { id: "u1", email: "founder@example.com", name: "Founder" },
        onboardingVariant: "baseline",
      }),
  },
}));

vi.mock("@/api/cloud-inference", () => ({
  cloudInferenceApi: {
    getStatus: () =>
      Promise.resolve({
        enabled: false,
        onboardingVariant: "baseline",
        provider: "openrouter",
        status: "disabled",
        gateReason: null,
        llmBlocked: false,
        heldIssueIds: [],
        heldIssues: [],
        limitUsdCents: 0,
        spentUsdCents: 0,
        remainingUsdCents: 0,
        defaultModel: "openrouter/openai/gpt-6-luna",
        canMigrate: true,
        trialAgentIds: [],
        trialAgents: [],
        blockedRun: null,
      }),
    trackTelemetry: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({
      id: "draft-1",
      companyId: "company-1",
      name: "Chief of Staff",
      status: "paused",
      pauseReason: "setup",
      adapterType: "process",
      adapterConfig: {},
      metadata: { setupAdapterPending: true },
    }),
    get: vi.fn(),
    hire: vi.fn(),
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: vi.fn().mockResolvedValue({ defaultEnvironmentId: null, general: {}, experimental: {} }),
    getExperimental: vi.fn().mockResolvedValue({ enableCloudTrialInference: false }),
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
    onboardingOptions: { initialStep, companyId: "company-1" },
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

vi.mock("../hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ stackId: "stack-1" }),
}));

vi.mock("./onboarding/OnboardingCharacter", () => ({
  OnboardingCharacter: () => <div data-testid="onboarding-character" />,
}));

const analyticsConfig: BrowserAnalyticsConfig = {
  token: "phc_test",
  apiHost: "/_ph",
  uiHost: "https://us.posthog.com",
  environment: "staging",
  stackId: "stack-1",
  replayEnabled: false,
};

function createFlagClient() {
  let flags: Record<string, FeatureFlagValue> = {};
  let callback: ((flagKeys: string[], variants: Record<string, FeatureFlagValue>) => void) | null = null;
  const getFeatureFlag = vi.fn((key: string, _options?: { send_event?: boolean }) => flags[key]);
  const client: ProductAnalyticsClient = {
    init: vi.fn(),
    register: vi.fn(),
    identify: vi.fn(),
    group: vi.fn(),
    reset: vi.fn(),
    getFeatureFlag,
    onFeatureFlags: vi.fn((cb) => {
      callback = cb;
      return () => {
        if (callback === cb) callback = null;
      };
    }),
  };
  return {
    client,
    getFeatureFlag,
    emitFlags(nextFlags: Record<string, FeatureFlagValue>) {
      flags = { ...nextFlags };
      callback?.(Object.keys(flags), { ...flags });
    },
  };
}

function exposureCalls(spy: ReturnType<typeof vi.fn>, key: string) {
  return spy.mock.calls.filter(([k, opts]) => k === key && opts?.send_event !== false);
}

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
  initialStep = 4;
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
  resetProductAnalyticsForTest();
});

describe("OnboardingWizard step 2 heading experiment", () => {
  it("shows 'Connect a model' by default and 'Give your Agent a Brain' when the PostHog test variant is active", async () => {
    const fake = createFlagClient();
    mountWizard();
    await flushQueries();

    expect(document.body.querySelector("h1")?.textContent).toBe("Connect a model");
    expect(document.body.querySelector('button[aria-label="Connect a model"]')).not.toBeNull();

    startProductAnalytics(analyticsConfig, {
      load: async () => fake.client,
      schedule: (start) => {
        start();
        return () => {};
      },
    });
    await flushQueries();

    act(() => {
      fake.emitFlags({ [ONBOARDING_CONNECT_MODEL_HEADING_FLAG]: "test" });
    });

    expect(document.body.querySelector("h1")?.textContent).toBe("Give your Agent a Brain");
    expect(document.body.querySelector('button[aria-label="Give your Agent a Brain"]')).not.toBeNull();
    expect(exposureCalls(fake.getFeatureFlag, ONBOARDING_CONNECT_MODEL_HEADING_FLAG)).toHaveLength(1);
  });

  it("does not emit exposure on step 1 and emits once the user reaches step 2", async () => {
    initialStep = 3;
    const fake = createFlagClient();
    startProductAnalytics(analyticsConfig, {
      load: async () => fake.client,
      schedule: (start) => {
        start();
        return () => {};
      },
    });
    await flushQueries();
    act(() => {
      fake.emitFlags({ [ONBOARDING_CONNECT_MODEL_HEADING_FLAG]: "test" });
    });

    mountWizard();
    await flushQueries();

    // Still on step 1 ("Create your first agent"): must NOT record exposure for step 2's heading test.
    expect(document.body.querySelector("h1")?.textContent).toBe("Create your first agent");
    expect(exposureCalls(fake.getFeatureFlag, ONBOARDING_CONNECT_MODEL_HEADING_FLAG)).toHaveLength(0);

    // Enter agent name and continue to step 2.
    const input = document.body.querySelector<HTMLInputElement>("#onboarding-agent-name");
    expect(input).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "Chief of Staff");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const nextButton = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Next" || btn.textContent?.trim() === "Continue",
    );
    expect(nextButton).not.toBeUndefined();
    act(() => {
      nextButton!.click();
    });
    await flushQueries();

    expect(document.body.querySelector("h1")?.textContent).toBe("Give your Agent a Brain");
    expect(exposureCalls(fake.getFeatureFlag, ONBOARDING_CONNECT_MODEL_HEADING_FLAG)).toHaveLength(1);
  });
});
