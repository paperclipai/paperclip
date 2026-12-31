import { useState, type ReactNode } from "react";
import { Check, Grid3x3, Layers, LayoutGrid, List, type LucideIcon } from "lucide-react";
import type { ArtifactGroupBy, ArtifactKindFilter } from "@/api/artifacts";
import { FilterGroup, FilterRow, ToolbarFilterPopover } from "@/components/CollectionFilterOptions";
import { TabFilters, type TabSize } from "@/components/TabBar";
import { Button } from "@/components/ui/button";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export const ARTIFACT_KIND_FILTERS: { value: ArtifactKindFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "pull_request", label: "Pull requests" },
  { value: "preview", label: "Previews" },
  { value: "image", label: "Images" },
  { value: "video", label: "Videos" },
  { value: "document", label: "Documents" },
  { value: "text", label: "Text" },
  { value: "file", label: "Files" },
  { value: "upload", label: "Uploads" },
];

export const ARTIFACT_GROUP_OPTIONS: { value: ArtifactGroupBy; label: string }[] = [
  { value: "none", label: "None" },
  { value: "task", label: "Task" },
  { value: "parent_task", label: "Parent task" },
];

export function artifactGroupByLabel(value: ArtifactGroupBy): string {
  return ARTIFACT_GROUP_OPTIONS.find((option) => option.value === value)?.label ?? "None";
}

/** Canonical collection filters; compact standalone, standard in the toolbar. */
export function ArtifactKindFilters({ kind, onKindChange, size = "compact" }: { kind: ArtifactKindFilter; onKindChange: (value: ArtifactKindFilter) => void; size?: TabSize }) {
  return <TabFilters items={ARTIFACT_KIND_FILTERS} value={kind} onValueChange={onKindChange} size={size} label="Filter artifacts by type" />;
}

export type ArtifactsLayout = "grid" | "compact" | "list";

const LAYOUTS: { value: ArtifactsLayout; label: string; icon: LucideIcon }[] = [
  { value: "grid", label: "Grid view", icon: LayoutGrid },
  { value: "compact", label: "Compact grid view", icon: Grid3x3 },
  { value: "list", label: "List view", icon: List },
];

export function ArtifactLayoutToggle({ layout, onLayoutChange }: { layout: ArtifactsLayout; onLayoutChange: (layout: ArtifactsLayout) => void }) {
  return (
    <div className="design-view-toggle" role="group" aria-label="Artifact layout" data-testid="artifact-layout-toggle">
      {LAYOUTS.map(({ value, label, icon: Icon }) => (
          <Button key={value} type="button" size="icon-sm" variant={layout === value ? "secondary" : "ghost"} className="design-toolbar-icon" onClick={() => onLayoutChange(value)} title={label} aria-label={label} aria-pressed={layout === value} data-testid={`artifact-layout-${value}`}>
            <Icon aria-hidden />
          </Button>
      ))}
    </div>
  );
}

export interface ArtifactsFilterOption {
  id: string;
  name: string;
}

export interface ArtifactsFilterConfig {
  projectId?: string;
  onProjectIdChange: (value: string | undefined) => void;
  agentId?: string;
  onAgentIdChange: (value: string | undefined) => void;
  projects: ArtifactsFilterOption[];
  agents: ArtifactsFilterOption[];
  loadingOptions?: boolean;
  onClear: () => void;
  onOpenChange?: (open: boolean) => void;
}

export interface ArtifactsToolbarProps {
  query: string;
  onQueryChange: (value: string) => void;
  groupBy: ArtifactGroupBy;
  onGroupByChange: (value: ArtifactGroupBy) => void;
  kind: ArtifactKindFilter;
  onKindChange: (value: ArtifactKindFilter) => void;
  /** Replaces the kind filter row (Artifacts V1 shows its own view tabs). */
  filters?: ReactNode;
  viewControls?: ReactNode;
  filterPopover?: ArtifactsFilterConfig;
}

function ArtifactsFilterPopover({
  projectId,
  onProjectIdChange,
  agentId,
  onAgentIdChange,
  projects,
  agents,
  loadingOptions,
  onClear,
  onOpenChange,
}: ArtifactsFilterConfig) {
  const [projectQuery, setProjectQuery] = useState("");
  const [agentQuery, setAgentQuery] = useState("");
  const activeCount = (projectId ? 1 : 0) + (agentId ? 1 : 0);
  const visibleProjects = projects.filter((option) => option.name.toLowerCase().includes(projectQuery.toLowerCase()));
  const visibleAgents = agents.filter((option) => option.name.toLowerCase().includes(agentQuery.toLowerCase()));

  return (
    <ToolbarFilterPopover
      activeCount={activeCount}
      onClear={onClear}
      onOpenChange={onOpenChange}
      label="Filter artifacts"
      contentLabel="Filter artifacts"
      contentClassName="task-filters-popover artifacts-filters-popover"
      triggerDataAttr="data-artifacts-filter"
    >
      <div className="task-filters-grid">
        <FilterGroup
          title="Project"
          optionsKey="projects"
          searchLabel={projects.length > 6 ? "projects" : undefined}
          query={projectQuery}
          onQueryChange={setProjectQuery}
        >
          {visibleProjects.map((project) => (
            <FilterRow
              key={project.id}
              label={project.name}
              checked={projectId === project.id}
              onToggle={() => onProjectIdChange(projectId === project.id ? undefined : project.id)}
            />
          ))}
          {!visibleProjects.length ? (
            <p className="text-xs text-muted-foreground">{loadingOptions ? "Loading projects…" : "No projects"}</p>
          ) : null}
        </FilterGroup>
        <FilterGroup
          title="Agent"
          optionsKey="agents"
          searchLabel={agents.length > 6 ? "agents" : undefined}
          query={agentQuery}
          onQueryChange={setAgentQuery}
        >
          {visibleAgents.map((agent) => (
            <FilterRow
              key={agent.id}
              label={agent.name}
              checked={agentId === agent.id}
              onToggle={() => onAgentIdChange(agentId === agent.id ? undefined : agent.id)}
            />
          ))}
          {!visibleAgents.length ? (
            <p className="text-xs text-muted-foreground">{loadingOptions ? "Loading agents…" : "No agents"}</p>
          ) : null}
        </FilterGroup>
      </div>
    </ToolbarFilterPopover>
  );
}

/** Shared shipped Artifacts controls. Canonical proposal: Components / Toolbars / Artifacts. */
export function ArtifactsToolbar({ query: draftQuery, onQueryChange: setDraftQuery, groupBy, onGroupByChange: selectGroupBy, kind, onKindChange: selectKind, filters, viewControls, filterPopover }: ArtifactsToolbarProps) {
  const grouping = groupBy !== "none";
  return (
    <div data-canonical-toolbar="artifacts" role="toolbar" aria-label="Library controls">
      {filters ?? <ArtifactKindFilters kind={kind} onKindChange={selectKind} size="standard" />}
      <div className="design-toolbar-controls">
        <ToolbarSearch expandable query={draftQuery} onQueryChange={setDraftQuery} label="Search library" placeholder="Search library…" clearLabel="Clear library search" />

        {filterPopover ? <ArtifactsFilterPopover {...filterPopover} /> : null}

        {viewControls ?? <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={`Group artifacts (currently ${artifactGroupByLabel(groupBy)})`}
              title="Group artifacts"
              data-testid="artifact-group-control"
              data-group-by={groupBy}
              data-active={grouping}
              className={cn("h-8 w-8 shrink-0", grouping && "bg-accent")}
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuLabel>Group by</DropdownMenuLabel>
            {ARTIFACT_GROUP_OPTIONS.map((option) => (
              <DropdownMenuItem
                key={option.value}
                data-testid={`artifact-group-option-${option.value}`}
                aria-selected={groupBy === option.value}
                onSelect={() => selectGroupBy(option.value)}
                className="justify-between"
              >
                {option.label}
                {groupBy === option.value ? <Check className="h-3.5 w-3.5" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
    </div>
  );
}
