import { Button } from "@/components/ui/button";
import { InlineBanner } from "@/components/InlineBanner";
import { issueHistoryLoadState, type IssueHistoryQuery } from "@/lib/issue-history-query";

type RetryableHistoryQuery = IssueHistoryQuery & { isFetching: boolean; refetch: () => unknown };

/** Tells the reader that part of a task's history did not load, and lets them load it again. */
export function IssueHistoryNotice({ queries }: { queries: readonly RetryableHistoryQuery[] }) {
  const failed = queries.filter((query) => issueHistoryLoadState(query).failed);
  if (failed.length === 0) return null;
  const retrying = failed.some((query) => query.isFetching);
  return (
    <div role="alert" className="mb-3">
      <InlineBanner
        compact
        tone="warning"
        title="Couldn’t load the full task history"
        actions={
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={retrying}
            onClick={() => failed.forEach((query) => void query.refetch())}
          >
            {retrying ? "Retrying…" : "Retry"}
          </Button>
        }
      >
        Older runs or activity may be missing below.
      </InlineBanner>
    </div>
  );
}
