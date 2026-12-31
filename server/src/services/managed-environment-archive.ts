import type { Environment } from "@paperclipai/shared";

/**
 * Metadata marker that the managed-environment reconciler writes when it
 * archives a platform-managed sandbox row because the row's provider plugin is
 * not installed, ready, and running. The reconciler removes the marker when it
 * reactivates the row, and an operator status or target change removes it too,
 * so its presence means "Paperclip archived this row until its provider is
 * back", not "an operator archived it".
 */
export const MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY = "_paperclipManagedArchiveToken";

/**
 * True for an archived platform-managed environment that the reconciler
 * archived while its provider was unavailable. A run that selects it can be
 * retried; any other inactive environment needs an operator action.
 */
export function isManagedEnvironmentArchivedForUnavailableProvider(
  environment: Pick<Environment, "status" | "metadata">,
): boolean {
  if (environment.status !== "archived") return false;
  const metadata = environment.metadata;
  return metadata?.managedByPaperclip === true
    && typeof metadata[MANAGED_ENVIRONMENT_ARCHIVE_TOKEN_METADATA_KEY] === "string";
}
