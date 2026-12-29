/**
 * Pure proofs over durable runner state that a bootstrap never reached
 * provider work. Restart recovery and the executor share them, so the claim
 * and the executor's own check accept exactly the same shapes.
 */

export const RUNNERD_CONTROL_PLANE_STATE_SCHEMAS: ReadonlySet<string> = new Set([
  "paperclip.runner.durable.control-plane-state.v1",
  "paperclip.runner.durable.control-plane-state.v2",
]);

const RUNNERD_BOOTSTRAP_COMMAND_TYPES = new Set(["run.prepare", "session.open"]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Whether this attempt launches its own fresh Runner bootstrap, so that its
 * unclaimed controller checkpoint can prove a startup failure retryable. A
 * `bootstrap_incomplete` restart does: it stops and quarantines the unfinished
 * bootstrap, then launches a new one on the same run. Other recoveries continue
 * an existing Runner or provider session.
 */
export function attemptLaunchesFreshBootstrap(restartRecovery: { kind: string } | null | undefined): boolean {
  return !restartRecovery || restartRecovery.kind === "bootstrap_incomplete";
}

/** The runner never connected, so every bootstrap command is still undelivered. */
export function runnerdStateIsUnconnectedBootstrap(state: Record<string, unknown>): boolean {
  if (state.compactedThroughControllerSeq != null) return false;
  const commands = Array.isArray(state.commands) ? state.commands.map(record) : [];
  const committedEvents = Array.isArray(state.committedEvents) ? state.committedEvents : [];
  return RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(state.schema)) &&
    state.connectionCount === 0 && committedEvents.length === 0 &&
    commands.every(command => command.status === "pending" &&
      RUNNERD_BOOTSTRAP_COMMAND_TYPES.has(String(command.type)));
}

const SHARED_PRE_TURN_EVENT_TYPES = [
  "session.starting",
  "session.started",
  "session.capabilities.updated",
  "session.goal.snapshot",
  "harness.starting",
  "harness.ready",
  "harness.diagnostic",
  "runner.connected",
  "runner.disconnected",
  "runner.reconnected",
  "runner.diagnostic",
  "runner.backpressure",
  "runner.drain",
  "runner.draining",
  "runner.suspending",
  "runner.suspended",
  "runner.shutdown",
  "runner.stopped",
  "auth.credentials.updated",
  "provider.notice.recorded",
] as const;

/** Events a runner commits while opening a provider session, before any turn. */
const SESSION_OPEN_EVENT_TYPES = new Set<string>([
  ...SHARED_PRE_TURN_EVENT_TYPES,
  "session.resumed",
  "session.updated",
]);

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function noticePayloadBelongsToTurn(payload: Record<string, unknown>): boolean {
  return payload.scope === "turn"
    || nonEmptyString(payload.providerTurnId)
    || nonEmptyString(payload.turnId)
    || nonEmptyString(record(payload.provenance).turnId);
}

function preTurnEventIsSafe(event: Record<string, unknown>, allowedTypes: ReadonlySet<string>): boolean {
  const eventType = prpEventType(event);
  if (!allowedTypes.has(eventType)) return false;
  if (eventType === "provider.notice.recorded") {
    const inner = record(record(record(event.envelope).payload).payload);
    const direct = record(event.payload);
    if (noticePayloadBelongsToTurn(inner) || noticePayloadBelongsToTurn(direct)) {
      return false;
    }
  }
  return true;
}

const UNCONNECTED_AUTHORITY_CHECK_REFUSALS = [
  "compacted", "schema", "connection_count_invalid", "warm_transition", "adopted", "journal_shape",
  "turn_command", "acked_seq_invalid", "event_not_pre_turn",
  "connected", "acked_events", "committed_events", "leases", "ticket_used",
] as const;

export type UnconnectedAuthorityRefusal =
  | typeof UNCONNECTED_AUTHORITY_CHECK_REFUSALS[number]
  | `identity_mismatch:${typeof UNCONNECTED_AUTHORITY_IDENTITY_FIELDS[number]}`;

function controlPlanePreTurnShapeRefusal(
  state: Record<string, unknown>,
  options: {
    commandAllowed: (command: Record<string, unknown>) => boolean;
    allowedEventTypes: ReadonlySet<string>;
  },
): UnconnectedAuthorityRefusal | null {
  if (state.compactedThroughControllerSeq != null) return "compacted";
  if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(state.schema))) return "schema";
  if (typeof state.connectionCount !== "number" || !Number.isSafeInteger(state.connectionCount) ||
      state.connectionCount < 0) return "connection_count_invalid";
  if (state.warmTransition != null || state.completedWarmTransition != null ||
      state.stagedRunAttachment != null) return "warm_transition";
  if (record(state.bootstrapHistory).adopted === true) return "adopted";
  if (!Array.isArray(state.commands) || !Array.isArray(state.committedEvents)) return "journal_shape";
  const commands = state.commands.map(record);
  if (!commands.every(options.commandAllowed)) return "turn_command";
  const events = state.committedEvents.map(record);
  // Every event since the first must still be here, in order, so none is hidden.
  if (typeof state.ackedSourceSeq !== "number" || !Number.isSafeInteger(state.ackedSourceSeq) ||
      state.ackedSourceSeq < 0 || state.ackedSourceSeq > events.length) return "acked_seq_invalid";
  return events.every((event, index) => event.sourceSeq === index + 1 &&
    preTurnEventIsSafe(event, options.allowedEventTypes)) ? null : "event_not_pre_turn";
}

function controlPlaneMatchesPreTurnShape(
  state: Record<string, unknown>,
  options: {
    commandAllowed: (command: Record<string, unknown>) => boolean;
    allowedEventTypes: ReadonlySet<string>;
  },
): boolean {
  return controlPlanePreTurnShapeRefusal(state, options) === null;
}

/**
 * A remote controller record whose runner opened its provider session but was
 * never sent a turn. Only the controller issues turn commands, and it writes
 * each one to this record before sending it, so a record holding just
 * run.prepare and session.open, with every committed event a session-open
 * event and every committed event accounted for, proves no provider turn,
 * tool call or result exists. Use only where the controller record is the
 * complete authority (a remote runner after its controller's lease expired).
 */
export function runnerdStateHasNoProviderTurn(state: Record<string, unknown>): boolean {
  if (state.compactedThroughControllerSeq != null) return false;
  if (runnerdStateIsIncompleteBootstrap(state)) return true;
  return controlPlaneMatchesPreTurnShape(state, {
    commandAllowed: command => RUNNER_MAINTENANCE_COMMAND_TYPES.has(String(command.type)) ||
      (RUNNERD_BOOTSTRAP_COMMAND_TYPES.has(String(command.type)) &&
        (command.status === "pending" || command.status === "completed")) ||
      (command.type === "session.open" && command.status === "failed"),
    allowedEventTypes: SESSION_OPEN_EVENT_TYPES,
  });
}

/**
 * A provider turn can start only after session.open completes and the
 * controller issues a turn command. A root whose controller journal stops
 * before that point (run.prepare may be acknowledged, session.open never is,
 * no event was committed or acknowledged) and whose runner journal emitted no
 * event either holds no provider work, so restart recovery may quarantine it
 * and bootstrap again. Any other shape stays fail-closed.
 *
 * `runnerJournal` is `undefined` when the runner journal is not on this host
 * (never written locally, or a remote runner), `null` when it is unreadable.
 */
export function runnerdStateIsIncompleteBootstrap(
  state: Record<string, unknown>,
  runnerJournal?: Record<string, unknown> | null,
): boolean {
  if (state.compactedThroughControllerSeq != null) return false;
  if (runnerdStateIsUnconnectedBootstrap(state)) return true;
  if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(state.schema))) return false;
  if (typeof state.connectionCount !== "number" || !Number.isSafeInteger(state.connectionCount) ||
      state.connectionCount < 0) return false;
  if (!Array.isArray(state.committedEvents) || state.committedEvents.length !== 0) return false;
  if (state.ackedSourceSeq !== 0) return false;
  if (state.warmTransition != null || state.completedWarmTransition != null ||
      state.stagedRunAttachment != null) return false;
  if (record(state.bootstrapHistory).adopted === true) return false;
  if (!Array.isArray(state.commands)) return false;
  const commands = state.commands.map(record);
  if (!commands.every(command => preOpenCommandIsSafe(command.type, command.status))) return false;
  // The controller cannot see runner events that were emitted but never
  // committed. When the runner journal exists it must agree that none were.
  if (runnerJournal === undefined) return true;
  if (runnerJournal === null) return false;
  const processed = Object.values(record(runnerJournal.processedCommands)).map(record);
  return Array.isArray(runnerJournal.outbox) && runnerJournal.outbox.length === 0 &&
    runnerJournal.nextSourceSeq === 1 && runnerJournal.ackedSourceSeq === 0 &&
    processed.every(command => preOpenCommandIsSafe(command.commandType, command.status));
}

/** Runner process lifecycle commands a graceful drain sends; none reaches the provider. */
const RUNNER_LIFECYCLE_COMMAND_TYPES = new Set(["runner.drain", "runner.suspend", "runner.shutdown"]);

/**
 * Before any provider session exists: run.prepare may have completed,
 * session.open may be pending or have failed (no session was handed back),
 * and a drain may have sent runner lifecycle commands in any state.
 */
function preOpenCommandIsSafe(type: unknown, status: unknown): boolean {
  if (type === "run.prepare") return status === "pending" || status === "completed";
  if (type === "session.open") return status === "pending" || status === "failed";
  return RUNNER_LIFECYCLE_COMMAND_TYPES.has(String(type));
}

/** Commands that manage the runner process or read session state; none sends provider input. */
const RUNNER_MAINTENANCE_COMMAND_TYPES = new Set([
  "runner.drain", "runner.suspend", "runner.shutdown", "session.snapshot", "session.goal.get",
]);

/** Commands that open or rebind a runner session without issuing a provider turn. */
const PRE_TURN_COMMAND_TYPES = new Set([
  "run.prepare", "run.attach", "session.open", ...RUNNER_MAINTENANCE_COMMAND_TYPES,
]);

/** Events a runner emits while opening a fresh session or managing its own process, before any turn. */
const PRE_TURN_EVENT_TYPES = new Set<string>(SHARED_PRE_TURN_EVENT_TYPES);

const NO_TURN_COMMAND_EVENT_TYPES = new Set([
  ...SESSION_OPEN_EVENT_TYPES,
  ...PRE_TURN_EVENT_TYPES,
  "run.attached",
]);

const UNCONNECTED_AUTHORITY_IDENTITY_FIELDS = [
  "runId",
  "normalizedSessionId",
  "runnerInstanceId",
  "environmentLeaseId",
  "turnId",
  "itemId",
] as const;

export const UNCONNECTED_AUTHORITY_REFUSALS: readonly UnconnectedAuthorityRefusal[] = [
  ...UNCONNECTED_AUTHORITY_CHECK_REFUSALS,
  ...UNCONNECTED_AUTHORITY_IDENTITY_FIELDS.map(field => `identity_mismatch:${field}` as const),
];

const UNCONNECTED_AUTHORITY_TARGET_REFUSALS = [
  "plugin_task", "target_not_remote_sandbox", "replacement_lease", "provider_lease_mismatch", "remote_cwd_mismatch",
  "control_plane_root_missing", "control_plane_unreadable",
] as const;

export type UnconnectedAuthorityRelaunchRefusal =
  | UnconnectedAuthorityRefusal
  | typeof UNCONNECTED_AUTHORITY_TARGET_REFUSALS[number];

export const UNCONNECTED_AUTHORITY_RELAUNCH_REFUSALS: readonly UnconnectedAuthorityRelaunchRefusal[] = [
  ...UNCONNECTED_AUTHORITY_TARGET_REFUSALS,
  ...UNCONNECTED_AUTHORITY_REFUSALS,
];

export type UnconnectedAuthorityIdentity = {
  runId: string;
  normalizedSessionId: string;
  runnerInstanceId: string;
  environmentLeaseId: string;
  turnId: string;
  itemId: string;
};

/**
 * Complete controller journal proof that no provider turn command (`turn.start`,
 * `turn.steer`) or turn event was ever issued, including `run.attach` continuations.
 * Stays fail-closed on adopted journals and never authorizes quarantining a saved session root.
 */
export function runnerdStateHasNoTurnCommand(state: Record<string, unknown>): boolean {
  return controlPlaneMatchesPreTurnShape(state, NO_TURN_COMMAND_SHAPE);
}

const NO_TURN_COMMAND_SHAPE = {
  commandAllowed: (command: Record<string, unknown>) => PRE_TURN_COMMAND_TYPES.has(String(command.type)),
  allowedEventTypes: NO_TURN_COMMAND_EVENT_TYPES,
};

/**
 * Proves this controller authority record belongs to the exact expected run/lease/turn
 * identity and never authenticated any runner process (including a rotated `run.attach`
 * authority before `runner.launch.prepare` completes).
 */
export function runnerdStateIsUnconnectedAuthority(
  state: Record<string, unknown>,
  expected: UnconnectedAuthorityIdentity,
): boolean {
  return unconnectedAuthorityRefusals(state, expected).length === 0;
}

export function unconnectedAuthorityRefusals(
  state: Record<string, unknown>,
  expected: UnconnectedAuthorityIdentity,
): UnconnectedAuthorityRefusal[] {
  const shape = controlPlanePreTurnShapeRefusal(state, NO_TURN_COMMAND_SHAPE);
  if (shape) return [shape];
  const refusals: UnconnectedAuthorityRefusal[] = [];
  const identity = record(state.identity);
  for (const field of UNCONNECTED_AUTHORITY_IDENTITY_FIELDS) {
    if (typeof expected[field] !== "string" || !expected[field] || identity[field] !== expected[field]) {
      refusals.push(`identity_mismatch:${field}`);
    }
  }
  const events = state.committedEvents as unknown[];
  const tickets = Object.values(record(state.tickets)).map(record);
  if (state.connectionCount !== 0) refusals.push("connected");
  if (state.ackedSourceSeq !== 0) refusals.push("acked_events");
  if (events.length !== 0) refusals.push("committed_events");
  if (Object.keys(record(state.leases)).length !== 0) refusals.push("leases");
  if (!tickets.every(ticket => ticket.usedAt === null)) refusals.push("ticket_used");
  return refusals;
}

/** Collects every recorded process and process-group id so each can be proven gone. */
function collectRecordedProcessIds(value: unknown, into: Array<{ id: unknown; group: boolean }>, depth = 0): boolean {
  if (depth > 10) return false;
  if (Array.isArray(value)) return value.every(entry => collectRecordedProcessIds(entry, into, depth + 1));
  if (!value || typeof value !== "object") return true;
  for (const [key, entry] of Object.entries(value)) {
    // A null id records a launch that had not produced a process yet, so
    // there is nothing to prove gone. Any other non-number fails the proof.
    if (key === "processId" || key === "pid") { if (entry !== null) into.push({ id: entry, group: false }); }
    else if (key === "processGroupId") { if (entry !== null) into.push({ id: entry, group: true }); }
    else if (!collectRecordedProcessIds(entry, into, depth + 1)) return false;
  }
  return true;
}

function prpEventType(event: Record<string, unknown>): string {
  return String(event.eventType ?? record(record(event.envelope).payload).eventType);
}

export type OpenedSessionProofOptions = {
  /** True only when the runner and its provider processes ran on this host. */
  localProcesses: boolean;
  /** Whether a recorded process (or process-group) id has definitely exited. */
  processGone: (id: unknown, group: boolean) => boolean;
};

/**
 * A drain or restart can land after session.open started a fresh provider
 * session but before the controller issued any turn. That root holds an
 * empty provider session and no provider work, so recovery may quarantine it
 * and bootstrap again when all of these hold:
 *
 * - controller commands are run.prepare and session.open (both completed, the
 *   session freshly started rather than a resumed conversation) plus runner
 *   maintenance only;
 * - every committed event and every event left in the runner outbox is
 *   session setup or runner lifecycle, and compaction left no gap;
 * - the runner journal is present and processed no other command; and
 * - the session's provider process and every other recorded process id has
 *   exited on this host.
 *
 * Remote runners stay fail-closed here: their process ids belong to another host.
 */
export function runnerdStateIsOpenedSessionBeforeTurn(
  state: Record<string, unknown>,
  runnerJournal: Record<string, unknown> | null | undefined,
  options: OpenedSessionProofOptions,
): boolean {
  if (!options.localProcesses || !runnerJournal) return false;
  if (state.compactedThroughControllerSeq != null) return false;
  if (!RUNNERD_CONTROL_PLANE_STATE_SCHEMAS.has(String(state.schema))) return false;
  if (state.warmTransition != null || state.completedWarmTransition != null ||
      state.stagedRunAttachment != null) return false;
  if (record(state.bootstrapHistory).adopted === true) return false;
  if (!Array.isArray(state.commands) || !Array.isArray(state.committedEvents)) return false;
  const commands = state.commands.map(record);
  const prepares = commands.filter(command => command.type === "run.prepare");
  const opens = commands.filter(command => command.type === "session.open");
  if (prepares.length !== 1 || prepares[0]!.status !== "completed") return false;
  if (opens.length !== 1 || opens[0]!.status !== "completed") return false;
  if (!commands.every(command => RUNNERD_BOOTSTRAP_COMMAND_TYPES.has(String(command.type)) ||
      RUNNER_MAINTENANCE_COMMAND_TYPES.has(String(command.type)))) return false;
  const opened = record(record(opens[0]!.result).result);
  if (opened.status !== "started" || typeof opened.processId !== "number") return false;

  const committed = state.committedEvents.map(record);
  if (state.ackedSourceSeq !== committed.length ||
      !committed.every((event, index) => event.sourceSeq === index + 1)) return false;
  if (!Array.isArray(runnerJournal.outbox)) return false;
  const outbox = runnerJournal.outbox.map(record);
  if (![...committed, ...outbox].every(event => preTurnEventIsSafe(event, PRE_TURN_EVENT_TYPES))) return false;
  const processed = Object.values(record(runnerJournal.processedCommands)).map(record);
  if (!processed.every(command => RUNNERD_BOOTSTRAP_COMMAND_TYPES.has(String(command.commandType)) ||
      RUNNER_MAINTENANCE_COMMAND_TYPES.has(String(command.commandType)))) return false;

  const ids: Array<{ id: unknown; group: boolean }> = [{ id: opened.processId, group: false }];
  if (!collectRecordedProcessIds([...committed, ...outbox, ...processed.map(command => command.result)], ids)) {
    return false;
  }
  return ids.every(({ id, group }) => options.processGone(id, group));
}

/**
 * Prove from a `runner-state.json` journal that no turn command, provider
 * turn event, pending terminal/cleanup fence, warm transition, or command
 * compaction has occurred on that runner.
 */
export function runnerJournalProvesNoProviderTurn(
  runnerJournal: Record<string, unknown>,
  expected?: { runId?: string; normalizedSessionId?: string },
): boolean {
  if (runnerJournal.schema !== "paperclip.runner.durable.state.v1") return false;
  if (expected?.runId && runnerJournal.runId !== expected.runId) return false;
  if (expected?.normalizedSessionId && runnerJournal.normalizedSessionId !== expected.normalizedSessionId) return false;
  if (!nonEmptyString(runnerJournal.runnerInstanceId) || !nonEmptyString(runnerJournal.environmentLeaseId)) {
    return false;
  }
  if (runnerJournal.compactedCommandCount !== 0) return false;
  if (runnerJournal.warmTransition != null || runnerJournal.completedWarmTransition != null) return false;
  if (runnerJournal.pendingTerminalDelivery != null || runnerJournal.pendingProviderCleanup != null) return false;
  if (!Array.isArray(runnerJournal.outbox)) return false;
  if (!runnerJournal.outbox.map(record).every(event => preTurnEventIsSafe(event, PRE_TURN_EVENT_TYPES))) {
    return false;
  }
  if (!runnerJournal.processedCommands || typeof runnerJournal.processedCommands !== "object"
    || Array.isArray(runnerJournal.processedCommands)) {
    return false;
  }
  return Object.values(record(runnerJournal.processedCommands)).map(record).every(command =>
    RUNNERD_BOOTSTRAP_COMMAND_TYPES.has(String(command.commandType))
    || RUNNER_MAINTENANCE_COMMAND_TYPES.has(String(command.commandType)));
}
