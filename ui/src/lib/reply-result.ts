export function isReplyResult(result: Record<string, unknown> | null | undefined): boolean {
  if (result?.reportedWorkDisposition !== "yielded") return false;
  const continuation = result.continuation as Record<string, unknown> | null | undefined;
  const requests = result.attentionRequests;
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  return continuation?.kind === "response_wake"
    && !(Array.isArray(requests) && requests.length > 0)
    && !artifacts.some((artifact) => artifact?.kind === "issue_thread_interaction");
}
