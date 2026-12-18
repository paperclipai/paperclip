/** An elapsed gateway reset is not a reason to abandon recovery. Allow a
 * bounded pause before retrying rather than immediately hammering the provider. */
export const ELAPSED_RATE_LIMIT_BACKOFF_MS = 60_000;

export function resolveRateLimitDeadline(reported: Date | null, observedAt: Date, defaultCooldownMs: number) {
  const observed = observedAt.getTime();
  const reset = reported?.getTime();
  if (reset !== undefined && Number.isFinite(reset) && reset > observed) {
    return { resetAt: new Date(reset), estimated: false };
  }
  const elapsed = reset !== undefined && Number.isFinite(reset);
  return { resetAt: new Date(observed + (elapsed ? ELAPSED_RATE_LIMIT_BACKOFF_MS : defaultCooldownMs)), estimated: true };
}

/**
 * A per-minute request or token window, as a gateway (LiteLLM, OpenRouter, a
 * provider's own RPM/TPM cap) words it. Such a limit clears within a minute, so
 * holding work for the hour-long unreported-reset default parks the agent for
 * no reason.
 */
const PER_MINUTE_RATE_LIMIT_RE =
  /(?:per[\s_-]?min(?:ute)?\b|\/\s?min(?:ute)?\b|\b(?:rpm|tpm)\b|(?:requests?|tokens?)[\s_-]+per[\s_-]+minute|\bminute[\s_-]+(?:rate[\s_-]+)?limit)/i;

export function isPerMinuteRateLimitMessage(message: string | null | undefined): boolean {
  return typeof message === "string" && PER_MINUTE_RATE_LIMIT_RE.test(message);
}

/** The cooldown to assume for a rate limit that reported no reset time. */
export function rateLimitDefaultCooldownMs(message: string | null | undefined, defaultCooldownMs: number): number {
  return isPerMinuteRateLimitMessage(message) ? Math.min(defaultCooldownMs, ELAPSED_RATE_LIMIT_BACKOFF_MS) : defaultCooldownMs;
}
