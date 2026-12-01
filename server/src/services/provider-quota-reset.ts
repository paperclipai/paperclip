import { readProviderFailure } from "@paperclipai/shared";
import { ACPX_SESSION_LIMIT, parseProviderQuotaClockReset } from "../vendor/paperclip-runner/index.js";

export { parseProviderQuotaClockReset };

/** An exhausted account with no reported reset needs an account/billing repair. */
export function isProviderQuotaActionRequired(run: { resultJson?: unknown } | null | undefined, observedAt = new Date()): boolean {
  const result = run?.resultJson;
  const failure = readProviderFailure(result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>).providerFailure : undefined);
  return failure?.category === "quota_exhausted" && failure.providerCode !== ACPX_SESSION_LIMIT && !failure.retryAt
    && !parseProviderQuotaClockReset(failure.message, observedAt);
}
