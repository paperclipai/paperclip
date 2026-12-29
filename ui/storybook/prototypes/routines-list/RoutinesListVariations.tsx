import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder, LayoutGrid, MoreHorizontal, Plus } from "lucide-react";
import { DesignSidebar } from "@/components/DesignSidebar";
import { FolderRailItem, FolderSwatch, type FolderSelection } from "@/components/folders/FolderControls";
import { TabFilters } from "@/components/TabBar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { bindDesignProposal } from "@/lib/design-proposal";
import { Link } from "@/lib/router";
import type { RoutineColumn } from "@/lib/routine-list-view";
import { cn } from "@/lib/utils";
import { DesignPageShell } from "../../support/DesignPageShell";
import { DesignProposalAccess } from "../../support/design-proposals/DesignProposalAccess";
import { recentTasks } from "../../support/design-proposals/task-page-data";
import { DIRECTORY_HREF, FolderActions, FolderDialogs, FolderMenuButton, PageTabs, RoutineSections, RoutinesLine } from "./parts";
import { useRoutineCollection, type RoutineCollection } from "./useRoutineCollection";

export function RoutinesFrame({ narrow = false, children }: { narrow?: boolean; children: ReactNode }) {
  if (narrow) return <main ref={bindDesignProposal} className="design-proposal-theme min-h-screen bg-background p-4">{children}</main>;
  return (
    <DesignProposalAccess>
      <DesignPageShell title="Routines" sidebar={<DesignSidebar recentTasks={recentTasks.map(item => item.issue)} onNewTask={() => {}} />}>{children}</DesignPageShell>
    </DesignProposalAccess>
  );
}

function VariationPage({ list, children }: { list: RoutineCollection; children: ReactNode }) {
  return <div className="min-w-0 max-w-full space-y-4">{children}<FolderDialogs list={list} /></div>;
}

const NewFolderItem = ({ list }: { list: RoutineCollection }) => (
  <DropdownMenuItem onSelect={() => list.setForm({ folder: null })}><Plus aria-hidden />New folder</DropdownMenuItem>
);

/** A: folders are the sections of one list. */
export function FolderSections() {
  const list = useRoutineCollection({ groupBy: "folder" });
  return (
    <VariationPage list={list}>
      <RoutinesLine list={list} scope={<PageTabs />} />
      <RoutineSections list={list} rows={list.rowsIn("all")} />
      <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => list.setForm({ folder: null })}><Plus aria-hidden />New folder</Button>
    </VariationPage>
  );
}

const columnsWithFolder: RoutineColumn[] = ["project", "assignee", "lastRun", "enabled"];

function FolderPicker({ list }: { list: RoutineCollection }) {
  const { result, selection, setSelection } = list;
  const active = list.folderById.get(selection);
  const options: { id: FolderSelection; name: string; count: number; color?: string | null }[] = [
    ...result.folders.map(folder => ({ id: folder.id, name: folder.name, count: folder.itemCount, color: folder.color })),
    { id: "unfiled", name: "Unfiled", count: result.unfiledCount, color: null },
  ];
  const label = active?.name ?? (selection === "unfiled" ? "Unfiled" : "All routines");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="design-toolbar-button design-view-trigger" aria-label={`Folder: ${label}`}>
          <span className="truncate">{label}</span><ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuRadioGroup value={selection} onValueChange={setSelection}>
          <DropdownMenuRadioItem value="all"><span className="flex-1">All routines</span><span className="mr-5 text-xs text-muted-foreground">{result.allCount}</span></DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {options.map(option => (
            <DropdownMenuRadioItem key={option.id} value={option.id}>
              <FolderSwatch color={option.color} /><span className="min-w-0 flex-1 truncate">{option.name}</span><span className="mr-5 text-xs text-muted-foreground">{option.count}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <NewFolderItem list={list} />
        {active ? <FolderActions list={list} folder={active} /> : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild><Link to={DIRECTORY_HREF}>Browse directory</Link></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** B: the folder is a view, chosen where Tasks puts its view menu. */
export function FolderViewMenu() {
  const list = useRoutineCollection({ groupBy: "none", columns: columnsWithFolder });
  return (
    <VariationPage list={list}>
      <RoutinesLine list={list} scope={<FolderPicker list={list} />} />
      <RoutineSections list={list} rows={list.rowsIn(list.selection)} showFolder={list.selection === "all"} />
    </VariationPage>
  );
}

const VISIBLE_TABS = 4;

/** C: folders are tabs on the line. */
export function FolderTabs() {
  const list = useRoutineCollection({ groupBy: "none", columns: columnsWithFolder });
  const { result, selection, setSelection } = list;
  const active = list.folderById.get(selection);
  let visible = result.folders.slice(0, VISIBLE_TABS);
  if (active && !visible.includes(active)) visible = [...visible.slice(0, -1), active];
  const hidden = result.folders.filter(folder => !visible.includes(folder));
  const tab = (value: string, label: string, count: number) => ({
    value, label: <><span className="max-w-32 truncate">{label}</span><span className="ml-1.5 text-xs text-muted-foreground">{count}</span></>,
  });
  return (
    <VariationPage list={list}>
      <RoutinesLine list={list} scope={<>
        <span className="xl:hidden"><FolderPicker list={list} /></span>
        <span className="hidden xl:block"><TabFilters label="Folder" value={selection} onValueChange={setSelection}
          items={[tab("all", "All", result.allCount), ...visible.map(folder => tab(folder.id, folder.name, folder.itemCount)), tab("unfiled", "Unfiled", result.unfiledCount)]} /></span>
        <span className="hidden xl:inline-flex">
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline" className="design-toolbar-button design-toolbar-icon" title="Folder options" aria-label="Folder options"><MoreHorizontal aria-hidden /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {hidden.map(folder => <DropdownMenuItem key={folder.id} onSelect={() => setSelection(folder.id)}><FolderSwatch color={folder.color} />{folder.name}</DropdownMenuItem>)}
              {hidden.length ? <DropdownMenuSeparator /> : null}
              <NewFolderItem list={list} />
              {active ? <FolderActions list={list} folder={active} /> : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild><Link to={DIRECTORY_HREF}>Browse directory</Link></DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </>} />
      <RoutineSections list={list} rows={list.rowsIn(selection)} showFolder={selection === "all"} />
    </VariationPage>
  );
}

/** D: folders are rows you open, as in a file browser. */
export function FolderRows({ initialFolder = "all" }: { initialFolder?: FolderSelection }) {
  const list = useRoutineCollection({ groupBy: "none" }, initialFolder);
  const { selection, setSelection, result } = list;
  const open = list.folderById.get(selection);
  const searching = list.view.query.trim().length > 0;
  const scope = open ? (
    <nav aria-label="Folder" className="flex min-w-0 items-center gap-1 text-sm">
      <Link to="/routines" className="shrink-0 rounded-md px-1 text-muted-foreground no-underline hover:text-foreground" onClick={() => setSelection("all")}>All routines</Link>
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span aria-current="page" className="truncate px-1 font-medium">{open.name}</span>
      <FolderMenuButton list={list} folder={open} />
    </nav>
  ) : <PageTabs />;
  const folderRows = !open && !searching ? (
    <div role="rowgroup" aria-label="Folders">
      {result.folders.map(folder => {
        const rows = list.rowsIn(folder.id);
        const failed = rows.filter(row => row.lastRun?.status === "failed").length;
        return (
          <div role="row" key={folder.id} className="group flex cursor-pointer items-center gap-3 px-3 py-3 transition-colors hover:bg-accent/50" onClick={() => setSelection(folder.id)}>
            <div role="cell" className="flex min-w-0 items-center gap-3">
              <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <button type="button" className="truncate text-sm font-medium" onClick={() => setSelection(folder.id)}>{folder.name}</button>
              <span className="shrink-0 text-xs text-muted-foreground">{rows.length} {rows.length === 1 ? "routine" : "routines"}</span>
              {failed ? <span className="shrink-0 text-xs text-destructive">{failed} failed</span> : null}
              <FolderMenuButton list={list} folder={folder} />
            </div>
          </div>
        );
      })}
    </div>
  ) : undefined;
  const rows = open ? list.rowsIn(open.id) : searching ? list.rowsIn("all") : list.rowsIn("unfiled");
  return (
    <VariationPage list={list}>
      <RoutinesLine list={list} scope={scope} groups={["project", "assignee", "none"]} />
      <RoutineSections list={list} rows={rows} lead={folderRows} showFolder={searching} relabel={open || searching ? undefined : { __all: "Unfiled" }} />
      {open || searching ? null : <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => list.setForm({ folder: null })}><Plus aria-hidden />New folder</Button>}
    </VariationPage>
  );
}

function ColumnRow({ label, count, active, onSelect }: { label: string; count: number; active: boolean; onSelect: () => void }) {
  return (
    <button type="button" aria-current={active ? "page" : undefined} onClick={onSelect}
      className={cn("grid w-full grid-cols-(--gtc-folder-row-actions) items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent/40", active ? "bg-accent/60 text-foreground" : "text-muted-foreground")}>
      <Folder className="size-3.5" aria-hidden />
      <span className="flex h-6 min-w-0 items-center border border-transparent px-1"><span className="truncate">{label}</span></span>
      <span className="count-badge text-xs text-muted-foreground">{count}</span>
      <span aria-hidden className="size-6" />
    </button>
  );
}

/** E: a fixed folder list beside the routines, with nothing to toggle. */
export function FolderColumn() {
  const list = useRoutineCollection({ groupBy: "none", columns: ["assignee", "lastRun", "enabled"] });
  const { result, selection, setSelection } = list;
  const noop = () => {};
  return (
    <div className="flex min-h-full min-w-0 gap-4">
      <nav aria-label="Routine folders" className="hidden w-(--sz-folder-rail) shrink-0 space-y-0.5 border-r border-border pr-3 md:block">
        <div className="mb-2 flex h-10 items-center justify-between px-2">
          <h2 className="text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">Folders</h2>
          <Button variant="ghost" size="icon-sm" title="New folder" aria-label="New folder" onClick={() => list.setForm({ folder: null })}><Plus aria-hidden /></Button>
        </div>
        <ColumnRow label="All routines" count={result.allCount} active={selection === "all"} onSelect={() => setSelection("all")} />
        {result.folders.map(folder => (
          <FolderRailItem key={folder.id} folder={folder} active={selection === folder.id} renaming={false} renameDraft="" onRenameDraftChange={noop} onRenameCommit={noop} onRenameCancel={noop}
            onSelect={() => setSelection(folder.id)} onStartRename={() => list.setForm({ folder })} onEdit={() => list.setForm({ folder })} onDelete={() => list.setDeleting(folder)} />
        ))}
        <ColumnRow label="Unfiled" count={result.unfiledCount} active={selection === "unfiled"} onSelect={() => setSelection("unfiled")} />
        <Link to={DIRECTORY_HREF} className="mt-4 flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground no-underline hover:bg-accent/40 hover:text-foreground"><LayoutGrid className="size-3.5" aria-hidden /><span className="px-1">Browse directory</span></Link>
      </nav>
      <div className="min-w-0 flex-1">
        <VariationPage list={list}>
          <div className="md:hidden"><RoutinesLine list={list} scope={<FolderPicker list={list} />} /></div>
          <div className="hidden md:block"><RoutinesLine list={list} searchFirst /></div>
          <RoutineSections list={list} rows={list.rowsIn(selection)} showFolder={selection === "all"} />
        </VariationPage>
      </div>
    </div>
  );
}
