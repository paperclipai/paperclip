// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserAnalyticsConfig } from "@paperclipai/shared";
import {
  areFeatureFlagsLoaded,
  buildPostHogInitOptions,
  cancelPendingProductAnalytics,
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
  scrubCapturedEvent,
  setProductAnalyticsUser,
  startProductAnalytics,
  subscribeExternalProductAnalyticsClient,
  type FeatureFlagValue,
  type ProductAnalyticsClient,
} from "./product-analytics";

const config: BrowserAnalyticsConfig = {
  token: "phc_test",
  apiHost: "/_ph",
  uiHost: "https://us.posthog.com",
  environment: "staging",
  stackId: "stack-1",
  replayEnabled: true,
};

function mockClient() {
  return {
    init: vi.fn(),
    register: vi.fn(),
    identify: vi.fn(),
    group: vi.fn(),
    reset: vi.fn(),
  } satisfies { [K in keyof ProductAnalyticsClient]: ReturnType<typeof vi.fn> };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("product analytics", () => {
  let client: ReturnType<typeof mockClient>;
  let load: ReturnType<typeof vi.fn<() => Promise<ProductAnalyticsClient>>>;
  let scheduled: (() => void) | null;
  const schedule = (start: () => void) => {
    scheduled = start;
    return () => { scheduled = null; };
  };

  beforeEach(() => {
    client = mockClient();
    load = vi.fn(async () => client as unknown as ProductAnalyticsClient);
    scheduled = null;
  });

  afterEach(() => resetProductAnalyticsForTest());

  it("does not load posthog-js until the page settles", async () => {
    startProductAnalytics(config, { load, schedule });
    await flush();
    expect(load).not.toHaveBeenCalled();
    scheduled!();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(client.init).toHaveBeenCalledWith("phc_test", expect.objectContaining({ api_host: "/_ph" }));
    expect(client.register).toHaveBeenCalledWith({ deployment_source: "cloud", environment: "staging" });
  });

  it("loads once when the scheduler calls back twice (settled page and deadline)", async () => {
    let starts: Array<() => void> = [];
    startProductAnalytics(config, { load, schedule: (start) => { starts = [start, start]; return () => {}; } });
    starts[0]!();
    starts[1]!();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("never loads when cancelled before the page settles", async () => {
    startProductAnalytics(config, { load, schedule });
    cancelPendingProductAnalytics();
    expect(scheduled).toBeNull();
    await flush();
    expect(load).not.toHaveBeenCalled();
  });

  it("identifies the signed-in user with email and name as person properties, then joins the workspace group", async () => {
    setProductAnalyticsUser({ id: "user-1", email: "jane@example.com", name: "Jane" });
    startProductAnalytics(config, { load, schedule });
    scheduled!();
    await flush();
    expect(client.identify).toHaveBeenCalledWith("user-1", { email: "jane@example.com", name: "Jane" });
    expect(client.group).toHaveBeenCalledWith("workspace", "stack-1");
    // Email and name never become super (event) properties.
    for (const [props] of client.register.mock.calls) {
      expect(props).not.toHaveProperty("email");
      expect(props).not.toHaveProperty("name");
    }
  });

  it("identifies a user who signs in after posthog-js loaded, once", async () => {
    startProductAnalytics(config, { load, schedule });
    scheduled!();
    await flush();
    expect(client.identify).not.toHaveBeenCalled();
    setProductAnalyticsUser({ id: "user-1", email: null, name: null });
    setProductAnalyticsUser({ id: "user-1", email: null, name: null });
    expect(client.identify).toHaveBeenCalledTimes(1);
    expect(client.identify).toHaveBeenCalledWith("user-1", {});
  });

  it("resets identity on sign-out and keeps the deployment super properties", async () => {
    setProductAnalyticsUser({ id: "user-1", email: "jane@example.com", name: "Jane" });
    startProductAnalytics(config, { load, schedule });
    scheduled!();
    await flush();
    client.register.mockClear();
    setProductAnalyticsUser(null);
    expect(client.reset).toHaveBeenCalledTimes(1);
    expect(client.register).toHaveBeenCalledWith({ deployment_source: "cloud", environment: "staging" });
    setProductAnalyticsUser({ id: "user-2", email: null, name: null });
    expect(client.identify).toHaveBeenLastCalledWith("user-2", {});
  });

  it("binds queued first displays to the original identity and honors consent and reload receipts", async () => {
    const capture = vi.fn();
    const optedOut = vi.fn(() => false);
    Object.assign(client, { capture, has_opted_out_capturing: optedOut });
    const scope = { userId: "owner", onceKey: "fixture:first-display" };
    const send = () => captureProductAnalyticsEvent("display", {}, scope);
    const start = async (userId: string) => {
      setProductAnalyticsUser({ id: userId, email: null, name: null });
      startProductAnalytics(config, { load, schedule });
      scheduled!();
      await flush();
    };
    try {
      send();
      await start("other");
      expect(capture).not.toHaveBeenCalled();
      setProductAnalyticsUser({ id: "owner", email: null, name: null });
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
      await start("owner");
      send();
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      localStorage.removeItem(scope.onceKey);
      localStorage.removeItem("paperclip.analyticsConsent");
    }
  });

  it("does not reset an anonymous visitor", async () => {
    startProductAnalytics(config, { load, schedule });
    scheduled!();
    await flush();
    setProductAnalyticsUser(null);
    expect(client.reset).not.toHaveBeenCalled();
  });

  it("builds privacy-safe init options", () => {
    const options = buildPostHogInitOptions(config, "acme.paperclip.app");
    expect(options).toMatchObject({
      api_host: "/_ph",
      ui_host: "https://us.posthog.com",
      persistence: "localStorage",
      cross_subdomain_cookie: false,
      secure_cookie: true,
      person_profiles: "identified_only",
      capture_pageview: "history_change",
      capture_pageleave: true,
      autocapture: true,
      mask_all_text: true,
      mask_all_element_attributes: true,
      capture_performance: { web_vitals: true },
      enable_heatmaps: true,
      disable_session_recording: false,
      tracing_headers: ["acme.paperclip.app"],
      session_recording: { maskAllInputs: true, blockClass: "ph-no-capture" },
    });
    // Replay masks text only inside customer content, secrets, editable content
    // and work content; maskTextFn shows work content when the page allows it.
    expect(options.session_recording?.maskTextSelector).toBe(".ph-mask, .ph-sensitive, .ph-no-capture, [contenteditable]:not([contenteditable=\"false\"]), .ph-work-content");
    expect(options.session_recording?.maskTextFn).toBeTypeOf("function");
    expect(options.session_recording?.maskAttributeFn).toBeTypeOf("function");
    expect(options).toMatchObject({ disable_surveys: true, disable_product_tours: true, disable_web_experiments: true, disable_conversations: true });
    expect(buildPostHogInitOptions({ ...config, replayEnabled: false }, "x").disable_session_recording).toBe(true);
  });

  it("drops the page title, which names tasks and organizations, from every event", () => {
    const event = {
      uuid: "u",
      event: "$pageview",
      properties: { title: "Customer task title · Verify Co", $title: "x", $current_url: "https://acme.paperclip.app/VER/issues/VER-1" },
    } as unknown as Parameters<typeof scrubCapturedEvent>[0];
    expect(scrubCapturedEvent(event)?.properties).toEqual({ $current_url: "https://acme.paperclip.app/VER/issues/VER-1" });
    expect(buildPostHogInitOptions(config, "x").before_send).toBe(scrubCapturedEvent);
    expect(scrubCapturedEvent(null)).toBeNull();
  });

  it("redacts one-time tokens from URLs in events and replay meta, and keeps compressed replay data intact", () => {
    const gz = "\x1f\x8b\x08binary/board-claim/zzz";
    const event = {
      uuid: "u",
      event: "$snapshot",
      properties: {
        $current_url: "https://acme.paperclip.app/board-claim/claim-secret-123",
        $referrer: "https://acme.paperclip.app/cli-auth/abc?token=cli-secret-456",
        $set_once: { $initial_current_url: "https://acme.paperclip.app/invite/invite-secret-789" },
        $snapshot_data: [{ type: 4, data: { href: "https://acme.paperclip.app/oauth-handoff?code=c1&state=s1" } }, { type: 2, data: gz }],
        $pathname: "/VER/issues/VER-1",
      },
    } as unknown as Parameters<typeof scrubCapturedEvent>[0];
    const out = JSON.stringify(scrubCapturedEvent(event));
    for (const secret of ["claim-secret-123", "cli-secret-456", "invite-secret-789", "code=c1", "state=s1"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("/board-claim/REDACTED");
    expect(out).toContain("/VER/issues/VER-1");
    const data = (scrubCapturedEvent(event)!.properties.$snapshot_data as Array<{ data: unknown }>)[1]!.data;
    expect(data).toBe(gz);
  });

  it("keeps the event timestamp a Date", () => {
    const timestamp = new Date("2026-11-17T12:00:00Z");
    const event = { uuid: "u", event: "$pageview", timestamp, properties: { $current_url: "https://a.paperclip.app/x?y=1" } } as unknown as Parameters<typeof scrubCapturedEvent>[0];
    const out = scrubCapturedEvent(event)!;
    expect(out.timestamp).toBeInstanceOf(Date);
    expect(out.timestamp).toBe(timestamp);
    expect(out.properties.$current_url).toBe("https://a.paperclip.app/x");
  });

  it("registers cloud-trial-inference experiment super properties and $set_once cohort on identify", async () => {
    const treatmentConfig: BrowserAnalyticsConfig = {
      ...config,
      cloudTrialInferenceEnabled: true,
    };
    setProductAnalyticsUser({ id: "user-9", email: "alex@example.com", name: "Alex" });
    startProductAnalytics(treatmentConfig, { load, schedule });
    scheduled!();
    await flush();

    expect(client.register).toHaveBeenCalledWith({
      deployment_source: "cloud",
      environment: "staging",
      cloud_trial_inference_enabled: true,
      "$feature/cloud-trial-inference": "treatment",
    });
    expect(client.identify).toHaveBeenCalledWith(
      "user-9",
      { email: "alex@example.com", name: "Alex" },
      { cloud_trial_inference_cohort: "treatment" },
    );
  });

  it("registers multi-variant onboarding-flow super properties and initial_onboarding_variant on identify", async () => {
    const variantConfig = {
      ...config,
      cloudTrialInferenceEnabled: true,
      onboardingVariant: "free_inference_1",
    } as BrowserAnalyticsConfig;
    setProductAnalyticsUser({ id: "user-10", email: "sam@example.com", name: "Sam" });
    startProductAnalytics(variantConfig, { load, schedule });
    scheduled!();
    await flush();

    expect(client.register).toHaveBeenCalledWith({
      deployment_source: "cloud",
      environment: "staging",
      cloud_trial_inference_enabled: true,
      "$feature/cloud-trial-inference": "treatment",
      onboarding_variant: "free_inference_1",
      "$feature/onboarding-flow": "free_inference_1",
    });
    expect(client.identify).toHaveBeenCalledWith(
      "user-10",
      { email: "sam@example.com", name: "Sam" },
      {
        cloud_trial_inference_cohort: "treatment",
        initial_onboarding_variant: "free_inference_1",
      },
    );
  });

  it("reads feature flags and payloads once onFeatureFlags fires and returns undefined when uninitialized", async () => {
    let onFlags: ((keys: string[], variants: Record<string, FeatureFlagValue>) => void) | null = null;
    const getFlag = vi.fn((key: string) => (key === "board-exp" ? "v2" : undefined));
    const getPayload = vi.fn((key: string) => (key === "board-exp" ? { label: "New" } : undefined));
    Object.assign(client, {
      onFeatureFlags: (cb: (keys: string[], variants: Record<string, FeatureFlagValue>) => void) => {
        onFlags = cb;
      },
      getFeatureFlag: getFlag,
      getFeatureFlagPayload: getPayload,
    });

    expect(areFeatureFlagsLoaded()).toBe(false);
    expect(getFeatureFlag("board-exp")).toBeUndefined();

    startProductAnalytics(config, { load, schedule });
    scheduled!();
    await flush();
    expect(areFeatureFlagsLoaded()).toBe(false);

    onFlags!(["board-exp"], { "board-exp": "v2" });
    expect(areFeatureFlagsLoaded()).toBe(true);
    expect(getFeatureFlag("board-exp", { sendEvent: false })).toBe("v2");
    expect(getFlag).toHaveBeenCalledWith("board-exp", { send_event: false });
    expect(getFeatureFlagPayload("board-exp")).toEqual({ label: "New" });
  });

  it("restarts active session recording and notifies plugin-analytics on refreshSessionReplay", async () => {
    const events: string[] = [];
    const onRefresh = (event: Event) => events.push(event.type);
    window.addEventListener(REFRESH_SESSION_REPLAY_EVENT, onRefresh);
    try {
      // Dispatches the refresh custom event even when Core analytics is inactive
      // (Cloud Phase 2/3 plugin-analytics owns the PostHog client).
      refreshSessionReplay();
      expect(events).toEqual(["paperclip:refresh-session-replay"]);

      const stopSessionRecording = vi.fn();
      const startSessionRecording = vi.fn();
      Object.assign(client, { stopSessionRecording, startSessionRecording });
      startProductAnalytics(config, { load, schedule });
      scheduled!();
      await flush();

      refreshSessionReplay();
      expect(stopSessionRecording).toHaveBeenCalledTimes(1);
      expect(startSessionRecording).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        "paperclip:refresh-session-replay",
        "paperclip:refresh-session-replay",
      ]);

      // A throwing window listener on the refresh event is isolated so Core recording still restarts.
      const faultyWindowListener = () => {
        throw new Error("plugin window listener boom");
      };
      vi.spyOn(window, "dispatchEvent").mockImplementationOnce(() => {
        faultyWindowListener();
        return true;
      });
      expect(() => refreshSessionReplay()).not.toThrow();
      expect(stopSessionRecording).toHaveBeenCalledTimes(2);
      expect(startSessionRecording).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(REFRESH_SESSION_REPLAY_EVENT, onRefresh);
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
    onFlags!(["plugin-exp"], { "plugin-exp": "variant-a" });
    expect(areFeatureFlagsLoaded()).toBe(true);
    expect(getFeatureFlag("plugin-exp", { sendEvent: false })).toBe("variant-a");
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
