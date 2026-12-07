import { LegacyProjectRepository } from "./LegacyProjectRepository";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Project, ProjectRepository } from "@paperclipai/shared";
import { projectsApi, type GitLabRepository } from "@/api/projects";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { ProjectRepositoryInput, repositoryOptionsKey } from "./ProjectRepositoryInput";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { GitLabProjectPicker } from "./GitLabProjectPicker";
import { Button } from "./ui/button";

export function ProjectRepositories({ project }: { project: Project }) {
  const client = useQueryClient();
  const saved: ProjectRepository[] = project.workspaces.flatMap((workspace) => {
    const id = workspace.metadata?.githubRepositoryId;
    return typeof id === "string" && workspace.repoUrl ? [{ id, fullName: workspace.name, url: workspace.repoUrl, connections: [] }] : [];
  });
  const [draft, setDraft] = useState<ProjectRepository[] | null>(null);
  const [gitlabDraft, setGitlabDraft] = useState<GitLabRepository[]>([]);
  const gitlabWorkspaces = project.workspaces.filter(workspace => workspace.repoUrl && typeof workspace.metadata?.gitlabProjectId === "string");
  const canAddGitlab = project.visibility === "private" && !project.executionWorkspacePolicy?.storageProviderPluginId;
  const [connecting, setConnecting] = useState(false);
  const save = useMutation({
    mutationFn: () => projectsApi.setRepositories(project.id, (draft ?? saved).map(repo => repo.id), gitlabDraft.map(repo => repo.id)),
    onSuccess: (updated) => {
      for (const ref of new Set([project.id, project.urlKey])) {
        client.setQueriesData({ queryKey: queryKeys.projects.detail(ref) }, updated);
        void client.invalidateQueries({ queryKey: queryKeys.projects.detail(ref) });
      }
      void client.invalidateQueries({ queryKey: queryKeys.projects.all(project.companyId) });
      void client.invalidateQueries({ queryKey: queryKeys.projects.detail(project.id) });
      setDraft(null);
      setGitlabDraft([]);
    },
  });
  return <section aria-label="Repositories" className="flex min-w-0 flex-col gap-4 py-4">
    <ProjectRepositoryInput companyId={project.companyId} selected={draft ?? saved} onChange={(repos) => { setDraft(repos); save.reset(); }} onConnect={() => setConnecting(true)} disabled={save.isPending} />
    {gitlabWorkspaces.map(workspace =>
      <div key={workspace.id} className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-3 py-2">
        <span className="text-sm font-medium">{workspace.name}</span>
        <span className="break-all text-xs text-muted-foreground">GitLab · {workspace.defaultRef ?? workspace.repoRef} · {workspace.repoUrl}</span>
      </div>)}
    {canAddGitlab && <GitLabProjectPicker companyId={project.companyId} selected={gitlabDraft}
      attachedIds={gitlabWorkspaces.map(workspace => String(workspace.metadata?.gitlabProjectId))}
      onChange={repositories => { setGitlabDraft(repositories); save.reset(); }} disabled={save.isPending} />}
    {project.workspaces.filter((workspace) => workspace.repoUrl && !workspace.metadata?.githubRepositoryId && !workspace.metadata?.gitlabProjectId).map((workspace) => <LegacyProjectRepository key={workspace.id} workspace={workspace} projectRef={project.urlKey} />)}
    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
      {save.status === "error" && <p role="alert" className="mr-auto text-sm text-destructive">{describeError(save.error).body}</p>}
      {save.isSuccess && <span role="status" className="mr-auto text-sm text-muted-foreground">Changes saved</span>}
      {(draft || gitlabDraft.length > 0) && <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { setDraft(null); setGitlabDraft([]); save.reset(); }}>Discard changes</Button>}
      <Button type="button" disabled={(!draft && !gitlabDraft.length) || save.isPending} onClick={() => save.mutate()}>{save.isPending ? "Saving…" : "Save changes"}</Button>
    </div>
    <Dialog open={connecting} onOpenChange={setConnecting}><DialogContent showCloseButton={false} aria-describedby={undefined} className="max-h-(--sz-calc-18) overflow-y-auto sm:max-w-2xl">
      <DialogTitle className="sr-only">Connect GitHub</DialogTitle>
      <ConnectionSetupFlow host="dialog" serviceSlug="github" forceNewConnection onCancel={() => setConnecting(false)} onComplete={() => {
        void client.invalidateQueries({ queryKey: repositoryOptionsKey(project.companyId) });
        setConnecting(false);
      }} />
    </DialogContent></Dialog>
  </section>;
}
