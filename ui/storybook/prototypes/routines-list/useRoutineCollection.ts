import { useMemo, useState } from "react";
import type { FolderListItem, RoutineListItem } from "@paperclipai/shared";
import type { FolderSelection } from "@/components/folders/FolderControls";
import { nextRoutineStatus } from "@/components/RoutineList";
import { buildRoutineFilterOptions, selectRoutineRows } from "@/lib/routine-list-data";
import { defaultRoutineView, type RoutineViewState } from "@/lib/routine-list-view";
import { buildRoutineSections } from "@/pages/Routines";
import { agentById, agents, initialFolders, initialRoutines, projectById, projects, userById } from "./data";

/** Local fixture state over the production filter, sort and grouping functions. */
export function useRoutineCollection(initial: Partial<RoutineViewState>, initialFolder: FolderSelection = "all") {
  const [routines, setRoutines] = useState(initialRoutines);
  const [folderList, setFolders] = useState(initialFolders);
  const [view, setView] = useState<RoutineViewState>({ ...defaultRoutineView, groupBy: "none", ...initial });
  const [selection, setSelection] = useState<FolderSelection>(initialFolder);
  const [form, setForm] = useState<{ folder: FolderListItem | null; moveId?: string } | null>(null);
  const [deleting, setDeleting] = useState<FolderListItem | null>(null);

  const patchRoutine = (id: string, patch: Partial<RoutineListItem>) =>
    setRoutines(current => current.map(item => (item.id === id ? { ...item, ...patch } : item)));
  const result = useMemo(
    () => selectRoutineRows(routines, view, { kind: "routine", folders: folderList, allCount: 0, unfiledCount: 0 } as never, "all").railFolderResult!,
    [routines, view, folderList],
  );
  const folderById = useMemo(() => new Map(result.folders.map(folder => [folder.id, folder])), [result]);
  const filterOptions = useMemo(() => buildRoutineFilterOptions({ projects, agents, userById, routines }), [routines]);

  function rowsIn(folder: FolderSelection) {
    const scoped = folder === "all" ? routines : routines.filter(item => (folder === "unfiled" ? !item.folderId : item.folderId === folder));
    return selectRoutineRows(scoped, view, undefined, "all").sortedRoutines;
  }

  function sectionsFor(rows: RoutineListItem[], groupBy = view.groupBy) {
    return buildRoutineSections(rows, groupBy, projectById, agentById, folderById);
  }

  return {
    view, updateView: (patch: Partial<RoutineViewState>) => setView(current => ({ ...current, ...patch })),
    selection, setSelection, result, folderById, filterOptions, rowsIn, sectionsFor,
    form, setForm, deleting, setDeleting,
    toggleEnabled: (routine: RoutineListItem, enabled: boolean) => patchRoutine(routine.id, { status: nextRoutineStatus(routine.status, !enabled) }),
    toggleArchived: (routine: RoutineListItem) => patchRoutine(routine.id, { status: routine.status === "archived" ? "active" : "archived" }),
    move: (id: string, folderId: string | null) => patchRoutine(id, { folderId }),
    saveFolder(payload: { name: string; color: string | null }) {
      const target = form?.folder;
      if (target) {
        setFolders(current => current.map(folder => (folder.id === target.id ? { ...folder, ...payload } : folder)));
      } else {
        const id = `folder-${folderList.length + 1}-${payload.name}`;
        setFolders(current => [...current, { ...current[0]!, ...payload, id, position: current.length, itemCount: 0 }]);
        if (form?.moveId) patchRoutine(form.moveId, { folderId: id });
      }
      setForm(null);
    },
    deleteFolder() {
      if (!deleting) return;
      setRoutines(current => current.map(item => (item.folderId === deleting.id ? { ...item, folderId: null } : item)));
      setFolders(current => current.filter(folder => folder.id !== deleting.id));
      if (selection === deleting.id) setSelection("all");
      setDeleting(null);
    },
  };
}

export type RoutineCollection = ReturnType<typeof useRoutineCollection>;
