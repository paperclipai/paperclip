import { HttpError } from "../errors.js";

export const PROJECT_ACCESS_DENIED = "project_access_denied";

export type ProjectAccessDeniedReason = "low_trust_boundary" | "private_project";

/** Carries a safe, typed setup failure without changing the authorization decision. */
export class ProjectAccessDeniedError extends HttpError {
  constructor(
    readonly projectId: string,
    message = "Project is outside this low-trust boundary.",
    readonly reason: ProjectAccessDeniedReason = "low_trust_boundary",
  ) {
    super(403, message);
  }
}
