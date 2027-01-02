import { notifyActiveRunSilence } from "../live-run-recovery-notifications.js";
import { retryThroughStorageOutage, storageOutageWaitFor } from "../../storage/storage-unavailable.js";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import type { AdapterInvocationMeta, AdapterRuntimeEvent } from "../../adapters/index.js";
import { redactCurrentUserText, type CurrentUserRedactionOptions } from "../../log-redaction.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { touchHeartbeatRunRuntimeStatus } from "../heartbeat-run-runtime-status.js";
import { logger } from "../../middleware/logger.js";
import { publishLiveEvent } from "../live-events.js";
import type { FusedWarmExecutionStartInput } from "./runtime-selection-fast-commit.js";
import { isRunLogStoreType, type RunLogHandle, type RunLogStore } from "../run-log-store.js";
import { appendExcerpt, canonicalNativeRunLogVerificationForms, compactRunLogChunk, redactCanonicalNativeRunLogChunk } from "./run-log.js";
import { createNativeRunLogExporter, nativeRunLogPrefixCursor } from "../native-runtime/native-run-log-export.js";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import {
  isHeartbeatRunRuntimeStatusActive,
  publishHeartbeatRunRuntimeProgress,
  type createHeartbeatLifecycle,
} from "./run-lifecycle.js";

const MAX_LIVE_LOG_CHUNK_BYTES = 8 * 1024;
export const ACTIVE_RUN_OUTPUT_PROGRESS_FLUSH_INTERVAL_MS = 60 * 1000;
export const ACTIVE_RUN_LOG_RUNTIME_STATUS_REFRESH_INTERVAL_MS = 5 * 1000;

type Run = typeof heartbeatRuns.$inferSelect;
type CanonicalNativeLog = { kind: "canonical_native"; sourceCursor: number };

export interface HeartbeatRunOutputInput {
  run: Run;
  runId: string;
  issueId: string | null;
  runLogStore: Pick<RunLogStore, "begin" | "append" | "enqueue" | "flush"> & Partial<Pick<RunLogStore, "read" | "recordVerifiedSourcePrefix">>;
  identityRedactor: Pick<ReturnType<typeof createAgentIdentityRedactor>, "chunk" | "redact">;
  secretKeys: Set<string>;
  appendRunEvent: ReturnType<typeof createHeartbeatLifecycle>["appendRunEvent"];
  appendRunEventBatch?: ReturnType<typeof createHeartbeatLifecycle>["appendRunEventBatch"];
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
  assertWriterAuthority?: () => Promise<void>;
  runtimeLogSecretValues?: readonly string[];
  retainedOutputSecretValues?: () => Promise<readonly string[]>;
  deferNativeLogRecovery?: boolean;
  signal?: AbortSignal;
}

/**
 * True only when the persisted run row proves no earlier attempt began its log.
 * The first begin() records logStore/logRef before any output can be appended
 * or mirrored to object storage; output sequence and final size are recorded
 * after that. A row with none of them has no durable log prefix to restore.
 */
const HEARTBEAT_RUN_OUTPUT_PROGRESS_UPDATE_SQL = new PgDialect().sqlToQuery(
  sql`update ${heartbeatRuns} set "last_output_at" = ${sql.placeholder("lastOutputAt")}, "last_output_seq" = ${sql.placeholder("lastOutputSeq")}, "last_output_stream" = ${sql.placeholder("lastOutputStream")}, "last_output_bytes" = ${sql.placeholder("lastOutputBytes")}, "updated_at" = ${sql.placeholder("updatedAt")} where ${heartbeatRuns.id} = ${sql.placeholder("id")}`,
).sql;

export async function updateHeartbeatRunOutputProgress(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  input: {
    runId: string;
    lastOutputAt: Date;
    lastOutputSeq: number;
    lastOutputStream: "stdout" | "stderr";
    lastOutputBytes: number;
    updatedAt: Date;
  },
): Promise<void> {
  const raw = tx as unknown as {
    $client?: { unsafe?: (query: string, params?: unknown[]) => Promise<unknown> };
    session?: {
      client?: { unsafe?: (query: string, params?: unknown[]) => Promise<unknown> };
    };
  };
  const client = raw.$client ?? raw.session?.client;
  if (client && typeof client.unsafe === "function") {
    await client.unsafe(
      HEARTBEAT_RUN_OUTPUT_PROGRESS_UPDATE_SQL,
      [
        input.lastOutputAt.toISOString(),
        input.lastOutputSeq,
        input.lastOutputStream,
        input.lastOutputBytes,
        input.updatedAt.toISOString(),
        input.runId,
      ],
    );
    return;
  }
  await tx
    .update(heartbeatRuns)
    .set({
      lastOutputAt: input.lastOutputAt,
      lastOutputSeq: input.lastOutputSeq,
      lastOutputStream: input.lastOutputStream,
      lastOutputBytes: input.lastOutputBytes,
      updatedAt: input.updatedAt,
    })
    .where(eq(heartbeatRuns.id, input.runId));
}

export function isNewRunLog(
  run: Pick<Run, "logStore" | "logRef" | "logBytes" | "lastOutputSeq">,
): boolean {
  return (
    run.logStore == null &&
    run.logRef == null &&
    run.logBytes == null &&
    Number(run.lastOutputSeq ?? 0) === 0
  );
}

export async function startInvokableHeartbeatExecution(
  db: Db,
  input: {
    run: Run;
    agent: typeof agents.$inferSelect;
    startedAt: Date;
    sessionIdBefore: string | null;
    context: Record<string, unknown>;
    nonInvokableStatuses: ReadonlySet<string>;
    runOutput: Pick<ReturnType<typeof createHeartbeatRunOutput>, "prepareLogHandle" | "handle">;
    alreadyPreparedLogPatch?: {
      logStore: RunLogHandle["store"];
      logRef: string;
      storeIsS3: boolean;
    } | null;
    finalizeLogHandleOnAbort: (handle: RunLogHandle) => Promise<void>;
    timeExecutionStart: <T>(work: () => Promise<T>) => Promise<T>;
  },
): Promise<{
  run: Run;
  runningAgent: typeof agents.$inferSelect | null;
  handlePersistedOnRun: boolean;
}> {
  const { run, agent, startedAt, sessionIdBefore, context, nonInvokableStatuses, runOutput } = input;
  const previousLogStore = run.logStore ?? null;
  const previousLogRef = run.logRef ?? null;
  const previousLogBytes = run.logBytes ?? null;
  const previousLogSha256 = run.logSha256 ?? null;
  const canPrepersistRunnerLog =
    agent.adapterType === "paperclip_runner" &&
    isNewRunLog(run) &&
    !nonInvokableStatuses.has(agent.status) &&
    agent.lifecycleState === "ready" &&
    typeof runOutput.prepareLogHandle === "function";
  const preparedLogPatch =
    input.alreadyPreparedLogPatch !== undefined
      ? input.alreadyPreparedLogPatch
      : canPrepersistRunnerLog
        ? await runOutput.prepareLogHandle(run)
        : null;
  const agentInvokableGuardSql = preparedLogPatch
    ? sql`EXISTS (
        SELECT 1 FROM ${agents} a_gate
        WHERE a_gate.id = ${agent.id}::uuid
          AND a_gate.lifecycle_state = 'ready'
          AND a_gate.status NOT IN ('paused', 'terminated', 'pending_approval')
      )`
    : null;
  const [runStartResult, agentStartResult] = await input.timeExecutionStart(() =>
    Promise.allSettled([
      db
        .update(heartbeatRuns)
        .set({
          startedAt,
          sessionIdBefore,
          contextSnapshot: context,
          ...(preparedLogPatch && agentInvokableGuardSql
            ? {
                logStore: sql`CASE WHEN ${agentInvokableGuardSql} THEN ${preparedLogPatch.logStore} ELSE ${heartbeatRuns.logStore} END`,
                logRef: sql`CASE WHEN ${agentInvokableGuardSql} THEN ${preparedLogPatch.logRef} ELSE ${heartbeatRuns.logRef} END`,
                ...(preparedLogPatch.storeIsS3
                  ? {
                      logBytes: sql`CASE WHEN ${agentInvokableGuardSql} THEN NULL ELSE ${heartbeatRuns.logBytes} END`,
                      logSha256: sql`CASE WHEN ${agentInvokableGuardSql} THEN NULL ELSE ${heartbeatRuns.logSha256} END`,
                    }
                  : {}),
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, run.id))
        .returning()
        .then((rows) => rows[0] ?? null),
      db
        .update(agents)
        .set({ status: "running", updatedAt: new Date() })
        .where(
          and(
            eq(agents.id, agent.id),
            notInArray(agents.status, [...nonInvokableStatuses]),
            eq(agents.lifecycleState, "ready"),
          ),
        )
        .returning()
        .then((rows) => rows[0] ?? null),
    ]),
  );
  if (runStartResult.status === "rejected") throw runStartResult.reason;
  if (agentStartResult.status === "rejected") throw agentStartResult.reason;
  let nextRun = runStartResult.value ?? run;
  const runningAgent = agentStartResult.value;
  if (!runningAgent) {
    if (preparedLogPatch && runOutput.handle) {
      await input.finalizeLogHandleOnAbort(runOutput.handle).catch(() => {});
    }
    const logFieldsDiverged =
      (nextRun.logStore ?? null) !== previousLogStore ||
      (nextRun.logRef ?? null) !== previousLogRef ||
      (nextRun.logBytes ?? null) !== previousLogBytes ||
      (nextRun.logSha256 ?? null) !== previousLogSha256;
    if (preparedLogPatch && logFieldsDiverged) {
      const [restored] = await db
        .update(heartbeatRuns)
        .set({
          logStore: previousLogStore,
          logRef: previousLogRef,
          logBytes: previousLogBytes,
          logSha256: previousLogSha256,
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, run.id))
        .returning();
      if (restored) nextRun = restored;
    }
    return { run: nextRun, runningAgent: null, handlePersistedOnRun: false };
  }
  return {
    run: nextRun,
    runningAgent,
    handlePersistedOnRun: Boolean(preparedLogPatch && nextRun.logRef === preparedLogPatch.logRef),
  };
}

export async function cancelAbortedUninvokableHeartbeatExecution(input: {
  run: Run;
  agent: typeof agents.$inferSelect;
  settleBackgroundReads: () => Promise<void>;
  setRunStatus: (
    runId: string,
    status: "cancelled",
    patch: {
      finishedAt: Date;
      error: string;
      errorCode: string;
      resultJson?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
  mergeStopMetadata: (
    agent: typeof agents.$inferSelect,
    status: "cancelled",
    details: {
      resultJson: Record<string, unknown>;
      errorCode: string;
      errorMessage: string;
    },
  ) => Record<string, unknown>;
  setWakeupStatus: (
    wakeupRequestId: string | null,
    status: "cancelled",
    patch: { finishedAt: Date; error: string },
  ) => Promise<unknown>;
  releaseIssueExecutionAndPromote: (run: Run) => Promise<unknown>;
}): Promise<void> {
  const { run, agent } = input;
  await input.settleBackgroundReads();
  logger.warn(
    { agentId: agent.id, runId: run.id, previousStatus: agent.status },
    "execution-start aborted: agent not invokable",
  );
  const abortReason = "Cancelled: agent not invokable at execution-start";
  const currentResultJson =
    run.resultJson && typeof run.resultJson === "object" && !Array.isArray(run.resultJson)
      ? (run.resultJson as Record<string, unknown>)
      : {};
  await input.setRunStatus(run.id, "cancelled", {
    finishedAt: new Date(),
    error: abortReason,
    errorCode: "agent_not_invokable",
    resultJson: input.mergeStopMetadata(agent, "cancelled", {
      resultJson: currentResultJson,
      errorCode: "agent_not_invokable",
      errorMessage: abortReason,
    }),
  });
  await input.setWakeupStatus(run.wakeupRequestId, "cancelled", {
    finishedAt: new Date(),
    error: abortReason,
  });
  await input.releaseIssueExecutionAndPromote(run);
}

export function buildFusedWarmDeferredExecutionStart(
  db: Db,
  input: {
    getRun: () => Run;
    setRun: (next: Run) => void;
    agent: typeof agents.$inferSelect;
    startedAt: Date;
    sessionIdBefore: string | null;
    getContextSnapshot: () => Record<string, unknown>;
    fusedPreparedLogPatch: {
      logStore: RunLogHandle["store"];
      logRef: string;
      storeIsS3: boolean;
    };
    nonInvokableStatuses: ReadonlySet<string>;
    runOutput: ReturnType<typeof createHeartbeatRunOutput>;
    finalizeLogHandleOnAbort: (handle: RunLogHandle) => Promise<void>;
    timeExecutionStart: <T>(work: () => Promise<T>) => Promise<T>;
    timeRunOutput: <T>(work: () => Promise<T>) => Promise<T>;
    ensureWorkspaceValidatedOnce: () => Promise<void>;
    appendRunStartedEvent: (run: Run) => Promise<void>;
    publishPersistedRunStartedEvent: (
      run: Run,
      startedEventSeq: number,
      committedAt: Date,
    ) => Promise<void>;
    setSettledOutput: (
      output: Awaited<ReturnType<ReturnType<typeof createHeartbeatRunOutput>["begin"]>>,
    ) => void;
    abortOnNotInvokable: (abortedRun: Run) => Promise<void>;
  },
): {
  fusedInput: FusedWarmExecutionStartInput;
  timeExecutionStart: <T>(work: () => Promise<T>) => Promise<T>;
  onFusedCommit: (info: {
    startedEventSeq: number;
    committedAt: Date;
    persistedContextSnapshot: Record<string, unknown>;
  }) => Promise<void>;
  ensureFallbackStarted: () => Promise<boolean>;
} {
  const {
    agent,
    startedAt,
    sessionIdBefore,
    getContextSnapshot,
    fusedPreparedLogPatch,
    nonInvokableStatuses,
    runOutput,
  } = input;

  return {
    fusedInput: {
      startedAt,
      sessionIdBefore,
      getContextSnapshot,
      logStore: fusedPreparedLogPatch.logStore,
      logRef: fusedPreparedLogPatch.logRef,
      storeIsS3: fusedPreparedLogPatch.storeIsS3,
    },
    timeExecutionStart: input.timeExecutionStart,
    onFusedCommit: async ({
      startedEventSeq,
      committedAt,
      persistedContextSnapshot,
    }) => {
      const nextRun: Run = {
        ...input.getRun(),
        startedAt,
        sessionIdBefore,
        contextSnapshot: persistedContextSnapshot,
        logStore: fusedPreparedLogPatch.logStore,
        logRef: fusedPreparedLogPatch.logRef,
        ...(fusedPreparedLogPatch.storeIsS3
          ? { logBytes: null, logSha256: null }
          : {}),
        nextEventSeq: startedEventSeq + 1,
        updatedAt: committedAt,
      };
      input.setRun(nextRun);
      publishLiveEvent({
        companyId: agent.companyId,
        type: "agent.status",
        payload: {
          agentId: agent.id,
          status: "running",
          outcome: "running",
        },
      });
      await input.publishPersistedRunStartedEvent(
        nextRun,
        startedEventSeq,
        committedAt,
      );
      const output = await input.timeRunOutput(() =>
        runOutput.begin(nextRun, { handlePersistedOnRun: true }),
      );
      input.setSettledOutput(output);
    },
    ensureFallbackStarted: async () => {
      const fallbackStart = await startInvokableHeartbeatExecution(db, {
        run: input.getRun(),
        agent,
        startedAt,
        sessionIdBefore,
        context: getContextSnapshot(),
        nonInvokableStatuses,
        runOutput,
        alreadyPreparedLogPatch: fusedPreparedLogPatch,
        finalizeLogHandleOnAbort: input.finalizeLogHandleOnAbort,
        timeExecutionStart: input.timeExecutionStart,
      });
      input.setRun(fallbackStart.run);
      if (!fallbackStart.runningAgent) {
        await input.abortOnNotInvokable(fallbackStart.run);
        return false;
      }
      publishLiveEvent({
        companyId: fallbackStart.runningAgent.companyId,
        type: "agent.status",
        payload: {
          agentId: fallbackStart.runningAgent.id,
          status: fallbackStart.runningAgent.status,
          outcome: "running",
        },
      });
      const [, output] = await Promise.all([
        input.timeExecutionStart(() =>
          input.appendRunStartedEvent(fallbackStart.run),
        ),
        input.timeRunOutput(() =>
          runOutput.begin(
            fallbackStart.run,
            fallbackStart.handlePersistedOnRun
              ? { handlePersistedOnRun: true }
              : undefined,
          ),
        ),
        input.ensureWorkspaceValidatedOnce(),
      ]);
      input.setSettledOutput(output);
      return true;
    },
  };
}

/** One recorder per execution attempt; the log store itself stays service-scoped. */
export function createHeartbeatRunOutput(db: Db, input: HeartbeatRunOutputInput) {
  const {
    run,
    runId,
    issueId,
    runLogStore,
    identityRedactor,
    secretKeys,
    appendRunEvent,
    appendRunEventBatch,
    getCurrentUserRedactionOptions,
  } = input;
  let handle: RunLogHandle | null = null;
  let stdoutExcerpt = "";
  let stderrExcerpt = "";
  let outputSeq = Number(run.lastOutputSeq ?? 0);
  let lastOutputFlushAt: Date | null = run.lastOutputAt ?? null;
  let lastLogRuntimeStatusTouchMs = 0;
  const outputProgressState: {
    pending: {
      at: Date;
      seq: number;
      stream: "stdout" | "stderr";
      bytes: number;
    } | null;
  } = { pending: null };
  let persistedLogBytes = Number(run.logBytes ?? 0);
  let progressWrite: Promise<void> | null = null;
  let recordingFailureReported = false;
  let deferredLogRecovery: Promise<void> | null = null;
  const flushOutputProgress = async (opts?: { force?: boolean }) => {
    if (progressWrite) {
      await progressWrite;
      if (opts?.force) return flushOutputProgress(opts);
      return;
    }
    const pendingOutputProgress = outputProgressState.pending;
    if (!pendingOutputProgress) return;
    const shouldFlush =
      opts?.force === true ||
      !lastOutputFlushAt ||
      pendingOutputProgress.at.getTime() - lastOutputFlushAt.getTime() >=
        ACTIVE_RUN_OUTPUT_PROGRESS_FLUSH_INTERVAL_MS;
    if (!shouldFlush) return;
    progressWrite = db.transaction(async tx => {
      await notifyActiveRunSilence(tx, { companyId: run.companyId, runId: run.id });
      await updateHeartbeatRunOutputProgress(tx, {
        runId: run.id,
        lastOutputAt: pendingOutputProgress.at,
        lastOutputSeq: pendingOutputProgress.seq,
        lastOutputStream: pendingOutputProgress.stream,
        lastOutputBytes: pendingOutputProgress.bytes,
        updatedAt: new Date(),
      });
    })
      .then(() => {
        lastOutputFlushAt = pendingOutputProgress.at;
        if (outputProgressState.pending === pendingOutputProgress)
          outputProgressState.pending = null;
      })
      .finally(() => {
        progressWrite = null;
      });
    await progressWrite;
  };
  let preparedHandleForRun: RunLogHandle | null = null;
  async function prepareLogHandle(currentRun: Run): Promise<{
    logStore: RunLogHandle["store"];
    logRef: string;
    storeIsS3: boolean;
  }> {
    if (currentRun.logStore != null && !isRunLogStoreType(currentRun.logStore)) {
      throw new Error("Run log backend is not supported");
    }
    const previousStore = currentRun.logStore ?? undefined;
    const startedHandle = await storageOutageWaitFor("starting the run log", () =>
      retryThroughStorageOutage(
        () =>
          runLogStore.begin({
            companyId: currentRun.companyId,
            agentId: currentRun.agentId,
            runId,
            newRun: isNewRunLog(currentRun),
            assertWriterAuthority: input.assertWriterAuthority,
            previousStore,
            signal: input.signal,
          }),
        input.signal,
      ),
    );
    handle = startedHandle;
    preparedHandleForRun = startedHandle;
    outputSeq = startedHandle.initialSequence ?? outputSeq;
    persistedLogBytes = startedHandle.initialBytes ?? persistedLogBytes;
    return {
      logStore: startedHandle.store,
      logRef: startedHandle.logRef,
      storeIsS3: startedHandle.store === "s3_segments",
    };
  }
  // Bind handlers to the run row persisted at execution start. Progress writes
  // above use only the immutable run ID from the initial row.
  async function begin(currentRun: Run, beginOptions?: { handlePersistedOnRun?: boolean }) {
    const run = currentRun;
    if (run.logStore != null && !isRunLogStoreType(run.logStore))
      throw new Error("Run log backend is not supported");
    const previousStore = run.logStore ?? undefined;
    const preinitialized = preparedHandleForRun;
    preparedHandleForRun = null;
    // Overlap current-user redaction lookup with log-store begin and run-row persistence,
    // settling both before propagating any error so cleanup never races an in-flight write.
    const [logInitResult, redactionResult] = await Promise.allSettled([
      (async () => {
        const startedHandle =
          preinitialized ??
          (await storageOutageWaitFor("starting the run log", () => retryThroughStorageOutage(() => runLogStore.begin({
            companyId: run.companyId,
            agentId: run.agentId,
            runId,
            newRun: isNewRunLog(run),
            assertWriterAuthority: input.assertWriterAuthority,
            previousStore,
            signal: input.signal,
          }), input.signal)));
        // Record handle immediately so failRun() can finalize/close the writer even if
        // the subsequent heartbeat_runs update fails.
        handle = startedHandle;
        outputSeq = startedHandle.initialSequence ?? outputSeq;
        persistedLogBytes = startedHandle.initialBytes ?? persistedLogBytes;
        if (!beginOptions?.handlePersistedOnRun || !preinitialized) {
          await db
            .update(heartbeatRuns)
            .set({
              logStore: startedHandle.store,
              logRef: startedHandle.logRef,
              ...(startedHandle.store === "s3_segments" ? { logBytes: null, logSha256: null } : {}),
              updatedAt: new Date(),
            })
            .where(eq(heartbeatRuns.id, runId));
        }
        return startedHandle;
      })(),
      getCurrentUserRedactionOptions(),
    ]);
    if (logInitResult.status === "rejected") throw logInitResult.reason;
    handle = logInitResult.value;
    if (redactionResult.status === "rejected") throw redactionResult.reason;
    const currentUserRedactionOptions = redactionResult.value;
    const reportRecordingFailure = async () => {
      if (recordingFailureReported) return;
      recordingFailureReported = true;
      await appendRunEvent(currentRun, {
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: "Run log persistence is incomplete",
        payload: { reason: "object_log_persistence_failed" },
      }).catch(() => undefined);
    };
    let redactRetainedOutputSecrets: (<T>(value: T) => T) | undefined;
    const appendIdentityRedactedLog = async (
      stream: "stdout" | "stderr",
      chunk: string,
      waitForCommit = true,
      source?: CanonicalNativeLog,
      sourceChars?: number,
    ) => {
      const sourceCursor = source?.sourceCursor;
      const sanitizedChunk = source?.kind === "canonical_native"
        ? redactCanonicalNativeRunLogChunk(chunk, {
            redactIdentity: (value) => identityRedactor.redact(
              redactRetainedOutputSecrets ? redactRetainedOutputSecrets(value) : value),
            currentUser: currentUserRedactionOptions,
          })
        : compactRunLogChunk(redactCurrentUserText(chunk, currentUserRedactionOptions), undefined, {
            sourceChars: sourceChars ?? chunk.length,
          });
      if (stream === "stdout") stdoutExcerpt = appendExcerpt(stdoutExcerpt, sanitizedChunk);
      if (stream === "stderr") stderrExcerpt = appendExcerpt(stderrExcerpt, sanitizedChunk);
      const ts = new Date().toISOString();

      outputSeq += 1;
      const chunkSeq = outputSeq;
      let committed: Promise<number> = Promise.resolve(0);
      if (handle) {
        let nativeLooking = chunk.includes('"paperclip.prp.event"');
        try { nativeLooking ||= JSON.parse(chunk)?.type === "paperclip.prp.event"; } catch { /* Diagnostics need not be JSON. */ }
        const event = {
          stream,
          chunk: sanitizedChunk,
          ts,
          seq: chunkSeq,
          sourceCursor,
          preservesSourceCoverage: source?.kind === "canonical_native" || !nativeLooking,
        };
        committed = runLogStore.enqueue
          ? (await runLogStore.enqueue(handle, event)).committed
          : runLogStore.append(handle, event);
      }
      const recorded = committed.then(async (appendedBytes) => {
        persistedLogBytes += appendedBytes;
        outputProgressState.pending = {
          at: new Date(ts),
          seq: chunkSeq,
          stream,
          bytes: persistedLogBytes,
        };
        await flushOutputProgress();

        // Streamed CLI output is real run activity: keep the in-memory
        // runtime status ("Working... / X ago") fresh between structured
        // events so sandbox runs with mid-run log streaming never show a
        // minutes-stale timestamp. Throttled to avoid churning the live
        // event stream on every 250ms tail chunk.
        const logActivityAt = new Date(ts);
        if (
          isHeartbeatRunRuntimeStatusActive(run.status) &&
          logActivityAt.getTime() - lastLogRuntimeStatusTouchMs >=
            ACTIVE_RUN_LOG_RUNTIME_STATUS_REFRESH_INTERVAL_MS
        ) {
          lastLogRuntimeStatusTouchMs = logActivityAt.getTime();
          const touchedStatus = touchHeartbeatRunRuntimeStatus({
            companyId: run.companyId,
            issueId,
            agentId: run.agentId,
            runId: run.id,
            at: logActivityAt,
          });
          if (touchedStatus) publishHeartbeatRunRuntimeProgress(touchedStatus);
        }

        const payloadChunk =
          sanitizedChunk.length > MAX_LIVE_LOG_CHUNK_BYTES
            ? sanitizedChunk.slice(sanitizedChunk.length - MAX_LIVE_LOG_CHUNK_BYTES)
            : sanitizedChunk;

        publishLiveEvent({
          companyId: run.companyId,
          type: "heartbeat.run.log",
          payload: {
            runId: run.id,
            agentId: run.agentId,
            issueId,
            ts,
            seq: chunkSeq,
            stream,
            chunk: payloadChunk,
            logRef: handle?.logRef,
            logStore: handle?.store,
            truncated: payloadChunk.length !== sanitizedChunk.length,
          },
        });
      });
      if (waitForCommit) await recorded;
      else void recorded.catch(reportRecordingFailure);
    };
    const onLog = (stream: "stdout" | "stderr", chunk: string) => {
      const external = handle?.store === "s3_segments";
      const recorded = appendIdentityRedactedLog(
        stream,
        identityRedactor.chunk(stream, chunk),
        !external,
        undefined,
        chunk.length,
      );
      return external ? recorded.catch(reportRecordingFailure) : recorded;
    };
    let nativeExporter: Promise<ReturnType<typeof createNativeRunLogExporter>> | undefined;
    const getNativeExporter = () => nativeExporter ??= (async () => {
      if (input.runtimeLogSecretValues?.length) {
        const registry = createRunSecretRedactionRegistry(db);
        for (const value of new Set(input.runtimeLogSecretValues))
          await registry.register(run.companyId, runId, value);
      }
      const retainedSecrets = await input.retainedOutputSecretValues?.() ?? [];
      const retained = retainedSecrets.length ? createAgentIdentityRedactor(undefined, retainedSecrets) : null;
      redactRetainedOutputSecrets = retained?.redact;
      const afterCursor = await nativeRunLogPrefixCursor({
        db, companyId: run.companyId, runId, store: runLogStore, handle: handle!,
        // Verify the two supported historical username-masking settings. Keep
        // the full private-data projection here; compaction is proved separately.
        redactChunks: (chunk) => canonicalNativeRunLogVerificationForms(chunk, {
          redactIdentity: identityRedactor.redact, currentUser: currentUserRedactionOptions,
          redactRetainedOutputSecrets: retained?.redact,
        }),
      });
      return createNativeRunLogExporter({
        db,
        companyId: run.companyId,
        runId,
        afterCursor,
        enqueue: (cursor, chunk) =>
          appendIdentityRedactedLog(
            "stdout",
            chunk,
            false,
            { kind: "canonical_native", sourceCursor: cursor },
          ),
        flush: () => runLogStore.flush!(handle!),
      });
    })();
    if (handle.store === "s3_segments" && run.runtimeMode === "native") {
      const recovering = getNativeExporter().then(exporter => exporter.recover());
      if (input.deferNativeLogRecovery) deferredLogRecovery = recovering.catch(reportRecordingFailure);
      else await recovering;
    }
    // Output begins before runtime selection persists native mode. Keep the
    // source-aware callback available without querying native sources for
    // ordinary legacy output.
    const onPersistedNativeLog = handle.store === "s3_segments"
      ? (cursor: number, chunk: string) =>
          getNativeExporter().then((exporter) => exporter.record(cursor, chunk)).catch(reportRecordingFailure)
      : undefined;
    const onAdapterMeta = async (meta: AdapterInvocationMeta) => {
      meta = identityRedactor.redact(meta);
      if (meta.env && secretKeys.size > 0) {
        for (const key of secretKeys) {
          if (key in meta.env) meta.env[key] = "***REDACTED***";
        }
      }
      await appendRunEvent(currentRun, {
        eventType: "adapter.invoke",
        stream: "system",
        level: "info",
        message: "adapter invocation",
        payload: meta as unknown as Record<string, unknown>,
      });
    };

    const normalizeAdapterEvent = (raw: AdapterRuntimeEvent) => {
      const event = identityRedactor.redact(raw);
      const eventType = event.eventType.trim();
      if (!eventType) return null;
      return {
        eventType: eventType.slice(0, 120),
        stream: event.stream,
        level: event.level,
        color: event.color,
        message: event.message,
        payload: event.payload,
      };
    };

    const onAdapterEvent = async (event: AdapterRuntimeEvent) => {
      const normalized = normalizeAdapterEvent(event);
      if (!normalized) return;
      await appendRunEvent(currentRun, normalized);
    };

    const onAdapterEventBatch = async (events: readonly AdapterRuntimeEvent[]) => {
      const normalized = events
        .map(normalizeAdapterEvent)
        .filter((event): event is NonNullable<typeof event> => event !== null);
      if (normalized.length === 0) return;
      if (appendRunEventBatch && normalized.length > 1) {
        await appendRunEventBatch(currentRun, normalized);
        return;
      }
      for (const event of normalized) {
        await appendRunEvent(currentRun, event);
      }
    };

    return {
      currentUserRedactionOptions,
      appendIdentityRedactedLog,
      onLog,
      onPersistedNativeLog,
      onAdapterMeta,
      onAdapterEvent,
      onAdapterEventBatch,
    };
  }

  return {
    prepareLogHandle,
    begin,
    get handle() {
      return handle;
    },
    outputProgressState,
    flushOutputProgress,
    settleDeferredLogRecovery: async () => { await deferredLogRecovery; },
    // Finalization awaits I/O and can receive more output before persisting excerpts.
    get stdoutExcerpt() {
      return stdoutExcerpt;
    },
    get stderrExcerpt() {
      return stderrExcerpt;
    },
  };
}
