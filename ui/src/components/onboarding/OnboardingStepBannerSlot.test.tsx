// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginOnboardingStepBannerProps } from "@paperclipai/plugin-sdk/ui";
import { _resetPluginModuleLoader, registerPluginReactComponent } from "@/plugins/slots";
import { OnboardingStepBannerSlot } from "./OnboardingStepBannerSlot";

const mockUsePluginSlots = vi.hoisted(() => vi.fn());

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: vi.fn().mockResolvedValue({
      user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
      session: { userId: "u1" },
    }),
  },
}));

vi.mock("@/plugins/slots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/slots")>();
  return {
    ...actual,
    usePluginSlots: mockUsePluginSlots,
  };
});

const PLUGIN_SLOT = {
  id: "mobile-handoff-banner",
  type: "onboardingStepBanner" as const,
  displayName: "Plugin Onboarding Banner",
  exportName: "OnboardingBanner",
  pluginId: "plugin-onboarding",
  pluginKey: "example.onboarding-plugin",
  pluginDisplayName: "Example Onboarding Plugin",
  pluginVersion: "1.0.0",
};

const SECOND_PLUGIN_SLOT = {
  id: "secondary-onboarding-banner",
  type: "onboardingStepBanner" as const,
  displayName: "Secondary Onboarding Banner",
  exportName: "SecondaryOnboardingBanner",
  pluginId: "plugin-onboarding-secondary",
  pluginKey: "example.secondary-onboarding-plugin",
  pluginDisplayName: "Secondary Onboarding Plugin",
  pluginVersion: "1.0.0",
};

describe("OnboardingStepBannerSlot", () => {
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

  async function renderSlot(overrides: Partial<Parameters<typeof OnboardingStepBannerSlot>[0]> = {}) {
    const onDismiss = overrides.onDismiss ?? vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <div data-testid="onboarding-shell">
            <OnboardingStepBannerSlot
              step={4}
              companyId="company-1"
              companyPrefix="ACM"
              isMobile={true}
              hasSelectedSource={false}
              hasSetupAgent={false}
              hasCreatedAgent={false}
              dismissed={false}
              onDismiss={onDismiss}
              {...overrides}
            />
            <div data-testid="onboarding-model-picker">Connect a model</div>
          </div>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    return { onDismiss };
  }

  it("mounts the registered onboardingStepBanner plugin slot via real PluginSlotMount with generic context", async () => {
    const capturedProps: Array<{
      context: { companyId?: string | null; companyPrefix?: string | null };
      onboardingStepBanner?: PluginOnboardingStepBannerProps["onboardingStepBanner"];
    }> = [];

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({
        slot,
        context,
        onboardingStepBanner,
      }: {
        slot: { id: string; displayName: string };
        context: { companyId?: string | null; companyPrefix?: string | null };
        onboardingStepBanner?: PluginOnboardingStepBannerProps["onboardingStepBanner"];
      }) => {
        capturedProps.push({ context, onboardingStepBanner });
        return (
          <div data-testid={`plugin-onboarding-banner-${slot.id}`}>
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

    const { onDismiss } = await renderSlot();

    expect(mockUsePluginSlots).toHaveBeenCalledWith({
      slotTypes: ["onboardingStepBanner"],
      companyId: "company-1",
    });
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')?.textContent).toBe(
      "Plugin Onboarding Banner",
    );
    const latestProps = capturedProps.at(-1);
    expect(latestProps).toMatchObject({
      context: { companyId: "company-1", companyPrefix: "ACM" },
      onboardingStepBanner: {
        step: 4,
        companyId: "company-1",
        isMobile: true,
        hasSelectedSource: false,
        hasSetupAgent: false,
        hasCreatedAgent: false,
        dismissed: false,
      },
    });
    expect(latestProps?.onboardingStepBanner).toBeDefined();
    latestProps!.onboardingStepBanner!.onDismiss();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders nothing while onboardingStepBanner discovery is loading, empty, failing, or missing component registration", async () => {
    for (const discoveryState of [
      { slots: [], isLoading: true, hasDiscoveryFailure: false, errorMessage: null },
      { slots: [], isLoading: false, hasDiscoveryFailure: false, errorMessage: null },
      { slots: [], isLoading: false, hasDiscoveryFailure: true, errorMessage: "failed" },
      // Slot discovered, but its component bundle is not registered -> real PluginSlotMount honors fallback={null}.
      { slots: [PLUGIN_SLOT], isLoading: false, hasDiscoveryFailure: false, errorMessage: null },
    ]) {
      mockUsePluginSlots.mockReturnValue(discoveryState);
      await renderSlot({ companyId: `company-${Math.random()}` });
      expect(host.querySelector('[data-testid="onboarding-model-picker"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="onboarding-shell"]')?.children).toHaveLength(1);
    }
  });

  it("protects onboarding with real PluginSlotMount error boundary and fallback={null} when a banner plugin throws", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      () => {
        throw new Error("onboarding banner plugin crashed");
      },
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderSlot();

    expect(host.querySelector('[data-testid="onboarding-model-picker"]')?.textContent).toBe("Connect a model");
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).toBeNull();
    expect(host.querySelector(".text-destructive")).toBeNull();
    expect(host.textContent).not.toContain("failed to render");
    expect(host.textContent).not.toContain(PLUGIN_SLOT.pluginDisplayName);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "Plugin slot render failed",
      expect.objectContaining({
        pluginKey: PLUGIN_SLOT.pluginKey,
        slotId: PLUGIN_SLOT.id,
      }),
    );
  });

  it("isolates a throwing banner slot via real PluginSlotMount while keeping a working sibling slot mounted", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      () => {
        throw new Error("primary onboarding banner crashed");
      },
    );
    registerPluginReactComponent(
      SECOND_PLUGIN_SLOT.pluginKey,
      SECOND_PLUGIN_SLOT.exportName,
      ({ slot }: { slot: { id: string; displayName: string } }) => (
        <div data-testid={`plugin-onboarding-banner-${slot.id}`}>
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

    expect(host.querySelector('[data-testid="onboarding-model-picker"]')?.textContent).toBe("Connect a model");
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-secondary-onboarding-banner"]')?.textContent).toBe(
      "Secondary Onboarding Banner",
    );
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

  it("retains a mounted plugin banner during transient reloads and clears it when discovery returns empty", async () => {
    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({ slot }: { slot: { id: string; displayName: string } }) => (
        <div data-testid={`plugin-onboarding-banner-${slot.id}`}>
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
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: true,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    await renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).not.toBeNull();

    mockUsePluginSlots.mockReturnValue({
      slots: [],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    await renderSlot();
    expect(host.querySelector('[data-testid="plugin-onboarding-banner-mobile-handoff-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="onboarding-model-picker"]')).not.toBeNull();
  });

  it("forwards plugin onActiveChange with stable callback identity, aggregates multiple slots, and resets on slot removal/unmount", async () => {
    const onActiveChange = vi.fn();
    const receivedCallbacks: Array<((active: boolean) => void) | undefined> = [];

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({
        onboardingStepBanner,
      }: {
        slot: { id: string; displayName: string };
        onboardingStepBanner?: PluginOnboardingStepBannerProps["onboardingStepBanner"];
      }) => {
        const active = Boolean(
          onboardingStepBanner?.isMobile &&
          !onboardingStepBanner?.hasSelectedSource &&
          !onboardingStepBanner?.dismissed,
        );
        const cb = onboardingStepBanner?.onActiveChange;
        receivedCallbacks.push(cb);
        useEffect(() => {
          cb?.(active);
        }, [active, cb]);
        return <div data-testid="primary-active-banner">{active ? "active" : "inactive"}</div>;
      },
    );

    registerPluginReactComponent(
      SECOND_PLUGIN_SLOT.pluginKey,
      SECOND_PLUGIN_SLOT.exportName,
      ({
        onboardingStepBanner,
      }: {
        slot: { id: string; displayName: string };
        onboardingStepBanner?: PluginOnboardingStepBannerProps["onboardingStepBanner"];
      }) => {
        const cb = onboardingStepBanner?.onActiveChange;
        useEffect(() => {
          cb?.(false);
        }, [cb]);
        return <div data-testid="secondary-inactive-banner">inactive</div>;
      },
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT, SECOND_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderSlot({ onActiveChange, dismissed: false });
    expect(onActiveChange).toHaveBeenCalledTimes(1);
    expect(onActiveChange).toHaveBeenLastCalledWith(true);

    // Rerendering with unchanged active state must preserve callback identity and not re-emit
    await renderSlot({ onActiveChange, dismissed: false, hasSetupAgent: true });
    expect(onActiveChange).toHaveBeenCalledTimes(1);
    expect(receivedCallbacks.length).toBeGreaterThanOrEqual(2);
    expect(receivedCallbacks[0]).toBe(receivedCallbacks[1]);

    // Dismissing transitions aggregate active state to false
    await renderSlot({ onActiveChange, dismissed: true });
    expect(onActiveChange).toHaveBeenCalledTimes(2);
    expect(onActiveChange).toHaveBeenLastCalledWith(false);

    // Re-activating then removing the active slot resets active state to false
    await renderSlot({ onActiveChange, dismissed: false });
    expect(onActiveChange).toHaveBeenLastCalledWith(true);

    mockUsePluginSlots.mockReturnValue({
      slots: [SECOND_PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });
    await renderSlot({ onActiveChange, dismissed: false });
    expect(onActiveChange).toHaveBeenLastCalledWith(false);
  });

  it("does not spuriously invoke onActiveChange when no plugin reports active state", async () => {
    const onActiveChange = vi.fn();
    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({ slot }: { slot: { id: string; displayName: string } }) => (
        <div data-testid={`legacy-banner-${slot.id}`}>{slot.displayName}</div>
      ),
    );
    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderSlot({ onActiveChange });
    expect(host.querySelector('[data-testid="legacy-banner-mobile-handoff-banner"]')).not.toBeNull();
    expect(onActiveChange).not.toHaveBeenCalled();

    // Unmounting when plugin never reported active must also not invoke onActiveChange
    act(() => root.unmount());
    root = createRoot(host);
    expect(onActiveChange).not.toHaveBeenCalled();
  });

  it("clears a slot's active state when the mounted banner crashes after reporting active", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onActiveChange = vi.fn();
    let shouldThrow = false;

    registerPluginReactComponent(
      PLUGIN_SLOT.pluginKey,
      PLUGIN_SLOT.exportName,
      ({
        onboardingStepBanner,
      }: {
        slot: { id: string; displayName: string };
        onboardingStepBanner?: PluginOnboardingStepBannerProps["onboardingStepBanner"];
      }) => {
        if (shouldThrow) {
          throw new Error("banner crashed after activating");
        }
        const cb = onboardingStepBanner?.onActiveChange;
        useEffect(() => {
          cb?.(true);
        }, [cb]);
        return <div data-testid="crashing-active-banner">Active</div>;
      },
    );

    mockUsePluginSlots.mockReturnValue({
      slots: [PLUGIN_SLOT],
      isLoading: false,
      hasDiscoveryFailure: false,
      errorMessage: null,
    });

    await renderSlot({ onActiveChange });
    expect(host.querySelector('[data-testid="crashing-active-banner"]')).not.toBeNull();
    expect(onActiveChange).toHaveBeenCalledTimes(1);
    expect(onActiveChange).toHaveBeenLastCalledWith(true);

    // Trigger a render crash while the slot remains in discovery
    shouldThrow = true;
    await renderSlot({ onActiveChange, hasSetupAgent: true });
    expect(host.querySelector('[data-testid="crashing-active-banner"]')).toBeNull();
    expect(onActiveChange).toHaveBeenCalledTimes(2);
    expect(onActiveChange).toHaveBeenLastCalledWith(false);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "Plugin slot render failed",
      expect.objectContaining({
        pluginKey: PLUGIN_SLOT.pluginKey,
        slotId: PLUGIN_SLOT.id,
      }),
    );
  });
});
