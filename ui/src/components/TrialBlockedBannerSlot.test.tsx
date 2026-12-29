// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTrialBlockedBannerProps } from "@paperclipai/plugin-sdk/ui";
import { _resetPluginModuleLoader, registerPluginReactComponent } from "@/plugins/slots";
import { TrialBlockedBannerSlot } from "./TrialBlockedBannerSlot";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());

vi.mock("@/plugins/slots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/slots")>();
  return {
    ...actual,
    usePluginSlots: mockUsePluginSlots,
  };
});

const PLUGIN_SLOT = {
  id: "trial-blocked-banner",
  type: "trialBlockedBanner" as const,
  displayName: "Managed Trial Blocked Banner",
  exportName: "TrialBlockedBanner",
  pluginId: "plugin-managed-trial",
  pluginKey: "example.managed-trial-provider",
  pluginDisplayName: "Managed Trial Provider",
  pluginVersion: "0.2.0",
};

const SECOND_PLUGIN_SLOT = {
  id: "secondary-trial-blocked-banner",
  type: "trialBlockedBanner" as const,
  displayName: "Secondary Trial Blocked Banner",
  exportName: "SecondaryTrialBlockedBanner",
  pluginId: "plugin-secondary-trial",
  pluginKey: "example.secondary-trial-provider",
  pluginDisplayName: "Secondary Trial Provider",
  pluginVersion: "0.2.0",
};

describe("TrialBlockedBannerSlot", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockUsePluginSlots.mockReset();
    _resetPluginModuleLoader();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    _resetPluginModuleLoader();
    queryClient.clear();
    host.remove();
    vi.restoreAllMocks();
  });

  async function renderSlot(overrides: Partial<Parameters<typeof TrialBlockedBannerSlot>[0]> = {}) {
    const onConnect = overrides.onConnect ?? vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <div data-testid="composer-shell">
            <TrialBlockedBannerSlot
              companyId="company-1"
              companyPrefix="ACM"
              gateReason="work_requires_model"
              canMigrate={true}
              onConnect={onConnect}
              className="mb-2"
              {...overrides}
            />
            <div data-testid="composer-input">Composer</div>
          </div>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    return { onConnect };
  }

  it("mounts the registered trialBlockedBanner plugin slot via real PluginSlotMount with expected props and context", async () => {
    const capturedProps: Array<{
      context: { companyId?: string | null; companyPrefix?: string | null };
      trialBlockedBanner?: PluginTrialBlockedBannerProps;
    }> = [];

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({
        slot,
        context,
        trialBlockedBanner,
      }: {
        slot: { id: string; displayName: string };
        context: { companyId?: string | null; companyPrefix?: string | null };
        trialBlockedBanner?: PluginTrialBlockedBannerProps;
      }) => {
        capturedProps.push({ context, trialBlockedBanner });
        return (
          <div data-testid={`plugin-trial-blocked-banner-${slot.id}`}>
            {slot.displayName}
          </div>
        );
      },
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    const { onConnect } = await renderSlot();

    expect(mockUsePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["trialBlockedBanner"],
      companyId: "company-1",
    });
    expect(
      host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')?.textContent,
    ).toBe("Managed Trial Blocked Banner");

    const latest = capturedProps.at(-1);
    expect(latest).toMatchObject({
      context: { companyId: "company-1", companyPrefix: "ACM" },
      trialBlockedBanner: {
        companyId: "company-1",
        reason: "work_requires_model",
        canMigrate: true,
        className: "mb-2",
      },
    });
    expect(latest?.trialBlockedBanner).toBeDefined();
    latest!.trialBlockedBanner!.onConnectModel();
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("renders nothing while discovery is loading, empty, failing, or missing component registration", async () => {
    for (const [index, discoveryState] of [
      { slots: [], isLoading: true, hasDiscoveryFailure: false, errorMessage: null },
      { slots: [], isLoading: false, hasDiscoveryFailure: false, errorMessage: null },
      { slots: [], isLoading: false, hasDiscoveryFailure: true, errorMessage: "discovery failed" },
      // Discovered slot without a registered bundle -> real PluginSlotMount honors fallback={null}.
      { slots: [PLUGIN_SLOT], isLoading: false, hasDiscoveryFailure: false, errorMessage: null },
    ].entries()) {
      mockUsePluginSlots.mockReturnValue(discoveryState);
      await renderSlot({ companyId: `company-${index}` });
      expect(host.querySelector('[data-testid="composer-input"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="composer-shell"]')?.children).toHaveLength(1);
    }
  });

  it("contains a throwing plugin banner inside real PluginSlotMount ErrorBoundary with fallback={null}", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      () => {
        throw new Error("Simulated plugin banner crash");
      },
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderSlot();

    expect(host.querySelector('[data-testid="composer-input"]')?.textContent).toBe("Composer");
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).toBeNull();
    expect(host.querySelector(".text-destructive")).toBeNull();
    expect(host.textContent).not.toContain("failed to render");
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "Plugin slot render failed",
      expect.objectContaining({
        pluginKey: PLUGIN_SLOT.pluginKey,
        slotId: PLUGIN_SLOT.id,
      }),
    );
  });

  it("isolates a throwing banner slot while keeping a working sibling slot mounted", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      () => {
        throw new Error("Primary banner crashed");
      },
    );
    registerPluginReactComponent(
      SECOND_PLUGIN_SLOT.pluginKey,
      SECOND_PLUGIN_SLOT.exportName,
      ({ slot }: { slot: { id: string; displayName: string } }) => (
        <div data-testid={`plugin-trial-blocked-banner-${slot.id}`}>
          {slot.displayName}
        </div>
      ),
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT, SECOND_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderSlot();

    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="plugin-trial-blocked-banner-secondary-trial-blocked-banner"]')?.textContent,
    ).toBe("Secondary Trial Blocked Banner");
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "Plugin slot render failed",
      expect.objectContaining({
        pluginKey: PLUGIN_SLOT.pluginKey,
        slotId: PLUGIN_SLOT.id,
      }),
    );
  });

  it("retains the mounted plugin banner across transient reloads and clears it when discovery returns empty", async () => {
    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({ slot }: { slot: { id: string; displayName: string } }) => (
        <div data-testid={`plugin-trial-blocked-banner-${slot.id}`}>
          {slot.displayName}
        </div>
      ),
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    await renderSlot();
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    await renderSlot();
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    await renderSlot();
    expect(host.querySelector('[data-testid="plugin-trial-blocked-banner-trial-blocked-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="composer-input"]')).not.toBeNull();
  });
});
