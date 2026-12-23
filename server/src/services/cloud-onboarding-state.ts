import {
  DEFAULT_ONBOARDING_VARIANT,
  FREE_INFERENCE_ONBOARDING_VARIANT,
  normalizeOnboardingVariant,
  type OnboardingVariant,
} from "@paperclipai/shared";
import type { CloudInstanceEnv } from "./cloud-instance.js";

/**
 * Process-scoped resolved state for Cloud onboarding and starter-inference
 * settings.
 *
 * `instance-settings.ts`, `cloud-trial-key-store.ts`, `cloud-trial-status.ts`,
 * and `routes/auth.ts` update this whenever the effective onboarding variant or
 * experimental settings are resolved (including control-plane
 * `/v1/tenant/onboarding-config` responses and database overrides), while
 * server telemetry reads it so exposure events and runtime behavior stay
 * aligned on the active variant/cohort.
 *
 * Kept in its own leaf module (separate from `telemetry.ts`) so existing tests
 * that mock `../telemetry.js` never break on an unmocked export.
 */
let resolvedCloudTrialInferenceEnabled: boolean | null = null;
let resolvedOnboardingVariant: OnboardingVariant | null = null;

export type CloudTrialInferenceCohort = "treatment" | "control";

export function cloudTrialInferenceCohort(enabled: boolean): CloudTrialInferenceCohort {
  return enabled ? "treatment" : "control";
}

export function setResolvedCloudTrialInferenceEnabled(enabled: boolean): void {
  resolvedCloudTrialInferenceEnabled = enabled;
}

export function getResolvedCloudTrialInferenceEnabled(): boolean | null {
  return resolvedCloudTrialInferenceEnabled;
}

export function setResolvedOnboardingVariant(variant: OnboardingVariant): void {
  resolvedOnboardingVariant = normalizeOnboardingVariant(variant);
}

export function getResolvedOnboardingVariant(): OnboardingVariant | null {
  return resolvedOnboardingVariant;
}

export function resetResolvedCloudTrialInferenceEnabledForTests(): void {
  resolvedCloudTrialInferenceEnabled = null;
  resolvedOnboardingVariant = null;
}

function parseManagedConfigObject(env: CloudInstanceEnv): Record<string, unknown> | null {
  const raw = env.PAPERCLIP_MANAGED_CONFIG?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the synchronous onboarding variant from process state,
 * `PAPERCLIP_ONBOARDING_VARIANT`, `PAPERCLIP_MANAGED_CONFIG`, or legacy
 * `enableCloudTrialInference`. Defaults safely to `"baseline"` so self-hosted
 * and unflagged Cloud stacks never enter an experimental onboarding flow.
 */
export function resolveOnboardingVariant(env: CloudInstanceEnv = process.env): OnboardingVariant {
  if (env === process.env) {
    const resolved = getResolvedOnboardingVariant();
    if (resolved !== null) return resolved;
  }
  const envVariant = env.PAPERCLIP_ONBOARDING_VARIANT?.trim();
  if (envVariant) return normalizeOnboardingVariant(envVariant);

  const parsed = parseManagedConfigObject(env);
  const features =
    parsed?.features && typeof parsed.features === "object" && !Array.isArray(parsed.features)
      ? (parsed.features as Record<string, unknown>)
      : null;
  if (typeof parsed?.onboardingVariant === "string" && parsed.onboardingVariant.trim()) {
    return normalizeOnboardingVariant(parsed.onboardingVariant);
  }
  if (typeof features?.onboardingVariant === "string" && features.onboardingVariant.trim()) {
    return normalizeOnboardingVariant(features.onboardingVariant);
  }
  if (features?.enableCloudTrialInference === true) {
    return FREE_INFERENCE_ONBOARDING_VARIANT;
  }
  if (env === process.env && getResolvedCloudTrialInferenceEnabled() === true) {
    return FREE_INFERENCE_ONBOARDING_VARIANT;
  }
  return DEFAULT_ONBOARDING_VARIANT;
}
