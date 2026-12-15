import { inspectReconcilableSuspendReceiptState, type DurableRecoveryIdentity } from "../../vendor/paperclip-runner/index.js";
import { isSettledRemoteWarmControlState, unsettledControllerCommands } from "./remote-warm-session-recovery.js";

const IDENTITY_FIELDS = ["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"] as const;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function completeIdentity(identity: Record<string, unknown>): identity is Record<string, unknown> & DurableRecoveryIdentity {
  return IDENTITY_FIELDS.every(key => typeof identity[key] === "string" && identity[key] !== "");
}

type PendingSuspend = Record<string, unknown> & { commandId: string; controllerSeq: number };

export function pendingPluginRunnerSuspend(control: Record<string, unknown>, identity: Record<string, unknown>): PendingSuspend | null {
  if (!Array.isArray(control.commands) || control.warmTransition != null || control.stagedRunAttachment != null) return null;
  const commands = control.commands.map(record);
  const pending = unsettledControllerCommands(commands);
  const suspend = pending[0];
  if (pending.length !== 1 || !suspend || suspend.type !== "runner.suspend"
    || (suspend.status !== "pending" && suspend.status !== "indeterminate")
    || (suspend.status === "pending" && suspend.result != null)
    || typeof suspend.commandId !== "string" || !suspend.commandId
    || !Number.isSafeInteger(suspend.controllerSeq) || Number(suspend.controllerSeq) <= 0) return null;
  const ids = new Set<string>(), sequences = new Set<number>();
  for (const command of commands) {
    if (typeof command.commandId !== "string" || !command.commandId || ids.has(command.commandId)
      || !Number.isSafeInteger(command.controllerSeq) || Number(command.controllerSeq) <= 0
      || sequences.has(Number(command.controllerSeq)) || Number(command.controllerSeq) > Number(suspend.controllerSeq)) return null;
    ids.add(command.commandId);
    sequences.add(Number(command.controllerSeq));
  }
  return isSettledRemoteWarmControlState({ ...control, commands: commands.filter(command => command !== suspend) }, identity)
    ? suspend as PendingSuspend : null;
}

export function isPluginRunnerCheckpointSettled(control: Record<string, unknown>, identity: Record<string, unknown>,
  runnerState: Record<string, unknown>): boolean {
  if (!completeIdentity(identity)) return false;
  if (!inspectReconcilableSuspendReceiptState({ runnerState, controlPlaneState: control,
    expectedIdentity: identity }).ok) return false;
  if (isSettledRemoteWarmControlState(control, identity)) return true;
  const suspend = pendingPluginRunnerSuspend(control, identity);
  if (!suspend || runnerState.lastControllerCommandSeq !== suspend.controllerSeq) return false;
  const processed = record(runnerState.processedCommands);
  const receipt = record(processed[suspend.commandId]);
  if (receipt.commandId !== suspend.commandId || receipt.controllerSeq !== suspend.controllerSeq
    || receipt.commandType !== "runner.suspend" || receipt.status !== "completed") return false;
  return Object.entries(processed).every(([commandId, value]) => {
    const command = record(value);
    return Number.isSafeInteger(command.controllerSeq) && Number(command.controllerSeq) <= suspend.controllerSeq
      && (command.controllerSeq !== suspend.controllerSeq || commandId === suspend.commandId);
  });
}
