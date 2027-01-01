import { useSaveWorkspacePreference, useWorkspacePreference } from "./useWorkspacePreference";

export function useCoordinatorWorkspaceEnabled() {
  const viewer = useWorkspacePreference();
  const saving = useSaveWorkspacePreference(viewer);
  const classicWorkspaceEnabled = viewer.isSuccess && viewer.preference?.coordinatorWorkspaceEnabled === false;
  return {
    enabled: viewer.attached && !classicWorkspaceEnabled,
    loaded: viewer.loaded,
    userId: viewer.userId,
    error: viewer.error ?? saving.error,
    isSaving: saving.isSaving,
    setEnabled: (companyId: string, enabled: boolean) =>
      saving.save(companyId, { coordinatorWorkspaceEnabled: enabled }),
    retry: async () => {
      saving.reset();
      return viewer.retry();
    },
  };
}
