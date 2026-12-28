import { useEffect, useMemo } from "react";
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
  const available = useMemo(
    () => indexed?.filter(({ repositories }) => !repositoryIds?.length ||
      repositoryIds.every(id => repositories.has(id))),
    [indexed, repositoryIds],
  );
  const singleOption = available?.length === 1 ? available[0]!.option : null;
  const hasMultipleOptions = (available?.length ?? 0) > 1;
  const hasAnyPersonalConnection = (optionsView.data?.length ?? 0) > 0;

  useEffect(() => {
    if (available === undefined || optionsView.kind === "error") return;
    if (available.length === 0) {
      if (value) onChange("");
      return;
    }
    if (!value || !available.some(({ option }) => option.grantId === value)) {
      onChange(available[0]!.option.grantId);
    }
  }, [available, onChange, optionsView.kind, value]);

  return <div className="space-y-2">
    {(optionsView.kind === "loading" || optionsView.kind === "reconnecting") && available === undefined && (
      <p role="status" className="text-xs text-muted-foreground">
        {optionsView.kind === "reconnecting" ? "Reconnecting…" : "Loading your GitHub connections…"}
      </p>
    )}
    {singleOption && optionsView.kind !== "error" && (
      <p className="text-xs text-muted-foreground">
        Using GitHub account{" "}
        <span className={`font-medium text-foreground ${ANALYTICS_MASK_CLASS}`}>
          {singleOption.login} · {singleOption.connectionName}
        </span>{" "}
        to prepare this project's private repositories until you revoke access. Task runs keep their own identity.
      </p>
    )}
    {hasMultipleOptions && (
      <>
        <label className="block text-sm font-medium">GitHub account
          <NativeSelect aria-label="GitHub account for project" className={ANALYTICS_MASK_CLASS} value={value}
            disabled={disabled || optionsView.kind === "error"} onChange={event => onChange(event.target.value)}>
            {available!.map(({ option }) => <option key={option.grantId} value={option.grantId}>{option.login} · {option.connectionName}</option>)}
          </NativeSelect>
        </label>
        <p className="text-xs text-muted-foreground">Allow Paperclip to prepare and maintain this project's private repositories with this connection until you revoke access. Task runs keep their own identity.</p>
      </>
    )}
    {optionsView.kind === "error" && <QueryErrorState size="inline" error={optionsView.error} action="load your GitHub connections" onRetry={optionsView.retry} retrying={optionsView.isFetching} />}
    {available?.length === 0 && optionsView.kind !== "error" && (
      <p role="status" className="text-sm text-muted-foreground">
        {hasAnyPersonalConnection
          ? "None of your GitHub connections have access to all selected private repositories. Update repository access in GitHub or connect another account."
          : "Connect your GitHub account and give it access to this project's private repositories."}
      </p>
    )}
    {onConnect && optionsView.kind !== "error" && (
      <Button
        type="button"
        variant="link"
        size={available?.length ? "sm" : undefined}
        className={available?.length ? "h-auto p-0 text-xs" : undefined}
        disabled={disabled}
        onClick={onConnect}
      >
        {available?.length ? "Connect another account" : "Connect GitHub"}
      </Button>
    )}
  </div>;
}
