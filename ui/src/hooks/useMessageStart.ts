import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ActiveRunForIssue, LiveRunForIssue } from "../api/heartbeats";

const SENT_WHILE_IDLE_MS = 5_000;
const REMEMBERED_RUNS = 5;

type StartedRun = ActiveRunForIssue | LiveRunForIssue;

export function useSentWhileIdle(): readonly [ReadonlySet<string>, (commentId: string) => void] {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Set<number>());
  useEffect(() => {
    const pending = timers.current;
    return () => { for (const timer of pending) window.clearTimeout(timer); };
  }, []);
  const add = useCallback((commentId: string) => {
    setIds((current) => new Set([...current, commentId]));
    const timer = window.setTimeout(() => {
      timers.current.delete(timer);
      setIds((current) => new Set([...current].filter((id) => id !== commentId)));
    }, SENT_WHILE_IDLE_MS);
    timers.current.add(timer);
  }, []);
  return [ids, add];
}

export function useStartedRuns(
  issueId: string,
  activeRun: ActiveRunForIssue | null | undefined,
  liveRuns: readonly LiveRunForIssue[],
): readonly StartedRun[] {
  const current = useMemo(() => [activeRun, ...liveRuns].filter((run): run is StartedRun =>
    Boolean(run && run.status === "running" && run.startedAt)), [activeRun, liveRuns]);
  const [seen, setSeen] = useState<{ issueId: string; runs: readonly StartedRun[] }>({ issueId, runs: [] });
  useLayoutEffect(() => {
    if (current.length === 0) return;
    setSeen((previous) => {
      const kept = previous.issueId === issueId ? previous.runs : [];
      const added = current.filter((run, index) => !kept.some((entry) => entry.id === run.id) &&
        current.findIndex((entry) => entry.id === run.id) === index);
      return added.length === 0 && previous.issueId === issueId ? previous
        : { issueId, runs: [...kept, ...added].slice(-REMEMBERED_RUNS) };
    });
  }, [current, issueId]);
  return useMemo(() => seen.issueId === issueId ? [...current, ...seen.runs] : current, [current, issueId, seen]);
}
