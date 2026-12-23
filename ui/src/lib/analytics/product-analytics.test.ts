// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  areFeatureFlagsLoaded,
  captureProductAnalyticsEvent,
  externalProductAnalyticsManagesReplayWorkContent,
  getFeatureFlag,
  getFeatureFlagPayload,
  hasProductAnalyticsClient,
  PRODUCT_ANALYTICS_CLIENT_EVENT,
  REFRESH_SESSION_REPLAY_EVENT,
  refreshSessionReplay,
  registerExternalProductAnalyticsClient,
  resetProductAnalyticsForTest,
  resetProductAnalyticsIdentity,
  subscribeExternalProductAnalyticsClient,
  type FeatureFlagValue,
} from "./product-analytics";

describe("product analytics", () => {
  afterEach(() => resetProductAnalyticsForTest());

  it("binds queued first displays to the original identity and honors consent and reload receipts", () => {
    const capture = vi.fn();
    const optedOut = vi.fn(() => false);
    const scope = { userId: "owner", onceKey: "fixture:first-display" };
    const send = () => captureProductAnalyticsEvent("display", {}, scope);
    const registerFor = (userId: string) => {
      registerExternalProductAnalyticsClient({
        userId,
        client: { capture, has_opted_out_capturing: optedOut },
      });
    };
    try {
      send();
      registerFor("other");
      expect(capture).not.toHaveBeenCalled();
      registerFor("owner");
      localStorage.setItem("paperclip.analyticsConsent", "denied");
      send();
      localStorage.removeItem("paperclip.analyticsConsent");
      optedOut.mockReturnValue(true);
      send();
      expect(capture).not.toHaveBeenCalled();
      optedOut.mockReturnValue(false);
      send();
      send();
      resetProductAnalyticsForTest();
      registerFor("owner");
      send();
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      localStorage.removeItem(scope.onceKey);
      localStorage.removeItem("paperclip.analyticsConsent");
    }
  });

  it("enforces consentRequired on scoped events for registered external clients", () => {
    const capture = vi.fn();
    const scope = { userId: "eu-user", onceKey: "fixture:eu-consent" };
    try {
      registerExternalProductAnalyticsClient({
        userId: "eu-user",
        consentRequired: true,
        client: { capture },
      });
      captureProductAnalyticsEvent("display", {}, scope);
      expect(capture).not.toHaveBeenCalled();

      localStorage.setItem("paperclip.analyticsConsent", "granted");
      captureProductAnalyticsEvent("display", {}, scope);
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      localStorage.removeItem(scope.onceKey);
      localStorage.removeItem("paperclip.analyticsConsent");
    }
  });

  it("dispatches the refresh event and isolates throwing window listeners on refreshSessionReplay", () => {
    const events: string[] = [];
    const onRefresh = (event: Event) => events.push(event.type);
    window.addEventListener(REFRESH_SESSION_REPLAY_EVENT, onRefresh);
    try {
      refreshSessionReplay();
      expect(events).toEqual(["paperclip:refresh-session-replay"]);

      vi.spyOn(window, "dispatchEvent").mockImplementationOnce(() => {
        throw new Error("plugin window listener boom");
      });
      expect(() => refreshSessionReplay()).not.toThrow();
    } finally {
      window.removeEventListener(REFRESH_SESSION_REPLAY_EVENT, onRefresh);
      vi.restoreAllMocks();
    }
  });

  it("bridges queued events, live events, feature flags, and identity reset to an external analytics plugin client", () => {
    let onFlags: ((keys: string[], variants: Record<string, FeatureFlagValue>) => void) | null = null;
    const unsubscribeFlags = vi.fn();
    const externalCapture = vi.fn();
    const externalReset = vi.fn();
    const externalGetFlag = vi.fn((key: string) => (key === "plugin-exp" ? "variant-a" : undefined));
    const externalGetPayload = vi.fn((key: string) => (key === "plugin-exp" ? { step: 2 } : undefined));

    captureProductAnalyticsEvent("skills_surface.viewed", { tab: "installed" });
    expect(externalCapture).not.toHaveBeenCalled();
    expect(hasProductAnalyticsClient()).toBe(false);

    window.dispatchEvent(
      new CustomEvent(PRODUCT_ANALYTICS_CLIENT_EVENT, {
        detail: {
          userId: "paperclip-id:u1",
          client: {
            capture: externalCapture,
            reset: externalReset,
            getFeatureFlag: externalGetFlag,
            getFeatureFlagPayload: externalGetPayload,
            onFeatureFlags: (cb: (keys: string[], variants: Record<string, FeatureFlagValue>) => void) => {
              onFlags = cb;
              return unsubscribeFlags;
            },
          },
        },
      }),
    );

    expect(hasProductAnalyticsClient()).toBe(true);

    expect(externalCapture).toHaveBeenCalledTimes(1);
    expect(externalCapture).toHaveBeenCalledWith(
      "skills_surface.viewed",
      { tab: "installed" },
      expect.objectContaining({ timestamp: expect.any(Date) }),
    );

    captureProductAnalyticsEvent("plugin_request_submitted", { source: "apps" });
    expect(externalCapture).toHaveBeenCalledTimes(2);
    expect(externalCapture).toHaveBeenLastCalledWith(
      "plugin_request_submitted",
      { source: "apps" },
      expect.objectContaining({ timestamp: expect.any(Date) }),
    );

    expect(areFeatureFlagsLoaded()).toBe(false);
    expect(getFeatureFlag("plugin-exp")).toBeUndefined();
    onFlags!(["plugin-exp"], { "plugin-exp": "variant-a" });
    expect(areFeatureFlagsLoaded()).toBe(true);
    expect(getFeatureFlag("plugin-exp", { sendEvent: false })).toBe("variant-a");
    expect(externalGetFlag).toHaveBeenCalledWith("plugin-exp", { send_event: false });
    expect(getFeatureFlagPayload("plugin-exp")).toEqual({ step: 2 });

    resetProductAnalyticsIdentity();
    expect(externalReset).toHaveBeenCalledTimes(1);
    expect(areFeatureFlagsLoaded()).toBe(false);

    const anonymousCapture = vi.fn();
    window.dispatchEvent(
      new CustomEvent(PRODUCT_ANALYTICS_CLIENT_EVENT, {
        detail: { userId: "paperclip-id:u1", client: { capture: externalCapture } },
      }),
    );
    window.dispatchEvent(
      new CustomEvent(PRODUCT_ANALYTICS_CLIENT_EVENT, {
        detail: { client: { capture: anonymousCapture } },
      }),
    );
    captureProductAnalyticsEvent(
      "scoped_event",
      { tab: "home" },
      { userId: "paperclip-id:u1", onceKey: "scoped-anon-check" },
    );
    expect(anonymousCapture).not.toHaveBeenCalled();

    window.dispatchEvent(new CustomEvent(PRODUCT_ANALYTICS_CLIENT_EVENT, { detail: null }));
    expect(unsubscribeFlags).toHaveBeenCalledTimes(1);
    expect(hasProductAnalyticsClient()).toBe(false);
  });

  it("tracks managesReplayWorkContent on external analytics registrations and notifies subscribers", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeExternalProductAnalyticsClient(listener);

    expect(externalProductAnalyticsManagesReplayWorkContent()).toBe(false);

    registerExternalProductAnalyticsClient({
      client: { reset: vi.fn(), managesReplayWorkContent: true },
    });
    expect(externalProductAnalyticsManagesReplayWorkContent()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    registerExternalProductAnalyticsClient({
      client: { reset: vi.fn() },
      managesReplayWorkContent: false,
    });
    expect(externalProductAnalyticsManagesReplayWorkContent()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    window.dispatchEvent(
      new CustomEvent(PRODUCT_ANALYTICS_CLIENT_EVENT, {
        detail: { client: { reset: vi.fn() }, managesReplayWorkContent: true },
      }),
    );
    expect(externalProductAnalyticsManagesReplayWorkContent()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);

    registerExternalProductAnalyticsClient(null);
    expect(externalProductAnalyticsManagesReplayWorkContent()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(4);

    unsubscribe();
  });
});
