import { useEffect, useRef } from "react";
import { describeError } from "@/api/errors";
import { Button } from "./ui/button";

export function TaskListPagination({ hasMore, isLoadingMore, error, loadMore, autoLoad = true }: {
  hasMore: boolean;
  isLoadingMore: boolean;
  error: unknown;
  loadMore: () => void;
  autoLoad?: boolean;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!autoLoad || !hasMore || isLoadingMore || error || !sentinel.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMore();
    });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [autoLoad, hasMore, isLoadingMore, error, loadMore]);

  if (!hasMore && !isLoadingMore && !error) return null;
  return <div ref={sentinel} className="flex flex-wrap items-center gap-3 py-2 text-sm text-muted-foreground">
    {error ? <p role="alert">Couldn’t load more tasks. {describeError(error).body}</p> : null}
    {isLoadingMore ? <p role="status">Loading more tasks…</p> : null}
    <Button variant="outline" size="sm" disabled={isLoadingMore} onClick={loadMore}>
      {isLoadingMore ? "Loading…" : error ? "Retry loading tasks" : "Load more tasks"}
    </Button>
  </div>;
}
