import { normalizeOnboardingVariant, type OnboardingVariant } from "@paperclipai/shared";

/**
 * Process-scoped resolved state for the Cloud onboarding / starter-inference
 * experiment flags.
 *
 * `instance-settings.ts`, `cloud-trial-key-store.ts`, and `routes/auth.ts`
 * update this whenever the effective onboarding variant or experimental
 * settings are resolved (including control-plane `/v1/tenant/onboarding-config`
 * responses and staging database overrides), while PostHog direct transport
 * and browser analytics read it so runtime behavior, `$feature/onboarding-flow`,
 * `$feature/cloud-trial-inference`, browser super-properties, `$groupidentify`,
 * and server events always agree on the active variant/cohort.
 *
 * Kept in its own leaf module (separate from `telemetry.ts`) so existing tests
 * that mock `../telemetry.js` never break on an unmocked export.
 */
let resolvedCloudTrialInferenceEnabled: boolean | null = null;
let resolvedOnboardingVariant: OnboardingVariant | null = null;
const listeners = new Set<(enabled: boolean) => void>();
const variantListeners = new Set<(variant: OnboardingVariant) => void>();

export function setResolvedCloudTrialInferenceEnabled(enabled: boolean): void {
  const changed = resolvedCloudTrialInferenceEnabled !== enabled;
  resolvedCloudTrialInferenceEnabled = enabled;
  if (changed) {
    for (const listener of listeners) {
      try {
        listener(enabled);
      } catch {
        // Best-effort analytics listeners must never disrupt settings reads.
      }
    }
  }
}

export function getResolvedCloudTrialInferenceEnabled(): boolean | null {
  return resolvedCloudTrialInferenceEnabled;
}

export function onCloudTrialInferenceCohortChange(
  listener: (enabled: boolean) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setResolvedOnboardingVariant(variant: OnboardingVariant): void {
  const normalized = normalizeOnboardingVariant(variant);
  const changed = resolvedOnboardingVariant !== normalized;
  resolvedOnboardingVariant = normalized;
  if (changed) {
    for (const listener of variantListeners) {
      try {
        listener(normalized);
      } catch {
        // Best-effort analytics listeners must never disrupt onboarding reads.
      }
    }
  }
}

export function getResolvedOnboardingVariant(): OnboardingVariant | null {
  return resolvedOnboardingVariant;
}

export function onOnboardingVariantChange(
  listener: (variant: OnboardingVariant) => void,
): () => void {
  variantListeners.add(listener);
  return () => {
    variantListeners.delete(listener);
  };
}

export function resetResolvedCloudTrialInferenceEnabledForTests(): void {
  resolvedCloudTrialInferenceEnabled = null;
  resolvedOnboardingVariant = null;
  listeners.clear();
  variantListeners.clear();
}
