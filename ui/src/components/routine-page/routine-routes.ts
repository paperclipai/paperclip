/** The routine page lives at `/routines/:id`. Version history and the audit log are its only sub-views. */
export type RoutineView = "routine" | "history" | "activity";

export function routinePath(routineId: string, view: RoutineView = "routine"): string {
  return view === "routine" ? `/routines/${routineId}` : `/routines/${routineId}/${view}`;
}

/** Query flag that opens the routine page with its edit dialog showing. */
export const ROUTINE_EDIT_PARAM = "edit";

/** The routine page with its edit dialog open, for "Edit" actions outside the page. */
export function routineEditPath(routineId: string): string {
  return `${routinePath(routineId)}?${ROUTINE_EDIT_PARAM}=1`;
}

/**
 * Where an address for the routine page should lead. Old section links
 * (`/overview`, `/triggers`, `/runs`, …, and the legacy `?tab=`) all land on the
 * single page; `/history` and `/activity` keep their views. Returns `null` when
 * the address is already canonical.
 */
export function resolveRoutineAddress(input: {
  routineId: string;
  section?: string | null;
  legacyTab?: string | null;
}): { view: RoutineView; redirectTo: string | null } {
  const requested = input.legacyTab ?? input.section ?? null;
  const view: RoutineView = requested === "history" ? "history" : requested === "activity" ? "activity" : "routine";
  const canonical = routinePath(input.routineId, view);
  const current = input.section ? `/routines/${input.routineId}/${input.section}` : `/routines/${input.routineId}`;
  return { view, redirectTo: input.legacyTab || current !== canonical ? canonical : null };
}
