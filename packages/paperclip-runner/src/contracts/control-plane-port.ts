import type {
  NativeRunEvent,
  NativeRunIdentity,
  NativeRunResult,
} from "./types.js";
import type {
  PrpEvent,
  PrpStructuredRunResult,
  PrpTerminalState,
} from "../protocol/replay-contract.js";
import type { PersistedNativeSession } from "./native-session-backend.js";

export interface OpenControlPlaneRunInput {
  identity: NativeRunIdentity;
  backendKind: "runner" | "remote" | "mock";
  sourceInstanceId?: string;
}

export interface AppendedEventReceipt {
  cursor: number;
  highestContiguousSourceSeq: number;
  disposition: "committed" | "duplicate";
}

export interface AppendControlPlaneEventOptions {
  /**
   * Cancellation is a durability boundary: an aborted append must settle
   * without committing before it rejects.
   */
  signal: AbortSignal;
  /**
   * For an authoritative governed-cancellation terminal only, a port may
   * return its committed receipt before postcommit observers finish. Such a
   * port owns that observer debt and must join it before checkpoint or result
   * acceptance. Ports that do not support deferral keep their usual behavior.
   */
  deferPostCommitObservers?: true;
  /**
   * For an event type in the port's `pipelinedEventTypes` (only `item.delta`
   * when the port does not name them), on a port with `pipelinesStreamingEvents`: the
   * caller does not wait for this receipt before its next append, so the port
   * may hold the delta briefly to commit it with later ones.
   */
  streaming?: true;
}

export interface CheckpointControlPlaneSessionOptions {
  /**
   * Cancellation is a durability boundary: once aborted, checkpoint work
   * must settle without committing a new snapshot.
   */
  signal: AbortSignal;
  /**
   * When overlapping the pre-turn checkpoint with `onSession` cancellation
   * authority verification on a live warm session, require the persisted run
   * row to be `running` with no pending/acknowledged cancellation markers.
   */
  requireRunningWithoutPendingCancellation?: boolean;
}

export interface ReplayControlPlaneEventsInput {
  runId: string;
  sourceInstanceId: string;
  afterSourceSeq: number;
  limit: number;
}

export interface ReplayedControlPlaneEvents {
  events: PrpEvent[];
  highestContiguousSourceSeq: number;
}

export interface FinalizeControlPlaneOperationOptions {
  /**
   * Finalization cancellation is a durability boundary. Once aborted, a
   * mutating operation must settle without committing new durable state.
   */
  signal: AbortSignal;
}

export interface CompleteControlPlaneRunInput {
  result: PrpStructuredRunResult;
  terminal: PrpTerminalState;
  turnId?: string | null;
  callerResultId?: string | null;
  callerDedupeKey?: string | null;
}

/**
 * The only control-plane surface the standalone runner may call.
 *
 * Production Paperclip implements this port in a later integration phase. The
 * runner package never imports the server, UI, or database that sits behind it.
 */
export interface ControlPlanePort {
  /**
   * True when the port commits `item.delta` events in batches. A caller may
   * then append a delta with `streaming` and start the next append before its
   * receipt settles. The port
   * commits every other event, checkpoint and result only after every delta
   * appended before it, and a delta's receipt settles only after its batch
   * commits.
   */
  readonly pipelinesStreamingEvents?: boolean;
  readonly pipelinedEventTypes?: ReadonlySet<PrpEvent["eventType"]>;
  /** Commits the queued streaming deltas now, without waiting for the batch timer. */
  flushStreamingEvents?(): void;
  /**
   * Optional read-only pre-verification of the persisted run binding that may
   * run in parallel with warm provider attachment before `openRun` is called.
   */
  prefetchRunAdmission?(): Promise<void>;
  /**
   * Optional single-operation pre-resolution of wake attachment selections
   * during warm provider attachment, before `prepareWakeAttachmentPrompt` runs.
   */
  prefetchWakeAttachments?(): Promise<void>;
  clearPrefetchedWakeAttachments?(): void;
  normalizeReplayPayload?(payload: PrpEvent["payload"]): PrpEvent["payload"];
  openRun(input: OpenControlPlaneRunInput): Promise<void>;
  loadSessionCheckpoint?(): Promise<PersistedNativeSession | null>;
  checkpointSession?(
    snapshot: PersistedNativeSession,
    options?: CheckpointControlPlaneSessionOptions,
  ): Promise<void>;
  appendEvent(
    event: NativeRunEvent | PrpEvent,
    options?: AppendControlPlaneEventOptions,
  ): Promise<AppendedEventReceipt>;
  replayEvents(
    input: ReplayControlPlaneEventsInput,
    options?: FinalizeControlPlaneOperationOptions,
  ): Promise<ReplayedControlPlaneEvents>;
  completeRun(
    result: NativeRunResult | CompleteControlPlaneRunInput,
    options?: FinalizeControlPlaneOperationOptions,
  ): Promise<void>;
  /**
   * Durable proof, across every runner instance, that this run has recorded no
   * provider event, tool invocation, or accepted result. True only when the
   * control plane can prove it; a port without this proof keeps every
   * recovery refusal unchanged.
   */
  provesNoRunProviderWork?(options: FinalizeControlPlaneOperationOptions): Promise<boolean>;
}
