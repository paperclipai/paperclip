// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import { AiConnectionUsagePanel } from "./AiConnectionUsagePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probeUsageMock = vi.fn();

vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    probeUsage: (...args: unknown[]) => probeUsageMock(...args),
  },
}));

const roots: Root[] = [];

afterEach(() => {
  probeUsageMock.mockReset();
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  document.body.innerHTML = "";
});

function render(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  act(() => {
    root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  });
  return container;
}

const baseBoundlessAccount: AiManagedConnectionSummary = {
  id: "conn-boundless",
  grantId: "grant-boundless",
  companyId: "company-1",
  provider: "openai",
  method: "api_key",
  routing: {
    kind: "boundless",
    protocol: "chat",
    auth: "bearer",
    region: "us",
    models: [],
  },
  name: "Company Boundless",
  ownership: "shared",
  isDefault: false,
  status: "connected",
  usageProbeSupported: true,
};

describe("AiConnectionUsagePanel", () => {
  it("enables Check usage for Boundless API-key connections and renders credits", async () => {
    probeUsageMock.mockResolvedValue({
      connectionId: "conn-boundless",
      grantId: "grant-boundless",
      provider: "openai",
      method: "api_key",
      checkedAt: "2026-12-19T06:00:00.000Z",
      status: "ok",
      source: "boundless_credits",
      planType: "Builder",
      limits: [
        {
          id: "team_credits",
          label: "Team credits",
          scope: null,
          windowDurationSeconds: null,
          usedPercent: 81.5,
          remainingPercent: 18.5,
          used: 81.5,
          limit: 100,
          remaining: 18.5,
          unit: "USD",
          resetsAt: null,
          resetInterval: null,
          limitReached: false,
          allowed: null,
        },
      ],
      overage: {
        enabled: null,
        available: true,
        unlimited: null,
        used: null,
        limit: null,
        remaining: null,
        balance: 18.5,
        unit: "USD",
      },
    });

    const container = render(<AiConnectionUsagePanel account={baseBoundlessAccount} />);
    const button = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Check usage"),
    );
    expect(button).toBeTruthy();
    expect(container.textContent).not.toContain("Unavailable for this sign-in method.");

    act(() => {
      button!.click();
    });

    await vi.waitFor(() => {
      expect(probeUsageMock).toHaveBeenCalledWith("company-1", "conn-boundless", "grant-boundless");
      expect(container.textContent).toContain("Team credits");
      expect(container.textContent).toContain("Builder");
    });
  });

  it("keeps plain OpenAI API-key connections marked unavailable", () => {
    const plainOpenAi: AiManagedConnectionSummary = {
      ...baseBoundlessAccount,
      routing: undefined,
      usageProbeSupported: false,
    };
    const container = render(<AiConnectionUsagePanel account={plainOpenAi} />);
    expect(container.textContent).toContain("Unavailable for this sign-in method.");
    expect(container.querySelector("button")).toBeNull();
  });
});
