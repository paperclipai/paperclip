import { useState, type ComponentProps } from "react";
import { Bot, User } from "lucide-react";
import { parseLabelFilterExpr, resolveAsanaLabelSwatch } from "@paperclipai/shared";
import { AgentAvatar } from "./AgentAvatar";
import type { IssueFiltersPopover } from "./IssueFiltersPopover";
import { Button } from "./ui/button";
import { FlyoutHeader } from "./ui/flyout";
import { StatusIcon } from "./StatusIcon";
import { FilterGroup, FilterRow } from "./CollectionFilterOptions";
import { IssueUpdatedRangeInputs } from "./IssueUpdatedRangeInputs";
import {
  displayLabelForCatalogFilterOption,
  filterTokenForCatalogLabel,
  issueFilterLabel,
  issueStatusOrder,
  issueUpdatedWithinOptions,
  issueUpdatedWithinPatch,
  searchIssueFilterOptions,
  toggleIssueFilterValue,
} from "@/lib/issue-filters";

type PanelProps = Pick<ComponentProps<typeof IssueFiltersPopover>, "state" | "onChange" | "activeFilterCount" | "agents" | "projects" | "labels" | "creators" | "currentUserId" | "enableRoutineTasksFilter" | "enableAgentCreatedVisibilityFilter" | "enableLiveRunsFilter" | "hideProjectFilter"> & { onClear: () => void };

/** The collection retains ownership of filter state. */
export function IssueFilterPanel({ state, onChange, activeFilterCount, agents = [], projects = [], labels = [], creators = [], currentUserId, onClear, enableRoutineTasksFilter, enableAgentCreatedVisibilityFilter, enableLiveRunsFilter = true, hideProjectFilter = false }: PanelProps) {
  const [queries, setQueries] = useState({ projects: "", creators: "", assignees: "", labels: "" });
  const search = (key: keyof typeof queries) => (value: string) => setQueries(current => ({ ...current, [key]: value }));
  const visibleProjects = searchIssueFilterOptions(projects, queries.projects, option => option.name);
  const visibleCreators = searchIssueFilterOptions(creators, queries.creators, option => `${option.label} ${option.searchText ?? ""}`);
  const assignees = [{ id: "__unassigned", name: "No assignee", icon: null }, ...(currentUserId ? [{ id: "__me", name: "Me", icon: <User /> }] : []), ...agents.map(agent => ({ ...agent, icon: null }))];
  const participantAgent = state.participantAgentId ? agents.find(agent => agent.id === state.participantAgentId) : undefined;
  const visibleAssignees = searchIssueFilterOptions(assignees, queries.assignees, option => option.name);
  const visibleLabels = searchIssueFilterOptions(labels, queries.labels, option => displayLabelForCatalogFilterOption(option));
  const catalogTokens = new Set(labels.map((l) => filterTokenForCatalogLabel(l)));
  const customActiveExprs = state.labels.filter((t) => !catalogTokens.has(t));
  const trimmedLabelExpr = queries.labels.trim();
  const canAddCustomLabelExpr = (() => {
    if (!trimmedLabelExpr || state.labels.includes(trimmedLabelExpr)) return false;
    try {
      parseLabelFilterExpr(trimmedLabelExpr);
      return true;
    } catch {
      return false;
    }
  })();
  return <>
    <FlyoutHeader className="task-filters-header"><span>Filters</span>{activeFilterCount ? <Button variant="ghost" onClick={() => { onClear(); setQueries({ projects: "", creators: "", assignees: "", labels: "" }); }}>Clear</Button> : null}</FlyoutHeader>
    <div className="task-filters-grid">
      <div className="task-filter-group">
        {state.participantAgentId ? <FilterGroup title="Agent" optionsKey="participant-agent">
          <FilterRow
            label={participantAgent?.name ?? "Selected agent"}
            checked
            onToggle={() => onChange({ participantAgentId: null })}
            icon={participantAgent ? <AgentAvatar agent={participantAgent} size={16} /> : <Bot />}
          />
        </FilterGroup> : null}
        <FilterGroup title="Status" optionsKey="statuses">
          {issueStatusOrder.map(status => <FilterRow key={status} label={issueFilterLabel(status)} checked={state.statuses.includes(status)} onToggle={() => onChange({ statuses: toggleIssueFilterValue(state.statuses, status) })} icon={<StatusIcon status={status} />} />)}
        </FilterGroup>
        {enableLiveRunsFilter || enableAgentCreatedVisibilityFilter || enableRoutineTasksFilter ? <FilterGroup title="Visibility" optionsKey="visibility">
          {enableLiveRunsFilter ? <FilterRow label="Live runs only" checked={state.liveOnly === true} onToggle={() => onChange({ liveOnly: !state.liveOnly })} /> : null}
          {enableAgentCreatedVisibilityFilter ? <FilterRow label="Show agent-created tasks" checked={state.showAgentCreatedTasks} onToggle={() => onChange({ showAgentCreatedTasks: !state.showAgentCreatedTasks })} /> : null}
          {enableRoutineTasksFilter ? <FilterRow label="Routine tasks" checked={state.routineTasksOnly === true} onToggle={() => onChange({ routineTasksOnly: !state.routineTasksOnly })} /> : null}
        </FilterGroup> : null}
        <FilterGroup title="Updated" optionsKey="updated">
          {issueUpdatedWithinOptions.map(option => {
            const selected = (state.updatedWithin ?? null) === option.value;
            return <FilterRow key={option.label} label={option.label} checked={selected} onToggle={() => onChange(issueUpdatedWithinPatch(selected ? null : option.value))} />;
          })}
          {state.updatedWithin === "custom" ? <IssueUpdatedRangeInputs state={state} onChange={onChange} className="grid-cols-1" /> : null}
        </FilterGroup>
      </div>
      {!hideProjectFilter ? <FilterGroup title="Project" optionsKey="projects" searchLabel="projects" query={queries.projects} onQueryChange={search("projects")}>
        {visibleProjects.map(project => <FilterRow key={project.id} label={project.name} checked={state.projects.includes(project.id)} onToggle={() => onChange({ projects: toggleIssueFilterValue(state.projects, project.id) })} />)}
        {!visibleProjects.length ? <p className="task-filter-empty">{queries.projects ? "No projects match." : "No projects available."}</p> : null}
      </FilterGroup> : null}
      <FilterGroup title="Creator" optionsKey="creators" searchLabel="creators" query={queries.creators} onQueryChange={search("creators")}>
        {visibleCreators.map(creator => <FilterRow key={creator.id} label={creator.label} checked={state.creators.includes(creator.id)} onToggle={() => onChange({ creators: toggleIssueFilterValue(state.creators, creator.id) })} icon={creator.kind === "agent" ? <Bot /> : <User />} />)}
        {!visibleCreators.length ? <p className="task-filter-empty">{queries.creators ? "No creators match." : "No creators available."}</p> : null}
      </FilterGroup>
      <FilterGroup title="Assignee" optionsKey="responsible" searchLabel="assignees" query={queries.assignees} onQueryChange={search("assignees")}>
        {visibleAssignees.map(assignee => <FilterRow key={assignee.id} label={assignee.name} checked={state.assignees.includes(assignee.id)} onToggle={() => onChange({ assignees: toggleIssueFilterValue(state.assignees, assignee.id) })} icon={assignee.icon} />)}
        {!visibleAssignees.length ? <p className="task-filter-empty">No assignees match.</p> : null}
      </FilterGroup>
      <FilterGroup title="Label" optionsKey="labels" searchLabel="labels" query={queries.labels} onQueryChange={search("labels")}>
        {canAddCustomLabelExpr ? (
          <FilterRow
            label={`Filter: ${trimmedLabelExpr}`}
            checked={false}
            onToggle={() => {
              onChange({ labels: toggleIssueFilterValue(state.labels, trimmedLabelExpr) });
              search("labels")("");
            }}
          />
        ) : null}
        {customActiveExprs.map((expr) => (
          <FilterRow
            key={expr}
            label={expr}
            checked
            onToggle={() => onChange({ labels: toggleIssueFilterValue(state.labels, expr) })}
          />
        ))}
        {visibleLabels.map((label) => {
          const token = filterTokenForCatalogLabel(label);
          const swatch = resolveAsanaLabelSwatch(label.color);
          return (
            <FilterRow
              key={label.id}
              label={displayLabelForCatalogFilterOption(label)}
              checked={state.labels.includes(token)}
              onToggle={() => onChange({ labels: toggleIssueFilterValue(state.labels, token) })}
              icon={
                <span
                  data-label-swatch={swatch?.id}
                  className="task-filter-label-dot unified-label-dot"
                />
              }
            />
          );
        })}
        {!visibleLabels.length && !canAddCustomLabelExpr && !customActiveExprs.length ? <p className="task-filter-empty">{queries.labels ? "No labels match." : "No labels available."}</p> : null}
      </FilterGroup>
    </div>
  </>;
}
