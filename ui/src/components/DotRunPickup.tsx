import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccountIdentity } from "@/api/companies-query";
import { dotInvitationsApi } from "@/api/dotInvitations";
import { heartbeatsApi } from "@/api/heartbeats";
import { dotPickupPrompt } from "@/lib/dot-setup-prompt";
import { AgentSetupPrompt } from "./AgentSetupPrompt";
import { QueryErrorState, useQueryView } from "./QueryView";

export function DotChatApprovalHint({ beforePickup = false }: { beforePickup?: boolean }) {
  return (
    <span className="text-xs text-muted-foreground">
      Check your Dot conversation in{" "}
      <a href="https://chatgpt.com/" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">ChatGPT</a>
      {beforePickup ? " for an approval request before using the pickup prompt."
        : " for any approval request."}
    </span>
  );
}

export function DotRunPickup({ companyId, issueId, agentId, runId, userId }: {
  companyId: string; issueId: string; agentId: string; runId: string; userId: string;
}) {
  const identity = useAccountIdentity();
  const currentOperator = identity.current && identity.userId === userId;
  const offer = useQuery({
    queryKey: ["dot-chat-pickup", companyId, issueId, agentId, runId, userId],
    enabled: currentOperator,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      const observedAt = performance.now();
      const [connection, run] = await Promise.all([
        dotInvitationsApi.connection(companyId, agentId, signal),
        heartbeatsApi.get(runId, { signal }),
      ]);
      const binding = connection.binding;
      const pickup = binding?.pickupOffer;
      if (!connection.enabled || !connection.canConfigureConnection
        || !binding?.connected || binding.status !== "ready" || !binding.subscriptionVerified
        || binding.generation == null || pickup?.operatorId !== userId || pickup.runId !== runId
        || !Number.isFinite(pickup.expiresInMs) || pickup.expiresInMs <= 0
        || run.id !== runId || run.companyId !== companyId || run.agentId !== agentId || run.issueId !== issueId
        || run.driverKind !== "openai_dot_mcp" || run.status !== "running" || run.execution?.phase !== "waiting_for_provider") return null;
      return { bindingId: binding.id, generation: binding.generation, assignmentId: pickup.assignmentId,
        deadline: observedAt + pickup.expiresInMs };
    },
  });
  const view = useQueryView(offer);
  const retrying = view.isFetching && offer.failureCount > 0;
  const deadline = offer.data?.deadline;
  const [expiredDeadline, setExpiredDeadline] = useState<number>();
  useEffect(() => {
    if (deadline == null) return;
    const timer = window.setTimeout(() => setExpiredDeadline(deadline), Math.max(0, deadline - performance.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  if (!currentOperator) return null;
  if (view.kind === "error" || (view.kind === "stale" && view.error)) {
    return <QueryErrorState error={view.error} action="check Dot pickup" size="inline"
      onRetry={view.retry} retrying={view.isFetching} />;
  }
  const retryStatus = retrying ? <span role="status" className="text-xs text-muted-foreground">Checking Dot pickup…</span> : null;
  if ((view.kind !== "ready" && !retrying) || !offer.isFetchedAfterMount
    || !offer.data || deadline === expiredDeadline || offer.data.deadline <= performance.now()) return retryStatus;

  const { bindingId, generation, assignmentId } = offer.data;
  const validatePrompt = async () => {
    const current = await offer.refetch();
    return current.isSuccess && !!current.data && current.data.deadline > performance.now()
      && current.data.bindingId === bindingId && current.data.generation === generation
      && current.data.assignmentId === assignmentId;
  };
  return <>
    {retryStatus}
    <DotChatApprovalHint beforePickup />
    <AgentSetupPrompt key={assignmentId}
      prompt={dotPickupPrompt({ companyId, agentId, runId, userId, bindingId, generation, assignmentId })}
      label="Copy Dot pickup prompt" title="Resume this chat in Dot"
      description="Paste this into your already connected Dot. If the offer is still available, Dot can continue this run and reply here."
      validatePrompt={validatePrompt}
      promptPending={offer.isFetching}
      agent={{ name: "Dot", src: "/brands/adapters/openai-dot.svg" }} />
  </>;
}
