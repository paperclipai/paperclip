import { safeErrorCauseCode } from "./safe-error-cause.js";
import { isNativeRunnerCheckpointOwnershipLossCode, nativeRunnerCheckpointError } from "./checkpoint-errors.js";
import {
  MAX_ENVELOPE_CANONICAL_JSON_DEPTH,
  MAX_SEMANTIC_INPUT_JSON_DEPTH as MAX_CANONICAL_JSON_DEPTH,
  MAX_SEMANTIC_INPUT_JSON_NODES as MAX_RUNNER_INPUT_JSON_NODES,
} from "../contracts/semantic-input-bounds.js";
import { AGENT_OBSERVABILITY_ENV_KEYS } from "../drivers/agent-observability.js";
import { CERTIFICATE_ENVIRONMENT_KEYS, configuredEnvironment } from "../configured-environment.js";
import { spawn } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  atomicPrivateWrite,
  atomicPrivateWriteAsync,
  syncParentDirectoryAsync,
  withStagedPrivateWrite,
} from "./staged-private-write.js";
import { verifyPrivateRegularFile } from "./private-state-file.js";

import { NativeSessionProtocolIntegrityError } from "../contracts/native-session-backend.js";
import {
  canonicalNativeRuntimeContextDigest,
  parseNativeRuntimeContext,
  type NativeRuntimeContextSnapshot,
} from "../contracts/runtime-context.js";
import { ACPX_CREDENTIAL_BINDING_ENV, ACPX_CREDENTIAL_NAMES, CLAUDE_ROUTING_ENV_KEYS, createAcpxSidecarHostEnvironment } from "../drivers/acpx/environment.js";
import { PRECONFIGURED_IDENTITY_KEYS, usesPreconfiguredHome } from "../drivers/preconfigured-home.js";
import { piCredentialNames } from "../drivers/acpx/pi-provider-config.js";
import { githubCredentialEnvironment } from "../github-credential-environment.js";
import {
  validatePrpEvent,
  type PrpEvent,
} from "../protocol/replay-contract.js";
import {
  type DurableRecoveryCommittedEvent,
  type DurableRecoveryCoreCommand,
  type DurableRecoveryIdentity,
  type DurableWarmRunTransition,
} from "./prp-transport-types.js";
import { crashPoint } from "../crash-point.js";
import { interruptedToolCallbackOutcome, toolCallbackOwnedByThisProcess } from "./orphaned-tool-callback.js";
import { runnerVersionCanResume } from "../contracts/runner-version.js";

const protocol = "paperclip.runner";
export const RUNNER_PRP_PROTOCOL_MIN = 1;
const protocolMinVersion = RUNNER_PRP_PROTOCOL_MIN;
export const RUNNER_PRP_PROTOCOL_MAX = 3;
const protocolVersion = RUNNER_PRP_PROTOCOL_MAX;
const secureFrameSchema = "paperclip.runner.secure-frame.v1";
const websocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const legacyCoreStateSchema = "paperclip.runner.durable.control-plane-state.v1";
const coreStateSchema = "paperclip.runner.durable.control-plane-state.v2";
const stagedCoreStateSchema = "paperclip.runner.durable.control-plane-state.staged-attachment.v1";
const externalCoreStateSchema = "paperclip.runner.external-control-plane-state.v1";
const transitionCoreStateSchema =
  "paperclip.runner.durable.control-plane-state.warm-transition.v1";
const maxFrameBytes = 1024 * 1024;
// Secure frames hex-encode ciphertext. Reserve envelope/tag space as well.
const maxCommandBytes = Math.floor((maxFrameBytes - 4 * 1024) / 2);
const RUN_ATTACH_ENVELOPE_BYTES = 32 * 1024;
const maxCommands = 500;
const retirementCommandTypes = new Set([
  "turn.stop", "runner.drain", "runner.suspend", "runner.shutdown", "session.close", "session.destroy", "run.cancel",
]);
const terminalToolResultOperations = new Set(["paperclip_finish", "paperclip_block"]);
const terminalToolResultReserve = 16;
const retirementCommandReserve = 64;
const maxJournalCommands = maxCommands + retirementCommandReserve;
const maxCommandsAtAttach = 32;
const maxEventsPerAck = 64;
export type InitialCatalogIdentity = Pick<DurableRecoveryIdentity, "runId" | "runnerInstanceId" | "normalizedSessionId">;
export const initialCatalogRejections = new WeakMap<Error, InitialCatalogIdentity & {
  catalogDigest: string;
  commandId: string;
  requiredReduction: number;
}>();

class CommandJournalLimitError extends Error {
  constructor(readonly code: "command_payload_too_large" | "command_journal_full") {
    super(`Durable PRP command journal bound exceeded: ${code}.`);
  }
}
// A provider can emit several 100-event runner batches before the transport's
// polling turn regains the event loop. Match the transport's explicit deferred
// event bound so a valid burst is not compacted before it can be observed.
const maxCommittedEventWindow = 4_096;
const EVENT_DELIVERY_STALL_FAILURES = 20;
const EVENT_DELIVERY_STALL_MS = 45_000;
const maxStateBytes = 256 * 1024 * 1024;
const authChallengeTtlMs = 5_000;
const stableIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/;
const runnerDigestPattern = /^sha256:[0-9a-f]{64}$/;
export function isRunnerRecoveryMaintenanceCommand(type: string): boolean {
  return ["session.snapshot", "session.goal.get", "runner.drain", "runner.suspend", "runner.shutdown", "turn.stop"].includes(type);
}
const orderIndependentResultTypes = new Set(["session.snapshot", "session.goal.get", "runner.drain", "semantic_tool.result"]);
const attachBurstCoalescibleEventTypes = new Set([
  "session.started",
  "session.resumed",
  "session.capabilities.updated",
  "session.goal.snapshot",
  "run.attached",
]);
function isQuiesceWarmAttachSnapshot(command: DurableRecoveryCoreCommand | undefined): boolean {
  return command !== undefined && command.type === "session.snapshot" && command.payload.quiesceForWarmAttach === true;
}
function answersAheadOfEvents(command: DurableRecoveryCoreCommand | undefined, result: unknown): boolean {
  if (command === undefined || command.status !== "pending" || !orderIndependentResultTypes.has(command.type)) return false;
  if (isQuiesceWarmAttachSnapshot(command)) return false;
  const status = isRecord(result) ? result.status : undefined;
  return status === "completed" || status === "rejected";
}

function isDeferredQuiesceSnapshotResult(command: DurableRecoveryCoreCommand | undefined): boolean {
  return isQuiesceWarmAttachSnapshot(command) && (command!.status === "completed" || command!.status === "rejected");
}

/** The Runner journaled this command before its effect, then died. It sends
 * that `indeterminate` entry as `failed` with `execution_indeterminate`, never
 * executes it again, and still treats a lifecycle command as terminal. */
function isIndeterminateCommandResult(command: DurableRecoveryCoreCommand): boolean {
  if (command.status === "indeterminate") return true;
  const detail = command.result?.result;
  return command.status === "failed" && isRecord(detail) && detail.code === "execution_indeterminate";
}

const commandTypes = new Set([
  "run.prepare",
  "run.attach",
  "session.open",
  "turn.start",
  "turn.steer",
  "turn.interrupt",
  "turn.stop",
  "request.resolve",
  "interaction.receipt",
  "semantic_tool.result",
  "external_provider.operation",
  "runner.attachment.download",
  "session.snapshot",
  "session.goal.get",
  "session.goal.set",
  "session.goal.clear",
  "session.close",
  "session.budget.increase",
  "session.destroy",
  "run.cancel",
  "runner.drain",
  "runner.suspend",
  "runner.shutdown",
]);

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const runnerBinary = resolve(
  packageRoot,
  `runner/target/debug/paperclip-runnerd${executableSuffix}`,
);
const fakeHarnessBinary = resolve(
  packageRoot,
  `runner/target/debug/fake-harness${executableSuffix}`,
);
const fakeHarnessScript = resolve(
  packageRoot,
  "protocol/fixtures/local-runner/scripts/happy-path.json",
);

interface BootstrapTicketRecord {
  recordId: string;
  credentialId: string;
  authKeyDigest: string;
  identity: DurableRecoveryIdentity;
  runnerVersion: string;
  runnerDigest: string;
  expiresAt: string;
  expiresAtUnixMs: number;
  usedAt: string | null;
  warmTransitionId?: string;
}

interface ConnectionLeaseRecord {
  recordId: string;
  credentialId: string;
  authKeyDigest: string;
  leaseId: string;
  identity: DurableRecoveryIdentity;
  protocolVersion: number;
  expiresAt: string;
  expiresAtUnixMs: number;
  revocationEpoch: number;
  revokedAt: string | null;
}

export interface StagedRunAttachment {
  readonly sourceIdentity: DurableRecoveryIdentity;
  readonly targetIdentity: DurableRecoveryIdentity;
  readonly runAttachTemplate: Record<string, unknown>;
  readonly templateDigest: string;
  readonly commandId: string | null;
}

/**
 * The launch requirements a provider descriptor need not carry: an ACPX descriptor has no approval, conversation or
 * collaboration-instruction field. A fresh controller rebuilds a launch's requirements from the descriptor, so it keeps
 * these with the configuration binding instead of guessing them; the environment's configuration ID covers them.
 */
export interface PreparedLaunchPolicy {
  approvalPolicy: "never" | "on-request" | "untrusted";
  readOnly: boolean;
  preparedConversation: boolean;
  includeCollaborationModeInstructions: boolean;
}

export interface PreparedLaunchConfigurationBinding {
  identity: DurableRecoveryIdentity;
  configurationId: string;
  /** Absent in checkpoints written before the policy was kept. */
  launchPolicy?: PreparedLaunchPolicy;
}

export function isPreparedLaunchPolicy(value: unknown): value is PreparedLaunchPolicy {
  if (!isRecord(value)) return false;
  return Object.keys(value).sort().join() === "approvalPolicy,includeCollaborationModeInstructions,preparedConversation,readOnly"
    && (value.approvalPolicy === "never" || value.approvalPolicy === "on-request" || value.approvalPolicy === "untrusted")
    && typeof value.readOnly === "boolean" && typeof value.preparedConversation === "boolean"
    && typeof value.includeCollaborationModeInstructions === "boolean";
}

interface StoredCoreState {
  schema: typeof coreStateSchema | typeof legacyCoreStateSchema | typeof transitionCoreStateSchema | typeof stagedCoreStateSchema;
  stagedRunAttachment?: Omit<StagedRunAttachment, "runAttachTemplate"> & { runAttachTemplate?: Record<string, unknown> };
  identity: DurableRecoveryIdentity;
  /** External checkpoints contain control state, not a duplicate output log. */
  checkpointEventPolicy?: "control-v1";
  bootstrapHistory?: {
    schema: "paperclip.runner.bootstrap-history.v1";
    originIdentity: DurableRecoveryIdentity;
    credentialsIssued: number;
    adopted: boolean;
  };
  warmTransition?: {
    receipt: DurableWarmRunTransition;
    phase: "awaiting_result" | "prepared" | "activated";
    credentialId: string;
    command: DurableRecoveryCoreCommand;
    expectedResult?: Record<string, unknown>;
  };
  /** Durable outcome evidence, never a credential; recovery also requires its exact live participant. */
  completedWarmTransition?: {
    receipt: DurableWarmRunTransition;
    command: DurableRecoveryCoreCommand;
  };
  /**
   * Connection-free provider attachment payload retained across authority
   * epochs. Commands are intentionally reset when a reusable runner changes
   * run identity, so the next controller cannot rely on command history to
   * reconstruct another warm attachment.
   */
  runAttachTemplate?: Record<string, unknown> | null;
  /** Opaque environment configuration bindings; bounded across a warm handoff. */
  preparedLaunchConfigurations?: PreparedLaunchConfigurationBinding[];
  tickets: Record<string, BootstrapTicketRecord>;
  leases: Record<string, ConnectionLeaseRecord>;
  commands: DurableRecoveryCoreCommand[];
  compactedThroughControllerSeq?: number;
  committedEvents: DurableRecoveryCommittedEvent[];
  ackedSourceSeq: number;
  connectionCount: number;
  commandDeliveryCounts: Record<string, number>;
  replayDeliveries: number;
  duplicateCommandResults: number;
  freshBootstraps: number;
  malformedFrames: number;
  lastLeaseId: string | null;
  lastLeaseExpiresAt: string | null;
}

type PendingAuthorization =
  | {
      kind: "bootstrap";
      recordId: string;
      credentialId: string;
      authKey: Buffer;
      identity: DurableRecoveryIdentity;
      runnerVersion: string;
      runnerDigest: string;
      expiresAt: string;
      expiresAtUnixMs: number;
      recordSnapshot: string;
    }
  | {
      kind: "lease";
      recordId: string;
      credentialId: string;
      authKey: Buffer;
      identity: DurableRecoveryIdentity;
      protocolVersion: number;
      expiresAt: string;
      expiresAtUnixMs: number;
      leaseId: string;
      revocationEpoch: number;
      recordSnapshot: string;
    };

type LiveAuthorization =
  | {
      kind: "bootstrap";
      authKey: Buffer;
      ticket: BootstrapTicketRecord;
    }
  | {
      kind: "lease";
      authKey: Buffer;
      lease: ConnectionLeaseRecord;
    };

interface PendingChallenge {
  authorization: PendingAuthorization;
  deadlineUnixMs: number;
  canonicalChallenge: string;
  serverProof: string;
  clientNonce: string;
  serverNonce: string;
  selectedVersion: number;
  warmTransitionVersion?: 1;
  warmTransitionInPlaceVersion?: 1;
  warmTransitionId?: string;
  requestedIdentity?: DurableRecoveryIdentity;
  acknowledgedSourceSeq?: number;
}

interface SecureChannel {
  sendKey: Buffer;
  receiveKey: Buffer;
  sendCounter: bigint;
  receiveCounter: bigint;
  sessionId: string;
}

/** Only the dispatch boundary may assert that no business operation started. */
export class SemanticToolNotDispatchedError extends Error {
  constructor() {
    super("semantic_tool_not_dispatched");
  }
}

export class SemanticToolHandedOffError extends Error {
  constructor() {
    super("semantic_tool_handed_off");
  }
}

export interface DurablePrpControlPlaneOptions {
  stateDirectory: string;
  identity: DurableRecoveryIdentity;
  authorityRunId?: string;
  expectedRunnerVersion: string;
  expectedRunnerDigest: string;
  /** Complete caller-owned admission before consuming a credential or releasing commands. */
  beforeAuthenticatedConnection?: (input: {
    readonly identity: DurableRecoveryIdentity;
    readonly warmTransitionId: string | null;
  }) => Promise<void>;
  semanticInputMode?: "dispatch" | "retain_only";
  onSemanticToolInput?: (input: {
    readonly callId: string;
    readonly operationId: string;
    readonly input: unknown;
    /** Internal trace lineage for the canonical semantic_tool.input event. */
    readonly sourceEventId: string;
    readonly sourceEventType: string;
    readonly correlation: {
      readonly runId: string;
      readonly normalizedSessionId: string;
      readonly turnId: string;
      readonly itemId: string;
    };
  }) => Promise<{ readonly result: unknown; readonly isError?: boolean }>;
  /** Persist the canonical event before the runner receives its cumulative ACK. */
  onCommittedEvent?: (event: PrpEvent) => Promise<void>;
  /**
   * Resolve a saved input that has no durable result. Return null to keep it
   * pending. `admission` says whether this controller instance dispatched the
   * callback itself, or restored it from a journal that an earlier controller
   * wrote (for example one that a server restart replaced).
   */
  recoverSemanticToolInput?: (
    input: Parameters<NonNullable<DurablePrpControlPlaneOptions["onSemanticToolInput"]>>[0]
      & { readonly admission: SemanticInputAdmission },
  ) => Promise<{ readonly result: unknown; readonly isError?: boolean } | null>;
  /** Stop this exact owner after a proven, authenticated permanent integrity fault. */
  onProtocolIntegrityError?: (
    error: NativeSessionProtocolIntegrityError,
  ) => void;
  /** Diagnostic only: called synchronously after each runner connection is authenticated. */
  onAuthenticatedConnection?: () => void;
  connectionLeaseTtlMs?: number;
}

/**
 * Who dispatched a saved semantic input: this controller instance, or an
 * earlier one whose journal this controller restored. This controller now
 * owns the journal, so an earlier controller can never record a result for
 * its callback. The caller decides whether that callback's owner is gone.
 */
export type SemanticInputAdmission = "this_controller" | "earlier_controller";

export interface DurablePrpCheckpoint {
  /** Read-only protocol evidence. Does not grant attachment or execution authority. */
  readonly recoveryEvidence: {
    readonly runnerInstanceId: string;
    readonly normalizedSessionId: string;
    readonly authenticatedConnectionCount: number;
    readonly highestRecordedSourceSeq: number;
  };
  readonly runnerVersion: string;
  readonly runnerDigest: string;
  readonly runId: string;
  readonly predecessor: { readonly runId: string; readonly normalizedSessionId: string } | null;
  readonly records: ReadonlyMap<string, string>;
  /** Atomic write set relative to the last successful callback for this run. */
  readonly changedRecords: ReadonlyMap<string, string>;
  readonly removedRecords: readonly string[];
  /** First write for a run, or retry after a failed write, replaces the checkpoint atomically. */
  readonly reset: boolean;
  readonly workCommandIds: readonly string[];
  restoreSessionDirectory(root: string): void;
}

type CheckpointHeader = {
  schema: "paperclip.runner.controller-checkpoint.v2";
  runnerVersion: string;
  runnerDigest: string;
  hasRunAttachTemplatePart?: true;
  state: Omit<StoredCoreState, "commands" | "committedEvents" | "ackedSourceSeq" | "replayDeliveries" | "stagedRunAttachment" | "runAttachTemplate">
    & { runAttachTemplate?: null; stagedRunAttachment?: Omit<StagedRunAttachment, "runAttachTemplate"> };
};

function checkpointRunId(state: StoredCoreState): string {
  if (state.stagedRunAttachment) return state.stagedRunAttachment.targetIdentity.runId;
  if (state.warmTransition) return state.warmTransition.receipt.newIdentity.runId;
  const attachment = state.commands.findLast(
    command => command.type === "run.attach" && command.status !== "failed" && command.status !== "rejected",
  );
  const next = attachment?.payload.paperclipNextAuthority as { identity?: { runId?: string } } | undefined;
  return next?.identity?.runId ?? state.identity.runId;
}

const evictionAnchorEventTypes = new Set([
  "harness.ready",
  "session.started",
  "session.resumed",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.interrupted",
  "run.result.proposed",
  "usage.reported",
]);

const maintenanceCommandTypes = new Set([
  "turn.stop",
  "runner.drain",
  "runner.suspend",
  "session.snapshot",
  "session.close",
]);

function isStreamingEvent(event: Pick<DurableRecoveryCommittedEvent, "eventType" | "priority">): boolean {
  return event.priority !== 0 && (event.eventType === "item.delta" || event.eventType === "usage.reported");
}

export interface EvictionCandidateContext {
  readonly activeSemanticCommandIds?: ReadonlySet<string>;
  readonly activeSemanticCallKeys?: ReadonlySet<string>;
}

export function evictionCandidate(
  state: Pick<StoredCoreState, "committedEvents" | "commands" | "identity">,
  context?: EvictionCandidateContext,
): number {
  const latest = new Map<string, DurableRecoveryCommittedEvent>();
  for (const event of state.committedEvents) if (evictionAnchorEventTypes.has(event.eventType)) latest.set(event.eventType, event);
  const expired = expiredSemanticCallMap(state.committedEvents, state.identity);
  return state.committedEvents.findIndex(
    event =>
      latest.get(event.eventType) !== event &&
      !unsettledSemanticInput(event, state, expired) &&
      !isActiveExpiredSemanticAnchor(event, state, expired, context),
  );
}

function checkpointChanges(records: ReadonlyMap<string, string>, runId: string, previous?: DurablePrpCheckpoint) {
  const reset = !previous || previous.runId !== runId;
  if (reset) return { changedRecords: new Map(records), removedRecords: [], reset };
  const changedRecords = new Map<string, string>();
  for (const [key, value] of records) if (previous.records.get(key) !== value) changedRecords.set(key, value);
  const removedRecords: string[] = [];
  for (const key of previous.records.keys()) if (!records.has(key)) removedRecords.push(key);
  return { changedRecords, removedRecords, reset };
}

type RecordPatch = {
  readonly set?: ReadonlyArray<readonly [string, string]>;
  readonly removed?: readonly string[];
};

const VERSIONED_MAP_COMPACT_LIMIT = 256;

class VersionedRecordMap {
  readonly #base: ReadonlyMap<string, string>;
  readonly #patches: RecordPatch[];
  readonly #patchEnd: number;
  readonly size: number;
  #materialized?: Map<string, string>;

  private constructor(base: ReadonlyMap<string, string>, patches: RecordPatch[], patchEnd: number, size: number) {
    this.#base = base;
    this.#patches = patches;
    this.#patchEnd = patchEnd;
    this.size = size;
  }

  static fromMap(entries: Map<string, string>): VersionedRecordMap {
    return new VersionedRecordMap(entries, [], 0, entries.size);
  }

  apply(set: ReadonlyArray<readonly [string, string]>, removed: readonly string[], nextSize: number): VersionedRecordMap {
    if (set.length === 0 && removed.length === 0) return this;
    if (this.#patchEnd === this.#patches.length && this.#patches.length < VERSIONED_MAP_COMPACT_LIMIT) {
      const patch: RecordPatch = {
        ...(set.length > 0 ? { set } : {}),
        ...(removed.length > 0 ? { removed } : {}),
      };
      this.#patches.push(patch);
      return new VersionedRecordMap(this.#base, this.#patches, this.#patchEnd + 1, nextSize);
    }
    const next = this.materializeCopy();
    for (const key of removed) next.delete(key);
    for (const [key, value] of set) next.set(key, value);
    return VersionedRecordMap.fromMap(next);
  }

  materialize(): ReadonlyMap<string, string> {
    if (this.#materialized !== undefined) return this.#materialized;
    if (this.#patchEnd === 0) return this.#base;
    const map = new Map(this.#base);
    for (let i = 0; i < this.#patchEnd; i += 1) {
      const patch = this.#patches[i]!;
      if (patch.removed) for (const key of patch.removed) map.delete(key);
      if (patch.set) for (const [key, value] of patch.set) map.set(key, value);
    }
    this.#materialized = map;
    return map;
  }

  materializeCopy(): Map<string, string> {
    return new Map(this.materialize());
  }

  get(key: string): string | undefined {
    if (this.#materialized !== undefined) return this.#materialized.get(key);
    for (let i = this.#patchEnd - 1; i >= 0; i -= 1) {
      const patch = this.#patches[i]!;
      if (patch.set) {
        for (let j = patch.set.length - 1; j >= 0; j -= 1) {
          if (patch.set[j]![0] === key) return patch.set[j]![1];
        }
      }
      if (patch.removed && patch.removed.includes(key)) return undefined;
    }
    return this.#base.get(key);
  }

  diffFrom(previous: VersionedRecordMap, changed: Map<string, string>, removed: string[]): boolean {
    if (this === previous) return true;
    if (this.#patches === previous.#patches && this.#patchEnd >= previous.#patchEnd) {
      const touched = new Map<string, string | null>();
      for (let i = previous.#patchEnd; i < this.#patchEnd; i += 1) {
        const patch = this.#patches[i]!;
        if (patch.removed) for (const key of patch.removed) touched.set(key, null);
        if (patch.set) for (const [key, value] of patch.set) touched.set(key, value);
      }
      for (const [key, value] of touched) {
        if (value === null) {
          if (previous.get(key) !== undefined) removed.push(key);
        } else if (previous.get(key) !== value) {
          changed.set(key, value);
        }
      }
      return true;
    }
    return false;
  }
}

type StoreEventDelta =
  | { readonly kind: "append"; readonly added: DurableRecoveryCommittedEvent; readonly evicted?: DurableRecoveryCommittedEvent }
  | { readonly kind: "replay"; readonly previous: DurableRecoveryCommittedEvent; readonly updated: DurableRecoveryCommittedEvent };

interface IncrementalCheckpointSnapshot {
  readonly runnerVersion: string;
  readonly runnerDigest: string;
  readonly runId: string;
  readonly stagedTemplateJson: string | undefined;
  readonly runAttachTemplateRef: StoredCoreState["runAttachTemplate"];
  readonly runAttachTemplateJson: string | undefined;
  readonly commands: VersionedRecordMap;
  readonly commandEntries: readonly { readonly key: string; readonly json: string }[];
  readonly events: VersionedRecordMap;
  readonly latestUsage: DurableRecoveryCommittedEvent | undefined;
  readonly maxEventSourceSeq: number;
  readonly headerJson: string;
  readonly cursorJson: string;
  readonly ackedSourceSeq: number;
  readonly replayDeliveries: number;
  readonly recoveryEvidence: DurablePrpCheckpoint["recoveryEvidence"];
  readonly predecessor: DurablePrpCheckpoint["predecessor"];
  readonly workCommandIds: readonly string[];
  materializedRecords?: Map<string, string>;
}

function materializeSnapshotRecords(snapshot: IncrementalCheckpointSnapshot): Map<string, string> {
  if (snapshot.materializedRecords !== undefined) return snapshot.materializedRecords;
  const records = new Map<string, string>();
  if (snapshot.stagedTemplateJson !== undefined) {
    records.set("staged-attachment-template", snapshot.stagedTemplateJson);
  }
  if (snapshot.runAttachTemplateJson !== undefined) {
    records.set("run-attach-template", snapshot.runAttachTemplateJson);
  }
  for (const [key, value] of snapshot.commands.materialize()) records.set(key, value);
  for (const [key, value] of snapshot.events.materialize()) records.set(key, value);
  records.set("header", snapshot.headerJson);
  records.set("cursor", snapshot.cursorJson);
  snapshot.materializedRecords = records;
  return records;
}

function diffSectionMaps(previous: ReadonlyMap<string, string>, current: ReadonlyMap<string, string>,
  changed: Map<string, string>, removed: string[]): void {
  for (const [key, value] of current) {
    if (previous.get(key) !== value) changed.set(key, value);
  }
  for (const key of previous.keys()) {
    if (!current.has(key)) removed.push(key);
  }
}

function computeSnapshotDelta(current: IncrementalCheckpointSnapshot, previous?: IncrementalCheckpointSnapshot): {
  changedRecords: Map<string, string>;
  removedRecords: string[];
  reset: boolean;
} {
  const reset = !previous || previous.runId !== current.runId;
  if (reset) {
    return { changedRecords: new Map(materializeSnapshotRecords(current)), removedRecords: [], reset: true };
  }
  const changedRecords = new Map<string, string>();
  const removedRecords: string[] = [];
  if (current.stagedTemplateJson !== previous.stagedTemplateJson) {
    if (current.stagedTemplateJson !== undefined) changedRecords.set("staged-attachment-template", current.stagedTemplateJson);
    else removedRecords.push("staged-attachment-template");
  }
  if (current.runAttachTemplateJson !== previous.runAttachTemplateJson) {
    if (current.runAttachTemplateJson !== undefined) changedRecords.set("run-attach-template", current.runAttachTemplateJson);
    else removedRecords.push("run-attach-template");
  }
  if (!current.commands.diffFrom(previous.commands, changedRecords, removedRecords)) {
    diffSectionMaps(previous.commands.materialize(), current.commands.materialize(), changedRecords, removedRecords);
  }
  if (!current.events.diffFrom(previous.events, changedRecords, removedRecords)) {
    diffSectionMaps(previous.events.materialize(), current.events.materialize(), changedRecords, removedRecords);
  }
  if (current.headerJson !== previous.headerJson) changedRecords.set("header", current.headerJson);
  if (current.cursorJson !== previous.cursorJson) changedRecords.set("cursor", current.cursorJson);
  return { changedRecords, removedRecords, reset: false };
}

function buildCheckpointWithDelta(
  snapshot: IncrementalCheckpointSnapshot,
  previous?: IncrementalCheckpointSnapshot,
): DurablePrpCheckpoint {
  const delta = computeSnapshotDelta(snapshot, previous);
  return {
    runnerVersion: snapshot.runnerVersion,
    runnerDigest: snapshot.runnerDigest,
    runId: snapshot.runId,
    get records(): ReadonlyMap<string, string> {
      return materializeSnapshotRecords(snapshot);
    },
    changedRecords: delta.changedRecords,
    removedRecords: delta.removedRecords,
    reset: delta.reset,
    recoveryEvidence: snapshot.recoveryEvidence,
    predecessor: snapshot.predecessor,
    workCommandIds: snapshot.workCommandIds,
    restoreSessionDirectory(root) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      verifyPrivateDirectory(root);
      const directory = resolve(root, "control-plane");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      verifyPrivateDirectory(directory);
      atomicPrivateWrite(resolve(directory, "control-plane-state.json"), JSON.stringify(checkpointState(materializeSnapshotRecords(snapshot)).state));
    },
  };
}

function sameHeaderMetadata(previous: StoredCoreState, candidate: StoredCoreState): boolean {
  return previous.schema === candidate.schema
    && previous.stagedRunAttachment === candidate.stagedRunAttachment
    && previous.identity === candidate.identity
    && previous.checkpointEventPolicy === candidate.checkpointEventPolicy
    && previous.bootstrapHistory === candidate.bootstrapHistory
    && previous.warmTransition === candidate.warmTransition
    && previous.completedWarmTransition === candidate.completedWarmTransition
    && previous.runAttachTemplate === candidate.runAttachTemplate
    && previous.preparedLaunchConfigurations === candidate.preparedLaunchConfigurations
    && previous.tickets === candidate.tickets
    && previous.leases === candidate.leases
    && previous.compactedThroughControllerSeq === candidate.compactedThroughControllerSeq
    && previous.connectionCount === candidate.connectionCount
    && previous.commandDeliveryCounts === candidate.commandDeliveryCounts
    && previous.duplicateCommandResults === candidate.duplicateCommandResults
    && previous.freshBootstraps === candidate.freshBootstraps
    && previous.malformedFrames === candidate.malformedFrames
    && previous.lastLeaseId === candidate.lastLeaseId
    && previous.lastLeaseExpiresAt === candidate.lastLeaseExpiresAt;
}

function detectEventArrayDelta(
  previous: readonly DurableRecoveryCommittedEvent[],
  next: readonly DurableRecoveryCommittedEvent[],
): StoreEventDelta | null {
  const prevLen = previous.length;
  const nextLen = next.length;
  if (nextLen === prevLen + 1) {
    for (let i = 0; i < prevLen; i += 1) {
      if (previous[i] !== next[i]) return null;
    }
    return { kind: "append", added: next[prevLen]! };
  }
  if (nextLen === prevLen && prevLen > 0) {
    let shifted = true;
    for (let i = 0; i < prevLen - 1; i += 1) {
      if (previous[i + 1] !== next[i]) {
        shifted = false;
        break;
      }
    }
    if (shifted) {
      return { kind: "append", evicted: previous[0]!, added: next[nextLen - 1]! };
    }
    let diffIndex = -1;
    for (let i = 0; i < prevLen; i += 1) {
      if (previous[i] !== next[i]) {
        if (diffIndex >= 0) return null;
        diffIndex = i;
      }
    }
    if (diffIndex >= 0 && previous[diffIndex]!.sourceSeq === next[diffIndex]!.sourceSeq) {
      return { kind: "replay", previous: previous[diffIndex]!, updated: next[diffIndex]! };
    }
  }
  return null;
}

function serializeCheckpointHeader(
  state: StoredCoreState,
  runnerVersion: string,
  runnerDigest: string,
  cachedAttachTemplate?: { ref: StoredCoreState["runAttachTemplate"]; json: string | undefined },
): {
  headerJson: string;
  stagedTemplateJson: string | undefined;
  runAttachTemplateJson: string | undefined;
} {
  const {
    commands: _commands,
    committedEvents: _events,
    ackedSourceSeq: _cursor,
    replayDeliveries: _replays,
    stagedRunAttachment,
    runAttachTemplate,
    ...metadata
  } = state;
  const stagedDescriptor = stagedRunAttachment ? (({ runAttachTemplate: _template, ...descriptor }) => descriptor)(stagedRunAttachment) : undefined;
  const stagedTemplateJson = stagedRunAttachment?.commandId === null ? JSON.stringify(stagedRunAttachment.runAttachTemplate) : undefined;
  const hasRunAttachTemplatePart = isRecord(runAttachTemplate);
  const runAttachTemplateJson = hasRunAttachTemplatePart
    ? (cachedAttachTemplate && cachedAttachTemplate.ref === runAttachTemplate && cachedAttachTemplate.json !== undefined
        ? cachedAttachTemplate.json
        : JSON.stringify(runAttachTemplate))
    : undefined;
  const header: CheckpointHeader = {
    schema: "paperclip.runner.controller-checkpoint.v2",
    runnerVersion,
    runnerDigest,
    ...(hasRunAttachTemplatePart ? { hasRunAttachTemplatePart: true } : {}),
    state: {
      ...metadata,
      ...(runAttachTemplate === null ? { runAttachTemplate: null } : {}),
      ...(stagedDescriptor ? { stagedRunAttachment: stagedDescriptor } : {}),
      checkpointEventPolicy: "control-v1",
    },
  };
  return { headerJson: JSON.stringify(header), stagedTemplateJson, runAttachTemplateJson };
}

class CheckpointRecordCache {
  #entries = new WeakMap<object, CheckpointRecord>();

  record(prefix: "command:" | "event:", sequence: number, value: object): CheckpointRecord {
    const entry = this.#entries.get(value);
    if (entry && sameRecordFields(value, entry.fields)) return entry;
    const fields: unknown[] = [];
    for (const key in value) fields.push(key, (value as Record<string, unknown>)[key]);
    const created = { key: `${prefix}${sequence}`, json: JSON.stringify(value), fields };
    this.#entries.set(value, created);
    return created;
  }
}

type CheckpointRecord = { readonly key: string; readonly json: string; readonly fields: readonly unknown[] };

function sameRecordFields(value: object, fields: readonly unknown[]): boolean {
  let index = 0;
  for (const key in value) {
    if (fields[index] !== key || fields[index + 1] !== (value as Record<string, unknown>)[key]) return false;
    index += 2;
  }
  return index === fields.length;
}

function uncachedRecord(prefix: "command:" | "event:", sequence: number, value: object): Omit<CheckpointRecord, "fields"> {
  return { key: `${prefix}${sequence}`, json: JSON.stringify(value) };
}

function captureCheckpoint(state: StoredCoreState, runnerVersion: string, runnerDigest: string,
  cache?: CheckpointRecordCache): DurablePrpCheckpoint {
  const runId = checkpointRunId(state);
  const records = new Map<string, string>();
  const { commands, committedEvents } = state;
  const { headerJson, stagedTemplateJson, runAttachTemplateJson } = serializeCheckpointHeader(state, runnerVersion, runnerDigest);
  if (stagedTemplateJson !== undefined) records.set("staged-attachment-template", stagedTemplateJson);
  if (runAttachTemplateJson !== undefined) records.set("run-attach-template", runAttachTemplateJson);
  let latestUsage: DurableRecoveryCommittedEvent | undefined;
  for (let i = committedEvents.length - 1; i >= 0; i -= 1) {
    const candidate = committedEvents[i]!;
    if (candidate.eventType === "usage.reported") {
      latestUsage = candidate;
      break;
    }
  }
  const workCommandIds: string[] = [];
  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i]!;
    const { key, json } = cache ? cache.record("command:", command.controllerSeq, command) : uncachedRecord("command:", command.controllerSeq, command);
    records.set(key, json);
    if (!maintenanceCommandTypes.has(command.type)) workCommandIds.push(command.commandId);
  }
  let recoveryEventCount = 0;
  let highestRecordedSourceSeq = state.ackedSourceSeq;
  for (let i = 0; i < committedEvents.length; i += 1) {
    const event = committedEvents[i]!;
    if (event.sourceSeq > highestRecordedSourceSeq) highestRecordedSourceSeq = event.sourceSeq;
    if (!isStreamingEvent(event) || event === latestUsage) {
      const { key, json } = cache ? cache.record("event:", event.sourceSeq, event) : uncachedRecord("event:", event.sourceSeq, event);
      records.set(key, json);
      recoveryEventCount += 1;
    }
  }
  records.set("header", headerJson);
  records.set("cursor", JSON.stringify({ ackedSourceSeq: state.ackedSourceSeq, replayDeliveries: state.replayDeliveries,
    commandCount: commands.length, eventCount: recoveryEventCount }));
  return {
    runnerVersion, runnerDigest, runId, records,
    ...(cache ? { changedRecords: records, removedRecords: [], reset: true } : checkpointChanges(records, runId)),
    recoveryEvidence: { runnerInstanceId: state.identity.runnerInstanceId, normalizedSessionId: state.identity.normalizedSessionId,
      authenticatedConnectionCount: state.connectionCount,
      highestRecordedSourceSeq },
    predecessor: state.identity.runId === runId ? null
      : { runId: state.identity.runId, normalizedSessionId: state.identity.normalizedSessionId },
    workCommandIds,
    restoreSessionDirectory(root) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      verifyPrivateDirectory(root);
      const directory = resolve(root, "control-plane");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      verifyPrivateDirectory(directory);
      atomicPrivateWrite(resolve(directory, "control-plane-state.json"), JSON.stringify(checkpointState(records).state));
    },
  };
}

export function captureLegacyDurablePrpCheckpoint(contents: string, expected: {
  runId: string; runnerInstanceId: string; normalizedSessionId: string;
}, verifiedArtifact?: { version: string; digest: string }): DurablePrpCheckpoint {
  if (Buffer.byteLength(contents) > maxStateBytes) throw new Error("native_runner_checkpoint_invalid");
  const value: unknown = JSON.parse(contents);
  if (!isRecord(value) || !exactIdentity(value.identity) || !isStoredCoreState(value, value.identity)
    || value.identity.runId !== expected.runId || value.identity.runnerInstanceId !== expected.runnerInstanceId
    || value.identity.normalizedSessionId !== expected.normalizedSessionId
    || checkpointRunId(value) !== expected.runId || value.warmTransition
    || value.stagedRunAttachment && !stagedTargetActivated(value)) {
    throw nativeRunnerCheckpointError("native_runner_checkpoint_binding_mismatch");
  }
  const artifacts: Array<{ runnerVersion: string; runnerDigest: string }> = value.completedWarmTransition
    ? [value.completedWarmTransition.receipt]
    : Object.values(value.tickets).filter(ticket => ticket.usedAt !== null
      && Number.isFinite(Date.parse(ticket.usedAt))
      && canonicalJson(ticket.identity) === canonicalJson(value.identity));
  if (verifiedArtifact) artifacts.push({ runnerVersion: verifiedArtifact.version, runnerDigest: verifiedArtifact.digest });
  const artifact = artifacts[0];
  if (!artifact || typeof artifact.runnerVersion !== "string" || !artifact.runnerVersion
    || !runnerDigestPattern.test(artifact.runnerDigest)
    || artifacts.some(candidate => candidate.runnerVersion !== artifact.runnerVersion || candidate.runnerDigest !== artifact.runnerDigest)) {
    throw new Error("native_runner_checkpoint_artifact_unproven");
  }
  return decodeDurablePrpCheckpoint(captureCheckpoint(value, artifact.runnerVersion, artifact.runnerDigest).records);
}

export function inspectDurablePrpCheckpointRunner(contents: string): { version: string; digest: string } | null {
  try {
    const header = parseCheckpointHeader(contents);
    return { version: header.runnerVersion, digest: header.runnerDigest };
  } catch {
    return null;
  }
}

function parseCheckpointHeader(contents: string): Record<string, unknown> & {
  runnerVersion: string; runnerDigest: string;
  state: Record<string, unknown> & { identity: DurableRecoveryIdentity };
} {
  const header: unknown = JSON.parse(contents);
  if (!isRecord(header) || !["paperclip.runner.controller-checkpoint.v1", "paperclip.runner.controller-checkpoint.v2"].includes(String(header.schema))
    || typeof header.runnerVersion !== "string" || !header.runnerVersion
    || typeof header.runnerDigest !== "string" || !runnerDigestPattern.test(header.runnerDigest)
    || !isRecord(header.state) || !exactIdentity(header.state.identity)) throw new Error("native_runner_checkpoint_invalid");
  return { ...header, runnerVersion: header.runnerVersion, runnerDigest: header.runnerDigest,
    state: { ...header.state, identity: header.state.identity } };
}

/** Bounded header evidence for rollout policy, not permission to restore or attach.
 * Full restoration still validates every record through decodeDurablePrpCheckpoint. */
export function inspectDurablePrpCheckpointHeader(contents: string): DurableRecoveryIdentity | null {
  try {
    const header = parseCheckpointHeader(contents);
    if (header.schema !== "paperclip.runner.controller-checkpoint.v2"
      || header.state.checkpointEventPolicy !== "control-v1"
      || ![coreStateSchema, legacyCoreStateSchema, transitionCoreStateSchema, stagedCoreStateSchema].includes(String(header.state.schema))
      || (header.state.schema === stagedCoreStateSchema && !validStagedRunAttachment(header.state as unknown as StoredCoreState, true))) return null;
    return { ...header.state.identity };
  } catch { return null; }
}

/** Bounded checkpoint metadata inspection; never itself grants recovery authority. */
export function inspectStagedRunAttachmentHeader(contents: string): {
  attachment: Omit<StagedRunAttachment, "runAttachTemplate">; runnerVersion: string; runnerDigest: string;
  protocolIdentity: DurableRecoveryIdentity;
  phase: "source_bootstrap" | "attachment_queued" | "awaiting_result" | "prepared" | "activated" | "completed";
  receipt: DurableWarmRunTransition | null;
} | null {
  try {
    if (Buffer.byteLength(contents) > maxStateBytes) return null;
    const header = parseCheckpointHeader(contents), state = header.state as unknown as StoredCoreState;
    if (header.schema !== "paperclip.runner.controller-checkpoint.v2"
      || state.checkpointEventPolicy !== "control-v1" || !validStagedRunAttachment(state, true)
      || !state.stagedRunAttachment) return null;
    const transition = state.warmTransition;
    const completed = stagedTargetActivated(state) ? state.completedWarmTransition : undefined;
    const bound = transition ?? completed;
    if (bound) {
      const receipt = bound.receipt;
      const result = transition?.phase === "awaiting_result" ? transition.expectedResult : bound.command.result;
      const expected = warmTransitionReceipt(receipt.oldIdentity, bound.command, result!, receipt.oldAckedSourceSeq,
        { leaseId: receipt.leaseId, expiresAtUnixMs: receipt.leaseExpiresAtUnixMs, revocationEpoch: receipt.leaseRevocationEpoch },
        header.runnerVersion, header.runnerDigest);
      if (canonicalJson(expected) !== canonicalJson(receipt)) return null;
    }
    return { attachment: structuredClone(state.stagedRunAttachment), protocolIdentity: structuredClone(state.identity),
      phase: transition?.phase ?? (completed ? "completed" : state.stagedRunAttachment.commandId ? "attachment_queued" : "source_bootstrap"),
      receipt: bound ? structuredClone(bound.receipt) : null,
      runnerVersion: header.runnerVersion, runnerDigest: header.runnerDigest };
  } catch { return null; }
}

function checkpointState(records: ReadonlyMap<string, string>) {
  const header = parseCheckpointHeader(records.get("header") ?? "null");
  const read = (key: string): unknown => {
    const value = records.get(key);
    if (value === undefined) throw new Error("native_runner_checkpoint_incomplete");
    return JSON.parse(value);
  };
  const v2 = header.schema === "paperclip.runner.controller-checkpoint.v2";
  const keys = (prefix: string) => [...records.keys()].filter(key => key.startsWith(prefix))
    .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
  const commandKeys = v2 ? keys("command:") : header.commands;
  const eventKeys = v2 ? keys("event:") : header.events;
  if (!Array.isArray(commandKeys) || commandKeys.length > maxJournalCommands
    || !Array.isArray(eventKeys) || eventKeys.length > maxCommittedEventWindow
    || commandKeys.some(key => typeof key !== "string" || !/^command:\d+$/.test(key))
    || eventKeys.some(key => typeof key !== "string" || !/^event:\d+$/.test(key))
    || new Set(commandKeys).size !== commandKeys.length || new Set(eventKeys).size !== eventKeys.length) {
    throw new Error("native_runner_checkpoint_invalid");
  }
  if (header.hasRunAttachTemplatePart !== undefined && header.hasRunAttachTemplatePart !== true) {
    throw new Error("native_runner_checkpoint_invalid");
  }
  const hasAttachTemplatePart = header.hasRunAttachTemplatePart === true;
  if (hasAttachTemplatePart && (!v2 || header.state.runAttachTemplate !== undefined)) {
    throw new Error("native_runner_checkpoint_invalid");
  }
  const hasStagedTemplatePart = isRecord(header.state.stagedRunAttachment) && header.state.stagedRunAttachment.commandId === null;
  const cursor = v2 ? read("cursor") : header.state;
  if (!isRecord(cursor) || (v2 && (cursor.commandCount !== commandKeys.length || cursor.eventCount !== eventKeys.length
    || records.size !== commandKeys.length + eventKeys.length + 2 + (hasStagedTemplatePart ? 1 : 0) + (hasAttachTemplatePart ? 1 : 0)))) throw new Error("native_runner_checkpoint_incomplete");
  const state = { ...header.state, ackedSourceSeq: cursor.ackedSourceSeq, replayDeliveries: cursor.replayDeliveries,
    commands: commandKeys.map(read), committedEvents: eventKeys.map(read) } as unknown as StoredCoreState;
  if (hasAttachTemplatePart) {
    const template = read("run-attach-template");
    if (!isRecord(template)) throw new Error("native_runner_checkpoint_invalid");
    state.runAttachTemplate = template;
  }
  if (state.stagedRunAttachment?.commandId === null) {
    const template = read("staged-attachment-template");
    if (!isRecord(template)) throw new Error("native_runner_checkpoint_invalid");
    state.stagedRunAttachment = { ...state.stagedRunAttachment, runAttachTemplate: template };
  }
  if (!isStoredCoreState(state, header.state.identity)) throw new Error("native_runner_checkpoint_invalid");
  if (state.commands.some((command, index) => commandKeys[index] !== `command:${command.controllerSeq}`)
    || state.committedEvents.some((event, index) => eventKeys[index] !== `event:${event.sourceSeq}`)) {
    throw new Error("native_runner_checkpoint_invalid");
  }
  return { state, runnerVersion: header.runnerVersion, runnerDigest: header.runnerDigest };
}

export function decodeDurablePrpCheckpoint(records: ReadonlyMap<string, string>): DurablePrpCheckpoint {
  try {
    const decoded = checkpointState(records);
    return captureCheckpoint(decoded.state, decoded.runnerVersion, decoded.runnerDigest);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("native_runner_checkpoint_invalid", { cause: error });
    throw error;
  }
}

function isUnclaimedBootstrapState(state: StoredCoreState, expected: DurableRecoveryIdentity): boolean {
  const history = state.bootstrapHistory;
  return !(state.schema !== coreStateSchema || state.checkpointEventPolicy !== "control-v1"
      || canonicalJson(state.identity) !== canonicalJson(expected)
      || history?.schema !== "paperclip.runner.bootstrap-history.v1"
      || canonicalJson(history.originIdentity) !== canonicalJson(expected)
      || history.credentialsIssued !== 0 || history.adopted !== false
      || state.warmTransition || state.completedWarmTransition || state.stagedRunAttachment
      || state.compactedThroughControllerSeq !== undefined
      || state.connectionCount !== 0 || state.ackedSourceSeq !== 0 || state.committedEvents.length !== 0
      || state.freshBootstraps !== 0 || Object.keys(state.tickets).length !== 0
      || Object.keys(state.leases).length !== 0 || state.lastLeaseId !== null || state.lastLeaseExpiresAt !== null
      || Object.keys(state.commandDeliveryCounts).length !== 0 || state.replayDeliveries !== 0
      || state.duplicateCommandResults !== 0 || state.malformedFrames !== 0
      || state.commands.length !== 2 || state.commands[0]?.type !== "run.prepare"
      || state.commands[1]?.type !== "session.open"
      || state.commands.some(command => command.status !== "pending" || command.result !== null)
      || !state.runAttachTemplate || controllerJson(state.commands[0].payload) !== controllerJson(state.runAttachTemplate));
}

export function inspectUnclaimedBootstrapCheckpoint(
  records: ReadonlyMap<string, string>, expected: DurableRecoveryIdentity,
): { fingerprint: string; runnerVersion: string; runnerDigest: string } | null {
  try {
    const expectedSize = 4 + (records.has("run-attach-template") ? 1 : 0);
    if (records.size !== expectedSize || [...records.values()].reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) > 8 * 1024 * 1024) return null;
    const { state, runnerVersion, runnerDigest } = checkpointState(records);
    if (!isUnclaimedBootstrapState(state, expected)) return null;
    const canonicalRecords = captureCheckpoint(state, runnerVersion, runnerDigest).records;
    return { runnerVersion, runnerDigest, fingerprint: `sha256:${createHash("sha256")
      .update(canonicalJson([...canonicalRecords].sort(([left], [right]) => left.localeCompare(right)))).digest("hex")}` };
  } catch { return null; }
}

function isUnauthenticatedControlPlaneBase(state: StoredCoreState, expected: Partial<DurableRecoveryIdentity>): boolean {
  const history = state.bootstrapHistory;
  const matches = (candidate: DurableRecoveryIdentity | undefined) => candidate !== undefined
    && (Object.keys(expected) as Array<keyof DurableRecoveryIdentity>).every(key => candidate[key] === expected[key]);
  return !(state.schema !== coreStateSchema || state.checkpointEventPolicy !== "control-v1"
      || !expected.runId || !matches(state.identity)
      || history?.schema !== "paperclip.runner.bootstrap-history.v1"
      || canonicalJson(history.originIdentity) !== canonicalJson(state.identity)
      || history.adopted !== false
      || state.warmTransition || state.completedWarmTransition || state.stagedRunAttachment
      || state.compactedThroughControllerSeq !== undefined
      || state.connectionCount !== 0 || state.ackedSourceSeq !== 0 || state.committedEvents.length !== 0
      || Object.values(state.tickets).some(ticket => ticket.usedAt !== null || ticket.warmTransitionId !== undefined)
      || Object.keys(state.leases).length !== 0 || state.lastLeaseId !== null || state.lastLeaseExpiresAt !== null
      || state.replayDeliveries !== 0 || state.duplicateCommandResults !== 0
      || Object.keys(state.commandDeliveryCounts).length !== 0
      || state.commands.some(command => command.status !== "pending" || command.result !== null));
}

function isUnauthenticatedBootstrapState(state: StoredCoreState, expected: Partial<DurableRecoveryIdentity>): boolean {
  return isUnauthenticatedControlPlaneBase(state, expected)
    && state.commands.length >= 2 && state.commands[0]?.type === "run.prepare"
    && state.commands[1]?.type === "session.open";
}

function isUnauthenticatedContinuationState(state: StoredCoreState, expected: Partial<DurableRecoveryIdentity>): boolean {
  return isUnauthenticatedControlPlaneBase(state, expected)
    && (state.commands.length === 0
      || (state.commands.length === 1 && state.commands[0]?.type === "run.attach")
      || (state.commands.length === 2
        && state.commands[0]?.type === "run.prepare"
        && state.commands[1]?.type === "session.open"));
}

export function inspectUnauthenticatedBootstrapCheckpoint(
  records: ReadonlyMap<string, string>, expected: Partial<DurableRecoveryIdentity>,
): boolean {
  try {
    if ([...records.values()].reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) > 8 * 1024 * 1024) return false;
    return isUnauthenticatedBootstrapState(checkpointState(records).state, expected);
  } catch { return false; }
}

export function inspectUnauthenticatedContinuationCheckpoint(
  records: ReadonlyMap<string, string>, expected: Partial<DurableRecoveryIdentity>,
): boolean {
  try {
    if ([...records.values()].reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) > 8 * 1024 * 1024) return false;
    return isUnauthenticatedContinuationState(checkpointState(records).state, expected);
  } catch { return false; }
}

export function inspectUnclaimedBootstrapState(
  contents: string, expected: DurableRecoveryIdentity, verifiedArtifact: { version: string; digest: string },
): ReturnType<typeof inspectUnclaimedBootstrapCheckpoint> {
  try {
    if (Buffer.byteLength(contents) > 8 * 1024 * 1024) return null;
    const state: unknown = JSON.parse(contents);
    if (!isStoredCoreState(state, expected) || !isUnclaimedBootstrapState(state, expected)) return null;
    return inspectUnclaimedBootstrapCheckpoint(captureLegacyDurablePrpCheckpoint(contents, expected, verifiedArtifact).records, expected);
  } catch { return null; }
}

export interface RunnerProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunnerProcessHandle {
  child: {
    pid?: number;
    exitCode: number | null;
    signalCode?: NodeJS.Signals | null;
    kill(signal?: NodeJS.Signals | number): boolean;
  };
  completion: Promise<RunnerProcessResult>;
  processGroupId?: number | null;
  startedAt?: string;
  isExitConfirmed?(): boolean;
  /** Relaunches the same immutable process specification with a fresh ticket. */
  restart?: ((ticket: string) => RunnerProcessHandle) | null;
}

export type RunnerProcessConnection =
  | { mode: "external" }
  | { mode: "connect"; connectUrl: string; caBundlePath?: string }
  | {
      mode: "listen";
      listenAddress: "0.0.0.0" | "127.0.0.1";
      listenPort: number;
      listenPath: string;
    };

export interface RunnerProcessLaunchSpec {
  /** Structured data for process owners. Plugins never receive the shell specification. */
  nativeRunner?: Omit<Parameters<typeof spawnRunner>[0], "processLauncher" | "runnerBinaryPath" | "environment" | "connectUrl">;
  command: string;
  args: readonly string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  /** True while the launched Runner holds an authenticated connection to its control plane. */
  isRunnerConnected?: () => boolean;
  refreshBootstrapTicket?: () => Promise<string>;
}

function domainDigest(domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHash("sha256")
    .update(domain)
    .update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function domainHmac(
  key: Buffer,
  domain: string,
  parts: readonly Buffer[],
): Buffer {
  const digest = createHmac("sha256", key)
    .update(domain)
    .update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function credentialMaterial(token: string): {
  credentialId: string;
  authKey: Buffer;
} {
  const bytes = Buffer.from(token);
  return {
    credentialId: `sha256:${domainDigest("paperclip-runner-credential-id-v1", [bytes]).toString("hex")}`,
    authKey: domainDigest("paperclip-runner-auth-key-v1", [bytes]),
  };
}

const MAX_CONTROLLER_JSON_NODES = maxCommandBytes;

function canonicalJson(
  value: unknown,
  ancestors = new WeakSet<object>(),
  state = { nodes: 0, maxNodes: MAX_RUNNER_INPUT_JSON_NODES },
  depth = 0,
  maxDepth = MAX_CANONICAL_JSON_DEPTH,
): string {
  state.nodes += 1;
  if (
    depth > maxDepth ||
    state.nodes > state.maxNodes
  ) {
    throw new Error("durable_prp_canonical_json_too_large");
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value) ?? "null";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new Error("durable_prp_canonical_json_invalid");
    return JSON.stringify(value) ?? "null";
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    throw new Error("durable_prp_canonical_json_invalid");
  }
  const prototype = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  ) {
    throw new Error("durable_prp_canonical_json_invalid");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const entries: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
          throw new Error("durable_prp_canonical_json_invalid");
        }
        entries.push(canonicalJson(value[index], ancestors, state, depth + 1, maxDepth));
      }
      return `[${entries.join(",")}]`;
    }
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors, state, depth + 1, maxDepth)}`,
      )
      .join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

export const durableRecoveryInternals = Object.freeze({
  canonicalJson,
  controllerJson: (value: unknown) => controllerJson(value),
  captureCheckpoint: (state: DurablePrpControlPlaneStore["state"], runnerVersion: string, runnerDigest: string,
    cache?: CheckpointRecordCache) => captureCheckpoint(state, runnerVersion, runnerDigest, cache),
  createCheckpointRecordCache: () => new CheckpointRecordCache(),
});

function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function controllerJson(value: unknown): string {
  return canonicalJson(value, new WeakSet<object>(), { nodes: 0, maxNodes: MAX_CONTROLLER_JSON_NODES });
}

function envelopeJson(value: unknown): string {
  return canonicalJson(
    value,
    new WeakSet<object>(),
    { nodes: 0, maxNodes: MAX_CONTROLLER_JSON_NODES },
    0,
    MAX_ENVELOPE_CANONICAL_JSON_DEPTH,
  );
}

function controllerDigest(value: unknown): string {
  return createHash("sha256").update(controllerJson(value)).digest("hex");
}

export function runAttachToolCatalogByteLimit(reservedBytes = 0): number {
  return maxCommandBytes - RUN_ATTACH_ENVELOPE_BYTES - Math.max(0, reservedBytes);
}

export function runAttachToolCatalogBytes(authorizedTools: Record<string, unknown>): number {
  return Buffer.byteLength(controllerJson(authorizedTools), "utf8");
}

export function runAttachToolCatalogFits(authorizedTools: Record<string, unknown>, reservedBytes = 0): boolean {
  try {
    return runAttachToolCatalogBytes(authorizedTools) <= runAttachToolCatalogByteLimit(reservedBytes);
  } catch {
    return false;
  }
}

function matchesSemanticInputDigest(input: unknown, digest: unknown): boolean {
  try {
    // Wire integrity covers the complete input, including protected fields.
    // Receipt redaction can erase those differences and has a separate hash.
    return digest === `sha256:${canonicalDigest(input)}`;
  } catch {
    // Canonicalization bounds must keep the same permanent integrity fence.
    // Never attach an input-derived error or payload to the diagnostic.
    return false;
  }
}

function exactIdentity(value: unknown): value is DurableRecoveryIdentity {
  return (
    isRecord(value) &&
    Object.keys(value).sort().join(",") ===
      "environmentLeaseId,itemId,normalizedSessionId,runId,runnerInstanceId,turnId" &&
    Object.values(value).every(
      (field) => typeof field === "string" && stableIdPattern.test(field),
    )
  );
}

function warmTransitionReceipt(
  identity: DurableRecoveryIdentity,
  command: DurableRecoveryCoreCommand,
  result: Record<string, unknown>,
  ackedSourceSeq: number,
  lease: Pick<
    ConnectionLeaseRecord,
    "leaseId" | "expiresAtUnixMs" | "revocationEpoch"
  >,
  runnerVersion: string,
  runnerDigest: string,
): DurableWarmRunTransition {
  const boundary = command.payload.paperclipNextAuthority;
  if (
    !exactIdentity(identity) ||
    !isRecord(boundary) ||
    !exactIdentity(boundary.identity) ||
    !isRecord(boundary.connection) ||
    boundary.identity.runId === identity.runId ||
    boundary.identity.runnerInstanceId !== identity.runnerInstanceId ||
    boundary.identity.environmentLeaseId !== identity.environmentLeaseId ||
    boundary.identity.normalizedSessionId !== identity.normalizedSessionId ||
    command.type !== "run.attach" ||
    result.status !== "completed" ||
    result.commandId !== command.commandId ||
    result.commandType !== command.type ||
    result.controllerSeq !== command.controllerSeq ||
    !stableIdPattern.test(runnerVersion) ||
    !runnerDigestPattern.test(runnerDigest) ||
    !stableIdPattern.test(lease.leaseId) ||
    !Number.isSafeInteger(lease.expiresAtUnixMs) ||
    lease.expiresAtUnixMs <= 0 ||
    !Number.isSafeInteger(lease.revocationEpoch) ||
    lease.revocationEpoch < 0 ||
    !Number.isSafeInteger(ackedSourceSeq) ||
    ackedSourceSeq < 0
  ) {
    throw new Error("Warm run transition binding is invalid.");
  }
  const body = {
    schema: "paperclip.runner.warm-transition.v1" as const,
    oldIdentity: structuredClone(identity),
    newIdentity: structuredClone(boundary.identity),
    commandId: command.commandId,
    controllerSeq: command.controllerSeq,
    // Rust's closed Command representation serializes these optional fields
    // from the sanitized wire command it received.
    commandFingerprint: controllerDigest({
      ...wireCommand(command),
      deadlineAt: null,
      precondition: null,
    }),
    resultDigest: canonicalDigest(result),
    oldAckedSourceSeq: ackedSourceSeq,
    connection: structuredClone(boundary.connection),
    runnerVersion,
    runnerDigest,
    leaseId: lease.leaseId,
    leaseExpiresAtUnixMs: lease.expiresAtUnixMs,
    leaseRevocationEpoch: lease.revocationEpoch,
  };
  return { ...body, transitionId: canonicalDigest(body) };
}

function validStoredWarmTransition(state: StoredCoreState): boolean {
  const transition = state.warmTransition;
  if (!transition) return state.schema === coreStateSchema || state.schema === legacyCoreStateSchema || (state.schema === stagedCoreStateSchema && validStagedRunAttachment(state));
  if (
    (state.schema !== transitionCoreStateSchema && state.schema !== stagedCoreStateSchema) ||
    !["awaiting_result", "prepared", "activated"].includes(transition.phase) ||
    !isRecord(transition.receipt) ||
    !isRecord(transition.command) ||
    (transition.phase === "awaiting_result"
      ? transition.command.status !== "pending" ||
        transition.command.result !== null ||
        !isRecord(transition.expectedResult)
      : transition.command.status !== "completed" ||
        !transition.command.result ||
        transition.expectedResult !== undefined)
  )
    return false;
  const lease = state.leases[transition.credentialId];
  if (!lease) return false;
  try {
    const expected = warmTransitionReceipt(
      transition.receipt.oldIdentity,
      transition.command,
      (transition.phase === "awaiting_result"
        ? transition.expectedResult
        : transition.command.result)!,
      transition.receipt.oldAckedSourceSeq,
      lease,
      transition.receipt.runnerVersion,
      transition.receipt.runnerDigest,
    );
    return (
      runnerDigestPattern.test(expected.runnerDigest) &&
      canonicalJson(expected) === canonicalJson(transition.receipt) &&
      canonicalJson(state.identity) ===
        canonicalJson(
          transition.phase === "activated"
            ? expected.newIdentity
            : expected.oldIdentity,
        ) &&
      (transition.phase === "activated" ||
        (state.ackedSourceSeq === expected.oldAckedSourceSeq &&
          controllerJson(
            state.commands.find(
              (command) => command.commandId === expected.commandId,
            ),
          ) === controllerJson(transition.command)))
    );
  } catch {
    return false;
  }
}

function eventSchemaIssuePaths(issues: readonly { path?: unknown }[] | undefined): string {
  const paths = [...new Set((issues ?? []).map(issue => typeof issue.path === "string" ? issue.path : "")
    .map(path => path.replace(/[^A-Za-z0-9_./-]/g, "_").slice(0, 80)).filter(Boolean))];
  return paths.length ? paths.slice(0, 3).join(",") : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function semanticToolCommandId(runId: string, callId: string): string {
  return `command_tool_${createHash("sha256").update(`${runId}\0${callId}`).digest("hex").slice(0, 32)}`;
}

function semanticInputCommandId(
  event: DurableRecoveryCommittedEvent,
  runId: string,
): string | null {
  if (
    event.eventType !== "semantic_tool.input" &&
    event.eventType !== "mcp_app.tool_input"
  ) {
    return null;
  }
  const envelope = event.envelope;
  const body =
    isRecord(envelope.payload) && isRecord(envelope.payload.payload)
      ? envelope.payload.payload
      : {};
  const semantic = isRecord(body.semantic_tool) ? body.semantic_tool : {};
  if (typeof semantic.callId !== "string") return null;
  return semanticToolCommandId(runId, semantic.callId);
}

function commandEvictionPlan(
  state: StoredCoreState,
  targetLength: number,
): {
  commandIndices: number[];
  eventIndices: number[];
  highestEvictedSeq: number;
} | null {
  const needed = state.commands.length - targetLength;
  if (needed <= 0) {
    return { commandIndices: [], eventIndices: [], highestEvictedSeq: 0 };
  }
  const firstPending = state.commands.findIndex(
    (command) => command.status === "pending",
  );
  const scanLimit = firstPending < 0 ? state.commands.length : firstPending;
  if (scanLimit < needed) return null;

  const latestRunPrepare = state.commands.findLast(
    (command) => command.type === "run.prepare",
  );
  const latestRunAttach = state.commands.findLast(
    (command) => command.type === "run.attach",
  );
  const latestCompletedTurnStart = state.commands.findLast(
    (command) => command.type === "turn.start" && command.status === "completed",
  );
  const protectedCommandIds = new Set<string>();
  if (latestRunPrepare) protectedCommandIds.add(latestRunPrepare.commandId);
  if (latestRunAttach) protectedCommandIds.add(latestRunAttach.commandId);
  if (latestCompletedTurnStart) {
    protectedCommandIds.add(latestCompletedTurnStart.commandId);
  }
  if (state.stagedRunAttachment?.commandId) {
    protectedCommandIds.add(state.stagedRunAttachment.commandId);
  }
  if (state.warmTransition?.command.commandId) {
    protectedCommandIds.add(state.warmTransition.command.commandId);
  }

  let pairedInputIndicesByCommandId: Map<string, number[]> | null = null;
  const getPairedInputIndices = (commandId: string): number[] => {
    if (pairedInputIndicesByCommandId === null) {
      pairedInputIndicesByCommandId = new Map();
      for (let eventIndex = 0; eventIndex < state.committedEvents.length; eventIndex += 1) {
        const derivedId = semanticInputCommandId(
          state.committedEvents[eventIndex]!,
          state.identity.runId,
        );
        if (derivedId === null) continue;
        const list = pairedInputIndicesByCommandId.get(derivedId);
        if (list) list.push(eventIndex);
        else pairedInputIndicesByCommandId.set(derivedId, [eventIndex]);
      }
    }
    return pairedInputIndicesByCommandId.get(commandId) ?? [];
  };

  const commandIndices: number[] = [];
  const eventIndexSet = new Set<number>();
  let highestEvictedSeq = 0;

  for (let index = 0; index < scanLimit && commandIndices.length < needed; index += 1) {
    const command = state.commands[index]!;
    if (
      command.status === "pending" ||
      isIndeterminateCommandResult(command) ||
      retirementCommandTypes.has(command.type) ||
      protectedCommandIds.has(command.commandId)
    ) {
      continue;
    }
    if (command.type === "semantic_tool.result") {
      if (command.status !== "completed" || command.payload.operationId === "paperclip_finish") continue;
      const pairedEvents = getPairedInputIndices(command.commandId);
      if (
        pairedEvents.some((eventIndex) =>
          unsettledSemanticInput(state.committedEvents[eventIndex]!, state),
        )
      ) {
        continue;
      }
      for (const eventIndex of pairedEvents) eventIndexSet.add(eventIndex);
    }
    commandIndices.push(index);
    if (command.controllerSeq > highestEvictedSeq) {
      highestEvictedSeq = command.controllerSeq;
    }
  }

  if (commandIndices.length < needed) return null;
  return {
    commandIndices,
    eventIndices: [...eventIndexSet].sort((left, right) => right - left),
    highestEvictedSeq,
  };
}

function expiredSemanticCallKey(callId: string, operationId: string): string {
  return `${callId}\0${operationId}`;
}

function expiredCallsFromDiagnostic(
  event: DurableRecoveryCommittedEvent,
  identity: DurableRecoveryIdentity,
): Array<{ callId: string; operationId: string }> {
  if (event.eventType !== "harness.diagnostic") return [];
  const envelope = event.envelope;
  const header = envelope.payload;
  if (!isRecord(header) || !isRecord(header.payload)) return [];
  if (
    (header.runId !== undefined && header.runId !== identity.runId) ||
    (header.normalizedSessionId !== undefined && header.normalizedSessionId !== identity.normalizedSessionId)
  ) {
    return [];
  }
  const body = header.payload;
  if (body.code !== "semantic_tool_result_expired" || !Array.isArray(body.calls)) return [];
  const calls: Array<{ callId: string; operationId: string }> = [];
  for (const entry of body.calls) {
    if (isRecord(entry) && typeof entry.callId === "string" && typeof entry.operationId === "string") {
      calls.push({ callId: entry.callId, operationId: entry.operationId });
    }
  }
  return calls;
}

function expiredSemanticCallMap(
  committedEvents: readonly DurableRecoveryCommittedEvent[],
  identity: DurableRecoveryIdentity,
): Map<string, number> {
  const expired = new Map<string, number>();
  for (const event of committedEvents) {
    for (const call of expiredCallsFromDiagnostic(event, identity)) {
      const key = expiredSemanticCallKey(call.callId, call.operationId);
      const previous = expired.get(key) ?? -1;
      if (event.sourceSeq > previous) expired.set(key, event.sourceSeq);
    }
  }
  return expired;
}

function isActiveExpiredSemanticAnchor(
  event: DurableRecoveryCommittedEvent,
  state: Pick<StoredCoreState, "identity" | "commands" | "committedEvents">,
  expiredCalls: ReadonlyMap<string, number>,
  context?: EvictionCandidateContext,
): boolean {
  const expiredEntries = expiredCallsFromDiagnostic(event, state.identity);
  if (expiredEntries.length === 0) return false;
  const expiredKeys = new Set(expiredEntries.map((entry) => expiredSemanticCallKey(entry.callId, entry.operationId)));
  if (
    context?.activeSemanticCallKeys &&
    expiredEntries.some((entry) =>
      context.activeSemanticCallKeys!.has(expiredSemanticCallKey(entry.callId, entry.operationId)),
    )
  ) {
    return true;
  }
  if (
    context?.activeSemanticCommandIds &&
    expiredEntries.some((entry) =>
      context.activeSemanticCommandIds!.has(semanticToolCommandId(state.identity.runId, entry.callId)),
    )
  ) {
    return true;
  }
  for (const candidate of state.committedEvents) {
    if (candidate.sourceSeq >= event.sourceSeq) continue;
    if (candidate.eventType !== "semantic_tool.input" && candidate.eventType !== "mcp_app.tool_input") continue;
    const body = isRecord(candidate.envelope.payload) && isRecord(candidate.envelope.payload.payload)
      ? candidate.envelope.payload.payload
      : {};
    const semantic = isRecord(body.semantic_tool) ? body.semantic_tool : {};
    if (typeof semantic.callId === "string" && typeof semantic.operationId === "string") {
      if (expiredKeys.has(expiredSemanticCallKey(semantic.callId, semantic.operationId))) return true;
    }
  }
  return state.commands.some(
    (command) =>
      command.type === "semantic_tool.result" &&
      command.status !== "completed" &&
      typeof command.payload.callId === "string" &&
      typeof command.payload.operationId === "string" &&
      expiredKeys.has(expiredSemanticCallKey(command.payload.callId, command.payload.operationId)) &&
      isExpiredSemanticCommand(command, state, expiredCalls),
  );
}

function isExpiredSemanticCommand(
  command: DurableRecoveryCoreCommand,
  state: Pick<StoredCoreState, "identity" | "committedEvents">,
  expiredCalls: ReadonlyMap<string, number>,
): boolean {
  if (command.type !== "semantic_tool.result" || command.status === "completed") return false;
  const callId = command.payload.callId;
  const operationId = command.payload.operationId;
  if (typeof callId !== "string" || typeof operationId !== "string") return false;
  const expiredSeq = expiredCalls.get(expiredSemanticCallKey(callId, operationId));
  if (expiredSeq === undefined) return false;
  try {
    const expectedCorrelation = {
      runId: state.identity.runId,
      normalizedSessionId: state.identity.normalizedSessionId,
      turnId: state.identity.turnId,
      itemId: state.identity.itemId,
    };
    if (canonicalJson(command.payload.correlation) !== canonicalJson(expectedCorrelation)) {
      return false;
    }
  } catch {
    return false;
  }
  const sourceEventId = command.payload.sourceEventId;
  if (typeof sourceEventId === "string") {
    const inputEvent = state.committedEvents.find((candidate) => candidate.sourceEventId === sourceEventId);
    if (inputEvent && inputEvent.sourceSeq >= expiredSeq) return false;
  }
  return true;
}

function unsettledSemanticInput(
  event: DurableRecoveryCommittedEvent,
  state: Pick<StoredCoreState, "identity" | "commands"> & { committedEvents?: readonly DurableRecoveryCommittedEvent[] },
  expiredCalls?: ReadonlyMap<string, number>,
): boolean {
  if (
    event.eventType !== "semantic_tool.input" &&
    event.eventType !== "mcp_app.tool_input"
  )
    return false;
  try {
    const envelope = event.envelope;
    const body =
      isRecord(envelope.payload) && isRecord(envelope.payload.payload)
        ? envelope.payload.payload
        : {};
    const semantic = isRecord(body.semantic_tool) ? body.semantic_tool : {};
    const correlation = semantic.correlation;
    const expectedCorrelation = {
      runId: state.identity.runId,
      normalizedSessionId: state.identity.normalizedSessionId,
      turnId: state.identity.turnId,
      itemId: state.identity.itemId,
    };
    if (
      typeof semantic.callId !== "string" ||
      typeof semantic.operationId !== "string" ||
      canonicalJson(correlation) !== canonicalJson(expectedCorrelation)
    )
      return true;
    const expired = expiredCalls ?? expiredSemanticCallMap(state.committedEvents ?? [], state.identity);
    const expiredSeq = expired.get(expiredSemanticCallKey(semantic.callId, semantic.operationId));
    if (expiredSeq !== undefined && expiredSeq > event.sourceSeq) return false;
    const commandId = semanticToolCommandId(state.identity.runId, semantic.callId);
    const command = state.commands.find(
      (candidate) => candidate.commandId === commandId,
    );
    if (
      !command ||
      command.type !== "semantic_tool.result" ||
      command.status !== "completed" ||
      !isRecord(command.result) ||
      command.result.status !== "completed" ||
      command.result.commandId !== commandId ||
      command.result.controllerSeq !== command.controllerSeq ||
      command.result.commandType !== command.type
    )
      return true;
    return (
      command.payload.callId !== semantic.callId ||
      command.payload.operationId !== semantic.operationId ||
      command.payload.sourceEventId !== event.sourceEventId ||
      command.payload.sourceEventType !== event.eventType ||
      canonicalJson(command.payload.correlation) !==
        canonicalJson(expectedCorrelation) ||
      (command.payload.inputDigest === undefined
        ? canonicalJson(command.payload.input) !== canonicalJson(semantic.input)
        : command.payload.inputDigest !== canonicalDigest(semantic.input)
          || (command.payload.input !== undefined
            && canonicalJson(command.payload.input) !== canonicalJson(semantic.input)))
    );
  } catch {
    // Malformed retained evidence cannot establish settled authority, and
    // must not throw past the caller's bounded process-containment path.
    return true;
  }
}

function stagedCommandMatches(staged: Pick<StagedRunAttachment, "targetIdentity" | "templateDigest" | "commandId">, command: DurableRecoveryCoreCommand): boolean {
  if (command.type !== "run.attach" || command.commandId !== staged.commandId) return false;
  const { paperclipNextAuthority, ...template } = command.payload;
  return isRecord(paperclipNextAuthority)
    && controllerJson(paperclipNextAuthority.identity) === controllerJson(staged.targetIdentity)
    && `sha256:${controllerDigest(template)}` === staged.templateDigest;
}

function stagedAttachmentTemplate(state: StoredCoreState): Record<string, unknown> | null {
  const staged = state.stagedRunAttachment;
  if (!staged) return null;
  if (staged.commandId === null) return staged.runAttachTemplate ?? null;
  const command = state.commands?.find(command => command.commandId === staged.commandId)
    ?? state.warmTransition?.command ?? state.completedWarmTransition?.command;
  if (!command || !stagedCommandMatches(staged, command)) return null;
  const { paperclipNextAuthority: _authority, ...template } = command.payload;
  return template;
}

function stagedTargetActivated(state: StoredCoreState): boolean {
  const staged = state.stagedRunAttachment, completed = state.completedWarmTransition;
  return !!staged && !state.warmTransition && !!completed
    && canonicalJson(state.identity) === canonicalJson(staged.targetIdentity)
    && completed.receipt.commandId === staged.commandId
    && canonicalJson(completed.receipt.oldIdentity) === canonicalJson(staged.sourceIdentity)
    && canonicalJson(completed.receipt.newIdentity) === canonicalJson(staged.targetIdentity)
    && stagedCommandMatches(staged, completed.command);
}

function validStagedRunAttachment(state: StoredCoreState, headerOnly = false): boolean {
  const staged = state.stagedRunAttachment;
  if (staged === undefined) return state.schema !== stagedCoreStateSchema;
  if (!(state.schema === stagedCoreStateSchema && isRecord(staged)
    && Object.keys(staged).sort().join(",") === (headerOnly || staged.commandId !== null ? "commandId,sourceIdentity,targetIdentity,templateDigest" : "commandId,runAttachTemplate,sourceIdentity,targetIdentity,templateDigest")
    && exactIdentity(staged.sourceIdentity) && exactIdentity(staged.targetIdentity)
    && staged.sourceIdentity.runId !== staged.targetIdentity.runId
    && ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"].every(key =>
      staged.sourceIdentity[key as keyof DurableRecoveryIdentity] === staged.targetIdentity[key as keyof DurableRecoveryIdentity])
    && /^sha256:[0-9a-f]{64}$/.test(staged.templateDigest)
    && (headerOnly || staged.commandId !== null || (isRecord(staged.runAttachTemplate) && isRecord(staged.runAttachTemplate.provider)
      && staged.runAttachTemplate.paperclipNextAuthority === undefined
      && `sha256:${controllerDigest(staged.runAttachTemplate)}` === staged.templateDigest
      && Buffer.byteLength(JSON.stringify(staged.runAttachTemplate)) <= maxCommandBytes))
    && (staged.commandId === null || (typeof staged.commandId === "string" && stableIdPattern.test(staged.commandId))))) return false;
  const sourceCurrent = canonicalJson(state.identity) === canonicalJson(staged.sourceIdentity);
  if (!sourceCurrent && canonicalJson(state.identity) !== canonicalJson(staged.targetIdentity)) return false;
  if (state.warmTransition) {
    const transition = state.warmTransition;
    return staged.commandId !== null && stagedCommandMatches(staged, transition.command)
      && canonicalJson(transition.receipt.oldIdentity) === canonicalJson(staged.sourceIdentity)
      && canonicalJson(transition.receipt.newIdentity) === canonicalJson(staged.targetIdentity)
      && (sourceCurrent ? transition.phase !== "activated" : transition.phase === "activated");
  }
  if (!sourceCurrent) return stagedTargetActivated(state);
  if (staged.commandId === null) return true;
  // Header-only inspection cannot certify the separate command record. Full
  // restoration below requires its exact tuple, payload and command ID.
  return !Array.isArray(state.commands) || state.commands.some(command => stagedCommandMatches(staged, command));
}

/** Inspection is evidence only; the caller still owns recovery authorization. */
export function inspectStagedRunAttachment(state: unknown, expectedTarget?: DurableRecoveryIdentity): StagedRunAttachment | null {
  try {
    if (!isRecord(state) || !exactIdentity(state.identity) || !isStoredCoreState(state, state.identity)
      || !state.stagedRunAttachment || (expectedTarget && canonicalJson(state.stagedRunAttachment.targetIdentity) !== canonicalJson(expectedTarget))) return null;
    const template = stagedAttachmentTemplate(state);
    return template ? { ...structuredClone(state.stagedRunAttachment), runAttachTemplate: structuredClone(template) } : null;
  } catch { return null; }
}

export type ReconcilableSuspendReceipt =
  | { ok: true; kind: "settled" }
  | {
      ok: true;
      kind: "fence";
      fenceSource: "pendingTerminalDelivery" | "pendingProviderCleanup";
      fenceCommandId: string;
      fenceControllerSeq: number;
      cursorSeq: number;
      trailingCommands: DurableRecoveryCoreCommand[];
    }
  | { ok: false; reason: string };

const EXECUTION_INDETERMINATE_CODE = "execution_indeterminate";

function normalizedErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * True for a trailing `command_resume_probe_*` `runner.drain` command with an
 * empty payload and a verified, non-indeterminate `status: "failed"` result.
 */
export function isDefinitivelyFailedRecoveryProbeDrainCommand(
  command: Record<string, unknown>,
): boolean {
  if (
    command.type !== "runner.drain" ||
    command.status !== "failed" ||
    typeof command.commandId !== "string" ||
    !command.commandId.startsWith("command_resume_probe_") ||
    (command.payload !== undefined &&
      (!isRecord(command.payload) || Object.keys(command.payload).length !== 0)) ||
    !isRecord(command.result)
  ) {
    return false;
  }
  const outer = command.result;
  if (outer.status !== undefined && outer.status !== "failed") return false;
  if (outer.commandId !== undefined && outer.commandId !== command.commandId) return false;
  if (outer.commandType !== undefined && outer.commandType !== "runner.drain") return false;
  if (outer.controllerSeq !== undefined && outer.controllerSeq !== command.controllerSeq) return false;
  const inner = isRecord(outer.result) ? outer.result : null;
  const outerCode = normalizedErrorCode(outer.code);
  const innerCode = normalizedErrorCode(inner?.code);
  if (
    outerCode === EXECUTION_INDETERMINATE_CODE ||
    innerCode === EXECUTION_INDETERMINATE_CODE
  ) {
    return false;
  }
  const rawCode = typeof inner?.code === "string"
    ? inner.code
    : typeof outer.code === "string"
      ? outer.code
      : null;
  return normalizedErrorCode(rawCode) !== null;
}

/**
 * Validate whether a Runner durable state and its controller journal hold
 * either a fully settled suspension or an exact reconcilable `runner.suspend`
 * fence (`pendingTerminalDelivery` or `pendingProviderCleanup`), including
 * interrupted cleanup `turn.stop` attempts saved after `lifecycle = "ready"`
 * and unexecuted or definitively failed trailing pre-turn recovery maintenance probes.
 */
export function inspectReconcilableSuspendReceiptState(input: {
  runnerState: unknown;
  controlPlaneState: unknown;
  expectedIdentity?: DurableRecoveryIdentity;
  allowPendingProviderCleanup?: boolean;
  allowReadyCleanupWindow?: boolean;
  allowTrailingRecoveryProbes?: boolean;
}): ReconcilableSuspendReceipt {
  const {
    runnerState,
    controlPlaneState,
    expectedIdentity,
    allowPendingProviderCleanup = false,
    allowReadyCleanupWindow = false,
    allowTrailingRecoveryProbes = false,
  } = input;
  if (!isRecord(runnerState) || !isRecord(controlPlaneState)) {
    return { ok: false, reason: "invalid_state_record" };
  }
  if (expectedIdentity !== undefined) {
    const runnerIdentity = {
      runnerInstanceId: runnerState.runnerInstanceId,
      environmentLeaseId: runnerState.environmentLeaseId,
      runId: runnerState.runId,
      normalizedSessionId: runnerState.normalizedSessionId,
      turnId: runnerState.turnId,
      itemId: runnerState.itemId,
    };
    if (
      runnerState.schema !== "paperclip.runner.durable.state.v1" ||
      !exactIdentity(runnerIdentity) ||
      canonicalJson(runnerIdentity) !== canonicalJson(expectedIdentity)
    ) {
      return { ok: false, reason: "identity_mismatch" };
    }
  }
  if (
    !Array.isArray(runnerState.outbox) ||
    runnerState.outbox.length !== 0 ||
    runnerState.warmTransition != null ||
    controlPlaneState.warmTransition != null
  ) {
    return { ok: false, reason: "runner_unsettled" };
  }
  const hasTerminal = runnerState.pendingTerminalDelivery != null;
  const hasCleanup = runnerState.pendingProviderCleanup != null;
  if (!hasTerminal && !hasCleanup) {
    return runnerState.lifecycle === "suspended"
      ? { ok: true, kind: "settled" }
      : { ok: false, reason: "lifecycle_not_suspended" };
  }
  if (hasTerminal && hasCleanup) {
    return { ok: false, reason: "conflicting_suspend_fences" };
  }
  if (hasCleanup && !allowPendingProviderCleanup) {
    return { ok: false, reason: "provider_cleanup_not_allowed" };
  }
  const readyCleanup = hasCleanup && allowReadyCleanupWindow && runnerState.lifecycle === "ready";
  if (runnerState.lifecycle !== "suspended" && !readyCleanup) {
    return { ok: false, reason: "lifecycle_unsettled" };
  }
  const pending = hasTerminal ? runnerState.pendingTerminalDelivery : runnerState.pendingProviderCleanup;
  if (
    !isRecord(pending) ||
    pending.commandType !== "runner.suspend" ||
    pending.lifecycle !== "suspended" ||
    typeof pending.commandId !== "string" ||
    !pending.commandId ||
    !Number.isSafeInteger(pending.controllerSeq) ||
    Number(pending.controllerSeq) <= 0
  ) {
    return { ok: false, reason: "fence_invalid" };
  }
  const fenceSeq = Number(pending.controllerSeq);
  const cursorSeqRaw = runnerState.lastControllerCommandSeq;
  if (!Number.isSafeInteger(cursorSeqRaw)) {
    return { ok: false, reason: "cursor_invalid" };
  }
  const cursorSeq = Number(cursorSeqRaw);
  if (readyCleanup ? cursorSeq < fenceSeq : cursorSeq !== fenceSeq) {
    return { ok: false, reason: "cursor_mismatch" };
  }
  if (!Array.isArray(controlPlaneState.commands)) {
    return { ok: false, reason: "commands_missing" };
  }
  const commands = controlPlaneState.commands.filter(isRecord);
  if (commands.length !== controlPlaneState.commands.length) {
    return { ok: false, reason: "commands_invalid" };
  }
  const suspendMatches = commands.filter(command => command.commandId === pending.commandId);
  if (
    suspendMatches.length !== 1 ||
    suspendMatches[0]!.type !== "runner.suspend" ||
    suspendMatches[0]!.controllerSeq !== fenceSeq ||
    (hasCleanup && suspendMatches[0]!.status === "pending")
  ) {
    return { ok: false, reason: "fence_mismatch" };
  }
  const processed = isRecord(runnerState.processedCommands) ? runnerState.processedCommands : {};
  for (const [commandId, entry] of Object.entries(processed)) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.controllerSeq)) continue;
    const seq = Number(entry.controllerSeq);
    if (seq <= fenceSeq) continue;
    if (
      !readyCleanup ||
      seq > cursorSeq ||
      entry.commandType !== "turn.stop" ||
      !commands.some(
        command =>
          command.commandId === commandId &&
          command.type === "turn.stop" &&
          command.controllerSeq === seq,
      )
    ) {
      return { ok: false, reason: "interrupted_command_unsafe" };
    }
  }
  const trailingCommands: DurableRecoveryCoreCommand[] = [];
  for (const command of commands) {
    if (!Number.isSafeInteger(command.controllerSeq) || typeof command.commandId !== "string" || !command.commandId) {
      return { ok: false, reason: "command_entry_invalid" };
    }
    const seq = Number(command.controllerSeq);
    if (seq <= fenceSeq) continue;
    if (seq <= cursorSeq) {
      if (!readyCleanup || command.type !== "turn.stop") {
        return { ok: false, reason: "interrupted_command_unsafe" };
      }
      const receipt = processed[command.commandId];
      if (
        !isRecord(receipt) ||
        receipt.commandType !== "turn.stop" ||
        receipt.controllerSeq !== seq ||
        (receipt.status !== "pending" &&
          receipt.status !== "indeterminate" &&
          receipt.status !== "failed" &&
          !(receipt.status === "completed" && (!isRecord(receipt.result) || receipt.result.providerExitConfirmed !== true)))
      ) {
        return { ok: false, reason: "interrupted_stop_unverified" };
      }
      continue;
    }
    if (!allowTrailingRecoveryProbes) {
      return { ok: false, reason: "trailing_commands_disallowed" };
    }
    const isPendingTrailingProbe =
      command.status === "pending" &&
      command.result == null &&
      (command.type === "session.open" || command.type === "runner.drain" || command.type === "turn.stop");
    const isDefinitivelyFailedDrainProbe = isDefinitivelyFailedRecoveryProbeDrainCommand(
      command as unknown as Record<string, unknown>,
    );
    if (
      (!isPendingTrailingProbe && !isDefinitivelyFailedDrainProbe) ||
      Object.prototype.hasOwnProperty.call(processed, command.commandId)
    ) {
      return { ok: false, reason: "trailing_command_unsafe" };
    }
    trailingCommands.push(command as unknown as DurableRecoveryCoreCommand);
  }
  return {
    ok: true,
    kind: "fence",
    fenceSource: hasTerminal ? "pendingTerminalDelivery" : "pendingProviderCleanup",
    fenceCommandId: pending.commandId,
    fenceControllerSeq: fenceSeq,
    cursorSeq,
    trailingCommands,
  };
}

/** Recover admitted instructions without opening the retired controller's assets.
 * Inspection is evidence only; the caller still authorizes the runner and lease. */
export function inspectRetainedRunInstructions(state: unknown, expected: {
  runId: string; normalizedSessionId: string; runtimeContextDigest: string;
  runtimeContextMcp?: NativeRuntimeContextSnapshot["mcp"];
}): string | null {
  try {
    if (!isRecord(state) || !exactIdentity(state.identity) || !isStoredCoreState(state, state.identity)) return null;
    const matches = (identity: DurableRecoveryIdentity) => identity.runId === expected.runId
      && identity.normalizedSessionId === expected.normalizedSessionId;
    const staged = state.stagedRunAttachment;
    const template = staged && matches(staged.targetIdentity)
      ? stagedAttachmentTemplate(state)
      : matches(state.identity) ? state.runAttachTemplate : null;
    if (!isRecord(template) || !isRecord(template.provider)) return null;
    const { instructions, runtimeContext } = template.provider;
    if (typeof instructions !== "string" || instructions.trim().length === 0 || !isRecord(runtimeContext)) return null;
    const matchesDigest = runtimeContext.aggregateDigest === expected.runtimeContextDigest
      || (expected.runtimeContextMcp !== undefined
        && canonicalNativeRuntimeContextDigest({
          ...parseNativeRuntimeContext(runtimeContext),
          mcp: expected.runtimeContextMcp,
        }) === expected.runtimeContextDigest);
    return matchesDigest ? instructions : null;
  } catch { return null; }
}

function isStoredCoreState(
  value: unknown,
  identity: DurableRecoveryIdentity,
): value is StoredCoreState {
  if (!isRecord(value)) return false;
  const commands = value.commands;
  const events = value.committedEvents;
  const compactedThrough = value.compactedThroughControllerSeq;
  if (
    (value.schema !== coreStateSchema && value.schema !== legacyCoreStateSchema &&
      value.schema !== transitionCoreStateSchema && value.schema !== stagedCoreStateSchema) ||
    canonicalJson(value.identity) !== canonicalJson(identity) ||
    (value.checkpointEventPolicy !== undefined && value.checkpointEventPolicy !== "control-v1") ||
    !isRecord(value.tickets) ||
    !isRecord(value.leases) ||
    !Array.isArray(commands) ||
    commands.length > maxJournalCommands ||
    (compactedThrough !== undefined &&
      (!Number.isSafeInteger(compactedThrough) || (compactedThrough as number) <= 0)) ||
    !Array.isArray(events) ||
    events.length > maxCommittedEventWindow ||
    !Number.isSafeInteger(value.ackedSourceSeq) ||
    (value.ackedSourceSeq as number) < 0 ||
    !Number.isSafeInteger(value.connectionCount) ||
    (value.connectionCount as number) < 0 ||
    !isRecord(value.commandDeliveryCounts)
  ) {
    return false;
  }
  if (!validStagedRunAttachment(value as unknown as StoredCoreState)) return false;
  if (value.bootstrapHistory !== undefined) {
    const history = value.bootstrapHistory;
    if (!isRecord(history)) return false;
    const origin = history.originIdentity;
    if (history.schema !== "paperclip.runner.bootstrap-history.v1" || !isRecord(origin)
      || !["runnerInstanceId", "environmentLeaseId", "runId", "normalizedSessionId", "turnId", "itemId"]
        .every(key => typeof origin[key] === "string" && stableIdPattern.test(origin[key]))
      || !Number.isSafeInteger(history.credentialsIssued) || (history.credentialsIssued as number) < 0
      || typeof history.adopted !== "boolean") return false;
  }
  if (!validStoredWarmTransition(value as unknown as StoredCoreState))
    return false;
  if (value.completedWarmTransition !== undefined) {
    const completed = value.completedWarmTransition;
    if (
      !isRecord(completed) ||
      !isRecord(completed.receipt) ||
      !isRecord(completed.command) ||
      completed.command.status !== "completed" ||
      !isRecord(completed.command.result)
    )
      return false;
    if (
      canonicalJson(completed.receipt.newIdentity) !==
      canonicalJson(value.identity)
    )
      return false;
    try {
      if (
        canonicalJson(
          warmTransitionReceipt(
            completed.receipt.oldIdentity as unknown as DurableRecoveryIdentity,
            completed.command as unknown as DurableRecoveryCoreCommand,
            completed.command.result,
            completed.receipt.oldAckedSourceSeq as number,
            {
              leaseId: completed.receipt.leaseId as string,
              expiresAtUnixMs: completed.receipt.leaseExpiresAtUnixMs as number,
              revocationEpoch: completed.receipt.leaseRevocationEpoch as number,
            },
            completed.receipt.runnerVersion as string,
            completed.receipt.runnerDigest as string,
          ),
        ) !== canonicalJson(completed.receipt)
      )
        return false;
    } catch {
      return false;
    }
  }
  if (
    value.runAttachTemplate !== undefined &&
    value.runAttachTemplate !== null &&
    !isRecord(value.runAttachTemplate)
  ) {
    return false;
  }
  if (value.preparedLaunchConfigurations !== undefined && (
    !Array.isArray(value.preparedLaunchConfigurations) || value.preparedLaunchConfigurations.length > 2 ||
    !value.preparedLaunchConfigurations.every(binding => isRecord(binding) && exactIdentity(binding.identity)
      && typeof binding.configurationId === "string" && binding.configurationId.trim().length > 0
      && binding.configurationId.length <= 1024
      && (binding.launchPolicy === undefined || isPreparedLaunchPolicy(binding.launchPolicy))) ||
    new Set(value.preparedLaunchConfigurations.map(binding => canonicalJson(binding.identity))).size !== value.preparedLaunchConfigurations.length
  )) return false;
  if (
    !commands.every(
      (command, index) =>
        isRecord(command) &&
        (command.schema === "paperclip.prp.command.v1" ||
          command.schema === "paperclip.prp.command.v2" || command.schema === "paperclip.prp.command.v3") &&
        typeof command.commandId === "string" &&
        stableIdPattern.test(command.commandId) &&
        command.commandId.length <= 160 &&
        Number.isSafeInteger(command.controllerSeq) &&
        (command.controllerSeq as number) > 0 &&
        (compactedThrough === undefined
          ? command.controllerSeq === index + 1
          : (index === 0 ||
              (command.controllerSeq as number) >
                ((commands[index - 1] as Record<string, unknown>).controllerSeq as number)) &&
            (command.status !== "pending" ||
              (command.controllerSeq as number) > (compactedThrough as number))) &&
        typeof command.type === "string" &&
        commandTypes.has(command.type) &&
        typeof command.issuedAt === "string" &&
        isRecord(command.payload) &&
        [
          "pending",
          "completed",
          "failed",
          "rejected",
          "indeterminate",
        ].includes(String(command.status)) &&
        (command.result === null || isRecord(command.result)),
    )
  ) {
    return false;
  }
  if (
    !events.every(
      (event) =>
        isRecord(event) &&
        Number.isSafeInteger(event.sourceSeq) &&
        (event.sourceSeq as number) > 0 &&
        typeof event.sourceEventId === "string" &&
        typeof event.eventType === "string" &&
        (event.priority === 0 ||
          event.priority === 1 ||
          event.priority === 2) &&
        isRecord(event.envelope) &&
        Number.isSafeInteger(event.deliveryCount) &&
        (event.deliveryCount as number) > 0 &&
        event.logicalEffectCount === 1,
    )
  ) {
    return false;
  }
  return [
    "replayDeliveries",
    "duplicateCommandResults",
    "freshBootstraps",
    "malformedFrames",
  ].every(
    (field) =>
      Number.isSafeInteger(value[field]) && (value[field] as number) >= 0,
  );
}

function authKeyFromDigest(digest: string): Buffer {
  const hex = digest.match(/^sha256:([0-9a-f]{64})$/)?.[1];
  if (hex === undefined)
    throw new Error("Stored transport authentication key is malformed.");
  return Buffer.from(hex, "hex");
}

interface WarmTransitionInspectionInput {
  controlPlaneState: unknown;
  runnerState: unknown;
  expectedNewIdentity: DurableRecoveryIdentity;
  expectedRunnerVersion: string;
  expectedRunnerDigest: string;
  now?: number;
}

function warmTransitionRecoveryProof(input: WarmTransitionInspectionInput): {
  transition: NonNullable<StoredCoreState["warmTransition"]>;
  original: ConnectionLeaseRecord;
  requested: DurableRecoveryIdentity;
  controllerIdentity: DurableRecoveryIdentity;
} | null {
  try {
    const state = input.controlPlaneState;
    const runner = input.runnerState;
    const now = input.now ?? Date.now();
    if (
      !Number.isSafeInteger(now) ||
      !exactIdentity(input.expectedNewIdentity) ||
      !isRecord(state) ||
      !exactIdentity(state.identity) ||
      !isStoredCoreState(state, state.identity) ||
      !isRecord(runner) ||
      runner.schema !== "paperclip.runner.durable.state.warm-transition.v1"
    )
      return null;
    const pending = runner.warmTransition;
    if (
      !isRecord(pending) ||
      !["prepared", "activating"].includes(String(pending.phase)) ||
      !isRecord(pending.receipt) ||
      !isRecord(pending.result)
    )
      return null;
    let transition = state.warmTransition;
    if (
      !transition &&
      pending.phase === "activating" &&
      state.completedWarmTransition &&
      canonicalJson(state.completedWarmTransition.receipt) ===
        canonicalJson(pending.receipt) &&
      state.ackedSourceSeq === 0 &&
      state.committedEvents.length === 0 &&
      state.commands.every((entry) => entry.status === "pending")
    ) {
      const completed = state.completedWarmTransition;
      const participants = Object.values(state.leases).filter(
        (lease) =>
          lease.leaseId === completed.receipt.leaseId &&
          lease.revokedAt === null &&
          lease.expiresAtUnixMs > now &&
          canonicalJson(lease.identity) ===
            canonicalJson(completed.receipt.newIdentity),
      );
      if (participants.length !== 1) return null;
      transition = {
        ...structuredClone(completed),
        phase: "activated",
        credentialId: participants[0]!.credentialId,
      };
    }
    if (!transition && pending.phase === "prepared") {
      const receipt = pending.receipt;
      const persistedCommand = state.commands.find(
        (entry) => entry.commandId === receipt.commandId,
      );
      const pipelinedRunnerCommand =
        persistedCommand === undefined &&
        !state.commands.some((entry) => entry.status === "pending") &&
        isRecord(pending.command) &&
        pending.command.commandId === receipt.commandId &&
        pending.command.type === "run.attach" &&
        typeof pending.command.controllerSeq === "number" &&
        isRecord(pending.command.payload) &&
        canonicalJson(receipt.newIdentity) ===
          canonicalJson(input.expectedNewIdentity)
          ? ({
              ...(structuredClone(
                pending.command,
              ) as unknown as DurableRecoveryCoreCommand),
              status: "pending",
              result: null,
            } satisfies DurableRecoveryCoreCommand)
          : undefined;
      const command = persistedCommand ?? pipelinedRunnerCommand;
      const participants = Object.values(state.leases).filter(
        (lease) =>
          lease.leaseId === receipt.leaseId &&
          lease.revokedAt === null &&
          lease.expiresAtUnixMs > now &&
          canonicalJson(lease.identity) === canonicalJson(state.identity),
      );
      if (
        command?.status !== "pending" ||
        command.type !== "run.attach" ||
        participants.length !== 1 ||
        state.commands.some(
          (entry) =>
            entry.status === "pending" && entry.commandId !== command.commandId,
        )
      )
        return null;
      const original = participants[0]!;
      const expected = warmTransitionReceipt(
        state.identity,
        command,
        pending.result,
        state.ackedSourceSeq,
        original,
        input.expectedRunnerVersion,
        input.expectedRunnerDigest,
      );
      if (canonicalJson(expected) !== canonicalJson(receipt)) return null;
      transition = {
        receipt: expected,
        phase: "awaiting_result",
        credentialId: original.credentialId,
        command: structuredClone(command),
        expectedResult: structuredClone(pending.result),
      };
    }
    const original = transition && state.leases[transition.credentialId];
    if (
      !transition ||
      !original ||
      original.revokedAt !== null ||
      original.expiresAtUnixMs <= now ||
      original.credentialId !== transition.credentialId ||
      !stableIdPattern.test(original.credentialId) ||
      typeof original.authKeyDigest !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(original.authKeyDigest) ||
      !Number.isInteger(original.protocolVersion) ||
      original.protocolVersion < protocolMinVersion ||
      original.protocolVersion > protocolVersion ||
      !exactIdentity(original.identity) ||
      (canonicalJson(original.identity) !==
        canonicalJson(transition.receipt.oldIdentity) &&
        !(
          transition.phase === "activated" &&
          canonicalJson(original.identity) ===
            canonicalJson(transition.receipt.newIdentity)
        )) ||
      original.expiresAt !== new Date(original.expiresAtUnixMs).toISOString() ||
      original.leaseId !== transition.receipt.leaseId ||
      original.expiresAtUnixMs !== transition.receipt.leaseExpiresAtUnixMs ||
      original.revocationEpoch !== transition.receipt.leaseRevocationEpoch ||
      transition.receipt.runnerVersion !== input.expectedRunnerVersion ||
      transition.receipt.runnerDigest !== input.expectedRunnerDigest ||
      canonicalJson(transition.receipt.newIdentity) !==
        canonicalJson(input.expectedNewIdentity) ||
      canonicalJson(pending.receipt) !== canonicalJson(transition.receipt) ||
      !Array.isArray(runner.outbox) ||
      runner.outbox.length !== 0 ||
      runner.pendingTerminalDelivery != null ||
      runner.pendingProviderCleanup != null
    )
      return null;
    const requested =
      pending.phase === "prepared"
        ? transition.receipt.oldIdentity
        : transition.receipt.newIdentity;
    const wire = wireCommand(transition.command);
    if (
      (pending.phase === "prepared" && transition.phase === "activated") ||
      (pending.phase === "activating" &&
        transition.phase === "awaiting_result") ||
      !Object.entries(requested).every(
        ([key, value]) => runner[key] === value,
      ) ||
      controllerJson(pending.command) !==
        controllerJson({ ...wire, deadlineAt: null, precondition: null }) ||
      canonicalJson(pending.result) !==
        canonicalJson(transition.expectedResult ?? transition.command.result) ||
      runner.ackedSourceSeq !==
        (pending.phase === "prepared"
          ? transition.receipt.oldAckedSourceSeq
          : 0) ||
      runner.nextSourceSeq !==
        (pending.phase === "prepared"
          ? transition.receipt.oldAckedSourceSeq + 1
          : 1)
    )
      return null;
    return {
      transition,
      original,
      requested,
      controllerIdentity: state.identity,
    };
  } catch {
    return null;
  }
}

/** Read-only structural proof; this never grants process, DB, or bootstrap authority. */
export function inspectWarmRunTransition(
  input: WarmTransitionInspectionInput,
): {
  receipt: DurableWarmRunTransition;
  runnerIdentity: DurableRecoveryIdentity;
  controllerIdentity: DurableRecoveryIdentity;
  phase: "awaiting_result" | "prepared" | "activated";
} | null {
  const proof = warmTransitionRecoveryProof(input);
  return proof
    ? structuredClone({
        receipt: proof.transition.receipt,
        runnerIdentity: proof.requested,
        controllerIdentity: proof.controllerIdentity,
        phase: proof.transition.phase,
      })
    : null;
}

function proofMatches(expected: Buffer, supplied: unknown): boolean {
  if (typeof supplied !== "string" || !/^[0-9a-f]{64}$/.test(supplied))
    return false;
  return timingSafeEqual(expected, Buffer.from(supplied, "hex"));
}

function createSecureChannel(
  authKey: Buffer,
  canonicalChallenge: string,
  serverProof: string,
  clientProof: string,
): SecureChannel {
  const parts = [
    Buffer.from(canonicalChallenge),
    Buffer.from(serverProof),
    Buffer.from(clientProof),
  ];
  const binding = domainDigest("paperclip-runner-session-binding-v1", parts);
  return {
    sendKey: domainHmac(authKey, "paperclip-runner-core-to-client-key-v1", [
      binding,
    ]),
    receiveKey: domainHmac(authKey, "paperclip-runner-client-to-core-key-v1", [
      binding,
    ]),
    sendCounter: 0n,
    receiveCounter: 0n,
    sessionId: `sha256:${binding.toString("hex")}`,
  };
}

function secureNonce(prefix: "P3C1" | "P3S1", counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.write(prefix, 0, "ascii");
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

function secureAad(
  channel: SecureChannel,
  direction: "client_to_core" | "core_to_client",
  counter: bigint,
): Buffer {
  return Buffer.from(
    `${secureFrameSchema}\0${channel.sessionId}\0${direction}\0${counter}`,
  );
}

function sanitizeUnpairedSurrogatesJsonValue<T>(value: T): T {
  const json = JSON.stringify(value);
  if (json === undefined || !/(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i.test(json)) {
    return value;
  }
  return JSON.parse(
    json.replace(/(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/gi, "$1\\ufffd"),
  ) as T;
}

function wireCommand(
  command: DurableRecoveryCoreCommand,
): Omit<DurableRecoveryCoreCommand, "status" | "result"> {
  const { status: _status, result: _result, ...wire } = command;
  // Sanitize unpaired UTF-16 surrogates only on the delivered wire copy so
  // Rust serde_json on runnerd never rejects a command frame while persisted
  // command/attachment digests and replay checks remain exact.
  return {
    ...wire,
    payload: sanitizeUnpairedSurrogatesJsonValue(wire.payload),
  };
}

function encryptSecureJson(
  channel: SecureChannel,
  value: unknown,
): Record<string, unknown> {
  const counter = channel.sendCounter;
  const cipher = createCipheriv(
    "aes-256-gcm",
    channel.sendKey,
    secureNonce("P3S1", counter),
  );
  cipher.setAAD(secureAad(channel, "core_to_client", counter));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(value))),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  channel.sendCounter += 1n;
  return {
    schema: secureFrameSchema,
    counter: Number(counter),
    ciphertext: ciphertext.toString("hex"),
  };
}

function decryptSecureJson(
  channel: SecureChannel,
  value: unknown,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error("Secure frame must be an object.");
  }
  const frame = value as Record<string, unknown>;
  if (
    frame.schema !== secureFrameSchema ||
    typeof frame.counter !== "number" ||
    !Number.isSafeInteger(frame.counter) ||
    BigInt(frame.counter) !== channel.receiveCounter ||
    typeof frame.ciphertext !== "string" ||
    !/^[0-9a-f]+$/.test(frame.ciphertext) ||
    frame.ciphertext.length % 2 !== 0
  ) {
    throw new Error("Secure frame metadata or counter is invalid.");
  }
  const sealed = Buffer.from(frame.ciphertext, "hex");
  if (sealed.length < 16)
    throw new Error("Secure frame authentication tag is missing.");
  const ciphertext = sealed.subarray(0, -16);
  const tag = sealed.subarray(-16);
  const counter = channel.receiveCounter;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    channel.receiveKey,
    secureNonce("P3C1", counter),
  );
  decipher.setAAD(secureAad(channel, "client_to_core", counter));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  channel.receiveCounter += 1n;
  return JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>;
}

function initialCoreState(identity: DurableRecoveryIdentity): StoredCoreState {
  return {
    schema: coreStateSchema,
    identity,
    bootstrapHistory: { schema: "paperclip.runner.bootstrap-history.v1", originIdentity: structuredClone(identity), credentialsIssued: 0, adopted: false },
    runAttachTemplate: null,
    tickets: {},
    leases: {},
    commands: [],
    committedEvents: [],
    ackedSourceSeq: 0,
    connectionCount: 0,
    commandDeliveryCounts: {},
    replayDeliveries: 0,
    duplicateCommandResults: 0,
    freshBootstraps: 0,
    malformedFrames: 0,
    lastLeaseId: null,
    lastLeaseExpiresAt: null,
  };
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function verifyPrivateDirectory(path: string): void {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`Private state directory is not a real directory: ${path}`);
  }
  if (process.platform !== "win32") {
    if ((metadata.mode & 0o777) !== 0o700) {
      throw new Error(
        `Private state directory does not use mode 0700: ${path}`,
      );
    }
    if (process.geteuid !== undefined && metadata.uid !== process.geteuid()) {
      throw new Error(
        `Private state directory is not owned by the daemon user: ${path}`,
      );
    }
  }
}

export function readPrivateFile(path: string): string | null {
  let descriptor: number;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const metadata = fstatSync(descriptor);
    verifyPrivateRegularFile(metadata, path);
    if (metadata.size > maxStateBytes) {
      throw new Error(`Private state file exceeds its size bound: ${path}`);
    }
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}

export { atomicPrivateWrite };

class DurableCoreStore {
  readonly path: string;
  #state: StoredCoreState;
  #writeIndeterminate = false;
  #writeRevision = 0;
  #externallyPersisted = false;
  #externalMarkerWritten = false;
  #externalMarkerWrite: Promise<void> | null = null;
  #activeRenamedSync: Promise<void> | null = null;
  #headerDirty = true;
  #commandsDirty = true;
  #eventsFullRebuild = true;
  #eventDeltas: StoreEventDelta[] = [];
  #committedEventsById: Map<string, DurableRecoveryCommittedEvent> | null = null;
  #committedEventsIndexedRef: readonly DurableRecoveryCommittedEvent[] | null = null;
  revision = 0;
  onChange: (() => void) | null = null;
  #pendingEvent: {
    buildCandidate: (state: StoredCoreState) => { state: StoredCoreState; delta: StoreEventDelta } | null;
    isCurrentOwner: () => boolean;
    committed: boolean;
    renamed: boolean;
  } | null = null;

  constructor(directory: string, identity: DurableRecoveryIdentity) {
    try {
      const metadata = lstatSync(directory);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw new Error(
          `Private state directory is not a real directory: ${directory}`,
        );
      }
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== "win32") chmodSync(directory, 0o700);
    verifyPrivateDirectory(directory);
    this.path = resolve(directory, "control-plane-state.json");
    const stored = readPrivateFile(this.path);
    if (stored !== null) {
      const parsed = JSON.parse(stored) as unknown;
      if (isRecord(parsed) && parsed.schema === externalCoreStateSchema) {
        throw new Error("Restore the external checkpoint before opening this controller.");
      }
      if (!isStoredCoreState(parsed, identity)) {
        throw new Error(
          "Control-plane state is invalid or does not match the requested PRP identity.",
        );
      }
      this.#state = parsed;
    } else {
      this.#state = initialCoreState(identity);
      this.save();
    }
  }

  get state(): StoredCoreState {
    return this.#state;
  }

  #invalidateCommittedEventIndex(): void {
    this.#committedEventsById = null;
    this.#committedEventsIndexedRef = null;
  }

  #syncCommittedEventIndex(events: readonly DurableRecoveryCommittedEvent[], delta?: StoreEventDelta): void {
    if (this.#committedEventsById !== null && delta !== undefined) {
      if (delta.kind === "append") {
        if (delta.evicted !== undefined) {
          this.#committedEventsById.delete(delta.evicted.sourceEventId);
        }
        this.#committedEventsById.set(delta.added.sourceEventId, delta.added);
        this.#committedEventsIndexedRef = events;
        return;
      }
      if (delta.kind === "replay") {
        this.#committedEventsById.set(delta.updated.sourceEventId, delta.updated);
        this.#committedEventsIndexedRef = events;
        return;
      }
    }
    this.#invalidateCommittedEventIndex();
  }

  findCommittedEvent(sourceEventId: string): DurableRecoveryCommittedEvent | undefined {
    const events = this.#state.committedEvents;
    if (this.#committedEventsById === null || this.#committedEventsIndexedRef !== events) {
      const map = new Map<string, DurableRecoveryCommittedEvent>();
      for (let i = 0; i < events.length; i += 1) {
        const entry = events[i]!;
        map.set(entry.sourceEventId, entry);
      }
      this.#committedEventsById = map;
      this.#committedEventsIndexedRef = events;
    }
    return this.#committedEventsById.get(sourceEventId);
  }

  #recordEventDelta(delta: StoreEventDelta): void {
    if (this.#eventsFullRebuild) return;
    if (this.#eventDeltas.length >= VERSIONED_MAP_COMPACT_LIMIT) {
      this.#eventsFullRebuild = true;
      this.#eventDeltas = [];
      return;
    }
    this.#eventDeltas.push(delta);
  }

  consumeCheckpointDirty(): {
    header: boolean;
    commands: boolean;
    eventsFullRebuild: boolean;
    eventDeltas: readonly StoreEventDelta[];
  } {
    const result = {
      header: this.#headerDirty,
      commands: this.#commandsDirty,
      eventsFullRebuild: this.#eventsFullRebuild,
      eventDeltas: this.#eventDeltas,
    };
    this.#headerDirty = false;
    this.#commandsDirty = false;
    this.#eventsFullRebuild = false;
    this.#eventDeltas = [];
    return result;
  }

  #absorbRenamedPendingIntoState(): void {
    const pending = this.#pendingEvent;
    if (!pending || pending.committed || !pending.renamed) return;
    const built = pending.buildCandidate(this.#state);
    if (built !== null) {
      this.#state = built.state;
      this.#syncCommittedEventIndex(built.state.committedEvents, built.delta);
      this.#recordEventDelta(built.delta);
      pending.committed = true;
    }
  }

  #activateExternalPersistenceState(): void {
    this.#state.checkpointEventPolicy = "control-v1";
    this.#externallyPersisted = true;
    this.#headerDirty = true;
    this.#commandsDirty = true;
    this.#eventsFullRebuild = true;
    this.#eventDeltas = [];
    this.revision += 1;
    this.onChange?.();
  }

  enableExternalPersistenceDeferredMarker(): void {
    this.assertWritable();
    this.#absorbRenamedPendingIntoState();
    this.#pendingEvent = null;
    ++this.#writeRevision;
    this.#activateExternalPersistenceState();
  }

  suppressExternalMarkerWrite(): void {
    this.#externalMarkerWritten = true;
  }

  async ensureExternalMarkerWrittenAsync(): Promise<void> {
    this.assertWritable();
    if (this.#externalMarkerWritten) return;
    if (this.#externalMarkerWrite === null) {
      const payload = JSON.stringify({
        schema: externalCoreStateSchema,
        identity: this.#state.identity,
      });
      const write = atomicPrivateWriteAsync(this.path, payload)
        .then(
          () => {
            this.#externalMarkerWritten = true;
          },
          (error) => {
            this.#writeIndeterminate = true;
            throw error;
          },
        )
        .finally(() => {
          if (this.#externalMarkerWrite === write) {
            this.#externalMarkerWrite = null;
          }
        });
      this.#externalMarkerWrite = write;
    }
    await this.#externalMarkerWrite;
  }

  useExternalPersistence(): void {
    this.assertWritable();
    this.#absorbRenamedPendingIntoState();
    this.#pendingEvent = null;
    ++this.#writeRevision;
    if (!this.#externalMarkerWritten) {
      try {
        atomicPrivateWrite(this.path, JSON.stringify({
          schema: externalCoreStateSchema,
          identity: this.#state.identity,
        }));
        this.#externalMarkerWritten = true;
      } catch (error) {
        this.#writeIndeterminate = true;
        throw error;
      }
    }
    this.#activateExternalPersistenceState();
  }

  save(options?: { eventsUnchanged?: boolean; commandsUnchanged?: boolean; headerUnchanged?: boolean }): void {
    this.assertWritable();
    ++this.#writeRevision;
    try {
      if (!options?.eventsUnchanged) {
        this.#invalidateCommittedEventIndex();
      }
      const pending = this.#pendingEvent;
      const withEvent = pending && !pending.committed && (pending.renamed || pending.isCurrentOwner())
        ? pending.buildCandidate(this.#state) : null;
      const candidate = withEvent?.state ?? this.#state;
      if (!this.#externallyPersisted) {
        atomicPrivateWrite(this.path, `${JSON.stringify(candidate)}\n`);
      }
      this.#state = candidate;
      this.#syncCommittedEventIndex(candidate.committedEvents, withEvent?.delta);
      if (pending && withEvent) pending.committed = true;
      if (!options?.headerUnchanged) this.#headerDirty = true;
      if (!options?.commandsUnchanged) this.#commandsDirty = true;
      if (withEvent) {
        this.#recordEventDelta(withEvent.delta);
      } else if (!options?.eventsUnchanged) {
        this.#eventsFullRebuild = true;
        this.#eventDeltas = [];
      }
      this.revision += 1;
      this.onChange?.();
    } catch (error) {
      this.#writeIndeterminate = true;
      throw error;
    }
  }

  async commitEvent(
    buildCandidate: (state: StoredCoreState) => { state: StoredCoreState; delta: StoreEventDelta } | null,
    isCurrentOwner: () => boolean,
    checkpointRequired: boolean,
  ): Promise<boolean> {
    while (this.#activeRenamedSync !== null) {
      await this.#activeRenamedSync.catch(() => undefined);
    }
    if (!isCurrentOwner()) return false;
    const pending = { buildCandidate, isCurrentOwner, committed: false, renamed: false };
    this.#pendingEvent = pending;
    let releaseRenamedSync: (() => void) | null = null;
    try {
      this.assertWritable();
      const revision = this.#writeRevision;
      const built = buildCandidate(this.#state);
      if (built === null) return false;
      if (this.#externallyPersisted) {
        this.#state = built.state;
        this.#syncCommittedEventIndex(built.state.committedEvents, built.delta);
        ++this.#writeRevision;
        this.#recordEventDelta(built.delta);
        if (checkpointRequired) this.revision += 1;
        this.onChange?.();
        return true;
      }
      if (!checkpointRequired) {
        if (pending.committed || !isCurrentOwner() || this.#writeRevision !== revision) return false;
        this.#state = built.state;
        this.#syncCommittedEventIndex(built.state.committedEvents, built.delta);
        ++this.#writeRevision;
        pending.committed = true;
        this.#recordEventDelta(built.delta);
        this.onChange?.();
        return true;
      }
      await withStagedPrivateWrite(this.path, `${JSON.stringify(built.state)}\n`, (temporary) => {
        this.assertWritable();
        if (pending.committed || !isCurrentOwner() || this.#writeRevision !== revision || this.#externallyPersisted) return;
        renameSync(temporary, this.path);
        pending.renamed = true;
        this.#activeRenamedSync = new Promise<void>((resolveSync) => {
          releaseRenamedSync = resolveSync;
        });
      });
      if (!pending.renamed) return pending.committed;
      await syncParentDirectoryAsync(this.path);
      this.assertWritable();
      if (pending.committed || this.#writeRevision !== revision || this.#externallyPersisted) return pending.committed;
      this.#state = built.state;
      this.#syncCommittedEventIndex(built.state.committedEvents, built.delta);
      ++this.#writeRevision;
      pending.committed = true;
      this.#recordEventDelta(built.delta);
      if (checkpointRequired) this.revision += 1;
      this.onChange?.();
      return pending.committed;
    } catch (error) {
      this.#writeIndeterminate = true;
      throw error;
    } finally {
      if (this.#pendingEvent === pending) this.#pendingEvent = null;
      if (releaseRenamedSync !== null) {
        this.#activeRenamedSync = null;
        (releaseRenamedSync as () => void)();
      }
    }
  }

  get writeIndeterminate(): boolean {
    return this.#writeIndeterminate;
  }

  assertWritable(): void {
    if (this.#writeIndeterminate)
      throw new Error(
        "Durable authority commit is indeterminate; reload is required.",
      );
  }

  commit(candidate: StoredCoreState, checkpointRequired = true, eventDelta?: StoreEventDelta): void {
    this.assertWritable();
    const pending = this.#pendingEvent;
    const absorbed = pending && !pending.committed && pending.renamed
      && canonicalJson(candidate.identity) === canonicalJson(this.#state.identity)
      ? pending.buildCandidate(candidate)
      : null;
    const nextCandidate = absorbed?.state ?? candidate;
    if (absorbed) pending!.committed = true;
    this.#pendingEvent = null;
    ++this.#writeRevision;
    const previous = this.#state;
    nextCandidate.checkpointEventPolicy ??= previous.checkpointEventPolicy;
    try {
      if (!this.#externallyPersisted) {
        atomicPrivateWrite(this.path, `${JSON.stringify(nextCandidate)}\n`);
      }
      this.#state = nextCandidate;
      this.#syncCommittedEventIndex(nextCandidate.committedEvents, absorbed ? undefined : eventDelta);
      if (eventDelta !== undefined) {
        this.#recordEventDelta(eventDelta);
      } else {
        if (nextCandidate === previous || !sameHeaderMetadata(previous, nextCandidate)) this.#headerDirty = true;
        if (nextCandidate === previous || nextCandidate.commands !== previous.commands) this.#commandsDirty = true;
        if (nextCandidate === previous) {
          this.#eventsFullRebuild = true;
          this.#eventDeltas = [];
        } else if (nextCandidate.committedEvents !== previous.committedEvents) {
          const detected = detectEventArrayDelta(previous.committedEvents, nextCandidate.committedEvents);
          if (detected) this.#recordEventDelta(detected);
          else {
            this.#eventsFullRebuild = true;
            this.#eventDeltas = [];
          }
        }
      }
      if (absorbed) {
        this.#recordEventDelta(absorbed.delta);
      }
      if (checkpointRequired) this.revision += 1;
      this.onChange?.();
    } catch (error) {
      this.#writeIndeterminate = true;
      throw error;
    }
  }
}

/** Why an authenticated runner connection lost its lease authority. */
export interface DurablePrpConnectionLeaseFailure {
  readonly code: "connection_lease_expired";
  readonly leaseId: string;
  readonly expiresAtUnixMs: number;
  readonly observedAtUnixMs: number;
}

type SerializedFrame =
  | { readonly raw: unknown }
  | { readonly decrypted: Record<string, unknown> };

/** Reason supplied when a transport-neutral PRP peer closes. */
export interface TransportCloseReason {
  readonly code?: number;
  readonly message?: string;
  readonly error?: unknown;
}

/** A transport-neutral JSON peer used by hosted PRP integrations. */
export interface PrpWireConnection {
  sendJson(value: unknown): void;
  close(code?: number): void;
  onJson(listener: (value: unknown) => void): void;
  onClose(listener: (reason: TransportCloseReason) => void): void;
}

/** Read-only authentication state for an attached PRP peer. */
export interface PrpWireAttachment {
  isAuthenticated(): boolean;
  whenAuthenticated?: Promise<void>;
}

/** Read surface retained for live transports that project durable PRP state. */
export interface DurablePrpControlPlaneStore {
  readonly path: string;
  readonly state: StoredCoreState;
}

class RawWebSocketWireConnection implements PrpWireConnection {
  readonly socket: Duplex;
  #buffer = Buffer.alloc(0);
  #closed = false;
  #onJson: (value: unknown) => void = () => undefined;
  #onClose: (reason: TransportCloseReason) => void = () => undefined;

  constructor(socket: Duplex) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.#consume(chunk));
    // An upgraded HTTP socket is half-open by default. A peer may exit during
    // handoff without a WebSocket close frame; retain no writable half-owner.
    socket.on("end", () => this.close());
    socket.on("close", () => {
      if (!this.#closed) {
        this.#closed = true;
        this.#onClose({ message: "socket_closed" });
      }
    });
    socket.on("error", (error) => {
      if (this.#closed) return;
      this.#closed = true;
      this.#onClose({ message: "socket_error", error });
    });
  }

  onJson(listener: (value: unknown) => void): void {
    this.#onJson = listener;
  }

  onClose(listener: (reason: TransportCloseReason) => void): void {
    this.#onClose = listener;
  }

  acceptInitialData(data: Buffer<ArrayBufferLike>): void {
    if (data.length > 0) this.#consume(data);
  }

  sendJson(value: unknown): void {
    this.sendText(JSON.stringify(value));
  }

  sendText(text: string): void {
    if (this.#closed) {
      return;
    }
    const payload = Buffer.from(text);
    const header: number[] = [0x81];
    if (payload.length <= 125) {
      header.push(payload.length);
    } else if (payload.length <= 0xffff) {
      header.push(126, (payload.length >>> 8) & 0xff, payload.length & 0xff);
    } else {
      const length = BigInt(payload.length);
      header.push(127);
      for (let shift = 56n; shift >= 0n; shift -= 8n) {
        header.push(Number((length >> shift) & 0xffn));
      }
    }
    this.socket.write(Buffer.concat([Buffer.from(header), payload]));
  }

  close(_code?: number): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.socket.destroy();
    this.#onClose({ message: "local_close" });
  }

  #consume(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 2) {
      const first = this.#buffer[0]!;
      const second = this.#buffer[1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let cursor = 2;
      if (length === 126) {
        if (this.#buffer.length < 4) return;
        length = this.#buffer.readUInt16BE(2);
        cursor = 4;
      } else if (length === 127) {
        if (this.#buffer.length < 10) return;
        const extended = this.#buffer.readBigUInt64BE(2);
        if (extended > BigInt(maxFrameBytes)) {
          this.close();
          return;
        }
        length = Number(extended);
        cursor = 10;
      }
      if (length > maxFrameBytes || !masked) {
        this.close();
        return;
      }
      if (this.#buffer.length < cursor + 4 + length) return;
      const mask = this.#buffer.subarray(cursor, cursor + 4);
      cursor += 4;
      const payload = Buffer.from(
        this.#buffer.subarray(cursor, cursor + length),
      );
      this.#buffer = this.#buffer.subarray(cursor + length);
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] = payload[index]! ^ mask[index % 4]!;
      }
      if (opcode === 0x1) {
        try {
          this.#onJson(JSON.parse(payload.toString("utf8")) as unknown);
        } catch (error) {
          this.#closed = true;
          this.socket.destroy();
          this.#onClose({ message: "invalid_json", error });
          return;
        }
      } else if (opcode === 0x8) {
        this.close();
        return;
      } else if (opcode === 0x9) {
        this.#sendControl(0x0a, payload);
      } else if (opcode !== 0x0a) {
        this.close();
        return;
      }
    }
  }

  #sendControl(opcode: number, payload: Buffer): void {
    if (payload.length > 125 || this.#closed) return;
    this.socket.write(
      Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]),
    );
  }
}

class AuthorityConnection {
  pendingChallenge: PendingChallenge | null = null;
  secureChannel: SecureChannel | null = null;
  lease: ConnectionLeaseRecord | null = null;
  connectionId: string | null = null;
  terminalLifecycleCommandId: string | null = null;
  warmTransitionVersion: 1 | null = null;
  warmTransitionInPlaceVersion: 1 | null = null;
  identity: DurableRecoveryIdentity | null = null;
  replayOnly = false;
  readonly deliveredAtAttach = new Set<string>();
  queuedInboundFrames = 0;
  unacknowledgedEvents = 0;
  awaitingAttachBurstTerminal = false;
  pendingAttachBurstAckTimer: ReturnType<typeof setTimeout> | null = null;
  pendingInPlaceAttachCheckpoint: Promise<void> | null = null;
  activationReceipt: DurableWarmRunTransition | null = null;
  completedOldReplayReceipt: DurableWarmRunTransition | null = null;
  readonly wire: PrpWireConnection;
  readonly whenAuthenticated: Promise<void>;
  #resolveAuthenticated!: () => void;
  #closed = false;
  #onClose: () => void;
  #onJson: (value: unknown) => void;

  constructor(input: {
    wire: PrpWireConnection;
    onJson: (value: unknown) => void;
    onClose: () => void;
  }) {
    this.wire = input.wire;
    this.whenAuthenticated = new Promise<void>(resolve => {
      this.#resolveAuthenticated = resolve;
    });
    this.#onClose = input.onClose;
    this.#onJson = input.onJson;
  }

  markAuthenticated(): void {
    this.#resolveAuthenticated();
  }

  start(): void {
    this.wire.onClose(() => this.#markClosed());
    if (!this.#closed) this.wire.onJson(this.#onJson);
  }

  sendJson(value: unknown): void {
    if (this.#closed) return;
    this.wire.sendJson(
      this.secureChannel === null
        ? value
        : encryptSecureJson(this.secureChannel, value),
    );
  }

  clearAttachBurstTimer(): void {
    this.awaitingAttachBurstTerminal = false;
    if (this.pendingAttachBurstAckTimer !== null) {
      clearTimeout(this.pendingAttachBurstAckTimer);
      this.pendingAttachBurstAckTimer = null;
    }
  }

  close(code?: number): void {
    if (this.#closed) return;
    this.#closed = true;
    this.pendingInPlaceAttachCheckpoint = null;
    this.clearAttachBurstTimer();
    this.wire.close(code);
    this.#onClose();
  }

  #markClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.clearAttachBurstTimer();
    this.#onClose();
  }
}

/** Authenticated, replay-safe PRP transport authority. Business operations are caller supplied. */
export class DurablePrpControlPlane {
  #identity: DurableRecoveryIdentity;
  #stagedTargetCheckpointPublished: string | null = null;
  readonly #store: DurableCoreStore;
  #expectedRunnerVersion: string;
  #expectedRunnerDigest: string;
  #server: Server | null = null;
  #connections = new Set<AuthorityConnection>();
  #eventOwner: AuthorityConnection | null = null;
  // Set when the last authenticated Runner connection closes; cleared on the
  // next authentication. Diagnostic only: it never gates authority.
  #runnerDisconnectedAt: number | null = null;
  #connectionProcessing = new Map<AuthorityConnection, Promise<void>>();
  #connectionLeaseFailure: DurablePrpConnectionLeaseFailure | null = null;
  #pendingSemanticCalls = new Set<string>();
  /** Result command ids whose callback this instance dispatched live and has
   * not journaled a result for. A queued result removes its id, so only
   * in-flight and failed dispatches remain. */
  #liveDispatchedSemanticCalls = new Set<string>();
  #semanticCallbacksRetired = false;
  #finalDrainWriteDone = false;
  #queuedCommandResults = new Map<string, { count: number; queuedAt: number }>();
  #inboundFrameSettledAt = 0;
  #eventCommittedAt: number | null = null;
  #semanticResultPersistenceFailed = false;
  #unresolvedSemanticFailures = new Map<string, { runId: string; callId: string; operationId: string; sourceSeq: number }>();
  #semanticResultFailures: Array<{
    callId: string;
    operationId: string;
    stage: "persist_result" | "dispatch";
    code: string;
  }> = [];
  #port: number | null = null;
  #semanticInputMode: "dispatch" | "retain_only";
  #semanticInputSourceRunId: string | null;
  readonly #authorityRunId: () => string | undefined;
  #onSemanticToolInput?: DurablePrpControlPlaneOptions["onSemanticToolInput"];
  #onCommittedEvent?: DurablePrpControlPlaneOptions["onCommittedEvent"];
  #recoverSemanticToolInput?: DurablePrpControlPlaneOptions["recoverSemanticToolInput"];
  #beforeAuthenticatedConnection?: DurablePrpControlPlaneOptions["beforeAuthenticatedConnection"];
  #onProtocolIntegrityError?: DurablePrpControlPlaneOptions["onProtocolIntegrityError"];
  #onAuthenticatedConnection?: DurablePrpControlPlaneOptions["onAuthenticatedConnection"];
  readonly #runnerExitListeners = new Set<() => void>();
  #protocolIntegrityError: NativeSessionProtocolIntegrityError | null = null;
  #eventDeliveryStall: { runId: string; ackedSourceSeq: number; since: number; failures: number } | null = null;
  #connectionLeaseTtlMs: number;
  #persistCheckpoint: ((checkpoint: DurablePrpCheckpoint) => Promise<void>) | null = null;
  #persistedRevision = -1;
  #queuedRevision = -1;
  #lastCheckpointSnapshot?: IncrementalCheckpointSnapshot;
  #incrementalCheckpoint: IncrementalCheckpointSnapshot | null = null;
  readonly #checkpointRecords = new CheckpointRecordCache();
  #publishedState?: StoredCoreState;
  #publishedStore?: DurablePrpControlPlaneStore;
  #publicationHeader?: { record: string; state: CheckpointHeader["state"] };
  #publicationAttachTemplate?: { record: string; template: Record<string, unknown> };
  #publicationCommands = new Map<string, { record: string; command: DurableRecoveryCoreCommand }>();
  #publicationCommandVersion?: VersionedRecordMap;
  #publicationCommandList: DurableRecoveryCoreCommand[] = [];
  #visibleStateCache?: { working: StoredCoreState; published: StoredCoreState; revision: number; state: StoredCoreState };
  #checkpointPersistenceFailed = false;
  #persistenceTail = Promise.resolve();
  #waitingCheckpoint: { snapshot: IncrementalCheckpointSnapshot; published: StoredCoreState; revision: number } | null = null;
  #checkpointHolds = new Map<
    string,
    {
      promise: Promise<void>;
      resolve: (outcome: "released" | "aborted") => void;
      releaseOnAuthentication: boolean;
      settled: boolean;
    }
  >();
  #suppressedCheckpointRuns = new Set<string>();
  #sendQueues = new Map<AuthorityConnection, Promise<void>>();
  #recoveredCursor: { runId: string; sourceSeq: number } | null = null;
  #readableStateListeners = new Set<() => void>();
  /** Tool inputs already journaled by an earlier controller when this one started. */
  readonly #restoredToolInputEventIds: ReadonlySet<string>;
  #settlingOrphanedSourceInput = false;

  constructor(options: DurablePrpControlPlaneOptions) {
    if (
      !Object.values(options.identity).every(
        (value) => typeof value === "string" && stableIdPattern.test(value),
      ) ||
      !stableIdPattern.test(options.expectedRunnerVersion) ||
      !runnerDigestPattern.test(options.expectedRunnerDigest) ||
      (options.connectionLeaseTtlMs !== undefined &&
        (!Number.isInteger(options.connectionLeaseTtlMs) ||
          options.connectionLeaseTtlMs < 60_000 ||
          options.connectionLeaseTtlMs > 24 * 60 * 60 * 1_000))
    ) {
      throw new Error("Durable PRP control plane options are invalid.");
    }
    this.#identity = structuredClone(options.identity);
    this.#store = new DurableCoreStore(
      options.stateDirectory,
      options.identity,
    );
    this.#store.onChange = () => this.#readableStateChanged();
    this.#restoredToolInputEventIds = new Set(this.#store.state.committedEvents
      .filter((event) => event.eventType === "semantic_tool.input" || event.eventType === "mcp_app.tool_input")
      .map((event) => event.sourceEventId));
    if (this.#store.state.checkpointEventPolicy === "control-v1") {
      this.#recoveredCursor = { runId: options.identity.runId, sourceSeq: this.#store.state.ackedSourceSeq };
    }
    this.#expectedRunnerVersion = options.expectedRunnerVersion;
    this.#expectedRunnerDigest = options.expectedRunnerDigest;
    const transition = this.#store.state.warmTransition;
    if (
      transition &&
      (transition.receipt.runnerVersion !== options.expectedRunnerVersion ||
        transition.receipt.runnerDigest !== options.expectedRunnerDigest)
    ) {
      throw new Error(
        "Warm run transition requires its exact approved runner artifact.",
      );
    }
    this.#authorityRunId = () => options.authorityRunId;
    this.#semanticInputMode = options.authorityRunId !== undefined && options.authorityRunId !== options.identity.runId
      ? "retain_only" : options.semanticInputMode ?? "dispatch";
    this.#semanticInputSourceRunId = this.#semanticInputMode === "retain_only" ? options.identity.runId : null;
    this.#onSemanticToolInput = options.onSemanticToolInput;
    this.#onCommittedEvent = options.onCommittedEvent;
    this.#recoverSemanticToolInput = options.recoverSemanticToolInput;
    this.#beforeAuthenticatedConnection = options.beforeAuthenticatedConnection;
    this.#onProtocolIntegrityError = options.onProtocolIntegrityError;
    this.#onAuthenticatedConnection = options.onAuthenticatedConnection;
    this.#connectionLeaseTtlMs = options.connectionLeaseTtlMs ?? 60_000;
  }

  get store(): DurablePrpControlPlaneStore {
    return this.#publishedStore ?? this.#store;
  }

  /**
   * Tell a reader of `store` that what it can see may have changed: an event
   * or command was committed, or a saved checkpoint released the events that
   * were waiting for it. This is a hint, and it can arrive partway through the
   * change, so the reader must look at the state in a later task. Returns the
   * function that removes the listener.
   */
  onReadableStateChange(listener: () => void): () => void {
    this.#readableStateListeners.add(listener);
    return () => {
      this.#readableStateListeners.delete(listener);
    };
  }

  /**
   * Notify when the Runner reports a completed suspend or shutdown. The
   * listener runs after the result is saved and before its acknowledgement;
   * the Runner exits once acknowledged, so a dropped connection after this
   * point is that exit, not a transport loss.
   */
  onRunnerExitCommitted(listener: () => void): () => void {
    this.#runnerExitListeners.add(listener);
    return () => {
      this.#runnerExitListeners.delete(listener);
    };
  }

  #readableStateChanged(): void {
    for (const listener of this.#readableStateListeners) {
      // A reader can never fail the commit that woke it.
      try {
        listener();
      } catch {
        // The reader owns its own failure handling.
      }
    }
  }

  #buildEventSection(committedEvents: readonly DurableRecoveryCommittedEvent[]): {
    events: VersionedRecordMap;
    latestUsage: DurableRecoveryCommittedEvent | undefined;
    maxEventSourceSeq: number;
  } {
    let latestUsage: DurableRecoveryCommittedEvent | undefined;
    for (let i = committedEvents.length - 1; i >= 0; i -= 1) {
      const candidate = committedEvents[i]!;
      if (candidate.eventType === "usage.reported") {
        latestUsage = candidate;
        break;
      }
    }
    const eventMap = new Map<string, string>();
    let maxEventSourceSeq = 0;
    for (let i = 0; i < committedEvents.length; i += 1) {
      const event = committedEvents[i]!;
      if (event.sourceSeq > maxEventSourceSeq) maxEventSourceSeq = event.sourceSeq;
      if (!isStreamingEvent(event) || event === latestUsage) {
        const { key, json } = this.#checkpointRecords.record("event:", event.sourceSeq, event);
        eventMap.set(key, json);
      }
    }
    return { events: VersionedRecordMap.fromMap(eventMap), latestUsage, maxEventSourceSeq };
  }

  #buildCommandSection(
    commands: readonly DurableRecoveryCoreCommand[],
    previous?: IncrementalCheckpointSnapshot,
  ): {
    commands: VersionedRecordMap;
    commandEntries: readonly { readonly key: string; readonly json: string }[];
    workCommandIds: readonly string[];
  } {
    const commandEntries: Array<{ readonly key: string; readonly json: string }> = new Array(commands.length);
    const workCommandIds: string[] = [];
    for (let i = 0; i < commands.length; i += 1) {
      const command = commands[i]!;
      const { key, json } = this.#checkpointRecords.record("command:", command.controllerSeq, command);
      commandEntries[i] = { key, json };
      if (!maintenanceCommandTypes.has(command.type)) workCommandIds.push(command.commandId);
    }
    if (previous && commandEntries.length >= previous.commandEntries.length) {
      let prefixKeysMatch = true;
      const changed: Array<readonly [string, string]> = [];
      for (let i = 0; i < previous.commandEntries.length; i += 1) {
        const prevEntry = previous.commandEntries[i]!;
        const nextEntry = commandEntries[i]!;
        if (prevEntry.key !== nextEntry.key) {
          prefixKeysMatch = false;
          break;
        }
        if (prevEntry.json !== nextEntry.json) changed.push([nextEntry.key, nextEntry.json]);
      }
      if (prefixKeysMatch) {
        for (let i = previous.commandEntries.length; i < commandEntries.length; i += 1) {
          const entry = commandEntries[i]!;
          changed.push([entry.key, entry.json]);
        }
        return {
          commands: previous.commands.apply(changed, [], commandEntries.length),
          commandEntries,
          workCommandIds,
        };
      }
    }
    const commandMap = new Map<string, string>();
    for (let i = 0; i < commandEntries.length; i += 1) {
      const entry = commandEntries[i]!;
      commandMap.set(entry.key, entry.json);
    }
    return { commands: VersionedRecordMap.fromMap(commandMap), commandEntries, workCommandIds };
  }

  #captureIncrementalCheckpoint(): IncrementalCheckpointSnapshot {
    const state = this.#store.state;
    const runnerVersion = this.#expectedRunnerVersion;
    const runnerDigest = this.#expectedRunnerDigest;
    const dirty = this.#store.consumeCheckpointDirty();
    const prev = this.#incrementalCheckpoint;

    if (prev === null) {
      const runId = checkpointRunId(state);
      const { headerJson, stagedTemplateJson, runAttachTemplateJson } = serializeCheckpointHeader(state, runnerVersion, runnerDigest);
      const cmdSection = this.#buildCommandSection(state.commands);
      const evtSection = this.#buildEventSection(state.committedEvents);
      const cursorJson = JSON.stringify({
        ackedSourceSeq: state.ackedSourceSeq,
        replayDeliveries: state.replayDeliveries,
        commandCount: state.commands.length,
        eventCount: evtSection.events.size,
      });
      const snapshot: IncrementalCheckpointSnapshot = {
        runnerVersion,
        runnerDigest,
        runId,
        stagedTemplateJson,
        runAttachTemplateRef: state.runAttachTemplate,
        runAttachTemplateJson,
        commands: cmdSection.commands,
        commandEntries: cmdSection.commandEntries,
        events: evtSection.events,
        latestUsage: evtSection.latestUsage,
        maxEventSourceSeq: evtSection.maxEventSourceSeq,
        headerJson,
        cursorJson,
        ackedSourceSeq: state.ackedSourceSeq,
        replayDeliveries: state.replayDeliveries,
        recoveryEvidence: {
          runnerInstanceId: state.identity.runnerInstanceId,
          normalizedSessionId: state.identity.normalizedSessionId,
          authenticatedConnectionCount: state.connectionCount,
          highestRecordedSourceSeq: Math.max(evtSection.maxEventSourceSeq, state.ackedSourceSeq),
        },
        predecessor: state.identity.runId === runId ? null
          : { runId: state.identity.runId, normalizedSessionId: state.identity.normalizedSessionId },
        workCommandIds: cmdSection.workCommandIds,
      };
      this.#incrementalCheckpoint = snapshot;
      return snapshot;
    }

    const headerDirty = dirty.header || prev.runnerVersion !== runnerVersion || prev.runnerDigest !== runnerDigest;
    let headerJson = prev.headerJson;
    let stagedTemplateJson = prev.stagedTemplateJson;
    let runAttachTemplateJson = prev.runAttachTemplateJson;
    if (headerDirty) {
      const serialized = serializeCheckpointHeader(state, runnerVersion, runnerDigest, {
        ref: prev.runAttachTemplateRef,
        json: prev.runAttachTemplateJson,
      });
      headerJson = serialized.headerJson === prev.headerJson ? prev.headerJson : serialized.headerJson;
      stagedTemplateJson = serialized.stagedTemplateJson === prev.stagedTemplateJson
        ? prev.stagedTemplateJson : serialized.stagedTemplateJson;
      runAttachTemplateJson = serialized.runAttachTemplateJson === prev.runAttachTemplateJson
        ? prev.runAttachTemplateJson : serialized.runAttachTemplateJson;
    }

    let commands = prev.commands;
    let commandEntries = prev.commandEntries;
    let workCommandIds = prev.workCommandIds;
    if (dirty.commands) {
      const cmdSection = this.#buildCommandSection(state.commands, prev);
      commands = cmdSection.commands;
      commandEntries = cmdSection.commandEntries;
      workCommandIds = cmdSection.workCommandIds;
    }

    const runId = (headerDirty || dirty.commands) ? checkpointRunId(state) : prev.runId;

    let events = prev.events;
    let latestUsage = prev.latestUsage;
    let maxEventSourceSeq = prev.maxEventSourceSeq;
    if (dirty.eventsFullRebuild) {
      const evtSection = this.#buildEventSection(state.committedEvents);
      events = evtSection.events;
      latestUsage = evtSection.latestUsage;
      maxEventSourceSeq = evtSection.maxEventSourceSeq;
    } else if (dirty.eventDeltas.length > 0) {
      let nextLatestUsage = prev.latestUsage;
      let nextMaxSeq = prev.maxEventSourceSeq;
      let nextEventCount = prev.events.size;
      const batchSet = new Map<string, string>();
      const newInBatch = new Set<string>();
      const batchRemoved = new Set<string>();
      let needFullRebuild = false;

      for (let i = 0; i < dirty.eventDeltas.length; i += 1) {
        const delta = dirty.eventDeltas[i]!;
        if (delta.kind === "append") {
          if (delta.evicted !== undefined) {
            if (delta.evicted === nextLatestUsage || delta.evicted.sourceSeq >= nextMaxSeq) {
              needFullRebuild = true;
              break;
            }
            if (!isStreamingEvent(delta.evicted)) {
              const evictedKey = `event:${delta.evicted.sourceSeq}`;
              batchSet.delete(evictedKey);
              if (newInBatch.has(evictedKey)) newInBatch.delete(evictedKey);
              else batchRemoved.add(evictedKey);
              nextEventCount -= 1;
            }
          }
          const added = delta.added;
          if (added.sourceSeq > nextMaxSeq) nextMaxSeq = added.sourceSeq;
          if (added.eventType === "usage.reported") {
            if (nextLatestUsage !== undefined && isStreamingEvent(nextLatestUsage)) {
              const oldKey = `event:${nextLatestUsage.sourceSeq}`;
              batchSet.delete(oldKey);
              if (newInBatch.has(oldKey)) newInBatch.delete(oldKey);
              else batchRemoved.add(oldKey);
              nextEventCount -= 1;
            }
            nextLatestUsage = added;
            const rec = this.#checkpointRecords.record("event:", added.sourceSeq, added);
            batchRemoved.delete(rec.key);
            batchSet.set(rec.key, rec.json);
            newInBatch.add(rec.key);
            nextEventCount += 1;
          } else if (!isStreamingEvent(added)) {
            const rec = this.#checkpointRecords.record("event:", added.sourceSeq, added);
            batchRemoved.delete(rec.key);
            batchSet.set(rec.key, rec.json);
            newInBatch.add(rec.key);
            nextEventCount += 1;
          }
        } else {
          const isLatest = delta.previous === nextLatestUsage;
          if (isLatest) nextLatestUsage = delta.updated;
          if (!isStreamingEvent(delta.updated) || isLatest) {
            const rec = this.#checkpointRecords.record("event:", delta.updated.sourceSeq, delta.updated);
            batchRemoved.delete(rec.key);
            batchSet.set(rec.key, rec.json);
          }
        }
      }

      if (needFullRebuild) {
        const evtSection = this.#buildEventSection(state.committedEvents);
        events = evtSection.events;
        latestUsage = evtSection.latestUsage;
        maxEventSourceSeq = evtSection.maxEventSourceSeq;
      } else {
        const setPairs = batchSet.size > 0 ? [...batchSet.entries()] : [];
        const removedKeys = batchRemoved.size > 0 ? [...batchRemoved] : [];
        events = prev.events.apply(setPairs, removedKeys, nextEventCount);
        latestUsage = nextLatestUsage;
        maxEventSourceSeq = nextMaxSeq;
      }
    }

    const cursorJson = (state.ackedSourceSeq === prev.ackedSourceSeq
      && state.replayDeliveries === prev.replayDeliveries
      && state.commands.length === prev.commandEntries.length
      && events.size === prev.events.size)
      ? prev.cursorJson
      : JSON.stringify({
        ackedSourceSeq: state.ackedSourceSeq,
        replayDeliveries: state.replayDeliveries,
        commandCount: state.commands.length,
        eventCount: events.size,
      });

    const snapshot: IncrementalCheckpointSnapshot = {
      runnerVersion,
      runnerDigest,
      runId,
      stagedTemplateJson,
      runAttachTemplateRef: state.runAttachTemplate,
      runAttachTemplateJson,
      commands,
      commandEntries,
      events,
      latestUsage,
      maxEventSourceSeq,
      headerJson,
      cursorJson,
      ackedSourceSeq: state.ackedSourceSeq,
      replayDeliveries: state.replayDeliveries,
      recoveryEvidence: {
        runnerInstanceId: state.identity.runnerInstanceId,
        normalizedSessionId: state.identity.normalizedSessionId,
        authenticatedConnectionCount: state.connectionCount,
        highestRecordedSourceSeq: Math.max(maxEventSourceSeq, state.ackedSourceSeq),
      },
      predecessor: state.identity.runId === runId ? null
        : { runId: state.identity.runId, normalizedSessionId: state.identity.normalizedSessionId },
      workCommandIds,
    };
    this.#incrementalCheckpoint = snapshot;
    return snapshot;
  }

  #capturePublishedState(snapshot: IncrementalCheckpointSnapshot): StoredCoreState {
    let headerState: CheckpointHeader["state"];
    if (this.#publicationHeader?.record === snapshot.headerJson) {
      headerState = this.#publicationHeader.state;
    } else {
      const parsed = JSON.parse(snapshot.headerJson) as CheckpointHeader;
      headerState = parsed.state;
      this.#publicationHeader = { record: snapshot.headerJson, state: headerState };
    }
    let publishedCommands = this.#publicationCommandList;
    if (this.#publicationCommandVersion !== snapshot.commands) {
      const cached = new Map<string, { record: string; command: DurableRecoveryCoreCommand }>();
      const list: DurableRecoveryCoreCommand[] = new Array(snapshot.commandEntries.length);
      for (let i = 0; i < snapshot.commandEntries.length; i += 1) {
        const entry = snapshot.commandEntries[i]!;
        const prior = this.#publicationCommands.get(entry.key);
        const item = prior?.record === entry.json
          ? prior : { record: entry.json, command: JSON.parse(entry.json) as DurableRecoveryCoreCommand };
        cached.set(entry.key, item);
        list[i] = item.command;
      }
      this.#publicationCommands = cached;
      this.#publicationCommandVersion = snapshot.commands;
      this.#publicationCommandList = list;
      publishedCommands = list;
    }
    const descriptor = headerState.stagedRunAttachment;
    const workingStage = this.#store.state.stagedRunAttachment;
    const staged = descriptor?.commandId === null ? { ...descriptor,
      runAttachTemplate: workingStage?.templateDigest === descriptor.templateDigest && workingStage.runAttachTemplate
        ? workingStage.runAttachTemplate : JSON.parse(snapshot.stagedTemplateJson!) as Record<string, unknown> } : descriptor;
    let runAttachTemplate: StoredCoreState["runAttachTemplate"] = headerState.runAttachTemplate;
    if (snapshot.runAttachTemplateJson !== undefined) {
      if (this.#publicationAttachTemplate?.record === snapshot.runAttachTemplateJson) {
        runAttachTemplate = this.#publicationAttachTemplate.template;
      } else {
        const parsed = JSON.parse(snapshot.runAttachTemplateJson) as Record<string, unknown>;
        this.#publicationAttachTemplate = { record: snapshot.runAttachTemplateJson, template: parsed };
        runAttachTemplate = parsed;
      }
    }
    return {
      ...headerState,
      ...(runAttachTemplate !== undefined ? { runAttachTemplate } : {}),
      ...(staged ? { stagedRunAttachment: staged } : {}),
      ackedSourceSeq: snapshot.ackedSourceSeq,
      replayDeliveries: snapshot.replayDeliveries,
      commands: publishedCommands,
      committedEvents: this.#store.state.committedEvents,
    };
  }

  #overlayDeferredQuiesceSnapshots(
    published: StoredCoreState,
    working: StoredCoreState,
  ): DurableRecoveryCoreCommand[] {
    let commands = published.commands;
    let workingById: Map<string, DurableRecoveryCoreCommand> | null = null;
    for (let i = 0; i < published.commands.length; i += 1) {
      const entry = published.commands[i]!;
      if (entry.status !== "pending" || !isQuiesceWarmAttachSnapshot(entry)) continue;
      if (workingById === null) {
        workingById = new Map(working.commands.map(command => [command.commandId, command]));
      }
      const current = workingById.get(entry.commandId);
      if (current && current.controllerSeq === entry.controllerSeq && isDeferredQuiesceSnapshotResult(current)) {
        if (commands === published.commands) commands = [...published.commands];
        commands[i] = structuredClone(current);
      }
    }
    return commands;
  }

  #visibleState(): StoredCoreState {
    const published = this.#publishedState!;
    const working = this.#store.state;
    const cached = this.#visibleStateCache;
    if (cached?.working === working && cached.published === published && cached.revision === this.#store.revision) {
      return cached.state;
    }
    if (canonicalJson(working.identity) !== canonicalJson(published.identity)) {
      if (
        !this.#checkpointPersistenceFailed &&
        working.warmTransition === undefined &&
        working.completedWarmTransition !== undefined &&
        canonicalJson(working.completedWarmTransition.receipt.oldIdentity) ===
          canonicalJson(published.identity) &&
        canonicalJson(working.completedWarmTransition.receipt.newIdentity) ===
          canonicalJson(working.identity)
      ) {
        const barrier = working.committedEvents.findIndex(
          (event) => !isStreamingEvent(event),
        );
        const state = {
          ...working,
          committedEvents:
            barrier < 0
              ? working.committedEvents
              : working.committedEvents.slice(0, barrier),
          ackedSourceSeq:
            barrier < 0
              ? working.ackedSourceSeq
              : Math.min(
                  working.ackedSourceSeq,
                  working.committedEvents[barrier]!.sourceSeq - 1,
                ),
        };
        this.#visibleStateCache = {
          working,
          published,
          revision: this.#store.revision,
          state,
        };
        return state;
      }
      return published;
    }
    const barrier = this.#persistedRevision === this.#store.revision ? -1
      : working.committedEvents.findIndex(event => event.sourceSeq > published.ackedSourceSeq && !isStreamingEvent(event));
    const commands = barrier < 0 && this.#persistedRevision !== this.#store.revision && working.warmTransition === undefined
      ? this.#overlayDeferredQuiesceSnapshots(published, working)
      : published.commands;
    const state = { ...published,
      commands,
      committedEvents: barrier < 0 ? working.committedEvents : working.committedEvents.slice(0, barrier),
      ackedSourceSeq: barrier < 0 ? working.ackedSourceSeq : Math.min(working.ackedSourceSeq, working.committedEvents[barrier].sourceSeq - 1),
    };
    this.#visibleStateCache = { working, published, revision: this.#store.revision, state };
    return state;
  }

  get recoveredSourceSeq(): number {
    return this.#recoveredCursor?.runId === this.#identity.runId ? this.#recoveredCursor.sourceSeq : 0;
  }

  setCheckpointPersistence(persist: (checkpoint: DurablePrpCheckpoint) => Promise<void>): void {
    if (this.#connections.size > 0 || this.#persistCheckpoint !== null) {
      throw new Error("runner_controller_persistence_already_active");
    }
    this.#store.enableExternalPersistenceDeferredMarker();
    this.#persistCheckpoint = persist;
    this.#publishedState = this.#capturePublishedState(this.#captureIncrementalCheckpoint());
    const core = this;
    this.#publishedStore = { path: this.#store.path, get state() { return core.#visibleState(); } };
  }

  suppressExternalMarkerWrite(): void {
    this.#store.suppressExternalMarkerWrite();
  }

  isUnauthenticatedPreActivationState(): boolean {
    return (
      this.activeRunnerConnectionCount() === 0 &&
      this.#store.state.connectionCount === 0 &&
      this.#store.state.ackedSourceSeq === 0 &&
      this.#store.state.committedEvents.length === 0 &&
      Object.keys(this.#store.state.leases).length === 0 &&
      Object.values(this.#store.state.tickets).every((ticket) => ticket.usedAt === null)
    );
  }

  capturePreClaimState(): StoredCoreState {
    return structuredClone(this.#store.state);
  }

  restoreUnclaimedPreClaimState(snapshot: StoredCoreState, issuedTicket?: string): boolean {
    if (
      this.activeRunnerConnectionCount() !== 0 ||
      this.#store.state.connectionCount !== snapshot.connectionCount ||
      this.#store.state.ackedSourceSeq !== snapshot.ackedSourceSeq ||
      canonicalJson(this.#store.state.identity) !== canonicalJson(snapshot.identity) ||
      JSON.stringify(this.#store.state.leases) !== JSON.stringify(snapshot.leases) ||
      JSON.stringify(this.#store.state.committedEvents) !== JSON.stringify(snapshot.committedEvents)
    ) {
      return false;
    }
    if (issuedTicket !== undefined) {
      const issuedId = credentialMaterial(issuedTicket).credentialId;
      const ticketRecord = this.#store.state.tickets[issuedId];
      if (ticketRecord && ticketRecord.usedAt !== null) return false;
    }
    for (const [credentialId, priorTicket] of Object.entries(snapshot.tickets)) {
      const currentTicket = this.#store.state.tickets[credentialId];
      if (currentTicket && currentTicket.usedAt !== priorTicket.usedAt) {
        return false;
      }
    }
    for (const [credentialId, ticketRecord] of Object.entries(this.#store.state.tickets)) {
      if (!(credentialId in snapshot.tickets) && ticketRecord.usedAt !== null) {
        return false;
      }
    }
    const candidate = structuredClone(snapshot);
    if (JSON.stringify(this.#store.state) !== JSON.stringify(candidate)) {
      this.#store.commit(candidate);
    }
    return true;
  }

  rollbackPreActivationAttachment(
    targetIdentity: DurableRecoveryIdentity,
    priorPreparedConfigurations: StoredCoreState["preparedLaunchConfigurations"],
  ): void {
    const candidate = structuredClone(this.#store.state);
    if (
      candidate.stagedRunAttachment &&
      canonicalJson(candidate.stagedRunAttachment.targetIdentity) === canonicalJson(targetIdentity) &&
      canonicalJson(candidate.identity) !== canonicalJson(targetIdentity)
    ) {
      delete candidate.stagedRunAttachment;
      candidate.schema = candidate.warmTransition ? transitionCoreStateSchema : coreStateSchema;
    }
    if (priorPreparedConfigurations === undefined) {
      delete candidate.preparedLaunchConfigurations;
    } else {
      candidate.preparedLaunchConfigurations = structuredClone(priorPreparedConfigurations);
    }
    if (JSON.stringify(candidate) !== JSON.stringify(this.#store.state)) {
      this.#store.commit(candidate);
    }
    this.#suppressedCheckpointRuns.delete(targetIdentity.runId);
    void this.flushCheckpoint().catch(() => undefined);
  }

  holdCheckpointPersistenceForRun(
    runId: string,
    options?: { releaseOnAuthentication?: boolean },
  ): { release(): void; abort(abortOptions?: { permanent?: boolean }): void } {
    if (this.#suppressedCheckpointRuns.has(runId)) {
      throw new Error("PRP checkpoint persistence for this run is suppressed until pre-activation rollback completes");
    }
    const existing = this.#checkpointHolds.get(runId);
    if (existing && !existing.settled) {
      throw new Error("PRP checkpoint persistence hold is already active for this run");
    }
    let resolveHold!: (outcome: "released" | "aborted") => void;
    const gate = new Promise<"released" | "aborted">((resolvePromise) => {
      resolveHold = resolvePromise;
    });
    let flushAfterRelease: Promise<void> | null = null;
    const entry = {
      promise: gate.then((outcome) => {
        if (outcome === "aborted" || this.#suppressedCheckpointRuns.has(runId)) {
          return;
        }
        flushAfterRelease ??= this.flushCheckpoint();
        return flushAfterRelease;
      }),
      resolve: resolveHold,
      releaseOnAuthentication: options?.releaseOnAuthentication === true,
      settled: false,
    };
    // Prevent an unhandled rejection if persistence fails after release when no
    // external caller is currently awaiting entry.promise directly.
    void entry.promise.catch(() => undefined);
    this.#checkpointHolds.set(runId, entry);
    return {
      release: () => {
        if (entry.settled) return;
        entry.settled = true;
        if (this.#checkpointHolds.get(runId) === entry) {
          this.#checkpointHolds.delete(runId);
        }
        entry.resolve("released");
      },
      abort: (_abortOptions?: { permanent?: boolean }) => {
        this.#suppressedCheckpointRuns.add(runId);
        if (this.#waitingCheckpoint?.snapshot.runId === runId) {
          this.#waitingCheckpoint = null;
          this.#queuedRevision = -1;
        }
        if (entry.settled) return;
        entry.settled = true;
        if (this.#checkpointHolds.get(runId) === entry) {
          this.#checkpointHolds.delete(runId);
        }
        entry.resolve("aborted");
      },
    };
  }

  /** Writer registration and the challenge must finish before a relaunched
   * Runner can authenticate. Its welcome still waits for the held write. */
  flushCheckpointOnRegistration(): Promise<void> {
    const hold = this.#checkpointHolds.get(checkpointRunId(this.#store.state));
    if (hold?.releaseOnAuthentication && !hold.settled) return this.#persistenceTail;
    return this.flushCheckpoint();
  }

  flushCheckpoint(): Promise<void> {
    const currentRunId = checkpointRunId(this.#store.state);
    if (this.#suppressedCheckpointRuns.has(currentRunId)) {
      return this.#persistenceTail;
    }
    const activeHold = this.#checkpointHolds.get(currentRunId);
    if (activeHold && !activeHold.settled) {
      return this.#persistenceTail.catch(() => undefined).then(() => activeHold.promise);
    }
    if (!this.#persistCheckpoint || this.#persistedRevision === this.#store.revision
      || this.#queuedRevision === this.#store.revision) {
      return this.#persistenceTail;
    }
    const snapshot = this.#captureIncrementalCheckpoint();
    const published = this.#capturePublishedState(snapshot);
    const revision = this.#store.revision;
    this.#queuedRevision = revision;
    const waiting = this.#waitingCheckpoint;
    if (waiting !== null && waiting.snapshot.runId === snapshot.runId) {
      waiting.snapshot = snapshot;
      waiting.published = published;
      waiting.revision = revision;
      return this.#persistenceTail;
    }
    const job = { snapshot, published, revision };
    this.#waitingCheckpoint = job;
    const persist = this.#persistCheckpoint;
    const pending = this.#persistenceTail.catch(() => undefined).then(async () => {
      if (this.#waitingCheckpoint === job) this.#waitingCheckpoint = null;
      const { snapshot: activeSnapshot, published: activePublished, revision: activeRevision } = job;
      if (this.#suppressedCheckpointRuns.has(activeSnapshot.runId)) {
        return;
      }
      const checkpoint = buildCheckpointWithDelta(activeSnapshot,
        this.#checkpointPersistenceFailed ? undefined : this.#lastCheckpointSnapshot);
      try {
        await persist(checkpoint);
        await this.#store.ensureExternalMarkerWrittenAsync();
        this.#lastCheckpointSnapshot = activeSnapshot;
        this.#publishedState = activePublished;
        this.#persistedRevision = activeRevision;
        this.#checkpointPersistenceFailed = false;
        this.#readableStateChanged();
      } catch (error) {
        this.#checkpointPersistenceFailed = true;
        throw error;
      }
    });
    this.#persistenceTail = pending;
    void pending.then(() => {
      if (this.#persistenceTail === pending) this.#queuedRevision = -1;
    }, () => {
      if (this.#persistenceTail === pending) this.#queuedRevision = -1;
      this.disconnectActiveRunner();
    });
    return pending;
  }

  async #flushCheckpointStatus(phase: "auth_challenge" | "normal" = "normal"): Promise<boolean> {
    const targetRunId = checkpointRunId(this.#store.state);
    if (this.#suppressedCheckpointRuns.has(targetRunId)) {
      await this.#persistenceTail.catch(() => undefined);
      return false;
    }
    if (phase === "auth_challenge") await this.flushCheckpointOnRegistration();
    else await this.flushCheckpoint();
    return !this.#suppressedCheckpointRuns.has(targetRunId);
  }

  #isPipelinedInPlaceAttachCommandFrame(
    connection: AuthorityConnection,
    value: unknown,
  ): boolean {
    if (
      connection.warmTransitionInPlaceVersion !== 1 ||
      this.#store.state.stagedRunAttachment !== undefined ||
      !isRecord(value) ||
      value.kind !== "command"
    ) {
      return false;
    }
    const wireCommand = value.payload;
    if (!isRecord(wireCommand) || wireCommand.type !== "run.attach" || !isRecord(wireCommand.payload)) {
      return false;
    }
    const nextAuthority = wireCommand.payload.paperclipNextAuthority;
    return (
      isRecord(nextAuthority) &&
      isRecord(nextAuthority.connection) &&
      nextAuthority.connection.mode === "external"
    );
  }

  #hasActiveCheckpointHold(runId: string): boolean {
    const hold = this.#checkpointHolds.get(runId);
    return Boolean(hold && !hold.settled);
  }

  #allowsSendWhenCheckpointSuppressed(value: unknown): boolean {
    return isRecord(value) && value.kind !== "ack";
  }

  #sendJson(connection: AuthorityConnection, value: unknown): void {
    if (!this.#persistCheckpoint) {
      connection.sendJson(value);
      return;
    }
    const priorTail = this.#persistenceTail;
    const frame = structuredClone(value);
    if (this.#isPipelinedInPlaceAttachCommandFrame(connection, value)) {
      const isHeldRun = this.#hasActiveCheckpointHold(checkpointRunId(this.#store.state));
      const gatePromise = isHeldRun ? priorTail : this.flushCheckpoint();
      const priorGate = connection.pendingInPlaceAttachCheckpoint ?? Promise.resolve();
      const attachGate = priorGate.then(() => gatePromise);
      connection.pendingInPlaceAttachCheckpoint = attachGate;
      void attachGate.catch((error: unknown) => {
        if (this.#protocolIntegrityError === null) {
          this.#checkpointFlushFailed(connection, error ?? new Error("checkpoint_failed"));
        } else {
          connection.close();
        }
      });
      const sending = (this.#sendQueues.get(connection) ?? Promise.resolve())
        .then(() => connection.sendJson(frame))
        .catch(() => connection.close());
      this.#sendQueues.set(connection, sending);
      void sending.finally(() => {
        if (this.#sendQueues.get(connection) === sending) this.#sendQueues.delete(connection);
      });
      return;
    }
    const kind = isRecord(frame) ? frame.kind : undefined;
    const challenge = connection.secureChannel === null && kind === "auth_challenge";
    const checkpoint = this.#flushCheckpointStatus(challenge ? "auth_challenge" : "normal");
    let checkpointFailure: unknown = null;
    const sending = (this.#sendQueues.get(connection) ?? Promise.resolve())
      .then(() => checkpoint.catch(error => { checkpointFailure = error ?? new Error("checkpoint_failed"); throw error; }))
      .then((persisted) => {
        if (!persisted && (challenge || kind === "welcome")) {
          connection.close();
        } else if (persisted || this.#allowsSendWhenCheckpointSuppressed(frame)) {
          connection.sendJson(frame);
        }
      })
      .catch(() => {
        if (checkpointFailure !== null && this.#protocolIntegrityError === null) {
          this.#checkpointFlushFailed(connection, checkpointFailure);
        } else connection.close();
      });
    this.#sendQueues.set(connection, sending);
    void sending.finally(() => {
      if (this.#sendQueues.get(connection) === sending) this.#sendQueues.delete(connection);
    });
  }

  #hasPendingWarmRunAttachCommand(): boolean {
    return this.#store.state.commands.some(
      (command) =>
        command.type === "run.attach" &&
        command.status === "pending" &&
        command.payload.paperclipNextAuthority !== undefined,
    );
  }

  /**
   * True when the live authenticated PRP stream has zero pending commands,
   * zero queued/unacknowledged frames, no active warm transition, and all
   * semantic tool calls settled — allowing warm attach after a completed turn
   * to skip redundant remote `session.snapshot` probes.
   */
  isLiveConnectionVerifiedQuiescentForWarmAttach(): boolean {
    if (
      this.#protocolIntegrityError !== null ||
      this.#checkpointPersistenceFailed ||
      this.#store.state.warmTransition !== undefined ||
      this.#queuedCommandResults.size > 0 ||
      this.#store.state.commands.some((command) => command.status === "pending") ||
      !this.semanticToolResultsSettled()
    ) {
      return false;
    }
    const authenticated = [...this.#connections].filter(
      (connection) => connection.secureChannel !== null,
    );
    if (authenticated.length !== 1) return false;
    const active = authenticated[0]!;
    return (
      !active.replayOnly &&
      active.activationReceipt === null &&
      active.completedOldReplayReceipt === null &&
      active.terminalLifecycleCommandId === null &&
      active.queuedInboundFrames === 0 &&
      active.unacknowledgedEvents === 0 &&
      !active.awaitingAttachBurstTerminal &&
      active.warmTransitionVersion === 1
    );
  }

  /**
   * True when a single live authenticated runner connection negotiated v1
   * in-place warm authority rotation over the existing encrypted WebSocket.
   */
  supportsInPlaceWarmRotation(): boolean {
    if (
      this.#protocolIntegrityError !== null ||
      this.#checkpointPersistenceFailed ||
      this.#store.state.warmTransition !== undefined ||
      this.#store.state.stagedRunAttachment !== undefined
    ) {
      return false;
    }
    const authenticated = [...this.#connections].filter(
      (connection) => connection.secureChannel !== null,
    );
    if (authenticated.length !== 1) return false;
    const active = authenticated[0]!;
    return (
      !active.replayOnly &&
      active.activationReceipt === null &&
      active.completedOldReplayReceipt === null &&
      active.terminalLifecycleCommandId === null &&
      active.warmTransitionVersion === 1 &&
      active.warmTransitionInPlaceVersion === 1
    );
  }

  getCommand(commandId: string): DurableRecoveryCoreCommand | undefined {
    const state = this.store.state;
    return state.commands.find(command => command.commandId === commandId)
      ?? (state.warmTransition?.command.commandId === commandId ? state.warmTransition.command : undefined)
      ?? (state.completedWarmTransition?.command.commandId === commandId ? state.completedWarmTransition.command : undefined);
  }

  #getCommand(commandId: string): DurableRecoveryCoreCommand | undefined {
    return (
      this.#store.state.commands.find(
        (command) => command.commandId === commandId,
      ) ??
      (this.#store.state.warmTransition?.command.commandId === commandId
        ? this.#store.state.warmTransition.command
        : undefined) ??
      (this.#store.state.completedWarmTransition?.command.commandId ===
      commandId
        ? this.#store.state.completedWarmTransition.command
        : undefined)
    );
  }

  #retainsSourceInputs(): boolean {
    const owner = this.#authorityRunId();
    return this.#semanticInputMode === "retain_only" || (owner !== undefined && owner !== this.#identity.runId);
  }

  enableSemanticInputDispatch(identity: DurableRecoveryIdentity): void {
    if ((this.#authorityRunId() !== undefined && this.#authorityRunId() !== identity.runId)
      || canonicalJson(this.#identity) !== canonicalJson(identity) || this.#store.state.warmTransition) {
      throw new Error("native_runner_source_attachment_pending");
    }
    if (this.#semanticInputMode === "dispatch") return;
    if (this.#identity.runId === this.#semanticInputSourceRunId
      || this.activeRunnerConnectionCount() !== 1 || !this.semanticToolResultsSettled()) {
      throw new Error("native_runner_source_attachment_pending");
    }
    this.#semanticInputMode = "dispatch";
    this.#semanticInputSourceRunId = null;
  }

  #semanticRecoveryPass: Promise<void> | null = null;

  recoverPendingSemanticInputs(): Promise<void> {
    const pass = (this.#semanticRecoveryPass ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#recoverPendingSemanticInputsOnce());
    this.#semanticRecoveryPass = pass;
    void pass.finally(() => {
      if (this.#semanticRecoveryPass === pass) this.#semanticRecoveryPass = null;
    }).catch(() => undefined);
    return pass;
  }

  /**
   * While a follow-up run retains its source run's inputs, settle each source
   * tool input whose owner is provably gone, as restart recovery does for the
   * run that owns it (`orphaned-tool-callback.ts`). An input qualifies only
   * when an earlier controller journaled it before this controller started,
   * the provider turn that issued it has closed, and this process does not run
   * or own its callback. It settles as interrupted with an unknown outcome and
   * is never executed or replayed under any run's authority. Every other
   * unanswered source input keeps blocking attachment. Returns the queued
   * result command IDs.
   */
  async settleOrphanedSourceToolInputs(): Promise<string[]> {
    if (!this.#retainsSourceInputs() || this.#semanticCallbacksRetired) return [];
    const identity = this.#identity;
    const events = this.#store.state.committedEvents;
    const lastTurnStart = events.findLastIndex((event) => event.eventType === "turn.started");
    const lastTurnEnd = events.findLastIndex((event) =>
      ["turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled"].includes(event.eventType));
    if (lastTurnEnd < 0 || lastTurnStart > lastTurnEnd) return [];
    // Select every eligible input from a snapshot before queuing any result:
    // queuing can compact a full command journal and splice settled events out
    // of the live array, which would shift later inputs past a live iterator.
    const correlation = canonicalJson({ runId: identity.runId, normalizedSessionId: identity.normalizedSessionId,
      turnId: identity.turnId, itemId: identity.itemId });
    const candidates: Array<{ event: PrpEvent; semantic: Record<string, unknown> & { callId: string; operationId: string } }> = [];
    for (const saved of events.slice(0, lastTurnEnd + 1)) {
      if (!this.#restoredToolInputEventIds.has(saved.sourceEventId)) continue;
      if (!unsettledSemanticInput(saved, this.#store.state)) continue;
      const event = saved.envelope.payload as PrpEvent;
      const semantic = (event.payload as Record<string, unknown>).semantic_tool as Record<string, unknown> | undefined;
      if (!semantic || event.runId !== identity.runId || event.normalizedSessionId !== identity.normalizedSessionId) continue;
      if (typeof semantic.callId !== "string" || typeof semantic.operationId !== "string") continue;
      if (canonicalJson(semantic.correlation) !== correlation) continue;
      candidates.push({ event, semantic: semantic as Record<string, unknown> & { callId: string; operationId: string } });
    }
    const queued: string[] = [];
    for (const { event, semantic } of candidates) {
      const commandId = semanticToolCommandId(identity.runId, semantic.callId);
      if (this.#pendingSemanticCalls.has(commandId) || this.#getCommand(commandId)) continue;
      if (toolCallbackOwnedByThisProcess(identity.runId, semantic.callId)) continue;
      const outcome = interruptedToolCallbackOutcome();
      this.#settlingOrphanedSourceInput = true;
      try {
        this.queueCommand("semantic_tool.result", {
          callId: semantic.callId, operationId: semantic.operationId,
          sourceEventId: event.sourceEventId, sourceEventType: event.eventType,
          correlation: { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId,
            turnId: identity.turnId, itemId: event.itemId ?? identity.itemId },
          inputDigest: canonicalDigest(semantic.input), result: outcome.result, isError: true,
        }, commandId, true);
        this.#unresolvedSemanticFailures.delete(expiredSemanticCallKey(semantic.callId, semantic.operationId));
      } finally {
        this.#settlingOrphanedSourceInput = false;
      }
      queued.push(commandId);
    }
    if (queued.length > 0) await this.flushCheckpoint();
    return queued;
  }

  async #recoverPendingSemanticInputsOnce(): Promise<void> {
    if (this.#retainsSourceInputs() || !this.#recoverSemanticToolInput) return;
    const identity = this.#identity;
    for (const saved of [...this.#store.state.committedEvents]) {
      if (this.#retainsSourceInputs() || this.#identity !== identity || this.#semanticCallbacksRetired) return;
      if (!this.#store.state.committedEvents.some((event) => event.sourceEventId === saved.sourceEventId)) continue;
      if (!unsettledSemanticInput(saved, this.#store.state)) continue;
      const event = saved.envelope.payload as PrpEvent;
      const semantic = (event.payload as Record<string, unknown>).semantic_tool as Record<string, unknown>;
      if (!semantic || event.runId !== identity.runId || event.normalizedSessionId !== identity.normalizedSessionId) continue;
      if (typeof semantic.callId !== "string" || typeof semantic.operationId !== "string") continue;
      const commandId = semanticToolCommandId(identity.runId, semantic.callId);
      if (this.#pendingSemanticCalls.has(commandId) || this.#getCommand(commandId)) continue;
      this.#pendingSemanticCalls.add(commandId);
      try {
        const call = { callId: semantic.callId, operationId: semantic.operationId, input: semantic.input,
          sourceEventId: event.sourceEventId, sourceEventType: event.eventType,
          correlation: { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId,
            turnId: identity.turnId, itemId: event.itemId ?? identity.itemId } };
        const admission: SemanticInputAdmission = this.#liveDispatchedSemanticCalls.has(commandId)
          ? "this_controller" : "earlier_controller";
        const outcome = await this.#recoverSemanticToolInput({ ...call, admission });
        if (this.#identity !== identity || this.#semanticCallbacksRetired || this.#retainsSourceInputs()) return;
        if (!outcome || this.#getCommand(commandId)) continue;
        const expired = expiredSemanticCallMap(this.#store.state.committedEvents, identity);
        const expiredSeq = expired.get(expiredSemanticCallKey(call.callId, call.operationId));
        if (expiredSeq !== undefined && expiredSeq > saved.sourceSeq) continue;
        const { input, ...metadata } = call;
        try {
          this.queueCommand("semantic_tool.result", { ...metadata, inputDigest: canonicalDigest(input),
            result: outcome.result, isError: outcome.isError === true }, commandId, true);
          this.#unresolvedSemanticFailures.delete(expiredSemanticCallKey(call.callId, call.operationId));
        } catch (error) {
          if (error instanceof CommandJournalLimitError) {
            this.#recordSemanticFailure(identity.runId, call, "persist_result", error.code, saved.sourceSeq);
            continue;
          }
          throw error;
        }
        await this.flushCheckpoint();
      } finally {
        this.#pendingSemanticCalls.delete(commandId);
      }
    }
  }

  get connectUrl(): string {
    if (this.#port === null) {
      throw new Error("Durable PRP control plane is not listening.");
    }
    return `ws://127.0.0.1:${this.#port}/durableRecovery/connect`;
  }

  async start(port = 0): Promise<void> {
    if (this.#server !== null) {
      throw new Error("Durable PRP control plane is already running.");
    }
    const server = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    this.#server = server;
    server.on("upgrade", (request, socket, head) =>
      this.handleUpgrade(request, socket, "/durableRecovery/connect", head),
    );
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Durable PRP control plane did not bind a TCP port.");
    }
    this.#port = address.port;
  }

  async stop(): Promise<void> {
    for (const connection of this.#connections) {
      connection.close();
    }
    this.#connections.clear();
    const server = this.#server;
    this.#server = null;
    this.#port = null;
    if (server !== null) {
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
    }
  }

  /** Join admitted wire work after ingress has stopped, including queued
   * frames on already-closed connections. This proves settlement, not a
   * successful commit or reusable checkpoint; callers still inspect those
   * durable receipts and own the wait's deadline. Ordinary stop stays bounded
   * by socket ownership rather than arbitrary external commit callbacks. */
  async drainPendingConnectionProcessing(): Promise<void> {
    const assertIngressStopped = () => {
      if (this.#server !== null || this.#connections.size !== 0)
        throw new Error("Connection processing drain requires stopped ingress.");
    };
    assertIngressStopped();
    while (this.#connectionProcessing.size > 0) {
      await Promise.allSettled([...this.#connectionProcessing.values()]);
      assertIngressStopped();
    }
    // Events committed without their own durable write (non-checkpoint
    // streaming) owe the state file one final write before a retiring
    // controller hands the directory to a successor. An indeterminate writer
    // has nothing new it can durably assert. The write is once-only and stops
    // at retirement: a repeated drain after a successor took the directory
    // must not roll its newer state back.
    if (!this.#finalDrainWriteDone && !this.#semanticCallbacksRetired && !this.#store.writeIndeterminate) {
      this.#store.save();
      this.#finalDrainWriteDone = true;
    }
  }

  /** Retire this journal writer after stopped ingress is fully joined. A late
   * external effect keeps its committed input pending for reconciliation;
   * it must never overwrite the successor controller's durable state. */
  retireSemanticToolCallbacks(): void {
    if (this.#server !== null || this.#connections.size !== 0 || this.#connectionProcessing.size !== 0) {
      throw new Error("Semantic callback retirement requires drained, stopped ingress.");
    }
    this.#semanticCallbacksRetired = true;
  }

  /** Forces a resumable re-authentication after an immutable run attachment rotates. */
  disconnectActiveRunner(): void {
    const connections = [...this.#connections];
    this.#connections.clear();
    for (const connection of connections) connection.close();
  }

  /** Plain snapshot replies can overtake queued events. Use the local latch
   * only while the authenticated owner has no wire work already in flight. */
  checkProtocolIntegrityIfIdle(): boolean {
    if (this.#protocolIntegrityError !== null) throw this.#protocolIntegrityError;
    const owner = this.#eventOwner;
    return owner !== null &&
      this.#connections.has(owner) &&
      this.#hasAuthenticatedFrameAuthority(owner) &&
      !owner.replayOnly &&
      owner.terminalLifecycleCommandId === null &&
      !this.#retainsSourceInputs() &&
      this.#store.state.warmTransition === undefined &&
      this.#connectionProcessing.size === 0 &&
      this.#sendQueues.size === 0 &&
      this.#queuedRevision === -1 &&
      !this.#checkpointPersistenceFailed &&
      (!this.#persistCheckpoint || this.#persistedRevision === this.#store.revision) &&
      this.#nextPendingCommand().length === 0 &&
      this.#pendingSemanticCalls.size === 0 &&
      this.semanticToolResultsSettled();
  }

  activeRunnerProtocolVersion(): number | null {
    return this.#eventOwner?.lease?.protocolVersion ?? null;
  }

  activeRunnerConnectionCount(): number {
    return [...this.#connections].filter(
      (connection) => connection.secureChannel !== null,
    ).length;
  }

  /**
   * Milliseconds since the last authenticated Runner connection closed, or
   * null when a Runner is connected or has never authenticated.
   */
  runnerDisconnectedForMs(now = Date.now()): number | null {
    if (this.#runnerDisconnectedAt === null || this.activeRunnerConnectionCount() > 0) return null;
    return Math.max(0, now - this.#runnerDisconnectedAt);
  }

  #recordSemanticFailure(
    runId: string,
    call: { callId: string; operationId: string },
    stage: "persist_result" | "dispatch",
    code: string,
    sourceSeq: number,
  ): void {
    this.#semanticResultPersistenceFailed = true;
    const key = expiredSemanticCallKey(call.callId, call.operationId);
    const previous = this.#unresolvedSemanticFailures.get(key);
    this.#unresolvedSemanticFailures.set(key, {
      runId,
      callId: call.callId,
      operationId: call.operationId,
      sourceSeq: previous?.runId === runId ? Math.max(previous.sourceSeq, sourceSeq) : sourceSeq,
    });
    this.#semanticResultFailures.push({
      callId: call.callId,
      operationId: call.operationId,
      stage,
      code,
    });
    this.#semanticResultFailures = this.#semanticResultFailures.slice(-20);
  }

  #resetRunScopedSemanticTracking(): void {
    this.#unresolvedSemanticFailures.clear();
    this.#semanticResultPersistenceFailed = false;
    this.#semanticResultFailures = [];
    this.#pendingSemanticCalls.clear();
    this.#liveDispatchedSemanticCalls.clear();
  }

  #evictionContext(stateIdentity: DurableRecoveryIdentity): EvictionCandidateContext | undefined {
    if (stateIdentity.runId !== this.#identity.runId) return undefined;
    const activeFailureKeys = new Set<string>();
    for (const [key, failure] of this.#unresolvedSemanticFailures.entries()) {
      if (failure.runId === stateIdentity.runId) activeFailureKeys.add(key);
    }
    if (this.#pendingSemanticCalls.size === 0 && activeFailureKeys.size === 0) {
      return undefined;
    }
    return {
      activeSemanticCommandIds: this.#pendingSemanticCalls,
      activeSemanticCallKeys: activeFailureKeys,
    };
  }

  /** A reusable close requires every admitted callback's exact durable result. */
  semanticToolResultsSettled(): boolean {
    const expired = expiredSemanticCallMap(
      this.#store.state.committedEvents,
      this.#store.state.identity,
    );
    const currentRunId = this.#store.state.identity.runId;
    const hasUnexpiredPersistenceFailure = [...this.#unresolvedSemanticFailures.entries()].some(
      ([key, failure]) => {
        if (failure.runId !== currentRunId) return false;
        const expiredSeq = expired.get(key);
        return expiredSeq === undefined || expiredSeq <= failure.sourceSeq;
      },
    );
    let expiredCommandIds: Set<string> | null = null;
    const isExpiredPendingCommandId = (commandId: string): boolean => {
      if (expired.size === 0) return false;
      if (expiredCommandIds === null) {
        expiredCommandIds = new Set();
        for (const key of expired.keys()) {
          const callId = key.slice(0, key.indexOf("\0"));
          expiredCommandIds.add(semanticToolCommandId(this.#store.state.identity.runId, callId));
        }
      }
      return expiredCommandIds.has(commandId);
    };
    return (
      !hasUnexpiredPersistenceFailure &&
      [...this.#pendingSemanticCalls].every(isExpiredPendingCommandId) &&
      !this.#store.state.commands.some(
        (command) =>
          command.type === "semantic_tool.result" &&
          command.status !== "completed" &&
          !isExpiredSemanticCommand(command, this.#store.state, expired),
      ) &&
      !this.#store.state.committedEvents.some((event) =>
        unsettledSemanticInput(event, this.#store.state, expired),
      )
    );
  }

  /** Safe run-log evidence: identities and delivery state, never tool contents. */
  semanticToolSettlementDiagnostics(): Record<string, unknown> {
    const expired = expiredSemanticCallMap(
      this.#store.state.committedEvents,
      this.#store.state.identity,
    );
    const pending = this.#store.state.committedEvents.filter((event) =>
      unsettledSemanticInput(event, this.#store.state, expired),
    );
    return {
      persistenceFailed: this.#semanticResultPersistenceFailed,
      failures: this.#semanticResultFailures,
      pending: pending.map((entry) => {
        const event = entry.envelope.payload as Record<string, unknown>;
        const payload = event.payload as Record<string, unknown>;
        const tool = payload.semantic_tool as Record<string, unknown>;
        return {
          sourceEventId: entry.sourceEventId,
          callId: tool.callId,
          operationId: tool.operationId,
          inputDigest: canonicalDigest(tool.input),
        };
      }),
      deliveries: this.#store.state.commands
        .filter(
          (command) =>
            command.type === "semantic_tool.result" &&
            command.status !== "completed" &&
            !isExpiredSemanticCommand(command, this.#store.state, expired),
        )
        .map((command) => ({
          commandId: command.commandId,
          callId: command.payload.callId,
          operationId: command.payload.operationId,
          status: command.status,
        })),
    };
  }

  /**
   * Atomically advances a settled reusable runner to a new run authority while
   * retaining its existing connection lease secret. The runner performs the
   * matching state transition only after acknowledging `run.attach`.
   */
  rotateRunIdentity(
    identity: DurableRecoveryIdentity,
    runAttachTemplate?: Record<string, unknown>,
  ): void {
    if (this.#protocolIntegrityError !== null)
      throw this.#protocolIntegrityError;
    const completed = this.#store.state.completedWarmTransition;
    if (
      completed &&
      canonicalJson(identity) === canonicalJson(this.#identity) &&
      canonicalJson(identity) === canonicalJson(completed.receipt.newIdentity)
    ) {
      const { paperclipNextAuthority: _boundary, ...template } =
        completed.command.payload;
      if (
        runAttachTemplate !== undefined &&
        controllerJson(runAttachTemplate) !== controllerJson(template)
      ) {
        throw new Error(
          "Completed warm transition template conflicts with its exact command.",
        );
      }
      return;
    }
    const transition = this.#store.state.warmTransition;
    if (transition) {
      if (transition.phase === "awaiting_result")
        throw new Error("Warm transition result is not yet authenticated.");
      if (
        canonicalJson(identity) !==
        canonicalJson(transition.receipt.newIdentity)
      ) {
        throw new Error(
          "Warm run transition target conflicts with its durable receipt.",
        );
      }
      // The new authenticated peer, not an attach-result observer, owns the
      // activation boundary. Keep the old credential and command replay lane.
      if (runAttachTemplate !== undefined) {
        const { paperclipNextAuthority: _boundary, ...expectedTemplate } =
          transition.command.payload;
        if (
          controllerJson(runAttachTemplate) !== controllerJson(expectedTemplate)
        ) {
          throw new Error(
            "Warm run transition template conflicts with its exact command.",
          );
        }
        const candidate = structuredClone(this.#store.state);
        candidate.runAttachTemplate = structuredClone(runAttachTemplate);
        this.#store.commit(candidate);
      }
      return;
    }
    if (
      this.#store.state.commands.some(
        (command) => command.type === "run.attach",
      )
    ) {
      throw new Error(
        "Warm run identity rotation requires a durable transition receipt.",
      );
    }
    if (
      !Object.values(identity).every(
        (value) => typeof value === "string" && stableIdPattern.test(value),
      ) ||
      identity.runnerInstanceId !== this.#identity.runnerInstanceId ||
      identity.environmentLeaseId !== this.#identity.environmentLeaseId ||
      identity.normalizedSessionId !== this.#identity.normalizedSessionId ||
      identity.runId === this.#identity.runId ||
      this.#store.state.commands.some((command) => command.status === "pending")
    ) {
      throw new Error("Durable PRP run identity rotation is invalid.");
    }
    if (this.#authorityRunId() !== undefined && this.#authorityRunId() !== this.#identity.runId) {
      this.#semanticInputMode = "retain_only";
      this.#semanticInputSourceRunId ??= this.#identity.runId;
    }
    this.disconnectActiveRunner();
    const leases = Object.fromEntries(
      Object.entries(this.#store.state.leases).map(([key, lease]) => [
        key,
        { ...lease, identity: structuredClone(identity) },
      ]),
    );
    Object.assign(this.#store.state, initialCoreState(identity), {
      bootstrapHistory: this.#store.state.bootstrapHistory
        ? { ...structuredClone(this.#store.state.bootstrapHistory), adopted: true } : undefined,
      leases,
      runAttachTemplate:
        runAttachTemplate === undefined
          ? null
          : structuredClone(runAttachTemplate),
    });
    delete this.#store.state.compactedThroughControllerSeq;
    this.#identity = structuredClone(identity);
    this.#resetRunScopedSemanticTracking();
    this.#store.save();
  }

  /**
   * Retain the connection-free provider preparation payload before the first
   * runner bootstrap. Completed command history is bounded and may be
   * compacted before a warm continuation arrives, so it cannot be the sole
   * source for a later run.attach. Repeating the same write is idempotent;
   * changing an established seed fails closed.
   */
  queuedCommandResultProgressAt(commandId: string): number | null {
    const queued = this.#queuedCommandResults.get(commandId);
    return queued === undefined ? null : Math.max(queued.queuedAt, this.#inboundFrameSettledAt);
  }

  committedEventProgressAt(): number | null {
    return this.#eventCommittedAt;
  }

  withdrawUndeliveredTerminalCommands(): string[] {
    if (this.#store.state.warmTransition) return [];
    const commands = this.#store.state.commands;
    const firstPending = commands.findIndex((command) => command.status === "pending");
    if (firstPending < 0) return [];
    const suffix = commands.slice(firstPending);
    const kept = suffix.filter((command) => !this.#isTerminalLifecycleCommand(command));
    if (kept.length === suffix.length) return [];
    const withdrawn = suffix.filter((command) => this.#isTerminalLifecycleCommand(command));
    for (const command of withdrawn) delete this.#store.state.commandDeliveryCounts[command.commandId];
    const baseSeq = Math.max(
      this.#store.state.compactedThroughControllerSeq ?? 0,
      firstPending > 0 ? commands[firstPending - 1]!.controllerSeq : 0,
    );
    kept.forEach((command, index) => { command.controllerSeq = baseSeq + index + 1; });
    commands.splice(firstPending, suffix.length, ...kept);
    this.#store.save();
    return withdrawn.map((command) => command.type);
  }

  persistRunAttachTemplate(runAttachTemplate: Record<string, unknown>): void {
    if (!isRecord(runAttachTemplate.provider)) {
      throw new Error("Durable PRP run attachment template is invalid.");
    }
    const existing = this.#store.state.runAttachTemplate;
    if (
      existing !== undefined &&
      existing !== null &&
      controllerJson(existing) !== controllerJson(runAttachTemplate)
    ) {
      throw new Error("Durable PRP run attachment template conflicts.");
    }
    if (existing !== undefined && existing !== null) return;
    this.#store.state.runAttachTemplate = structuredClone(runAttachTemplate);
    this.#store.save();
  }

  #assertCommandWithinJournalLimit(command: DurableRecoveryCoreCommand): void {
    const commandBytes = Buffer.byteLength(JSON.stringify(command));
    if (commandBytes <= maxCommandBytes) return;
    const error = new CommandJournalLimitError("command_payload_too_large");
    const catalog = command.payload.authorizedTools;
    if (
      command.controllerSeq === 1 &&
      command.type === "run.prepare" &&
      isRecord(catalog) &&
      typeof catalog.catalogDigest === "string"
    ) {
      const { runId, runnerInstanceId, normalizedSessionId } = this.#identity;
      initialCatalogRejections.set(error, {
        runId,
        runnerInstanceId,
        normalizedSessionId,
        commandId: command.commandId,
        catalogDigest: catalog.catalogDigest,
        requiredReduction: commandBytes - maxCommandBytes,
      });
    }
    throw error;
  }

  replaceUnclaimedBootstrapAttachTemplate(
    runAttachTemplate: Record<string, unknown>,
    preparedLaunchConfiguration?: PreparedLaunchConfigurationBinding,
  ): void {
    this.#store.assertWritable();
    if (!isRecord(runAttachTemplate.provider)) {
      throw new Error("Durable PRP run attachment template is invalid.");
    }
    if (preparedLaunchConfiguration !== undefined) {
      const { identity, configurationId, launchPolicy } = preparedLaunchConfiguration;
      if (
        !exactIdentity(identity) ||
        typeof configurationId !== "string" ||
        !configurationId.trim() ||
        configurationId.length > 1024 ||
        (launchPolicy !== undefined && !isPreparedLaunchPolicy(launchPolicy))
      ) {
        throw new Error("runner_prepared_launch_configuration_invalid");
      }
      if (canonicalJson(identity) !== canonicalJson(this.#identity)) {
        throw new Error("runner_prepared_launch_configuration_changed");
      }
    }
    if (
      this.activeRunnerConnectionCount() !== 0 ||
      !isUnclaimedBootstrapState(this.#store.state, this.#identity)
    ) {
      throw new Error("Durable PRP run attachment template conflicts.");
    }
    const prepareCommand = this.#store.state.commands[0];
    if (prepareCommand?.type !== "run.prepare") {
      throw new Error("Durable PRP run attachment template conflicts.");
    }
    const existing = this.#store.state.runAttachTemplate;
    const configurationUnchanged =
      preparedLaunchConfiguration === undefined ||
      (this.preparedLaunchConfigurationId(preparedLaunchConfiguration.identity) === preparedLaunchConfiguration.configurationId &&
        canonicalJson(this.preparedLaunchPolicy(preparedLaunchConfiguration.identity) ?? null) ===
          canonicalJson(preparedLaunchConfiguration.launchPolicy ?? null));
    if (
      existing !== undefined &&
      existing !== null &&
      controllerJson(existing) === controllerJson(runAttachTemplate) &&
      controllerJson(prepareCommand.payload) === controllerJson(runAttachTemplate) &&
      configurationUnchanged
    ) {
      return;
    }
    const nextTemplate = structuredClone(runAttachTemplate);
    const nextCommand: DurableRecoveryCoreCommand = {
      ...prepareCommand,
      payload: structuredClone(nextTemplate),
    };
    this.#assertCommandWithinJournalLimit(nextCommand);
    this.#store.state.runAttachTemplate = nextTemplate;
    this.#store.state.commands[0] = nextCommand;
    if (preparedLaunchConfiguration !== undefined) {
      this.#store.state.preparedLaunchConfigurations = [
        {
          identity: structuredClone(preparedLaunchConfiguration.identity),
          configurationId: preparedLaunchConfiguration.configurationId,
          ...(preparedLaunchConfiguration.launchPolicy
            ? { launchPolicy: structuredClone(preparedLaunchConfiguration.launchPolicy) } : {}),
        },
      ];
    }
    this.#store.save({ eventsUnchanged: true });
  }

  preparedLaunchConfigurationId(identity: DurableRecoveryIdentity): string | undefined {
    return this.#preparedLaunchBinding(identity)?.configurationId;
  }

  /** The launch policy kept with an identity's configuration binding; absent for an older checkpoint. */
  preparedLaunchPolicy(identity: DurableRecoveryIdentity): PreparedLaunchPolicy | undefined {
    const policy = this.#preparedLaunchBinding(identity)?.launchPolicy;
    return policy ? structuredClone(policy) : undefined;
  }

  #preparedLaunchBinding(identity: DurableRecoveryIdentity): PreparedLaunchConfigurationBinding | undefined {
    return this.#store.state.preparedLaunchConfigurations?.find(binding =>
      canonicalJson(binding.identity) === canonicalJson(identity));
  }

  /** Called only after the environment has validated a prepared launch. */
  persistPreparedLaunchConfiguration(
    identity: DurableRecoveryIdentity,
    configurationId: string,
    launchPolicy?: PreparedLaunchPolicy,
    options?: { allowReplaceMatchingPolicy?: boolean },
  ): void {
    this.#store.assertWritable();
    if (!exactIdentity(identity) || typeof configurationId !== "string" || !configurationId.trim() || configurationId.length > 1024
      || (launchPolicy !== undefined && !isPreparedLaunchPolicy(launchPolicy))) {
      throw new Error("runner_prepared_launch_configuration_invalid");
    }
    const existing = this.#preparedLaunchBinding(identity);
    if (existing !== undefined) {
      if (existing.configurationId !== configurationId) {
        if (
          options?.allowReplaceMatchingPolicy === true &&
          launchPolicy !== undefined &&
          canonicalJson(existing.launchPolicy ?? null) === canonicalJson(launchPolicy)
        ) {
          this.#store.state.preparedLaunchConfigurations = this.#store.state.preparedLaunchConfigurations!.map(binding =>
            binding === existing
              ? { identity: structuredClone(identity), configurationId, launchPolicy: structuredClone(launchPolicy) }
              : binding);
          this.#store.save({ eventsUnchanged: true, commandsUnchanged: true });
          return;
        }
        throw new Error("runner_prepared_launch_configuration_changed");
      }
      if (launchPolicy === undefined || canonicalJson(existing.launchPolicy ?? null) === canonicalJson(launchPolicy)) return;
      // One configuration ID covers one policy, so only a binding saved before the policy was kept gains it.
      if (existing.launchPolicy !== undefined) throw new Error("runner_prepared_launch_configuration_changed");
      // Replace the list: the checkpoint header is cached by its reference.
      this.#store.state.preparedLaunchConfigurations = this.#store.state.preparedLaunchConfigurations!.map(binding =>
        binding === existing ? { ...binding, launchPolicy: structuredClone(launchPolicy) } : binding);
      this.#store.save();
      return;
    }
    const current = this.#store.state.preparedLaunchConfigurations?.filter(binding =>
      canonicalJson(binding.identity) === canonicalJson(this.#identity)) ?? [];
    this.#store.state.preparedLaunchConfigurations = [...current, {
      identity: structuredClone(identity), configurationId,
      ...(launchPolicy ? { launchPolicy: structuredClone(launchPolicy) } : {}),
    }];
    this.#store.save();
  }

  unclaimedBootstrapCheckpoint() {
    if (!isUnclaimedBootstrapState(this.#store.state, this.#identity)) return null;
    return inspectUnclaimedBootstrapCheckpoint(
      captureCheckpoint(this.#store.state, this.#expectedRunnerVersion, this.#expectedRunnerDigest).records,
      this.#identity,
    );
  }

  expectedRunner(): { version: string; digest: string } {
    return { version: this.#expectedRunnerVersion, digest: this.#expectedRunnerDigest };
  }

  acceptRelaunchedRunner(
    bootstrapTicket: string,
    runner: { version: string; digest: string },
    parked: { version: string; digest: string } | null = { version: this.#expectedRunnerVersion, digest: this.#expectedRunnerDigest },
  ): void {
    this.#store.assertWritable();
    const expected = runner.version === this.#expectedRunnerVersion && runner.digest === this.#expectedRunnerDigest;
    if (!stableIdPattern.test(runner.version) || !runnerDigestPattern.test(runner.digest)
      || (parked === null ? !expected : !runnerVersionCanResume(runner.version, parked.version))) {
      throw new Error("native_runner_relaunched_build_unaccepted");
    }
    if (expected) return;
    const credentialId = credentialMaterial(bootstrapTicket).credentialId;
    const ticket = this.#store.state.tickets[credentialId];
    if (this.activeRunnerConnectionCount() !== 0 || !ticket || ticket.usedAt !== null
      || canonicalJson(ticket.identity) !== canonicalJson(this.#identity)
      || ticket.runnerVersion !== this.#expectedRunnerVersion || ticket.runnerDigest !== this.#expectedRunnerDigest) {
      throw new Error("native_runner_relaunched_build_unaccepted");
    }
    const candidate = structuredClone(this.#store.state);
    candidate.tickets[credentialId] = { ...ticket, runnerVersion: runner.version, runnerDigest: runner.digest };
    this.#store.commit(candidate);
    this.#expectedRunnerVersion = runner.version;
    this.#expectedRunnerDigest = runner.digest;
  }

  issueBootstrapTicket(ttlMs = 5_000): string {
    this.#store.assertWritable();
    if (this.#store.state.warmTransition) {
      throw new Error(
        "Warm transition recovery requires its explicit one-use bootstrap capability.",
      );
    }
    if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 60_000) {
      throw new Error("Durable PRP bootstrap TTL is invalid.");
    }
    this.#pruneCredentials();
    const ticket = `bootstrap_${randomUUID()}`;
    const material = credentialMaterial(ticket);
    const expiresAtUnixMs = Date.now() + ttlMs;
    this.#store.state.tickets[material.credentialId] = {
      recordId: `bootstrap_ticket_${randomUUID()}`,
      credentialId: material.credentialId,
      authKeyDigest: `sha256:${material.authKey.toString("hex")}`,
      identity: structuredClone(this.#identity),
      runnerVersion: this.#expectedRunnerVersion,
      runnerDigest: this.#expectedRunnerDigest,
      expiresAt: new Date(expiresAtUnixMs).toISOString(),
      expiresAtUnixMs,
      usedAt: null,
    };
    this.#store.state.freshBootstraps += 1;
    if (this.#store.state.bootstrapHistory) this.#store.state.bootstrapHistory.credentialsIssued += 1;
    this.#store.save();
    return ticket;
  }

  /** Import exact durable handoff evidence for a caller-verified surviving participant; issues no credential. */
  prepareWarmTransitionAdoption(input: { transitionId: string; runnerState: Record<string, unknown> }): void {
    this.#store.assertWritable();
    const pending = input.runnerState.warmTransition;
    const proof = warmTransitionRecoveryProof({ controlPlaneState: this.#store.state, runnerState: input.runnerState,
      expectedNewIdentity: (isRecord(pending) && isRecord(pending.receipt) ? pending.receipt.newIdentity : null) as DurableRecoveryIdentity,
      expectedRunnerVersion: this.#expectedRunnerVersion, expectedRunnerDigest: this.#expectedRunnerDigest });
    if (!proof || proof.transition.receipt.transitionId !== input.transitionId || !this.#store.state.stagedRunAttachment) {
      throw new Error("Warm transition adoption snapshot proof is not authorized.");
    }
    if (this.#store.state.warmTransition && controllerJson(this.#store.state.warmTransition) === controllerJson(proof.transition)) return;
    const candidate = structuredClone(this.#store.state);
    candidate.schema = stagedCoreStateSchema;
    candidate.warmTransition = structuredClone(proof.transition);
    this.#store.commit(candidate);
  }

  /** Caller-owned recovery admission is required; a receipt is not a credential. */
  issueWarmTransitionBootstrapTicket(
    input: {
      transitionId: string;
      runnerState: Record<string, unknown>;
    },
    ttlMs = 5_000,
  ): string {
    this.#store.assertWritable();
    const pending = input.runnerState.warmTransition;
    const proof = warmTransitionRecoveryProof({
      controlPlaneState: this.#store.state,
      runnerState: input.runnerState,
      expectedNewIdentity: (isRecord(pending) && isRecord(pending.receipt)
        ? pending.receipt.newIdentity
        : null) as DurableRecoveryIdentity,
      expectedRunnerVersion: this.#expectedRunnerVersion,
      expectedRunnerDigest: this.#expectedRunnerDigest,
    });
    if (
      !proof ||
      input.transitionId !== proof.transition.receipt.transitionId ||
      !Number.isInteger(ttlMs) ||
      ttlMs < 1_000 ||
      ttlMs > 60_000
    ) {
      throw new Error(
        "Warm transition bootstrap snapshot proof is not authorized.",
      );
    }
    const { transition, original, requested } = proof;
    const ticket = `bootstrap_${randomUUID()}`;
    const material = credentialMaterial(ticket);
    const expiresAtUnixMs = Math.min(
      Date.now() + ttlMs,
      original.expiresAtUnixMs,
    );
    const candidate = structuredClone(this.#store.state);
    candidate.schema = candidate.stagedRunAttachment ? stagedCoreStateSchema : transitionCoreStateSchema;
    candidate.warmTransition = structuredClone(transition);
    candidate.tickets[material.credentialId] = {
      recordId: `bootstrap_ticket_${randomUUID()}`,
      credentialId: material.credentialId,
      authKeyDigest: `sha256:${material.authKey.toString("hex")}`,
      identity: structuredClone(requested),
      runnerVersion: this.#expectedRunnerVersion,
      runnerDigest: this.#expectedRunnerDigest,
      expiresAt: new Date(expiresAtUnixMs).toISOString(),
      expiresAtUnixMs,
      usedAt: null,
      warmTransitionId: transition.receipt.transitionId,
    };
    candidate.freshBootstraps += 1;
    if (candidate.bootstrapHistory) {
      candidate.bootstrapHistory.credentialsIssued += 1;
      candidate.bootstrapHistory.adopted = true;
    }
    this.#store.commit(candidate);
    return ticket;
  }

  /** Caller confirms its existing session-checkpoint transaction committed. No journal write. */
  markStagedTargetCheckpointPublished(identity: DurableRecoveryIdentity): boolean {
    if (!stagedTargetActivated(this.#store.state) || canonicalJson(identity) !== canonicalJson(this.#store.state.identity)) return false;
    this.#stagedTargetCheckpointPublished = canonicalJson(identity);
    return true;
  }

  /** Durable intent precedes source restoration; it is never a dispatched command. */
  stageRunAttachment(targetIdentity: DurableRecoveryIdentity, runAttachTemplate: Record<string, unknown>): void {
    this.#store.assertWritable();
    const existing = this.#store.state.stagedRunAttachment;
    if (existing && !(stagedTargetActivated(this.#store.state)
      && this.#stagedTargetCheckpointPublished === canonicalJson(this.#store.state.identity)
      && targetIdentity.runId !== existing.targetIdentity.runId)) {
      if (!validStagedRunAttachment(this.#store.state)
        || canonicalJson(existing.targetIdentity) !== canonicalJson(targetIdentity)
        || controllerJson(stagedAttachmentTemplate(this.#store.state)) !== controllerJson(runAttachTemplate)) {
        throw new Error("Staged run attachment conflicts with its durable intent.");
      }
      return;
    }
    const candidate = structuredClone(this.#store.state);
    candidate.schema = stagedCoreStateSchema;
    candidate.stagedRunAttachment = { sourceIdentity: structuredClone(candidate.identity),
      targetIdentity: structuredClone(targetIdentity), runAttachTemplate: structuredClone(runAttachTemplate),
      templateDigest: `sha256:${controllerDigest(runAttachTemplate)}`, commandId: null };
    if (!validStagedRunAttachment(candidate)) throw new Error("Staged run attachment binding is invalid.");
    this.#store.commit(candidate);
  }

  /**
   * Drop any unexecuted pre-turn recovery probes queued past a settled
   * `runner.suspend` cleanup fence (or an interrupted cleanup `turn.stop`),
   * then reuse or queue the exact `turn.stop` required by `runnerd` before
   * accepting further commands.
   */
  prepareTurnStopForProviderCleanup(runnerState: Record<string, unknown>): string {
    this.#store.assertWritable();
    if (this.#connections.size > 0) {
      throw new Error("native_runner_provider_cleanup_active_connection");
    }
    const inspection = inspectReconcilableSuspendReceiptState({
      runnerState,
      controlPlaneState: this.#store.state,
      expectedIdentity: this.#identity,
      allowPendingProviderCleanup: true,
      allowReadyCleanupWindow: true,
      allowTrailingRecoveryProbes: true,
    });
    if (!inspection.ok) {
      throw new Error(`native_runner_provider_cleanup_${inspection.reason}`);
    }
    if (inspection.kind !== "fence" || inspection.fenceSource !== "pendingProviderCleanup") {
      throw new Error("native_runner_provider_cleanup_fence_invalid");
    }
    const trailing = inspection.trailingCommands;
    const existingStop =
      trailing[0]?.type === "turn.stop" && trailing[0].controllerSeq === inspection.cursorSeq + 1
        ? trailing[0]
        : null;
    const toDrop = trailing.slice(existingStop ? 1 : 0);
    if (toDrop.length > 0) {
      const dropIds = new Set(toDrop.map(command => command.commandId));
      const candidate = structuredClone(this.#store.state);
      candidate.commands = candidate.commands.filter(command => !dropIds.has(command.commandId));
      for (const commandId of dropIds) {
        delete candidate.commandDeliveryCounts[commandId];
      }
      this.#store.commit(candidate);
    }
    if (existingStop) {
      return existingStop.commandId;
    }
    return this.queueCommand("turn.stop", {}).commandId;
  }

  queueCommand(
    type: string,
    payload: Record<string, unknown> = {},
    commandId?: string,
    deliverImmediately = false,
  ): DurableRecoveryCoreCommand {
    this.#store.assertWritable();
    const authorityRunId = this.#authorityRunId();
    const retainedSource = this.#semanticInputSourceRunId ?? this.#identity.runId;
    const prior = commandId ? this.#getCommand(commandId) : undefined;
    if (authorityRunId !== undefined && retainedSource !== authorityRunId
      && !isRunnerRecoveryMaintenanceCommand(type)
      && !(this.#settlingOrphanedSourceInput && type === "semantic_tool.result")
      && !(type === "run.attach" && isRecord(payload.paperclipNextAuthority)
        && isRecord(payload.paperclipNextAuthority.identity)
        && payload.paperclipNextAuthority.identity.runId === authorityRunId)
      && !(prior && prior.status !== "pending" && prior.type === type && controllerJson(prior.payload) === controllerJson(payload))) {
      throw new Error("native_runner_source_attachment_pending");
    }
    const staged = this.#store.state.stagedRunAttachment;
    const retireStaged = stagedTargetActivated(this.#store.state) && (type === "turn.start"
      || (this.#stagedTargetCheckpointPublished === canonicalJson(this.#store.state.identity)
        && !["runner.drain", "session.snapshot", "turn.stop", "runner.suspend", "session.close"].includes(type)));
    if (staged && !retireStaged) {
      if (type === "run.attach") {
        const { paperclipNextAuthority, ...template } = payload;
        const priorStagedCommand =
          staged.commandId !== null
            ? this.#store.state.commands.find((candidate) => candidate.commandId === staged.commandId)
            : undefined;
        const canRebindFailedStagedAttach =
          staged.commandId !== null &&
          staged.commandId !== commandId &&
          this.#store.state.warmTransition === undefined &&
          this.#store.state.completedWarmTransition?.receipt.commandId !== staged.commandId &&
          priorStagedCommand?.status === "failed";
        if (!isRecord(paperclipNextAuthority)
          || canonicalJson(paperclipNextAuthority.identity) !== canonicalJson(staged.targetIdentity)
          || `sha256:${controllerDigest(template)}` !== staged.templateDigest
          || (staged.commandId !== null && staged.commandId !== commandId && !canRebindFailedStagedAttach)) {
          throw new Error("Staged run attachment command conflicts.");
        }
      } else if (!stagedTargetActivated(this.#store.state) && !["runner.drain", "session.open", "session.snapshot", "turn.stop", "runner.suspend", "session.close", "semantic_tool.result"].includes(type)) {
        throw new Error("Staged run attachment permits recovery maintenance only.");
      }
    }
    const transition = this.#store.state.warmTransition;
    if (transition && transition.phase !== "activated") {
      if (
        commandId === transition.command.commandId &&
        type === "run.attach" &&
        controllerJson(payload) === controllerJson(transition.command.payload)
      )
        return transition.command;
      throw new Error(
        "Warm run transition permits only its exact cached attachment replay.",
      );
    }
    if (
      type === "run.attach" &&
      payload.paperclipNextAuthority !== undefined &&
      ![...this.#connections].some(
        (connection) =>
          connection.secureChannel !== null &&
          connection.warmTransitionVersion === 1 &&
          !connection.replayOnly,
      )
    ) {
      throw new Error(
        "Warm run transition capability is required before attachment.",
      );
    }
    if (
      !commandTypes.has(type) ||
      (commandId !== undefined &&
        (commandId.length > 160 || !stableIdPattern.test(commandId)))
    ) {
      throw new Error("Durable PRP command is invalid.");
    }
    if (commandId !== undefined) {
      const existing = this.#store.state.commands.find(
        (candidate) => candidate.commandId === commandId,
      );
      if (existing !== undefined) {
        if (
          existing.type !== type ||
          controllerJson(existing.payload) !== controllerJson(payload)
        ) {
          throw new Error(
            "Durable PRP command replay conflicts with persisted state.",
          );
        }
        if (deliverImmediately && existing.status === "pending") {
          for (const connection of this.#connections) {
            if (connection.secureChannel !== null)
              this.#sendNextCommand(connection);
          }
        }
        return existing;
      }
    }
    const controllerSeq =
      Math.max(
        this.#store.state.compactedThroughControllerSeq ?? 0,
        this.#store.state.commands.at(-1)?.controllerSeq ?? 0,
      ) + 1;
    const sequenceId = `command_prp_${controllerSeq.toString().padStart(8, "0")}`;
    let generatedId = sequenceId;
    for (let reuse = 1; this.#store.state.commands.some((candidate) => candidate.commandId === generatedId); reuse += 1) {
      generatedId = `${sequenceId}_${reuse}`;
    }
    const command: DurableRecoveryCoreCommand = {
      schema: type === "external_provider.operation" || type === "runner.attachment.download"
        ? "paperclip.prp.command.v3"
        : type.startsWith("session.goal.")
          ? "paperclip.prp.command.v2"
          : "paperclip.prp.command.v1",
      commandId: commandId ?? generatedId,
      controllerSeq,
      type,
      issuedAt: new Date().toISOString(),
      // The journal owns its copy: checkpoints reuse a command's JSON while
      // its fields keep the same values, so a caller must not edit it later.
      payload: structuredClone(payload),
      status: "pending",
      result: null,
    };
    this.#assertCommandWithinJournalLimit(command);
    const journalLength = this.#store.state.commands.length;
    const isTerminalToolResult =
      type === "semantic_tool.result"
      && typeof payload.operationId === "string"
      && terminalToolResultOperations.has(payload.operationId);
    const terminalToolResultsInReserve =
      isTerminalToolResult && journalLength >= maxCommands
        ? this.#store.state.commands
            .slice(maxCommands)
            .filter(
              (entry) =>
                entry.type === "semantic_tool.result"
                && typeof entry.payload.operationId === "string"
                && terminalToolResultOperations.has(entry.payload.operationId),
            ).length
        : 0;
    const commandLimit =
      retirementCommandTypes.has(type)
      || (isTerminalToolResult && terminalToolResultsInReserve < terminalToolResultReserve)
        ? maxJournalCommands
        : maxCommands;
    let evictedEvents = false;
    let mutatedHeader = false;
    if (journalLength >= commandLimit) {
      const plan = commandEvictionPlan(this.#store.state, commandLimit - 1);
      if (plan === null) {
        throw new CommandJournalLimitError("command_journal_full");
      }
      for (let index = plan.commandIndices.length - 1; index >= 0; index -= 1) {
        const [evicted] = this.#store.state.commands.splice(plan.commandIndices[index]!, 1);
        if (evicted) {
          delete this.#store.state.commandDeliveryCounts[evicted.commandId];
          mutatedHeader = true;
        }
      }
      if (plan.eventIndices.length > 0) {
        evictedEvents = true;
        for (const eventIndex of plan.eventIndices) {
          this.#store.state.committedEvents.splice(eventIndex, 1);
        }
      }
      if (plan.highestEvictedSeq > 0) {
        this.#store.state.compactedThroughControllerSeq = Math.max(
          this.#store.state.compactedThroughControllerSeq ?? 0,
          plan.highestEvictedSeq,
        );
        mutatedHeader = true;
      }
    }
    this.#store.state.commands.push(command);
    if (staged && !retireStaged && type === "run.attach") {
      const { runAttachTemplate: _template, ...descriptor } = staged;
      this.#store.state.stagedRunAttachment = { ...descriptor, commandId: command.commandId };
      mutatedHeader = true;
    } else if (retireStaged) {
      delete this.#store.state.stagedRunAttachment;
      this.#store.state.schema = coreStateSchema;
      this.#stagedTargetCheckpointPublished = null;
      mutatedHeader = true;
    }
    this.#store.save({ eventsUnchanged: !evictedEvents, headerUnchanged: !mutatedHeader });
    if (deliverImmediately) {
      for (const connection of this.#connections) {
        if (connection.secureChannel !== null) {
          this.#sendNextCommand(connection);
        }
      }
    }
    void this.flushCheckpoint().catch(() => undefined);
    return command;
  }

  commandOutcome(commandId: string): {
    status: DurableRecoveryCoreCommand["status"];
    result: Record<string, unknown> | null;
  } | null {
    const command = this.#store.state.commands.find(
      (candidate) => candidate.commandId === commandId,
    );
    if (!command) return null;
    return {
      status: command.status,
      result:
        command.result && typeof command.result === "object"
          ? structuredClone(command.result as Record<string, unknown>)
          : null,
    };
  }

  /** Attach one HTTP upgrade to this run-bound authority. */
  handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    expectedPath = "/api/runner/v1/connect",
    head: Buffer<ArrayBufferLike> = Buffer.alloc(0),
  ): void {
    const requestPath = new URL(request.url ?? "/", "http://paperclip.invalid")
      .pathname;
    if (requestPath !== expectedPath) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const websocketKey = request.headers["sec-websocket-key"];
    const decodedWebSocketKey =
      typeof websocketKey === "string"
        ? Buffer.from(websocketKey, "base64")
        : Buffer.alloc(0);
    if (
      request.method !== "GET" ||
      request.headers.upgrade?.toLowerCase() !== "websocket" ||
      request.headers["sec-websocket-version"] !== "13" ||
      typeof websocketKey !== "string" ||
      decodedWebSocketKey.length !== 16 ||
      decodedWebSocketKey.toString("base64") !== websocketKey
    ) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${websocketKey}${websocketGuid}`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    const wire = new RawWebSocketWireConnection(socket);
    this.attachWireConnection(wire);
    wire.acceptInitialData(head);
  }

  /** Attach either an accepted inbound WebSocket or a Paperclip-opened peer. */
  attachWireConnection(wire: PrpWireConnection): PrpWireAttachment {
    let connection!: AuthorityConnection;
    let processing = Promise.resolve();
    // Frames received before the secure channel existed (or behind such a
    // frame) are decrypted in order by the serialized chain. Once none are
    // pending, frames are decrypted on arrival so that lease renewal can be
    // answered without waiting for an earlier event's business commit.
    let undecryptedFrames = 0;
    connection = new AuthorityConnection({
      wire,
      onJson: (value) => {
        let frame: SerializedFrame;
        if (connection.secureChannel !== null && undecryptedFrames === 0) {
          const decrypted = this.#decryptOnArrival(connection, value);
          if (decrypted === null) return;
          if (decrypted.kind === "lease_renew" || decrypted.kind === "pong") {
            // Lease renewal is liveness, not a state-changing frame. It must
            // never queue behind a slow event commit (a long silent tool call
            // otherwise lets the runner's lease lapse). It still commits the
            // renewed expiry durably before its reply, and its admission is
            // checked against persisted authority exactly as before.
            try {
              this.#handleDecrypted(connection, decrypted);
            } catch {
              connection.close();
            }
            return;
          }
          if (decrypted.kind === "command_result" && this.#answerOnArrival(connection, decrypted)) return;
          frame = { decrypted };
        } else {
          undecryptedFrames += 1;
          frame = { raw: value };
        }
        const answeredCommandId = "decrypted" in frame && frame.decrypted.kind === "command_result"
          ? (frame.decrypted.payload as Record<string, unknown> | undefined)?.commandId : undefined;
        const queuedResult = typeof answeredCommandId === "string" ? answeredCommandId : null;
        if (queuedResult !== null) {
          const queued = this.#queuedCommandResults.get(queuedResult);
          this.#queuedCommandResults.set(queuedResult, { count: (queued?.count ?? 0) + 1, queuedAt: queued?.queuedAt ?? Date.now() });
        }
        connection.queuedInboundFrames += 1;
        processing = processing
          .then(() => "raw" in frame
            ? this.#handleJson(connection, frame.raw).finally(() => { undecryptedFrames -= 1; })
            : this.#handleDecryptedFrame(connection, frame.decrypted))
          .then(() => connection.queuedInboundFrames === 1 && !connection.awaitingAttachBurstTerminal
            ? this.#acknowledgeDeferredEvents(connection)
            : undefined)
          .catch(() => connection.close())
          .finally(() => {
            connection.queuedInboundFrames -= 1;
            this.#inboundFrameSettledAt = Date.now();
            if (queuedResult === null) return;
            const queued = this.#queuedCommandResults.get(queuedResult);
            if (queued !== undefined && queued.count > 1) queued.count -= 1;
            else this.#queuedCommandResults.delete(queuedResult);
          });
        const tail = processing;
        this.#connectionProcessing.set(connection, tail);
        const release = () => {
          if (this.#connectionProcessing.get(connection) === tail)
            this.#connectionProcessing.delete(connection);
        };
        void tail.then(release, release);
      },
      onClose: () => {
        this.#recordLeaseFailureIfLapsed(connection);
        this.#connections.delete(connection);
        if (connection.secureChannel !== null && this.activeRunnerConnectionCount() === 0)
          this.#runnerDisconnectedAt ??= Date.now();
      },
    });
    this.#connections.add(connection);
    // A wire can synchronously deliver buffered data or close on subscription.
    // Both callbacks must see the registered connection and its exact identity.
    connection.start();
    return {
      isAuthenticated: () => connection.secureChannel !== null,
      whenAuthenticated: connection.whenAuthenticated,
    };
  }

  async #handleJson(
    connection: AuthorityConnection,
    wire: unknown,
  ): Promise<void> {
    this.#store.assertWritable();
    let envelope: Record<string, unknown>;
    try {
      envelope =
        connection.secureChannel === null
          ? (wire as Record<string, unknown>)
          : decryptSecureJson(connection.secureChannel, wire);
    } catch {
      this.#store.state.malformedFrames += 1;
      this.#store.save();
      connection.close();
      return;
    }
    await this.#handleDecryptedFrame(connection, envelope);
  }

  /** Decrypt one secure frame in arrival order; null when it closed the connection. */
  #decryptOnArrival(
    connection: AuthorityConnection,
    wire: unknown,
  ): Record<string, unknown> | null {
    try {
      this.#store.assertWritable();
      return decryptSecureJson(connection.secureChannel!, wire);
    } catch {
      try {
        this.#store.state.malformedFrames += 1;
        this.#store.save();
      } finally {
        connection.close();
      }
      return null;
    }
  }

  /** Handle one decrypted renewal or pong immediately, outside the frame chain. */
  #handleDecrypted(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): void {
    this.#store.assertWritable();
    if (!this.#admitEnvelopeVersion(connection, envelope)) return;
    if (!this.#admitAuthenticatedFrame(connection)) return;
    if (envelope.kind === "lease_renew") this.#renewLease(connection, envelope);
  }

  #answerOnArrival(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): boolean {
    const result = envelope.payload;
    const commandId = isRecord(result) ? result.commandId : undefined;
    if (
      typeof commandId !== "string" ||
      connection.replayOnly ||
      this.#store.state.warmTransition !== undefined ||
      !answersAheadOfEvents(this.#store.state.commands.find(command => command.commandId === commandId), result)
    ) return false;
    try {
      this.#store.assertWritable();
      if (!this.#admitEnvelopeVersion(connection, envelope) || !this.#admitAuthenticatedFrame(connection)
        || connection.lease === null) return true;
      this.#commandResult(connection, envelope);
    } catch {
      connection.close();
      return true;
    }
    void this.flushCheckpoint().catch(() => connection.close());
    return true;
  }

  #admitEnvelopeVersion(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): boolean {
    const envelopeVersion = envelope.version;
    const expectedVersion =
      connection.lease?.protocolVersion ??
      connection.pendingChallenge?.selectedVersion ??
      null;
    if (
      envelope.protocol !== protocol ||
      !Number.isInteger(envelopeVersion) ||
      (expectedVersion === null
        ? (envelopeVersion as number) < protocolMinVersion ||
          (envelopeVersion as number) > protocolVersion
        : envelopeVersion !== expectedVersion)
    ) {
      connection.close();
      return false;
    }
    return true;
  }

  #hasAuthenticatedFrameAuthority(connection: AuthorityConnection): boolean {
    const lease = connection.lease;
    return connection.secureChannel !== null &&
      lease !== null &&
      canonicalJson(this.#store.state.leases[lease.credentialId]) === canonicalJson(lease) &&
      lease.revokedAt === null &&
      lease.expiresAtUnixMs > Date.now();
  }

  /**
   * Admit every post-handshake frame against persisted authority before
   * dispatch, including lease_renew. Renewal cannot revive a revoked or
   * expired credential or bypass changes to its persisted binding. An expired
   * lease is recorded so the owner can report why the runner left.
   */
  #admitAuthenticatedFrame(connection: AuthorityConnection): boolean {
    if (!this.#hasAuthenticatedFrameAuthority(connection)) {
      this.#recordLeaseFailureIfLapsed(connection);
      connection.close();
      return false;
    }
    return true;
  }

  #recordLeaseFailureIfLapsed(connection: AuthorityConnection): void {
    const lease = connection.lease;
    if (lease === null || connection.secureChannel === null) return;
    const now = Date.now();
    // Only expiry is reported. A revoked credential is the expected outcome of
    // a warm handoff to a replacement runner, not a lost lease.
    if (lease.expiresAtUnixMs > now) return;
    this.#connectionLeaseFailure = {
      code: "connection_lease_expired",
      leaseId: lease.leaseId,
      expiresAtUnixMs: lease.expiresAtUnixMs,
      observedAtUnixMs: now,
    };
  }

  /**
   * Why the most recent authenticated runner connection lost its authority,
   * or null while the current connection's lease is valid. A runner whose
   * lease lapses exits without another authenticated frame, so the socket
   * close alone would otherwise look like an ordinary transport loss.
   */
  get connectionLeaseFailure(): DurablePrpConnectionLeaseFailure | null {
    return this.#connectionLeaseFailure === null ? null : { ...this.#connectionLeaseFailure };
  }

  async #handleDecryptedFrame(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): Promise<void> {
    this.#store.assertWritable();
    if (!this.#admitEnvelopeVersion(connection, envelope)) return;
    const kind = envelope.kind;
    if (connection.secureChannel === null && kind === "auth_hello") {
      this.#authHello(connection, envelope);
      return;
    }
    if (connection.secureChannel === null && kind === "auth_response") {
      await this.#authResponse(connection, envelope);
      return;
    }
    if (!this.#admitAuthenticatedFrame(connection)) return;
    // After admission the lease is non-null; keep the narrowed reference.
    if (connection.lease === null) return;
    if (kind === "lease_renew") {
      this.#renewLease(connection, envelope);
      return;
    }
    if ((kind === "event" || kind === "command_result") && connection.pendingInPlaceAttachCheckpoint !== null) {
      const attachGate = connection.pendingInPlaceAttachCheckpoint;
      try {
        await attachGate;
      } catch (error) {
        if (connection.pendingInPlaceAttachCheckpoint === attachGate) {
          connection.pendingInPlaceAttachCheckpoint = null;
        }
        if (this.#protocolIntegrityError === null) {
          this.#checkpointFlushFailed(connection, error);
        } else {
          connection.close();
        }
        return;
      }
      if (connection.pendingInPlaceAttachCheckpoint === attachGate) {
        connection.pendingInPlaceAttachCheckpoint = null;
      }
      if (!this.#admitAuthenticatedFrame(connection) || connection.lease === null) {
        return;
      }
    }
    if (kind === "event") {
      if (this.#store.state.warmTransition?.phase === "awaiting_result")
        connection.replayOnly = true;
      if (connection.replayOnly) {
        connection.close();
        return;
      }
      await this.#event(connection, envelope);
      return;
    }
    if (kind === "command_result") {
      connection.clearAttachBurstTimer();
      if (
        this.#store.state.warmTransition &&
        this.#store.state.warmTransition.phase !== "activated"
      )
        connection.replayOnly = true;
      const settlement = this.#commandResult(connection, envelope);
      if (settlement.deferredCheckpoint) {
        this.#readableStateChanged();
        return;
      }
      await this.flushCheckpoint();
      return;
    }
    if (kind === "warm_transition_activated") {
      const transition = this.#store.state.warmTransition;
      const receipt = connection.activationReceipt;
      const completed = this.#store.state.completedWarmTransition;
      if (
        !receipt ||
        !connection.replayOnly ||
        (transition
          ? transition.phase !== "activated" ||
            connection.lease.credentialId !== transition.credentialId ||
            canonicalJson(transition.receipt) !== canonicalJson(receipt)
          : !completed ||
            canonicalJson(completed.receipt) !== canonicalJson(receipt)) ||
        connection.lease.leaseId !== receipt.leaseId ||
        connection.lease.expiresAtUnixMs !== receipt.leaseExpiresAtUnixMs ||
        connection.lease.revocationEpoch !== receipt.leaseRevocationEpoch ||
        (envelope.payload as Record<string, unknown> | undefined)
          ?.transitionId !== receipt.transitionId ||
        canonicalJson(connection.identity) !==
          canonicalJson(receipt.newIdentity)
      ) {
        connection.close();
        return;
      }
      if (transition) {
        const candidate = structuredClone(this.#store.state);
        candidate.schema = candidate.stagedRunAttachment ? stagedCoreStateSchema : coreStateSchema;
        candidate.leases[transition.credentialId]!.identity = structuredClone(
          receipt.newIdentity,
        );
        candidate.completedWarmTransition = {
          receipt: structuredClone(receipt),
          command: structuredClone(transition.command),
        };
        delete candidate.warmTransition;
        this.#store.commit(candidate);
        connection.lease = this.#store.state.leases[transition.credentialId]!;
      }
      this.#sendJson(connection,
        this.#controlEnvelope(
          connection,
          `activation_ack_${receipt.transitionId}`,
          "warm_transition_activated_ack",
          { transitionId: receipt.transitionId },
        ),
      );
      connection.activationReceipt = null;
      connection.replayOnly = false;
      this.#sendNextCommand(connection);
      return;
    }
    if (kind !== "pong") {
      connection.close();
    }
  }

  #renewLease(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): void {
    const lease = connection.lease!;
    const payload = envelope.payload as Record<string, unknown> | undefined;
    const expectedExpiry = payload?.connectionLeaseExpiresAtUnixMs;
    if (
      Object.entries(connection.identity!).some(
        ([key, value]) => envelope[key] !== value,
      ) ||
      envelope.connectionId !== connection.connectionId ||
      envelope.connectionLeaseId !== lease.leaseId ||
      payload?.connectionLeaseRevocationEpoch !== lease.revocationEpoch ||
      !Number.isSafeInteger(expectedExpiry) ||
      (expectedExpiry as number) <= 0 ||
      (expectedExpiry as number) > lease.expiresAtUnixMs
    ) {
      connection.close();
      return;
    }
    // A handoff receipt binds the exact expiry. Finish that boundary before
    // renewing; terminal commands likewise retain their existing authority.
    if (
      connection.replayOnly ||
      this.#store.state.warmTransition ||
      connection.terminalLifecycleCommandId !== null
    ) return;
    // Repeating a request after a lost reply replays the persisted expiry.
    // It never extends a credential twice for the same observed generation.
    if (expectedExpiry === lease.expiresAtUnixMs) {
      const expiresAtUnixMs = Math.max(
        lease.expiresAtUnixMs,
        Date.now() + this.#connectionLeaseTtlMs,
      );
      const renewed = {
        ...structuredClone(lease),
        expiresAtUnixMs,
        expiresAt: new Date(expiresAtUnixMs).toISOString(),
      };
      // Renewal runs outside the frame chain, so an event's staged write can
      // be in flight. save() absorbs that admitted event into this write; an
      // explicit commit() would invalidate it and close a healthy connection.
      this.#store.state.leases[lease.credentialId] = renewed;
      this.#store.state.lastLeaseExpiresAt = renewed.expiresAt;
      this.#store.save();
      connection.lease = this.#store.state.leases[lease.credentialId]!;
    }
    this.#sendJson(connection,
      this.#controlEnvelope(
        connection,
        `lease_renewed_${expectedExpiry}`,
        "lease_renewed",
        {
          previousExpiresAtUnixMs: expectedExpiry,
          connectionLeaseExpiresAtUnixMs: connection.lease!.expiresAtUnixMs,
          connectionLeaseRevocationEpoch: connection.lease!.revocationEpoch,
        },
      ),
    );
  }

  #authorizeHello(
    payload: Record<string, unknown>,
  ): PendingAuthorization | null {
    this.#pruneCredentials();
    const credentialId = payload.credentialId;
    if (typeof credentialId !== "string") return null;
    const ticket = this.#store.state.tickets[credentialId];
    const lease = this.#store.state.leases[credentialId];
    const authorization: PendingAuthorization | null =
      ticket !== undefined &&
      typeof ticket.recordId === "string" &&
      ticket.credentialId === credentialId &&
      ticket.usedAt === null &&
      ticket.expiresAtUnixMs > Date.now()
        ? {
            kind: "bootstrap",
            recordId: ticket.recordId,
            credentialId: ticket.credentialId,
            authKey: authKeyFromDigest(ticket.authKeyDigest),
            identity: structuredClone(ticket.identity),
            runnerVersion: ticket.runnerVersion,
            runnerDigest: ticket.runnerDigest,
            expiresAt: ticket.expiresAt,
            expiresAtUnixMs: ticket.expiresAtUnixMs,
            recordSnapshot: canonicalJson(ticket),
          }
        : lease !== undefined &&
            typeof lease.recordId === "string" &&
            lease.credentialId === credentialId &&
            lease.revokedAt === null &&
            lease.expiresAtUnixMs > Date.now()
          ? {
              kind: "lease",
              recordId: lease.recordId,
              credentialId: lease.credentialId,
              authKey: authKeyFromDigest(lease.authKeyDigest),
              identity: structuredClone(lease.identity),
              protocolVersion: lease.protocolVersion,
              expiresAt: lease.expiresAt,
              expiresAtUnixMs: lease.expiresAtUnixMs,
              leaseId: lease.leaseId,
              revocationEpoch: lease.revocationEpoch,
              recordSnapshot: canonicalJson(lease),
            }
          : null;
    if (authorization === null) return null;
    const transition = this.#store.state.warmTransition;
    if (transition) {
      const receipt = transition.receipt;
      const requested = Object.fromEntries(
        Object.keys(receipt.oldIdentity).map((key) => [key, payload[key]]),
      );
      const isOld =
        canonicalJson(requested) === canonicalJson(receipt.oldIdentity);
      const isNew =
        canonicalJson(requested) === canonicalJson(receipt.newIdentity);
      const participant =
        authorization.kind === "lease"
          ? authorization.credentialId === transition.credentialId &&
            authorization.leaseId === receipt.leaseId &&
            authorization.expiresAtUnixMs === receipt.leaseExpiresAtUnixMs &&
            authorization.revocationEpoch === receipt.leaseRevocationEpoch
          : ticket?.warmTransitionId === receipt.transitionId &&
            payload.warmTransitionId === receipt.transitionId &&
            canonicalJson(authorization.identity) ===
              canonicalJson(requested) &&
            authorization.expiresAtUnixMs <= receipt.leaseExpiresAtUnixMs &&
            this.#store.state.leases[transition.credentialId]?.revokedAt ===
              null &&
            this.#store.state.leases[transition.credentialId]
              ?.expiresAtUnixMs === receipt.leaseExpiresAtUnixMs;
      if (
        !participant ||
        payload.warmTransitionVersion !== 1 ||
        (!isOld && !isNew) ||
        (isOld && transition.phase === "activated") ||
        (isNew && transition.phase === "awaiting_result") ||
        (isNew && payload.warmTransitionId !== receipt.transitionId) ||
        (isOld &&
          payload.warmTransitionId !== undefined &&
          payload.warmTransitionId !== receipt.transitionId)
      )
        return null;
      authorization.identity = requested as unknown as DurableRecoveryIdentity;
    } else if (payload.warmTransitionId !== undefined) {
      const completed = this.#store.state.completedWarmTransition;
      if (completed) {
        const receipt = completed.receipt;
        const requested = Object.fromEntries(
          Object.keys(receipt.oldIdentity).map((key) => [key, payload[key]]),
        );
        const matchesNew =
          canonicalJson(requested) === canonicalJson(receipt.newIdentity);
        const matchesOld =
          canonicalJson(requested) === canonicalJson(receipt.oldIdentity);
        if (
          payload.warmTransitionVersion !== 1 ||
          payload.warmTransitionId !== receipt.transitionId ||
          authorization.kind !== "lease" ||
          authorization.leaseId !== receipt.leaseId ||
          authorization.expiresAtUnixMs !== receipt.leaseExpiresAtUnixMs ||
          authorization.revocationEpoch !== receipt.leaseRevocationEpoch ||
          canonicalJson(authorization.identity) !==
            canonicalJson(receipt.newIdentity) ||
          (!matchesNew && !matchesOld)
        )
          return null;
        authorization.identity = requested as unknown as DurableRecoveryIdentity;
      } else if (
        !this.#store.state.commands.some(
          (command) =>
            command.status === "pending" &&
            command.type === "run.attach" &&
            command.payload.paperclipNextAuthority !== undefined,
        )
      )
        return null;
    }
    const identity = authorization.identity;
    if (
      payload.runnerInstanceId !== identity.runnerInstanceId ||
      payload.environmentLeaseId !== identity.environmentLeaseId ||
      payload.runId !== identity.runId ||
      payload.normalizedSessionId !== identity.normalizedSessionId ||
      payload.turnId !== identity.turnId ||
      payload.itemId !== identity.itemId ||
      payload.runnerVersion !== this.#expectedRunnerVersion ||
      payload.runnerDigest !== this.#expectedRunnerDigest ||
      !Number.isInteger(payload.protocolMin) ||
      !Number.isInteger(payload.protocolMax) ||
      (payload.protocolMin as number) > protocolVersion ||
      (payload.protocolMax as number) < protocolMinVersion ||
      (payload.protocolMin as number) > (payload.protocolMax as number) ||
      (authorization.kind === "bootstrap" &&
        (authorization.runnerVersion !== this.#expectedRunnerVersion ||
          authorization.runnerDigest !== this.#expectedRunnerDigest)) ||
      (authorization.kind === "lease" &&
        (authorization.protocolVersion < (payload.protocolMin as number) ||
          authorization.protocolVersion > (payload.protocolMax as number)))
    ) {
      return null;
    }
    return authorization;
  }

  #pruneCredentials(): void {
    const now = Date.now();
    for (const [credentialId, ticket] of Object.entries(
      this.#store.state.tickets,
    )) {
      if (ticket.usedAt !== null || ticket.expiresAtUnixMs <= now) {
        delete this.#store.state.tickets[credentialId];
      }
    }
    for (const [credentialId, lease] of Object.entries(
      this.#store.state.leases,
    )) {
      if (
        credentialId !== this.#store.state.warmTransition?.credentialId &&
        (lease.revokedAt !== null || lease.expiresAtUnixMs <= now)
      ) {
        delete this.#store.state.leases[credentialId];
      }
    }
  }

  #reauthorizePendingChallenge(
    pending: PendingChallenge,
    now: number,
  ): LiveAuthorization | null {
    if (pending.deadlineUnixMs <= now) return null;
    // A relaunch can be aborted while the peer answers or while admission waits.
    if (this.#suppressedCheckpointRuns.has(checkpointRunId(this.#store.state))) return null;
    const expected = pending.authorization;
    if (expected.kind === "bootstrap") {
      const ticket = this.#store.state.tickets[expected.credentialId];
      if (
        ticket === undefined ||
        ticket.recordId !== expected.recordId ||
        ticket.credentialId !== expected.credentialId ||
        ticket.usedAt !== null ||
        ticket.expiresAtUnixMs <= now ||
        canonicalJson(ticket) !== expected.recordSnapshot
      ) {
        return null;
      }
      return {
        kind: "bootstrap",
        authKey: authKeyFromDigest(ticket.authKeyDigest),
        ticket,
      };
    }

    const lease = this.#store.state.leases[expected.credentialId];
    if (
      lease === undefined ||
      lease.recordId !== expected.recordId ||
      lease.credentialId !== expected.credentialId ||
      lease.revokedAt !== null ||
      lease.expiresAtUnixMs <= now ||
      canonicalJson(lease) !== expected.recordSnapshot
    ) {
      return null;
    }
    return {
      kind: "lease",
      authKey: authKeyFromDigest(lease.authKeyDigest),
      lease,
    };
  }

  #authHello(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): void {
    if (connection.pendingChallenge !== null) {
      connection.close();
      return;
    }
    const payload = envelope.payload as Record<string, unknown> | undefined;
    if (payload === undefined || typeof payload.clientNonce !== "string") {
      connection.close();
      return;
    }
    const authorization = this.#authorizeHello(payload);
    if (authorization === null) {
      connection.close();
      return;
    }
    const requiresRecoveryCursor = this.#persistCheckpoint !== null || this.#store.state.checkpointEventPolicy === "control-v1";
    const resume = payload.resume;
    const acknowledgedSourceSeq = payload.recoveryCursorVersion === 1 && isRecord(resume)
      && Number.isSafeInteger(resume.ackedSourceSeq) && (resume.ackedSourceSeq as number) >= 0
      && Number.isSafeInteger(resume.nextSourceEventSeq) && (resume.nextSourceEventSeq as number) > (resume.ackedSourceSeq as number)
      ? resume.ackedSourceSeq as number : undefined;
    if ((requiresRecoveryCursor || payload.recoveryCursorVersion !== undefined) && acknowledgedSourceSeq === undefined) {
      connection.close();
      return;
    }
    const serverNonce = randomUUID();
    const selectedVersion =
      authorization.kind === "lease"
        ? authorization.protocolVersion
        : Math.min(protocolVersion, payload.protocolMax as number);
    const challengePayload: Record<string, unknown> = {
      credentialId: authorization.credentialId,
      credentialKind: authorization.kind,
      clientNonce: payload.clientNonce,
      serverNonce,
      runnerInstanceId: payload.runnerInstanceId,
      environmentLeaseId: payload.environmentLeaseId,
      runId: payload.runId,
      normalizedSessionId: payload.normalizedSessionId,
      turnId: payload.turnId,
      itemId: payload.itemId,
      runnerVersion: payload.runnerVersion,
      runnerDigest: payload.runnerDigest,
      selectedVersion,
      credentialLeaseId:
        authorization.kind === "lease" ? authorization.leaseId : null,
      credentialExpiresAt: authorization.expiresAt,
      credentialExpiresAtUnixMs: authorization.expiresAtUnixMs,
      revocationEpoch:
        authorization.kind === "lease" ? authorization.revocationEpoch : 0,
      ...(payload.warmTransitionVersion === 1
        ? { warmTransitionVersion: 1 }
        : {}),
      ...(typeof payload.warmTransitionId === "string"
        ? { warmTransitionId: payload.warmTransitionId }
        : {}),
      ...(acknowledgedSourceSeq !== undefined
        ? { recoveryCursorVersion: 1, recoveryAckedSourceSeq: acknowledgedSourceSeq }
        : {}),
    };
    const canonicalChallenge = canonicalJson(challengePayload);
    const serverProof = domainHmac(
      authorization.authKey,
      "paperclip-runner-server-proof-v1",
      [Buffer.from(canonicalChallenge)],
    ).toString("hex");
    connection.pendingChallenge = {
      authorization,
      deadlineUnixMs: Math.min(
        authorization.expiresAtUnixMs,
        Date.now() + authChallengeTtlMs,
      ),
      canonicalChallenge,
      serverProof,
      clientNonce: payload.clientNonce,
      serverNonce,
      selectedVersion,
      ...(payload.warmTransitionVersion === 1
        ? { warmTransitionVersion: 1 as const }
        : {}),
      ...(payload.warmTransitionInPlaceVersion === 1
        ? { warmTransitionInPlaceVersion: 1 as const }
        : {}),
      ...(typeof payload.warmTransitionId === "string"
        ? { warmTransitionId: payload.warmTransitionId }
        : {}),
      requestedIdentity: structuredClone(authorization.identity),
      acknowledgedSourceSeq,
    };
    this.#sendJson(connection, {
      protocol,
      version: selectedVersion,
      kind: "auth_challenge",
      payload: { ...challengePayload, serverProof },
    });
  }

  async #authResponse(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): Promise<void> {
    const pending = connection.pendingChallenge;
    const payload = envelope.payload as Record<string, unknown> | undefined;
    if (
      pending === null ||
      payload === undefined ||
      payload.credentialId !== pending.authorization.credentialId ||
      payload.clientNonce !== pending.clientNonce ||
      payload.serverNonce !== pending.serverNonce
    ) {
      connection.close();
      return;
    }
    let authorization = this.#reauthorizePendingChallenge(pending, Date.now());
    if (authorization === null) {
      connection.close();
      return;
    }
    const expectedClientProof = domainHmac(
      authorization.authKey,
      "paperclip-runner-client-proof-v1",
      [
        Buffer.from(pending.canonicalChallenge),
        Buffer.from(pending.serverProof),
      ],
    );
    if (!proofMatches(expectedClientProof, payload.clientProof)) {
      connection.close();
      return;
    }
    if (this.#beforeAuthenticatedConnection) {
      await this.#beforeAuthenticatedConnection({
        identity: structuredClone(
          pending.requestedIdentity ?? pending.authorization.identity,
        ),
        warmTransitionId: pending.warmTransitionId ?? null,
      });
      // The admission callback may await durable ownership. Recheck the exact
      // challenge, credential snapshot, expiry, and live connection afterward;
      // credential consumption through welcome remains one synchronous boundary.
      if (this.#protocolIntegrityError !== null) {
        connection.close();
        return;
      }
      if (
        !this.#connections.has(connection) ||
        connection.pendingChallenge !== pending
      )
        return;
      authorization = this.#reauthorizePendingChallenge(pending, Date.now());
      if (authorization === null) {
        connection.close();
        return;
      }
    }
    const clientProof = expectedClientProof.toString("hex");
    // A held proof may span preparation or activation on another connection.
    // Reapply today's transition lane policy, not merely the old credential
    // snapshot, before it can consume a ticket or evict a participating peer.
    if (
      this.#authorizeHello({
        credentialId: pending.authorization.credentialId,
        ...pending.requestedIdentity,
        runnerVersion: this.#expectedRunnerVersion,
        runnerDigest: this.#expectedRunnerDigest,
        protocolMin: pending.selectedVersion,
        protocolMax: pending.selectedVersion,
        ...(pending.warmTransitionVersion === 1
          ? { warmTransitionVersion: 1 }
          : {}),
        ...(pending.warmTransitionId === undefined
          ? {}
          : { warmTransitionId: pending.warmTransitionId }),
      }) === null
    ) {
      connection.close();
      return;
    }
    let leaseToken: string | null = null;
    let lease: ConnectionLeaseRecord;
    if (authorization.kind === "bootstrap") {
      const recovering = this.#store.state.warmTransition;
      const original =
        recovering && this.#store.state.leases[recovering.credentialId];
      if (
        recovering &&
        (authorization.ticket.warmTransitionId !==
          recovering.receipt.transitionId ||
          !original ||
          original.revokedAt !== null ||
          original.expiresAtUnixMs <= Date.now() ||
          original.revocationEpoch !== recovering.receipt.leaseRevocationEpoch)
      ) {
        connection.close();
        return;
      }
      leaseToken = `lease_${randomUUID()}`;
      const material = credentialMaterial(leaseToken);
      const expiresAtUnixMs =
        original?.expiresAtUnixMs ?? Date.now() + this.#connectionLeaseTtlMs;
      lease = {
        recordId: `connection_lease_record_${randomUUID()}`,
        credentialId: material.credentialId,
        authKeyDigest: `sha256:${material.authKey.toString("hex")}`,
        leaseId: original?.leaseId ?? `connection_lease_${randomUUID()}`,
        identity: structuredClone(original?.identity ?? this.#identity),
        protocolVersion: pending.selectedVersion,
        expiresAt: new Date(expiresAtUnixMs).toISOString(),
        expiresAtUnixMs,
        revocationEpoch: original?.revocationEpoch ?? 0,
        revokedAt: null,
      };
      const candidate = structuredClone(this.#store.state);
      candidate.tickets[authorization.ticket.credentialId]!.usedAt =
        new Date().toISOString();
      candidate.leases[material.credentialId] = lease;
      if (recovering) {
        candidate.leases[recovering.credentialId]!.revokedAt =
          new Date().toISOString();
        candidate.warmTransition!.credentialId = material.credentialId;
      }
      this.#store.commit(candidate);
    } else {
      lease = authorization.lease;
    }
    const transition = this.#store.state.warmTransition;
    const requestedIdentity = pending.requestedIdentity ?? lease.identity;
    if (
      transition &&
      canonicalJson(requestedIdentity) ===
        canonicalJson(transition.receipt.newIdentity)
    ) {
      if (
        pending.warmTransitionId !== transition.receipt.transitionId ||
        pending.warmTransitionVersion !== 1 ||
        lease.credentialId !== transition.credentialId
      ) {
        connection.close();
        return;
      }
      if (transition.phase === "prepared") {
        const candidate = initialCoreState(transition.receipt.newIdentity);
        candidate.bootstrapHistory = this.#store.state.bootstrapHistory
          ? { ...structuredClone(this.#store.state.bootstrapHistory), adopted: true } : undefined;
        candidate.stagedRunAttachment = structuredClone(this.#store.state.stagedRunAttachment);
        candidate.preparedLaunchConfigurations = structuredClone(this.#store.state.preparedLaunchConfigurations);
        candidate.schema = candidate.stagedRunAttachment ? stagedCoreStateSchema : transitionCoreStateSchema;
        candidate.warmTransition = {
          ...structuredClone(transition),
          phase: "activated",
        };
        candidate.leases = { [lease.credentialId]: structuredClone(lease) };
        const { paperclipNextAuthority: _authority, ...runAttachTemplate } = transition.command.payload;
        candidate.runAttachTemplate = structuredClone(runAttachTemplate);
        this.#store.commit(candidate);
        this.#identity = structuredClone(candidate.identity);
        this.#resetRunScopedSemanticTracking();
        lease = this.#store.state.leases[lease.credentialId]!;
      }
    }
    // The authenticated peer's durable ACK covers only events this authority
    // previously released. Every checkpoint-required event was durable before
    // that ACK; only display/usage streaming may be absent from the restored
    // event window, which the runner's dedupe contract already tolerates.
    if (pending.acknowledgedSourceSeq !== undefined
      && canonicalJson(requestedIdentity) === canonicalJson(this.#store.state.identity)) {
      const cursor = Math.max(this.#store.state.ackedSourceSeq, pending.acknowledgedSourceSeq);
      this.#store.state.ackedSourceSeq = cursor;
      this.#recoveredCursor = { runId: this.#identity.runId, sourceSeq: cursor };
      this.#readableStateChanged();
    }
    connection.pendingChallenge = null;
    connection.lease = lease;
    connection.identity = structuredClone(requestedIdentity);
    connection.warmTransitionVersion = pending.warmTransitionVersion ?? null;
    connection.warmTransitionInPlaceVersion =
      pending.warmTransitionInPlaceVersion ?? null;
    const completedTransition = this.#store.state.completedWarmTransition;
    const replayingCompletedOld =
      this.#store.state.warmTransition === undefined &&
      completedTransition !== undefined &&
      pending.warmTransitionId === completedTransition.receipt.transitionId &&
      canonicalJson(requestedIdentity) ===
        canonicalJson(completedTransition.receipt.oldIdentity);
    connection.completedOldReplayReceipt = replayingCompletedOld
      ? structuredClone(completedTransition!.receipt)
      : null;
    connection.activationReceipt =
      this.#store.state.warmTransition?.phase === "activated"
        ? structuredClone(this.#store.state.warmTransition.receipt)
        : !replayingCompletedOld &&
            pending.warmTransitionId !== undefined &&
            pending.warmTransitionId ===
              completedTransition?.receipt.transitionId
          ? structuredClone(completedTransition!.receipt)
          : null;
    connection.replayOnly =
      replayingCompletedOld ||
      (this.#store.state.warmTransition !== undefined &&
        this.#store.state.warmTransition.phase !== "activated");
    if (connection.activationReceipt) connection.replayOnly = true;
    connection.connectionId = `connection_${this.#store.state.connectionCount + 1}`;
    connection.secureChannel = createSecureChannel(
      authorization.authKey,
      pending.canonicalChallenge,
      pending.serverProof,
      clientProof,
    );
    connection.markAuthenticated();
    this.#runnerDisconnectedAt = null;
    this.#eventOwner = connection;
    for (const active of this.#connections) {
      if (active !== connection && active.secureChannel !== null)
        active.close();
    }
    this.#welcome(connection, leaseToken);
  }

  #welcome(connection: AuthorityConnection, leaseToken: string | null): void {
    const lease = connection.lease;
    if (lease === null || connection.connectionId === null) {
      connection.close();
      return;
    }

    this.#store.state.connectionCount += 1;
    const authHold = this.#checkpointHolds.get(this.#store.state.identity.runId);
    if (authHold?.releaseOnAuthentication && !authHold.settled) {
      authHold.settled = true;
      this.#checkpointHolds.delete(this.#store.state.identity.runId);
      authHold.resolve("released");
    }
    try { this.#onAuthenticatedConnection?.(); } catch { /* Diagnostics never change admission. */ }
    this.#connectionLeaseFailure = null;
    this.#store.state.lastLeaseId = lease.leaseId;
    this.#store.state.lastLeaseExpiresAt = lease.expiresAt;

    const pending = connection.replayOnly ? [] : this.#pendingCommandsAtAttach();
    const [pendingCommand] = pending;
    connection.terminalLifecycleCommandId =
      pendingCommand && this.#isTerminalLifecycleCommand(pendingCommand)
        ? pendingCommand.commandId
        : null;
    for (const command of pending.slice(1)) connection.deliveredAtAttach.add(command.commandId);
    for (const command of pending) {
      this.#store.state.commandDeliveryCounts[command.commandId] =
        (this.#store.state.commandDeliveryCounts[command.commandId] ?? 0) + 1;
    }
    try {
      this.#store.save({ eventsUnchanged: true, commandsUnchanged: true });
    } catch (error) {
      this.#failEventCommit(connection, `journal_write_failed:${safeErrorCauseCode(error)}`);
      return;
    }
    const welcomeIdentity =
      connection.completedOldReplayReceipt !== null && connection.identity !== null
        ? connection.identity
        : this.#identity;
    const welcomeAckedSourceSeq =
      connection.completedOldReplayReceipt !== null
        ? connection.completedOldReplayReceipt.oldAckedSourceSeq
        : this.#store.state.ackedSourceSeq;
    const welcomeEnvelope = {
      protocol,
      version: lease.protocolVersion,
      envelopeId: `welcome_${this.#store.state.connectionCount}`,
      kind: "welcome",
      runnerInstanceId: welcomeIdentity.runnerInstanceId,
      environmentLeaseId: welcomeIdentity.environmentLeaseId,
      runId: welcomeIdentity.runId,
      normalizedSessionId: welcomeIdentity.normalizedSessionId,
      turnId: welcomeIdentity.turnId,
      itemId: welcomeIdentity.itemId,
      connectionId: connection.connectionId,
      connectionLeaseId: lease.leaseId,
      sentAt: new Date().toISOString(),
      payload: {
        selectedVersion: lease.protocolVersion,
        heartbeatIntervalMs: 250,
        connectionLeaseRenewalVersion: 1,
        connectionLeaseId: lease.leaseId,
        ...(leaseToken === null ? {} : { connectionLeaseToken: leaseToken }),
        connectionLeaseExpiresAt: lease.expiresAt,
        connectionLeaseExpiresAtUnixMs: lease.expiresAtUnixMs,
        connectionLeaseRevocationEpoch: lease.revocationEpoch,
        leaseBinding: {
          runnerInstanceId: welcomeIdentity.runnerInstanceId,
          environmentLeaseId: welcomeIdentity.environmentLeaseId,
          runId: welcomeIdentity.runId,
          normalizedSessionId: welcomeIdentity.normalizedSessionId,
          protocolVersion: lease.protocolVersion,
        },
        maxFrameBytes,
        maxBatchEvents: 100,
        ackedSourceSeq: welcomeAckedSourceSeq,
        pendingCommands: pending.map(this.#wireCommand),
        ...(connection.warmTransitionVersion === 1
          ? { warmTransitionVersion: 1 }
          : {}),
        ...(connection.warmTransitionInPlaceVersion === 1
          ? { warmTransitionInPlaceVersion: 1 }
          : {}),
        ...(connection.completedOldReplayReceipt
          ? {
              warmTransition: connection.completedOldReplayReceipt,
              warmTransitionPhase: "prepared",
            }
          : connection.activationReceipt
            ? {
                warmTransition: connection.activationReceipt,
                warmTransitionPhase: "activated",
              }
            : this.#store.state.warmTransition
              ? {
                  warmTransition: this.#store.state.warmTransition.receipt,
                  warmTransitionPhase: this.#store.state.warmTransition.phase,
                }
              : {}),
      },
    };
    this.#sendJson(connection, welcomeEnvelope);
  }

  #wireCommand(
    command: DurableRecoveryCoreCommand,
  ): Omit<DurableRecoveryCoreCommand, "status" | "result"> {
    return wireCommand(command);
  }

  #nextPendingCommand(): DurableRecoveryCoreCommand[] {
    if (this.#store.state.warmTransition) return [];
    const command = this.#store.state.commands.find(
      (candidate) => candidate.status === "pending",
    );
    return command === undefined ? [] : [command];
  }

  #pendingCommandsAtAttach(): DurableRecoveryCoreCommand[] {
    const [head] = this.#nextPendingCommand();
    if (head === undefined) return [];
    const batch = [head];
    if (this.#isTerminalLifecycleCommand(head) || head.type === "run.attach") return batch;
    const commands = this.#store.state.commands;
    let bytes = Buffer.byteLength(JSON.stringify(this.#wireCommand(head)));
    for (let index = commands.indexOf(head) + 1; index < commands.length && batch.length < maxCommandsAtAttach; index += 1) {
      const command = commands[index]!;
      if (command.status !== "pending" || command.controllerSeq !== batch.at(-1)!.controllerSeq + 1
        || this.#isTerminalLifecycleCommand(command) || command.type === "run.attach") break;
      bytes += Buffer.byteLength(JSON.stringify(this.#wireCommand(command)));
      if (bytes > maxCommandBytes) break;
      batch.push(command);
    }
    return batch;
  }

  #controlEnvelope(
    connection: AuthorityConnection,
    envelopeId: string,
    kind: string,
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    if (connection.lease === null || connection.connectionId === null) {
      throw new Error(
        "Cannot send control data before transport authentication.",
      );
    }
    return {
      protocol,
      version: connection.lease.protocolVersion,
      envelopeId,
      kind,
      runnerInstanceId: this.#identity.runnerInstanceId,
      environmentLeaseId: this.#identity.environmentLeaseId,
      runId: this.#identity.runId,
      normalizedSessionId: this.#identity.normalizedSessionId,
      turnId: this.#identity.turnId,
      itemId: this.#identity.itemId,
      connectionId: connection.connectionId,
      connectionLeaseId: connection.lease.leaseId,
      sentAt: new Date().toISOString(),
      payload,
    };
  }

  #sendNextCommand(connection: AuthorityConnection): void {
    if (
      connection.terminalLifecycleCommandId !== null ||
      connection.replayOnly ||
      this.#store.state.warmTransition
    )
      return;
    const [command] = this.#nextPendingCommand();
    if (command === undefined || connection.deliveredAtAttach.has(command.commandId)) return;
    if (this.#isTerminalLifecycleCommand(command)) {
      connection.terminalLifecycleCommandId = command.commandId;
    }
    this.#store.state.commandDeliveryCounts[command.commandId] =
      (this.#store.state.commandDeliveryCounts[command.commandId] ?? 0) + 1;
    this.#store.save({ eventsUnchanged: true, commandsUnchanged: true });
    this.#sendJson(connection,
      this.#controlEnvelope(
        connection,
        `command_${command.commandId}_${this.#store.state.commandDeliveryCounts[command.commandId]}`,
        "command",
        this.#wireCommand(command),
      ),
    );
  }

  #commandResult(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): { deferredCheckpoint: boolean } {
    const result = envelope.payload as Record<string, unknown> | undefined;
    const commandId = result?.commandId;
    if (result === undefined || typeof commandId !== "string") {
      connection.close();
      return { deferredCheckpoint: false };
    }
    const transition = this.#store.state.warmTransition;
    if (connection.replayOnly) {
      if (
        !transition &&
        connection.completedOldReplayReceipt !== null &&
        this.#store.state.completedWarmTransition !== undefined
      ) {
        const completed = this.#store.state.completedWarmTransition;
        const receipt = connection.completedOldReplayReceipt;
        if (
          connection.lease?.leaseId !== receipt.leaseId ||
          connection.lease.expiresAtUnixMs !== receipt.leaseExpiresAtUnixMs ||
          connection.lease.revocationEpoch !== receipt.leaseRevocationEpoch ||
          commandId !== completed.command.commandId ||
          canonicalJson(result) !== canonicalJson(completed.command.result)
        ) {
          connection.close();
          return { deferredCheckpoint: false };
        }
        const canActivateReplayInPlace =
          connection.warmTransitionInPlaceVersion === 1 &&
          this.#store.state.stagedRunAttachment === undefined &&
          isRecord(receipt.connection) &&
          receipt.connection.mode === "external";
        const replayIdentity = receipt.oldIdentity;
        const ackEnvelope = {
          ...this.#controlEnvelope(
            connection,
            `command_result_ack_${receipt.controllerSeq}`,
            "command_result_ack",
            {
              commandId: receipt.commandId,
              commandType: "run.attach",
              controllerSeq: receipt.controllerSeq,
              status: "completed",
              warmTransition: receipt,
              ...(canActivateReplayInPlace
                ? {
                    warmTransitionPhase: "activated",
                    inPlaceActivated: true,
                  }
                : {}),
            },
          ),
          runnerInstanceId: replayIdentity.runnerInstanceId,
          environmentLeaseId: replayIdentity.environmentLeaseId,
          runId: replayIdentity.runId,
          normalizedSessionId: replayIdentity.normalizedSessionId,
          turnId: replayIdentity.turnId,
          itemId: replayIdentity.itemId,
        };
        this.#sendJson(connection, ackEnvelope);
        if (canActivateReplayInPlace) {
          connection.completedOldReplayReceipt = null;
          connection.identity = structuredClone(receipt.newIdentity);
          connection.replayOnly = false;
          this.#sendNextCommand(connection);
        }
        return { deferredCheckpoint: false };
      }
      if (
        !transition ||
        transition.phase === "activated" ||
        connection.lease?.credentialId !== transition.credentialId ||
        commandId !== transition.command.commandId ||
        canonicalJson(result) !==
          canonicalJson(transition.expectedResult ?? transition.command.result)
      ) {
        connection.close();
        return { deferredCheckpoint: false };
      }
      if (transition.phase === "awaiting_result") {
        const candidate = structuredClone(this.#store.state);
        const completed = candidate.commands.find(
          (entry) => entry.commandId === commandId,
        )!;
        completed.status = "completed";
        completed.result = structuredClone(result);
        candidate.warmTransition = {
          receipt: structuredClone(transition.receipt),
          phase: "prepared",
          credentialId: transition.credentialId,
          command: structuredClone(completed),
        };
        this.#store.commit(candidate);
      }
      this.#ackWarmTransition(connection, transition.receipt);
      return { deferredCheckpoint: false };
    }
    const command = this.#store.state.commands.find(
      (candidate) => candidate.commandId === commandId,
    );
    if (command === undefined) {
      connection.close();
      return { deferredCheckpoint: false };
    }
    if (this.#isTerminalLifecycleCommand(command)) {
      connection.terminalLifecycleCommandId = command.commandId;
    }
    const status = result.status;
    // `indeterminate` is terminal too: a runner that crashed between journaling
    // a command and confirming its effect reports it on recovery and will not
    // execute it again. Rejecting it closes the connection, and since the
    // runner replays the same result on every reconnect, the session never
    // recovers.
    if (
      status !== "completed" &&
      status !== "failed" &&
      status !== "rejected" &&
      status !== "indeterminate"
    ) {
      connection.close();
      return { deferredCheckpoint: false };
    }
    if (command.status !== "pending") {
      if (canonicalJson(command.result) !== canonicalJson(result)) {
        connection.close();
        return { deferredCheckpoint: false };
      }
      this.#store.state.duplicateCommandResults += 1;
      this.#store.save();
      this.#ackTerminalCommandResult(connection, command);
      this.#releaseServingLifecycle(connection, command);
      if (!this.#isTerminalLifecycleCommand(command) || connection.terminalLifecycleCommandId === null) {
        this.#sendNextCommand(connection);
      }
      return { deferredCheckpoint: false };
    }
    if (
      command.type === "run.attach" &&
      command.payload.paperclipNextAuthority !== undefined &&
      status === "completed"
    ) {
      if (connection.warmTransitionVersion !== 1 || connection.lease === null) {
        connection.close();
        return { deferredCheckpoint: false };
      }
      const receipt = warmTransitionReceipt(
        this.#identity,
        command,
        result,
        this.#store.state.ackedSourceSeq,
        connection.lease,
        this.#expectedRunnerVersion,
        this.#expectedRunnerDigest,
      );
      const nextAuthority = isRecord(command.payload.paperclipNextAuthority)
        ? command.payload.paperclipNextAuthority
        : null;
      const nextConnection =
        nextAuthority && isRecord(nextAuthority.connection)
          ? nextAuthority.connection
          : null;
      const canActivateInPlace =
        connection.warmTransitionInPlaceVersion === 1 &&
        this.#store.state.stagedRunAttachment === undefined &&
        nextConnection?.mode === "external";
      const deferredAckEnvelope = canActivateInPlace
        ? this.#takeDeferredEventAckEnvelope(connection)
        : null;
      connection.unacknowledgedEvents = 0;
      if (canActivateInPlace) {
        const inPlaceAckEnvelope = this.#controlEnvelope(
          connection,
          `command_result_ack_${receipt.controllerSeq}`,
          "command_result_ack",
          {
            commandId: receipt.commandId,
            commandType: "run.attach",
            controllerSeq: receipt.controllerSeq,
            status: "completed",
            warmTransition: receipt,
            warmTransitionPhase: "activated",
            inPlaceActivated: true,
          },
        );
        const completedCommand: DurableRecoveryCoreCommand = {
          ...structuredClone(command),
          status: "completed",
          result: structuredClone(result),
        };
        const candidate = initialCoreState(receipt.newIdentity);
        candidate.bootstrapHistory = this.#store.state.bootstrapHistory
          ? {
              ...structuredClone(this.#store.state.bootstrapHistory),
              adopted: true,
            }
          : undefined;
        candidate.stagedRunAttachment = structuredClone(
          this.#store.state.stagedRunAttachment,
        );
        candidate.preparedLaunchConfigurations = structuredClone(
          this.#store.state.preparedLaunchConfigurations,
        );
        candidate.schema = candidate.stagedRunAttachment
          ? stagedCoreStateSchema
          : coreStateSchema;
        const updatedLease: ConnectionLeaseRecord = {
          ...structuredClone(connection.lease),
          identity: structuredClone(receipt.newIdentity),
        };
        candidate.leases = {
          [connection.lease.credentialId]: updatedLease,
        };
        const {
          paperclipNextAuthority: _authority,
          ...runAttachTemplate
        } = command.payload;
        candidate.runAttachTemplate = structuredClone(runAttachTemplate);
        candidate.completedWarmTransition = {
          receipt: structuredClone(receipt),
          command: completedCommand,
        };
        candidate.connectionCount = this.#store.state.connectionCount;
        candidate.lastLeaseId = updatedLease.leaseId;
        candidate.lastLeaseExpiresAt = updatedLease.expiresAt;
        this.#store.commit(candidate);
        this.#identity = structuredClone(candidate.identity);
        this.#resetRunScopedSemanticTracking();
        connection.lease =
          this.#store.state.leases[updatedLease.credentialId]!;
        connection.identity = structuredClone(receipt.newIdentity);
        connection.activationReceipt = null;
        connection.completedOldReplayReceipt = null;
        connection.replayOnly = false;
        if (deferredAckEnvelope !== null) {
          this.#sendJson(connection, deferredAckEnvelope);
        }
        this.#sendJson(connection, inPlaceAckEnvelope);
        this.#sendNextCommand(connection);
        return { deferredCheckpoint: true };
      }
      const candidate = structuredClone(this.#store.state);
      const completed = candidate.commands.find(
        (entry) => entry.commandId === commandId,
      )!;
      completed.status = "completed";
      completed.result = structuredClone(result);
      candidate.schema = candidate.stagedRunAttachment ? stagedCoreStateSchema : transitionCoreStateSchema;
      candidate.warmTransition = {
        receipt,
        phase: "prepared",
        credentialId: connection.lease.credentialId,
        command: structuredClone(completed),
      };
      this.#store.commit(candidate);
      connection.replayOnly = true;
      if (deferredAckEnvelope !== null) {
        this.#sendJson(connection, deferredAckEnvelope);
      }
      this.#ackWarmTransition(connection, receipt);
      return { deferredCheckpoint: false };
    }
    const turnStart = command.type === "turn.start";
    if (turnStart) crashPoint("runner.turn_start.after_runner_accept_before_controller_checkpoint");
    command.status = status;
    command.result = structuredClone(result);
    const refreshedSameAuthorityAttachTemplate =
      command.type === "run.attach" &&
      command.payload.paperclipNextAuthority === undefined &&
      status === "completed";
    if (refreshedSameAuthorityAttachTemplate) {
      this.#store.state.runAttachTemplate = structuredClone(command.payload);
    }
    this.#store.save({
      eventsUnchanged: true,
      headerUnchanged: !refreshedSameAuthorityAttachTemplate,
    });
    if (turnStart) crashPoint("runner.turn_start.after_controller_journal_before_db_checkpoint");
    if (this.#isTerminalLifecycleCommand(command) && status === "completed") {
      for (const listener of this.#runnerExitListeners) {
        try {
          listener();
        } catch {
          // An observer can never change the acknowledgement.
        }
      }
    }
    if (command.type === "run.attach" && connection.unacknowledgedEvents > 0) {
      void this.#acknowledgeDeferredEvents(connection);
    }
    this.#ackTerminalCommandResult(connection, command);
    this.#releaseServingLifecycle(connection, command);
    if (!this.#isTerminalLifecycleCommand(command) || connection.terminalLifecycleCommandId === null) {
      this.#sendNextCommand(connection);
    }
    return {
      deferredCheckpoint:
        (!connection.replayOnly &&
          this.#store.state.warmTransition === undefined &&
          isDeferredQuiesceSnapshotResult(command)) ||
        this.#hasActiveCheckpointHold(checkpointRunId(this.#store.state)),
    };
  }

  /**
   * A rejected runner.suspend changes no provider state, and the runner keeps
   * serving this connection. Lift the terminal-lifecycle fence it installed
   * so the controller's next command (a fresh suspend) can be delivered.
   * Completed suspensions and every shutdown keep the fence. So does an
   * indeterminate suspension: the Runner treats it as terminal and exits.
   */
  #releaseServingLifecycle(
    connection: AuthorityConnection,
    command: DurableRecoveryCoreCommand,
  ): void {
    if (
      command.type === "runner.suspend" &&
      (command.status === "failed" || command.status === "rejected") &&
      !isIndeterminateCommandResult(command) &&
      connection.terminalLifecycleCommandId === command.commandId
    ) {
      connection.terminalLifecycleCommandId = null;
    }
  }

  #ackWarmTransition(
    connection: AuthorityConnection,
    receipt: DurableWarmRunTransition,
  ): void {
    this.#sendJson(connection,
      this.#controlEnvelope(
        connection,
        `command_result_ack_${receipt.controllerSeq}`,
        "command_result_ack",
        {
          commandId: receipt.commandId,
          commandType: "run.attach",
          controllerSeq: receipt.controllerSeq,
          status: "completed",
          warmTransition: receipt,
        },
      ),
    );
  }

  #isTerminalLifecycleCommand(command: DurableRecoveryCoreCommand): boolean {
    return (
      command.type === "runner.suspend" || command.type === "runner.shutdown"
    );
  }

  #ackTerminalCommandResult(
    connection: AuthorityConnection,
    command: DurableRecoveryCoreCommand,
  ): void {
    if (!this.#isTerminalLifecycleCommand(command)) {
      return;
    }
    this.#sendJson(connection,
      this.#controlEnvelope(
        connection,
        `command_result_ack_${command.controllerSeq}`,
        "command_result_ack",
        {
          commandId: command.commandId,
          commandType: command.type,
          controllerSeq: command.controllerSeq,
          // A Runner journals a command it may have started before dying as
          // `indeterminate` and sends it as `failed`. Runners compare this
          // acknowledgement with their journal, so name that journal status;
          // current Runners accept either spelling.
          status: isIndeterminateCommandResult(command) ? "indeterminate" : command.status,
        },
      ),
    );
  }

  #takeDeferredEventAckEnvelope(connection: AuthorityConnection): Record<string, unknown> | null {
    if (
      connection.unacknowledgedEvents <= 0 ||
      this.#eventOwner !== connection ||
      this.#protocolIntegrityError !== null ||
      connection.replayOnly
    ) {
      return null;
    }
    connection.unacknowledgedEvents = 0;
    return this.#controlEnvelope(
      connection,
      `ack_${this.#store.state.ackedSourceSeq}`,
      "ack",
      { ackedSourceSeq: this.#store.state.ackedSourceSeq },
    );
  }

  async #acknowledgeDeferredEvents(connection: AuthorityConnection): Promise<void> {
    connection.clearAttachBurstTimer();
    if (connection.unacknowledgedEvents === 0) return;
    if (
      this.#hasPendingWarmRunAttachCommand() &&
      this.#hasActiveCheckpointHold(checkpointRunId(this.#store.state))
    ) {
      return;
    }
    const identity = this.#identity;
    if (this.#eventOwner !== connection || this.#protocolIntegrityError !== null || connection.replayOnly) {
      connection.unacknowledgedEvents = 0;
      return;
    }
    let persisted = false;
    try {
      persisted = await this.#flushCheckpointStatus();
    } catch (error) {
      connection.unacknowledgedEvents = 0;
      if (this.#eventOwner === connection && this.#identity === identity) {
        this.#checkpointFlushFailed(connection, error);
      }
      return;
    }
    if (!persisted || this.#identity !== identity) return;
    const ackEnvelope = this.#takeDeferredEventAckEnvelope(connection);
    if (ackEnvelope !== null) {
      this.#sendJson(connection, ackEnvelope);
    }
  }

  #checkpointFlushFailed(connection: AuthorityConnection, error: unknown, sourceSeq?: number): void {
    const cause = safeErrorCauseCode(error);
    if (isNativeRunnerCheckpointOwnershipLossCode(cause)) {
      // Losing checkpoint ownership or hitting a retired checkpoint is a
      // controller fence change, not a runner event replay conflict. Close
      // the connection without tripping terminal protocol integrity so
      // recovery or fresh attachment can proceed.
      connection.close();
      return;
    }
    this.#eventCommitFailed(connection, `checkpoint_flush_failed:${cause}`, sourceSeq);
  }

  #eventCommitFailed(connection: AuthorityConnection, cause: string, sourceSeq?: number, now = Date.now()): void {
    const acked = this.#store.state.ackedSourceSeq;
    const runId = this.#identity.runId;
    const stall = this.#eventDeliveryStall;
    if (stall === null || stall.ackedSourceSeq !== acked || stall.runId !== runId) {
      this.#eventDeliveryStall = { runId, ackedSourceSeq: acked, since: now, failures: 1 };
    } else {
      stall.failures += 1;
      if (stall.failures >= EVENT_DELIVERY_STALL_FAILURES && now - stall.since >= EVENT_DELIVERY_STALL_MS) {
        this.#failEventCommit(connection, cause, sourceSeq);
        return;
      }
    }
    connection.close();
  }

  #failEventCommit(connection: AuthorityConnection, cause: string, sourceSeq?: number): void {
    this.#failProtocolIntegrity(connection, new NativeSessionProtocolIntegrityError("runner_event_commit_stalled",
      `${cause} at source seq ${sourceSeq ?? this.#store.state.ackedSourceSeq + 1}`));
  }

  #failProtocolIntegrity(
    connection: AuthorityConnection,
    error: NativeSessionProtocolIntegrityError,
  ): void {
    try {
      if (this.#protocolIntegrityError === null) {
        this.#protocolIntegrityError = error;
        this.#onProtocolIntegrityError?.(error);
      }
    } finally {
      connection.close();
    }
  }

  async #event(
    connection: AuthorityConnection,
    envelope: Record<string, unknown>,
  ): Promise<void> {
    if (this.#eventOwner !== connection) return;
    const identity = this.#identity;
    if (this.#protocolIntegrityError !== null) {
      connection.close();
      return;
    }
    // Authentication binds the channel, but an authenticated sender can still
    // submit an envelope for another run. Such frames must not poison this
    // owner's session or turn an unrelated digest failure into its terminal fault.
    if (
      envelope.runnerInstanceId !== this.#identity.runnerInstanceId ||
      envelope.environmentLeaseId !== this.#identity.environmentLeaseId ||
      envelope.runId !== this.#identity.runId ||
      envelope.normalizedSessionId !== this.#identity.normalizedSessionId ||
      envelope.turnId !== this.#identity.turnId ||
      envelope.itemId !== this.#identity.itemId
    ) {
      connection.close();
      return;
    }
    const validated = validatePrpEvent(envelope.payload);
    if (!validated.ok) {
      this.#eventCommitFailed(connection, `event_schema_invalid:${eventSchemaIssuePaths(validated.issues)}`);
      return;
    }
    const event = validated.event;
    const sourceSeq = event?.sourceSeq;
    const sourceEventId = event?.sourceEventId;
    const eventType = event?.eventType;
    const priority = event?.priority;
    if (
      typeof sourceSeq !== "number" ||
      typeof sourceEventId !== "string" ||
      typeof eventType !== "string" ||
      (priority !== 0 && priority !== 1 && priority !== 2) ||
      event?.sourceInstanceId !== this.#identity.runnerInstanceId ||
      event.runId !== this.#identity.runId ||
      event.normalizedSessionId !== this.#identity.normalizedSessionId ||
      event.turnId !== this.#identity.turnId ||
      event.itemId !== this.#identity.itemId
    ) {
      connection.close();
      return;
    }
    const semantic = (event.payload as Record<string, unknown> | undefined)
      ?.semantic_tool as Record<string, unknown> | undefined;
    const semanticCorrelation = semantic?.correlation as
      Record<string, unknown> | undefined;
    const isSemanticInput =
      eventType === "semantic_tool.input" || eventType === "mcp_app.tool_input";
    if (
      isSemanticInput &&
      ((this.#onSemanticToolInput === undefined && !this.#retainsSourceInputs()) ||
        semantic?.phase !== "input" ||
        typeof semantic.callId !== "string" ||
        typeof semantic.operationId !== "string" ||
        !Object.prototype.hasOwnProperty.call(semantic, "input") ||
        typeof semantic.content !== "object" ||
        semantic.content === null ||
        semanticCorrelation?.runId !== this.#identity.runId ||
        semanticCorrelation.normalizedSessionId !==
          this.#identity.normalizedSessionId ||
        semanticCorrelation.turnId !== this.#identity.turnId ||
        semanticCorrelation.itemId !== this.#identity.itemId)
    ) {
      connection.close();
      return;
    }
    const existing = this.#store.findCommittedEvent(sourceEventId);
    if (
      existing === undefined
        ? sourceSeq !== this.#store.state.ackedSourceSeq + 1
        : sourceSeq !== existing.sourceSeq
    ) {
      this.#eventCommitFailed(connection, "event_sequence_mismatch", sourceSeq);
      return;
    }
    if (
      isSemanticInput &&
      semantic !== undefined &&
      !matchesSemanticInputDigest(
        semantic.input,
        (semantic.content as Record<string, unknown>).digest,
      )
    ) {
      // Only the authenticated, schema-valid, exactly correlated input may
      // permanently fail its owner. Never commit, dispatch, or ACK these bytes.
      // Keep the same error latched across reconnects; lifecycle command results
      // remain available so the owner can still attempt a verified suspension.
      this.#failProtocolIntegrity(
        connection,
        new NativeSessionProtocolIntegrityError(
          "semantic_input_digest_mismatch",
        ),
      );
      return;
    }
    if (existing !== undefined) {
      if (envelopeJson(existing.envelope) !== envelopeJson(envelope)) {
        this.#failProtocolIntegrity(
          connection,
          new NativeSessionProtocolIntegrityError(
            "source_event_replay_conflict",
          ),
        );
        return;
      }
    }

    // Keep every unpaired semantic input as a durable close/restart fence.
    // Decide capacity before the business callback: exhaustion cannot commit
    // a new external effect whose local evidence would then be discarded.
    const eventToEvict =
      existing === undefined &&
      this.#store.state.committedEvents.length >= maxCommittedEventWindow
        ? evictionCandidate(
            this.#store.state,
            this.#evictionContext(this.#store.state.identity),
          )
        : null;
    if (eventToEvict === -1) {
      connection.close();
      return;
    }
    // The caller's durable commit is the acknowledgement authority. A crash
    // after that idempotent commit but before the local cursor save is safe:
    // the runner replays the event, the caller observes a duplicate, and only
    // then do we advance the cumulative cursor. Reversing this order can make
    // an uncommitted event disappear from the runner outbox permanently.
    try {
      await this.#onCommittedEvent?.(event);
    } catch (error) {
      if (this.#eventOwner !== connection || this.#identity !== identity) return;
      if (error instanceof NativeSessionProtocolIntegrityError) {
        this.#failProtocolIntegrity(connection, error);
      } else {
        this.#eventCommitFailed(connection, safeErrorCauseCode(error), sourceSeq);
      }
      return;
    }
    if (this.#eventOwner !== connection || this.#identity !== identity) return;
    // Another authenticated connection can replace this one while its commit
    // is in flight. Once that exact owner has faulted, even a prior successful
    // commit cannot reopen delivery or invoke a new business operation.
    if (this.#protocolIntegrityError !== null) {
      connection.close();
      return;
    }

    const buildCandidate = (state: StoredCoreState): { state: StoredCoreState; delta: StoreEventDelta } | null => {
      const replayTarget = state === this.#store.state
        ? this.#store.findCommittedEvent(sourceEventId)
        : state.committedEvents.find(
            (candidate) => candidate.sourceEventId === sourceEventId,
          );
      if (replayTarget !== undefined) {
        const replayIndex = state.committedEvents.indexOf(replayTarget);
        const committedEvents = [...state.committedEvents];
        const replay = committedEvents[replayIndex]!;
        const updated: DurableRecoveryCommittedEvent = {
          ...replay,
          deliveryCount: replay.deliveryCount + 1,
        };
        committedEvents[replayIndex] = updated;
        return {
          state: { ...state, committedEvents, replayDeliveries: state.replayDeliveries + 1 },
          delta: { kind: "replay", previous: replay, updated },
        };
      }
      if (sourceSeq !== state.ackedSourceSeq + 1) return null;
      const committedEvents = [...state.committedEvents];
      let evicted: DurableRecoveryCommittedEvent | undefined;
      if (committedEvents.length >= maxCommittedEventWindow) {
        const currentEviction = evictionCandidate(state, this.#evictionContext(state.identity));
        if (currentEviction < 0) return null;
        evicted = committedEvents.splice(currentEviction, 1)[0];
      }
      const added: DurableRecoveryCommittedEvent = {
        sourceSeq, sourceEventId, eventType, priority,
        envelope: structuredClone(envelope),
        deliveryCount: 1, logicalEffectCount: 1,
      };
      committedEvents.push(added);
      return {
        state: { ...state, committedEvents, ackedSourceSeq: sourceSeq },
        delta: { kind: "append", added, ...(evicted ? { evicted } : {}) },
      };
    };
    const isCurrentOwner = () => this.#eventOwner === connection &&
      this.#identity === identity && this.#protocolIntegrityError === null;
    const critical = priority === 0 || isSemanticInput || eventType.startsWith("turn.") || eventType.startsWith("run.");
    if (critical) {
      const built = buildCandidate(this.#store.state);
      if (built === null) {
        this.#eventCommitFailed(connection, "journal_sequence_not_contiguous", sourceSeq);
        return;
      }
      try {
        this.#store.commit(built.state, !isStreamingEvent(event), built.delta);
      } catch (error) {
        this.#failEventCommit(connection, `journal_write_failed:${safeErrorCauseCode(error)}`, sourceSeq);
        return;
      }
    } else {
      let committed: boolean;
      try {
        committed = await this.#store.commitEvent(buildCandidate, isCurrentOwner, !isStreamingEvent(event));
      } catch (error) {
        if (isCurrentOwner()) this.#failEventCommit(connection, `journal_write_failed:${safeErrorCauseCode(error)}`, sourceSeq);
        else connection.close();
        return;
      }
      if (!committed) {
        if (isCurrentOwner()) this.#eventCommitFailed(connection, "journal_commit_refused", sourceSeq);
        return;
      }
    }
    if (!isCurrentOwner()) return;
    this.#eventCommittedAt = Date.now();
    const canDeferAck = !critical || attachBurstCoalescibleEventTypes.has(eventType);
    const holdWarmInPlaceAttachAck =
      connection.warmTransitionInPlaceVersion === 1 &&
      this.#store.state.stagedRunAttachment === undefined &&
      !isSemanticInput &&
      this.#hasPendingWarmRunAttachCommand() &&
      this.#hasActiveCheckpointHold(checkpointRunId(this.#store.state));
    const deferAcrossWarmAttachPackets =
      (((eventType !== "run.attached" ||
        (connection.warmTransitionInPlaceVersion === 1 &&
          this.#store.state.stagedRunAttachment === undefined)) &&
        attachBurstCoalescibleEventTypes.has(eventType) &&
        this.#hasPendingWarmRunAttachCommand()) ||
        holdWarmInPlaceAttachAck) &&
      connection.unacknowledgedEvents + 1 < maxEventsPerAck;
    if (deferAcrossWarmAttachPackets) {
      connection.unacknowledgedEvents += 1;
      connection.awaitingAttachBurstTerminal = true;
      if (connection.pendingAttachBurstAckTimer === null) {
        const timer = setTimeout(() => {
          connection.pendingAttachBurstAckTimer = null;
          connection.awaitingAttachBurstTerminal = false;
          if (!this.#connections.has(connection) || connection.unacknowledgedEvents === 0) return;
          const tail = (this.#connectionProcessing.get(connection) ?? Promise.resolve())
            .then(() => this.#acknowledgeDeferredEvents(connection))
            .catch(() => connection.close());
          this.#connectionProcessing.set(connection, tail);
          const release = () => {
            if (this.#connectionProcessing.get(connection) === tail) {
              this.#connectionProcessing.delete(connection);
            }
          };
          void tail.then(release, release);
        }, 25);
        timer.unref?.();
        connection.pendingAttachBurstAckTimer = timer;
      }
      return;
    }
    connection.clearAttachBurstTimer();
    if (canDeferAck && connection.queuedInboundFrames > 1 && connection.unacknowledgedEvents + 1 < maxEventsPerAck) {
      connection.unacknowledgedEvents += 1;
      return;
    }
    connection.unacknowledgedEvents = 0;

    const liveCall = !this.#retainsSourceInputs() && isSemanticInput && this.#onSemanticToolInput && semantic !== undefined
      && typeof semantic.callId === "string" && typeof semantic.operationId === "string"
      ? { callId: semantic.callId, operationId: semantic.operationId, input: semantic.input,
          sourceEventId, sourceEventType: eventType,
          correlation: { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId,
            turnId: identity.turnId, itemId: typeof event.itemId === "string" ? event.itemId : identity.itemId } }
      : null;
    const liveCommandId = liveCall ? semanticToolCommandId(identity.runId, liveCall.callId) : null;
    const ownsLiveDispatch = existing === undefined && liveCommandId !== null
      && !this.#getCommand(liveCommandId) && !this.#pendingSemanticCalls.has(liveCommandId);
    // Reserve the original callback before exposing its checkpoint wait to
    // recovery. A missing saved outcome must never suppress first dispatch.
    if (ownsLiveDispatch) {
      this.#pendingSemanticCalls.add(liveCommandId!);
      this.#liveDispatchedSemanticCalls.add(liveCommandId!);
    }
    let dispatched = false;
    try {
      try {
        await this.flushCheckpoint();
      } catch (error) {
        if (this.#eventOwner === connection && this.#identity === identity) {
          this.#checkpointFlushFailed(connection, error, sourceSeq);
        }
        return;
      }
      if (this.#eventOwner !== connection || this.#identity !== identity) return;
      if (!this.#retainsSourceInputs() && ownsLiveDispatch && liveCall && liveCommandId && this.#onSemanticToolInput && !this.#getCommand(liveCommandId)) {
        const call = liveCall;
        const commandId = liveCommandId;
        const recordFailure = (stage: "persist_result" | "dispatch", error: unknown) => {
          if (this.#semanticCallbacksRetired || this.#identity !== identity) return;
          // Keep diagnostics bounded and content-free. Exception messages can
          // contain tool bodies or credentials; retain only known error codes.
          const storageCode = error && typeof error === "object" && "code" in error ? error.code : null;
          const code = error instanceof CommandJournalLimitError ? error.code
            : typeof storageCode === "string" && ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EIO", "EROFS"].includes(storageCode)
              ? storageCode : stage === "dispatch" ? "dispatcher_rejected" : "result_persistence_failed";
          this.#recordSemanticFailure(identity.runId, call, stage, code, sourceSeq);
          this.disconnectActiveRunner();
        };
        const queueResult = (result: unknown, isError: boolean): void => {
          if (this.#semanticCallbacksRetired || this.#identity !== identity) return;
          try {
            // Retain the full input once in its canonical event. Copying a
            // large write into its result command can exceed the wire bound
            // after the write has already committed. Bind it by exact digest.
            const { input, ...metadata } = call;
            this.queueCommand(
              "semantic_tool.result",
              { ...metadata, inputDigest: canonicalDigest(input), result, isError },
              commandId,
              true,
            );
            // Its journaled result settles it; recovery never asks again.
            this.#liveDispatchedSemanticCalls.delete(commandId);
            this.#unresolvedSemanticFailures.delete(expiredSemanticCallKey(call.callId, call.operationId));
          } catch (error) {
            // A result that cannot fit the bounded durable journal cannot be
            // acknowledged as a usable tool response. Force a reconnect so
            // the caller can recover or terminate the run explicitly.
            recordFailure("persist_result", error);
          }
        };
        crashPoint("runner.semantic_tool.after_input_before_dispatch");
        const outcome = this.#onSemanticToolInput(call);
        dispatched = true;
        void outcome
          .then((outcome) =>
            queueResult(outcome.result, outcome.isError === true),
          )
          .catch((error: unknown) => {
            if (error instanceof SemanticToolHandedOffError) return;
            if (error instanceof SemanticToolNotDispatchedError) {
              queueResult({ error: {
                code: "semantic_tool_not_dispatched",
                retryable: false,
                message: "The turn stopped before this operation was dispatched.",
              } }, true);
              return;
            }
            // A rejected dispatcher promise does not prove that its effect
            // rolled back. Do not fabricate a final failure or retry the write.
            recordFailure("dispatch", error);
          })
          .finally(() => {
            if (this.#identity === identity) this.#pendingSemanticCalls.delete(commandId);
          });
      }
      this.#sendJson(connection,
        this.#controlEnvelope(
          connection,
          `ack_${this.#store.state.ackedSourceSeq}`,
          "ack",
          {
            ackedSourceSeq: this.#store.state.ackedSourceSeq,
          },
        ),
      );
    } finally {
      if (ownsLiveDispatch && !dispatched) this.#pendingSemanticCalls.delete(liveCommandId!);
    }
  }
}

const runnerPlatformEnvironmentKeys = [
  "PATH",
  "HOME",
  "CODEX_HOME",
  "SystemRoot",
  "WINDIR",
  "PATHEXT",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  ...CERTIFICATE_ENVIRONMENT_KEYS,
  "RUST_BACKTRACE",
] as const;

const runnerExplicitProviderEnvironmentKeys = [
  ...ACPX_CREDENTIAL_NAMES.claude.filter(name => !name.startsWith("AWS_")),
  ...CLAUDE_ROUTING_ENV_KEYS,
  "PAPERCLIP_AI_PROVIDER_KEY",
  "PAPERCLIP_AI_PROVIDER_URL",
  "PAPERCLIP_AI_PROVIDER_AUTH",
  "PAPERCLIP_AI_PROVIDER_OPENROUTER",
  "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
  "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
  "PAPERCLIP_AGENT_KEY_ID",
  "PAPERCLIP_AGENT_PUBLIC_KEY",
  "PAPERCLIP_AGENT_PRIVATE_KEY",
  ...ACPX_CREDENTIAL_NAMES.pi.filter(name => !name.startsWith("AWS_")),
  ...ACPX_CREDENTIAL_NAMES.cursor,
  ...ACPX_CREDENTIAL_NAMES.copilot,
  ACPX_CREDENTIAL_BINDING_ENV,
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "PAPERCLIP_ACPX_CODEX_AUTH_JSON_SECRET",
  "PAPERCLIP_ACPX_GROK_AUTH_JSON_SECRET",
  "PAPERCLIP_ACPX_AUTH_JSON_FILE",
  "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "OPENCODE_API_KEY",
  "XAI_API_KEY",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_AGENTCORE_ACCESS_KEY_ID",
  "AWS_AGENTCORE_SECRET_ACCESS_KEY",
  "AWS_AGENTCORE_SESSION_TOKEN",
  "AWS_AGENTCORE_CREDENTIALS_EXPIRES_AT_UNIX",
  "AWS_AGENTCORE_CREDENTIALS_REFRESH_URL",
  "AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER",
  "AWS_AGENTCORE_ENDPOINT_OVERRIDE",
  "PAPERCLIP_AGENTCORE_MCP_URL",
  "PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN",
  "PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT",
  "AZURE_FOUNDRY_BEARER_TOKEN",
  "AZURE_FOUNDRY_AUTH_MODE",
  "AZURE_FOUNDRY_TOKEN_REFRESH_URL",
  "AZURE_FOUNDRY_TOKEN_REFRESH_BEARER",
  "AZURE_FOUNDRY_TOKEN_EXPIRES_AT_UNIX",
  "PAPERCLIP_FOUNDRY_MCP_URL",
  "PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN",
  "PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT",
  "PAPERCLIP_OPENCODE_PERMISSION_MODE",
  "PAPERCLIP_OPENCODE_RUNTIME_DIR",
  "PAPERCLIP_RUNNER_HARNESS_STATE_DIR",
  "PAPERCLIP_OPENCODE_PERFORMANCE_DIAGNOSTICS",
  "PAPERCLIP_AI_PROXY_BASE_URL",
  "PAPERCLIP_AI_PROXY_TOKEN",
  "PAPERCLIP_OPENROUTER_PROXY_URL",
  "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
  "PAPERCLIP_RUNNER_OPENROUTER_IGNORED_HOSTS",
  "PAPERCLIP_CURSOR_CLOUD_CONFIG_PATH",
  "PAPERCLIP_CURSOR_CLOUD_ARTIFACT_ROOT",
  "PAPERCLIP_CURSOR_CLOUD_RELAY_SOCKET_PATH",
  "PAPERCLIP_CURSOR_CLOUD_RELAY_TOKEN",
  "PAPERCLIP_CURSOR_CLOUD_RELAY_URL",
  "PAPERCLIP_CURSOR_CLOUD_RELAY_EXPIRES_AT",
  "PAPERCLIP_RUNNER_INSTANCE_ID",
  "PAPERCLIP_RUN_ID",
  "PAPERCLIP_NORMALIZED_SESSION_ID",
  "PAPERCLIP_NATIVE_MCP_STDIO",
  "PAPERCLIP_NATIVE_MCP_PROXY",
  "PAPERCLIP_NATIVE_RUNTIME_CONTEXT_PATH",
  "PAPERCLIP_RUNNER_EXTERNAL_SANDBOX",
  "PAPERCLIP_RUNNER_HOME_MODE",
  "PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME",
  "ACPX_CLAUDE_INCLUDE_USER_SETTINGS",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "PAPERCLIP_ACPX_BUILTIN_ROOT",
  "PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT",
  "PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST",
  "PAPERCLIP_ACPX_PROVIDER_RECOVERY_POLICY",
  "PAPERCLIP_PROVIDER_TRACE_PATH",
  "PAPERCLIP_PROVIDER_TRACE_MAX_BYTES",
] as const;

function runnerEnvironment(
  ticket: string,
  normalizedSessionId: string,
  explicitSource?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const platformSource = explicitSource ?? process.env;
  const environment: NodeJS.ProcessEnv = {
    PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: ticket,
  };
  for (const key of runnerPlatformEnvironmentKeys) {
    const value = platformSource[key];
    if (value !== undefined) environment[key] = value;
  }
  // Provider credentials cross this boundary only when the caller supplies an
  // already-sanitized environment for this run. Never inherit them implicitly
  // from the server process.
  if (explicitSource !== undefined) {
    for (const key of [...runnerExplicitProviderEnvironmentKeys, ...AGENT_OBSERVABILITY_ENV_KEYS]) {
      const value = explicitSource[key];
      if (value !== undefined) environment[key] = value;
    }
    if (usesPreconfiguredHome(explicitSource) || Boolean(explicitSource.PAPERCLIP_RUNNER_PREPARED_HARNESS_HOME)) {
      for (const key of PRECONFIGURED_IDENTITY_KEYS) {
        if (explicitSource[key] !== undefined) environment[key] = explicitSource[key];
      }
    }
    if (explicitSource.CLAUDE_CODE_USE_BEDROCK === "1") {
      for (const key of ["AWS_BEARER_TOKEN_BEDROCK"] as const) {
        if (explicitSource[key] !== undefined) environment[key] = explicitSource[key];
      }
    }
    // Pi custom-provider references and direct cloud credentials cross only
    // under the controller's exact run/session credential binding.
    const marker = explicitSource[ACPX_CREDENTIAL_BINDING_ENV];
    let binding: unknown;
    if (marker !== undefined && Buffer.byteLength(marker) <= 4_096) {
      try { binding = JSON.parse(marker); } catch { /* Sidecar admission rejects invalid markers. */ }
    }
    let taskEnvironmentSource = explicitSource;
    if (binding !== null && typeof binding === "object" && !Array.isArray(binding)
      && (binding as Record<string, unknown>).agent === "pi") {
      const bound = createAcpxSidecarHostEnvironment(explicitSource, "pi", normalizedSessionId);
      taskEnvironmentSource = bound;
      for (const key of piCredentialNames(explicitSource)) {
        if (bound[key] !== undefined) environment[key] = bound[key];
      }
    }
    Object.assign(environment, githubCredentialEnvironment(explicitSource), configuredEnvironment(taskEnvironmentSource));
  }
  return environment;
}

export function spawnRunner(options: {
  connectUrl?: string;
  connection?: RunnerProcessConnection;
  stateDirectory: string;
  identity: DurableRecoveryIdentity;
  ticket: string;
  maxOutboxBytes: number;
  p0ReserveBytes: number;
  maxRuntimeMs?: number;
  maxLifetimeMs?: number;
  reconnectGraceMs?: number;
  lifecyclePolicy?:
    | { mode: "per_turn"; idleTimeoutMs: null }
    | { mode: "warm"; idleTimeoutMs: number };
  runnerBinaryPath?: string;
  runnerVersion: string;
  runnerDigest: string;
  acpxLaunchProfile?: {
    candidateAdmission?: import("../drivers/acpx/candidate-admission.js").AcpxCandidateStartupAdmission;
    authorityDigest: string;
    command: string;
    commandSha256: string;
    sidecarScript: string;
    sidecarScriptSha256: string;
  };
  cursorCloudLaunchProfile?: {
    command: string; commandSha256: string; proxyScript: string; proxyScriptSha256: string;
  };
  opencodeLaunchProfile?: {
    command: string;
    commandSha256: string;
    proxyScript: string;
    proxyScriptSha256: string;
    executable: string;
    executableSha256: string;
  };
  environment?: NodeJS.ProcessEnv;
  processLauncher?: (spec: RunnerProcessLaunchSpec) => RunnerProcessHandle;
  isRunnerConnected?: () => boolean;
  refreshBootstrapTicket?: () => Promise<string>;
  diagnosticsDirectory?: string;
}): RunnerProcessHandle {
  for (const value of [options.maxRuntimeMs, options.maxLifetimeMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error("runner_process_lifetime_invalid");
  }
  const launchedAt = Date.now();
  const candidateExpiresAt = options.acpxLaunchProfile?.candidateAdmission?.expiresAt;
  const lifetimeDeadlines = [
    ...(options.maxLifetimeMs && options.maxLifetimeMs > 0 ? [launchedAt + options.maxLifetimeMs] : []),
    ...(candidateExpiresAt === undefined ? [] : [candidateExpiresAt]),
  ];
  const lifetimeDeadline = lifetimeDeadlines.length ? Math.min(...lifetimeDeadlines) : undefined;
  if (lifetimeDeadline !== undefined && lifetimeDeadline <= launchedAt) throw new Error("runner_process_lifetime_expired");
  const runtimeBounds = [
    ...(options.maxRuntimeMs && options.maxRuntimeMs > 0 ? [options.maxRuntimeMs] : []),
    ...(lifetimeDeadline === undefined ? [] : [lifetimeDeadline - launchedAt]),
  ];
  const maxRuntimeMs = runtimeBounds.length ? Math.min(...runtimeBounds)
    : options.maxRuntimeMs ?? (options.maxLifetimeMs === undefined ? undefined : 0);
  const connection =
    options.connection ??
    (options.connectUrl
      ? { mode: "connect" as const, connectUrl: options.connectUrl }
      : null);
  if (connection === null)
    throw new Error("runner process connection is required");
  if (connection.mode === "external" && !options.processLauncher) throw new Error("External Runner connection requires a process owner");
  const connectionArgs =
    connection.mode === "external" ? [] : connection.mode === "connect"
      ? [
          "--connect-url",
          connection.connectUrl,
          ...(connection.caBundlePath === undefined
            ? []
            : ["--ca-bundle-path", connection.caBundlePath]),
        ]
      : [
          "--listen-address",
          connection.listenAddress,
          "--listen-port",
          String(connection.listenPort),
          "--listen-path",
          connection.listenPath,
        ];
  const args = [
    ...connectionArgs,
    "--state-dir",
    options.stateDirectory,
    "--runner-id",
    options.identity.runnerInstanceId,
    "--environment-lease-id",
    options.identity.environmentLeaseId,
    "--run-id",
    options.identity.runId,
    "--session-id",
    options.identity.normalizedSessionId,
    "--turn-id",
    options.identity.turnId,
    "--item-id",
    options.identity.itemId,
    "--runner-version",
    options.runnerVersion,
    "--runner-digest",
    options.runnerDigest,
    ...(options.acpxLaunchProfile
      ? [
          "--acpx-launch-authority-digest",
          options.acpxLaunchProfile.authorityDigest,
          "--acpx-sidecar-command",
          options.acpxLaunchProfile.command,
          "--acpx-sidecar-command-sha256",
          options.acpxLaunchProfile.commandSha256,
          "--acpx-sidecar-script",
          options.acpxLaunchProfile.sidecarScript,
          "--acpx-sidecar-script-sha256",
          options.acpxLaunchProfile.sidecarScriptSha256,
          ...(options.acpxLaunchProfile.candidateAdmission ? ["--acpx-candidate-admission-json", JSON.stringify(options.acpxLaunchProfile.candidateAdmission)] : []),
        ]
      : []),
    ...(options.cursorCloudLaunchProfile ? [
      "--cursor-cloud-proxy-command", options.cursorCloudLaunchProfile.command,
      "--cursor-cloud-proxy-command-sha256", options.cursorCloudLaunchProfile.commandSha256,
      "--cursor-cloud-proxy-script", options.cursorCloudLaunchProfile.proxyScript,
      "--cursor-cloud-proxy-script-sha256", options.cursorCloudLaunchProfile.proxyScriptSha256,
    ] : []),
    ...(options.opencodeLaunchProfile
      ? [
          "--opencode-proxy-command",
          options.opencodeLaunchProfile.command,
          "--opencode-proxy-command-sha256",
          options.opencodeLaunchProfile.commandSha256,
          "--opencode-proxy-script",
          options.opencodeLaunchProfile.proxyScript,
          "--opencode-proxy-script-sha256",
          options.opencodeLaunchProfile.proxyScriptSha256,
          "--opencode-executable",
          options.opencodeLaunchProfile.executable,
          "--opencode-executable-sha256",
          options.opencodeLaunchProfile.executableSha256,
        ]
      : []),
    "--fake-harness",
    fakeHarnessBinary,
    "--fake-harness-script",
    fakeHarnessScript,
    "--max-outbox-bytes",
    String(options.maxOutboxBytes),
    "--p0-reserve-bytes",
    String(options.p0ReserveBytes),
    "--reconnect-delay-ms",
    "250",
  ];
  // The daemon enforces its total process deadline through max-runtime-ms.
  // Keep the same bounded value in structured launches for external owners.
  if (maxRuntimeMs !== undefined) args.push("--max-runtime-ms", String(maxRuntimeMs));
  if (options.reconnectGraceMs !== undefined) {
    args.push("--reconnect-grace-ms", String(options.reconnectGraceMs));
  }
  if (options.lifecyclePolicy !== undefined) {
    args.push("--lifecycle-mode", options.lifecyclePolicy.mode);
    if (options.lifecyclePolicy.mode === "warm") {
      args.push(
        "--idle-timeout-ms",
        String(options.lifecyclePolicy.idleTimeoutMs),
      );
    }
  }
  if (options.diagnosticsDirectory !== undefined) {
    args.push("--diagnostics-directory", options.diagnosticsDirectory);
  }

  const command = options.runnerBinaryPath ?? runnerBinary;
  const environment = runnerEnvironment(options.ticket, options.identity.normalizedSessionId, options.environment);
  const withRestart = (handle: RunnerProcessHandle): RunnerProcessHandle => handle.restart === null ? handle : ({
    ...handle,
    // Remote owners publish this identity after dispatch; keep it live through the wrapper.
    get startedAt() { return handle.startedAt; },
    restart: (ticket) => {
      if (handle.isExitConfirmed?.() === false) {
        throw new Error("runner_process_termination_unconfirmed");
      }
      if (lifetimeDeadline !== undefined && lifetimeDeadline <= Date.now()) throw new Error("runner_process_lifetime_expired");
      return spawnRunner({ ...options, ticket, refreshBootstrapTicket: undefined,
        ...(lifetimeDeadline === undefined ? {} : { maxLifetimeMs: lifetimeDeadline - Date.now() }) });
    },
  });
  if (options.processLauncher !== undefined) {
    return withRestart(
      options.processLauncher({ command, args, cwd: packageRoot, environment,
        ...(options.isRunnerConnected ? { isRunnerConnected: options.isRunnerConnected } : {}),
        ...(options.refreshBootstrapTicket ? { refreshBootstrapTicket: options.refreshBootstrapTicket } : {}),
        nativeRunner: {
          identity: options.identity, ticket: options.ticket, connection, stateDirectory: options.stateDirectory,
          runnerVersion: options.runnerVersion, runnerDigest: options.runnerDigest,
          maxOutboxBytes: options.maxOutboxBytes, p0ReserveBytes: options.p0ReserveBytes,
          maxRuntimeMs, maxLifetimeMs: lifetimeDeadline === undefined ? options.maxLifetimeMs : maxRuntimeMs,
          reconnectGraceMs: options.reconnectGraceMs, lifecyclePolicy: options.lifecyclePolicy,
          acpxLaunchProfile: options.acpxLaunchProfile, opencodeLaunchProfile: options.opencodeLaunchProfile, cursorCloudLaunchProfile: options.cursorCloudLaunchProfile,
          diagnosticsDirectory: options.diagnosticsDirectory,
        },
      }),
    );
  }

  const detached = process.platform !== "win32";
  const diagnosticsDirectory = options.diagnosticsDirectory;
  let stdoutPath: string | null = null;
  let stderrPath: string | null = null;
  if (diagnosticsDirectory) {
    try {
      const metadata = lstatSync(diagnosticsDirectory);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw new Error(
          `Private state directory is not a real directory: ${diagnosticsDirectory}`,
        );
      }
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
      mkdirSync(diagnosticsDirectory, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== "win32") chmodSync(diagnosticsDirectory, 0o700);
    verifyPrivateDirectory(diagnosticsDirectory);
    stdoutPath = resolve(diagnosticsDirectory, "runnerd.stdout.log");
    stderrPath = resolve(diagnosticsDirectory, "runnerd.stderr.log");
    // runnerd owns every durable diagnostic write so it can redact and bound
    // the complete value before a byte reaches disk. Raw process output is
    // intentionally discarded below; these files are only the runner-owned
    // restart-survivable diagnostic channel.
    atomicPrivateWrite(stdoutPath, "");
    atomicPrivateWrite(stderrPath, "");
  }
  const child = spawn(command, args, {
    cwd: packageRoot,
    env: environment,
    detached,
    stdio: diagnosticsDirectory ? "ignore" : "pipe",
  });
  child.unref();
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-16_384);
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-16_384);
  });
  const boundedDiagnostic = (filePath: string | null): string => {
    if (!filePath) return "";
    try {
      return (readPrivateFile(filePath) ?? "").slice(-16_384);
    } catch {
      return "";
    }
  };
  const processCompletion = new Promise<RunnerProcessResult>(
    (resolveCompletion, rejectCompletion) => {
      child.once("error", rejectCompletion);
      child.once("exit", (code, signal) =>
        resolveCompletion({
          code,
          signal,
          stdout: stdout || boundedDiagnostic(stdoutPath),
          stderr: stderr || boundedDiagnostic(stderrPath),
        }),
      );
    },
  );
  return withRestart({
    child,
    completion: processCompletion,
    processGroupId: detached ? (child.pid ?? null) : null,
    startedAt: new Date().toISOString(),
  });
}

export async function waitForProcess(
  handle: RunnerProcessHandle,
  timeoutMs = 15_000,
): Promise<RunnerProcessResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      handle.completion,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          if (
            process.platform !== "win32" &&
            handle.processGroupId &&
            handle.processGroupId > 0
          ) {
            try {
              process.kill(-handle.processGroupId, "SIGKILL");
            } catch {
              handle.child.kill("SIGKILL");
            }
          } else {
            handle.child.kill("SIGKILL");
          }
          reject(new Error("Durable recovery runner timed out."));
        }, timeoutMs);
      }),
    ]);
    if (handle.isExitConfirmed?.() === false) {
      throw new Error("runner_process_termination_unconfirmed");
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
