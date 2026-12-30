import { checkpointProfileForRun } from "../tool-access/connections/content-cleaning.js";
import { RUN_CONTENT_DELETED_MARKER } from "../tool-access/connections/run-session-reset.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { getUnsafeSqlClient } from "../prepared-statements.js";
import {
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
} from "@paperclipai/db";
import { noteRunConfirmedNoQuestionInteractions } from "./native-question-bridge.js";
import {
  hasPendingNativeProviderPackAdmission,
  settlePendingNativeProviderPackAdmission,
} from "./native-provider-pack-admission.js";
import type {
  CompleteControlPlaneRunInput,
  ControlPlanePort,
  NativeRunEvent,
  NativeRunResult,
  OpenControlPlaneRunInput,
  PersistedNativeSession,
  PrpEvent,
  ReplayControlPlaneEventsInput,
} from "../../vendor/paperclip-runner/index.js";
import {
  nativeRunnerCheckpointError,
  validatePrpEvent,
} from "../../vendor/paperclip-runner/index.js";
import { appendHeartbeatRunEvent, appendHeartbeatRunEventBatch, type AppendHeartbeatRunEventInput,
  type AppendHeartbeatRunEventResult } from "../heartbeat-run-events.js";
import { publishLiveEvent } from "../live-events.js";
import { nativeSha256 } from "./canonical.js";
import { redactRunnerApiEvent, redactRunnerApiPayloads } from "./runner-api-log-redaction.js";
import { createNativeControllerRecovery, NATIVE_CONTROLLER_RECOVERY_MAX_BYTES, type NativeControllerCompatibility } from "./native-controller-recovery.js";
import { eligibleNativeTaskSessionPublication, publishNativeTaskSessionInTransaction, NATIVE_TASK_SESSION_PUBLICATION_KEY,
  type NativeTaskSessionPublicationContext, type NativeTaskSessionPublicationIssue } from "./native-task-session-publication.js";
import { trackRunIntake } from "../run-intake-stall-watch.js";
import { nativeRunnerCheckpointOwnerLock, validateNativeRunnerCheckpointOwner, inspectNativeRunnerUpgradeHeader, type NativeRunnerCheckpointOwner } from "./native-runner-checkpoint.js";
import { crashPoint } from "@paperclipai/shared/crash-points";
import { recordRunEventCommitted } from "../server-metrics.js";
import {
  extractRunPlatformDiagnosticsFromEvent,
  recordRunPlatformDiagnostics,
} from "../run-platform-diagnostics.js";
import {
  persistCompletedNativeRunResult,
  provesNoRunProviderWorkInDb,
  replayPersistedPrpEvents,
} from "./paperclip-control-plane-completion.js";
import { tryFastCheckpointNativeSession } from "./paperclip-control-plane-checkpoint-fast.js";
import {
  clearPrefetchedNativeRunnerWakeAttachmentSelections,
  prefetchNativeRunnerWakeAttachmentSelections,
} from "./native-runner-file-handoff.js";

export interface PaperclipControlPlaneBinding {
  companyId: string;
  issueId: string;
  runId: string;
  agentId: string;
  sessionId: string;
  completionContractId: string;
  completionContractSha256: string;
  sourceInstanceId: string;
  controlPlaneSourceInstanceId: string;
}

const IDENTITY_DELTA_RETRY_WINDOW = 1_024;
const IDENTITY_DELTA_RETRY_BYTES = 4 * 1024 * 1024;
/** Text deltas that follow the first one after another event wait at most this long for their batch. */
export const STREAMING_EVENT_BATCH_MS = 250;
/** A batch that reaches this many deltas commits at once. */
export const STREAMING_EVENT_BATCH_MAX = 100;

type AppendReceipt = { cursor: number; highestContiguousSourceSeq: number; disposition: "committed" | "duplicate" };
type PendingStreamingEvent = {
  event: PrpEvent;
  input: AppendHeartbeatRunEventInput;
  options?: { signal: AbortSignal };
  startedAtMs: number;
  startedClock: number;
  resolve: (receipt: AppendReceipt) => void;
  reject: (error: unknown) => void;
};

function isPrpEvent(value: NativeRunEvent | PrpEvent): value is PrpEvent {
  return "schema" in value && [
    "paperclip.prp.event.v1",
    "paperclip.prp.event.v2",
    "paperclip.prp.event.v3",
  ].includes(value.schema);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** Production implementation of the runner package's deliberately narrow persistence port. */
export class PaperclipControlPlanePort implements ControlPlanePort {
  readonly #db: Db;
  readonly #identityRedactor: ReturnType<typeof createAgentIdentityRedactor>;
  readonly #redactedDeltas = new Map<string, { event: PrpEvent; originalSha: string; bytes: number }>();
  #redactedDeltaBytes = 0;
  readonly #binding: PaperclipControlPlaneBinding;
  #sessionId: string | null = null;
  #verifiedPersistedBinding = false;
  #bindingVerificationPromise: Promise<void> | null = null;
  readonly #assertControllerActive?: () => void;
  readonly #assertRunAdmissionActive?: () => void;
  readonly #onResultCommitted?: () => Promise<void>;
  readonly #onEventPersistence?: (event: PrpEvent, startedAtMs: number, endedAtMs: number) => Promise<void>;
  readonly #onCommittedEvent?: (event: PrpEvent, cursor: number) => Promise<void>;
  readonly #onDuplicateEvent?: (event: PrpEvent, cursor: number) => Promise<void>;
  readonly #materializeInlineImages?: (text: string) => Promise<string>;
  readonly #nativeRecovery?: { compatibility: NativeControllerCompatibility; owner: NativeRunnerCheckpointOwner };
  readonly #taskSessionPublication?: NativeTaskSessionPublicationContext;
  readonly #taskSessionPublicationOwner?: NativeRunnerCheckpointOwner;
  readonly #deferredEventObservers = new Map<string, Promise<void>>();
  #deferredObserverFailure: { error: unknown } | null = null;
  #eventPersistenceTail: Promise<void> = Promise.resolve();
  #pendingEventPersistenceCount = 0;
  /**
   * Text deltas commit in batches. A caller may start the next append before
   * a delta's receipt settles; the receipt settles after its batch commits.
   */
  readonly pipelinesStreamingEvents = true;
  readonly pipelinedEventTypes: ReadonlySet<PrpEvent["eventType"]> = new Set([
    "item.delta",
    "tool.execution.progressed",
    "run.attached",
  ]);
  readonly #streamingBatchMs: number;
  #streamingBatch: PendingStreamingEvent[] = [];
  #streamingTimer: ReturnType<typeof setTimeout> | null = null;
  #streamingTail: Promise<void> = Promise.resolve();
  #streamingFlushQueued = false;
  /** Deltas queued or committing. Other operations wait only when some are; otherwise they start at once. */
  #streamingEventsPending = 0;
  /**
   * False until a delta with text is appended after the latest other event. Until
   * then each delta commits at once, so the first text of an item, and the
   * time to first token, never wait for the batch timer.
   */
  #streamedSinceBoundary = false;

  constructor(
    db: Db,
    binding: PaperclipControlPlaneBinding,
    options: {
      /** Runtime-only secret; never part of the persisted binding. */
      privateKeyPem?: string;
      secrets?: readonly string[];
      /** Synchronous revocation fence for a controller handing off on restart. */
      assertControllerActive?: () => void;
      /** Read-only admission may finish an existing startup solely for restart detachment. */
      assertRunAdmissionActive?: () => void;
      onResultCommitted?: () => Promise<void>;
      onEventPersistence?: (event: PrpEvent, startedAtMs: number, endedAtMs: number) => Promise<void>;
      onCommittedEvent?: (event: PrpEvent, cursor: number) => Promise<void>;
      onDuplicateEvent?: (event: PrpEvent, cursor: number) => Promise<void>;
      materializeInlineImages?: (text: string) => Promise<string>;
      nativeRecovery?: { compatibility: NativeControllerCompatibility; owner: NativeRunnerCheckpointOwner };
      taskSessionPublication?: NativeTaskSessionPublicationContext;
      taskSessionPublicationOwner?: NativeRunnerCheckpointOwner;
      /** How long a text delta that is not the first after another event may wait for its batch. */
      streamingBatchMs?: number;
    } = {},
  ) {
    this.#streamingBatchMs = options.streamingBatchMs ?? STREAMING_EVENT_BATCH_MS;
    this.#db = db;
    this.#assertControllerActive = options.assertControllerActive;
    this.#assertRunAdmissionActive = options.assertRunAdmissionActive ?? options.assertControllerActive;
    this.#identityRedactor = createAgentIdentityRedactor(options.privateKeyPem, options.secrets, { maskResumedSuffixes: true });
    this.#binding = structuredClone(binding);
    this.#onCommittedEvent = options.onCommittedEvent;
    this.#onEventPersistence = options.onEventPersistence;
    this.#onResultCommitted = options.onResultCommitted;
    this.#onDuplicateEvent = options.onDuplicateEvent;
    this.#materializeInlineImages = options.materializeInlineImages;
    this.#nativeRecovery = options.nativeRecovery;
    this.#taskSessionPublication = options.taskSessionPublication ? structuredClone(options.taskSessionPublication) : undefined;
    this.#taskSessionPublicationOwner = options.taskSessionPublicationOwner;
  }

  #assertActive(options?: { signal: AbortSignal }): void {
    this.#assertControllerActive?.();
    options?.signal.throwIfAborted();
  }

  async #waitWhilePending(
    hasPending: () => boolean,
    nextBatch: () => Promise<unknown>,
    abortMessage: string,
    options?: { signal?: AbortSignal; onStep?: () => void },
  ): Promise<void> {
    options?.onStep?.();
    if (!hasPending()) return;
    const signal = options?.signal;
    signal?.throwIfAborted();
    let removeAbort = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      if (!signal) return;
      const abort = () => reject(signal.reason ?? new Error(abortMessage));
      signal.addEventListener("abort", abort, { once: true });
      removeAbort = () => signal.removeEventListener("abort", abort);
      if (signal.aborted) abort();
    });
    void aborted.catch(() => {});
    try {
      while (hasPending()) {
        await Promise.race([nextBatch(), aborted]);
        options?.onStep?.();
      }
    } finally {
      removeAbort();
    }
    options?.onStep?.();
  }

  async #settleDeferredObservers(options?: { signal: AbortSignal }): Promise<void> {
    const assertActive = () => {
      this.#assertActive(options);
      if (this.#deferredObserverFailure) throw this.#deferredObserverFailure.error;
    };
    // Aborting a checkpoint revokes its writes, not already-owned accounting
    // or output observation. Each retained promise remains observed below.
    await this.#waitWhilePending(
      () => this.#deferredEventObservers.size > 0,
      () => Promise.all([...this.#deferredEventObservers.values()]),
      "native event observation aborted",
      { signal: options?.signal, onStep: assertActive },
    );
  }

  #matchesPersistedBinding(run: Pick<typeof heartbeatRuns.$inferSelect,
    "companyId" | "agentId" | "runtimeMode" | "nativeIssueId" | "nativeSessionId" |
    "runnerInstanceId" | "completionContractId" | "completionContractSha256">): boolean {
    return run.companyId === this.#binding.companyId
      && run.agentId === this.#binding.agentId
      && run.runtimeMode === "native"
      && run.nativeIssueId === this.#binding.issueId
      && run.nativeSessionId === this.#binding.sessionId
      && run.runnerInstanceId === this.#binding.sourceInstanceId
      && run.completionContractId === this.#binding.completionContractId
      && run.completionContractSha256 === this.#binding.completionContractSha256;
  }

  async openRun(input: OpenControlPlaneRunInput): Promise<void> {
    this.#assertRunAdmissionActive?.();
    const identity = input.identity;
    if (
      identity.companyId !== this.#binding.companyId
      || identity.issueId !== this.#binding.issueId
      || identity.runId !== this.#binding.runId
      || identity.agentId !== this.#binding.agentId
      || identity.sessionId !== this.#binding.sessionId
      || input.sourceInstanceId !== this.#binding.sourceInstanceId
    ) {
      throw new Error("native_open_run_binding_mismatch");
    }
    await this.#verifyPersistedBinding();
    this.#assertRunAdmissionActive?.();
    this.#sessionId = identity.sessionId;
  }

  async #verifyPersistedBinding(): Promise<void> {
    if (this.#verifiedPersistedBinding) return;
    if (!this.#bindingVerificationPromise) {
      const work = (async () => {
        const hasSqlClient = getUnsafeSqlClient(this.#db) !== null;
        if (hasSqlClient) {
          const row = await this.#db
            .select({
              run: heartbeatRuns,
              hasQuestionInteractions: sql<boolean>`exists (
                select 1 from ${issueThreadInteractions}
                where ${issueThreadInteractions.companyId} = ${heartbeatRuns.companyId}
                  and ${issueThreadInteractions.issueId} = ${heartbeatRuns.nativeIssueId}
                  and ${issueThreadInteractions.sourceRunId} = ${heartbeatRuns.id}
                  and ${issueThreadInteractions.kind} = 'ask_user_questions'
              )`,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, this.#binding.runId),
                eq(heartbeatRuns.companyId, this.#binding.companyId),
                eq(heartbeatRuns.agentId, this.#binding.agentId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (!row || !this.#matchesPersistedBinding(row.run)) {
            throw new Error("native_open_run_not_authorized");
          }
          if (!row.hasQuestionInteractions) {
            noteRunConfirmedNoQuestionInteractions(this.#binding.runId);
          }
        } else {
          const run = await this.#db
            .select()
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, this.#binding.runId),
                eq(heartbeatRuns.companyId, this.#binding.companyId),
                eq(heartbeatRuns.agentId, this.#binding.agentId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (!run || !this.#matchesPersistedBinding(run)) {
            throw new Error("native_open_run_not_authorized");
          }
        }
        this.#verifiedPersistedBinding = true;
      })().finally(() => {
        if (this.#bindingVerificationPromise === work) {
          this.#bindingVerificationPromise = null;
        }
      });
      this.#bindingVerificationPromise = work;
    }
    await this.#bindingVerificationPromise;
  }

  async prefetchRunAdmission(): Promise<void> {
    await this.#verifyPersistedBinding();
  }

  async prefetchWakeAttachments(): Promise<void> {
    await prefetchNativeRunnerWakeAttachmentSelections({
      db: this.#db,
      binding: this.#binding,
    });
  }

  clearPrefetchedWakeAttachments(): void {
    clearPrefetchedNativeRunnerWakeAttachmentSelections(this.#db, this.#binding);
  }

  async loadSessionCheckpoint(): Promise<PersistedNativeSession | null> {
    const run = await this.#db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, this.#binding.runId))
      .limit(1).then((rows) => rows[0] ?? null);
    if (
      !run
      || !this.#matchesPersistedBinding(run)
    ) throw new Error("native_session_checkpoint_binding_mismatch");
    this.#verifiedPersistedBinding = true;
    const candidate = record(run.runnerProfileJson).sessionCheckpoint;
    if (candidate === undefined || candidate === null) return null;
    const snapshot = record(candidate) as Partial<PersistedNativeSession>;
    const identity = record(snapshot.identity);
    if (
      typeof snapshot.sessionId !== "string"
      || identity.companyId !== this.#binding.companyId
      || identity.issueId !== this.#binding.issueId
      || identity.runId !== this.#binding.runId
      || identity.agentId !== this.#binding.agentId
      || identity.sessionId !== run.nativeSessionId
    ) throw new Error("native_session_checkpoint_invalid");
    return structuredClone(snapshot as PersistedNativeSession);
  }

  normalizeReplayPayload(payload: PrpEvent["payload"]): PrpEvent["payload"] {
    return redactRunnerApiPayloads(this.#identityRedactor.redact(payload));
  }

  async checkpointSession(
    snapshot: PersistedNativeSession,
    options?: { signal: AbortSignal; requireRunningWithoutPendingCancellation?: boolean },
  ): Promise<void> {
    this.#assertActive(options);
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    if (this.#deferredEventObservers.size > 0 || this.#deferredObserverFailure) await this.#settleDeferredObservers(options);
    if ((snapshot.semanticResult || snapshot.terminal) && hasPendingNativeProviderPackAdmission(this.#binding.runId)) {
      await settlePendingNativeProviderPackAdmission(this.#binding.runId);
    }
    snapshot = redactRunnerApiPayloads(this.#identityRedactor.redact(snapshot));
    const identity = snapshot.identity;
    if (
      identity.companyId !== this.#binding.companyId
      || identity.issueId !== this.#binding.issueId
      || identity.runId !== this.#binding.runId
      || identity.agentId !== this.#binding.agentId
      || this.#sessionId !== identity.sessionId
    ) throw new Error("native_session_checkpoint_binding_mismatch");
    const publication = this.#taskSessionPublication && eligibleNativeTaskSessionPublication(snapshot)
      ? this.#taskSessionPublication : null;
    if (publication && !this.#taskSessionPublicationOwner) throw new Error("native_task_session_publication_owner_required");
    if (
      !publication &&
      !snapshot.semanticResult &&
      (await tryFastCheckpointNativeSession({
        db: this.#db,
        binding: this.#binding,
        snapshot,
        nativeRecovery: this.#nativeRecovery,
        signal: options?.signal,
        assertActive: () => this.#assertActive(options),
      }))
    ) {
      return;
    }
    await this.#db.transaction(async (tx) => {
      const recovery = this.#nativeRecovery;
      const owner = recovery?.owner ?? (publication ? this.#taskSessionPublicationOwner : undefined);
      if (publication && recovery && nativeSha256(recovery.owner) !== nativeSha256(this.#taskSessionPublicationOwner)) {
        throw new Error("native_task_session_publication_owner_mismatch");
      }
      const ownerLock = owner ? nativeRunnerCheckpointOwnerLock(tx, owner) : null;
      // NO KEY UPDATE serializes reset/admission fields while remaining compatible
      // with completeRun's parent KEY SHARE. Keep coordinator → issue → run order.
      const publicationIssue = publication ? tx.$with("publication_issue").as(tx.select({
        id: issues.id, companyId: issues.companyId, executionRunId: issues.executionRunId,
        conversationAgentId: issues.conversationAgentId, conversationSessionGeneration: issues.conversationSessionGeneration,
      }).from(issues).where(and(eq(issues.id, this.#binding.issueId), eq(issues.companyId, this.#binding.companyId),
        ownerLock ? sql`exists (select 1 from ${ownerLock})` : undefined)).for("no key update")) : null;
      const checkCancellation = Boolean(publication || options?.requireRunningWithoutPendingCancellation);
      const lockedRun = tx.$with("snapshot_run").as(tx.select({
        id: heartbeatRuns.id, status: heartbeatRuns.status,
        contextSnapshot: (publication ? sql<Record<string, unknown>>`jsonb_build_object('conversationSessionGeneration', ${heartbeatRuns.contextSnapshot}->'conversationSessionGeneration')` : sql<null>`null`).as("publication_context"),
        resultJson: (checkCancellation ? sql<Record<string, unknown>>`jsonb_build_object('nativeCancellation', ${heartbeatRuns.resultJson}->'nativeCancellation',
          'cancellation', ${heartbeatRuns.resultJson}->'cancellation', 'startupCancellation', ${heartbeatRuns.resultJson}->'startupCancellation')` : sql<null>`null`).as("publication_cancellation"),
        contentDeletedAt: sql<string | null>`${heartbeatRuns.resultJson}->>${RUN_CONTENT_DELETED_MARKER}`.as("content_deleted_at"),
        startedAt: heartbeatRuns.startedAt, createdAt: heartbeatRuns.createdAt,
        companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
        runtimeMode: heartbeatRuns.runtimeMode, nativeIssueId: heartbeatRuns.nativeIssueId,
        nativeSessionId: heartbeatRuns.nativeSessionId, runnerInstanceId: heartbeatRuns.runnerInstanceId,
        completionContractId: heartbeatRuns.completionContractId,
        completionContractSha256: heartbeatRuns.completionContractSha256,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
      }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, this.#binding.runId), ownerLock
          ? sql`exists (select 1 from ${ownerLock})` : undefined,
          publicationIssue ? sql`exists (select 1 from ${publicationIssue})` : undefined)).for("update"));
      // Project the locking CTE's tuples, including any update committed while
      // the lock waited. A second scan of heartbeat_runs could see an old MVCC tuple.
      // The run CTE depends on the coordinator CTE: both locks precede the
      // outer clock sample, including when either lock waits.
      const selected = await tx.with(...(ownerLock ? [ownerLock] : []), ...(publicationIssue ? [publicationIssue] : []), lockedRun).select({ run: {
        id: lockedRun.id, status: lockedRun.status, contextSnapshot: lockedRun.contextSnapshot, resultJson: lockedRun.resultJson,
        contentDeletedAt: lockedRun.contentDeletedAt,
        startedAt: lockedRun.startedAt, createdAt: lockedRun.createdAt,
        companyId: lockedRun.companyId, agentId: lockedRun.agentId,
        runtimeMode: lockedRun.runtimeMode, nativeIssueId: lockedRun.nativeIssueId,
        nativeSessionId: lockedRun.nativeSessionId, runnerInstanceId: lockedRun.runnerInstanceId,
        completionContractId: lockedRun.completionContractId,
        completionContractSha256: lockedRun.completionContractSha256,
        runnerProfileJson: lockedRun.runnerProfileJson,
      }, now: sql<Date>`clock_timestamp()`, ...(ownerLock ? {
        leaseOwner: sql<string | null>`(select ${ownerLock.leaseOwner} from ${ownerLock})`,
        leaseExpiresAt: sql<Date | null>`(select ${ownerLock.leaseExpiresAt} from ${ownerLock})`.mapWith(nativeRunFinalizations.leaseExpiresAt),
        resultId: sql<string | null>`(select ${ownerLock.resultId} from ${ownerLock})`,
      } : {}), ...(recovery ? {
        checkpointHeader: sql<Record<string, unknown> | null>`(select material from ${nativeRunnerCheckpoints}
          where ${nativeRunnerCheckpoints.runId} = ${this.#binding.runId}
            and ${nativeRunnerCheckpoints.companyId} = ${this.#binding.companyId}
            and ${nativeRunnerCheckpoints.issueId} = ${this.#binding.issueId}
            and ${nativeRunnerCheckpoints.part} = 'header')`,
        } : {}), ...(publicationIssue ? { publicationIssue: sql<NativeTaskSessionPublicationIssue>`(select jsonb_build_object(
          'id', ${publicationIssue.id}, 'companyId', ${publicationIssue.companyId}, 'executionRunId', ${publicationIssue.executionRunId},
          'conversationAgentId', ${publicationIssue.conversationAgentId}, 'conversationSessionGeneration', ${publicationIssue.conversationSessionGeneration}) from ${publicationIssue})` } : {}),
      }).from(lockedRun).limit(1)
        .then((rows) => rows[0] ?? null);
      const run = selected?.run;
      this.#assertActive(options);
      if (owner && !selected) throw nativeRunnerCheckpointError("native_runner_checkpoint_owner_lost");
      if (!run || !this.#matchesPersistedBinding(run)) {
        throw new Error("native_session_checkpoint_binding_mismatch");
      }
      if (options?.requireRunningWithoutPendingCancellation) {
        const cancellation = record(record(run.resultJson).nativeCancellation);
        if (
          run.status !== "running" ||
          record(run.resultJson).startupCancellation != null ||
          record(run.resultJson).cancellation != null ||
          (cancellation.scope === "run" && ["pending", "acknowledged"].includes(String(cancellation.dispatchState)))
        ) {
          throw new Error("native_open_run_not_authorized");
        }
      }
      // The run row lock may have waited beyond our lease. Generation cannot
      // change while we hold the coordinator, but wall-clock expiry still can.
      if (owner && selected) await validateNativeRunnerCheckpointOwner(tx, owner,
        { leaseOwner: selected.leaseOwner ?? null, leaseExpiresAt: selected.leaseExpiresAt ?? null,
          resultId: selected.resultId ?? null, now: selected.now }, !snapshot.semanticResult);
      const header = recovery && selected?.checkpointHeader
        ? inspectNativeRunnerUpgradeHeader(this.#binding, selected.checkpointHeader) : null;
      if (header && (header.normalizedSessionId !== identity.sessionId || header.runnerInstanceId !== this.#binding.sourceInstanceId)) {
        throw new Error("native_session_checkpoint_prp_binding_mismatch");
      }
      const profile: Record<string, unknown> = {
          ...record(run.runnerProfileJson),
          sessionCheckpoint: structuredClone(snapshot) as unknown as Record<string, unknown>,
          ...(recovery ? { nativeControllerRecovery: createNativeControllerRecovery(snapshot, recovery.compatibility,
            header ? { runId: this.#binding.runId, runnerInstanceId: header.runnerInstanceId,
              normalizedSessionId: header.normalizedSessionId } : null) } : {}),
        };
      // Driver/live snapshots may already describe a terminal result before
      // completeRun accepts it. Persist that observation without a handled
      // receipt; the existing post-acceptance checkpoint publishes the pointer.
      if (publication && selected?.resultId) {
        const receipt = await publishNativeTaskSessionInTransaction(tx, { binding: this.#binding, context: publication,
          snapshot, run, issue: selected.publicationIssue ?? null, resultId: selected.resultId ?? null,
          recoveryReady: !recovery || header !== null });
        profile[NATIVE_TASK_SESSION_PUBLICATION_KEY] = receipt;
        if (Buffer.byteLength(JSON.stringify({ nativeControllerRecovery: profile.nativeControllerRecovery,
          [NATIVE_TASK_SESSION_PUBLICATION_KEY]: receipt })) > NATIVE_CONTROLLER_RECOVERY_MAX_BYTES) {
          throw new Error("native_task_session_publication_metadata_too_large");
        }
      }
      await tx.update(heartbeatRuns).set({
        runnerProfileJson: checkpointProfileForRun(run.contentDeletedAt, profile),
        sessionIdAfter: snapshot.providerSessionId ?? snapshot.sessionId,
        nativePhase: snapshot.semanticResult ? "workspace_finalizing" : "observed",
        nativePhaseUpdatedAt: new Date(),
        updatedAt: new Date(),
      }).where(eq(heartbeatRuns.id, this.#binding.runId));
      this.#assertActive(options);
    });
  }

  async appendEvent(value: NativeRunEvent | PrpEvent, options?: { signal: AbortSignal; deferPostCommitObservers?: true; streaming?: true }) {
    const eventType = (value as { eventType?: unknown }).eventType;
    return trackRunIntake(this.#binding.runId, "received", typeof eventType === "string" ? eventType : "unknown",
      () => this.#appendEvent(value, options));
  }

  async #appendEvent(value: NativeRunEvent | PrpEvent, options?: { signal: AbortSignal; deferPostCommitObservers?: true; streaming?: true }) {
    const persistenceStartedAt = Date.now(), persistenceClock = performance.now();
    this.#assertActive(options);
    if (!isPrpEvent(value)) throw new Error("native_legacy_event_not_supported");
    const validated = validatePrpEvent(value);
    if (!validated.ok) throw new Error(`native_event_schema_invalid:${validated.issues[0]?.message ?? "unknown"}`);
    let event = this.#identityRedactor.redact(validated.event);
    if (event.runId !== this.#binding.runId || (this.#sessionId && event.normalizedSessionId !== this.#sessionId)) {
      throw new Error("native_event_binding_mismatch");
    }
    const expectedSourceInstanceId = event.sourceKind === "control_plane"
      ? this.#binding.controlPlaneSourceInstanceId
      : this.#binding.sourceInstanceId;
    if (event.sourceInstanceId !== expectedSourceInstanceId) {
      throw new Error("native_event_source_binding_mismatch");
    }
    if (options?.deferPostCommitObservers && (
      !["turn.completed", "turn.interrupted", "turn.cancelled"].includes(event.eventType)
      || !event.turnId || event.payload.providerTerminalObserved === false
    )) throw new Error("native_deferred_observer_terminal_required");
    const terminalItem = /^item\.(completed|failed|cancelled)$/.test(event.eventType);
    const terminalTurn = /^(turn|session)\.(completed|failed|cancelled|interrupted|closed)$/.test(event.eventType);
    if ((event.eventType === "item.delta" || terminalItem || terminalTurn) && (this.#identityRedactor.values.length > 0 || this.#identityRedactor.secretValues.length > 0)) {
      const key = `${event.sourceInstanceId}:${event.sourceEventId}`;
      const cached = this.#redactedDeltas.get(key);
      const originalSha = nativeSha256(validated.event);
      if (cached) {
        if (cached.originalSha !== originalSha) throw new Error("native_event_source_payload_conflict");
        event = cached.event;
      } else {
        const stream = `${event.sourceInstanceId}:${event.turnId}:${event.itemId}`;
        event = { ...event, payload: event.eventType === "item.delta"
          ? this.#identityRedactor.delta(stream, validated.event.payload, event.itemId)
          : this.#identityRedactor.settleDeltas(
            terminalTurn ? (event.eventType.startsWith("session.") ? `${event.sourceInstanceId}:` : `${event.sourceInstanceId}:${event.turnId}:`) : stream,
            event.payload, terminalTurn,
          ),
        };
        // Retries must use the same redacted payload without consuming a delta twice.
        const bytes = Buffer.byteLength(JSON.stringify(event));
        this.#redactedDeltas.set(key, { event, originalSha, bytes });
        this.#redactedDeltaBytes += bytes;
        // Match the bounded runner transcript retry window; large tool output
        // also has a byte cap so long runs cannot retain another full transcript.
        while (this.#redactedDeltas.size > IDENTITY_DELTA_RETRY_WINDOW || this.#redactedDeltaBytes > IDENTITY_DELTA_RETRY_BYTES) {
          const oldest = this.#redactedDeltas.keys().next().value!;
          this.#redactedDeltaBytes -= this.#redactedDeltas.get(oldest)!.bytes;
          this.#redactedDeltas.delete(oldest);
        }
      }
    }
    event = redactRunnerApiEvent(event);
    const canonicalEvent = event;
    const observerKey = JSON.stringify([event.sourceInstanceId, event.sourceEventId]);
    const input: AppendHeartbeatRunEventInput = {
      companyId: this.#binding.companyId,
      runId: this.#binding.runId,
      agentId: this.#binding.agentId,
      eventType: event.eventType,
      stream: "system",
      level: event.eventType.includes("failed") ? "error" : "info",
      payload: { prpEvent: event as unknown as Record<string, unknown> },
      nativeSource: {
        sourceInstanceId: event.sourceInstanceId,
        sourceEventId: event.sourceEventId,
        sourceSeq: event.sourceSeq,
        protocolSchemaVersion: event.schemaVersion,
        canonicalPayload: canonicalEvent as unknown as Record<string, unknown>,
      },
      assertWritable: () => this.#assertActive(options),
    };
    if (this.pipelinedEventTypes.has(event.eventType) && !options?.deferPostCommitObservers) {
      return this.#appendStreamingEvent({ event, input, options, startedAtMs: persistenceStartedAt, startedClock: persistenceClock },
        options?.streaming === true);
    }
    const canCoalesceWithQueuedBatch =
      !options?.deferPostCommitObservers &&
      this.#streamingBatch.length > 0 &&
      !this.#streamingFlushQueued &&
      event.eventType === "turn.submitted" &&
      this.#streamingBatch.at(-1)!.event.sourceInstanceId === event.sourceInstanceId &&
      this.#streamingBatch.at(-1)!.event.sourceSeq + 1 === event.sourceSeq &&
      this.#streamingBatch.every((entry) => entry.event.sourceInstanceId === event.sourceInstanceId);
    if (canCoalesceWithQueuedBatch) {
      return this.#appendStreamingEvent(
        { event, input, options, startedAtMs: persistenceStartedAt, startedClock: persistenceClock },
        false,
      );
    }
    // Every other event commits after each delta appended before it.
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    this.#streamedSinceBoundary = false;
    this.#assertActive(options);
    const materialized = await this.#materializeEventInlineImages(event);
    if (materialized !== event) {
      event = materialized;
      input.payload = { prpEvent: event as unknown as Record<string, unknown> };
    }
    this.#assertActive(options);
    const pendingObservation = this.#deferredEventObservers.get(observerKey);
    const persisted = await appendHeartbeatRunEvent(this.#db, input);
    const committedAtMs = Date.now();
    this.#assertActive(options);
    const persistenceEndedAt = persistenceStartedAt + performance.now() - persistenceClock;
    let observation = pendingObservation ?? this.#deferredEventObservers.get(observerKey);
    if (!observation) observation = this.#observePersistedEvent(event, persisted, persistenceStartedAt, persistenceEndedAt, committedAtMs);
    if (options?.deferPostCommitObservers) {
      this.#deferredEventObservers.set(observerKey, observation);
      void observation.then(() => {
        if (this.#deferredEventObservers.get(observerKey) === observation) this.#deferredEventObservers.delete(observerKey);
      }, error => {
        this.#deferredObserverFailure ??= { error };
        if (this.#deferredEventObservers.get(observerKey) === observation) this.#deferredEventObservers.delete(observerKey);
      });
    } else {
      await observation;
    }
    return {
      cursor: persisted.row.seq,
      highestContiguousSourceSeq: persisted.highestContiguousSourceSeq,
      disposition: persisted.disposition,
    };
  }

  #enqueueEventPersistence(event: PrpEvent, startedAtMs: number, endedAtMs: number): void {
    const observer = this.#onEventPersistence;
    if (!observer) return;
    this.#pendingEventPersistenceCount += 1;
    const next = this.#eventPersistenceTail.then(async () => {
      try {
        await observer(event, startedAtMs, endedAtMs);
      } catch {
      } finally {
        this.#pendingEventPersistenceCount -= 1;
      }
    });
    this.#eventPersistenceTail = next;
    void next;
  }

  async flushEventPersistenceObservers(options?: { signal?: AbortSignal }): Promise<void> {
    await this.#waitWhilePending(
      () => this.#pendingEventPersistenceCount > 0,
      () => this.#eventPersistenceTail,
      "native event persistence observation aborted",
      { signal: options?.signal, onStep: () => options?.signal?.throwIfAborted() },
    );
  }

  async #observePersistedEvent(
    event: PrpEvent,
    persisted: AppendHeartbeatRunEventResult,
    persistenceStartedAt: number,
    persistenceEndedAt: number,
    committedAtMs: number,
  ): Promise<void> {
    this.#enqueueEventPersistence(event, persistenceStartedAt, persistenceEndedAt);
    if (persisted.disposition === "committed") {
      recordRunEventCommitted(event.emittedAt, committedAtMs);
      try {
        publishLiveEvent({
          companyId: this.#binding.companyId,
          type: "heartbeat.run.event",
          payload: {
            runId: this.#binding.runId,
            agentId: this.#binding.agentId,
            issueId: this.#binding.issueId,
            seq: persisted.row.seq,
            eventType: persisted.row.eventType,
            stream: persisted.row.stream,
            level: persisted.row.level,
            payload: persisted.row.payload,
          },
        });
      } catch {
      }
      await this.#onCommittedEvent?.(event, persisted.row.seq);
      const diagnosticCodes = extractRunPlatformDiagnosticsFromEvent(
        persisted.row.eventType,
        persisted.row.message,
        persisted.row.payload as Record<string, unknown> | null,
      );
      if (diagnosticCodes.length > 0) {
        void recordRunPlatformDiagnostics(this.#db, {
          companyId: this.#binding.companyId,
          runId: this.#binding.runId,
          agentId: this.#binding.agentId,
          codes: diagnosticCodes,
          runtimeMode: "native",
          occurredAt: persisted.row.createdAt,
        });
      }
    } else {
      // A recovered runner may replay the event whose durable side effects
      // parked the prior attempt. Do not repeat those effects, but let the
      // embedding runtime refresh observational state before appendEvent
      // returns to its synchronous governed-wait boundary.
      await this.#onDuplicateEvent?.(event, persisted.row.seq);
    }
  }

  /**
   * Queues a text delta for the next batch. A caller that waits for each
   * receipt (no `streaming`) commits at once. Deltas up to the first one with
   * text after any other event also commit at once.
   * Later streaming deltas wait at most the batch time, or until the batch is full.
   */
  #appendStreamingEvent(pending: Omit<PendingStreamingEvent, "resolve" | "reject">, streaming: boolean): Promise<AppendReceipt> {
    return new Promise<AppendReceipt>((resolve, reject) => {
      this.#streamingBatch.push({ ...pending, resolve, reject });
      this.#streamingEventsPending += 1;
      if (pending.event.eventType !== "item.delta") this.#streamedSinceBoundary = false;
      if (streaming && pending.event.eventType === "run.attached" && this.#streamingBatch.length < STREAMING_EVENT_BATCH_MAX) {
        queueMicrotask(() => {
          if (this.#streamingBatch.length > 0 && !this.#streamingFlushQueued) {
            void this.#flushStreamingEvents();
          }
        });
        return;
      }
      const flushNow = !streaming || !this.#streamedSinceBoundary || this.#streamingBatch.length >= STREAMING_EVENT_BATCH_MAX;
      if (typeof pending.event.payload.text === "string" && pending.event.payload.text.length > 0) {
        this.#streamedSinceBoundary = true;
      }
      if (flushNow) {
        void this.#flushStreamingEvents();
      } else {
        this.#streamingTimer ??= setTimeout(() => { void this.#flushStreamingEvents(); }, this.#streamingBatchMs);
      }
    });
  }

  flushStreamingEvents(): void {
    void this.#flushStreamingEvents();
  }

  /** Commits the queued deltas. Resolves after every earlier batch has settled, and never rejects. */
  #flushStreamingEvents(): Promise<void> {
    if (this.#streamingTimer !== null) clearTimeout(this.#streamingTimer);
    this.#streamingTimer = null;
    if (this.#streamingBatch.length > 0 && !this.#streamingFlushQueued) {
      this.#streamingFlushQueued = true;
      this.#streamingTail = this.#streamingTail.then(async () => {
        this.#streamingFlushQueued = false;
        const batch = this.#streamingBatch;
        this.#streamingBatch = [];
        try { await this.#commitStreamingEvents(batch); }
        finally { this.#streamingEventsPending -= batch.length; }
      });
    }
    return this.#streamingTail;
  }

  async #materializeEventInlineImages(event: PrpEvent): Promise<PrpEvent> {
    if (
      !this.#materializeInlineImages ||
      (event.eventType !== "item.delta" && event.eventType !== "item.completed") ||
      event.payload.kind !== "agentMessage" ||
      typeof event.payload.text !== "string" ||
      !event.payload.text.includes(".paperclip/inline-images/")
    ) {
      return event;
    }
    const rewrittenText = await this.#materializeInlineImages(event.payload.text);
    if (rewrittenText === event.payload.text) return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        text: rewrittenText,
      },
    };
  }

  /**
   * One transaction for the batch. Each committed row is then observed in
   * order; an observer failure rejects only that delta's receipt, and the
   * later rows are still observed.
   */
  async #commitStreamingEvents(batch: PendingStreamingEvent[]): Promise<void> {
    let receipts: AppendHeartbeatRunEventResult[];
    try {
      const assertWritable = () => { for (const pending of batch) this.#assertActive(pending.options); };
      assertWritable();
      for (const pending of batch) {
        const materialized = await this.#materializeEventInlineImages(pending.event);
        if (materialized !== pending.event) {
          pending.event = materialized;
          pending.input = {
            ...pending.input,
            payload: { prpEvent: materialized as unknown as Record<string, unknown> },
          };
        }
      }
      assertWritable();
      receipts = await appendHeartbeatRunEventBatch(this.#db, batch.map(pending => pending.input), assertWritable);
      assertWritable();
    } catch (error) {
      for (const pending of batch) pending.reject(error);
      return;
    }
    const committedAtMs = Date.now();
    for (const [index, pending] of batch.entries()) {
      const persisted = receipts[index]!;
      const endedAt = pending.startedAtMs + performance.now() - pending.startedClock;
      try {
        await this.#observePersistedEvent(pending.event, persisted, pending.startedAtMs, endedAt, committedAtMs);
      } catch (error) {
        pending.reject(error);
        continue;
      }
      pending.resolve({ cursor: persisted.row.seq, highestContiguousSourceSeq: persisted.highestContiguousSourceSeq,
        disposition: persisted.disposition });
    }
  }

  async replayEvents(input: ReplayControlPlaneEventsInput) {
    if (
      input.runId !== this.#binding.runId
      || ![this.#binding.sourceInstanceId, this.#binding.controlPlaneSourceInstanceId].includes(input.sourceInstanceId)
    ) {
      throw new Error("native_replay_binding_mismatch");
    }
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    return replayPersistedPrpEvents(this.#db, this.#binding, input);
  }

  /**
   * Proves from durable rows, across every runner instance, that this run has
   * no provider event, source-sequenced runner event, tool invocation, or
   * accepted result. Any such row, or a read failure, denies the proof.
   */
  async provesNoRunProviderWork(options: { signal: AbortSignal }): Promise<boolean> {
    options.signal.throwIfAborted();
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    return provesNoRunProviderWorkInDb(this.#db, this.#binding, options.signal);
  }

  async completeRun(value: NativeRunResult | CompleteControlPlaneRunInput, options?: { signal: AbortSignal }): Promise<void> {
    clearPrefetchedNativeRunnerWakeAttachmentSelections(this.#db, this.#binding);
    this.#assertActive(options);
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    if (this.#deferredEventObservers.size > 0 || this.#deferredObserverFailure) await this.#settleDeferredObservers(options);
    if (this.#pendingEventPersistenceCount > 0) await this.flushEventPersistenceObservers(options);
    if (hasPendingNativeProviderPackAdmission(this.#binding.runId)) {
      await settlePendingNativeProviderPackAdmission(this.#binding.runId);
    }
    value = redactRunnerApiPayloads(this.#identityRedactor.redact(value));
    const insertedResult = await persistCompletedNativeRunResult({
      db: this.#db,
      binding: this.#binding,
      value,
      nativeRecovery: this.#nativeRecovery,
      assertActive: () => this.#assertActive(options),
      matchesPersistedBinding: (run) => this.#matchesPersistedBinding(run),
    });
    if (insertedResult) crashPoint("native.result.after_accept_before_finalize");
    if (insertedResult) { try { await this.#onResultCommitted?.(); } catch {} }
  }
}
