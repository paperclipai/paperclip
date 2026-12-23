import { useCallback, useEffect, useRef } from "react";
import {
  ONBOARDING_TELEMETRY_EVENTS,
  aiProviderForAdapterType,
  onboardingTelemetryEventToPostHogProperties,
  type AgentChatSurface,
  type OnboardingAnalyticsOutcome,
  type OnboardingAnalyticsStep,
  type OnboardingCredentialMode,
  type OnboardingDismissMethod,
  type OnboardingFailureReason,
  type OnboardingMobileHandoffAction,
  type OnboardingOAuthStage,
  type OnboardingOpenSource,
  type OnboardingTelemetryEventInput,
  type OnboardingWorkspaceSkipReason,
} from "@paperclipai/shared";
import { captureConnectionError } from "./connection-error-analytics";
import { captureProductAnalyticsEvent } from "./product-analytics";

export const ONBOARDING_ANALYTICS_EVENTS = ONBOARDING_TELEMETRY_EVENTS;

export type {
  AgentChatSurface,
  OnboardingAnalyticsOutcome,
  OnboardingAnalyticsStep,
  OnboardingCredentialMode,
  OnboardingDismissMethod,
  OnboardingFailureReason,
  OnboardingMobileHandoffAction,
  OnboardingOAuthStage,
  OnboardingOpenSource,
  OnboardingTelemetryEventInput,
  OnboardingWorkspaceSkipReason,
};

const SAFE_SLUG = /^[a-z0-9_-]{1,48}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WIZARD_STEPS: Record<number, OnboardingAnalyticsStep> = {
  1: "name_org",
  3: "create_agent",
  4: "connect_model",
  5: "review",
};

const WIZARD_STEP_ORDER: Record<number, number> = {
  1: 0,
  3: 1,
  4: 2,
  5: 3,
};

export type OnboardingTelemetrySender = (payload: OnboardingTelemetryEventInput) => void;

function fallbackToBrowserAnalytics(payload: OnboardingTelemetryEventInput): void {
  const props = onboardingTelemetryEventToPostHogProperties(payload);
  const stringProps: Record<string, string> = {};
  for (const [key, value] of Object.entries(props)) {
    stringProps[key] = String(value);
  }
  captureProductAnalyticsEvent(payload.event, stringProps);
}

function defaultSendOnboardingTelemetry(payload: OnboardingTelemetryEventInput): void {
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    try {
      const properties = onboardingTelemetryEventToPostHogProperties(payload);
      const event = new CustomEvent("paperclip:onboarding-telemetry", {
        detail: {
          event: payload.event,
          ...(payload.companyId ? { companyId: payload.companyId } : {}),
          properties,
          ...(payload.occurredAt ? { occurredAt: payload.occurredAt } : {}),
        },
        cancelable: true,
      });
      window.dispatchEvent(event);
      if (event.defaultPrevented) return;
    } catch {
      // Best-effort bridge dispatch must never interrupt onboarding.
    }
  }
  if (typeof fetch !== "function") return;
  try {
    void fetch("/api/onboarding/telemetry", {
      method: "POST",
      credentials: "include",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((res) => {
        // Only fall back to browser posthog-js when the server explicitly
        // reports direct server-side delivery is inactive (e.g.
        // PAPERCLIP_POSTHOG_DIRECT=0 with browser analytics enabled).
        if (res.ok && res.headers.get("X-Paperclip-Telemetry-Delivered") === "0") {
          fallbackToBrowserAnalytics(payload);
        }
      })
      .catch(() => {
        // Best-effort analytics must never interrupt onboarding.
      });
  } catch {
    // Best-effort analytics must never interrupt onboarding.
  }
}

let sender: OnboardingTelemetrySender = defaultSendOnboardingTelemetry;
let lastOccurredAtMs = 0;

function nextMonotonicOccurredAt(): string {
  const nextMs = Math.max(Date.now(), lastOccurredAtMs + 1);
  lastOccurredAtMs = nextMs;
  return new Date(nextMs).toISOString();
}

export function setOnboardingTelemetrySenderForTest(next: OnboardingTelemetrySender): void {
  sender = next;
}

export function resetOnboardingTelemetryForTest(): void {
  sender = defaultSendOnboardingTelemetry;
  lastOccurredAtMs = 0;
}

function sendEvent(payload: OnboardingTelemetryEventInput): void {
  sender({
    ...payload,
    occurredAt: payload.occurredAt ?? nextMonotonicOccurredAt(),
  });
}

function normalizeSlug(value?: string | null): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && SAFE_SLUG.test(normalized) ? normalized : undefined;
}

function normalizeCompanyId(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && UUID_RE.test(trimmed) ? trimmed : undefined;
}

export function onboardingAnalyticsStepFor(wizardStep: number): OnboardingAnalyticsStep | null {
  return WIZARD_STEPS[wizardStep] ?? null;
}

export function captureOnboardingWorkspaceLoaded(input: {
  companyId?: string | null;
  hasCompany: boolean;
  hasAgent: boolean;
  willAutoOpen: boolean;
  skipReason?: OnboardingWorkspaceSkipReason;
  isMobile?: boolean;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.workspaceLoaded,
    ...(companyId ? { companyId } : {}),
    hasCompany: input.hasCompany,
    hasAgent: input.hasAgent,
    willAutoOpen: input.willAutoOpen,
    ...(input.skipReason ? { skipReason: input.skipReason } : {}),
    ...(typeof input.isMobile === "boolean" ? { isMobile: input.isMobile } : {}),
  });
}

export function captureOnboardingStepSubmitted(input: {
  step: OnboardingAnalyticsStep;
  companyId?: string | null;
  via?: "button" | "enter";
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.stepSubmitted,
    ...(companyId ? { companyId } : {}),
    step: input.step,
    ...(input.via ? { via: input.via } : {}),
  });
}

export function captureOnboardingStepCompleted(
  step: OnboardingAnalyticsStep,
  outcome?: OnboardingAnalyticsOutcome,
  meta?: {
    companyId?: string | null;
    provider?: string | null;
    adapterType?: string | null;
    role?: string | null;
  },
): void {
  const companyId = normalizeCompanyId(meta?.companyId);
  const provider = normalizeSlug(meta?.provider);
  const adapterType = normalizeSlug(meta?.adapterType);
  const role = normalizeSlug(meta?.role);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.stepCompleted,
    ...(companyId ? { companyId } : {}),
    step,
    ...(outcome ? { outcome } : {}),
    ...(provider ? { provider } : {}),
    ...(adapterType ? { adapterType } : {}),
    ...(role ? { role } : {}),
  });
}

export function captureOnboardingStepFailed(input: {
  step: OnboardingAnalyticsStep;
  reason: OnboardingFailureReason;
  companyId?: string | null;
  provider?: string | null;
  adapterType?: string | null;
  method?: OnboardingCredentialMode;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  const provider = normalizeSlug(input.provider);
  const adapterType = normalizeSlug(input.adapterType);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.stepFailed,
    ...(companyId ? { companyId } : {}),
    step: input.step,
    reason: input.reason,
    ...(provider ? { provider } : {}),
    ...(adapterType ? { adapterType } : {}),
    ...(input.method ? { method: input.method } : {}),
  });
  if (
    input.step === "connect_model" ||
    input.reason === "subscription_login_failed" ||
    input.reason === "api_key_save_failed" ||
    input.reason === "api_key_rejected" ||
    input.reason === "environment_test_failed"
  ) {
    captureConnectionError({
      companyId,
      connectorKind: "ai_model",
      connectorKey: provider ?? aiProviderForAdapterType(adapterType),
      adapterType,
      authMethod:
        input.method === "api_key" || input.reason === "api_key_save_failed" || input.reason === "api_key_rejected"
          ? "api_key"
          : adapterType === "claude_local"
            ? "setup_token"
            : "device_login",
      stage:
        input.reason === "api_key_rejected" || input.reason === "environment_test_failed"
          ? "verify"
          : input.reason === "api_key_save_failed"
            ? "save"
            : "callback",
      flow: "onboarding",
      errorCode: input.reason,
    });
  }
}

export function captureOnboardingStepNavigated(input: {
  fromStep: OnboardingAnalyticsStep;
  toStep: OnboardingAnalyticsStep;
  direction: "back" | "jump";
  via: "back_button" | "step_indicator";
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.stepNavigated,
    ...(companyId ? { companyId } : {}),
    fromStep: input.fromStep,
    toStep: input.toStep,
    direction: input.direction,
    via: input.via,
  });
}

export function captureOnboardingMobileHandoffAction(input: {
  action: OnboardingMobileHandoffAction;
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.mobileHandoffAction,
    ...(companyId ? { companyId } : {}),
    action: input.action,
  });
}

export function captureOnboardingTrialCtaClicked(input?: {
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input?.companyId);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.trialCtaClicked,
    ...(companyId ? { companyId } : {}),
    surface: "onboarding_wizard",
  });
}

export function captureOnboardingModelSourceSelected(input: {
  adapterType: string;
  provider?: string | null;
  credentialMode: OnboardingCredentialMode;
  companyId?: string | null;
}): void {
  const adapterType = normalizeSlug(input.adapterType);
  if (!adapterType) return;
  const companyId = normalizeCompanyId(input.companyId);
  const provider = normalizeSlug(input.provider);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.modelSourceSelected,
    ...(companyId ? { companyId } : {}),
    adapterType,
    ...(provider ? { provider } : {}),
    credentialMode: input.credentialMode,
  });
}

export function captureOnboardingCredentialModeSwitched(input: {
  fromMode: OnboardingCredentialMode;
  toMode: OnboardingCredentialMode;
  adapterType?: string | null;
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  const adapterType = normalizeSlug(input.adapterType);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.credentialModeSwitched,
    ...(companyId ? { companyId } : {}),
    fromMode: input.fromMode,
    toMode: input.toMode,
    ...(adapterType ? { adapterType } : {}),
  });
}

export function captureOnboardingOAuthProgress(input: {
  stage: OnboardingOAuthStage;
  provider?: string | null;
  adapterType?: string | null;
  phase?: string | null;
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  const provider = normalizeSlug(input.provider);
  const adapterType = normalizeSlug(input.adapterType);
  const phase = normalizeSlug(input.phase);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.oauthProgress,
    ...(companyId ? { companyId } : {}),
    stage: input.stage,
    ...(provider ? { provider } : {}),
    ...(adapterType ? { adapterType } : {}),
    ...(phase ? { phase } : {}),
  });
}

export function captureOnboardingApiKeySubmitted(input: {
  provider?: string | null;
  adapterType?: string | null;
  usedSavedKey: boolean;
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  const provider = normalizeSlug(input.provider);
  const adapterType = normalizeSlug(input.adapterType);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.apiKeySubmitted,
    ...(companyId ? { companyId } : {}),
    ...(provider ? { provider } : {}),
    ...(adapterType ? { adapterType } : {}),
    usedSavedKey: input.usedSavedKey,
  });
}

export function captureOnboardingAdvancedToggled(input: {
  adapterType?: string | null;
  open: boolean;
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  const adapterType = normalizeSlug(input.adapterType);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.advancedToggled,
    ...(companyId ? { companyId } : {}),
    ...(adapterType ? { adapterType } : {}),
    open: input.open,
  });
}

export function captureOnboardingLaunchClicked(input: {
  adapterType?: string | null;
  provider?: string | null;
  outcome?: OnboardingAnalyticsOutcome;
  companyId?: string | null;
}): void {
  const companyId = normalizeCompanyId(input.companyId);
  const adapterType = normalizeSlug(input.adapterType);
  const provider = normalizeSlug(input.provider);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.launchClicked,
    ...(companyId ? { companyId } : {}),
    ...(adapterType ? { adapterType } : {}),
    ...(provider ? { provider } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
  });
}

export function captureAgentChatMessageSent(
  surface: AgentChatSurface,
  meta?: { companyId?: string | null; chatId?: string; messageId?: string },
): void {
  const companyId = normalizeCompanyId(meta?.companyId);
  sendEvent({
    event: ONBOARDING_TELEMETRY_EVENTS.chatMessageSent,
    ...(meta?.chatId && UUID_RE.test(meta.chatId) ? { chatId: meta.chatId } : {}),
    ...(meta?.messageId && UUID_RE.test(meta.messageId) ? { messageId: meta.messageId } : {}),
    ...(companyId ? { companyId } : {}),
    surface,
  });
}

export function useOnboardingAnalytics(input: {
  open: boolean;
  step: number;
  connectOutcome: OnboardingAnalyticsOutcome;
  companyId?: string | null;
  provider?: string | null;
  adapterType?: string | null;
  role?: string | null;
  connectPhase?: string | null;
  hadError?: boolean;
  stepViewMeta?: {
    cloudTrialAvailable?: boolean;
    mobileHandoffShown?: boolean;
    savedKeysCount?: number;
    hasExistingSubscription?: boolean;
  };
}) {
  const session = useRef<{ pendingStep: number | null; viewedStep: number } | null>(null);
  const latest = useRef(input);
  latest.current = input;

  const emitStepViewed = useCallback(
    (step: OnboardingAnalyticsStep, companyIdOverride?: string | null) => {
      const companyId = normalizeCompanyId(
        companyIdOverride !== undefined ? companyIdOverride : latest.current.companyId,
      );
      const meta = step === "connect_model" ? latest.current.stepViewMeta : undefined;
      sendEvent({
        event: ONBOARDING_TELEMETRY_EVENTS.stepViewed,
        ...(companyId ? { companyId } : {}),
        step,
        ...(meta && typeof meta.cloudTrialAvailable === "boolean"
          ? { cloudTrialAvailable: meta.cloudTrialAvailable }
          : {}),
        ...(meta && typeof meta.mobileHandoffShown === "boolean"
          ? { mobileHandoffShown: meta.mobileHandoffShown }
          : {}),
        ...(meta && typeof meta.savedKeysCount === "number"
          ? { savedKeysCount: meta.savedKeysCount }
          : {}),
        ...(meta && typeof meta.hasExistingSubscription === "boolean"
          ? { hasExistingSubscription: meta.hasExistingSubscription }
          : {}),
      });
    },
    [],
  );

  const opened = useCallback(
    (
      entryStep: number,
      renderedStep: number,
      meta?: {
        companyId?: string | null;
        source?: OnboardingOpenSource;
        isMobile?: boolean;
        resumedDraft?: boolean;
        hasExistingCompany?: boolean;
      },
    ) => {
      if (session.current) return;
      session.current = {
        pendingStep: entryStep === renderedStep ? null : entryStep,
        viewedStep: entryStep,
      };
      const step = onboardingAnalyticsStepFor(entryStep);
      const resolvedCompanyId =
        meta?.companyId !== undefined ? meta.companyId : latest.current.companyId;
      const companyId = normalizeCompanyId(resolvedCompanyId);
      sendEvent({
        event: ONBOARDING_TELEMETRY_EVENTS.opened,
        ...(companyId ? { companyId } : {}),
        ...(step ? { step } : {}),
        ...(meta?.source ? { source: meta.source } : {}),
        ...(typeof meta?.isMobile === "boolean" ? { isMobile: meta.isMobile } : {}),
        ...(typeof meta?.resumedDraft === "boolean" ? { resumedDraft: meta.resumedDraft } : {}),
        ...(typeof meta?.hasExistingCompany === "boolean"
          ? { hasExistingCompany: meta.hasExistingCompany }
          : {}),
      });
      if (step) emitStepViewed(step, resolvedCompanyId);
    },
    [emitStepViewed],
  );

  const dismissed = useCallback((step: number, method: OnboardingDismissMethod = "close_button") => {
    if (!session.current) return;
    session.current = null;
    const companyId = normalizeCompanyId(latest.current.companyId);
    const analyticsStep = onboardingAnalyticsStepFor(step);
    const connectPhase = normalizeSlug(latest.current.connectPhase);
    sendEvent({
      event: ONBOARDING_TELEMETRY_EVENTS.dismissed,
      ...(companyId ? { companyId } : {}),
      ...(analyticsStep ? { step: analyticsStep } : {}),
      ...(analyticsStep === "connect_model" && connectPhase ? { connectPhase } : {}),
      ...(typeof latest.current.hadError === "boolean" ? { hadError: latest.current.hadError } : {}),
      method,
    });
  }, []);

  const finished = useCallback(() => {
    session.current = null;
  }, []);

  const { open, step } = input;
  useEffect(() => {
    const current = session.current;
    if (!open) {
      if (current) dismissed(current.viewedStep, "unmount");
      return;
    }
    if (!current) return;
    if (current.pendingStep !== null) {
      if (step !== current.pendingStep) return;
      current.pendingStep = null;
    }
    const previous = current.viewedStep;
    if (previous === step) return;
    current.viewedStep = step;
    const previousStep = onboardingAnalyticsStepFor(previous);
    const prevOrder = WIZARD_STEP_ORDER[previous];
    const nextOrder = WIZARD_STEP_ORDER[step];
    if (previousStep && prevOrder !== undefined && nextOrder !== undefined && nextOrder === prevOrder + 1) {
      const ctx = latest.current;
      captureOnboardingStepCompleted(
        previousStep,
        previousStep === "connect_model" ? ctx.connectOutcome : undefined,
        {
          companyId: ctx.companyId,
          ...(previousStep === "create_agent" ? { role: ctx.role } : {}),
          ...(previousStep === "connect_model"
            ? { provider: ctx.provider, adapterType: ctx.adapterType }
            : {}),
        },
      );
    }
    const viewed = onboardingAnalyticsStepFor(step);
    if (viewed) emitStepViewed(viewed);
  }, [open, step, dismissed, emitStepViewed]);

  return { opened, dismissed, finished };
}
