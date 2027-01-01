// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthStatus } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";
import { CompanyConnections } from "./CompanyConnections";
import { resolveCostsMainTab } from "./Costs";

const fastResponseSettingsMock = vi.hoisted(() => vi.fn());
const experimentalSettingsMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/fast-responses", () => ({
  fastResponsesApi: {
    settings: (companyId: string) => fastResponseSettingsMock(companyId),
    update: vi.fn(),
    models: vi.fn(),
    test: vi.fn(),
    history: vi.fn(),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: () => experimentalSettingsMock(),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/components/decision-models/DecisionModelSettings", () => ({
  DecisionModelSettingsSection: () => <div data-testid="decision-model-settings" />,
}));

vi.mock("@/components/prompt-injection-prevention/PromptInjectionPreventionSettings", () => ({
  PromptInjectionPreventionSettingsSection: () => (
    <div data-testid="prompt-injection-settings" />
  ),
}));

vi.mock("@/components/fast-responses/FastResponseSettings", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("@/components/fast-responses/FastResponseSettings")
  >();
  return {
    ...original,
    FastResponseSettingsSection: (props: { companyId: string }) => {
      const rendered = original.FastResponseSettingsSection(props);
      return rendered ? <div data-testid="fast-response-settings">{rendered}</div> : null;
    },
  };
});

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

describe("CompanyConnections fast-response visibility", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.clearAllMocks();
    experimentalSettingsMock.mockResolvedValue({ enableFastResponses: true });
    fastResponseSettingsMock.mockResolvedValue({
      canManage: true,
      settings: {
        companyId: "company-1",
        enabled: false,
        connectionId: null,
        grantId: null,
        provider: null,
        model: null,
        allowSponsored: true,
      },
      choices: [],
    });
  });

  afterEach(() => {
    container.remove();
  });

  async function renderWithHealth(health: HealthStatus) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.health, health);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CompanyConnections />
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();
    return {
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
      },
    };
  }

  it("hides fast-response settings and skips API calls when company.connections.fastResponses is in hiddenSettings", async () => {
    const { unmount } = await renderWithHealth({
      status: "ok",
      hiddenSettings: ["company.connections.fastResponses"],
    });
    try {
      expect(container.querySelector('[data-testid="decision-model-settings"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="fast-response-settings"]')).toBeNull();
      expect(container.textContent).not.toContain("Fast response");
      expect(container.textContent).not.toContain("Could not load fast response settings");
      expect(fastResponseSettingsMock).not.toHaveBeenCalled();
    } finally {
      await unmount();
    }
  });

  it("does not hide fast-response settings from cloud metadata alone when company.connections.fastResponses is not hidden", async () => {
    const { unmount } = await renderWithHealth({
      status: "ok",
      cloud: {
        managed: true,
        managedBy: "paperclip-cloud",
        stackSlug: "acme",
        cloudBaseUrl: "https://cloud.paperclip.ing",
      },
    });
    try {
      expect(container.querySelector('[data-testid="fast-response-settings"]')).not.toBeNull();
      expect(container.textContent).toContain("Fast response");
      expect(fastResponseSettingsMock).toHaveBeenCalledWith("company-1");
    } finally {
      await unmount();
    }
  });

  it("shows fast-response settings on self-hosted instances when enableFastResponses is enabled", async () => {
    const { unmount } = await renderWithHealth({
      status: "ok",
    });
    try {
      expect(container.querySelector('[data-testid="fast-response-settings"]')).not.toBeNull();
      expect(container.textContent).toContain("Fast response");
      expect(fastResponseSettingsMock).toHaveBeenCalledWith("company-1");
    } finally {
      await unmount();
    }
  });

  it("hides fast-response settings when API reports managedByCloud even without health cloud metadata", async () => {
    fastResponseSettingsMock.mockResolvedValue({
      canManage: false,
      managedByCloud: true,
      settings: null,
      choices: [],
    });
    const { unmount } = await renderWithHealth({
      status: "ok",
    });
    try {
      expect(container.querySelector('[data-testid="fast-response-settings"]')).toBeNull();
      expect(container.textContent).not.toContain("Fast response");
    } finally {
      await unmount();
    }
  });
});

describe("Costs fast-response tab visibility", () => {
  it("falls back to overview when fast-responses tab is hidden via cloud management or hiddenSettings", () => {
    expect(
      resolveCostsMainTab({
        tab: "fast-responses",
        initialTab: "overview",
        lockTab: false,
        hideFastResponsesTab: true,
      }),
    ).toBe("overview");
    expect(
      resolveCostsMainTab({
        tab: null,
        initialTab: "fast-responses",
        lockTab: false,
        hideFastResponsesTab: true,
      }),
    ).toBe("overview");
    expect(
      resolveCostsMainTab({
        tab: "decisions",
        initialTab: "overview",
        lockTab: false,
        hideFastResponsesTab: true,
      }),
    ).toBe("decisions");
  });

  it("allows fast-responses tab on self-hosted instances when not hidden", () => {
    expect(
      resolveCostsMainTab({
        tab: "fast-responses",
        initialTab: "overview",
        lockTab: false,
        hideFastResponsesTab: false,
      }),
    ).toBe("fast-responses");
  });
});
