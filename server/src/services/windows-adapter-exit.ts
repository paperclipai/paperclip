import type { heartbeatRuns } from "@paperclipai/db";
import { currentControllerBootId, currentProcessSpaceHash } from "./controller-process-identity.js";

/** Windows has no kernel boot proof here. Scope the child stamp to the
 * controller that recorded it, even if a later controller adopts the run. */
export function localAdapterProcessSpace(): string {
  return process.platform === "win32" ? `win32:${currentControllerBootId()}` : currentProcessSpaceHash();
}

type AdapterExit = Pick<typeof heartbeatRuns.$inferSelect, "runtimeMode" | "status" | "controllerBootId" |
  "processHostHash" | "processPid" | "processGroupId" | "processStartedAt" | "finishedAt" | "exitCode">;

/** Only a completed local adapter with a missing PID can release its workspace.
 * A reused PID, an access error or a previous controller leaves isolation in place. */
export function confirmedWindowsAdapterExit(run: AdapterExit): boolean {
  const pid = run.processPid;
  if (process.platform !== "win32" || run.runtimeMode !== "legacy" || run.status !== "failed" ||
      run.controllerBootId !== currentControllerBootId() || run.processHostHash !== localAdapterProcessSpace() ||
      run.processGroupId !== null || pid === null || !Number.isSafeInteger(pid) || pid <= 1 ||
      !Number.isInteger(run.exitCode) || !run.processStartedAt || !run.finishedAt ||
      !(run.finishedAt.getTime() >= run.processStartedAt.getTime())) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
