import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { NavigationPinButton } from "../components/NavigationPinButton";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { projectPinKey, usePinnedNavigation } from "../hooks/usePinnedNavigation";
import { ProjectTile } from "../components/ProjectTile";
import { MembershipAction } from "../components/MembershipAction";
import { StarToggle } from "../components/StarToggle";
import { ArtifactEmptyGraphic } from "@/components/artifacts/v1/ArtifactEmptyGraphic";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { cn, projectUrl } from "../lib/utils";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";
import { ProjectsToolbar, type ProjectSortField, type ProjectSortDir } from "@/components/ProjectsToolbar";
import { Hexagon, Lock, MoreVertical, Settings } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { companyProjectsQuery } from "@/lib/company-projects-query";

function compareProjectNames(left: Project, right: Project) {
  const nameDiff = left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  return nameDiff !== 0 ? nameDiff : left.id.localeCompare(right.id);
}

function projectTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function compareOptionalTime(
  left: Date | string | null | undefined,
  right: Date | string | null | undefined,
  sortDir: ProjectSortDir,
) {
  const leftTime = projectTime(left);
  const rightTime = projectTime(right);
  if (leftTime === null && rightTime === null) return 0;
  if (leftTime === null) return 1;
  if (rightTime === null) return -1;
  return sortDir === "asc" ? leftTime - rightTime : rightTime - leftTime;
}

function sortProjects(projects: Project[], sortField: ProjectSortField, sortDir: ProjectSortDir) {
  return [...projects].sort((left, right) => {
    let comparison = 0;
    if (sortField === "name") {
      comparison = compareProjectNames(left, right);
      return sortDir === "asc" ? comparison : -comparison;
    }

    if (sortField === "updated") comparison = compareOptionalTime(left.updatedAt, right.updatedAt, sortDir);
    else if (sortField === "created") comparison = compareOptionalTime(left.createdAt, right.createdAt, sortDir);
    else comparison = compareOptionalTime(left.targetDate, right.targetDate, sortDir);

    if (comparison === 0) comparison = compareProjectNames(left, right);
    return comparison;
  });
}

export function Projects() {
  const { selectedCompanyId } = useCompany();
  const workspace = useCoordinatorWorkspaceEnabled();
  const pins = usePinnedNavigation(selectedCompanyId, workspace.enabled && workspace.loaded ? workspace.userId : null);
  const pinButtonContainersRef = useRef<Map<string, HTMLSpanElement>>(new Map());
  const pendingFocusPinKeyRef = useRef<string | null>(null);
  const togglePin = useCallback(
    (pinKey: string) => {
      pendingFocusPinKeyRef.current = pinKey;
      pins.toggle(pinKey);
    },
    [pins.toggle],
  );
  const pinControls = useMemo(
    () => ({
      keys: pins.keys,
      canPin: pins.canPin,
      toggle: togglePin,
    }),
    [pins.canPin, pins.keys, togglePin],
  );

  useLayoutEffect(() => {
    const pinKey = pendingFocusPinKeyRef.current;
    if (!pinKey) return;
    pendingFocusPinKeyRef.current = null;
    const button = pinButtonContainersRef.current.get(pinKey)?.querySelector<HTMLButtonElement>("button");
    if (button && document.activeElement !== button) {
      button.focus();
    }
  }, [pins.keys]);
  const { openNewProject } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [query, setQuery] = useState("");
  const [sortField, setSortField] = useState<ProjectSortField>("name");
  const [sortDir, setSortDir] = useState<ProjectSortDir>("asc");

  useEffect(() => {
    setBreadcrumbs([{ label: "Projects" }]);
  }, [setBreadcrumbs]);

  const projectsQuery = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: allProjects, isLoading } = projectsQuery;
  const projectsView = useQueryView(projectsQuery);
  usePageContentReady(
    !selectedCompanyId || (!isLoading && projectsView.kind !== "loading" && projectsView.kind !== "reconnecting"),
  );
  const membershipsQuery = useResourceMemberships(selectedCompanyId);
  const membershipMutation = useResourceMembershipMutation(selectedCompanyId);
  const projects = useMemo(
    () => allProjects ?? [],
    [allProjects],
  );
  const sortedProjects = useMemo(
    () => {
      const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const matching = projects.filter(project => {
        const text = `${project.name} ${project.description ?? ""}`.toLocaleLowerCase();
        return words.every(word => text.includes(word));
      });
      return sortProjects(matching, sortField, sortDir);
    },
    [projects, query, sortDir, sortField],
  );
  const groupedProjects = useMemo(() => {
    type ProjectEntry = { project: Project; pinKey: string | null };
    const groups = {
      pinned: [] as ProjectEntry[],
      mine: [] as ProjectEntry[],
      other: [] as ProjectEntry[],
    };

    for (const project of sortedProjects) {
      const pinKey = pins.canPin ? projectPinKey(project) : null;
      if (pinKey && pins.keys?.has(pinKey)) {
        groups.pinned.push({ project, pinKey });
        continue;
      }
      const state = resourceMembershipState(membershipsQuery.data, "project", project.id);
      if (state === "left") groups.other.push({ project, pinKey });
      else groups.mine.push({ project, pinKey });
    }

    return groups;
  }, [membershipsQuery.data, pins.canPin, pins.keys, sortedProjects]);

  if (!selectedCompanyId) {
    return <EmptyState icon={Hexagon} message="Select an organization to view projects." />;
  }

  // Keep a loaded list on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (isLoading || projectsView.kind === "reconnecting") {
    return <PageSkeleton variant="list" />;
  }
  if (projectsView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={projectsView.error}
        action="load projects"
        onRetry={projectsView.retry}
        retrying={projectsView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      <ProjectsToolbar query={query} onQueryChange={setQuery} sortField={sortField} sortDir={sortDir}
        onSortChange={(field, direction) => { setSortField(field); setSortDir(direction); }} onNewProject={openNewProject} />

      {pins.error && <p role="alert" className="text-sm text-destructive">{pins.error}</p>}

      {!isLoading && projects.length === 0 && (
        <EmptyState
          icon={Hexagon}
          graphic={<ArtifactEmptyGraphic stack />}
          message="No projects yet."
          action="Create project"
          hideActionIcon
          onAction={openNewProject}
        />
      )}

      {projects.length > 0 && sortedProjects.length === 0 && <p className="text-sm text-muted-foreground">No projects match your search.</p>}

      {sortedProjects.length > 0 && (
        <div className="space-y-6">
          {([
            ["Pinned", groupedProjects.pinned],
            ["My Projects", groupedProjects.mine],
            ["Other Projects", groupedProjects.other],
          ] as const).map(([label, sectionProjects]) => {
            if (sectionProjects.length === 0) return null;

            return (
              <section key={label} className="space-y-2.5">
                <h2 className="text-sm font-medium text-muted-foreground">{label}</h2>
                <div role="list" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {sectionProjects.map(({ project, pinKey }) => {
                    const state = resourceMembershipState(membershipsQuery.data, "project", project.id);
                    const pending = membershipMutation.isPending &&
                      membershipMutation.variables?.resourceType === "project" &&
                      membershipMutation.variables.resourceId === project.id;
                    const starPending = pending && membershipMutation.variables?.starred !== undefined;
                    const joinLeavePending = pending && membershipMutation.variables?.starred === undefined;
                    const starred = isStarred(membershipsQuery.data, "project", project.id);
                    const settingsHref = `${projectUrl(project)}/configuration`;
                    return (
                      <div
                        key={project.id}
                        role="listitem"
                        className={cn(
                          "group relative flex min-w-0 items-center gap-3 rounded-xl bg-muted/50 px-4 py-3.5 transition-colors hover:bg-muted",
                          state === "left" && "text-foreground/55",
                        )}
                      >
                        <ProjectTile color={project.color ?? null} icon={project.icon ?? null} size="md" />
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <Link
                            to={projectUrl(project)}
                            title={project.name}
                            className="block min-w-0 truncate text-sm font-medium text-inherit no-underline outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
                          >
                            {project.name}
                          </Link>
                          {project.visibility === "private" ? (
                            <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private project" />
                          ) : null}
                        </div>
                        <div className="relative z-10 flex shrink-0 items-center gap-1">
                          {pinKey && (
                            <span
                              className="inline-flex"
                              ref={(node) => {
                                if (!node) return;
                                pinButtonContainersRef.current.set(pinKey, node);
                                return () => {
                                  if (pinButtonContainersRef.current.get(pinKey) === node) {
                                    pinButtonContainersRef.current.delete(pinKey);
                                  }
                                };
                              }}
                            >
                              <NavigationPinButton
                                pinKey={pinKey}
                                label={project.name}
                                pins={pinControls}
                                className="size-7 shrink-0 opacity-0 transition-opacity hover:bg-background/60 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                              />
                            </span>
                          )}
                          {workspace.loaded && !workspace.enabled && (
                            <>
                              <MembershipAction
                                state={state}
                                pending={joinLeavePending}
                                pendingState={joinLeavePending ? membershipMutation.variables?.state : null}
                                resourceName={project.name}
                                onJoin={() => membershipMutation.mutate({
                                  resourceType: "project",
                                  resourceId: project.id,
                                  resourceName: project.name,
                                  state: "joined",
                                })}
                                onLeave={() => membershipMutation.mutate({
                                  resourceType: "project",
                                  resourceId: project.id,
                                  resourceName: project.name,
                                  state: "left",
                                })}
                              />
                              <StarToggle
                                size="row"
                                starred={starred}
                                pending={starPending}
                                resourceName={project.name}
                                onToggle={(next) => membershipMutation.mutate({
                                  resourceType: "project",
                                  resourceId: project.id,
                                  resourceName: project.name,
                                  starred: next,
                                })}
                              />
                            </>
                          )}
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label={`Project actions for ${project.name}`}
                                className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-background/60 data-[state=open]:text-foreground"
                              >
                                <MoreVertical className="size-4" aria-hidden />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem asChild>
                                <Link to={settingsHref} className="cursor-pointer">
                                  <Settings className="size-4" aria-hidden />
                                  <span>Settings</span>
                                </Link>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
