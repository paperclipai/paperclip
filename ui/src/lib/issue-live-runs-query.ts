import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { heartbeatsApi } from "@/api/heartbeats";
import { readFromIssueChatBootstrap } from "./issue-chat-bootstrap";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "./issueChatBootstrapCache";
import { queryKeys } from "./queryKeys";

export function issueLiveRunsQueryOptions(queryClient: QueryClient, issueRef: string) {
  const queryKey = queryKeys.issues.liveRuns(issueRef);
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => readFromIssueChatBootstrap(
      queryClient,
      queryKey,
      issueRef,
      (item) => item.liveRuns,
      (options) => heartbeatsApi.liveRunsForIssue(issueRef, options),
      { signal },
    ),
    staleTime: ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
    refetchIntervalInBackground: false,
  });
}
