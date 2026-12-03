import type { HeartbeatRun, Issue, IssueThreadInteraction } from "@paperclipai/shared";

export function nativeConversationCandidateRunIds(
  runs: ReadonlyArray<{ runId: string; agentId: string; createdAt: string }>,
  assigneeAgentId: string | null,
  resolvedAt: number,
  deliveredRunId: string | null,
): string[] {
  const candidates = runs.filter(run => run.agentId === assigneeAgentId &&
    Date.parse(run.createdAt) >= resolvedAt).slice(0, 10).map(run => run.runId);
  return [...new Set(deliveredRunId ? [deliveredRunId, ...candidates] : candidates)];
}

export function nativeConversationContinuationStarted(
  run: HeartbeatRun,
  source: Issue,
  card: IssueThreadInteraction,
  deliveredRunId: string | null,
): boolean {
  if (!run.processStartedAt || !card.resolvedAt || !source.assigneeAgentId ||
      run.issueId !== source.id || run.agentId !== source.assigneeAgentId) return false;
  // A native delivered/steered receipt can mean that an answer was queued
  // for an already-running provider. An earlier process start proves nothing
  // about the answer. Without a consumption event, leave that case unverified.
  if (!(new Date(run.processStartedAt).getTime() >= new Date(card.resolvedAt).getTime())) return false;
  return run.id === deliveredRunId || (
    run.contextSnapshot?.interactionId === card.id && run.contextSnapshot?.interactionStatus === card.status
  );
}

export function nativeConversationIsWaiting(issue: Issue, now: number): boolean {
  if (issue.status === "done" || issue.status === "cancelled") return false;
  if (issue.monitorNextCheckAt && new Date(issue.monitorNextCheckAt).getTime() > now) return true;
  if (issue.status !== "blocked") return false;
  const owner = issue.unblockDescriptor?.owner;
  const namedOwner = owner && typeof owner === "object" && ("userId" in owner ? owner.userId : owner.agentId);
  return Boolean(issue.unblockDescriptor?.action && namedOwner) ||
    Boolean(issue.blockedBy?.some(blocker => !["done", "cancelled"].includes(blocker.status)));
}
