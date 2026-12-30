import { notifyNativeResultCommit } from "../native-result-commit-notifications.js";
import { checkpointProfileForRun } from "../tool-access/connections/content-cleaning.js";
import { RUN_CONTENT_DELETED_MARKER } from "../tool-access/connections/run-session-reset.js";
import { applyNativeAcceptedOutcome, deriveNativeAcceptedOutcome, NATIVE_ACCEPTED_OUTCOME_KEY } from "./native-accepted-outcome.js";
import { readPersistedNativeFailureEvidence } from "./native-provider-failure-evidence.js";
import { notifyNativeWorkspaceFinalization } from "../native-workspace-finalization-notifications.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { and, asc, eq, gt, is, or, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { executeUnsafeSql, getUnsafeSqlClient } from "../prepared-statements.js";
import {
  heartbeatRunEvents,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  nativeRunnerCheckpoints,
  toolInvocations,
} from "@paperclipai/db";
import { noteRunConfirmedNoQuestionInteractions } from "./native-question-bridge.js";
import { settlePendingNativeProviderPackAdmission } from "./native-provider-pack-admission.js";
import type {
  CompleteControlPlaneRunInput,
  ControlPlanePort,
  NativeRunEvent,
  NativeRunResult,
  OpenControlPlaneRunInput,
  PersistedNativeSession,
  PrpEvent,
  PrpTerminalState,
  ReplayControlPlaneEventsInput,
} from "../../vendor/paperclip-runner/index.js";
import {
  nativeRunnerCheckpointError,
  normalizePrpResultSignals,
  validatePrpEvent,
  validatePrpStructuredRunResult,
} from "../../vendor/paperclip-runner/index.js";
import { appendHeartbeatRunEvent, appendHeartbeatRunEventBatch, type AppendHeartbeatRunEventInput,
  type AppendHeartbeatRunEventResult } from "../heartbeat-run-events.js";
import { publishLiveEvent } from "../live-events.js";
import { nativeSha256 } from "./canonical.js";
import { redactRunnerApiEvent, redactRunnerApiPayloads } from "./runner-api-log-redaction.js";
import { assertNoRetiredCaseHandoffResult } from "./native-session-resume.js";
import { createNativeControllerRecovery, NATIVE_CONTROLLER_RECOVERY_MAX_BYTES, type NativeControllerCompatibility } from "./native-controller-recovery.js";
import { eligibleNativeTaskSessionPublication, publishNativeTaskSessionInTransaction, NATIVE_TASK_SESSION_PUBLICATION_KEY,
  type NativeTaskSessionPublicationContext, type NativeTaskSessionPublicationIssue } from "./native-task-session-publication.js";
import { trackRunIntake } from "../run-intake-stall-watch.js";
import { lockNativeRunnerCheckpointOwner, nativeRunnerCheckpointOwnerLock, readLocalWrittenUpgradeHeader, validateNativeRunnerCheckpointOwner, inspectNativeRunnerUpgradeHeader, type NativeRunnerCheckpointOwner } from "./native-runner-checkpoint.js";
import { crashPoint } from "@paperclipai/shared/crash-points";
import { NATIVE_PROVIDER_DURABLE_EVENT_TYPES } from "./native-retired-backup-source.js";
import { recordRunEventCommitted } from "../server-metrics.js";
import {
  extractRunPlatformDiagnosticsFromEvent,
  recordRunPlatformDiagnostics,
} from "../run-platform-diagnostics.js";
import { applyDeferredFoundryMcpCompletion } from "./foundry-mcp-completion.js";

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

function isCompleteInput(value: NativeRunResult | CompleteControlPlaneRunInput): value is CompleteControlPlaneRunInput {
  return "result" in value && "terminal" in value;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function assertTerminal(value: unknown): asserts value is PrpTerminalState {
  const terminal = value as Partial<PrpTerminalState> | null;
  if (
    terminal?.schema !== "paperclip.prp.terminal.v1"
    || !["completed", "failed", "interrupted", "cancelled"].includes(String(terminal.turnTerminalState))
    || !["succeeded", "failed", "cancelled"].includes(String(terminal.runTerminalState))
    || !["done", "blocked", "needs_review", "yielded"].includes(String(terminal.reportedWorkDisposition))
  ) {
    throw new Error("native_terminal_schema_invalid");
  }
}

const FAST_PRE_RESULT_SESSION_CHECKPOINT_SQL = `
  with owner_lock as (
    select lease_owner, lease_expires_at, result_id
    from native_run_finalizations
    where $1::boolean
      and company_id = $2::uuid
      and issue_id = $3::uuid
      and run_id = $4::uuid
      and controller_boot_id = $5::text
      and controller_generation = $6::integer
    for no key update
  ), admitted_owner as (
    select 1
    where not $1::boolean
      or exists (
        select 1 from owner_lock
        where lease_owner = $7::text
          and lease_expires_at > clock_timestamp()
          and result_id is null
      )
  ), header_check as (
    select
      count(*)::int as header_count,
      count(*) filter (where (material ->> 'ciphertext') = $20::text)::int as verified_header_count
    from native_runner_checkpoints
    where $8::boolean
      and run_id = $4::uuid
      and company_id = $2::uuid
      and issue_id = $3::uuid
      and part = 'header'
  ), locked_run as (
    select
      r.id,
      r.runner_profile_json,
      (r.result_json ->> $9::text) as content_deleted_at
    from heartbeat_runs r
    cross join admitted_owner
    cross join header_check hc
    where r.id = $4::uuid
      and r.company_id = $2::uuid
      and r.agent_id = $10::uuid
      and r.runtime_mode = 'native'
      and r.native_issue_id = $3::uuid
      and r.native_session_id = $11::uuid
      and r.runner_instance_id = $12::uuid
      and r.completion_contract_id = $13::uuid
      and r.completion_contract_sha256 = $14::text
      and (
        not $8::boolean
        or hc.header_count = 0
        or ($15::boolean and hc.header_count = 1 and hc.verified_header_count = 1)
      )
    for update
  ), updated_run as (
    update heartbeat_runs r
    set
      runner_profile_json = case
        when lr.content_deleted_at is not null then jsonb_strip_nulls(
          (coalesce(lr.runner_profile_json, '{}'::jsonb) - 'sessionCheckpoint')
          || (case when hc.header_count > 0 then $17::jsonb else $16::jsonb end)
          - 'sessionCheckpoint'
        )
        else coalesce(lr.runner_profile_json, '{}'::jsonb) || (case when hc.header_count > 0 then $17::jsonb else $16::jsonb end)
      end,
      session_id_after = $18::text,
      native_phase = 'observed',
      native_phase_updated_at = $19::timestamptz,
      updated_at = $19::timestamptz
    from locked_run lr
    cross join header_check hc
    where r.id = lr.id
      and lr.content_deleted_at is null
    returning 1
  )
  select (select count(*)::int from updated_run) as updated`;

const FAST_CHECKPOINT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  async checkpointSession(snapshot: PersistedNativeSession, options?: { signal: AbortSignal }): Promise<void> {
    this.#assertActive(options);
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    if (this.#deferredEventObservers.size > 0 || this.#deferredObserverFailure) await this.#settleDeferredObservers(options);
    if (snapshot.semanticResult || snapshot.terminal) {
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
    if (!snapshot.semanticResult && !is(this.#db, PgTransaction)) {
      const unsafeClient = getUnsafeSqlClient(this.#db);
      const recovery = this.#nativeRecovery;
      const owner = recovery?.owner ?? (publication ? this.#taskSessionPublicationOwner : undefined);
      const ownerConsistent =
        !publication ||
        !recovery ||
        nativeSha256(recovery.owner) === nativeSha256(this.#taskSessionPublicationOwner);
      const validUuids =
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.companyId) &&
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.issueId) &&
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.runId) &&
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.agentId) &&
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.sessionId) &&
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.sourceInstanceId) &&
        FAST_CHECKPOINT_UUID_RE.test(this.#binding.completionContractId);
      if (unsafeClient && validUuids && ownerConsistent && (!owner || owner.leaseOwner !== null)) {
        const localHeader = recovery ? readLocalWrittenUpgradeHeader(this.#binding) : null;
        const localHeaderMatches =
          localHeader !== null &&
          localHeader.normalizedSessionId === identity.sessionId &&
          localHeader.runnerInstanceId === this.#binding.sourceInstanceId;
        const clonedSnapshot = structuredClone(snapshot) as unknown as Record<string, unknown>;
        const patchWithoutHeader = JSON.stringify({
          sessionCheckpoint: clonedSnapshot,
          ...(recovery
            ? { nativeControllerRecovery: createNativeControllerRecovery(snapshot, recovery.compatibility, null) }
            : {}),
        });
        const patchWithHeader = localHeaderMatches && recovery
          ? JSON.stringify({
              sessionCheckpoint: clonedSnapshot,
              nativeControllerRecovery: createNativeControllerRecovery(snapshot, recovery.compatibility, {
                runId: this.#binding.runId,
                runnerInstanceId: localHeader.runnerInstanceId,
                normalizedSessionId: localHeader.normalizedSessionId,
              }),
            })
          : patchWithoutHeader;
        const now = new Date();
        const [fast] = await executeUnsafeSql<{ updated: number }>(
          unsafeClient,
          FAST_PRE_RESULT_SESSION_CHECKPOINT_SQL,
          [
            Boolean(owner),
            this.#binding.companyId,
            this.#binding.issueId,
            this.#binding.runId,
            owner?.bootId ?? "",
            owner?.generation ?? 0,
            owner?.leaseOwner ?? "",
            Boolean(recovery),
            RUN_CONTENT_DELETED_MARKER,
            this.#binding.agentId,
            this.#binding.sessionId,
            this.#binding.sourceInstanceId,
            this.#binding.completionContractId,
            this.#binding.completionContractSha256,
            localHeaderMatches,
            patchWithoutHeader,
            patchWithHeader,
            snapshot.providerSessionId ?? snapshot.sessionId,
            now.toISOString(),
            localHeader?.headerCiphertext ?? "",
          ],
        );
        if (fast?.updated === 1) {
          this.#assertActive(options);
          return;
        }
      }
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
      const lockedRun = tx.$with("snapshot_run").as(tx.select({
        id: heartbeatRuns.id, status: heartbeatRuns.status,
        contextSnapshot: (publication ? sql<Record<string, unknown>>`jsonb_build_object('conversationSessionGeneration', ${heartbeatRuns.contextSnapshot}->'conversationSessionGeneration')` : sql<null>`null`).as("publication_context"),
        resultJson: (publication ? sql<Record<string, unknown>>`jsonb_build_object('nativeCancellation', ${heartbeatRuns.resultJson}->'nativeCancellation',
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
    const rows = await this.#db
      .select({ payload: heartbeatRunEvents.payload, sourceSeq: heartbeatRunEvents.sourceSeq })
      .from(heartbeatRunEvents)
      .where(and(
        eq(heartbeatRunEvents.runId, this.#binding.runId),
        eq(heartbeatRunEvents.sourceInstanceId, input.sourceInstanceId),
        gt(heartbeatRunEvents.sourceSeq, input.afterSourceSeq),
      ))
      .orderBy(asc(heartbeatRunEvents.sourceSeq))
      .limit(Math.max(1, Math.min(input.limit, 1_000)));
    const events = rows.flatMap((row) => {
      const candidate = row.payload?.prpEvent;
      const parsed = validatePrpEvent(candidate);
      return parsed.ok ? [parsed.event] : [];
    });
    let cursor = input.afterSourceSeq;
    for (const event of events) {
      if (event.sourceSeq === cursor + 1) cursor += 1;
      else if (event.sourceSeq > cursor + 1) break;
    }
    return { events, highestContiguousSourceSeq: cursor };
  }

  /**
   * Proves from durable rows, across every runner instance, that this run has
   * no provider event, source-sequenced runner event, tool invocation, or
   * accepted result. Any such row, or a read failure, denies the proof.
   */
  async provesNoRunProviderWork(options: { signal: AbortSignal }): Promise<boolean> {
    options.signal.throwIfAborted();
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    const { companyId, runId } = this.#binding;
    const providerEvents = sql.join([...NATIVE_PROVIDER_DURABLE_EVENT_TYPES].map(value => sql`${value}`), sql`, `);
    const result = await this.#db.execute(sql`select
      exists (select 1 from ${heartbeatRunEvents} event where event.company_id = ${companyId} and event.run_id = ${runId}
        and (event.source_event_id is not null or event.source_instance_id is not null
          or event.event_type in (${providerEvents})
          or event.event_type ~ '^(turn|item|tool|semantic_tool|run[.]result)[.]')) as "providerEvent",
      exists (select 1 from ${toolInvocations} invocation where invocation.company_id = ${companyId}
        and invocation.run_id = ${runId}) as "toolInvocation",
      exists (select 1 from ${nativeRunResults} result where result.company_id = ${companyId}
        and result.run_id = ${runId}) as "acceptedResult",
      exists (select 1 from ${nativeRunFinalizations} coordinator where coordinator.run_id = ${runId}
        and coordinator.result_id is not null) as "finalizedResult"`);
    options.signal.throwIfAborted();
    const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return false;
    return row.providerEvent === false && row.toolInvocation === false
      && row.acceptedResult === false && row.finalizedResult === false;
  }

  async completeRun(value: NativeRunResult | CompleteControlPlaneRunInput, options?: { signal: AbortSignal }): Promise<void> {
    this.#assertActive(options);
    if (this.#streamingEventsPending > 0) await this.#flushStreamingEvents();
    if (this.#deferredEventObservers.size > 0 || this.#deferredObserverFailure) await this.#settleDeferredObservers(options);
    if (this.#pendingEventPersistenceCount > 0) await this.flushEventPersistenceObservers(options);
    await settlePendingNativeProviderPackAdmission(this.#binding.runId);
    value = redactRunnerApiPayloads(this.#identityRedactor.redact(value));
    if (!isCompleteInput(value)) throw new Error("native_structured_result_required");
    // Capture compatibility diagnostics before canonical validation removes
    // legacy/non-actionable attention payloads. They are operator evidence,
    // not part of the authoritative semantic result.
    assertNoRetiredCaseHandoffResult(value.result);
    const normalizationDiagnostics = normalizePrpResultSignals(value.result);
    const validated = validatePrpStructuredRunResult(value.result);
    if (!validated.ok) throw new Error(`native_result_schema_invalid:${validated.issues[0]?.message ?? "unknown"}`);
    assertTerminal(value.terminal);
    if (validated.result.reportedWorkDisposition !== value.terminal.reportedWorkDisposition) {
      throw new Error("native_result_terminal_disposition_mismatch");
    }

    const insertedResult = await this.#db.transaction(async (tx) => {
      // Status commit and snapshot publication lock coordinator → issue → run.
      // A replay must follow that order too: holding the issue while waiting
      // for the coordinator deadlocks a status commit's issue UPDATE lock.
      const recovery = this.#nativeRecovery;
      const owner = recovery ? await lockNativeRunnerCheckpointOwner(tx, recovery.owner) : null;
      // Result insertion checks the task FK. Keep its parent lock before run.
      await tx.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.id, this.#binding.issueId), eq(issues.companyId, this.#binding.companyId)))
        .for("key share");
      const run = await tx.select().from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, this.#binding.runId)).for("update").limit(1)
        .then((rows) => rows[0] ?? null);
      this.#assertActive(options);
      if (!run || !this.#matchesPersistedBinding(run)) {
        throw new Error("native_result_binding_mismatch");
      }
      if (recovery && owner) {
        const [clock] = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
        await validateNativeRunnerCheckpointOwner(tx, recovery.owner, { ...owner, now: clock.now }, false);
      }

      const deferredCompletion = applyDeferredFoundryMcpCompletion(run.resultJson, {
        result: validated.result,
        terminal: value.terminal,
      });
      let committedResult = validated.result;
      let committedTerminal = value.terminal;
      if (deferredCompletion.changed) {
        const revalidated = validatePrpStructuredRunResult(deferredCompletion.result);
        if (!revalidated.ok) {
          throw new Error(`native_result_schema_invalid:${revalidated.issues[0]?.message ?? "unknown"}`);
        }
        assertTerminal(deferredCompletion.terminal);
        if (revalidated.result.reportedWorkDisposition !== deferredCompletion.terminal.reportedWorkDisposition) {
          throw new Error("native_result_terminal_disposition_mismatch");
        }
        committedResult = revalidated.result;
        committedTerminal = deferredCompletion.terminal;
      }
      const canonical = {
        binding: this.#binding,
        result: committedResult,
        terminal: committedTerminal,
        turnId: value.turnId ?? null,
      };
      const canonicalSha256 = nativeSha256(canonical);
      const serverFingerprint = nativeSha256({
        runId: this.#binding.runId,
        completionContractSha256: this.#binding.completionContractSha256,
        canonicalSha256,
      });

      const callerConditions = [eq(nativeRunResults.serverFingerprint, serverFingerprint)];
      if (value.callerResultId) callerConditions.push(eq(nativeRunResults.callerResultId, value.callerResultId));
      if (value.callerDedupeKey) callerConditions.push(eq(nativeRunResults.callerDedupeKey, value.callerDedupeKey));
      const existing = await tx.select().from(nativeRunResults)
        .where(and(eq(nativeRunResults.runId, this.#binding.runId), or(...callerConditions)))
        .limit(1).then((rows) => rows[0] ?? null);
      if (existing) {
        this.#assertActive(options);
        if (existing.canonicalSha256 !== canonicalSha256) throw new Error("structured_result_replay_conflict");
        return false;
      }
      if (owner?.resultId) throw new Error("structured_result_replay_conflict");
      const acceptedOutcome = committedTerminal.runTerminalState === "failed" && committedTerminal.reportedWorkDisposition === "done"
        ? deriveNativeAcceptedOutcome({ terminal: committedTerminal,
          ...await readPersistedNativeFailureEvidence(tx as unknown as Db, run, value.turnId ?? null, committedTerminal) })
        : null;
      const effectiveTerminal = applyNativeAcceptedOutcome(acceptedOutcome, committedTerminal);
      const resultJson = {
        result: committedResult,
        terminal: committedTerminal,
        ...(acceptedOutcome ? { [NATIVE_ACCEPTED_OUTCOME_KEY]: acceptedOutcome } : {}),
        normalizationDiagnostics: {
          ignoredAttentionRequests: normalizationDiagnostics.ignoredAttentionRequests,
        },
      } as unknown as Record<string, unknown>;
      await notifyNativeResultCommit(tx, this.#binding);
      await notifyNativeWorkspaceFinalization(tx, this.#binding);
      const inserted = await tx.insert(nativeRunResults).values({
        companyId: this.#binding.companyId,
        issueId: this.#binding.issueId,
        runId: this.#binding.runId,
        turnId: value.turnId ?? null,
        completionContractId: this.#binding.completionContractId,
        callerResultId: value.callerResultId ?? null,
        callerDedupeKey: value.callerDedupeKey ?? null,
        serverFingerprint,
        schemaStatus: "accepted",
        resultJson,
        canonicalSha256,
      }).returning().then((rows) => rows[0]);
      if (!inserted) throw new Error("native_result_not_persisted");
      await tx.insert(nativeRunFinalizations).values({
        runId: this.#binding.runId,
        companyId: this.#binding.companyId,
        issueId: this.#binding.issueId,
        phase: "workspace_finalizing",
        resultId: inserted.id,
      }).onConflictDoUpdate({
        target: nativeRunFinalizations.runId,
        set: {
          phase: "workspace_finalizing",
          resultId: inserted.id,
          recoveryState: null,
          recoveryRequestId: null,
          failureCode: null,
          failureDetail: null,
          nextAttemptAt: null,
          updatedAt: new Date(),
        },
      });
      await tx.update(heartbeatRuns).set({
        nativePhase: "workspace_finalizing",
        nativePhaseUpdatedAt: new Date(),
        resultJson: {
          ...record(run.resultJson),
          // Publish the accepted contract with its durable receipt. Recovery
          // may settle this run without the original adapter ever returning.
          nativeTerminal: committedTerminal,
          prpTurnTerminalState: effectiveTerminal.turnTerminalState,
          prpRunTerminalState: effectiveTerminal.runTerminalState,
          prpReportedWorkDisposition: committedTerminal.reportedWorkDisposition,
        },
        updatedAt: new Date(),
      }).where(eq(heartbeatRuns.id, this.#binding.runId));
      this.#assertActive(options);
      return true;
    });
    if (insertedResult) crashPoint("native.result.after_accept_before_finalize");
    if (insertedResult) { try { await this.#onResultCommitted?.(); } catch {} }
  }
}
