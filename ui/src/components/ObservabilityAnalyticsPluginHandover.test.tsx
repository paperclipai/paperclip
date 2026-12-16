// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SentryGate } from "./SentryGate";
import { PageLoadTracker } from "./PageLoadTracker";
import { ProductAnalyticsGate } from "./ProductAnalyticsGate";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const initSentryMock = vi.hoisted(() => vi.fn());
const startTracingMock = vi.hoisted(() => vi.fn());
const startAnalyticsMock = vi.hoisted(() => vi.fn());

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: mockUsePluginSlots,
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: vi.fn().mockResolvedValue({
      user: { id: "u1", name: "Ada", email: "ada@example.com" },
      session: { userId: "u1" },
      sentryDsn: "https://public@example.invalid/1",
      sentryEnvironment: "staging",
      browserTracing: {
        endpoint: "https://api.honeycomb.io",
        ingestKey: "hcaik_test",
        serviceName: "paperclip-web",
        sampleRate: 1,
        instanceHost: "acme.paperclip.app",
      },
      browserAnalytics: {
        token: "phc_test",
        apiHost: "/_ph",
        environment: "staging",
        replayEnabled: true,
        replayWorkContentEnabled: false,
        consentRequired: false,
      },
    }),
  },
}));

vi.mock("@/lib/sentry", () => ({
  initBrowserErrorMonitoring: initSentryMock,
  teardownBrowserErrorMonitoring: vi.fn(),
}));

vi.mock("@/lib/browser-tracing/controller", () => ({
  startBrowserTracingController: startTracingMock,
}));

vi.mock("@/lib/analytics/product-analytics", () => ({
  PRODUCT_ANALYTICS_LOAD_DEADLINE_MS: 5_000,
  startProductAnalytics: startAnalyticsMock,
  cancelPendingProductAnalytics: vi.fn(),
  setProductAnalyticsUser: vi.fn(),
}));

describe("Observability and analytics plugin handover gates", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    initSentryMock.mockReset();
    startTracingMock.mockReset();
    startAnalyticsMock.mockReset();
  });

  afterEach(() => {
    container.remove();
  });

  it("defers SentryGate, PageLoadTracker, and ProductAnalyticsGate when private plugin overlays are active", async () => {
    mockUsePluginSlots.mockReturnValue({
      slots: [
        { id: "cloud-observability", type: "appShellOverlay" },
        { id: "cloud-analytics", type: "appShellOverlay" },
      ],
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
          <MemoryRouter>
            <SentryGate />
            <PageLoadTracker routes={null} />
            <ProductAnalyticsGate />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(initSentryMock).not.toHaveBeenCalled();
    expect(startTracingMock).not.toHaveBeenCalled();
    expect(startAnalyticsMock).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});
