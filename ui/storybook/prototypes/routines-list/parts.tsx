import { useState, type ReactNode } from "react";
import { ChevronDown, MoreHorizontal, Plus, SlidersHorizontal } from "lucide-react";
import type { FolderListItem, RoutineListItem } from "@paperclipai/shared";
import { FilterGroup, FilterRow, ToolbarFilterPopover } from "@/components/CollectionFilterOptions";
import { EmptyState } from "@/components/EmptyState";
import { DeleteFolderDialog, FolderFormDialog, MoveToMenu } from "@/components/folders/FolderControls";
import { IssueGroupHeader } from "@/components/IssueGroupHeader";
import { RoutineTableRow } from "@/components/RoutineList";
import { RoutineTable } from "@/components/RoutineTable";
import { TabFilters } from "@/components/TabBar";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FlyoutAppearanceProvider } from "@/components/ui/flyout";
import { useToastActions } from "@/context/ToastContext";
import { Link, useNavigate } from "@/lib/router";
import { routineColumns, routineFilterKeys, type RoutineGroupBy, type RoutineSortField } from "@/lib/routine-list-view";
import { agentById, projectById, userById } from "./data";
import type { RoutineCollection } from "./useRoutineCollection";

export const TASKS_HREF = "/issues?view=all&originKind=routine_execution&sortField=created&sortDir=desc";
export const DIRECTORY_HREF = "/routines/directory";

const sortOptions: [RoutineSortField, string][] = [["title", "Title"], ["lastRun", "Last run"], ["updated", "Updated"], ["created", "Created"]];
const groupOptions: [RoutineGroupBy, string][] = [["folder", "Folder"], ["project", "Project"], ["assignee", "Agent"], ["none", "None"]];
const filterTitles = { projects: "Project", agents: "Agent", statuses: "Enabled", responsibleUsers: "Responsible user", origins: "Source" };

export function usePreviewAction() {
  const { pushToast } = useToastActions();
  return (title: string) => pushToast({ title, body: "This preview does not save or run anything.", tone: "info" });
}

function RoutineFilter({ list }: { list: RoutineCollection }) {
  const [queries, setQueries] = useState<Record<string, string>>({});
  const activeCount = routineFilterKeys.reduce((count, key) => count + list.view[key].length, 0);
  return (
    <ToolbarFilterPopover label="Filter routines" activeCount={activeCount} contentClassName="task-filters-popover"
      onClear={() => list.updateView(Object.fromEntries(routineFilterKeys.map(key => [key, []])))}>
      <div className="task-filters-grid">
        {routineFilterKeys.map(key => {
          const options = list.filterOptions[key];
          const query = queries[key] ?? "";
          const selected = list.view[key];
          return (
            <FilterGroup key={key} title={filterTitles[key]} optionsKey={key} query={query}
              searchLabel={options.length > 6 ? filterTitles[key].toLowerCase() : undefined}
              onQueryChange={value => setQueries(current => ({ ...current, [key]: value }))}>
              {options.filter(option => option.name.toLowerCase().includes(query.toLowerCase())).map(option => (
                <FilterRow key={option.id} label={option.name} checked={selected.includes(option.id)}
                  onToggle={() => list.updateView({ [key]: selected.includes(option.id) ? selected.filter(id => id !== option.id) : [...selected, option.id] })} />
              ))}
            </FilterGroup>
          );
        })}
      </div>
    </ToolbarFilterPopover>
  );
}

function ViewMenu({ list, groups }: { list: RoutineCollection; groups: RoutineGroupBy[] }) {
  const { view, updateView } = list;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="design-toolbar-button design-toolbar-icon" title="View" aria-label="View options"><SlidersHorizontal aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Sort by</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={view.sortField} onValueChange={value => updateView({ sortField: value as RoutineSortField })}>
              {sortOptions.map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={view.sortDir} onValueChange={value => updateView({ sortDir: value as "asc" | "desc" })}>
              <DropdownMenuRadioItem value="asc">Ascending</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="desc">Descending</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Group by</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={view.groupBy} onValueChange={value => updateView({ groupBy: value as RoutineGroupBy, collapsedGroups: [] })}>
              {groupOptions.filter(([value]) => groups.includes(value)).map(([value, label]) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Columns</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {routineColumns.map(({ id, label }) => (
              <DropdownMenuCheckboxItem key={id} checked={view.columns.includes(id)} onSelect={event => event.preventDefault()}
                onCheckedChange={checked => updateView({ columns: routineColumns.map(column => column.id).filter(column => (column === id ? checked : view.columns.includes(column))) })}>
                {label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild><Link to={TASKS_HREF}>View all tasks</Link></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The single control line: scope on the left, tools and the create action on the right. */
export function RoutinesLine({ list, scope, searchFirst = false, groups = ["folder", "project", "assignee", "none"] }: {
  list: RoutineCollection;
  scope?: ReactNode;
  searchFirst?: boolean;
  groups?: RoutineGroupBy[];
}) {
  const preview = usePreviewAction();
  const search = <ToolbarSearch expandable={!searchFirst} query={list.view.query} onQueryChange={query => list.updateView({ query })} label="Search routines" placeholder="Search routines…" />;
  return (
    <FlyoutAppearanceProvider appearance="refreshed">
      <div data-canonical-toolbar="routines-proposal" role="toolbar" aria-label="Routines controls" className="design-page-toolbar min-h-10">
        {searchFirst ? search : <div className="flex min-w-0 flex-1 items-center gap-1">{scope}</div>}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {searchFirst ? null : search}
          <RoutineFilter list={list} />
          <ViewMenu list={list} groups={groups} />
          <Button data-toolbar-primary aria-label="New routine" className="ml-1" onClick={() => preview("New routine")}>
            <Plus aria-hidden /><span className="hidden sm:inline">New routine</span>
          </Button>
        </div>
      </div>
    </FlyoutAppearanceProvider>
  );
}

export function PageTabs() {
  const navigate = useNavigate();
  const items = [{ value: "mine", label: "My routines" }, { value: "directory", label: "Directory" }];
  const select = (value: string) => { if (value === "directory") navigate(DIRECTORY_HREF); };
  return (
    <>
      <span className="hidden sm:block"><TabFilters label="Routines view" value="mine" onValueChange={select} items={items} /></span>
      <span className="sm:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="outline" className="design-toolbar-button design-view-trigger">My routines<ChevronDown aria-hidden /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value="mine" onValueChange={select}>
              {items.map(item => <DropdownMenuRadioItem key={item.value} value={item.value}>{item.label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </>
  );
}

export function FolderActions({ list, folder }: { list: RoutineCollection; folder: FolderListItem }) {
  return (
    <>
      <DropdownMenuItem onSelect={() => list.setForm({ folder })}>Edit folder</DropdownMenuItem>
      <DropdownMenuItem variant="destructive" onSelect={() => list.setDeleting(folder)}>Delete folder</DropdownMenuItem>
    </>
  );
}

export function FolderMenuButton({ list, folder }: { list: RoutineCollection; folder: FolderListItem }) {
  const preview = usePreviewAction();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label={`Folder actions for ${folder.name}`} onClick={event => event.stopPropagation()}><MoreHorizontal aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" onClick={event => event.stopPropagation()}>
        <DropdownMenuItem onSelect={() => preview(`New routine in ${folder.name}`)}>New routine here</DropdownMenuItem>
        <DropdownMenuSeparator />
        <FolderActions list={list} folder={folder} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RoutineRows({ list, rows, showFolder = false }: { list: RoutineCollection; rows: RoutineListItem[]; showFolder?: boolean }) {
  const preview = usePreviewAction();
  return rows.map(routine => (
    <RoutineTableRow key={routine.id} routine={routine} columns={list.view.columns} userById={userById} projectById={projectById} agentById={agentById}
      runningRoutineId={null} statusMutationRoutineId={null} href={`/routines/${routine.id}`} runNowButton divider={false}
      managedByLabel={showFolder && routine.folderId ? list.folderById.get(routine.folderId)?.name : null}
      onRunNow={() => preview("Run now")} onToggleEnabled={list.toggleEnabled} onToggleArchived={list.toggleArchived}
      extraMenuItems={<MoveToMenu folders={list.result.folders} currentFolderId={routine.folderId ?? null}
        onMove={folderId => list.move(routine.id, folderId)} onCreateAndMove={() => list.setForm({ folder: null, moveId: routine.id })} />} />
  ));
}

/** Production grouping with the same group heading as Tasks and Inbox. */
export function RoutineSections({ list, rows, showFolder, relabel, lead }: {
  list: RoutineCollection;
  rows: RoutineListItem[];
  showFolder?: boolean;
  relabel?: Record<string, string>;
  lead?: ReactNode;
}) {
  const { view, updateView } = list;
  const sections = list.sectionsFor(rows);
  if (!rows.length && !lead) {
    return <EmptyState placement="upper" message={view.query.trim() ? "No routines match your search." : "No routines match this view."} />;
  }
  return (
    <RoutineTable columns={view.columns} label="Routines" grouped>
      {lead}
      {sections.map(group => {
        const collapsed = view.collapsedGroups.includes(group.key);
        const folder = view.groupBy === "folder" ? list.folderById.get(group.key) : undefined;
        const label = relabel?.[group.key] ?? (group.key === "__all" ? null : group.label);
        return (
          <div role="rowgroup" key={group.key} aria-label={label ?? undefined}>
            {label ? (
              <div role="row"><div role="cell">
                <IssueGroupHeader label={label} collapsible collapsed={collapsed} className="sticky left-0 mt-4 w-fit gap-2 pl-3"
                  onToggle={() => updateView({ collapsedGroups: collapsed ? view.collapsedGroups.filter(key => key !== group.key) : [...view.collapsedGroups, group.key] })}
                  trailing={<span className="flex h-6 items-center gap-1"><span className="count-badge text-xs text-muted-foreground">{group.items.length}</span>{folder ? <FolderMenuButton list={list} folder={folder} /> : null}</span>} />
              </div></div>
            ) : null}
            {collapsed ? null : <RoutineRows list={list} rows={group.items} showFolder={showFolder} />}
          </div>
        );
      })}
    </RoutineTable>
  );
}

export function FolderDialogs({ list }: { list: RoutineCollection }) {
  return (
    <>
      <FolderFormDialog open={list.form !== null} kind="routine" folder={list.form?.folder ?? null} onOpenChange={open => { if (!open) list.setForm(null); }} onSubmit={list.saveFolder} />
      <DeleteFolderDialog open={list.deleting !== null} folder={list.deleting} itemLabelPlural="routines" onOpenChange={open => { if (!open) list.setDeleting(null); }} onConfirm={list.deleteFolder} />
    </>
  );
}
