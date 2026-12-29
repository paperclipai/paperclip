import type { Db } from "@paperclipai/db";
import { RUNNERD_CONTROL_PLANE_STATE_SCHEMAS } from "./native-bootstrap-proof.js";
import { loadNativeRunnerCheckpoint } from "./native-runner-checkpoint.js";

type Binding = { companyId: string; issueId: string; runId: string };
type JournalEntry = { commandId: string; controllerSeq: number };

const IDENTITY_FIELDS = ["runId", "runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "turnId", "itemId"] as const;
const CLOSE_COMMAND_ID = /^command_close_(drain|suspend)_[0-9a-f]{32}$/;
export const CONTROLLER_JOURNAL_BEHIND_RUNNER = "native_controller_recovery_missing_evidence:controller_journal_behind_runner";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseFullControlState(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const state = record(JSON.parse(text));
    return RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(state.schema)) && Array.isArray(state.commands) ? state : null;
  } catch {
    return null;
  }
}

function journal(state: Record<string, unknown>): JournalEntry[] {
  return (state.commands as unknown[]).map(record).map(command => ({
    commandId: String(command.commandId), controllerSeq: Number(command.controllerSeq),
  }));
}

function highestSeq(entries: readonly JournalEntry[]): number {
  return entries.reduce((highest, entry) => Math.max(highest, entry.controllerSeq), 0);
}

function sameIdentity(left: unknown, right: unknown): boolean {
  const a = record(left), b = record(right);
  return IDENTITY_FIELDS.every(field => typeof a[field] === "string" && a[field] === b[field]);
}

function compactedThrough(state: Record<string, unknown>): number {
  const value = state.compactedThroughControllerSeq;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function controllerJournalExtends(
  saved: readonly JournalEntry[],
  projected: readonly JournalEntry[],
  savedCompactedThrough = 0,
  projectedCompactedThrough = 0,
): boolean {
  if (savedCompactedThrough < projectedCompactedThrough) return false;
  const savedHighest = highestSeq(saved);
  const projectedHighest = highestSeq(projected);
  if (savedHighest < projectedHighest) return false;
  const savedBySeq = new Map(saved.map(entry => [entry.controllerSeq, entry.commandId]));
  const projectedBySeq = new Map(projected.map(entry => [entry.controllerSeq, entry.commandId]));
  if (savedBySeq.size !== saved.length || projectedBySeq.size !== projected.length) return false;
  for (const entry of projected) {
    const savedId = savedBySeq.get(entry.controllerSeq);
    if (savedId !== undefined) {
      if (savedId !== entry.commandId) return false;
    } else if (entry.controllerSeq > savedCompactedThrough) {
      return false;
    }
  }
  for (const entry of saved) {
    if (entry.controllerSeq <= projectedHighest && entry.controllerSeq > projectedCompactedThrough) {
      if (projectedBySeq.get(entry.controllerSeq) !== entry.commandId) return false;
    }
  }
  return true;
}

async function readCanonicalControlState(db: Db, binding: Binding, normalizedSessionId: string) {
  const checkpoint = await loadNativeRunnerCheckpoint(db, binding);
  if (!checkpoint || checkpoint.recoveryEvidence.normalizedSessionId !== normalizedSessionId) return null;
  try {
    const header = record(JSON.parse(checkpoint.records.get("header") ?? "null"));
    const headerState = record(header.state);
    const commands = [...checkpoint.records].filter(([part]) => /^command:\d+$/.test(part))
      .map(([, contents]) => record(JSON.parse(contents)))
      .sort((left, right) => Number(left.controllerSeq) - Number(right.controllerSeq));
    return {
      checkpoint,
      state: {
        identity: headerState.identity,
        ...(headerState.compactedThroughControllerSeq !== undefined
          ? { compactedThroughControllerSeq: headerState.compactedThroughControllerSeq }
          : {}),
        commands,
      } as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

export type ControllerProjectionInput = {
  db: Db;
  binding: Binding;
  normalizedSessionId: string;
  root: string;
  readControlState: () => string | null;
  restoreExternalMarker?: boolean;
};

function parseExternalControlState(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const state = record(JSON.parse(text));
    return state.schema === "paperclip.runner.external-control-plane-state.v1" ? state : null;
  } catch {
    return null;
  }
}

export async function refreshRetiredWarmOwnerProjection(input: ControllerProjectionInput): Promise<"refreshed" | "unchanged"> {
  const projectedText = input.readControlState();
  const projected = parseFullControlState(projectedText);
  if (!projected) {
    if (!input.restoreExternalMarker) return "unchanged";
    const external = parseExternalControlState(projectedText);
    if (!external || record(external.identity).runId !== input.binding.runId) return "unchanged";
    const canonical = await readCanonicalControlState(input.db, input.binding, input.normalizedSessionId);
    if (!canonical) return "unchanged";
    if (!sameIdentity(canonical.state.identity, external.identity)) {
      throw new Error("native_runner_checkpoint_projection_held:retired_owner_journal_diverged");
    }
    if (input.readControlState() !== projectedText) throw new Error("native_runner_checkpoint_projection_held:journal_changed");
    canonical.checkpoint.restoreSessionDirectory(input.root);
    return "refreshed";
  }
  if (record(projected.identity).runId !== input.binding.runId) return "unchanged";
  const canonical = await readCanonicalControlState(input.db, input.binding, input.normalizedSessionId);
  if (!canonical) return "unchanged";
  const canonicalJournal = journal(canonical.state);
  const projectedJournal = journal(projected);
  const canonicalCompacted = compactedThrough(canonical.state);
  const projectedCompacted = compactedThrough(projected);
  if (!sameIdentity(canonical.state.identity, projected.identity)
    || !controllerJournalExtends(canonicalJournal, projectedJournal, canonicalCompacted, projectedCompacted)) {
    throw new Error("native_runner_checkpoint_projection_held:retired_owner_journal_diverged");
  }
  if (highestSeq(canonicalJournal) === highestSeq(projectedJournal)
    && canonicalCompacted === projectedCompacted
    && canonicalJournal.length === projectedJournal.length) return "unchanged";
  if (input.readControlState() !== projectedText) throw new Error("native_runner_checkpoint_projection_held:journal_changed");
  canonical.checkpoint.restoreSessionDirectory(input.root);
  return "refreshed";
}

function settledCloseAhead(runnerState: Record<string, unknown>, journalSeq: number, runnerSeq: number): JournalEntry[] | null {
  const processed = Object.values(record(runnerState.processedCommands)).map(record);
  const last = processed.find(command => command.controllerSeq === runnerSeq);
  if (last?.commandType !== "runner.suspend" || last.status !== "completed") return null;
  const missing = processed.filter(command => Number(command.controllerSeq) > journalSeq)
    .sort((left, right) => Number(left.controllerSeq) - Number(right.controllerSeq));
  const provable = missing.length === runnerSeq - journalSeq && missing.every((command, index) =>
    command.controllerSeq === journalSeq + index + 1 && command.status === "completed"
    && (command.commandType === "runner.drain" || command.commandType === "runner.suspend")
    && CLOSE_COMMAND_ID.test(String(command.commandId)));
  if (!provable) throw new Error(CONTROLLER_JOURNAL_BEHIND_RUNNER);
  return missing.map(command => ({ commandId: String(command.commandId), controllerSeq: Number(command.controllerSeq) }));
}

export async function reconcileControllerJournalWithRunner(input: ControllerProjectionInput & {
  runnerState: Record<string, unknown>;
}): Promise<"reconciled" | "unchanged"> {
  const projectedText = input.readControlState();
  const projected = parseFullControlState(projectedText);
  if (!projected || !sameIdentity(projected.identity, input.runnerState)) return "unchanged";
  const projectedJournal = journal(projected);
  const journalSeq = highestSeq(projectedJournal);
  const runnerSeq = Number(input.runnerState.lastControllerCommandSeq);
  if (!Number.isSafeInteger(runnerSeq) || runnerSeq <= journalSeq) return "unchanged";
  const missing = settledCloseAhead(input.runnerState, journalSeq, runnerSeq);
  if (!missing) return "unchanged";
  const canonical = await readCanonicalControlState(input.db, input.binding, input.normalizedSessionId);
  if (!canonical || !sameIdentity(canonical.state.identity, projected.identity)
    || !controllerJournalExtends(
      journal(canonical.state),
      [...projectedJournal, ...missing],
      compactedThrough(canonical.state),
      compactedThrough(projected),
    )
    || highestSeq(journal(canonical.state)) !== runnerSeq) {
    throw new Error(CONTROLLER_JOURNAL_BEHIND_RUNNER);
  }
  if (input.readControlState() !== projectedText) throw new Error("native_runner_checkpoint_projection_held:journal_changed");
  canonical.checkpoint.restoreSessionDirectory(input.root);
  return "reconciled";
}
