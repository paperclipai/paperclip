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
