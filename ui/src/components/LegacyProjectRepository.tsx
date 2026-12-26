import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Project, ProjectWorkspace } from "@paperclipai/shared";
import { Link } from "lucide-react";
import { projectsApi } from "@/api/projects";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/** Preserve manual URL editing for workspaces created before the GitHub picker. */
export function LegacyProjectRepository({ workspace, projectRef }: { workspace: ProjectWorkspace; projectRef: string }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const repoUrl = draft?.trim() || null;
      if (!repoUrl && !workspace.cwd && !workspace.remoteWorkspaceRef) {
        await projectsApi.removeWorkspace(workspace.projectId, workspace.id);
        return null;
      }
      return projectsApi.updateWorkspace(workspace.projectId, workspace.id, { repoUrl });
    },
    onSuccess: (updated) => {
      for (const ref of new Set([workspace.projectId, projectRef])) {
        client.setQueriesData<Project>({ queryKey: queryKeys.projects.detail(ref) }, (project) => {
          if (!project) return project;
          const workspaces = updated
            ? project.workspaces.map((entry) => entry.id === updated.id ? updated : entry)
            : project.workspaces.filter((entry) => entry.id !== workspace.id);
          const primaryWorkspace = project.primaryWorkspace?.id === workspace.id ? updated : project.primaryWorkspace;
          const codebase = project.codebase?.workspaceId === workspace.id
            ? updated
              ? { ...project.codebase, repoUrl: updated.repoUrl }
              : { ...project.codebase, workspaceId: null, repoUrl: null, repoRef: null, defaultRef: null, repoName: null }
            : project.codebase;
          return { ...project, workspaces, primaryWorkspace, codebase };
        });
        void client.invalidateQueries({ queryKey: queryKeys.projects.detail(ref) });
      }
      void client.invalidateQueries({ queryKey: queryKeys.projects.all(workspace.companyId) });
      setDraft(null);
    },
  });
  return <div className="flex min-w-0 flex-col gap-2">
    <span className="text-xs text-muted-foreground">Existing repo URL</span>
    {draft === null ? <div className="flex min-w-0 items-center gap-3 rounded-md border border-border px-3 py-2">
      <Link className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 break-all text-sm">{workspace.repoUrl}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(workspace.repoUrl ?? "")}>Edit</Button>
    </div> : <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (!save.isPending) save.mutate(); }}>
      <Input aria-label="Existing repo URL" type="url" value={draft} disabled={save.isPending} onChange={(event) => setDraft(event.target.value)} />
      {save.status === "error" && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
      <div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={save.isPending} onClick={() => setDraft(null)}>Cancel</Button><Button type="submit" disabled={save.isPending}>Save URL</Button></div>
    </form>}
  </div>;
}
