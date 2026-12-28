import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { projectsApi } from "../api/projects";
import { useNavigate } from "../lib/router";
import { queryKeys } from "../lib/queryKeys";
import { ProjectAccessNotice } from "./ProjectAccessNotice";

export function TaskProjectAccessNotice({ access, issueId, agentName, projectName, onRetry, error, ...props }: {
  access: NonNullable<TaskInterruptionPresentation["projectAccess"]>;
  issueId?: string;
  agentName?: string;
  projectName?: string;
  canRetry: boolean;
  onRetry: () => void;
  error?: Error | null;
  className?: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isPrivateProject = access.reason === "private_project";
  const permission = useQuery({
    queryKey: queryKeys.agents.projectAccess(access.agentId),
    queryFn: () => agentsApi.projectAccess(access.agentId),
    enabled: !isPrivateProject,
  });
  const approveAccess = useMutation({
    mutationFn: async () => {
      if (!access.projectId) {
        throw new Error("Project ID is missing for this access request.");
      }
      await projectsApi.addAccessMember(access.projectId, {
        subjectType: "agent",
        subjectId: access.agentId,
      });
    },
    onSuccess: async () => {
      if (issueId) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId) });
      }
      onRetry();
    },
  });
  return <ProjectAccessNotice
    {...props}
    agentName={agentName}
    projectName={access.projectId ? projectName : undefined}
    reason={access.reason}
    ready={access.ready}
    canManage={isPrivateProject ? Boolean(access.projectId) : permission.data?.canManage === true}
    approving={approveAccess.isPending}
    onApprove={isPrivateProject && access.projectId ? () => approveAccess.mutate() : undefined}
    onManage={() => navigate(`/agents/${access.agentId}/permissions${issueId ? `?fromTask=${encodeURIComponent(issueId)}` : ""}`)}
    onRetry={onRetry}
    error={approveAccess.error instanceof Error ? approveAccess.error : error}
  />;
}
