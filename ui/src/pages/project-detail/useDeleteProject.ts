import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@/lib/router";
import { projectsApi } from "../../api/projects";
import { useToastActions } from "../../context/ToastContext";
import { queryKeys } from "../../lib/queryKeys";

export function useDeleteProject(
  projectLookupRef: string,
  resolvedCompanyId: string | null | undefined,
  lookupCompanyId: string | undefined,
) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: (deleteFiles: boolean) =>
      projectsApi.remove(projectLookupRef, {
        companyId: resolvedCompanyId ?? lookupCompanyId,
        deleteFiles,
      }),
    onSuccess: (deletedProject) => {
      if (resolvedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(resolvedCompanyId) });
      }
      if (deletedProject.fileCleanup === "failed") {
        pushToast({
          title: `"${deletedProject.name}" was deleted, but file cleanup failed`,
          body: "Some Paperclip-managed project files may need to be removed manually.",
          tone: "warn",
        });
      } else {
        pushToast({ title: `"${deletedProject.name}" has been deleted`, tone: "success" });
      }
      navigate("/projects");
    },
    onError: (error) => {
      pushToast({ title: "Failed to delete project", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });
}
