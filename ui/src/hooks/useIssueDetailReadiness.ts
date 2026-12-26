import { useEffect, useLayoutEffect, useRef } from "react";
import {
  beginIssueDetailNavigation,
  getIssueDetailNavigationGeneration,
  useIssueDetailContentPaintedAt,
  useIssueDetailContentPaintedGeneration,
} from "@/lib/issue-detail-performance";
import { usePageContentReady } from "./usePageContentReady";

export function useIssueDetailNavigationPaint(
  issueId: string | undefined,
  enabled = true,
): {
  contentPaintedAt: number | null;
  navigationGeneration: number;
} {
  const rawContentPaintedAt = useIssueDetailContentPaintedAt();
  const paintedGeneration = useIssueDetailContentPaintedGeneration();
  const committedIssueIdRef = useRef<string | undefined>(undefined);
  const committedGenerationRef = useRef<number>(0);

  useLayoutEffect(() => {
    if (!enabled) return;
    beginIssueDetailNavigation();
    committedIssueIdRef.current = issueId;
    committedGenerationRef.current = getIssueDetailNavigationGeneration();
  }, [enabled, issueId]);

  if (!enabled) {
    return {
      contentPaintedAt: null,
      navigationGeneration: 0,
    };
  }

  const isCurrentIssue = committedIssueIdRef.current === issueId;
  const contentPaintedAt =
    isCurrentIssue &&
    rawContentPaintedAt !== null &&
    paintedGeneration === committedGenerationRef.current
      ? rawContentPaintedAt
      : null;

  return {
    contentPaintedAt,
    navigationGeneration: committedGenerationRef.current,
  };
}

export function useIssueDetailPageReadiness(params: {
  issueId: string | undefined;
  contentPaintedAt: number | null;
  navigationGeneration: number;
  fallbackReady?: boolean;
  onReady?: () => void;
  enabled?: boolean;
}): void {
  const { issueId, contentPaintedAt, navigationGeneration, fallbackReady = false, onReady, enabled = true } = params;
  const lastNotifiedGenerationRef = useRef<number>(0);

  usePageContentReady(contentPaintedAt !== null || fallbackReady, contentPaintedAt, {
    enabled: enabled && Boolean(issueId),
  });

  useEffect(() => {
    if (!enabled) return;
    if (contentPaintedAt === null || navigationGeneration === 0) return;
    if (lastNotifiedGenerationRef.current === navigationGeneration) return;
    lastNotifiedGenerationRef.current = navigationGeneration;
    onReady?.();
  }, [enabled, contentPaintedAt, navigationGeneration, onReady]);
}
