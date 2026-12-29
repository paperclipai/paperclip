import { useQuery } from "@tanstack/react-query";
import { describeError } from "@/api/errors";
import { responsibilitiesApi } from "@/api/responsibilities";
import { useQueryView } from "@/components/QueryView";
import { EditBarDialog } from "@/components/responsibilities/ResponsibilityBarCard";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Loads the full responsibility record before mounting {@link EditBarDialog} so
 * saved bar fields and standard text are present before the user starts typing,
 * and failed reads surface an explicit retry path instead of a blank fallback.
 */
export function CoordinationBarEditorDialog({
  responsibilityId,
  companyId,
  title,
  open,
  onOpenChange,
}: {
  responsibilityId: string;
  companyId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const detailQuery = useQuery({
    queryKey: [...queryKeys.responsibilities.detail(responsibilityId), companyId],
    queryFn: () => responsibilitiesApi.get(responsibilityId),
    enabled: Boolean(open && responsibilityId && companyId),
  });
  const detailView = useQueryView(detailQuery);

  if (!open) return null;

  if (detailQuery.data) {
    return (
      <EditBarDialog
        responsibility={detailQuery.data}
        open={open}
        onOpenChange={onOpenChange}
      />
    );
  }

  const loadError = detailView.kind === "error" ? detailView.error : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit the bar</DialogTitle>
          <DialogDescription>
            Change what {title} is held to. Updating the target or direction re-evaluates the current number.
          </DialogDescription>
        </DialogHeader>
        {loadError ? (
          <div className="space-y-3 py-2">
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {describeError(loadError).body}
            </p>
          </div>
        ) : (
          <p className="py-4 text-sm text-muted-foreground" role="status">
            Loading bar details…
          </p>
        )}
        <DialogFooter className="items-center sm:justify-between">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {loadError ? (
            <Button
              type="button"
              size="sm"
              disabled={detailQuery.isFetching}
              onClick={() => {
                void detailQuery.refetch();
              }}
            >
              {detailQuery.isFetching ? "Retrying…" : "Retry"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
