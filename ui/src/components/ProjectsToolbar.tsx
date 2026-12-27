import { Plus } from "lucide-react";
import { ToolbarSearch } from "./ToolbarSearch";
import { ToolbarSortMenu, type ToolbarSortDirection, type ToolbarSortOption } from "./ToolbarSortMenu";
import { Button } from "./ui/button";

export type ProjectSortField = "name" | "updated" | "created" | "targetDate";
export type ProjectSortDir = ToolbarSortDirection;

const PROJECT_SORT_OPTIONS: ReadonlyArray<ToolbarSortOption<ProjectSortField>> = [
  { field: "name", label: "Name", defaultDirection: "asc" },
  { field: "updated", label: "Updated", defaultDirection: "desc" },
  { field: "created", label: "Created", defaultDirection: "desc" },
  { field: "targetDate", label: "Target date", defaultDirection: "asc" },
];

/** Canonical project search, sorting and creation controls. State stays with the page. */
export function ProjectsToolbar({ query, onQueryChange, sortField, sortDir, onSortChange, onNewProject: openNewProject }: {
  query: string;
  onQueryChange: (value: string) => void;
  sortField: ProjectSortField;
  sortDir: ProjectSortDir;
  onSortChange: (field: ProjectSortField, direction: ProjectSortDir) => void;
  onNewProject: () => void;
}) {
  return (
    <div data-canonical-toolbar="projects" role="toolbar" aria-label="Projects controls" className="flex flex-wrap items-center gap-2">
      <ToolbarSearch
        expandable
        query={query}
        onQueryChange={onQueryChange}
        label="Search projects"
        placeholder="Search projects…"
      />
      <ToolbarSortMenu
        options={PROJECT_SORT_OPTIONS}
        field={sortField}
        direction={sortDir}
        onChange={onSortChange}
        label="Sort projects"
      />
      <div className="design-toolbar-actions">
        <Button size="sm" variant="outline" data-toolbar-primary onClick={openNewProject}>
          <Plus className="h-4 w-4 mr-1" />
          Create project
        </Button>
      </div>
    </div>
  );
}
