// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerExternalProductAnalyticsClient,
  resetProductAnalyticsForTest,
  resetProductAnalyticsIdentity,
  type ExternalProductAnalyticsClient,
  type FeatureFlagValue,
} from "./product-analytics";
import { useFeatureFlag, useFeatureFlagPayload } from "./use-feature-flag";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createFlagClient() {
  let flags: Record<string, FeatureFlagValue> = {};
  let payloads: Record<string, unknown> = {};
  let optedOut = false;
  let callback: ((flagKeys: string[], variants: Record<string, FeatureFlagValue>) => void) | null = null;
  const getFeatureFlag = vi.fn((key: string, _options?: { send_event?: boolean }) => flags[key]);
  const getFeatureFlagPayload = vi.fn((key: string) =>
    payloads[key] !== undefined ? structuredClone(payloads[key]) : undefined,
  );
  const client: ExternalProductAnalyticsClient = {
    reset: vi.fn(),
    has_opted_out_capturing: vi.fn(() => optedOut),
    getFeatureFlag,
    getFeatureFlagPayload,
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
    getFeatureFlagPayload,
    setOptedOut(value: boolean) {
      optedOut = value;
    },
    emitFlags(nextFlags: Record<string, FeatureFlagValue>, nextPayloads?: Record<string, unknown>) {
      flags = { ...nextFlags };
      if (nextPayloads) payloads = { ...nextPayloads };
      callback?.(Object.keys(flags), { ...flags });
    },
  };
}

function exposureCalls(spy: ReturnType<typeof vi.fn>, key: string) {
  return spy.mock.calls.filter(([k, opts]) => k === key && opts?.send_event !== false);
}

const unmounts: Array<() => void> = [];

function mount<P extends Record<string, unknown>>(Component: (props: P) => ReturnType<typeof createElement>, initialProps: P) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(Component, initialProps));
  });
  const unmount = () => {
    act(() => {
      root.unmount();
    });
    host.remove();
  };
  unmounts.push(unmount);
  return {
    host,
    rerender(nextProps: P) {
      act(() => {
        root.render(createElement(Component, nextProps));
      });
    },
    unmount,
  };
}

afterEach(() => {
  while (unmounts.length > 0) unmounts.pop()?.();
  resetProductAnalyticsForTest();
});

describe("useFeatureFlag", () => {
  it("returns fallback on self-hosted installs where posthog-js never starts", () => {
    function Demo() {
      const enabled = useFeatureFlag("new-board-ui");
      const variant = useFeatureFlag("onboarding-copy", "control");
      return createElement("div", null, `${String(enabled)}:${variant}`);
    }

    const { host } = mount(Demo, {});
    expect(host.textContent).toBe("false:control");
  });

  it("updates reactively when an external client loads flags and emits one exposure", () => {
    const fake = createFlagClient();

    function Demo({ tick }: { tick: number }) {
      const enabled = useFeatureFlag("new-board-ui");
      const variant = useFeatureFlag("onboarding-copy", "control");
      return createElement("div", null, `${tick}:${String(enabled)}:${variant}`);
    }

    const view = mount(Demo, { tick: 1 });
    expect(view.host.textContent).toBe("1:false:control");

    act(() => {
      registerExternalProductAnalyticsClient({ client: fake.client });
    });

    expect(view.host.textContent).toBe("1:false:control");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(0);

    act(() => {
      fake.emitFlags({ "new-board-ui": true, "onboarding-copy": "guided_v2" });
    });

    expect(view.host.textContent).toBe("1:true:guided_v2");
    expect(exposureCalls(fake.getFeatureFlag, "new-board-ui")).toHaveLength(1);
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(1);

    view.rerender({ tick: 2 });
    view.rerender({ tick: 3 });
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(1);
  });

  it("never coerces or records exposure for mismatched flag types", () => {
    const fake = createFlagClient();

    function Demo() {
      const asBool = useFeatureFlag("onboarding-copy", false);
      const excluded = useFeatureFlag("excluded-exp", "control");
      return createElement("div", null, `${String(asBool)}:${excluded}`);
    }

    const view = mount(Demo, {});
    act(() => {
      registerExternalProductAnalyticsClient({ client: fake.client });
      fake.emitFlags({ "onboarding-copy": "control", "excluded-exp": false });
    });

    expect(view.host.textContent).toBe("false:control");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(0);
    expect(exposureCalls(fake.getFeatureFlag, "excluded-exp")).toHaveLength(0);
  });

  it("defers re-exposure on identity change until the user's flags load and clears on sign-out", () => {
    const fake = createFlagClient();

    function Demo() {
      const variant = useFeatureFlag("onboarding-copy", "control");
      return createElement("div", null, variant);
    }

    const view = mount(Demo, {});
    act(() => {
      registerExternalProductAnalyticsClient({ client: fake.client });
      fake.emitFlags({ "onboarding-copy": "anon_variant" });
    });
    expect(view.host.textContent).toBe("anon_variant");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(1);

    act(() => {
      registerExternalProductAnalyticsClient({ client: fake.client, userId: "paperclip-id:user-1" });
    });
    expect(view.host.textContent).toBe("control");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(1);

    act(() => {
      fake.emitFlags({ "onboarding-copy": "user_variant" });
    });
    expect(view.host.textContent).toBe("user_variant");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(2);

    act(() => {
      resetProductAnalyticsIdentity();
    });
    expect(view.host.textContent).toBe("control");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(2);
  });

  it("returns JSON payloads safely via useFeatureFlagPayload", () => {
    const fake = createFlagClient();

    function Demo() {
      const payload = useFeatureFlagPayload<{ bannerText: string }>("onboarding-copy");
      return createElement("div", null, payload?.bannerText ?? "none");
    }

    const view = mount(Demo, {});
    expect(view.host.textContent).toBe("none");

    act(() => {
      registerExternalProductAnalyticsClient({ client: fake.client });
      fake.emitFlags(
        { "onboarding-copy": "test" },
        { "onboarding-copy": { bannerText: "Welcome!" } },
      );
    });
    expect(view.host.textContent).toBe("Welcome!");
  });

  it("defers exposure emission while trackExposure is false and emits once it becomes true", () => {
    const fake = createFlagClient();

    function Demo({ visible }: { visible: boolean }) {
      const variant = useFeatureFlag("onboarding-copy", "control", { trackExposure: visible });
      return createElement("div", null, variant);
    }

    const view = mount(Demo, { visible: false });
    act(() => {
      registerExternalProductAnalyticsClient({ client: fake.client });
      fake.emitFlags({ "onboarding-copy": "test" });
    });
    expect(view.host.textContent).toBe("test");
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(0);

    view.rerender({ visible: true });
    expect(exposureCalls(fake.getFeatureFlag, "onboarding-copy")).toHaveLength(1);
  });
});
