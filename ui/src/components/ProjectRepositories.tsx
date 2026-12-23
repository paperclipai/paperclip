import { ProjectGitConnectionChoice } from "./ProjectGitConnectionChoice";
import { LegacyProjectRepository } from "./LegacyProjectRepository";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project, ProjectRepository } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { ProjectRepositoryInput, repositoryOptionsKey } from "./ProjectRepositoryInput";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Button } from "./ui/button";
import { QueryErrorState, QueryPlaceholder, useQueryView } from "./QueryView";

export function ProjectRepositories({ project }: { project: Project }) {
  const client = useQueryClient();
  const saved: ProjectRepository[] = project.workspaces.flatMap((workspace) => {
    const id = workspace.metadata?.githubRepositoryId;
    return typeof id === "string" && workspace.repoUrl ? [{ id, fullName: workspace.name, url: workspace.repoUrl, private: workspace.metadata?.githubRepositoryPrivate === true, connections: [] }] : [];
  });
  const [draft, setDraft] = useState<ProjectRepository[] | null>(null);
  const savedDefaultId = project.workspaces.find((workspace) => workspace.isPrimary)?.metadata?.githubRepositoryId;
  const [defaultDraft, setDefaultDraft] = useState<string | null>(null);
  const current = draft ?? saved;
  const pickedDefaultId = defaultDraft && current.some((repo) => repo.id === defaultDraft) ? defaultDraft : undefined;
  // The saved default is a GitHub repo this draft removes: name its replacement explicitly so the badge is what gets saved.
  const removedSavedDefault = typeof savedDefaultId === "string" && saved.some((repo) => repo.id === savedDefaultId) && !current.some((repo) => repo.id === savedDefaultId);
  const chosenDefaultId = pickedDefaultId ?? (removedSavedDefault ? current[0]?.id : undefined);
  // When the primary is a legacy or local workspace outside this list, no repo is badged and every repo can be promoted.
  const shownDefaultId = chosenDefaultId ?? (typeof savedDefaultId === "string" && current.some((repo) => repo.id === savedDefaultId) ? savedDefaultId : undefined);
  const dirty = draft !== null || (chosenDefaultId !== undefined && chosenDefaultId !== savedDefaultId);
  const [gitGrantId, setGitGrantId] = useState("");
  const hasPrivateRepo = (draft ?? saved).some(repo => repo.private);
  const needsBackgroundAccess = hasPrivateRepo && project.workspaceProvider?.requiresGitAuthorization === true;
  const authorization = useQuery({ queryKey: ["project-git-authorization", project.companyId, project.id],
    queryFn: () => projectsApi.gitAuthorization(project.id), enabled: needsBackgroundAccess });
  const authorizationView = useQueryView(authorization);
  const authorizationReady = authorizationView.data !== undefined && authorizationView.kind !== "error";
  const authorizedRepositoryIds = authorizationView.data?.authorizedRepositoryIds;
  const authorizedRepositories = useMemo(() => new Set(authorizedRepositoryIds), [authorizedRepositoryIds]);
  const savedGrantCoversRepositories = Boolean(authorizationView.data?.grantId) && (draft ?? saved)
    .every(repo => !repo.private || authorizedRepositories.has(repo.id));
  const needsGitConsent = needsBackgroundAccess && authorizationReady && !savedGrantCoversRepositories;
  const [connecting, setConnecting] = useState(false);
  const save = useMutation({
    mutationFn: () => projectsApi.setRepositories(project.id, current.map((repo) => repo.id), needsGitConsent ? gitGrantId : undefined, chosenDefaultId),
    onSuccess: (updated) => {
      for (const ref of new Set([project.id, project.urlKey])) {
        client.setQueriesData({ queryKey: queryKeys.projects.detail(ref) }, updated);
        void client.invalidateQueries({ queryKey: queryKeys.projects.detail(ref) });
      }
      void client.invalidateQueries({ queryKey: queryKeys.projects.all(project.companyId) });
      void client.invalidateQueries({ queryKey: queryKeys.projects.detail(project.id) });
      void client.invalidateQueries({ queryKey: ["project-git-authorization", project.companyId, project.id] });
      setDraft(null);
      setDefaultDraft(null);
      setGitGrantId("");
    },
  });
  return <section aria-label="Repositories" className="flex min-w-0 flex-col gap-4 py-4">
    <ProjectRepositoryInput companyId={project.companyId} selected={current} onChange={(repos) => { setDraft(repos); setGitGrantId(""); save.reset(); }}
      defaultId={shownDefaultId} onDefaultChange={(id) => { setDefaultDraft(id); save.reset(); }} onConnect={() => setConnecting(true)} disabled={save.isPending} />
    {dirty && needsBackgroundAccess && (authorizationView.kind === "loading" || authorizationView.kind === "reconnecting") && <QueryPlaceholder size="inline" label="Checking GitHub access" />}
    {dirty && needsBackgroundAccess && authorizationView.kind === "error" && <QueryErrorState size="inline" error={authorizationView.error} action="check GitHub access" onRetry={authorizationView.retry} retrying={authorizationView.isFetching} />}
    {dirty && needsGitConsent && <ProjectGitConnectionChoice companyId={project.companyId} value={gitGrantId} onChange={setGitGrantId} onConnect={() => setConnecting(true)}
      repositoryIds={current.filter(repo => repo.private).map(repo => repo.id)} disabled={save.isPending} />}
    {project.workspaces.filter((workspace) => workspace.repoUrl && !workspace.metadata?.githubRepositoryId).map((workspace) => <LegacyProjectRepository key={workspace.id} workspace={workspace} projectRef={project.urlKey} />)}
    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
      {save.status === "error" && <p role="alert" className="mr-auto text-sm text-destructive">{describeError(save.error).body}</p>}
      {save.isSuccess && <span role="status" className="mr-auto text-sm text-muted-foreground">Changes saved</span>}
      {dirty && <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { setDraft(null); setDefaultDraft(null); save.reset(); }}>Discard changes</Button>}
      <Button type="button" disabled={!dirty || save.isPending || (needsBackgroundAccess && !authorizationReady) || (needsGitConsent && !gitGrantId)} onClick={() => save.mutate()}>{save.isPending ? "Saving…" : "Save changes"}</Button>
    </div>
    <Dialog open={connecting} onOpenChange={setConnecting}><DialogContent showCloseButton={false} aria-describedby={undefined} className="max-h-(--sz-calc-18) overflow-y-auto sm:max-w-2xl">
      <DialogTitle className="sr-only">Connect GitHub</DialogTitle>
      <ConnectionSetupFlow host="dialog" serviceSlug="github" forceNewConnection onCancel={() => setConnecting(false)} onComplete={() => {
        void client.invalidateQueries({ queryKey: repositoryOptionsKey(project.companyId) });
        void client.invalidateQueries({ queryKey: ["project-git-authorization-options", project.companyId] });
        setConnecting(false);
      }} />
    </DialogContent></Dialog>
  </section>;
}
