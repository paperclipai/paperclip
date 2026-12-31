import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent, MusePickupEligibility } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { useAccountIdentity } from "@/api/companies-query";
import { museInvitationsApi } from "@/api/museInvitations";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { QueryErrorState, useQueryView } from "./QueryView";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";

type PickupProps = {
  companyId: string;
  issueId: string;
  agentId: string;
  agentName: string;
  agentStatus: Agent["status"];
  agentUpdatedAtMs: number;
  issueUpdatedAtMs: number;
  runId: string;
  userId: string;
};
type Eligible = Extract<MusePickupEligibility, { taskTitle: string }>;

export function MuseRunPickup(props: PickupProps) {
  const identity = useAccountIdentity();
  const { companyId, issueId, agentId, runId, userId } = props;
  if (!identity.current || identity.userId !== userId) return null;
  return <PickupAction key={[companyId, issueId, agentId, runId, userId].join("/")} {...props} />;
}

function PickupAction({
  companyId, issueId, agentId, agentName, runId, userId, agentStatus, agentUpdatedAtMs, issueUpdatedAtMs,
}: PickupProps) {
  const client = useQueryClient();
  const [review, setReview] = useState<Eligible | null>(null);
  useEffect(() => { setReview(null); }, [agentStatus, agentUpdatedAtMs, issueUpdatedAtMs]);
  const submitted = useRef(false);
  const eligibility = useQuery({
    queryKey: ["muse-run-pickup", companyId, issueId, agentId, runId, userId, agentStatus, agentUpdatedAtMs, issueUpdatedAtMs],
    queryFn: ({ signal }) => museInvitationsApi.pickupEligibility(companyId, agentId, issueId, runId, signal),
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  const view = useQueryView(eligibility);
  const refreshRun = (identifier: string | null) => {
    for (const ref of new Set([issueId, identifier])) {
      if (!ref) continue;
      for (const key of [queryKeys.issues.detail, queryKeys.issues.runs, queryKeys.issues.activeRun, queryKeys.issues.liveRuns]) {
        void client.invalidateQueries({ queryKey: key(ref) });
      }
    }
  };
  const offer = useMutation({
    mutationFn: async ({ selection }: Eligible) => {
      const result = await museInvitationsApi.requestPickup(companyId, agentId, { ...selection, confirm: true }, AbortSignal.timeout(30_000));
      if (result.status !== "submitted" || result.runId !== runId) throw new Error("Unexpected pickup receipt");
    },
    onSettled: (_data, _error, target) => refreshRun(target.taskIdentifier),
  });

  if (offer.isPending || offer.isSuccess) {
    return <span role="status" className="text-xs text-muted-foreground">
      {offer.isPending ? "Requesting an offer…" : "Offer requested. Wait for Paperclip to show that Muse can pick it up."}
    </span>;
  }
  if (offer.isError) {
    const declined = offer.error instanceof ApiError && [400, 401, 403, 404, 409].includes(offer.error.status);
    return <>
      <span role="alert" className="text-xs text-muted-foreground">
        {declined ? "This selection is unavailable. Review the latest task and connection."
          : "Paperclip couldn’t confirm the offer. Check this run before taking another action."}
      </span>
      <Button type="button" size="sm" variant="outline" disabled={eligibility.isFetching} onClick={async () => {
        refreshRun(offer.variables.taskIdentifier);
        await eligibility.refetch();
        submitted.current = false;
        offer.reset();
      }}>Refresh status</Button>
    </>;
  }
  if (view.error) {
    if (view.error instanceof ApiError && [401, 403, 404].includes(view.error.status)) return null;
    return <QueryErrorState error={view.error} action="check Muse pickup" size="inline"
      onRetry={view.retry} retrying={view.isFetching} />;
  }
  const target = eligibility.data;
  if (view.kind !== "ready" || !eligibility.isFetchedAfterMount || !target || !("taskTitle" in target) ||
      target.selection.runId !== runId || target.selection.issueId !== issueId) return null;

  return <Dialog open={review === target} onOpenChange={open => setReview(open ? target : null)}>
    <DialogTrigger asChild>
      <Button type="button" variant="outline" size="sm" disabled={view.isFetching}>Offer task in Muse</Button>
    </DialogTrigger>
    <DialogContent className="max-h-(--sz-calc-18) overflow-y-auto">
      <DialogHeader className="text-left">
        <DialogTitle>Offer this task in Muse?</DialogTitle>
        <DialogDescription className={ANALYTICS_MASK_CLASS}>
          Paperclip will start the queued run for <strong className="wrap-anywhere text-foreground">{target.taskIdentifier && `${target.taskIdentifier} · `}{target.taskTitle}</strong> with{" "}
          <strong className="wrap-anywhere text-foreground">{agentName}</strong>. Other tasks stay queued.
        </DialogDescription>
      </DialogHeader>
      <p className="text-sm">
        Muse still decides whether to accept. Once the offer is ready, open Muse’s main chat and ask it to check this task.
        This won’t restore background checks. You can use Stop in Paperclip to cancel the run.
      </p>
      <DialogFooter className="flex-row items-center justify-between sm:justify-between">
        <Button type="button" variant="ghost" onClick={() => setReview(null)}>Cancel</Button>
        <Button type="button" disabled={view.isFetching} onClick={() => {
          if (submitted.current || review !== target || view.isFetching) return;
          submitted.current = true;
          setReview(null);
          offer.mutate(target);
        }}>Offer task</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
