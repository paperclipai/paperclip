import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FolderListItem } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";

export const INITIAL_VISIBLE_CARDS = 48;

export function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}

export function useStableOptionalCallback<Args extends unknown[], Result>(
  fn: ((...args: Args) => Result) | undefined,
): ((...args: Args) => Result) | undefined {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  const stable = useCallback((...args: Args) => ref.current?.(...args) as Result, []);
  return fn ? stable : undefined;
}

export function useFolderLookupMap(
  folders: readonly FolderListItem[] | undefined,
): ReadonlyMap<string, FolderListItem> {
  return useMemo<ReadonlyMap<string, FolderListItem>>(() => {
    const map = new Map<string, FolderListItem>();
    for (const folder of folders ?? []) {
      map.set(folder.id, folder);
    }
    return map;
  }, [folders]);
}

export function useProgressiveDiscoveryBatch<T>(
  items: readonly T[],
  resetKey: string,
  pageSize = INITIAL_VISIBLE_CARDS,
) {
  const [visibleBatch, setVisibleBatch] = useState<{ key: string; count: number }>(() => ({
    key: resetKey,
    count: pageSize,
  }));
  const gridRef = useRef<HTMLDivElement | null>(null);
  const focusNextCardIndexRef = useRef<number | null>(null);

  useEffect(() => {
    focusNextCardIndexRef.current = null;
    setVisibleBatch((current) =>
      current.key === resetKey && current.count === pageSize
        ? current
        : { key: resetKey, count: pageSize },
    );
  }, [pageSize, resetKey]);

  const visibleCount = visibleBatch.key === resetKey ? visibleBatch.count : pageSize;

  const showMoreCards = useCallback(() => {
    setVisibleBatch((current) => ({
      key: resetKey,
      count: (current.key === resetKey ? current.count : pageSize) + pageSize,
    }));
  }, [pageSize, resetKey]);

  const visibleItems = useMemo(
    () => items.slice(0, visibleCount),
    [items, visibleCount],
  );
  const remainingCount = Math.max(0, items.length - visibleItems.length);

  const handleManualShowMore = useCallback(() => {
    focusNextCardIndexRef.current = visibleItems.length;
    showMoreCards();
  }, [showMoreCards, visibleItems.length]);

  useEffect(() => {
    const targetIndex = focusNextCardIndexRef.current;
    if (targetIndex === null || visibleItems.length <= targetIndex) return;
    focusNextCardIndexRef.current = null;
    const cardEl = gridRef.current?.children.item(targetIndex) as HTMLElement | null;
    if (!cardEl) return;
    const focusTarget = cardEl.matches('button, [tabindex="0"]')
      ? cardEl
      : cardEl.querySelector<HTMLElement>('button, [tabindex="0"]');
    focusTarget?.focus();
  }, [visibleItems.length]);

  const [loadMoreEl, setLoadMoreEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (remainingCount <= 0 || !loadMoreEl) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          showMoreCards();
        }
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(loadMoreEl);
    return () => observer.disconnect();
  }, [loadMoreEl, remainingCount, showMoreCards]);

  return {
    visibleItems,
    remainingCount,
    gridRef,
    setLoadMoreEl,
    handleManualShowMore,
  };
}

export function DiscoveryLoadMoreFooter({
  remainingCount,
  sentinelRef,
  onShowMore,
}: {
  remainingCount: number;
  sentinelRef: (node: HTMLDivElement | null) => void;
  onShowMore: () => void;
}) {
  if (remainingCount <= 0) return null;
  return (
    <div ref={sentinelRef} className="mt-6 flex justify-center">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onShowMore}
      >
        Show more ({remainingCount} remaining)
      </Button>
    </div>
  );
}
