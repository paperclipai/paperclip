import { and, eq } from "drizzle-orm";
import { agents, companies, environmentLeases, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { parseNativeExecutionInput, type NativeExecutionInput, type PersistedNativeSession, type DurableRecoveryIdentity } from "../../vendor/paperclip-runner/index.js";
import { currentNativeControllerIdentity, evaluateNativeControllerTakeover, recordLegacyHostFallbackProof } from "./native-restart-recovery.js";
import { NativeControllerRecoveryWaitingError, readNativeControllerRecovery } from "./native-controller-recovery.js";
import { NativePredecessorRetirementUnprovenError } from "./predecessor-retirement.js";
import { readyPortableTaskSource } from "../plugin-task-ownership.js";
import { PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS } from "@paperclipai/adapter-utils";
import { currentControllerBootId } from "../controller-process-identity.js";
import { currentProcessProbe, proveOwnerGone } from "../owner-proof.js";

export const WARM_OWNER_RECHECK_MS = 5_000;
const WARM_OWNER_CLOSE_MARGIN_MS = 2 * 60_000;

export async function liveWarmSessionOwnerRetryAt(input: {
  owner: Pick<typeof nativeRunFinalizations.$inferSelect, "controllerBootId" | "controllerPid" | "controllerHostHash"
    | "controllerProcessStartedAt" | "updatedAt">;
  finishedAt: Date | null;
  idleTimeoutMs: number | null;
  now?: Date;
}): Promise<Date | null> {
  const { owner } = input;
  const now = input.now ?? new Date();
  if (!owner.controllerBootId || owner.controllerBootId === currentControllerBootId()) return null;
  const releasedAt = (input.finishedAt ?? owner.updatedAt).getTime();
  const closesBy = releasedAt + (input.idleTimeoutMs ?? PAPERCLIP_RUNNER_IDLE_TIMEOUT_MAX_MS) + WARM_OWNER_CLOSE_MARGIN_MS;
  if (closesBy <= now.getTime()) return null;
  const proof = await proveOwnerGone({
    kind: "local", scope: "native_warm_session", generation: null, host: null,
    processSpace: owner.controllerHostHash, processSpaceUnrecorded: owner.controllerHostHash == null,
    bootId: owner.controllerBootId, pid: owner.controllerPid,
    processStartedAt: owner.controllerProcessStartedAt?.toISOString() ?? null,
    touchedAt: owner.updatedAt.toISOString(),
  }, { ...currentProcessProbe(), readOnly: true });
  if (proof.verdict !== "alive") return null;
  return new Date(Math.min(now.getTime() + WARM_OWNER_RECHECK_MS, closesBy));
}

export async function waitForLiveWarmSessionOwner(input: {
  db: Db;
  execution: NativeExecutionInput;
  priorRunId: string;
  checkpointedAt: () => Promise<Date | null>;
}): Promise<void> {
  const { binding } = input.execution;
  const [owner] = await input.db.select().from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.runId, input.priorRunId), eq(nativeRunFinalizations.companyId, binding.companyId))).limit(1);
  if (!owner) return;
  const [prior] = await input.db.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, input.priorRunId), eq(heartbeatRuns.companyId, binding.companyId),
    eq(heartbeatRuns.agentId, binding.agentId))).limit(1);
  const finishedAt = prior?.finishedAt ?? null;
  const retryAt = await liveWarmSessionOwnerRetryAt({ owner, finishedAt,
    idleTimeoutMs: input.execution.session.lifecyclePolicy.idleTimeoutMs ?? null });
  if (!retryAt || !owner.controllerBootId) return;
  const checkpointedAt = await input.checkpointedAt();
  if (checkpointedAt && finishedAt && checkpointedAt >= finishedAt) return;
  throw new NativeControllerRecoveryWaitingError(retryAt, { runId: input.priorRunId, controllerBootId: owner.controllerBootId });
}

export type RemoteWarmSessionRecovery = {
  identity: Record<string, string>;
  checkpoint: PersistedNativeSession;
  previousExecution: NativeExecutionInput;
  reuseProcess: boolean;
  releasedSource?: DurableRecoveryIdentity;
  releasedSourceRunner?: { version: string; digest: string };
  portableSourceTaskId?: string;
  remote: { providerLeaseId: string; remoteCwd: string };
  revalidate: (leaseOwner: string) => Promise<void>;
};

/** Protocol events that mean work started and may still be live or waiting. */
const POST_TERMINAL_LIVE_WORK = new Set(["turn.started", "turn.accepted", "run.attached", "tool.execution.started",
  "semantic_tool.input", "runtime_request.created"]);

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function postTerminalEvents(control: Record<string, unknown>): unknown[] {
  const events = Array.isArray(control.committedEvents) ? control.committedEvents : [];
  const terminalIndex = events.findLastIndex(event => record(event).eventType === "run.terminal");
  return terminalIndex < 0 ? [] : events.slice(terminalIndex + 1);
}

/** A session is settled when its commands finished and nothing is live or waiting.
 * Events after the terminal describe the past, so refusing cannot undo them: they
 * are reported instead. Every event must still authenticate as this session's. */
const RUNNER_LIFECYCLE_COMMAND_TYPES = new Set(["runner.suspend", "runner.drain", "runner.shutdown"]);

export function isIndeterminateControllerCommand(command: Record<string, unknown>): boolean {
  return command.status === "indeterminate" ||
    (command.status === "failed" && (record(command.result).code === "execution_indeterminate" ||
      record(record(command.result).result).code === "execution_indeterminate"));
}

function isDefinitivelyFailedRecoveryProbeDrainCommand(command: Record<string, unknown>): boolean {
  if (command.status !== "failed" || isIndeterminateControllerCommand(command)) return false;
  if (command.result === null || typeof command.result !== "object" || Array.isArray(command.result)) return false;
  const outer = record(command.result);
  if (outer.status !== undefined && outer.status !== "failed") return false;
  if (outer.commandId !== undefined && outer.commandId !== command.commandId) return false;
  if (outer.commandType !== undefined && outer.commandType !== "runner.drain") return false;
  if (outer.controllerSeq !== undefined && outer.controllerSeq !== command.controllerSeq) return false;
  const inner = record(outer.result);
  const code = typeof inner.code === "string"
    ? inner.code
    : typeof outer.code === "string"
      ? outer.code
      : null;
  return code !== null && code.trim().length > 0 && code !== "execution_indeterminate";
}

/** True for an unexecuted or definitively failed recovery barrier (`command_resume_probe_*` `runner.drain` with empty payload). */
export function isUnsettledRecoveryProbeDrainCommand(command: Record<string, unknown>): boolean {
  const payloadInvalid =
    command.payload !== undefined &&
    (command.payload === null ||
      typeof command.payload !== "object" ||
      Array.isArray(command.payload) ||
      Object.keys(command.payload).length !== 0);
  if (
    command.type !== "runner.drain" ||
    typeof command.commandId !== "string" ||
    !command.commandId.startsWith("command_resume_probe_") ||
    payloadInvalid
  ) {
    return false;
  }
  return (command.status === "pending" && command.result == null) ||
    isDefinitivelyFailedRecoveryProbeDrainCommand(command);
}

/** True when `commands[index]` and every subsequent command are unexecuted or definitively failed recovery-probe drains. */
export function isTrailingRecoveryProbeDrainCommand(
  commands: readonly Record<string, unknown>[],
  index: number,
): boolean {
  const command = commands[index];
  if (!command || !isUnsettledRecoveryProbeDrainCommand(command)) return false;
  if (!commands.slice(index + 1).every(isUnsettledRecoveryProbeDrainCommand)) return false;
  if (!Number.isSafeInteger(command.controllerSeq)) return true;
  const seq = Number(command.controllerSeq);
  return commands.every(
    (other) =>
      !Number.isSafeInteger(other.controllerSeq) ||
      Number(other.controllerSeq) <= seq ||
      isUnsettledRecoveryProbeDrainCommand(other),
  );
}

export function unsettledControllerCommands(commands: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const lastCompletedTurnStart = Math.max(-1, ...commands
    .filter(command => command.type === "turn.start" && command.status === "completed")
    .map(command => Number(command.controllerSeq)));
  return commands.filter(command => {
    if (command.status === "completed") return false;
    if (isIndeterminateControllerCommand(command)) {
      return !(command.type === "turn.start" && Number(command.controllerSeq) < lastCompletedTurnStart);
    }
    return !((command.status === "failed" || command.status === "rejected") &&
      !RUNNER_LIFECYCLE_COMMAND_TYPES.has(String(command.type)));
  });
}

export function isSettledRemoteWarmControlState(control: Record<string, unknown>, identity: Record<string, unknown>): boolean {
  const commands = control.commands;
  const events = control.committedEvents;
  if (!Array.isArray(commands) || !Array.isArray(events)
    || Object.entries(identity).some(([key, value]) => record(control.identity)[key] !== value)) return false;
  const commandRecords = commands.map(record);
  const trailingProbeSet = new Set(
    commandRecords.filter((_, index) => isTrailingRecoveryProbeDrainCommand(commandRecords, index)),
  );
  const remainingUnsettled = unsettledControllerCommands(commandRecords).filter(
    (command) => !trailingProbeSet.has(command),
  );
  if (remainingUnsettled.length > 0) return false;
  const terminalIndex = events.findLastIndex(event => record(event).eventType === "run.terminal");
  if (terminalIndex < 0) return false;
  const matchesSession = (event: unknown) => {
    const envelope = record(record(event).envelope);
    return envelope.runId === identity.runId && envelope.normalizedSessionId === identity.normalizedSessionId;
  };
  if (!matchesSession(events[terminalIndex])) return false;
  return events.slice(terminalIndex + 1).every(event => {
    const envelope = record(record(event).envelope);
    const notification = record(envelope.payload);
    const payload = record(notification.payload);
    const eventType = record(event).eventType;
    // An active goal keeps a run going, and its next turn can start at any moment.
    const live = (typeof eventType === "string" && POST_TERMINAL_LIVE_WORK.has(eventType)) ||
      ((eventType === "session.goal.snapshot" || eventType === "session.goal.updated") &&
        (payload.workingNow !== false || record(payload.goal).status === "active"));
    return !live && matchesSession(event) &&
      Object.entries(identity).every(([key, value]) => envelope[key] === value) &&
      (notification.schema === "paperclip.prp.event.v1" || notification.schema === "paperclip.prp.event.v2") &&
      notification.eventType === eventType &&
      notification.sourceInstanceId === identity.runnerInstanceId && notification.sourceKind === "runner" &&
      notification.runId === identity.runId && notification.normalizedSessionId === identity.normalizedSessionId;
  });
}

/** Event types recorded after the prior run's terminal, for the next run's log. */
export function summarizePostTerminalEvents(control: Record<string, unknown>): string | null {
  const counts = new Map<string, number>();
  for (const event of postTerminalEvents(control)) {
    const type = String(record(event).eventType);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return counts.size === 0 ? null : [...counts].map(([type, count]) => `${type} x${count}`).join(", ");
}

/** A failed attachment suspends the Runner under the attaching run while the journal
 * still names its predecessor. A same-run retry cannot prove either owner, so report
 * the failure that caused this state rather than the resulting identity mismatch. */
export function describeOwnFailedAttachment(recoveryHistory: unknown): string {
  const history = Array.isArray(recoveryHistory) ? recoveryHistory : [];
  const cause = record(history.at(-1)).stderrTail;
  return `runner_state_identity_mismatch: prior_attach_failed: ${typeof cause === "string" && cause ? cause : "unknown"}`;
}

/** Explains a failed attachment to whoever diagnoses it. The stored failure is
 * already redacted and bounded; other failures produce no explanation. */
export function describeFailedAttachment(failureMessage: unknown): string | null {
  if (typeof failureMessage !== "string" || !/\brun\.attach (failed|requires)\b/.test(failureMessage)) return null;
  const encoded = /"message":("(?:[^"\\]|\\.)*")/.exec(failureMessage)?.[1];
  let cause = failureMessage;
  try { if (encoded) cause = JSON.parse(encoded) as string; } catch { /* Keep the whole failure. */ }
  return `This run could not attach to its provider session: ${cause}. A later run may start a new provider thread.`;
}

type WarmRecoveryRefusal = "identity_incomplete" | "target_not_resumed_sandbox" | "owner_unsettled" | "execution_mismatch"
  | "checkpoint_unsettled" | "journal_unsettled" | "controller_not_stopped" | "prior_lease_mismatch"
  | "current_run_not_admitted" | "current_owner_changed" | "owner_changed" | "current_lease_changed";

export async function inspectRemoteWarmSessionRecovery(input: {
  db: Db;
  execution: NativeExecutionInput;
  target: Extract<AdapterExecutionTarget, { kind: "remote" }>;
  identity: Record<string, unknown>;
  readControlState: () => Record<string, unknown>;
  matchesExecution: (previous: NativeExecutionInput, previousProfile?: Record<string, unknown>) => boolean;
  loadCheckpoint: (previous: NativeExecutionInput, previousProfile?: Record<string, unknown>) => PersistedNativeSession | null;
  canReuseProcess: (previous: NativeExecutionInput, previousProfile?: Record<string, unknown>) => boolean;
  portableSourceTaskId?: string;
}): Promise<RemoteWarmSessionRecovery | null> {
  const { binding } = input.execution;
  const { target } = input;
  let settledPredecessor: { runId: string; providerLeaseId: string } | null = null;
  const deny = (reason: WarmRecoveryRefusal): never => {
    const refusal = new Error(`runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate; warm_recovery_refused=${reason}`);
    if (settledPredecessor) {
      throw new NativePredecessorRetirementUnprovenError(settledPredecessor.runId, settledPredecessor.providerLeaseId, refusal);
    }
    throw refusal;
  };
  const refuseCurrentRun = (reason: WarmRecoveryRefusal): never => {
    throw new Error(`runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate; warm_recovery_refused=${reason}`);
  };
  const identity: Record<string, string> = {};
  for (const key of ["runId", "normalizedSessionId", "runnerInstanceId", "environmentLeaseId", "turnId", "itemId"]) {
    const value = input.identity[key];
    if (typeof value !== "string" || !value) return deny("identity_incomplete");
    identity[key] = value;
  }
  // A Runner lives in the sandbox it started in. A created or replacement
  // sandbox (for example after a restart or deploy replaced the controller)
  // holds no Runner to adopt, so live adoption steps aside. Ordinary admission
  // then retires the finished owner or keeps it held with a named reason.
  if (!input.portableSourceTaskId && target.transport === "sandbox" && ["created", "replacement"].includes(target.sandboxLeaseAcquisition?.outcome ?? "")) {
    return null;
  }
  if (target.transport !== "sandbox" || !target.leaseId || !target.environmentId ||
      !target.providerKey || !target.sandboxLeaseAcquisition ||
      (!input.portableSourceTaskId && target.sandboxLeaseAcquisition.outcome !== "resumed") ||
      identity.runId === binding.runId) return deny("target_not_resumed_sandbox");
  const providerLeaseId = target.sandboxLeaseAcquisition.providerLeaseId;
  const sourceProviderLeaseId = input.portableSourceTaskId ?? providerLeaseId;
  const [prior] = await input.db.select({ run: heartbeatRuns, owner: nativeRunFinalizations })
    .from(heartbeatRuns).innerJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, heartbeatRuns.id))
    .where(and(eq(heartbeatRuns.id, identity.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.nativeIssueId, binding.issueId)));
  if (!prior || prior.run.status !== "succeeded" || !prior.owner.resultId || !prior.owner.controllerPid ||
      !prior.owner.controllerProcessStartedAt || !prior.owner.controllerBootId) return deny("owner_unsettled");
  const previousProfile = prior.run.runnerProfileJson ?? undefined;
  const previous = parseNativeExecutionInput(previousProfile?.nativeExecutionInput);
  if (previous.binding.runId !== identity.runId || !input.matchesExecution(previous, previousProfile)) return deny("execution_mismatch");
  if (prior.owner.leaseOwner && prior.owner.leaseExpiresAt && prior.owner.leaseExpiresAt > new Date()) {
    throw new NativeControllerRecoveryWaitingError(prior.owner.leaseExpiresAt);
  }
  if (prior.owner.phase !== "committed" || prior.owner.leaseOwner) return deny("owner_unsettled");
  const liveOwnerRetryAt = await liveWarmSessionOwnerRetryAt({ owner: prior.owner, finishedAt: prior.run.finishedAt,
    idleTimeoutMs: previous.session?.lifecyclePolicy?.idleTimeoutMs ?? null });
  if (liveOwnerRetryAt) {
    throw new NativeControllerRecoveryWaitingError(liveOwnerRetryAt, { runId: identity.runId, controllerBootId: prior.owner.controllerBootId });
  }
  if (sourceProviderLeaseId === providerLeaseId) settledPredecessor = { runId: identity.runId, providerLeaseId };
  const checkpoint = input.loadCheckpoint(previous, previousProfile);
  if (!checkpoint || checkpoint.identity.runId !== identity.runId ||
      checkpoint.identity.companyId !== binding.companyId || checkpoint.identity.issueId !== binding.issueId ||
      checkpoint.identity.agentId !== binding.agentId || checkpoint.identity.sessionId !== identity.normalizedSessionId ||
      checkpoint.driverKind !== previous.session.driverKind || !checkpoint.providerSessionId ||
      checkpoint.activeTurnId !== null || checkpoint.pendingRuntimeRequests?.length !== 0) return deny("checkpoint_unsettled");
  const control = input.readControlState();
  if (!isSettledRemoteWarmControlState(control, identity)) return deny("journal_unsettled");
  const assertPriorStopped = async () => {
    const persistedRecovery = readNativeControllerRecovery(prior.run.runnerProfileJson?.nativeControllerRecovery,
      prior.run.runnerProfileJson?.sessionCheckpoint);
    // A PID in another webserver container cannot prove life or death. New
    // durable controllers are fenced by the database lease and current turn.
    const stopped = await evaluateNativeControllerTakeover({ owner: prior.owner, now: new Date(), requireStoppedController: true,
      remoteLeaseFenced: persistedRecovery !== null });
    if (!stopped.allowed) return deny("controller_not_stopped");
    await recordLegacyHostFallbackProof(input.db, prior.run, stopped, "remote_warm_session_recovery");
  };
  await assertPriorStopped();
  const priorLeases = await input.db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, binding.companyId), eq(environmentLeases.heartbeatRunId, identity.runId),
    eq(environmentLeases.issueId, binding.issueId), eq(environmentLeases.environmentId, target.environmentId),
    eq(environmentLeases.provider, target.providerKey), eq(environmentLeases.providerLeaseId, sourceProviderLeaseId),
  ));
  if (priorLeases.length !== 1 || priorLeases[0].metadata?.remoteCwd !== target.remoteCwd ||
      !["released", "expired", "active", ...(input.portableSourceTaskId ? ["retained"] : [])].includes(priorLeases[0].status)) {
    return deny("prior_lease_mismatch");
  }
  return {
    identity, checkpoint, previousExecution: previous, reuseProcess: input.canReuseProcess(previous, previousProfile),
    portableSourceTaskId: input.portableSourceTaskId,
    remote: { providerLeaseId, remoteCwd: target.remoteCwd },
    revalidate: async leaseOwner => {
      await assertPriorStopped();
      if (input.portableSourceTaskId &&
          (await readyPortableTaskSource(input.db, binding.companyId, target.leaseId!, identity))?.taskId !== input.portableSourceTaskId) {
        return deny("prior_lease_mismatch");
      }
      const controller = await currentNativeControllerIdentity();
      const [current] = await input.db.select({ run: heartbeatRuns, owner: nativeRunFinalizations, issue: issues, agent: agents, company: companies })
        .from(heartbeatRuns).innerJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, heartbeatRuns.id))
        .innerJoin(issues, eq(issues.id, heartbeatRuns.nativeIssueId))
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
        .where(and(eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
          eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.nativeIssueId, binding.issueId)));
      const [lease] = await input.db.select().from(environmentLeases).where(and(
        eq(environmentLeases.id, target.leaseId!), eq(environmentLeases.companyId, binding.companyId),
        eq(environmentLeases.heartbeatRunId, binding.runId), eq(environmentLeases.issueId, binding.issueId),
      ));
      const [priorOwner] = await input.db.select().from(nativeRunFinalizations).where(and(
        eq(nativeRunFinalizations.runId, identity.runId), eq(nativeRunFinalizations.companyId, binding.companyId),
        eq(nativeRunFinalizations.issueId, binding.issueId),
      ));
      if (!current || current.run.status !== "running" || current.run.resultJson?.nativeCancellation ||
          current.company.status !== "active" || current.agent.lifecycleState !== "ready" ||
          ["paused", "terminated", "pending_approval"].includes(current.agent.status) ||
          current.issue.executionRunId !== binding.runId || current.issue.assigneeAgentId !== binding.agentId) return refuseCurrentRun("current_run_not_admitted");
      if (current.owner.leaseOwner !== leaseOwner || !current.owner.leaseExpiresAt ||
          current.owner.leaseExpiresAt <= new Date() || current.owner.resultId ||
          current.owner.controllerBootId !== controller.bootId || current.owner.controllerPid !== controller.pid) {
        return refuseCurrentRun("current_owner_changed");
      }
      if (!priorOwner || priorOwner.leaseOwner || priorOwner.phase !== "committed" ||
          priorOwner.resultId !== prior.owner.resultId || priorOwner.controllerBootId !== prior.owner.controllerBootId) {
        return deny("owner_changed");
      }
      if (!lease || lease.status !== "active" ||
          lease.environmentId !== target.environmentId || lease.provider !== target.providerKey ||
          lease.providerLeaseId !== providerLeaseId || lease.metadata?.remoteCwd !== target.remoteCwd) return deny("current_lease_changed");
    },
  };
}
