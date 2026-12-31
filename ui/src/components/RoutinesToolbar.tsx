import { useState, type ReactNode } from "react";
import { Plus, SlidersHorizontal } from "lucide-react";
import { Link } from "@/lib/router";
import { defaultRoutineView, routineColumns, routineFilterKeys, type RoutineColumn, type RoutineFilterKey, type RoutineViewState, type RoutineGroupBy, type RoutineSortField, type RoutineSortDir } from "@/lib/routine-list-view";
import { ToolbarSearch } from "./ToolbarSearch";
import { FilterGroup, FilterRow, ToolbarFilterPopover } from "./CollectionFilterOptions";
import { Button } from "./ui/button";
import { FlyoutAppearanceProvider } from "./ui/flyout";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "./ui/dropdown-menu";
export type { RoutineGroupBy, RoutineSortField, RoutineSortDir } from "@/lib/routine-list-view";
export type RoutineFilterOptions = Partial<Record<RoutineFilterKey, { id: string; name: string }[]>>;

const sortOptions: [RoutineSortField, string][] = [["title", "Title"], ["lastRun", "Last run"], ["updated", "Updated"], ["created", "Created"]];
const groupOptions: [RoutineGroupBy, string][] = [["folder", "Folder"], ["project", "Project"], ["assignee", "Agent"], ["none", "None"]];
const filterTitles: Record<RoutineFilterKey, string> = { projects: "Project", agents: "Agent", statuses: "Enabled", responsibleUsers: "Responsible user", origins: "Source" };

type RoutineViewMenuProps = {
  sortField: RoutineSortField;
  sortDir: RoutineSortDir;
  groupBy: RoutineGroupBy;
  onSortChange: (field: RoutineSortField, direction: RoutineSortDir) => void;
  onGroupChange: (value: RoutineGroupBy) => void;
  columns?: RoutineColumn[];
  onColumnsChange?: (columns: RoutineColumn[]) => void;
  tasksHref?: string;
};

function RoutineViewMenu({ sortField, sortDir, groupBy, onSortChange, onGroupChange, columns = defaultRoutineView.columns, onColumnsChange, tasksHref }: RoutineViewMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="design-toolbar-button design-toolbar-icon" title="View" aria-label="View options"><SlidersHorizontal aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Sort by</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={sortField} onValueChange={value => onSortChange(value as RoutineSortField, value === "title" ? "asc" : "desc")}>
              {sortOptions.map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={sortDir} onValueChange={value => onSortChange(sortField, value as RoutineSortDir)}>
              <DropdownMenuRadioItem value="asc">Ascending</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="desc">Descending</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Group by</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={groupBy} onValueChange={value => onGroupChange(value as RoutineGroupBy)}>
              {groupOptions.map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Columns</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {routineColumns.map(({ id, label }) => (
              <DropdownMenuCheckboxItem key={id} checked={columns.includes(id)} onSelect={event => event.preventDefault()}
                onCheckedChange={checked => onColumnsChange?.(routineColumns.map(column => column.id).filter(column => (column === id ? checked : columns.includes(column))))}>
                {label}
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onColumnsChange?.([...defaultRoutineView.columns])}>Reset columns</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {tasksHref ? <><DropdownMenuSeparator /><DropdownMenuItem asChild><Link to={tasksHref}>View all tasks</Link></DropdownMenuItem></> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One line: page views on the left, list tools and the create action on the right. */
export function RoutinesToolbar({ scope, query, onQueryChange, onCreateRoutine, filters = defaultRoutineView, filterOptions = {}, onFiltersChange, extraAction, ...viewMenu }: RoutineViewMenuProps & {
  scope?: ReactNode;
  query: string;
  onQueryChange: (value: string) => void;
  onCreateRoutine: () => void;
  filters?: Pick<RoutineViewState, RoutineFilterKey>;
  filterOptions?: RoutineFilterOptions;
  onFiltersChange?: (patch: Partial<RoutineViewState>) => void;
  /** Page-level icon action, placed with the other tools. */
  extraAction?: ReactNode;
}) {
  const [optionQueries, setOptionQueries] = useState<Record<string, string>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const activeFilters = routineFilterKeys.reduce((count, key) => count + filters[key].length, 0);
  return (
    <FlyoutAppearanceProvider appearance="refreshed">
      <div data-canonical-toolbar="routines" role="toolbar" aria-label="Routines controls" className="design-page-toolbar">
        {/* An open search needs the whole line on a phone. */}
        {scope ? <div className={searchOpen ? "max-sm:hidden" : undefined}>{scope}</div> : null}
        <div className="ml-auto flex min-w-0 items-center gap-1">
          <ToolbarSearch expandable onExpandedChange={setSearchOpen} query={query} onQueryChange={onQueryChange} label="Search routines" placeholder="Search routines…" />
          <ToolbarFilterPopover label="Filter routines" activeCount={activeFilters} contentClassName="task-filters-popover"
            onClear={() => onFiltersChange?.(Object.fromEntries(routineFilterKeys.map(key => [key, []])))}>
            <div className="task-filters-grid">
              {routineFilterKeys.map(key => {
                const title = filterTitles[key];
                const optionQuery = optionQueries[key] ?? "";
                const selected = new Set(filters[key]);
                const options = filterOptions[key] ?? [];
                const visible = options.filter(option => option.name.toLowerCase().includes(optionQuery.toLowerCase()));
                return <FilterGroup key={key} title={title} optionsKey={key} searchLabel={options.length > 6 ? title.toLowerCase() : undefined} query={optionQuery} onQueryChange={value => setOptionQueries(current => ({ ...current, [key]: value }))}>
                  {visible.map(option => <FilterRow key={option.id} label={option.name} checked={selected.has(option.id)} onToggle={() => onFiltersChange?.({ [key]: selected.has(option.id) ? filters[key].filter(value => value !== option.id) : [...filters[key], option.id] })} />)}
                  {!visible.length ? <p className="text-xs text-muted-foreground">No options</p> : null}
                </FilterGroup>;
              })}
            </div>
          </ToolbarFilterPopover>
          <RoutineViewMenu {...viewMenu} />
          {extraAction}
          <Button data-toolbar-primary aria-label="New routine" className="ml-1" onClick={onCreateRoutine}>
            <Plus aria-hidden /><span className="hidden sm:inline">New routine</span>
          </Button>
        </div>
      </div>
    </FlyoutAppearanceProvider>
  );
}
