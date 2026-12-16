import { useMemo, useState } from "react";
import { Filter, Search, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { CoordinatorAssignee, NeedsYouGroup } from "@/lib/coordinator-attention";
import { cn } from "@/lib/utils";

const SEARCHABLE_FILTER_THRESHOLD = 6;

const GROUP_OPTIONS: ReadonlyArray<{ value: NeedsYouGroup; label: string }> = [
  { value: "type", label: "By type" },
  { value: "task", label: "By task" },
  { value: "agent", label: "By agent" },
  { value: "project", label: "By project" },
  { value: "none", label: "No grouping" },
];

function FilterOptionSearch({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={`Search ${label.toLowerCase()}...`}
        aria-label={`Search ${label.toLowerCase()}`}
        className="h-8 pl-7 text-xs"
      />
    </div>
  );
}

export interface CoordinatorNeedsYouFiltersPopoverProps {
  agentFilter: string;
  onAgentChange: (agentId: string) => void;
  agents: ReadonlyArray<{ id: string; name: string }>;
  projectFilter: string;
  onProjectChange: (projectId: string) => void;
  projects: ReadonlyArray<readonly [string, string]>;
  assignee: CoordinatorAssignee | null;
  assigneeOptions: ReadonlyArray<{ value: CoordinatorAssignee; label: string }>;
  onAssigneeChange: (value: CoordinatorAssignee) => void;
  assigneeDisabled?: boolean;
  showAssigneeFilter: boolean;
  groupBy: NeedsYouGroup;
  onGroupByChange: (value: NeedsYouGroup) => void;
  onClear: () => void;
}

export function CoordinatorNeedsYouFiltersPopover({
  agentFilter,
  onAgentChange,
  agents,
  projectFilter,
  onProjectChange,
  projects,
  assignee,
  assigneeOptions,
  onAssigneeChange,
  assigneeDisabled = false,
  showAssigneeFilter,
  groupBy,
  onGroupByChange,
  onClear,
}: CoordinatorNeedsYouFiltersPopoverProps) {
  const [assigneeSearch, setAssigneeSearch] = useState("");
  const [agentSearch, setAgentSearch] = useState("");
  const [projectSearch, setProjectSearch] = useState("");

  const resolvedAssigneeOptions = useMemo(() => {
    if (assignee && assignee.startsWith("user:") && !assigneeOptions.some((option) => option.value === assignee)) {
      return [...assigneeOptions, { value: assignee, label: "Someone else" }];
    }
    return assigneeOptions;
  }, [assignee, assigneeOptions]);

  const visibleAssignees = useMemo(() => {
    const q = assigneeSearch.trim().toLocaleLowerCase();
    if (!q) return resolvedAssigneeOptions;
    return resolvedAssigneeOptions.filter((option) => option.label.toLocaleLowerCase().includes(q));
  }, [resolvedAssigneeOptions, assigneeSearch]);

  const visibleAgents = useMemo(() => {
    const q = agentSearch.trim().toLocaleLowerCase();
    if (!q) return agents;
    return agents.filter((agent) => agent.name.toLocaleLowerCase().includes(q));
  }, [agents, agentSearch]);

  const visibleProjects = useMemo(() => {
    const q = projectSearch.trim().toLocaleLowerCase();
    if (!q) return projects;
    return projects.filter(([, name]) => name.toLocaleLowerCase().includes(q));
  }, [projects, projectSearch]);

  const activeFilterCount =
    (agentFilter ? 1 : 0) +
    (projectFilter ? 1 : 0) +
    (showAssigneeFilter && assignee && assignee !== "me" ? 1 : 0) +
    (groupBy !== "type" ? 1 : 0);

  const handleClear = () => {
    setAssigneeSearch("");
    setAgentSearch("");
    setProjectSearch("");
    onClear();
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="design-toolbar-button design-toolbar-icon relative"
          title={activeFilterCount > 0 ? `Filters: ${activeFilterCount}` : "Filter"}
          aria-label={activeFilterCount > 0 ? `Filter decisions (${activeFilterCount})` : "Filter decisions"}
          data-active={activeFilterCount > 0 || undefined}
          data-decisions-filter-trigger=""
        >
          <Filter className="h-3.5 w-3.5" aria-hidden="true" />
          {activeFilterCount > 0 ? (
            <span
              aria-hidden="true"
              data-decisions-filter-count={activeFilterCount}
              className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-primary text-(length:--text-nano) font-semibold text-primary-foreground"
            >
              {activeFilterCount}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        collisionPadding={8}
        aria-label="Filters"
        align="end"
        className="w-(--sz-calc-10) max-h-(--sz-calc-9) overflow-y-auto overscroll-contain p-0"
      >
        <div className="space-y-3 p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">Filters</span>
            {activeFilterCount > 0 ? (
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground"
                onClick={handleClear}
              >
                Clear
              </button>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <span className="text-xs text-muted-foreground">Group by</span>
            <div className="flex flex-wrap gap-1.5" data-filter-options="group-by">
              {GROUP_OPTIONS.map((option) => {
                const isActive = groupBy === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={isActive}
                    className={cn(
                      "rounded-full border px-2.5 py-1 text-xs transition-colors",
                      isActive
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground",
                    )}
                    onClick={() => onGroupByChange(option.value)}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="border-t border-border" />

          <div className={cn("grid grid-cols-1 gap-4", showAssigneeFilter ? "md:grid-cols-3" : "md:grid-cols-2")}>
            {showAssigneeFilter && assignee ? (
              <div className="min-w-0 space-y-1">
                <span className="text-xs text-muted-foreground">Assigned to</span>
                {resolvedAssigneeOptions.length > SEARCHABLE_FILTER_THRESHOLD ? (
                  <FilterOptionSearch value={assigneeSearch} onChange={setAssigneeSearch} label="Assignees" />
                ) : null}
                <div data-filter-options="assignee" className="space-y-0.5">
                  {visibleAssignees.length > 0 ? visibleAssignees.map((option) => {
                    const selected = assignee === option.value;
                    const isPerson = option.value === "me" || option.value.startsWith("user:");
                    return (
                      <label
                        key={option.value}
                        className={cn(
                          "flex items-center gap-2 rounded-sm px-2 py-1",
                          assigneeDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-accent/50",
                        )}
                      >
                        <Checkbox
                          checked={selected}
                          disabled={assigneeDisabled}
                          onCheckedChange={() => {
                            if (!assigneeDisabled) onAssigneeChange(option.value);
                          }}
                        />
                        {isPerson ? <User className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
                        <span className="truncate text-sm">{option.label}</span>
                      </label>
                    );
                  }) : (
                    <div className="px-2 py-1 text-xs text-muted-foreground">No assignees match.</div>
                  )}
                </div>
              </div>
            ) : null}

            <div className="min-w-0 space-y-1">
              <span className="text-xs text-muted-foreground">Agents</span>
              {agents.length > SEARCHABLE_FILTER_THRESHOLD ? (
                <FilterOptionSearch value={agentSearch} onChange={setAgentSearch} label="Agents" />
              ) : null}
              <div data-filter-options="agents" className="space-y-0.5">
                {!agentSearch.trim() ? (
                  <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 hover:bg-accent/50">
                    <Checkbox
                      checked={!agentFilter}
                      onCheckedChange={() => onAgentChange("")}
                    />
                    <span className="truncate text-sm">All agents</span>
                  </label>
                ) : null}
                {visibleAgents.length > 0 ? visibleAgents.map((agent) => {
                  const selected = agentFilter === agent.id;
                  return (
                    <label key={agent.id} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 hover:bg-accent/50">
                      <Checkbox
                        checked={selected}
                        onCheckedChange={() => onAgentChange(selected ? "" : agent.id)}
                      />
                      <span className="truncate text-sm">{agent.name}</span>
                    </label>
                  );
                }) : (
                  <div className="px-2 py-1 text-xs text-muted-foreground">
                    {agentSearch.trim() ? "No agents match." : "No agents available."}
                  </div>
                )}
              </div>
            </div>

            <div className="min-w-0 space-y-1">
              <span className="text-xs text-muted-foreground">Projects</span>
              {projects.length > SEARCHABLE_FILTER_THRESHOLD ? (
                <FilterOptionSearch value={projectSearch} onChange={setProjectSearch} label="Projects" />
              ) : null}
              <div data-filter-options="projects" className="space-y-0.5">
                {!projectSearch.trim() ? (
                  <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 hover:bg-accent/50">
                    <Checkbox
                      checked={!projectFilter}
                      onCheckedChange={() => onProjectChange("")}
                    />
                    <span className="truncate text-sm">All projects</span>
                  </label>
                ) : null}
                {visibleProjects.length > 0 ? visibleProjects.map(([id, name]) => {
                  const selected = projectFilter === id;
                  return (
                    <label key={id} className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 hover:bg-accent/50">
                      <Checkbox
                        checked={selected}
                        onCheckedChange={() => onProjectChange(selected ? "" : id)}
                      />
                      <span className="truncate text-sm">{name}</span>
                    </label>
                  );
                }) : (
                  <div className="px-2 py-1 text-xs text-muted-foreground">
                    {projectSearch.trim() ? "No projects match." : "No projects available."}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
