export type CloudStackEnvironment = "development" | "test" | "staging" | "production";

/** Stable public code/status with only allowlisted broker diagnostics. */
export class CloudStackJwsError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly retryAt?: number,
    readonly brokerReason?: string,
  ) {
    super(message);
    this.name = "CloudStackJwsError";
  }
}
