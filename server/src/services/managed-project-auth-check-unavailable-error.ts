export const MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE = "managed_project_auth_check_unavailable";

/** The remote project authentication check could not finish; no conflict was found or ruled out. */
export class ManagedProjectAuthCheckUnavailableError extends Error {
  readonly code = MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE;

  constructor(readonly outcome: string) {
    super(`Paperclip could not check the environment's project authentication settings (${outcome}). The run did not start; it can be retried.`);
    this.name = "ManagedProjectAuthCheckUnavailableError";
  }
}
