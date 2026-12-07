import type { heartbeatRuns } from "@paperclipai/db";
import { CROSS_SPACE_REASONS, proveOwnerGone, type LocalOwnerStamp, type OwnerProof, type ProcessProbe } from "./owner-proof.js";
import { runProcessOwnerStamp } from "./native-runtime/native-owner-stamps.js";
import { legacyControllerOwnerStamp } from "./legacy-controller-lease.js";

/** The process identity a heartbeat run records for its adapter child
 * (`persistHeartbeatRunProcessMetadata`). */
export type RunProcessIdentity = Pick<typeof heartbeatRuns.$inferSelect,
  "processPid" | "processGroupId" | "processStartedAt" | "processHostHash">
  & Partial<Pick<typeof heartbeatRuns.$inferSelect, "controllerBootId" | "controllerProcess">>;

/**
 * The owner stamp the lost-process reapers judge a run's adapter child by.
 *
 * It is the shared `runProcessOwnerStamp` (native-owner-stamps.ts) with the
 * one-release local proof for rows saved before `process_host_hash` (#19871,
 * #19883; single-host servers only). A row that recorded only a process group
 * is judged by that group: its leader's PID is the group id. The active
 * execution reaper, the orphan sweep and hot-restart adoption all read it, so
 * they reach one verdict for one row.
 *
 * Returns null when the run recorded no process.
 */
export function lostProcessOwnerStamp(run: RunProcessIdentity, scope: string): LocalOwnerStamp | null {
  const pid = run.processPid ?? run.processGroupId ?? null;
  if (pid === null) return null;
  return runProcessOwnerStamp({ ...run, processPid: pid }, scope, { legacyFallback: true });
}

/** Operator opt-in: agent children never outlive the server's container, so they end with its boot. */
export function agentProcessesEndWithContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPERCLIP_AGENT_PROCESSES_END_WITH_CONTAINER?.trim().toLowerCase() === "true";
}

async function proveChildEndedWithController(run: RunProcessIdentity, childStamp: LocalOwnerStamp,
  probe?: ProcessProbe): Promise<OwnerProof | null> {
  const controllerStamp = legacyControllerOwnerStamp({
    controllerBootId: run.controllerBootId ?? null, controllerProcess: run.controllerProcess ?? null,
  });
  if (!controllerStamp?.processSpace || controllerStamp.processSpace !== childStamp.processSpace) return null;
  const controllerProof = await proveOwnerGone(controllerStamp, probe);
  return controllerProof.verdict === "gone" ? controllerProof : null;
}

/** Proves whether a run's adapter child is gone. Null when no process was
 * recorded. `unprovable` never releases the run: its operator action is Stop. */
export async function proveRunProcessGone(run: RunProcessIdentity, scope: string,
  probe?: ProcessProbe): Promise<OwnerProof | null> {
  const stamp = lostProcessOwnerStamp(run, scope);
  if (!stamp) return null;
  const proof = await proveOwnerGone(stamp, probe);
  if (proof.verdict !== "unprovable" || !CROSS_SPACE_REASONS.has(proof.reason)
    || !agentProcessesEndWithContainer()) return proof;
  return (await proveChildEndedWithController(run, stamp, probe)) ?? proof;
}
