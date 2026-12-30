type LiveRun = { id: string; runtimeMode?: string | null };

// Query data is immutable, so one corrected copy per reported run stays valid.
// Returning the same copy keeps the live run's identity stable when a parent
// recomputes the lists with new but equal arrays.
const nativeCopies = new WeakMap<object, LiveRun>();

function asNative<Run extends LiveRun>(run: Run): Run {
  let copy = nativeCopies.get(run) as Run | undefined;
  if (!copy) {
    copy = { ...run, runtimeMode: "native" as const };
    nativeCopies.set(run, copy);
  }
  return copy;
}

export function withNewestRuntime<Live extends LiveRun, Active extends LiveRun>(
  savedRuns: ReadonlyArray<{ runId: string; runtimeMode?: string | null }> | undefined,
  liveRuns: Live[] | undefined,
  activeRun: Active | null | undefined,
): readonly [Live[] | undefined, Active | null | undefined] {
  const native = new Set<string>();
  for (const run of savedRuns ?? []) if (run.runtimeMode === "native") native.add(run.runId);
  for (const run of liveRuns ?? []) if (run.runtimeMode === "native") native.add(run.id);
  if (activeRun?.runtimeMode === "native") native.add(activeRun.id);
  const outdated = (run: LiveRun) => native.has(run.id) && run.runtimeMode !== "native";
  return [
    liveRuns?.some(outdated) ? liveRuns.map(run => (outdated(run) ? asNative(run) : run)) : liveRuns,
    activeRun && outdated(activeRun) ? asNative(activeRun) : activeRun,
  ];
}
