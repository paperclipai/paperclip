import { useEffect, useRef } from "react";
import { useSearchParams } from "@/lib/router";
import { ROUTINE_EDIT_PARAM } from "./routine-routes";

/**
 * Honors `?edit=1` on the routine page (the list's "Edit" action): once `ready`,
 * drops the flag from the address and calls `open` unless `canEdit` is false.
 * Returns `pending` while the request is waiting, so the page can surface a
 * load failure that keeps it from opening.
 */
export function useRoutineEditRequest({ ready, canEdit, open }: { ready: boolean; canEdit: boolean; open: () => void }): {
  pending: boolean;
} {
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.has(ROUTINE_EDIT_PARAM);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (!requested || !ready) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete(ROUTINE_EDIT_PARAM);
        return next;
      },
      { replace: true },
    );
    if (canEdit) openRef.current();
  }, [canEdit, ready, requested, setSearchParams]);
  return { pending: requested && !ready };
}
