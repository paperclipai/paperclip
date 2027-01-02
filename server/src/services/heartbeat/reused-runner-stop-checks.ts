import type { heartbeatRuns } from "@paperclipai/db";

type ReusedRunnerRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "processPid" | "processStartedAt" | "runnerProfileJson">;
type StopCheck = { owner: string; status: "pending" | "stopped" | "refused"; settledAt: number; done: Promise<void> };

const MAX_CONCURRENT_CHECKS = 4;
const SWEEP_WAIT_MS = 1_000;
const PENDING_RECHECK_MS = 5_000;
const REFUSED_RECHECK_MS = 30_000;

export function createReusedRunnerStopChecks(prove: (run: ReusedRunnerRun) => Promise<boolean>) {
  const checks = new Map<string, StopCheck>();
  const ownerOf = (run: ReusedRunnerRun) => `${run.processPid}:${run.processStartedAt?.getTime()}`;

  function start(run: ReusedRunnerRun) {
    const check: StopCheck = { owner: ownerOf(run), status: "pending", settledAt: 0, done: Promise.resolve() };
    checks.set(run.id, check);
    check.done = prove(run).catch(() => false).then(stopped => {
      check.status = stopped ? "stopped" : "refused";
      check.settledAt = Date.now();
    });
    return check;
  }

  return async function sweep(runs: ReusedRunnerRun[]): Promise<{ stopped: Set<string>; recheckAt: Map<string, number> }> {
    const now = Date.now();
    for (const [id, check] of checks) {
      if (check.status !== "pending" && now - check.settledAt >= REFUSED_RECHECK_MS) checks.delete(id);
    }
    let pending = [...checks.values()].filter(check => check.status === "pending").length;
    for (const run of runs) {
      const check = checks.get(run.id);
      if (check?.status === "pending" || check?.owner === ownerOf(run)) continue;
      if (pending >= MAX_CONCURRENT_CHECKS) continue;
      start(run);
      pending += 1;
    }
    const waiting = runs.flatMap(run => checks.get(run.id)?.status === "pending" ? [checks.get(run.id)!.done] : []);
    if (waiting.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(waiting), new Promise<void>(resolve => { timer = setTimeout(resolve, SWEEP_WAIT_MS); })]);
      clearTimeout(timer);
    }
    const stopped = new Set<string>();
    const recheckAt = new Map<string, number>();
    for (const run of runs) {
      const check = checks.get(run.id);
      if (check?.status === "stopped" && check.owner === ownerOf(run)) {
        stopped.add(run.id);
        checks.delete(run.id);
      } else {
        recheckAt.set(run.id, check?.status === "refused" ? check.settledAt + REFUSED_RECHECK_MS : Date.now() + PENDING_RECHECK_MS);
      }
    }
    return { stopped, recheckAt };
  };
}

export const checkReusedRunnerStops = createReusedRunnerStopChecks(async run => {
  const { exitedLocalRunnerLineageStopped } = await import("../native-runtime/native-session-executor.js");
  return exitedLocalRunnerLineageStopped(run);
});
