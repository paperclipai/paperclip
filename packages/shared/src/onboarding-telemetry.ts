import { z } from "zod";

/**
 * Canonical onboarding funnel event names.
 *
 * Existing names (`onboarding_opened`, `onboarding_step_viewed`,
 * `onboarding_step_completed`, `onboarding_step_failed`, `onboarding_dismissed`,
 * `agent_chat_message_sent`) are preserved verbatim so existing PostHog
 * insights continue working seamlessly once emitted server-side.
 */
export const ONBOARDING_TELEMETRY_EVENTS = {
  workspaceLoaded: "onboarding_workspace_loaded",
  opened: "onboarding_opened",
  stepViewed: "onboarding_step_viewed",
  stepSubmitted: "onboarding_step_submitted",
  stepCompleted: "onboarding_step_completed",
  stepFailed: "onboarding_step_failed",
  stepNavigated: "onboarding_step_navigated",
  dismissed: "onboarding_dismissed",
  mobileHandoffAction: "onboarding_mobile_handoff_action",
  trialCtaClicked: "onboarding_trial_cta_clicked",
  modelSourceSelected: "onboarding_model_source_selected",
  credentialModeSwitched: "onboarding_credential_mode_switched",
  oauthProgress: "onboarding_oauth_progress",
  apiKeySubmitted: "onboarding_api_key_submitted",
  advancedToggled: "onboarding_advanced_toggled",
  launchClicked: "onboarding_launch_clicked",
  chatMessageSent: "agent_chat_message_sent",
} as const;

export const ONBOARDING_ANALYTICS_STEPS = [
  "name_org",
  "create_agent",
  "connect_model",
  "review",
  "launch",
] as const;
export type OnboardingAnalyticsStep = (typeof ONBOARDING_ANALYTICS_STEPS)[number];

export const ONBOARDING_ANALYTICS_OUTCOMES = [
  "subscription",
  "api_key",
  "cloud_trial",
  "succeeded",
  "failed",
] as const;
export type OnboardingAnalyticsOutcome = (typeof ONBOARDING_ANALYTICS_OUTCOMES)[number];

export const ONBOARDING_FAILURE_REASONS = [
  "company_create_failed",
  "api_key_save_failed",
  "api_key_rejected",
  "subscription_login_failed",
  "environment_test_failed",
  "agent_create_failed",
  "cloud_trial_failed",
  "launch_failed",
  "greeting_failed",
] as const;
export type OnboardingFailureReason = (typeof ONBOARDING_FAILURE_REASONS)[number];

export const AGENT_CHAT_SURFACES = ["onboarding_chat", "agent_chat"] as const;
export type AgentChatSurface = (typeof AGENT_CHAT_SURFACES)[number];

export const ONBOARDING_CREDENTIAL_MODES = ["subscription", "api_key"] as const;
export type OnboardingCredentialMode = (typeof ONBOARDING_CREDENTIAL_MODES)[number];

export const ONBOARDING_OPEN_SOURCES = [
  "auto_open",
  "route",
  "manual",
  "resume_draft",
] as const;
export type OnboardingOpenSource = (typeof ONBOARDING_OPEN_SOURCES)[number];

export const ONBOARDING_WORKSPACE_SKIP_REASONS = [
  "has_agent",
  "not_home_route",
  "already_offered",
  "no_company",
] as const;
export type OnboardingWorkspaceSkipReason = (typeof ONBOARDING_WORKSPACE_SKIP_REASONS)[number];

export const ONBOARDING_DISMISS_METHODS = [
  "close_button",
  "escape",
  "backdrop",
  "unmount",
] as const;
export type OnboardingDismissMethod = (typeof ONBOARDING_DISMISS_METHODS)[number];

export const ONBOARDING_MOBILE_HANDOFF_ACTIONS = [
  "shown",
  "expanded",
  "copy_link",
  "copy_link_manual",
  "dismissed",
] as const;
export type OnboardingMobileHandoffAction = (typeof ONBOARDING_MOBILE_HANDOFF_ACTIONS)[number];

export const ONBOARDING_OAUTH_STAGES = [
  "started",
  "auth_link_opened",
  "code_submitted",
  "connected",
  "retried",
  "abandoned",
] as const;
export type OnboardingOAuthStage = (typeof ONBOARDING_OAUTH_STAGES)[number];

const safeSlugSchema = z.string().regex(/^[a-z0-9_-]{1,48}$/);
const optionalCompanyIdSchema = z.string().uuid().optional();
const optionalOccurredAtSchema = z.string().datetime({ offset: true }).optional();

export const onboardingTelemetryEventSchema = z.discriminatedUnion("event", [
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.workspaceLoaded),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      hasCompany: z.boolean(),
      hasAgent: z.boolean(),
      willAutoOpen: z.boolean(),
      skipReason: z.enum(ONBOARDING_WORKSPACE_SKIP_REASONS).optional(),
      isMobile: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.opened),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      step: z.enum(ONBOARDING_ANALYTICS_STEPS).optional(),
      source: z.enum(ONBOARDING_OPEN_SOURCES).optional(),
      isMobile: z.boolean().optional(),
      resumedDraft: z.boolean().optional(),
      hasExistingCompany: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.stepViewed),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      step: z.enum(ONBOARDING_ANALYTICS_STEPS),
      cloudTrialAvailable: z.boolean().optional(),
      mobileHandoffShown: z.boolean().optional(),
      savedKeysCount: z.number().int().nonnegative().max(1000).optional(),
      hasExistingSubscription: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.stepSubmitted),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      step: z.enum(ONBOARDING_ANALYTICS_STEPS),
      via: z.enum(["button", "enter"]).optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.stepCompleted),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      step: z.enum(ONBOARDING_ANALYTICS_STEPS),
      outcome: z.enum(ONBOARDING_ANALYTICS_OUTCOMES).optional(),
      provider: safeSlugSchema.optional(),
      adapterType: safeSlugSchema.optional(),
      role: safeSlugSchema.optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.stepFailed),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      step: z.enum(ONBOARDING_ANALYTICS_STEPS),
      reason: z.enum(ONBOARDING_FAILURE_REASONS),
      provider: safeSlugSchema.optional(),
      adapterType: safeSlugSchema.optional(),
      method: z.enum(ONBOARDING_CREDENTIAL_MODES).optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.stepNavigated),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      fromStep: z.enum(ONBOARDING_ANALYTICS_STEPS),
      toStep: z.enum(ONBOARDING_ANALYTICS_STEPS),
      direction: z.enum(["back", "jump"]),
      via: z.enum(["back_button", "step_indicator"]),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.dismissed),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      step: z.enum(ONBOARDING_ANALYTICS_STEPS).optional(),
      connectPhase: safeSlugSchema.optional(),
      hadError: z.boolean().optional(),
      method: z.enum(ONBOARDING_DISMISS_METHODS).optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.mobileHandoffAction),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      action: z.enum(ONBOARDING_MOBILE_HANDOFF_ACTIONS),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.trialCtaClicked),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      surface: z.enum(["onboarding_wizard"]).default("onboarding_wizard"),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.modelSourceSelected),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      adapterType: safeSlugSchema,
      provider: safeSlugSchema.optional(),
      credentialMode: z.enum(ONBOARDING_CREDENTIAL_MODES),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.credentialModeSwitched),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      fromMode: z.enum(ONBOARDING_CREDENTIAL_MODES),
      toMode: z.enum(ONBOARDING_CREDENTIAL_MODES),
      adapterType: safeSlugSchema.optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.oauthProgress),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      stage: z.enum(ONBOARDING_OAUTH_STAGES),
      provider: safeSlugSchema.optional(),
      adapterType: safeSlugSchema.optional(),
      phase: safeSlugSchema.optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.apiKeySubmitted),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      provider: safeSlugSchema.optional(),
      adapterType: safeSlugSchema.optional(),
      usedSavedKey: z.boolean(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.advancedToggled),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      adapterType: safeSlugSchema.optional(),
      open: z.boolean(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.launchClicked),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      adapterType: safeSlugSchema.optional(),
      provider: safeSlugSchema.optional(),
      outcome: z.enum(ONBOARDING_ANALYTICS_OUTCOMES).optional(),
    })
    .strict(),
  z
    .object({
      event: z.literal(ONBOARDING_TELEMETRY_EVENTS.chatMessageSent),
      companyId: optionalCompanyIdSchema,
      occurredAt: optionalOccurredAtSchema,
      surface: z.enum(AGENT_CHAT_SURFACES),
      chatId: z.string().uuid().optional(),
      messageId: z.string().uuid().optional(),
    })
    .strict(),
]);

export type OnboardingTelemetryEventInput = z.infer<typeof onboardingTelemetryEventSchema>;

/**
 * Converts a validated onboarding telemetry payload into flat snake_case
 * analytics event properties (excluding `event` and `companyId`, which belong
 * to the event name and context respectively).
 */
export function onboardingTelemetryEventToAnalyticsProperties(
  input: OnboardingTelemetryEventInput,
): Record<string, string | number | boolean> {
  const props: Record<string, string | number | boolean> = {};
  const set = (key: string, value: string | number | boolean | undefined) => {
    if (value !== undefined) props[key] = value;
  };

  switch (input.event) {
    case ONBOARDING_TELEMETRY_EVENTS.workspaceLoaded:
      set("has_company", input.hasCompany);
      set("has_agent", input.hasAgent);
      set("will_auto_open", input.willAutoOpen);
      set("skip_reason", input.skipReason);
      set("is_mobile", input.isMobile);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.opened:
      set("step", input.step);
      set("source", input.source);
      set("is_mobile", input.isMobile);
      set("resumed_draft", input.resumedDraft);
      set("has_existing_company", input.hasExistingCompany);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.stepViewed:
      set("step", input.step);
      set("cloud_trial_available", input.cloudTrialAvailable);
      set("mobile_handoff_shown", input.mobileHandoffShown);
      set("saved_keys_count", input.savedKeysCount);
      set("has_existing_subscription", input.hasExistingSubscription);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.stepSubmitted:
      set("step", input.step);
      set("via", input.via);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.stepCompleted:
      set("step", input.step);
      set("outcome", input.outcome);
      set("provider", input.provider);
      set("adapter_type", input.adapterType);
      set("role", input.role);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.stepFailed:
      set("step", input.step);
      set("reason", input.reason);
      set("provider", input.provider);
      set("adapter_type", input.adapterType);
      set("method", input.method);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.stepNavigated:
      set("from_step", input.fromStep);
      set("to_step", input.toStep);
      set("direction", input.direction);
      set("via", input.via);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.dismissed:
      set("step", input.step);
      set("connect_phase", input.connectPhase);
      set("had_error", input.hadError);
      set("method", input.method);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.mobileHandoffAction:
      set("action", input.action);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.trialCtaClicked:
      set("surface", input.surface);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.modelSourceSelected:
      set("adapter_type", input.adapterType);
      set("provider", input.provider);
      set("credential_mode", input.credentialMode);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.credentialModeSwitched:
      set("from_mode", input.fromMode);
      set("to_mode", input.toMode);
      set("adapter_type", input.adapterType);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.oauthProgress:
      set("stage", input.stage);
      set("provider", input.provider);
      set("adapter_type", input.adapterType);
      set("phase", input.phase);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.apiKeySubmitted:
      set("provider", input.provider);
      set("adapter_type", input.adapterType);
      set("used_saved_key", input.usedSavedKey);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.advancedToggled:
      set("adapter_type", input.adapterType);
      set("open", input.open);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.launchClicked:
      set("adapter_type", input.adapterType);
      set("provider", input.provider);
      set("outcome", input.outcome);
      break;
    case ONBOARDING_TELEMETRY_EVENTS.chatMessageSent:
      set("surface", input.surface);
      set("chat_id", input.chatId);
      set("message_id", input.messageId);
      break;
  }

  return props;
}
