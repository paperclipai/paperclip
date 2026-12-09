import { useQuery } from "@tanstack/react-query";
import { projectsApi } from "@/api/projects";
import { NativeSelect } from "./ui/select";
import { Button } from "./ui/button";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

export function ProjectGitConnectionChoice({ companyId, value, onChange, repositoryIds, disabled = false, onConnect }: {
  companyId: string; value: string; onChange: (value: string) => void; repositoryIds?: string[]; disabled?: boolean; onConnect?: () => void;
}) {
  const options = useQuery({ queryKey: ["project-git-authorization-options", companyId],
    queryFn: () => projectsApi.gitAuthorizationOptions(companyId) });
  const available = options.data?.filter(option => !repositoryIds?.length ||
    repositoryIds.every(id => option.repositoryIds?.includes(id)));
  return <div className="space-y-2">
    <label className="block text-sm font-medium">GitHub account
      <NativeSelect aria-label="GitHub account for project" className={ANALYTICS_MASK_CLASS} value={value}
        disabled={disabled || options.isPending || options.isError} onChange={event => onChange(event.target.value)}>
        <option value="">{options.isPending ? "Loading your connections…" : "Choose your GitHub connection"}</option>
        {available?.map(option => <option key={option.grantId} value={option.grantId}>{option.login} · {option.connectionName}</option>)}
      </NativeSelect>
    </label>
    <p className="text-xs text-muted-foreground">Allow Paperclip to prepare and maintain this project's private repositories with this connection until you revoke access. Task runs keep their own identity.</p>
    {options.isError && <div role="alert" className="text-sm text-destructive">Could not load your GitHub connections. <Button type="button" variant="link" onClick={() => void options.refetch()}>Try again</Button></div>}
    {options.isSuccess && !available?.length && <p role="status" className="text-sm text-muted-foreground">Connect your GitHub account and give it access to this project's private repositories.</p>}
    {onConnect && <Button type="button" variant="link" disabled={disabled} onClick={onConnect}>Connect GitHub</Button>}
  </div>;
}
