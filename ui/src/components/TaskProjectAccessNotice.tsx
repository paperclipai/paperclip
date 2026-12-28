import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TaskInterruptionPresentation } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { authApi } from "../api/auth";
import { projectsApi } from "../api/projects";
import { teamsApi } from "../api/teams";
import { canManageProjectPrivacy, currentBoardAccessQueryOptions } from "../lib/issuePrivacy";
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
  const hasVisibleProject = Boolean(access.projectId);
  const permission = useQuery({
    queryKey: queryKeys.agents.projectAccess(access.agentId),
    queryFn: () => agentsApi.projectAccess(access.agentId),
    enabled: !isPrivateProject,
  });
  const projectQuery = useQuery({
    queryKey: queryKeys.projects.detail(access.projectId ?? ""),
    queryFn: () => projectsApi.get(access.projectId!),
    enabled: isPrivateProject && hasVisibleProject,
  });
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: isPrivateProject && hasVisibleProject,
  });
  const boardAccessQuery = useQuery(currentBoardAccessQueryOptions({
    enabled: isPrivateProject && hasVisibleProject,
  }));
  const currentUserId = sessionQuery.data?.user?.id ?? sessionQuery.data?.session?.userId ?? null;
  const project = projectQuery.data;
  const canManagePrivacyBase = Boolean(
    project && canManageProjectPrivacy(project, currentUserId, boardAccessQuery.data),
  );
  const ownerTeamQuery = useQuery({
    queryKey: queryKeys.teams.detail(project?.companyId ?? "", project?.ownerTeamId ?? ""),
    queryFn: () => teamsApi.get(project!.companyId, project!.ownerTeamId!),
    enabled: isPrivateProject && hasVisibleProject && Boolean(project?.ownerTeamId) && !canManagePrivacyBase && Boolean(currentUserId),
  });
  const canManagePrivateProject = canManagePrivacyBase || ownerTeamQuery.data?.currentActorRole === "lead";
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
    hasVisibleProject={hasVisibleProject}
    ready={access.ready}
    canManage={isPrivateProject ? canManagePrivateProject : permission.data?.canManage === true}
    approving={approveAccess.isPending}
    onApprove={isPrivateProject && hasVisibleProject && canManagePrivateProject ? () => approveAccess.mutate() : undefined}
    onManage={() => navigate(`/agents/${access.agentId}/permissions${issueId ? `?fromTask=${encodeURIComponent(issueId)}` : ""}`)}
    onRetry={onRetry}
    error={approveAccess.error instanceof Error ? approveAccess.error : error}
  />;
}
