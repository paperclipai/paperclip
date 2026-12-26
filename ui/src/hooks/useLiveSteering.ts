import { useCallback, useEffect, useRef, useState } from "react";
import type { IssueQueuedCommentEntry, IssueQueuedCommentQueue } from "@paperclipai/shared";
import {
  LIVE_STEERING_MAX_ATTEMPTS,
  liveSteeringKey,
  nextLiveSteeringEntry,
  steeringErrorIsRetryable,
  steeringErrorMeansTurnEnded,
  TURN_ENDED_GRACE_MS,
} from "../lib/live-steering";

const RETRY_DELAY_MS = 1_000;

/**
 * Tracks which of the author's messages may still join the running turn. A
 * message whose delivery fails goes back to the ordinary queue.
 */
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
  // The next turn takes the message. If none starts, it shows as queued.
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

/** Sends the author's waiting messages into the running turn, one at a time and in order. */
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
  // An acknowledged message stays listed until the next read of the queue.
  const deliveredIds = useRef(new Set<string>());
  // Runs the next delivery after one settles, also when nothing else changed.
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
