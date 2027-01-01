import { inspectReconcilableSuspendReceiptState, type DurableRecoveryIdentity } from "../../vendor/paperclip-runner/index.js";
import {
  isIndeterminateControllerCommand,
  isSettledRemoteWarmControlState,
  isTrailingRecoveryProbeDrainCommand,
  isUnsettledRecoveryProbeDrainCommand,
  unsettledControllerCommands,
} from "./remote-warm-session-recovery.js";
import { runnerdStateHasNoTurnCommand } from "./native-bootstrap-proof.js";

const IDENTITY_FIELDS = ["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"] as const;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function completeIdentity(identity: Record<string, unknown>): identity is Record<string, unknown> & DurableRecoveryIdentity {
  return IDENTITY_FIELDS.every(key => typeof identity[key] === "string" && identity[key] !== "");
}

type PendingSuspend = Record<string, unknown> & { commandId: string; controllerSeq: number };

function isStoppedBeforeFirstTurn(control: Record<string, unknown>, identity: Record<string, unknown>): boolean {
  if (!completeIdentity(identity) || !runnerdStateHasNoTurnCommand(control)) return false;
  const attached = record(control.identity);
  if (!IDENTITY_FIELDS.every(key => attached[key] === identity[key])) return false;
  const commands = (control.commands as unknown[]).map(record);
  const settled = commands.filter((_, index) => !isTrailingRecoveryProbeDrainCommand(commands, index));
  return unsettledControllerCommands(settled).length === 0
    && settled.some(command => command.type === "run.attach" && command.status === "completed")
    && control.ackedSourceSeq === (control.committedEvents as unknown[]).length;
}

export function isSettledPluginRunnerControlState(control: Record<string, unknown>, identity: Record<string, unknown>): boolean {
  return isSettledRemoteWarmControlState(control, identity) || isStoppedBeforeFirstTurn(control, identity);
}

export function pendingPluginRunnerSuspend(control: Record<string, unknown>, identity: Record<string, unknown>): PendingSuspend | null {
  if (!Array.isArray(control.commands) || control.warmTransition != null || control.stagedRunAttachment != null) return null;
  const allCommands = control.commands.map(record);
  const trailingProbeSet = new Set(
    allCommands.filter((_, index) => isTrailingRecoveryProbeDrainCommand(allCommands, index)),
  );
  const commands = allCommands.filter((command) => !trailingProbeSet.has(command));
  const pending = unsettledControllerCommands(commands);
  const suspend = pending[0];
  if (pending.length !== 1 || !suspend || suspend.type !== "runner.suspend"
    || (suspend.status !== "pending" && !isIndeterminateControllerCommand(suspend))
    || (suspend.status === "pending" && suspend.result != null)
    || typeof suspend.commandId !== "string" || !suspend.commandId
    || !Number.isSafeInteger(suspend.controllerSeq) || Number(suspend.controllerSeq) <= 0) return null;
  const ids = new Set<string>(), sequences = new Set<number>();
  for (const command of allCommands) {
    if (typeof command.commandId !== "string" || !command.commandId || ids.has(command.commandId)
      || !Number.isSafeInteger(command.controllerSeq) || Number(command.controllerSeq) <= 0
      || sequences.has(Number(command.controllerSeq))) return null;
    if (!trailingProbeSet.has(command) && Number(command.controllerSeq) > Number(suspend.controllerSeq)) return null;
    if (trailingProbeSet.has(command) && Number(command.controllerSeq) <= Number(suspend.controllerSeq)) return null;
    ids.add(command.commandId);
    sequences.add(Number(command.controllerSeq));
  }
  return isSettledPluginRunnerControlState({ ...control, commands: allCommands.filter(command => command !== suspend) }, identity)
    ? suspend as PendingSuspend : null;
}

export type PluginRunnerCheckpointSettlement = "settled" | "identity_mismatch" | "not_settled";

/**
 * Classifies whether a remote plugin Runner checkpoint settles the controller
 * journal under `identity`, separating foreign/invalid Runner state identity
 * (`identity_mismatch`) from unsettled Runner or journal state (`not_settled`).
 */
export function inspectPluginRunnerCheckpointSettlement(control: Record<string, unknown>,
  identity: Record<string, unknown>, runnerState: Record<string, unknown>): PluginRunnerCheckpointSettlement {
  if (!completeIdentity(identity)) return "not_settled";
  const inspection = inspectReconcilableSuspendReceiptState({ runnerState, controlPlaneState: control,
    expectedIdentity: identity, allowTrailingRecoveryProbes: true });
  if (!inspection.ok) return inspection.reason === "identity_mismatch" ? "identity_mismatch" : "not_settled";
  if (inspection.kind === "fence"
    && !inspection.trailingCommands.every((command) => isUnsettledRecoveryProbeDrainCommand(record(command)))) {
    return "not_settled";
  }
  if (isSettledPluginRunnerControlState(control, identity)) return "settled";
  const suspend = pendingPluginRunnerSuspend(control, identity);
  if (!suspend || runnerState.lastControllerCommandSeq !== suspend.controllerSeq) return "not_settled";
  const processed = record(runnerState.processedCommands);
  const receipt = record(processed[suspend.commandId]);
  if (receipt.commandId !== suspend.commandId || receipt.controllerSeq !== suspend.controllerSeq
    || receipt.commandType !== "runner.suspend" || receipt.status !== "completed") return "not_settled";
  return Object.entries(processed).every(([commandId, value]) => {
    const command = record(value);
    return Number.isSafeInteger(command.controllerSeq) && Number(command.controllerSeq) <= suspend.controllerSeq
      && (command.controllerSeq !== suspend.controllerSeq || commandId === suspend.commandId);
  }) ? "settled" : "not_settled";
}
