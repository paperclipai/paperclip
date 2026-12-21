// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADAPTER_AUTH_MISSING_CHECK_CODE,
  onboardingTelemetryEventSchema,
  type BrowserAnalyticsConfig,
  type OnboardingTelemetryEventInput,
} from "@paperclipai/shared";
import { blocksAgentCreate } from "@/lib/onboarding-connection-test";
import { isReportableAdapterLoginFailure } from "@/components/AgentConfigForm";
import {
  captureProductAnalyticsEvent,
  resetProductAnalyticsForTest,
  setProductAnalyticsUser,
  startProductAnalytics,
  type ProductAnalyticsClient,
} from "./product-analytics";
import {
  captureAgentChatMessageSent,
  captureOnboardingAdvancedToggled,
  captureOnboardingApiKeySubmitted,
  captureOnboardingCredentialModeSwitched,
  captureOnboardingLaunchClicked,
  captureOnboardingMobileHandoffAction,
  captureOnboardingModelSourceSelected,
  captureOnboardingOAuthProgress,
  captureOnboardingStepCompleted,
  captureOnboardingStepFailed,
  captureOnboardingStepNavigated,
  captureOnboardingStepSubmitted,
  captureOnboardingTrialCtaClicked,
  captureOnboardingWorkspaceLoaded,
  resetOnboardingTelemetryForTest,
  setOnboardingTelemetrySenderForTest,
  useOnboardingAnalytics,
  type OnboardingAnalyticsOutcome,
} from "./onboarding-analytics";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: Array<() => void> = [];

function renderHook<R, P>(callback: (props: P) => R, options: { initialProps: P }) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let props = options.initialProps;
  const result = {} as { current: R };
  function Harness() {
    result.current = callback(props);
    return null;
  }
  function rerender(next: P = props) {
    props = next;
    act(() => root.render(createElement(Harness)));
  }
  unmounts.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  rerender();
  return { result, rerender };
}

const config: BrowserAnalyticsConfig = {
  token: "phc_test",
  apiHost: "/_ph",
  uiHost: "https://us.posthog.com",
  environment: "staging",
  stackId: "stack-1",
  replayEnabled: false,
};

function mockClient() {
  return {
    init: vi.fn(),
    register: vi.fn(),
    identify: vi.fn(),
    group: vi.fn(),
    reset: vi.fn(),
    capture: vi.fn(),
    opt_out_capturing: vi.fn(),
    opt_in_capturing: vi.fn(),
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

let client: ReturnType<typeof mockClient>;
let scheduled: (() => void) | null;
let rawServerEvents: OnboardingTelemetryEventInput[];
let sentServerEvents: Array<Omit<OnboardingTelemetryEventInput, "occurredAt">>;
const load = () => Promise.resolve(client as unknown as ProductAnalyticsClient);
const schedule = (start: () => void) => {
  scheduled = start;
  return () => { scheduled = null; };
};

function capturedBrowser() {
  return client.capture.mock.calls.map(([event, properties]) => [event, properties]);
}

beforeEach(() => {
  client = mockClient();
  scheduled = null;
  rawServerEvents = [];
  sentServerEvents = [];
  setOnboardingTelemetrySenderForTest((payload) => {
    // Every payload emitted by the UI must pass the server's strict Zod contract.
    const parsed = onboardingTelemetryEventSchema.parse(payload);
    rawServerEvents.push(parsed);
    const { occurredAt: _occurredAt, ...withoutTimestamp } = parsed;
    sentServerEvents.push(withoutTimestamp);
  });
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  resetProductAnalyticsForTest();
  resetOnboardingTelemetryForTest();
});

describe("browser product events", () => {
  it("captures nothing when browser analytics is off", async () => {
    captureProductAnalyticsEvent("ui_interaction", { surface: "test" });
    await flush();
    expect(client.capture).not.toHaveBeenCalled();
  });

  it("holds events captured before startProductAnalytics and flushes them once posthog-js loads", async () => {
    captureProductAnalyticsEvent("early_event", { step: "create_agent" });
    startProductAnalytics(config, { load, schedule });
    expect(client.capture).not.toHaveBeenCalled();
    scheduled!();
    await flush();
    expect(client.capture).toHaveBeenCalledTimes(1);
    expect(client.capture).toHaveBeenCalledWith(
      "early_event",
      { step: "create_agent" },
      { timestamp: expect.any(Date) },
    );
  });

  it("holds events from before posthog-js loads and sends them with their own time", async () => {
    startProductAnalytics(config, { load, schedule });
    captureProductAnalyticsEvent("onboarding_opened", { step: "create_agent" });
    expect(client.capture).not.toHaveBeenCalled();
    scheduled!();
    await flush();
    expect(client.capture).toHaveBeenCalledTimes(1);
    expect(client.capture).toHaveBeenCalledWith(
      "onboarding_opened",
      { step: "create_agent" },
      { timestamp: expect.any(Date) },
    );
  });

  it("bounds the pre-load queue to 50 events", async () => {
    startProductAnalytics(config, { load, schedule });
    for (let index = 0; index < 50; index++) {
      captureProductAnalyticsEvent("onboarding_step_viewed", { step: "create_agent" });
    }
    captureProductAnalyticsEvent("onboarding_step_viewed", { step: "review" });
    scheduled!();
    await flush();
    expect(client.capture).toHaveBeenCalledTimes(50);
    expect(capturedBrowser()).not.toContainEqual(["onboarding_step_viewed", { step: "review" }]);
  });

  it("drops held events on a person change before posthog-js loads", async () => {
    setProductAnalyticsUser({ id: "user-1", email: null, name: null });
    startProductAnalytics(config, { load, schedule });
    captureProductAnalyticsEvent("onboarding_opened", { step: "create_agent" });
    setProductAnalyticsUser(null);
    setProductAnalyticsUser({ id: "user-2", email: null, name: null });
    captureProductAnalyticsEvent("onboarding_opened", { step: "connect_model" });
    scheduled!();
    await flush();
    expect(capturedBrowser()).toEqual([["onboarding_opened", { step: "connect_model" }]]);
    expect(client.identify).toHaveBeenCalledWith("user-2", {});
  });

  it("keeps held events when the same person is set again before posthog-js loads", async () => {
    setProductAnalyticsUser({ id: "user-1", email: null, name: null });
    startProductAnalytics(config, { load, schedule });
    captureProductAnalyticsEvent("onboarding_opened", { step: "create_agent" });
    setProductAnalyticsUser({ id: "user-1", email: "jane@example.com", name: null });
    scheduled!();
    await flush();
    expect(capturedBrowser()).toEqual([["onboarding_opened", { step: "create_agent" }]]);
  });
});

describe("server-side onboarding funnel events", () => {
  function renderWizard(initial: { open: boolean; step: number }) {
    return renderHook(
      (props: { open: boolean; step: number; connectOutcome: OnboardingAnalyticsOutcome }) =>
        useOnboardingAnalytics(props),
      { initialProps: { ...initial, connectOutcome: "subscription" as OnboardingAnalyticsOutcome } },
    );
  }

  it("sends each wizard transition server-side (never via posthog-js), including Step 1 name_org -> Step 3 create_agent", () => {
    const wizard = renderWizard({ open: false, step: 1 });
    wizard.rerender({ open: true, step: 1, connectOutcome: "subscription" });
    act(() => wizard.result.current.opened(1, 1, { source: "manual", isMobile: false }));
    wizard.rerender({ open: true, step: 3, connectOutcome: "subscription" });
    wizard.rerender({ open: true, step: 3, connectOutcome: "subscription" });
    wizard.rerender({ open: true, step: 4, connectOutcome: "subscription" });
    wizard.rerender({ open: true, step: 4, connectOutcome: "api_key" });
    wizard.rerender({ open: true, step: 5, connectOutcome: "api_key" });
    captureOnboardingStepCompleted("review");
    captureOnboardingStepCompleted("launch", "succeeded");
    act(() => wizard.result.current.finished());
    wizard.rerender({ open: false, step: 1, connectOutcome: "subscription" });

    expect(client.capture).not.toHaveBeenCalled();
    expect(sentServerEvents).toEqual([
      { event: "onboarding_opened", step: "name_org", source: "manual", isMobile: false },
      { event: "onboarding_step_viewed", step: "name_org" },
      { event: "onboarding_step_completed", step: "name_org" },
      { event: "onboarding_step_viewed", step: "create_agent" },
      { event: "onboarding_step_completed", step: "create_agent" },
      { event: "onboarding_step_viewed", step: "connect_model" },
      { event: "onboarding_step_completed", step: "connect_model", outcome: "api_key" },
      { event: "onboarding_step_viewed", step: "review" },
      { event: "onboarding_step_completed", step: "review" },
      { event: "onboarding_step_completed", step: "launch", outcome: "succeeded" },
    ]);
  });

  it("does not count a stale step from the opening render as a view", () => {
    const wizard = renderWizard({ open: true, step: 5 });
    act(() => wizard.result.current.opened(3, 5));
    wizard.rerender({ open: true, step: 5, connectOutcome: "subscription" });
    wizard.rerender({ open: true, step: 3, connectOutcome: "subscription" });

    expect(sentServerEvents).toEqual([
      { event: "onboarding_opened", step: "create_agent" },
      { event: "onboarding_step_viewed", step: "create_agent" },
    ]);
  });

  it("stamps strictly increasing occurredAt timestamps on same-tick events to prevent funnel ordering races", () => {
    const fixedNow = Date.parse("2026-12-08T12:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const wizard = renderWizard({ open: true, step: 3 });
      act(() => wizard.result.current.opened(3, 3));
      wizard.rerender({ open: true, step: 4, connectOutcome: "subscription" });

      expect(rawServerEvents.map((e) => e.event)).toEqual([
        "onboarding_opened",
        "onboarding_step_viewed",
        "onboarding_step_completed",
        "onboarding_step_viewed",
      ]);
      const timestamps = rawServerEvents.map((e) => Date.parse(e.occurredAt!));
      expect(timestamps).toEqual([
        fixedNow,
        fixedNow + 1,
        fixedNow + 2,
        fixedNow + 3,
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("captures a dismissal once and a reopen as a new session", () => {
    const wizard = renderWizard({ open: true, step: 4 });
    act(() => wizard.result.current.opened(4, 4));
    act(() => wizard.result.current.opened(4, 4));
    act(() => wizard.result.current.dismissed(4));
    act(() => wizard.result.current.dismissed(4));
    wizard.rerender({ open: false, step: 1, connectOutcome: "subscription" });
    wizard.rerender({ open: true, step: 1, connectOutcome: "subscription" });
    act(() => wizard.result.current.opened(3, 1));

    expect(sentServerEvents).toEqual([
      { event: "onboarding_opened", step: "connect_model" },
      { event: "onboarding_step_viewed", step: "connect_model" },
      { event: "onboarding_dismissed", step: "connect_model", method: "close_button" },
      { event: "onboarding_opened", step: "create_agent" },
      { event: "onboarding_step_viewed", step: "create_agent" },
    ]);
  });

  it("captures a dismissal when the wizard closes before launch", () => {
    const wizard = renderWizard({ open: true, step: 3 });
    act(() => wizard.result.current.opened(3, 3));
    wizard.rerender({ open: true, step: 4, connectOutcome: "subscription" });
    wizard.rerender({ open: false, step: 1, connectOutcome: "subscription" });
    wizard.rerender({ open: false, step: 1, connectOutcome: "subscription" });

    expect(sentServerEvents).toEqual([
      { event: "onboarding_opened", step: "create_agent" },
      { event: "onboarding_step_viewed", step: "create_agent" },
      { event: "onboarding_step_completed", step: "create_agent" },
      { event: "onboarding_step_viewed", step: "connect_model" },
      { event: "onboarding_dismissed", step: "connect_model", method: "unmount" },
    ]);
  });

  it("captures structured onboarding failures and drops unsafe provider strings", () => {
    captureOnboardingStepFailed({
      step: "connect_model",
      reason: "api_key_save_failed",
      provider: "Anthropic",
      method: "api_key",
    });
    captureOnboardingStepFailed({
      step: "connect_model",
      reason: "subscription_login_failed",
      provider: "secret token=sk-123",
      method: "subscription",
    });
    captureOnboardingStepFailed({
      step: "launch",
      reason: "greeting_failed",
    });
    expect(sentServerEvents).toEqual([
      { event: "onboarding_step_failed", step: "connect_model", reason: "api_key_save_failed", provider: "anthropic", method: "api_key" },
      { event: "onboarding_step_failed", step: "connect_model", reason: "subscription_login_failed", method: "subscription" },
      { event: "onboarding_step_failed", step: "launch", reason: "greeting_failed" },
    ]);
  });

  it("captures granular onboarding interaction events matching the server schema", () => {
    const companyId = "11111111-1111-4111-8111-111111111111";
    captureOnboardingWorkspaceLoaded({
      companyId,
      hasCompany: true,
      hasAgent: false,
      willAutoOpen: true,
      isMobile: false,
    });
    captureOnboardingStepSubmitted({ step: "create_agent", via: "button", companyId });
    captureOnboardingStepNavigated({
      fromStep: "connect_model",
      toStep: "create_agent",
      direction: "back",
      via: "back_button",
      companyId,
    });
    captureOnboardingMobileHandoffAction({ action: "copy_link", companyId });
    captureOnboardingTrialCtaClicked({ companyId });
    captureOnboardingModelSourceSelected({
      adapterType: "claude_local",
      provider: "anthropic",
      credentialMode: "subscription",
      companyId,
    });
    captureOnboardingCredentialModeSwitched({
      fromMode: "subscription",
      toMode: "api_key",
      adapterType: "claude_local",
      companyId,
    });
    captureOnboardingOAuthProgress({
      stage: "auth_link_opened",
      provider: "anthropic",
      adapterType: "claude_local",
      phase: "ready",
      companyId,
    });
    captureOnboardingApiKeySubmitted({
      provider: "anthropic",
      adapterType: "claude_local",
      usedSavedKey: false,
      companyId,
    });
    captureOnboardingAdvancedToggled({ adapterType: "claude_local", open: true, companyId });
    captureOnboardingLaunchClicked({
      adapterType: "claude_local",
      provider: "anthropic",
      outcome: "subscription",
      companyId,
    });
    captureAgentChatMessageSent("onboarding_chat", { companyId });
    captureAgentChatMessageSent("agent_chat");

    expect(sentServerEvents.map((e) => e.event)).toEqual([
      "onboarding_workspace_loaded",
      "onboarding_step_submitted",
      "onboarding_step_navigated",
      "onboarding_mobile_handoff_action",
      "onboarding_trial_cta_clicked",
      "onboarding_model_source_selected",
      "onboarding_credential_mode_switched",
      "onboarding_oauth_progress",
      "onboarding_api_key_submitted",
      "onboarding_advanced_toggled",
      "onboarding_launch_clicked",
      "agent_chat_message_sent",
      "agent_chat_message_sent",
    ]);
  });

  it("blocksAgentCreate flags fail results and warn/pass results with missing-auth checks", () => {
    const base = {
      adapterType: "codex_local",
      testedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(blocksAgentCreate({ ...base, status: "fail", checks: [] })).toBe(true);
    expect(
      blocksAgentCreate({
        ...base,
        status: "warn",
        checks: [{ code: ADAPTER_AUTH_MISSING_CHECK_CODE, level: "warn", message: "Auth required" }],
      }),
    ).toBe(true);
    expect(
      blocksAgentCreate({
        ...base,
        status: "pass",
        checks: [{ code: ADAPTER_AUTH_MISSING_CHECK_CODE, level: "warn", message: "Auth required" }],
      }),
    ).toBe(true);
    expect(
      blocksAgentCreate({
        ...base,
        status: "warn",
        checks: [{ code: "other_warning", level: "warn", message: "Non-blocking warning" }],
      }),
    ).toBe(false);
    expect(blocksAgentCreate({ ...base, status: "pass", checks: [] })).toBe(false);
  });

  it("isReportableAdapterLoginFailure covers start/poll/timeout failures and excludes cancellation and retries", () => {
    expect(isReportableAdapterLoginFailure({ active: true, retrying: false, status: "failed", hasFailure: true })).toBe(true);
    expect(isReportableAdapterLoginFailure({ active: true, retrying: false, status: "timed_out", hasFailure: true })).toBe(true);
    expect(isReportableAdapterLoginFailure({ active: true, retrying: false, status: undefined, hasFailure: true })).toBe(true);
    expect(isReportableAdapterLoginFailure({ active: true, retrying: false, status: "cancelled", hasFailure: true })).toBe(false);
    expect(isReportableAdapterLoginFailure({ active: true, retrying: true, status: "failed", hasFailure: true })).toBe(false);
    expect(isReportableAdapterLoginFailure({ active: false, retrying: false, status: "failed", hasFailure: true })).toBe(false);
    expect(isReportableAdapterLoginFailure({ active: true, retrying: false, status: "waiting_for_user", hasFailure: false })).toBe(false);
  });
});

describe("browser onboarding telemetry DOM bridge", () => {
  it("dispatches cancelable paperclip:onboarding-telemetry and suppresses /api/onboarding/telemetry when claimed via preventDefault()", () => {
    resetOnboardingTelemetryForTest();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const received: Array<{
      event: string;
      companyId?: string;
      properties: Record<string, string | number | boolean>;
      occurredAt?: string;
    }> = [];
    const listener = (rawEvent: Event) => {
      rawEvent.preventDefault();
      const custom = rawEvent as CustomEvent<{
        event: string;
        companyId?: string;
        properties: Record<string, string | number | boolean>;
        occurredAt?: string;
      }>;
      received.push(custom.detail);
    };
    window.addEventListener("paperclip:onboarding-telemetry", listener);
    try {
      captureOnboardingStepCompleted("connect_model", "subscription", {
        companyId: "11111111-1111-4111-8111-111111111111",
        provider: "Anthropic",
        adapterType: "claude_local",
      });
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({
        event: "onboarding_step_completed",
        companyId: "11111111-1111-4111-8111-111111111111",
        properties: {
          step: "connect_model",
          outcome: "subscription",
          provider: "anthropic",
          adapter_type: "claude_local",
        },
        occurredAt: expect.any(String),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("paperclip:onboarding-telemetry", listener);
      vi.unstubAllGlobals();
    }
  });

  it("falls back to POST /api/onboarding/telemetry when no listener calls preventDefault()", () => {
    resetOnboardingTelemetryForTest();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: { "X-Paperclip-Telemetry-Delivered": "1" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const observed: string[] = [];
    const passiveListener = (rawEvent: Event) => {
      const custom = rawEvent as CustomEvent<{ event: string }>;
      observed.push(custom.detail.event);
    };
    window.addEventListener("paperclip:onboarding-telemetry", passiveListener);
    try {
      captureOnboardingStepSubmitted({ step: "create_agent", via: "button" });
      expect(observed).toEqual(["onboarding_step_submitted"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/onboarding/telemetry",
        expect.objectContaining({
          method: "POST",
          credentials: "include",
        }),
      );
    } finally {
      window.removeEventListener("paperclip:onboarding-telemetry", passiveListener);
      vi.unstubAllGlobals();
    }
  });
});
