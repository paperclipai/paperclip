export const CONFIGURATION_INCOMPLETE_FAILURE_CODE = "configuration_incomplete";
export class ConfigurationIncompleteFailure extends Error {
  code = CONFIGURATION_INCOMPLETE_FAILURE_CODE;
  constructor(message: string, public resultJson: Record<string, unknown>) {
    super(message);
    this.name = "ConfigurationIncompleteFailure";
  }
}
