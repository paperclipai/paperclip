import type { ReactNode, RefObject } from "react";
import type { LucideIcon } from "lucide-react";
import {
  CalendarClock,
  ChevronDown,
  ListFilter,
  LoaderCircle,
  MoreHorizontal,
  Play,
  Plus,
  Radar,
  Repeat,
  Search,
  SlidersHorizontal,
  Terminal,
  Webhook,
} from "lucide-react";
import type { RoutineListItem } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { timeAgo } from "@/lib/timeAgo";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { deriveInitials } from "@/components/Identity";
import { Kbd } from "@/components/Kbd";

/** "Loops" is the name the app shows for routines. Routes, API calls and types keep "routine". */

export type LoopsScope = "mine" | "all";
export type LoopTriggerKind = "schedule" | "webhook" | "heartbeat" | "api" | "manual";
export type LoopsGroupBy = "folder" | "project" | "assignee" | "none";
export type LoopsSortField = "updated" | "created" | "title" | "lastRun";

export const LOOP_TRIGGER_ORDER: readonly LoopTriggerKind[] = ["schedule", "webhook", "heartbeat", "api", "manual"];

export const LOOP_TRIGGER_LABELS: Record<LoopTriggerKind, string> = {
  schedule: "Schedule",
  webhook: "Webhook",
  heartbeat: "Standing check",
  api: "API",
  manual: "Manual only",
};

const LOOP_TRIGGER_ICONS: Record<LoopTriggerKind, LucideIcon> = {
  schedule: CalendarClock,
  webhook: Webhook,
  heartbeat: Radar,
  api: Terminal,
  manual: Play,
};

const GROUP_LABELS: Record<LoopsGroupBy, string> = {
  folder: "Folder",
  project: "Project",
  assignee: "Agent",
  none: "No grouping",
};

const SORT_LABELS: Record<LoopsSortField, string> = {
  updated: "Last updated",
  created: "Created",
  title: "Name",
  lastRun: "Last run",
};

/** The trigger a loop shows in the list: its first live trigger, or "Manual only" when it has none. */
export function loopTriggerKind(routine: Pick<RoutineListItem, "triggers">): LoopTriggerKind {
  const triggers = routine.triggers ?? [];
  const first = triggers.find((trigger) => trigger.enabled) ?? triggers[0];
  if (!first) return "manual";
  const kind = String(first.kind);
  return (LOOP_TRIGGER_ORDER as readonly string[]).includes(kind) ? (kind as LoopTriggerKind) : "manual";
}

/** Runs triggered in the last `days` days. */
export function countRecentRuns(
  runs: readonly { triggeredAt?: Date | string | null }[],
  days = 30,
  now: number = Date.now(),
): number {
  const since = now - days * 24 * 60 * 60 * 1000;
  return runs.filter((run) => run.triggeredAt && new Date(run.triggeredAt).getTime() >= since).length;
}

/** A loop is "mine" when the viewer is responsible for it or made it. */
export function isMyLoop(routine: Pick<RoutineListItem, "responsibleUserId" | "createdByUserId">, viewerId: string | null) {
  if (!viewerId) return false;
  return routine.responsibleUserId === viewerId || routine.createdByUserId === viewerId;
}

export function loopStateLabel(routine: Pick<RoutineListItem, "status" | "assigneeAgentId">): string | null {
  if (routine.status === "archived") return "Archived";
  if (!routine.assigneeAgentId) return "Draft";
  if (routine.status !== "active") return "Disabled";
  return null;
}

function IconMenuButton({ label, active, children }: { label: string; active?: boolean; children: ReactNode }) {
  return (
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="icon-sm" aria-label={label} title={label} className="relative text-(--rf-ink-3) hover:text-foreground">
        {children}
        {active ? <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-foreground" /> : null}
      </Button>
    </DropdownMenuTrigger>
  );
}

export type LoopsFilterOption = { id: string; name: string };

export type LoopsHeaderProps = {
  scope: LoopsScope;
  onScopeChange: (scope: LoopsScope) => void;
  query: string;
  onQueryChange: (query: string) => void;
  searchRef?: RefObject<HTMLInputElement | null>;
  /** Trigger kinds that at least one loop uses. */
  triggerKinds: readonly LoopTriggerKind[];
  triggerFilter: readonly LoopTriggerKind[];
  onTriggerFilterChange: (kinds: LoopTriggerKind[]) => void;
  projectOptions?: readonly LoopsFilterOption[];
  projectFilter?: readonly string[];
  onProjectFilterChange?: (ids: string[]) => void;
  agentOptions?: readonly LoopsFilterOption[];
  agentFilter?: readonly string[];
  onAgentFilterChange?: (ids: string[]) => void;
  /** Some filter not shown in the menu is set; Clear filters resets it too. */
  hiddenFiltersActive?: boolean;
  onClearFilters: () => void;
  groupBy: LoopsGroupBy;
  onGroupByChange: (groupBy: LoopsGroupBy) => void;
  sortField: LoopsSortField;
  onSortFieldChange: (field: LoopsSortField) => void;
  showDisabled: boolean;
  onShowDisabledChange: (show: boolean) => void;
  /** Where the tasks loops created are listed. */
  tasksHref?: string;
  onNewLoop: () => void;
};

function toggle<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

/** The Loops header bar: title, My loops / All, search, filter, display options and New loop. */
export function LoopsHeader({
  scope,
  onScopeChange,
  query,
  onQueryChange,
  searchRef,
  triggerKinds,
  triggerFilter,
  onTriggerFilterChange,
  projectOptions = [],
  projectFilter = [],
  onProjectFilterChange,
  agentOptions = [],
  agentFilter = [],
  onAgentFilterChange,
  hiddenFiltersActive = false,
  onClearFilters,
  groupBy,
  onGroupByChange,
  sortField,
  onSortFieldChange,
  showDisabled,
  onShowDisabledChange,
  tasksHref,
  onNewLoop,
}: LoopsHeaderProps) {
  const filtersActive = triggerFilter.length > 0 || projectFilter.length > 0 || agentFilter.length > 0 || hiddenFiltersActive;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border pb-3">
      <h1 className="text-base font-medium text-foreground">Loops</h1>
      <div role="group" aria-label="Whose loops" className="flex items-center gap-1">
        {(["mine", "all"] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={scope === value}
            onClick={() => onScopeChange(value)}
            className="h-7 rounded-md px-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-(--rf-hover) aria-pressed:text-foreground"
          >
            {value === "mine" ? "My loops" : "All"}
          </button>
        ))}
      </div>
      <label className="flex h-7 w-56 min-w-0 items-center gap-2 rounded-md px-2 text-(--rf-ink-3) transition-colors focus-within:bg-(--rf-raised)">
        <Search className="size-3.5 shrink-0" aria-hidden="true" />
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onQueryChange("");
              event.currentTarget.blur();
            }
          }}
          aria-label="Find loops"
          placeholder="Find loops…"
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-(--rf-ink-3)"
        />
        {query ? null : <span aria-hidden="true" className="font-mono text-xs">/</span>}
      </label>
      <div className="ml-auto flex items-center gap-1">
        <DropdownMenu>
          <IconMenuButton label="Filter" active={filtersActive}>
            <ListFilter />
          </IconMenuButton>
          <DropdownMenuContent align="end" className="max-h-96 w-56 overflow-y-auto">
            <DropdownMenuLabel className="text-xs font-normal text-(--rf-ink-3)">Trigger</DropdownMenuLabel>
            {triggerKinds.map((kind) => {
              const Icon = LOOP_TRIGGER_ICONS[kind];
              return (
                <DropdownMenuCheckboxItem
                  key={kind}
                  checked={triggerFilter.includes(kind)}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={() => onTriggerFilterChange(toggle(triggerFilter, kind))}
                >
                  <Icon className="text-muted-foreground" aria-hidden="true" />
                  {LOOP_TRIGGER_LABELS[kind]}
                </DropdownMenuCheckboxItem>
              );
            })}
            {projectOptions.length > 0 && onProjectFilterChange ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-xs font-normal text-(--rf-ink-3)">Project</DropdownMenuLabel>
                {projectOptions.map((option) => (
                  <DropdownMenuCheckboxItem
                    key={option.id}
                    checked={projectFilter.includes(option.id)}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={() => onProjectFilterChange(toggle(projectFilter, option.id))}
                  >
                    <span className="truncate">{option.name}</span>
                  </DropdownMenuCheckboxItem>
                ))}
              </>
            ) : null}
            {agentOptions.length > 0 && onAgentFilterChange ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-xs font-normal text-(--rf-ink-3)">Agent</DropdownMenuLabel>
                {agentOptions.map((option) => (
                  <DropdownMenuCheckboxItem
                    key={option.id}
                    checked={agentFilter.includes(option.id)}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={() => onAgentFilterChange(toggle(agentFilter, option.id))}
                  >
                    <span className="truncate">{option.name}</span>
                  </DropdownMenuCheckboxItem>
                ))}
              </>
            ) : null}
            {filtersActive ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onClearFilters}>Clear filters</DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <IconMenuButton label="Display options">
            <SlidersHorizontal />
          </IconMenuButton>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="text-xs font-normal text-(--rf-ink-3)">Group by</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={groupBy} onValueChange={(value) => onGroupByChange(value as LoopsGroupBy)}>
              {(Object.keys(GROUP_LABELS) as LoopsGroupBy[]).map((value) => (
                <DropdownMenuRadioItem key={value} value={value}>{GROUP_LABELS[value]}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-normal text-(--rf-ink-3)">Sort by</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={sortField} onValueChange={(value) => onSortFieldChange(value as LoopsSortField)}>
              {(Object.keys(SORT_LABELS) as LoopsSortField[]).map((value) => (
                <DropdownMenuRadioItem key={value} value={value}>{SORT_LABELS[value]}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={showDisabled}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(checked) => onShowDisabledChange(checked === true)}
            >
              Show disabled loops
            </DropdownMenuCheckboxItem>
            {tasksHref ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link to={tasksHref}>Show tasks loops made</Link>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button variant="outline" size="sm" className="ml-1" onClick={onNewLoop}>
          <Plus />
          New loop
          <Kbd keys="N" className="ml-1" />
        </Button>
      </div>
    </div>
  );
}

const nameColumn = "flex min-w-0 flex-1 items-center gap-3 pr-4";
const triggerColumn = "hidden w-36 shrink-0 items-center gap-1.5 md:flex";
const ownerColumn = "hidden w-44 shrink-0 items-center gap-2 lg:flex";
const runsColumn = "hidden w-24 shrink-0 sm:block";
const lastRunColumn = "w-24 shrink-0";
const actionsColumn = "flex w-16 shrink-0 items-center justify-end gap-0.5";

/** Column titles above the loop rows. */
export function LoopsColumnHeader() {
  return (
    <div className="flex items-center px-4 py-2 text-xs text-(--rf-ink-3)" aria-hidden="true">
      <span className={nameColumn}>Name</span>
      <span className={triggerColumn}>Trigger</span>
      <span className={ownerColumn}>Owner</span>
      <span className={runsColumn}>Runs (30d)</span>
      <span className={lastRunColumn}>Last run</span>
      <span className={actionsColumn} />
    </div>
  );
}

export type LoopsGroupHeaderProps = {
  label: string;
  count: number;
  icon: LucideIcon;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  createLabel?: string;
  onCreate?: () => void;
};

export function LoopsGroupHeader({ label, count, icon: Icon, open, onOpenChange, createLabel, onCreate }: LoopsGroupHeaderProps) {
  return (
    <div className="mt-1 flex h-9 items-center gap-2 rounded-md bg-(--rf-raised) px-3 text-sm">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="group flex min-w-0 items-center gap-2 text-muted-foreground hover:text-foreground"
      >
        <ChevronDown className="size-3 shrink-0 transition-transform group-aria-[expanded=false]:-rotate-90" aria-hidden="true" />
        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        <span data-routine-section-label className="truncate text-foreground">{label}</span>
        <span className="tabular-nums text-(--rf-ink-3)">{count}</span>
      </button>
      {onCreate && createLabel ? (
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto text-(--rf-ink-3) hover:text-foreground"
          aria-label={createLabel}
          title={createLabel}
          onClick={onCreate}
        >
          <Plus />
        </Button>
      ) : null}
    </div>
  );
}

export type LoopOwner = { name: string; image?: string | null };

export type LoopRowProps = {
  routine: RoutineListItem;
  href: string;
  owner: LoopOwner | null;
  /** Runs in the last 30 days; null while loading. */
  recentRuns: number | null;
  /** The count hit the page size, so there may be more. */
  recentRunsCapped?: boolean;
  actions?: ReactNode;
};

/** One loop: icon, name and first line of its instructions, trigger, owner, runs and last run. */
export function LoopRow({ routine, href, owner, recentRuns, recentRunsCapped = false, actions }: LoopRowProps) {
  const kind = loopTriggerKind(routine);
  const TriggerIcon = LOOP_TRIGGER_ICONS[kind];
  const extraTriggers = Math.max(0, (routine.triggers?.length ?? 0) - 1);
  const stateLabel = loopStateLabel(routine);
  const running = Boolean(routine.activeIssue);
  const summary = (routine.description ?? "").split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean);
  const lastRunAt = routine.lastRun?.triggeredAt ?? null;
  const lastRunFailed = String(routine.lastRun?.status ?? "") === "failed";
  return (
    <div role="listitem" className="group relative flex h-14 items-center rounded-md px-4 transition-colors hover:bg-(--rf-raised) focus-within:bg-(--rf-raised)">
      <Link
        to={href}
        data-routine-link
        className="flex min-w-0 flex-1 items-center self-stretch text-left no-underline text-inherit focus-visible:outline-none"
      >
        <span className={nameColumn}>
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground">
            <Repeat className="size-3.5" aria-hidden="true" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
              <span className="truncate">{routine.title}</span>
              {stateLabel ? <span className="shrink-0 text-xs font-normal text-(--rf-ink-3)">{stateLabel}</span> : null}
              {running ? <span role="img" aria-label="Running" className="size-1.5 shrink-0 rounded-full bg-(--rf-live)" /> : null}
            </span>
            {summary ? <span className="truncate text-xs text-muted-foreground">{summary}</span> : null}
          </span>
        </span>
        <span className={cn(triggerColumn, "text-sm text-muted-foreground")}>
          <TriggerIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{LOOP_TRIGGER_LABELS[kind]}</span>
          {extraTriggers > 0 ? <span className="shrink-0 tabular-nums text-(--rf-ink-3)">+{extraTriggers}</span> : null}
        </span>
        <span className={cn(ownerColumn, "text-sm text-muted-foreground")}>
          {owner ? (
            <>
              <Avatar size="xs" aria-hidden="true">
                {owner.image ? <AvatarImage src={owner.image} alt="" /> : null}
                <AvatarFallback>{deriveInitials(owner.name)}</AvatarFallback>
              </Avatar>
              <span className="truncate">{owner.name}</span>
            </>
          ) : (
            <span className="text-(--rf-ink-3)">No owner</span>
          )}
        </span>
        <span className={cn(runsColumn, "text-sm tabular-nums text-muted-foreground")}>
          {recentRuns === null ? "" : `${recentRuns}${recentRunsCapped ? "+" : ""}`}
        </span>
        <span
          className={cn(lastRunColumn, "truncate text-sm tabular-nums", lastRunFailed ? "text-(--rf-failed)" : "text-muted-foreground")}
          title={lastRunAt ? new Date(lastRunAt).toLocaleString() : undefined}
        >
          {lastRunAt ? timeAgo(lastRunAt) : "Never"}
          {lastRunFailed ? <span className="sr-only"> (failed)</span> : null}
        </span>
      </Link>
      <span className={actionsColumn}>{actions}</span>
    </div>
  );
}

export type LoopRowActionsProps = {
  routine: RoutineListItem;
  href: string;
  running: boolean;
  statusPending: boolean;
  onRunNow: () => void;
  onToggleEnabled: () => void;
  onToggleArchived: () => void;
  extraMenuItems?: ReactNode;
};

/** Run now and the overflow menu for one loop row. Run now shows on hover and keyboard focus. */
export function LoopRowActions({
  routine,
  href,
  running,
  statusPending,
  onRunNow,
  onToggleEnabled,
  onToggleArchived,
  extraMenuItems,
}: LoopRowActionsProps) {
  const archived = routine.status === "archived";
  const enabled = routine.status === "active";
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-(--rf-ink-3) opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
        aria-label={running ? `Running ${routine.title}` : `Run now: ${routine.title}`}
        title={running ? "Running…" : "Run now"}
        disabled={running || archived}
        onClick={onRunNow}
      >
        {running ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Play aria-hidden="true" />}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-(--rf-ink-3) hover:text-foreground"
            aria-label={`More actions for ${routine.title}`}
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem asChild>
            <Link to={href}>Open</Link>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={running || archived} onSelect={onRunNow}>
            Run now
          </DropdownMenuItem>
          {extraMenuItems ? (
            <>
              <DropdownMenuSeparator />
              {extraMenuItems}
            </>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={statusPending || archived} onSelect={onToggleEnabled}>
            {enabled ? "Turn off" : "Turn on"}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={statusPending} onSelect={onToggleArchived}>
            {archived ? "Restore" : "Archive"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** Shown when no loop matches; Clear resets search and filters. */
export function LoopsEmpty({
  message,
  onClear,
  actionLabel,
  onAction,
}: {
  message: string;
  onClear?: () => void;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <p className="text-sm text-muted-foreground">{message}</p>
      <div className="flex items-center gap-2">
        {onClear ? <Button variant="outline" size="sm" onClick={onClear}>Clear</Button> : null}
        {actionLabel && onAction ? (
          <Button variant="outline" size="sm" onClick={onAction}>
            <Plus />
            {actionLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
