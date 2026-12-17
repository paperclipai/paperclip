// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SmokeLabDashboardCard } from "./SmokeLabDashboardCard";

const listRunsMock = vi.hoisted(() => vi.fn());
const mockUsePluginSlots = vi.hoisted(() => vi.fn());

vi.mock("@/api/smokeLab", () => ({
  smokeLabApi: {
    listRuns: listRunsMock,
    getRun: vi.fn(),
  },
}));

vi.mock("@/hooks/useSmokeLabEnabled", () => ({
  useSmokeLabEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: mockUsePluginSlots,
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}));

describe("SmokeLabDashboardCard plugin handover", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    listRunsMock.mockReset();
    listRunsMock.mockResolvedValue({ runs: [] });
  });

  afterEach(() => {
    container.remove();
  });

  it("defers to the private plugin dashboard widget when smoke-lab-dashboard-card is registered", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [{
        id: "smoke-lab-dashboard-card",
        type: "dashboardWidget",
        displayName: "Smoke Lab",
        exportName: "SmokeLabDashboardCard",
        pluginId: "smoke-lab",
        pluginKey: "paperclip-cloud.plugin-smoke-lab",
        pluginDisplayName: "Paperclip Smoke Lab",
        pluginVersion: "0.1.0",
      }],
      isLoading: false,
      errorMessage: null,
      error: null,
      retry: vi.fn(),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <SmokeLabDashboardCard companyId="company-1" />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="smoke-lab-dashboard-card"]')).toBeNull();
    expect(listRunsMock).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});
