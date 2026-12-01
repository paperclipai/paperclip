import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Hexagon, Lock, Plus } from "lucide-react";
import type { Agent, Project } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { NavigationPinButton } from "../components/NavigationPinButton";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { projectPinKey, usePinnedNavigation } from "../hooks/usePinnedNavigation";
import { useAttentionViewFeed } from "../hooks/useAttentionViews";
import { MembershipAction } from "../components/MembershipAction";
import { StarToggle } from "../components/StarToggle";
import { ToolbarSearch } from "../components/ToolbarSearch";
import { ArtifactEmptyGraphic } from "@/components/artifacts/v1/ArtifactEmptyGraphic";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Panel, panelColumnHeaderClassName } from "../components/Panel";
import { Button } from "@/components/ui/button";
import { BetMark, BetPageHead, BetPill, BetSegmented } from "../components/project-bets/BetParts";
import {
  attentionCountsByProject,
  defaultSortDir,
  filterProjectBetRows,
  formatTargetDate,
  groupProjectBetRows,
  isOverBudget,
  plural,
  projectBetState,
  projectCycle,
  sortProjectBetRows,
  type ProjectBetRow,
  type ProjectFilterKey,
  type ProjectGroupKey,
  type ProjectSortKey,
  type SortDir,
} from "../components/project-bets/project-bets";
import { agentsApi } from "../api/agents";
import { costsApi } from "../api/costs";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { cn, formatCents, formatProjectBudget, projectUrl } from "../lib/utils";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";
import { companyProjectsQuery } from "@/lib/company-projects-query";

const FILTERS = [
  { value: "active", label: "Active" },
  { value: "finished", label: "Finished" },
  { value: "all", label: "All" },
] as const satisfies ReadonlyArray<{ value: ProjectFilterKey; label: string }>;

const GROUPS = [
  { value: "cycle", label: "Cycle" },
  { value: "status", label: "Status" },
  { value: "none", label: "None" },
] as const satisfies ReadonlyArray<{ value: ProjectGroupKey; label: string }>;

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function useStoredChoice<T extends string>(key: string, allowed: readonly T[], fallback: T) {
  const [value, setValue] = useState<T>(() => readStored(key, allowed, fallback));
  const update = (next: T) => {
    setValue(next);
    try { localStorage.setItem(key, next); } catch {}
  };
  return [value, update] as const;
}

/** "2026-11-01" for a local year and month; a negative month rolls back a year. */
function monthStart(year: number, monthIndex: number) {
  const date = new Date(year, monthIndex, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-01`;
}

function sumCents(rows: ProjectBetRow[], pick: (row: ProjectBetRow) => number | null) {
  return rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
}

/** The two cycle cards: what is due this month, and how last month ended. */
function CycleReview({ rows, spendKnown }: { rows: ProjectBetRow[]; spendKnown: boolean }) {
  const now = rows.filter((row) => row.cycle.relation === "this month");
  const last = rows.filter((row) => row.cycle.relation === "last month");
  const today = new Date();
  const thisMonthLabel = projectCycle(monthStart(today.getFullYear(), today.getMonth())).label;
  const lastMonthLabel = projectCycle(monthStart(today.getFullYear(), today.getMonth() - 1)).label;
  const money = (group: ProjectBetRow[]) => {
    const budget = sumCents(group, (row) => row.budgetCents);
    const spent = spendKnown ? formatCents(sumCents(group, (row) => row.spentCents)) : "Spend unknown";
    return budget > 0 ? `${spent} spent of ${formatCents(budget)} budgeted` : `${spent} spent`;
  };
  const waiting = now.filter((row) => row.state.tone === "held").length;
  const failing = now.filter((row) => row.state.tone === "failed").length;
  const finishedNow = now.filter((row) => row.state.label === "Completed").length;
  const finishedLast = last.filter((row) => row.state.label === "Completed").length;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <section aria-label="This cycle" className="flex flex-col gap-1 rounded-xl border border-border px-5 py-4">
        <span className="text-sm text-muted-foreground">This cycle · due in {thisMonthLabel}</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
          {now.length ? `${finishedNow} of ${plural(now.length, "project")} completed` : "Nothing due this month"}
        </span>
        <span className="text-sm tabular-nums text-muted-foreground">
          {now.length
            ? [money(now), `${waiting} waiting on you`, `${failing} over budget or paused`].join(" · ")
            : "Give a project a target date to place it in a cycle."}
        </span>
      </section>
      <section aria-label="Last cycle" className="flex flex-col gap-1 rounded-xl border border-border px-5 py-4">
        <span className="text-sm text-muted-foreground">Last cycle · due in {lastMonthLabel}</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
          {last.length ? `Completed ${finishedLast} of ${last.length}` : "Nothing was due"}
        </span>
        <span className="text-sm tabular-nums text-muted-foreground">
          {last.length ? `${money(last)} · ${plural(sumCents(last, (row) => row.taskCount), "task")}` : "No project had a target date last month."}
        </span>
      </section>
    </div>
  );
}

function SortHeader({
  label,
  sortKey,
  active,
  dir,
  onSort,
  className,
  align = "start",
}: {
  label: string;
  sortKey: ProjectSortKey;
  active: boolean;
  dir: SortDir;
  onSort: (key: ProjectSortKey) => void;
  className?: string;
  align?: "start" | "end";
}) {
  const Arrow = dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <div className={className} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"} role="columnheader">
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          "inline-flex w-full items-center gap-1 uppercase tracking-wider hover:text-foreground",
          align === "end" && "justify-end",
          active && "text-foreground",
        )}
      >
        {label}
        {active ? <Arrow className="size-3" aria-hidden /> : null}
      </button>
    </div>
  );
}

function projectLine(row: ProjectBetRow): { text: string; tone: "held" | "failed" | null } | null {
  if (row.waitingCount > 0) return { text: `${plural(row.waitingCount, "decision")} waiting on you`, tone: "held" };
  if (row.project.pauseReason === "budget") return { text: "Paused by the budget hard stop", tone: "failed" };
  const description = row.project.description?.trim().split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "");
  if (description) return { text: description, tone: null };
  if (row.project.goals.length) return { text: row.project.goals.map((goal) => goal.title).join(" · "), tone: null };
  return null;
}

export function Projects() {
  const { selectedCompanyId } = useCompany();
  const workspace = useCoordinatorWorkspaceEnabled();
  const pins = usePinnedNavigation(workspace.enabled && workspace.loaded ? workspace.userId : null);
  const { openNewProject } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useStoredChoice<ProjectFilterKey>("paperclip:projects-filter", ["active", "finished", "all"], "active");
  const [group, setGroup] = useStoredChoice<ProjectGroupKey>("paperclip:projects-group", ["cycle", "status", "none"], "cycle");
  const [sortKey, setSortKey] = useState<ProjectSortKey>("status");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  useEffect(() => {
    setBreadcrumbs([{ label: "Projects" }]);
  }, [setBreadcrumbs]);

  const projectsQuery = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: allProjects, isLoading } = projectsQuery;
  const projectsView = useQueryView(projectsQuery);
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? "__none__"),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const costsQuery = useQuery({
    queryKey: [...queryKeys.costs(selectedCompanyId ?? "__none__"), "by-project", "all"],
    queryFn: () => costsApi.byProject(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    staleTime: 30_000,
  });
  const attentionFeed = useAttentionViewFeed(selectedCompanyId, "mine");
  const membershipsQuery = useResourceMemberships(selectedCompanyId);
  const membershipMutation = useResourceMembershipMutation(selectedCompanyId);

  const rows = useMemo<ProjectBetRow[]>(() => {
    const agentNames = new Map<string, string>((agents ?? []).map((agent: Agent) => [agent.id, agent.name]));
    const spend = new Map<string, number>();
    for (const row of costsQuery.data ?? []) if (row.projectId) spend.set(row.projectId, row.costCents);
    const waiting = attentionCountsByProject(attentionFeed.data?.items);
    const now = new Date();
    return (allProjects ?? []).map((project: Project) => {
      const spentCents = costsQuery.data ? spend.get(project.id) ?? 0 : null;
      const budgetCents = project.budget?.amountCents ?? null;
      const waitingCount = waiting.get(project.id) ?? 0;
      return {
        project,
        state: projectBetState(project, { waitingCount, overBudget: isOverBudget(spentCents, budgetCents) }),
        cycle: projectCycle(project.targetDate, now),
        leadName: project.leadAgentId ? agentNames.get(project.leadAgentId) ?? null : null,
        spentCents,
        budgetCents,
        waitingCount,
        taskCount: project.taskCount ?? 0,
      };
    });
  }, [agents, allProjects, attentionFeed.data?.items, costsQuery.data]);

  const visibleRows = useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const matching = rows.filter((row) => {
      const text = `${row.project.name} ${row.project.description ?? ""} ${row.leadName ?? ""}`.toLocaleLowerCase();
      return words.every((word) => text.includes(word));
    });
    return sortProjectBetRows(filterProjectBetRows(matching, filter), sortKey, sortDir);
  }, [filter, query, rows, sortDir, sortKey]);
  const groups = useMemo(() => groupProjectBetRows(visibleRows, group), [group, visibleRows]);

  const onSort = (key: ProjectSortKey) => {
    if (key === sortKey) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else {
      setSortKey(key);
      setSortDir(defaultSortDir(key));
    }
  };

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

  const header = (props: { sortKey: ProjectSortKey; label: string; className?: string; align?: "start" | "end" }) => (
    <SortHeader {...props} active={sortKey === props.sortKey} dir={sortDir} onSort={onSort} />
  );
  const showMembership = workspace.loaded && !workspace.enabled;
  // Join or leave, star and pin need room; pin alone needs one icon.
  const actionsWidth = showMembership ? "w-32" : pins.canPin ? "w-6" : "hidden";
  const filterLabel = FILTERS.find((option) => option.value === filter)?.label.toLowerCase() ?? "";

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <BetPageHead
        title="Projects"
        sub="Where each project stands, what it has spent against its budget, and what it is waiting on. A project's cycle is the month of its target date."
        right={
          <Button variant="outline" onClick={openNewProject}>
            <Plus className="size-4" aria-hidden />
            New project
          </Button>
        }
      />

      {pins.error && <p role="alert" className="text-sm text-destructive">{pins.error}</p>}

      {rows.length === 0 ? (
        <EmptyState
          icon={Hexagon}
          graphic={<ArtifactEmptyGraphic stack />}
          message="No projects yet."
          action="Create project"
          hideActionIcon
          onAction={openNewProject}
        />
      ) : (
        <>
          <CycleReview rows={rows} spendKnown={!!costsQuery.data} />

          <div data-canonical-toolbar="projects" role="toolbar" aria-label="Projects controls" className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <ToolbarSearch query={query} onQueryChange={setQuery} label="Search projects" placeholder="Search projects…" />
            </div>
            <BetSegmented label="Show" options={FILTERS} value={filter} onChange={setFilter} />
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Group</span>
              <BetSegmented label="Group by" options={GROUPS} value={group} onChange={setGroup} />
            </div>
          </div>

          {visibleRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {query.trim() ? "No projects match your search." : `No ${filterLabel} projects.`}
            </p>
          ) : (
            <div className="flex flex-col gap-6">
              {groups.map((section) => (
                <section key={section.key} aria-label={section.label} className="flex flex-col gap-2">
                  {group !== "none" && (
                    <h2 className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
                      <span className="text-foreground">{section.label}</span>
                      {section.note ? <span>· {section.note}</span> : null}
                      <span className="rounded-md bg-(--rf-raised) px-1.5 py-0.5 text-xs tabular-nums">{section.rows.length}</span>
                    </h2>
                  )}
                  <Panel>
                    <div role="table" aria-label={`${section.label} projects`}>
                      <div role="row" className={cn(panelColumnHeaderClassName, "flex items-center gap-4 border-t-0")}>
                        {header({ sortKey: "name", label: "Project", className: "min-w-0 flex-1 pl-7" })}
                        {header({ sortKey: "status", label: "Status", className: "hidden w-32 shrink-0 md:block" })}
                        {header({ sortKey: "lead", label: "Lead", className: "hidden w-36 shrink-0 lg:block" })}
                        {header({ sortKey: "tasks", label: "Tasks", className: "hidden w-16 shrink-0 sm:block", align: "end" })}
                        {header({ sortKey: "spent", label: "Spent", className: "hidden w-36 shrink-0 sm:block", align: "end" })}
                        {header({ sortKey: "cycle", label: "Target", className: "hidden w-28 shrink-0 lg:block" })}
                        {header({ sortKey: "updated", label: "Updated", className: "hidden w-24 shrink-0 xl:block", align: "end" })}
                        <span className={cn("shrink-0", actionsWidth)} aria-hidden />
                      </div>
                      <div role="rowgroup" className="divide-y divide-border">
                        {section.rows.map((row) => (
                          <ProjectRow
                            key={row.project.id}
                            row={row}
                            actionsWidth={actionsWidth}
                            actions={
                              <ProjectRowActions
                                project={row.project}
                                pins={pins}
                                showMembership={showMembership}
                                membershipsData={membershipsQuery.data}
                                membershipMutation={membershipMutation}
                              />
                            }
                            left={resourceMembershipState(membershipsQuery.data, "project", row.project.id) === "left"}
                          />
                        ))}
                      </div>
                    </div>
                  </Panel>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ProjectRow({ row, actions, actionsWidth, left }: { row: ProjectBetRow; actions: ReactNode; actionsWidth: string; left: boolean }) {
  const { project } = row;
  const line = projectLine(row);
  const overBudget = isOverBudget(row.spentCents, row.budgetCents);
  const target = formatTargetDate(project.targetDate);
  return (
    <div role="row" className={cn("group relative flex items-start gap-4 px-4 py-2.5 transition-colors hover:bg-(--rf-raised)", left && "opacity-60")}>
      <div role="cell" className="flex min-w-0 flex-1 items-start gap-3">
        <BetMark tone={row.state.tone} className="mt-1" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <Link
            to={projectUrl(project)}
            className="truncate text-base font-medium text-foreground after:absolute after:inset-0"
          >
            {project.name}
          </Link>
          {line ? (
            <span
              className={cn(
                "truncate text-sm text-muted-foreground",
                line.tone === "held" && "text-(--rf-held)",
                line.tone === "failed" && "text-(--rf-failed)",
              )}
            >
              {line.text}
            </span>
          ) : null}
        </div>
        {project.visibility === "private" ? <Lock className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-label="Private project" /> : null}
      </div>
      <div role="cell" className="hidden w-32 shrink-0 pt-0.5 md:block">
        <BetPill tone={row.state.tone}>{row.state.label}</BetPill>
      </div>
      <div role="cell" className="hidden w-36 shrink-0 truncate pt-0.5 text-sm text-muted-foreground lg:block">
        {row.leadName ?? "No lead"}
      </div>
      <div role="cell" className="hidden w-16 shrink-0 pt-0.5 text-right text-sm tabular-nums text-foreground sm:block">
        {row.taskCount}
      </div>
      <div
        role="cell"
        className={cn("hidden w-36 shrink-0 pt-0.5 text-right text-sm tabular-nums text-foreground sm:block", overBudget && "text-(--rf-failed)")}
        title={project.budget ? `Budget ${formatProjectBudget(project.budget)}` : "No budget set"}
      >
        {row.spentCents === null ? "–" : formatCents(row.spentCents)}
        {row.budgetCents !== null ? <span className="text-muted-foreground"> of {formatCents(row.budgetCents)}</span> : null}
      </div>
      <div role="cell" className="hidden w-28 shrink-0 pt-0.5 text-sm tabular-nums text-muted-foreground lg:block">
        {target ?? "None"}
      </div>
      <div role="cell" className="hidden w-24 shrink-0 pt-0.5 text-right text-sm tabular-nums text-(--rf-ink-3) xl:block">
        {timeAgo(project.updatedAt)}
      </div>
      <div role="cell" className={cn("relative z-10 flex shrink-0 items-center justify-end gap-1", actionsWidth)}>
        {actions}
      </div>
    </div>
  );
}

function ProjectRowActions({
  project,
  pins,
  showMembership,
  membershipsData,
  membershipMutation,
}: {
  project: Project;
  pins: ReturnType<typeof usePinnedNavigation>;
  showMembership: boolean;
  membershipsData: ReturnType<typeof useResourceMemberships>["data"];
  membershipMutation: ReturnType<typeof useResourceMembershipMutation>;
}) {
  const state = resourceMembershipState(membershipsData, "project", project.id);
  const pending = membershipMutation.isPending &&
    membershipMutation.variables?.resourceType === "project" &&
    membershipMutation.variables.resourceId === project.id;
  const starPending = pending && membershipMutation.variables?.starred !== undefined;
  const joinLeavePending = pending && membershipMutation.variables?.starred === undefined;
  const starred = isStarred(membershipsData, "project", project.id);
  return (
    <>
      {pins.canPin && (
        <NavigationPinButton
          pinKey={projectPinKey(project)}
          label={project.name}
          pins={pins}
          className="size-6 shrink-0 hover:bg-accent"
        />
      )}
      {showMembership && (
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
    </>
  );
}
