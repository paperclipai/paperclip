export const REMOTE_WORKSPACE_AUTHORITY_CHANGED_CODE = "remote_workspace_authority_changed" as const;

export function isRemoteWorkspaceAuthorityChangedError(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    if (cause instanceof Error && cause.message === REMOTE_WORKSPACE_AUTHORITY_CHANGED_CODE) {
      return true;
    }
  }
  return false;
}
