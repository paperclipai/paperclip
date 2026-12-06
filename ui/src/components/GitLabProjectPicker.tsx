import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { GitFork } from "lucide-react";
import { projectsApi, type GitLabRepository } from "@/api/projects";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/select";

export function GitLabProjectPicker({ companyId, selected, onChange, disabled, attachedIds = [] }: {
  companyId: string;
  selected: GitLabRepository[];
  onChange: (repositories: GitLabRepository[]) => void;
  disabled: boolean;
  attachedIds?: readonly string[];
}) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [connectError, setConnectError] = useState(false);
  const connect = useMutation({ mutationFn: () => projectsApi.startGitLabOAuth(companyId) });
  const catalog = useQuery({
    queryKey: ["gitlab-project-repositories", companyId, search, page],
    queryFn: () => projectsApi.gitlabRepositoryOptions(companyId, search, page),
    enabled: open,
    refetchOnWindowFocus: "always",
  });
  const selectedIds = new Set([...attachedIds, ...selected.map(repo => repo.id)]);
  const repositories = (catalog.data?.repositories ?? []).filter(repo => !selectedIds.has(repo.id));
  const limitReached = selected.length >= 10;

  async function connectGitLab() {
    setConnectError(false);
    const tab = window.open("about:blank", "_blank");
    if (!tab) {
      setConnectError(true);
      return;
    }
    tab.opener = null;
    try {
      const { url } = await connect.mutateAsync();
      tab.location.href = url;
    } catch {
      tab.close();
      setConnectError(true);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {selected.map(repo => <div key={repo.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2 text-sm">
        <span className="min-w-0 flex-1 break-all">{repo.fullName} · {repo.defaultBranch}</span>
        <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label={`Remove ${repo.fullName}`}
          onClick={() => onChange(selected.filter(item => item.id !== repo.id))}>Remove</Button>
      </div>)}
      {limitReached && <p role="status" className="text-xs text-muted-foreground">Up to 10 GitLab repositories can be added at a time.</p>}
      {!open ? <Button type="button" variant="outline" className="w-full justify-start" disabled={disabled || limitReached} onClick={() => setOpen(true)}>
        <GitFork className="size-4" aria-hidden="true" />Add GitLab repo
      </Button> : <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-2 py-2">
        <legend className="text-sm font-medium">GitLab repositories</legend>
        {catalog.data?.enabled === false
          ? <p role="status" className="text-sm text-muted-foreground">The GitLab catalog is unavailable. Ask an administrator to configure repository access.</p>
          : catalog.data?.connectRequired
            ? <p role="status" className="text-sm text-muted-foreground">Authorize GitLab in a separate tab, then return here.</p>
            : catalog.data && <>
            <div className="flex gap-2">
              <input type="search" aria-label="Search GitLab repositories" maxLength={100} value={input} onChange={event => setInput(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); setPage(1); setSearch(input.trim()); } }}
                className="min-w-0 flex-1 rounded-md border border-input px-2 text-base md:text-sm" />
              <Button type="button" variant="outline" onClick={() => { setPage(1); setSearch(input.trim()); }}>Search</Button>
            </div>
            <NativeSelect aria-label="GitLab repository" disabled={limitReached} value="" onChange={event => {
              const repo = repositories.find(item => item.id === event.target.value);
              if (repo && !limitReached) onChange([...selected, repo]);
            }}>
              <option value="" disabled>{repositories.length ? "Choose a repository" : "No repositories on this page"}</option>
              {repositories.map(repo => <option key={repo.id} value={repo.id}>{repo.fullName} · {repo.defaultBranch}</option>)}
            </NativeSelect>
            <div className="flex gap-2">
              {page > 1 && <Button type="button" variant="ghost" onClick={() => setPage(value => value - 1)}>Previous page</Button>}
              {catalog.data?.hasNextPage && page < 1000 && <Button type="button" variant="ghost" onClick={() => setPage(value => value + 1)}>Next page</Button>}
            </div>
          </>}
        {!catalog.data && catalog.isPending && <p role="status" className="text-sm text-muted-foreground">Loading GitLab repositories…</p>}
        {catalog.error && <p role="alert" className="text-sm text-destructive">GitLab repositories could not be loaded. Try restoring access or refreshing the list.</p>}
        {(catalog.data?.connectRequired || (catalog.error && catalog.data?.oauthEnabled)) && (
          <Button type="button" variant="outline" disabled={connect.isPending} onClick={() => void connectGitLab()}>
            {connect.isPending ? "Opening GitLab…" : "Connect GitLab"}
          </Button>
        )}
        {(catalog.data?.connectRequired || catalog.error) && (
          <Button type="button" variant="ghost" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}>
            Refresh GitLab access
          </Button>
        )}
        {connectError && <p role="alert" className="text-sm text-destructive">Could not open GitLab authorization. Allow pop-ups for Paperclip and try again.</p>}
        <Button type="button" variant="ghost" className="self-start" onClick={() => setOpen(false)}>Close GitLab picker</Button>
      </fieldset>}
    </div>
  );
}
