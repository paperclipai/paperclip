/**
 * `configurationIncomplete.reason` for an SSH environment whose configured
 * remote workspace path the SSH user cannot create or enter. Only the
 * environment owner can repair it, so the run stops before dispatch instead of
 * retrying the same refusal.
 */
export const SSH_WORKSPACE_PATH_UNAVAILABLE = "ssh_workspace_path_unavailable";

export const SSH_WORKSPACE_PATH_NEXT_ACTION =
  "Change the SSH environment's remote workspace path to a folder the SSH user can create, "
  + "or give that user access to the configured folder on the host, then press Retry.";

/**
 * The SSH driver ran its workspace probe on the host, and `mkdir` or `cd`
 * refused the configured remote workspace path. The message is the remote
 * shell's own refusal.
 */
export class SshWorkspacePathUnavailableError extends Error {
  readonly remoteWorkspacePath: string;

  constructor(remoteWorkspacePath: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SshWorkspacePathUnavailableError";
    this.remoteWorkspacePath = remoteWorkspacePath;
  }
}
