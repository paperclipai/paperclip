import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  getFeatureFlag,
  getFeatureFlagIdentityVersion,
  getFeatureFlagPayload,
  getFeatureFlagsVersion,
  subscribeFeatureFlags,
  type FeatureFlagValue,
} from "./product-analytics";

/**
 * Reads a PostHog feature flag or A/B experiment variant on hosted Paperclip
 * Cloud. On self-hosted installs (where posthog-js never loads), while flags
 * are still loading, or when opted out, returns `fallback`.
 *
 * - Boolean flags: `useFeatureFlag("my-flag")` (or `useFeatureFlag("my-flag", true)`)
 *   returns a `boolean` (default fallback `false`).
 * - Multivariate experiments: `useFeatureFlag("my-experiment", "control")`
 *   returns the assigned variant string, falling back to `"control"` until
 *   PostHog flags load or if the user is excluded from rollout.
 *
 * Reads are pure during render (`sendEvent: false`) and emit PostHog's
 * `$feature_flag_called` exposure event in an effect once flags are loaded for
 * the current identity. Note that on Cloud workspaces, `posthog-js` loads after
 * the page settles, so use this hook for experiments that tolerate updating
 * after initial paint (or pair with server-provided config if zero-flicker on
 * first paint is required).
 */
export type UseFeatureFlagOptions = {
  /**
   * When `false`, reads the flag without emitting `$feature_flag_called` yet
   * (useful when a component stays mounted before the user reaches the screen
   * under test). Defaults to `true`.
   */
  trackExposure?: boolean;
};

export function useFeatureFlag(key: string, fallback?: boolean, options?: UseFeatureFlagOptions): boolean;
export function useFeatureFlag(key: string, fallback: string, options?: UseFeatureFlagOptions): string;
export function useFeatureFlag(
  key: string,
  fallback: FeatureFlagValue = false,
  options?: UseFeatureFlagOptions,
): FeatureFlagValue {
  const trackExposure = options?.trackExposure ?? true;
  const version = useSyncExternalStore(
    subscribeFeatureFlags,
    getFeatureFlagsVersion,
    getFeatureFlagsVersion,
  );
  const rawValue = useMemo(
    () => getFeatureFlag(key, { sendEvent: false }),
    // Re-read whenever PostHog finishes loading/reloading flags or identity resets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, version],
  );
  const identityVersion = getFeatureFlagIdentityVersion();

  useEffect(() => {
    if (!trackExposure || rawValue === undefined || identityVersion < 0) return;
    getFeatureFlag(key, { sendEvent: true });
  }, [key, rawValue, identityVersion, trackExposure]);

  if (typeof fallback === "boolean") {
    return typeof rawValue === "boolean" ? rawValue : fallback;
  }
  return typeof rawValue === "string" ? rawValue : fallback;
}

/**
 * Reads the optional JSON payload attached to a PostHog feature flag or
 * experiment variant. Returns `undefined` on self-hosted installs, while
 * loading, or when opted out.
 */
export function useFeatureFlagPayload<T = unknown>(key: string): T | undefined {
  const version = useSyncExternalStore(
    subscribeFeatureFlags,
    getFeatureFlagsVersion,
    getFeatureFlagsVersion,
  );
  return useMemo(
    () => getFeatureFlagPayload(key) as T | undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, version],
  );
}
