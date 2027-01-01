import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import {
  LIVE_STEERING_MAX_ATTEMPTS,
  liveSteeringKey,
  nextLiveSteeringEntry,
  steeringErrorIsRetryable,
  steeringErrorMeansTurnEnded,
  TURN_ENDED_GRACE_MS,
  type LivePlacement,
} from "../lib/live-steering";

const RETRY_DELAY_MS = 1_000;

export function useLiveSteeringState(issueId: string, queue: IssueQueuedCommentQueue | null | undefined, graceMs: number) {
  const [failedKeys, setFailedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [endedKeys, setEndedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [graceExpired, setGraceExpired] = useState(false);
  const waitingOn = queue?.entries.length && queue.steeringDisposition === "temporarily_unavailable"
    ? `${queue.queueId}:${queue.targetRunId}` : null;
  useEffect(() => {
    setFailedKeys((current) => current.size ? new Set() : current);
    setEndedKeys((current) => current.size ? new Set() : current);
  }, [issueId]);
  useEffect(() => {
    if (!endedKeys.size) return;
    const timer = setTimeout(() => setEndedKeys(new Set()), TURN_ENDED_GRACE_MS);
    return () => clearTimeout(timer);
  }, [endedKeys]);
  useEffect(() => {
    setGraceExpired(false);
    if (!waitingOn) return;
    const timer = setTimeout(() => setGraceExpired(true), graceMs);
    return () => clearTimeout(timer);
  }, [waitingOn, graceMs]);
  const fail = useCallback((key: string, turnEnded: boolean) => {
    setFailedKeys((current) => new Set(current).add(key));
    if (turnEnded) setEndedKeys((current) => new Set(current).add(key));
  }, []);
  return { failedKeys, endedKeys, graceExpired, fail };
}

export function useTurnHandover(input: {
  issueId: string;
  placements: ReadonlyMap<string, LivePlacement>;
  liveRunIds: ReadonlySet<string>;
  queue: IssueQueuedCommentQueue | null | undefined;
  discardedIds: ReadonlySet<string>;
}): ReadonlyMap<string, LivePlacement> {
  const { issueId, placements, liveRunIds, queue, discardedIds } = input;
  const [waiting, setWaiting] = useState<ReadonlyMap<string, LivePlacement>>(() => new Map());
  const previous = useRef<{ issueId: string; placements: ReadonlyMap<string, LivePlacement> }>({ issueId, placements });
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { issueId, placements };
    if (last.issueId !== issueId) {
      setWaiting((current) => current.size ? new Map() : current);
      return;
    }
    const queuedIds = new Set(queue?.entries.map((entry) => entry.comment.id));
    const handedOver = [...last.placements].filter(([id, placement]) => !placements.has(id) &&
      (!liveRunIds.has(placement.targetRunId) || !queuedIds.has(id) || queue?.targetRunId !== placement.targetRunId));
    if (handedOver.length) setWaiting((current) => new Map([...current, ...handedOver]));
  }, [issueId, liveRunIds, placements, queue]);
  useEffect(() => {
    if (!waiting.size) return;
    const timer = setTimeout(() => setWaiting(new Map()), TURN_ENDED_GRACE_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return useMemo(() => waiting.size
    ? new Map([...[...waiting].filter(([id]) => !discardedIds.has(id)), ...placements])
    : placements, [discardedIds, placements, waiting]);
}

export function useLiveSteeringDelivery(input: {
  enabled: boolean;
  queue: IssueQueuedCommentQueue | null | undefined;
  failedKeys: ReadonlySet<string>;
  consumedIds: ReadonlySet<string>;
  editingCommentId: string | null;
  steer: (entry: IssueQueuedCommentEntry, queue: IssueQueuedCommentQueue) => Promise<void>;
  fail: (key: string, turnEnded: boolean) => void;
}) {
  const { enabled, queue, failedKeys, consumedIds, editingCommentId, steer, fail } = input;
  const attempts = useRef(new Map<string, number>());
  const sending = useRef(false);
  const deliveredIds = useRef(new Set<string>());
  const [, setSettled] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!enabled || sending.current || !queue) return;
    const entry = nextLiveSteeringEntry({
      queue, failedKeys, consumedIds: new Set([...consumedIds, ...deliveredIds.current]), editingCommentId,
    });
    if (!entry) return;
    const key = liveSteeringKey(entry.comment);
    const attempt = (attempts.current.get(key) ?? 0) + 1;
    attempts.current.set(key, attempt);
    sending.current = true;
    void steer(entry, queue)
      .then(() => { deliveredIds.current.add(entry.comment.id); })
      .catch(async (error: unknown) => {
        if (!steeringErrorIsRetryable(error) || attempt >= LIVE_STEERING_MAX_ATTEMPTS) {
          if (mounted.current) fail(key, steeringErrorMeansTurnEnded(error));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      })
      .finally(() => {
        sending.current = false;
        if (mounted.current) setSettled((count) => count + 1);
      });
  });
}
