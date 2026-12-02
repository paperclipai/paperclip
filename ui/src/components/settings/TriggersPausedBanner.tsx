import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pause } from "lucide-react";
import { companiesApi } from "@/api/companies";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";

export function TriggersPausedBanner() {
  const { selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const resume = useMutation({
    mutationFn: (companyId: string) => companiesApi.update(companyId, { triggersPaused: false }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.companies.all }),
  });

  if (!selectedCompany?.triggersPaused) return null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <Pause className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">Everything is paused</p>
          <p className="text-xs text-muted-foreground">Automatic starts are paused. You can still run triggers by hand.</p>
        </div>
        <Button size="sm" variant="outline" disabled={resume.isPending} onClick={() => resume.mutate(selectedCompany.id)}>
          Resume all
        </Button>
      </div>
      {resume.error ? <p role="alert" className="text-xs text-destructive">{describeError(resume.error).body}</p> : null}
    </div>
  );
}
