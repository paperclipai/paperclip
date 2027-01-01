import { useEffect, useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Folder, Lock } from "lucide-react";
import type { ChatExecutionDefaults as Defaults, Project, TaskWorkspaceSelection } from "@paperclipai/shared";
import { executionWorkspacesApi } from "@/api/execution-workspaces";
import { InlineEntitySelector, type InlineEntityOption } from "@/components/InlineEntitySelector";
import { getProjectIcon } from "@/lib/project-icons";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { getRecentProjectIds, trackRecentProject } from "@/lib/recent-projects";

const NO_PROJECT_OPTION_ID = "__no_project__";
const EMPTY_PROJECTS: Project[] = [];

function selectionKey(value: TaskWorkspaceSelection | null | undefined): string {
  if (value === undefined) return "inherit";
  if (value === null) return "clear";
  if (value.kind === "task_directory") return "task";
  if (value.kind === "existing") return `existing:${value.workspaceId}`;
  return `source:${value.projectWorkspaceId}:${value.mode}`;
}

function visibleDefaults(value: Defaults | null | undefined, allowWorkspace: boolean): Defaults {
  if (!value) return {};
  if (allowWorkspace) return value;
  const { workspace: _ignored, ...rest } = value;
  return rest;
}

export function ChatExecutionDefaults({ companyId, value, resource = false, allowWorkspace = true, onSave }: {
  companyId: string;
  value: Defaults | null | undefined;
  resource?: boolean;
  allowWorkspace?: boolean;
  onSave: (defaults: Defaults | null) => Promise<void>;
}) {
  const id = useId();
  const [draft, setDraft] = useState<Defaults | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedFrom, setSavedFrom] = useState<string | null>(null);
  const projects = useQuery({ ...companyProjectsQuery(companyId) });
  const workspaces = useQuery({
    queryKey: ["channel-workspace-choices", companyId],
    queryFn: () => executionWorkspacesApi.listSummaries(companyId, { selectableForTask: true }),
    enabled: allowWorkspace,
  });
  const normalizedValue = useMemo(() => visibleDefaults(value, allowWorkspace), [allowWorkspace, value]);
  const current = draft ?? normalizedValue;
  const valueKey = JSON.stringify(normalizedValue);
  const saved = savedFrom !== null;
  // Keep the accepted selections until the parent publishes refreshed defaults.
  useEffect(() => {
    if (savedFrom !== null && savedFrom !== valueKey) setDraft(null);
  }, [savedFrom, valueKey]);
  const projectList = projects.data ?? EMPTY_PROJECTS;
  const projectsById = useMemo(
    () => new Map(projectList.map((project) => [project.id, project])),
    [projectList],
  );
  const [recentProjectIds, setRecentProjectIds] = useState<string[]>(() => getRecentProjectIds());
  useEffect(() => {
    setRecentProjectIds(getRecentProjectIds());
  }, [companyId]);
  const noneLabel = resource ? "Use connection defaults" : "Use task defaults";
  const projectValue = current.projectId === undefined ? "" : (current.projectId ?? NO_PROJECT_OPTION_ID);
  const unavailableProjectId =
    current.projectId && !projects.isPending && !projectsById.has(current.projectId)
      ? current.projectId
      : null;
  const projectOptions = useMemo<InlineEntityOption[]>(() => {
    const options: InlineEntityOption[] = [
      {
        id: NO_PROJECT_OPTION_ID,
        label: "No project",
        searchText: "no project none clear",
      },
    ];
    if (unavailableProjectId) {
      options.push({
        id: unavailableProjectId,
        label: "Saved project (unavailable)",
        searchText: "saved project unavailable",
      });
    }
    for (const project of projectList) {
      options.push({
        id: project.id,
        label: project.name,
        searchText: project.description ?? "",
      });
    }
    return options;
  }, [projectList, unavailableProjectId]);
  const workspaceValue = selectionKey(current.workspace);
  const choices = useMemo(() => {
    const map = new Map<string, TaskWorkspaceSelection>();
    if (!allowWorkspace) return map;
    map.set("task", { kind: "task_directory" });
    for (const project of projectList) {
      for (const source of project.workspaces ?? []) {
        for (const mode of ["managed_isolated", "shared"] as const) {
          map.set(`source:${source.id}:${mode}`, { kind: "configured_source", projectWorkspaceId: source.id, mode });
        }
      }
    }
    for (const workspace of workspaces.data ?? []) {
      map.set(`existing:${workspace.id}`, { kind: "existing", workspaceId: workspace.id });
    }
    return map;
  }, [allowWorkspace, projectList, workspaces.data]);
  const dirty = !saved && JSON.stringify(current) !== valueKey;
  const change = (next: Defaults) => { setDraft(next); setSavedFrom(null); setError(null); };
  const handleProjectChange = (nextId: string) => {
    if (nextId === projectValue) return;
    const { projectId: _previous, ...rest } = current;
    if (!nextId) {
      change(rest);
      return;
    }
    if (nextId === NO_PROJECT_OPTION_ID) {
      change({ ...rest, projectId: null });
      return;
    }
    if (projectsById.has(nextId)) {
      trackRecentProject(nextId);
      setRecentProjectIds(getRecentProjectIds());
    }
    change({ ...rest, projectId: nextId });
  };
  const loadError = projects.isError || (allowWorkspace && workspaces.isError);
  return <form className="space-y-3" aria-labelledby={`${id}-title`} onSubmit={async (event) => {
    event.preventDefault();
    if (pending || !dirty) return;
    setPending(true); setError(null); setSavedFrom(null);
    const payload = visibleDefaults(current, allowWorkspace);
    try { await onSave(Object.keys(payload).length ? payload : null); setSavedFrom(valueKey); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn’t save task defaults. Try again."); }
    finally { setPending(false); }
  }}>
    <div className="space-y-1">
      <h3 id={`${id}-title`} className="text-sm font-semibold">Task defaults</h3>
      <p className="text-sm text-muted-foreground">
        {allowWorkspace
          ? "Applies to new conversations. Existing tasks keep their files and project."
          : "Applies to new conversations. Existing tasks keep their project."}
      </p>
    </div>
    {loadError && <p role="alert" className="text-sm text-destructive">
      {allowWorkspace ? "Couldn’t load available projects or workspaces." : "Couldn’t load available projects."}{" "}
      <button type="button" className="underline" onClick={() => {
        void projects.refetch();
        if (allowWorkspace) void workspaces.refetch();
      }}>Try again</button>
    </p>}
    <div className="space-y-2">
      <label htmlFor={`${id}-project`} className="block text-sm font-medium">Project</label>
      <InlineEntitySelector
        id={`${id}-project`}
        value={projectValue}
        options={projectOptions}
        recentOptionIds={recentProjectIds}
        placeholder={noneLabel}
        mobileTitle="Select project"
        noneLabel={noneLabel}
        noneAtTop
        openOnFocus={false}
        searchPlaceholder="Search projects..."
        emptyMessage="No projects found."
        disabled={pending || projects.isPending}
        className="h-9 w-full justify-start gap-2 bg-background px-3 font-normal hover:bg-accent/50"
        contentClassName="w-(--radix-popover-trigger-width) min-w-(--sz-calc-6)"
        onChange={handleProjectChange}
        renderTriggerValue={(option) => {
          if (!option) {
            const loadingSavedProject = Boolean(current.projectId && projects.isPending);
            return (
              <>
                <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate text-muted-foreground">
                  {loadingSavedProject ? "Loading project…" : noneLabel}
                </span>
                <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
              </>
            );
          }
          if (option.id === NO_PROJECT_OPTION_ID) {
            return (
              <>
                <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">{option.label}</span>
                <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
              </>
            );
          }
          const project = projectsById.get(option.id);
          const ProjectIcon = getProjectIcon(project?.icon);
          return (
            <>
              <ProjectIcon
                className="size-4 shrink-0"
                style={project ? { color: project.color ?? "var(--project-seed)" } : undefined}
                aria-hidden
              />
              <span className={project ? "truncate" : "truncate text-muted-foreground"}>{option.label}</span>
              {project?.visibility === "private" ? (
                <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private project" />
              ) : null}
              <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
            </>
          );
        }}
        renderOption={(option) => {
          if (!option.id || option.id === NO_PROJECT_OPTION_ID) {
            return (
              <>
                <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </>
            );
          }
          const project = projectsById.get(option.id);
          const ProjectIcon = getProjectIcon(project?.icon);
          return (
            <>
              <ProjectIcon
                className="size-4 shrink-0"
                style={project ? { color: project.color ?? "var(--project-seed)" } : undefined}
                aria-hidden
              />
              <span className={project ? "min-w-0 flex-1 truncate" : "min-w-0 flex-1 truncate text-muted-foreground"}>
                {option.label}
              </span>
              {project?.visibility === "private" ? (
                <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private project" />
              ) : null}
            </>
          );
        }}
      />
      {!allowWorkspace && (
        <p className="text-xs text-muted-foreground">
          {current.projectId
            ? "New tasks use the project’s default workspace. Project access is checked for each task."
            : resource && current.projectId === undefined
              ? "New tasks inherit the connection’s project and its default workspace. Project access is checked for each task."
              : "New tasks use the default task workspace. Select a project to use its default workspace."}
        </p>
      )}
    </div>
    {allowWorkspace && (
      <div className="space-y-2">
        <label htmlFor={`${id}-workspace`} className="text-sm font-medium">Workspace</label>
        <NativeSelect id={`${id}-workspace`} value={workspaceValue} disabled={pending || projects.isPending || workspaces.isPending} onChange={(event) => {
          const key = event.target.value;
          const { workspace: _previous, ...rest } = current;
          if (key === "inherit") change(rest);
          else if (key === "clear") change({ ...rest, workspace: null });
          else { const workspace = choices.get(key); if (workspace) change({ ...rest, workspace }); }
        }}>
          <option value="inherit">{resource ? "Use connection defaults" : "Use project or task defaults"}</option>
          {resource && <option value="clear">Use project or task defaults</option>}
          {!resource && workspaceValue === "clear" && <option value="clear">Use project or task defaults</option>}
          <option value="task">Task files — separate folder</option>
          {current.workspace && !choices.has(workspaceValue) && <option value={workspaceValue}>Saved workspace (unavailable)</option>}
          {projectList.filter((project) => project.workspaces?.length).map((project) => <optgroup key={project.id} label={project.name}>
            {project.workspaces.flatMap((source) => [
              <option key={`${source.id}:isolated`} value={`source:${source.id}:managed_isolated`}>{source.name} — isolated checkout</option>,
              <option key={`${source.id}:shared`} value={`source:${source.id}:shared`}>{source.name} — shared folder</option>,
            ])}
          </optgroup>)}
          {(workspaces.data?.length ?? 0) > 0 && <optgroup label="Existing workspaces">{workspaces.data!.map((workspace) => <option key={workspace.id} value={`existing:${workspace.id}`}>{workspace.name}</option>)}</optgroup>}
        </NativeSelect>
        <p className="text-xs text-muted-foreground">Project and workspace access is checked for each task. A shared folder must also be allowed by the agent’s execution policy.</p>
      </div>
    )}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex items-center justify-between gap-3">
      <div>{dirty ? <Button type="button" variant="ghost" disabled={pending} onClick={() => { setDraft(null); setError(null); }}>Cancel</Button> : saved ? <span role="status" className="text-sm text-muted-foreground">Saved for new tasks.</span> : null}</div>
      <Button type="submit" disabled={!dirty || pending}>{pending ? "Saving…" : "Save defaults"}</Button>
    </div>
  </form>;
}
