import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProjectRepository } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { RepositoryEditor } from "./RepositoryEditor";
import { Button } from "./ui/button";
import { useQueryView } from "./QueryView";

export const repositoryOptionsKey = (companyId: string) => ["project-repositories", companyId] as const;

export const PROJECT_REPOSITORY_OPTIONS_STALE_TIME_MS = 5 * 60_000;

export function useProjectRepositoryOptions(companyId: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: repositoryOptionsKey(companyId),
    queryFn: () => projectsApi.repositoryOptions(companyId),
    enabled: Boolean(companyId) && (options?.enabled ?? true),
    staleTime: PROJECT_REPOSITORY_OPTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function useRefreshProjectRepositoryOptions(companyId: string) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    meta: { errorToast: true },
    mutationFn: async (targetCompanyId: string) => {
      await queryClient.cancelQueries({ queryKey: repositoryOptionsKey(targetCompanyId) });
      return projectsApi.repositoryOptions(targetCompanyId, { refresh: true });
    },
    onSuccess: async (data, targetCompanyId) => {
      await queryClient.cancelQueries({ queryKey: repositoryOptionsKey(targetCompanyId) });
      queryClient.setQueryData(repositoryOptionsKey(targetCompanyId), data);
    },
  });
  const refresh = useCallback(() => {
    if (!companyId || mutation.isPending) return;
    mutation.mutate(companyId);
  }, [companyId, mutation]);
  return { refresh, isRefreshing: mutation.isPending };
}

export function ProjectRepositoryInput({ companyId, selected, onChange, onConnect, disabled, defaultId, onDefaultChange }: {
  companyId: string;
  defaultId?: string;
  onDefaultChange?: (id: string) => void;
  selected: ProjectRepository[];
  onChange: (repos: ProjectRepository[]) => void;
  onConnect: () => void;
  disabled?: boolean;
}) {
  const query = useProjectRepositoryOptions(companyId);
  // Read through the shared view so cached options stay visible while a transient
  // refetch fails; only a no-data failure lands in the error state with Retry.
  const view = useQueryView(query);
  const state = view.kind === "loading" || view.kind === "reconnecting" ? "loading"
    : view.kind === "error" ? "error"
    : !view.data?.connectionCount ? "disconnected"
    : view.data.failedConnectionCount && !view.data.repositories.length ? "error"
    : !view.data.repositories.length ? "empty" : "ready";
  return <div className="flex min-w-0 flex-col gap-3">
    <RepositoryEditor selected={selected.map((repo) => query.data?.repositories.find((available) => available.id === repo.id) ?? repo)} onChange={onChange} available={query.data?.repositories} state={state}
      onRetry={() => view.retry()} onConnect={onConnect} disabled={disabled} defaultId={defaultId} onDefaultChange={onDefaultChange} />
    {!!query.data?.failedConnectionCount && query.data.repositories.length > 0 && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
      Some GitHub connections could not load. Reconnect them in Apps or try again.
      <Button type="button" variant="ghost" size="sm" disabled={view.isFetching} onClick={() => view.retry()}>Try again</Button>
    </div>}
  </div>;
}
