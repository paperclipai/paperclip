type LiveRun = { id: string; runtimeMode?: string | null };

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
    liveRuns?.some(outdated) ? liveRuns.map(run => (outdated(run) ? { ...run, runtimeMode: "native" as const } : run)) : liveRuns,
    activeRun && outdated(activeRun) ? { ...activeRun, runtimeMode: "native" as const } : activeRun,
  ];
}
