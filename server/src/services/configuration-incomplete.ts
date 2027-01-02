export const CONFIGURATION_INCOMPLETE_FAILURE_CODE = "configuration_incomplete";
export class ConfigurationIncompleteFailure extends Error {
  code = CONFIGURATION_INCOMPLETE_FAILURE_CODE;
  constructor(message: string, public resultJson: Record<string, unknown>) {
    super(message);
    this.name = "ConfigurationIncompleteFailure";
  }
}

export function configurationIncompleteRecoveryFingerprint(companyId: string, issueId: string, fingerprint: string) {
  return ["source_scoped_recovery", companyId, issueId, CONFIGURATION_INCOMPLETE_FAILURE_CODE, fingerprint].join(":");
}

export const DOT_SUBSCRIPTION_EXPIRED = "dot_subscription_expired";

export function dotSubscriptionExpiredConfiguration(companyId: string, agentId: string) {
  return { reason: DOT_SUBSCRIPTION_EXPIRED, companyId, agentId,
    actionUrl: `/agents/${agentId}/runtime`, fingerprint: `${DOT_SUBSCRIPTION_EXPIRED}:${agentId}` };
}

export function isDotSubscriptionExpiredConfiguration(
  value: unknown,
): value is Record<string, unknown> & { reason: typeof DOT_SUBSCRIPTION_EXPIRED } {
  return typeof value === "object" && value !== null && "reason" in value &&
    value.reason === DOT_SUBSCRIPTION_EXPIRED;
}
