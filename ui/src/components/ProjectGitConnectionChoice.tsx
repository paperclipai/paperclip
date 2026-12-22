import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { projectsApi } from "@/api/projects";
import { NativeSelect } from "./ui/select";
import { Button } from "./ui/button";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { QueryErrorState, useQueryView } from "./QueryView";

export function ProjectGitConnectionChoice({ companyId, projectId, value, onChange, repositoryIds, disabled = false, onConnect }: {
  companyId: string; projectId?: string; value: string; onChange: (value: string) => void; repositoryIds?: string[]; disabled?: boolean; onConnect?: () => void;
}) {
  const options = useQuery({ queryKey: projectId ? ["project-git-authorization-options", companyId, projectId] : ["project-git-authorization-options", companyId],
    queryFn: () => projectId ? projectsApi.gitAuthorization(projectId).then(result => result.options) : projectsApi.gitAuthorizationOptions(companyId) });
  const optionsView = useQueryView(options);
  const indexed = useMemo(() => optionsView.data?.map(option => ({ option,
    repositories: new Set(option.repositoryIds) })), [optionsView.data]);
  const available = indexed?.filter(({ repositories }) => !repositoryIds?.length ||
    repositoryIds.every(id => repositories.has(id)));
  return <div className="space-y-2">
    <label className="block text-sm font-medium">GitHub account
      <NativeSelect aria-label="GitHub account for project" className={ANALYTICS_MASK_CLASS} value={value}
        disabled={disabled || available === undefined || optionsView.kind === "error"} onChange={event => onChange(event.target.value)}>
        <option value="">{optionsView.kind === "reconnecting" ? "Reconnecting…" : optionsView.kind === "loading" ? "Loading your connections…" : "Choose your GitHub connection"}</option>
        {available?.map(({ option }) => <option key={option.grantId} value={option.grantId}>{option.login} · {option.connectionName}</option>)}
      </NativeSelect>
    </label>
    <p className="text-xs text-muted-foreground">Allow Paperclip to prepare and maintain this project's private repositories with this connection until you revoke access. Task runs keep their own identity.</p>
    {optionsView.kind === "error" && <QueryErrorState size="inline" error={optionsView.error} action="load your GitHub connections" onRetry={optionsView.retry} retrying={optionsView.isFetching} />}
    {available?.length === 0 && optionsView.kind !== "error" && <p role="status" className="text-sm text-muted-foreground">Connect your GitHub account and give it access to this project's private repositories.</p>}
    {onConnect && <Button type="button" variant="link" disabled={disabled} onClick={onConnect}>Connect GitHub</Button>}
  </div>;
}
