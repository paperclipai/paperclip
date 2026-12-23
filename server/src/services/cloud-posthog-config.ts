import {
  DEFAULT_ONBOARDING_VARIANT,
  FREE_INFERENCE_ONBOARDING_VARIANT,
  ONBOARDING_FLOW_FLAG_KEY,
  isFreeInferenceOnboardingVariant,
  normalizeOnboardingVariant,
  type OnboardingVariant,
} from "@paperclipai/shared";
import { isCloudManagedInstance, type CloudInstanceEnv } from "./cloud-instance.js";
import { runtimePublicOrigin } from "./cloud-runtime-identity.js";
import {
  getResolvedCloudTrialInferenceEnabled,
  getResolvedOnboardingVariant,
} from "./cloud-posthog-cohort.js";

/**
 * PostHog experiment / feature flag key for the Cloud starter-inference A/B test
 * (legacy binary flag kept for backwards compatibility alongside `onboarding-flow`).
 */
export const CLOUD_TRIAL_INFERENCE_FLAG_KEY = "cloud-trial-inference";
export type CloudTrialInferenceCohort = "treatment" | "control";

export { ONBOARDING_FLOW_FLAG_KEY, DEFAULT_ONBOARDING_VARIANT, FREE_INFERENCE_ONBOARDING_VARIANT };
export type { OnboardingVariant };

export function cloudTrialInferenceCohort(enabled: boolean): CloudTrialInferenceCohort {
  return enabled ? "treatment" : "control";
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
 * Resolves the synchronous onboarding experiment variant from process state,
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

/**
 * Resolves whether `enableCloudTrialInference` is active in this stack's
 * resolved state, `PAPERCLIP_ONBOARDING_VARIANT`, or `PAPERCLIP_MANAGED_CONFIG`
 * document. Fails closed (`false`) if absent or malformed so analytics never
 * throw on startup.
 */
export function resolveCloudTrialInferenceEnabled(env: CloudInstanceEnv = process.env): boolean {
  if (env === process.env) {
    const resolved = getResolvedCloudTrialInferenceEnabled();
    if (resolved !== null) return resolved;
    const resolvedVariant = getResolvedOnboardingVariant();
    if (resolvedVariant !== null) return isFreeInferenceOnboardingVariant(resolvedVariant);
  }
  const envVariant = env.PAPERCLIP_ONBOARDING_VARIANT?.trim();
  if (envVariant) return isFreeInferenceOnboardingVariant(envVariant);

  const parsed = parseManagedConfigObject(env);
  const features =
    parsed?.features && typeof parsed.features === "object" && !Array.isArray(parsed.features)
      ? (parsed.features as Record<string, unknown>)
      : null;
  if (features?.enableCloudTrialInference === true) return true;
  if (typeof parsed?.onboardingVariant === "string" && parsed.onboardingVariant.trim()) {
    return isFreeInferenceOnboardingVariant(parsed.onboardingVariant);
  }
  if (typeof features?.onboardingVariant === "string" && features.onboardingVariant.trim()) {
    return isFreeInferenceOnboardingVariant(features.onboardingVariant);
  }
  return false;
}

export function isOnboardingVariantExplicitlyResolved(env: CloudInstanceEnv = process.env): boolean {
  if (env === process.env && getResolvedOnboardingVariant() !== null) return true;
  if (env.PAPERCLIP_ONBOARDING_VARIANT?.trim()) return true;
  // On Cloud-managed stacks (including unclaimed warm-pool instances before
  // runtime identity/signing keys are attached), defer locking
  // `$group_set_once.initial_onboarding_variant` until the Cloud assignment
  // actually resolves via `/v1/tenant/onboarding-config` or exposure sync.
  if (isCloudManagedInstance(env)) return false;
  const parsed = parseManagedConfigObject(env);
  const features =
    parsed?.features && typeof parsed.features === "object" && !Array.isArray(parsed.features)
      ? (parsed.features as Record<string, unknown>)
      : null;
  if (typeof parsed?.onboardingVariant === "string" && parsed.onboardingVariant.trim()) return true;
  if (typeof features?.onboardingVariant === "string" && features.onboardingVariant.trim()) return true;
  if (features?.enableCloudTrialInference === true) return true;
  return false;
}

/**
 * PostHog settings for a Paperclip Cloud stack. Present only on a
 * Cloud-managed instance that has a project token and a stack id; every
 * self-hosted install resolves `null` and keeps the collector path.
 */
export type CloudPostHogConfig = {
  token: string; // PAPERCLIP_POSTHOG_PROJECT_TOKEN
  host: string; // PAPERCLIP_POSTHOG_HOST, default "https://us.i.posthog.com"
  environment: string | null; // PAPERCLIP_POSTHOG_ENVIRONMENT
  stackId: string; // PAPERCLIP_CLOUD_STACK_ID
  stackUrl?: string; // canonical stack origin, e.g. "https://paperclip.staging.paperclip.app"
  directEnabled: boolean; // PAPERCLIP_POSTHOG_DIRECT !== "0"
  browserEnabled: boolean; // PAPERCLIP_POSTHOG_BROWSER_ENABLED === "1"
  replayEnabled: boolean; // browserEnabled && PAPERCLIP_POSTHOG_REPLAY_ENABLED !== "0"
  replayWorkContentEnabled: boolean;
  cloudTrialInferenceEnabled: boolean; // PAPERCLIP_MANAGED_CONFIG.features.enableCloudTrialInference
  onboardingVariant?: OnboardingVariant; // "baseline", "free_inference_1", etc.
  /** True only when the variant came from an explicit source (Cloud config, env, or managed config), not an unresolved warm-pool boot default. */
  onboardingVariantResolved?: boolean;
};

export const DEFAULT_CLOUD_POSTHOG_HOST = "https://us.i.posthog.com";

function readEnv(env: CloudInstanceEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

export function normalizeCloudStackUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveCloudStackUrl(env: CloudInstanceEnv): string | null {
  const origin = runtimePublicOrigin(env);
  if (origin) return origin;
  return normalizeCloudStackUrl(readEnv(env, "PAPERCLIP_PRIMARY_HOST"));
}

export function resolveCloudPostHogConfig(
  env: Record<string, string | undefined> = process.env,
): CloudPostHogConfig | null {
  if (!isCloudManagedInstance(env)) return null;
  const token = readEnv(env, "PAPERCLIP_POSTHOG_PROJECT_TOKEN");
  const stackId = readEnv(env, "PAPERCLIP_CLOUD_STACK_ID");
  if (!token || !stackId) return null;

  const browserEnabled = readEnv(env, "PAPERCLIP_POSTHOG_BROWSER_ENABLED") === "1";
  const replayEnabled = browserEnabled && readEnv(env, "PAPERCLIP_POSTHOG_REPLAY_ENABLED") !== "0";
  const onboardingVariant = resolveOnboardingVariant(env);
  const onboardingVariantResolved = isOnboardingVariantExplicitlyResolved(env);
  const stackUrl = resolveCloudStackUrl(env);
  return {
    token,
    host: (readEnv(env, "PAPERCLIP_POSTHOG_HOST") ?? DEFAULT_CLOUD_POSTHOG_HOST).replace(/\/+$/, ""),
    environment: readEnv(env, "PAPERCLIP_POSTHOG_ENVIRONMENT"),
    stackId,
    ...(stackUrl ? { stackUrl } : {}),
    directEnabled: readEnv(env, "PAPERCLIP_POSTHOG_DIRECT") !== "0",
    browserEnabled,
    replayEnabled,
    replayWorkContentEnabled: replayEnabled && readEnv(env, "PAPERCLIP_POSTHOG_REPLAY_WORK_CONTENT_ENABLED") === "1",
    cloudTrialInferenceEnabled: resolveCloudTrialInferenceEnabled(env),
    onboardingVariant,
    ...(onboardingVariantResolved ? { onboardingVariantResolved: true } : {}),
  };
}

/**
 * Whether server events go straight to PostHog. Requires the kill switch to
 * be on and an environment: every direct event carries `environment`, so
 * without one the stack keeps using the collector.
 */
export function isPostHogDirectDeliveryEnabled(
  config: CloudPostHogConfig | null,
): config is CloudPostHogConfig & { environment: string } {
  return Boolean(config?.directEnabled && config.environment);
}
