import { HttpError } from "../errors.js";

export const PLUGIN_WORKSPACE_LIFECYCLE_CHANGED_CODE = "plugin_workspace_lifecycle_changed" as const;

export function isPluginWorkspaceLifecycleChangedError(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    if (
      cause instanceof HttpError &&
      cause.status === 409 &&
      cause.details &&
      typeof cause.details === "object" &&
      (cause.details as { code?: unknown }).code === PLUGIN_WORKSPACE_LIFECYCLE_CHANGED_CODE
    ) {
      return true;
    }
  }
  return false;
}
